# iOS(iPhone Safari) 이식성 검토

날짜: 2026-07-26
상태: **조사 메모** — 실기 검증 전. 아래 "확인 못 한 것" 절의 항목은 추정이며, 실제 iPhone에서 확인하기 전에는 설계 근거로 쓰지 말 것.

현재 타깃은 macOS Safari다. 이 문서는 "언젠가 iPhone에서도 쓰려면 무엇이 걸리는가"를 미리 적어둔 것이지, 이식을 결정한 문서가 아니다.

## 요약

| 항목 | 판정 |
|---|---|
| **LAN의 LM Studio에 `fetch` 가능한가** | **미확인 — 최우선 검증 대상.** 여기서 막히면 나머지가 무의미 |
| `persistent: true` background page | **불가.** iOS는 비영속 요구. 이 프로젝트 아키텍처의 근간이라 재설계 필요 |
| 확장 메모리 한도 | 위험. 큰 페이지에서 `unitMap` + LLM 응답이 한도를 칠 수 있음 |
| 옵션 페이지 분리(`2026-07-26-options-page-design.md`) | 이식을 막지 않음. 오히려 소폭 유리 |
| MV2 자체 | 지원됨 (단 persistent 제약) |

**결론: 이식 순서는 ① 로컬 네트워크 fetch 실기 검증 → ② persistent background 제거 + 세션 상태 영속화 → ③ 메모리/UI 조정.** 옵션 페이지는 이 순서와 독립이며 지금 진행해도 무방하다.

## 1. 로컬 네트워크 접근 (최우선 미검증 항목)

아이폰에는 LM Studio가 없다. `http://localhost:1234`가 성립하지 않으므로 같은 네트워크의 맥을 LAN IP로 가리켜야 한다 (`http://192.168.x.x:1234`).

iOS에는 서로 다른 두 층의 차단이 있다:

- **ATS (App Transport Security)** — 평문 HTTP 차단. TLS 관련 에러로 나타남
- **LNP (Local Network Protection)** — 로컬 네트워크 통신 자체에 사용자 권한 필요 (iOS 14+). `NSURLErrorNotConnectedToInternet` 같은 transport 에러로 나타남

이 둘은 별개라 한쪽 설정을 풀어도 다른 쪽 에러는 안 고쳐진다. 앱 레벨 해법은 호스트 앱의 plist에 `NSLocalNetworkUsageDescription` + `NSAppTransportSecurity`를 넣는 것인데, **Safari 웹 확장의 `fetch`가 호스트 앱의 이 설정을 상속받는지는 확인하지 못했다.** 웹 확장은 앱이 아니라 Safari 프로세스 컨텍스트에서 도는 웹 콘텐츠이므로 그대로 적용되지 않을 가능성이 있다.

**검증 방법**: 확장 전체를 옮기지 말고, background 페이지에서 `fetch('http://<맥 LAN IP>:1234/v1/models')` 한 줄만 하는 최소 픽스처를 iPhone에 올려서 성공/실패와 에러 종류를 본다. 실패 시 에러 메시지로 ATS인지 LNP인지 구분할 것.

참고로 macOS에서 Mixed Content 때문에 오케스트레이션을 background로 옮긴 경위(`CLAUDE.md` "왜 background page인가")는 iOS에서도 동일하게 유효하다 — content script 경로는 어차피 막힌다.

## 2. persistent background page — 구조적 블로커

Apple은 **iOS에서 `persistent`를 `false`로 설정해야 한다**고 명시한다 (MV3는 애초에 전부 비영속). 현재 `manifest.json`은 `"background": {"page": "background.html", "persistent": true}`다.

문제는 플래그 한 줄이 아니라 **아키텍처가 background 메모리에 의존한다**는 점이다:

| background 메모리에 있는 것 | 죽으면 벌어지는 일 |
|---|---|
| `sessions` Map (tabId → `{abortController, cancelled, progress, startedAt}`) | 진행 중 세션의 진실의 원천이 소실. 취소 불가, 진행률 소실 |
| `contextCache` (tabId → `{url, block}`) | 재번역 시 브리프 재생성 → 세션 간 글로서리 드리프트 (도입 이유였던 문제가 재발) |
| `settings` (기동 시 1회 로드) | 재기동 때마다 다시 읽히므로 오히려 무해 |
| `llmSemaphore` 상태 | 재기동 시 초기화. 진행 중 요청과 어긋나 동시 요청 한도가 일시적으로 무의미해짐 |

번역 세션은 큰 페이지에서 수 분이 걸린다. 그 사이 background가 죽으면 세션이 통째로 증발한다. 참고로 iOS 17.4~17.6 시기에 background script가 30~45초 후 경고 없이 영구히 죽는(깨어나지 못하는) 사례가 Apple 개발자 포럼에 다수 보고됐다 — **다만 이는 2024년 iOS 17.x 기준 보고이고 현재(iOS 26 세대)도 유효한지는 확인하지 않았다.** 이식을 실제로 진행할 때 재확인할 것.

**필요한 재설계 방향** (미확정, 착수 시 별도 설계안 필요):
- 세션 상태를 `chrome.storage.local`로 내리고, background 재기동 시 진행 중 세션을 감지해 **재개하거나 깨끗이 실패 처리**
- `abortController`는 직렬화 불가 — 취소를 "storage의 cancelled 플래그를 각 단계가 폴링" 방식으로 바꾸거나, 재기동 시 진행 중 세션을 무조건 취소 처리
- 이미 있는 `sweepOnStartup()`(유령 `inProgress` 정리)이 이 방향의 부분적 선례다. 다만 지금은 "정리"만 하지 "재개"는 안 함
- 대안: 애초에 재개를 포기하고 **세션을 짧게 쪼개는** 방향 (배치 단위로 결과를 즉시 주입하고 상태를 storage에 커밋) — 중단돼도 이미 번역된 부분은 페이지에 남음

## 3. 메모리 한도

iOS Safari 확장의 메모리 상한은 한때 6MB였고 iOS 15.1에서 80MB로 올라간 것으로 보고된다 (정확한 현재값 미확인). 이 프로젝트가 동시에 들고 있는 것:

- `unitMap` — 단위별 `{nodes, markers, text}`. 큰 페이지에서 수백~수천 개
- 직렬화된 마커 문자열 전체
- LLM 응답 문자열 (그룹당 최대 `maxSegmentChars`, 동시 요청 수만큼)
- `translatedNodes` WeakSet, `unitUndoRecords` 스냅샷

`maxSegmentChars`(기본 1500)와 `maxConcurrentRequests`(기본 1)를 iOS에서 더 낮게 잡는 정도로 완화 가능할 수 있으나, `unitMap`/undo 스냅샷은 페이지 크기에 비례하므로 근본 완화는 아니다.

## 4. UI / API 세부

- **옵션 페이지 진입점**: iOS는 확장 설정이 *설정 앱 > Safari > 확장*에 있어 커스텀 옵션 페이지 자리가 없을 가능성이 높다(미확인). `2026-07-26-options-page-design.md` §3이 `chrome.tabs.create` + `runtime.getURL()`을 주 경로로, `options_ui`를 보조로만 잡아둔 덕에 이 진입점이 없어도 기능은 유지된다
- **`window.close()`** (팝오버 닫기): iOS 동작 미확인. 실패해도 무해
- **화면 폭**: `options.css`는 iPhone 폭에서도 성립해야 함. 옵션 페이지 설계안 §8-3(시각 방향)의 2열 레이아웃 안은 그대로 못 씀
- **즉시 저장**(옵션 페이지 설계안 §5): iOS 팝오버가 macOS 팝업보다 쉽게 dismiss되므로 Save 버튼 방식보다 유리
- **세션 시작 시 `loadSettings()` 재로드**(같은 설계안 §4.3): background가 수시로 재기동하는 iOS에서는 사실상 필수
- **`chrome.tabs.*`**: 이 프로젝트는 `tabs.sendMessage`/`tabs.get`/`tabs.query`/`onRemoved`/`onUpdated`를 쓴다. iOS 지원 여부 개별 확인 안 함
- **`webRequest`**: iOS 미지원으로 알려져 있으나 이 프로젝트는 안 씀 — 무관

## 5. 확인 못 한 것 (실기 검증 목록)

이 문서에서 **추정으로 남은 항목**. 이식을 진행한다면 이 순서로 확인할 것:

1. background 페이지에서 LAN IP HTTP `fetch` 성공 여부, 실패 시 ATS/LNP 구분 — **여기서 막히면 이하 무의미**
2. 비영속 background에서 background가 실제로 얼마나 살아있는지 (현행 iOS 기준. 2024년 30~45초 보고의 유효성)
3. 확장 메모리 상한 현재값, 중간 크기 페이지 번역 시 실제 사용량
4. `options_ui` 진입점이 iOS 설정 앱에 노출되는지
5. `tabs.create`로 확장 자기 페이지를 새 탭에 여는 것이 iOS에서 동작하는지
6. `window.close()`가 iOS 팝오버에서 동작하는지

Apple 공식 호환성 문서(`developer.apple.com/documentation/safariservices/assessing-your-safari-web-extension-s-browser-compatibility`)는 JS 렌더링이라 자동 조회가 안 됐다 — 브라우저로 직접 열어볼 것.

## 출처

- [Explore Safari Web Extension improvements — WWDC21](https://developer.apple.com/videos/play/wwdc2021/10027/) — iOS는 `persistent: false` 요구
- [iOS Safari Extension Memory Limit — Apple Developer Forums](https://developer.apple.com/forums/thread/687642) — 6MB → 80MB
- [Safari Extension Service Worker Permanently Killed on iOS 17.4.x-17.6](https://developer.apple.com/forums/thread/758346)
- [Safari iOS extension issues: background script stops working](https://developer.apple.com/forums/thread/757926)
- ["Local network prohibited" 2025 edition — Apple Developer Forums](https://developer.apple.com/forums/thread/788044) — ATS와 LNP는 별개 층
- [Assessing your Safari web extension's browser compatibility — Apple](https://developer.apple.com/documentation/safariservices/assessing-your-safari-web-extension-s-browser-compatibility)
