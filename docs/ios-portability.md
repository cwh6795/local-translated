# iOS(iPhone Safari) 이식성 검토

날짜: 2026-07-26 (실측 반영: 2026-07-26)
상태: **핵심 2개 항목 실기 검증 완료.** §1(로컬 네트워크)과 §2(background 수명)는 이제 추정이 아니라 실측이다. §3~4는 여전히 미검증 추정.

실측 환경: iPhone / **iOS 18.7** (`Version/27.0 Mobile/15E148 Safari/604.1`), 맥의 LM Studio + `gemma-4-12b-it-mlx`, 같은 Wi-Fi. 측정 도구는 `spike/`(버리는 코드, 절차와 원시 결과는 `spike/README.md`).

현재 타깃은 macOS Safari다. 이 문서는 "언젠가 iPhone에서도 쓰려면 무엇이 걸리는가"를 적어둔 것이지, 이식을 결정한 문서가 아니다.

## 요약

| 항목 | 판정 |
|---|---|
| **LAN의 LM Studio에 `fetch` 가능한가** | ✅ **된다 (실측).** 그것도 호스트 앱 Info.plist에 ATS/LNP 키를 **넣지 않은 상태**에서 성공 — 확장의 네트워크는 호스트 앱 설정과 무관하게 Safari 컨텍스트에서 나간다 |
| `persistent: true` background page | ❌ **불가.** iOS는 비영속 요구. 실측 유휴 수명 **25~30초** |
| **background 수명** | ✅ **해결 경로 확보.** 유휴 25~30초지만, content script 메시지가 유휴 타이머를 리셋한다 — 메시지가 꾸준하면 안 죽고(4분 5초 실측), 죽어도 다음 메시지가 깨운다(기상 38~163ms) |
| **긴 단일 요청 (수 분급 LLM 응답)** | ✅ **해결.** 10초 keepalive 핑 + 메시지 채널을 붙들지 않는 구조. **full 모드 단일 요청 455초(7분 35초) 완주 실측** |
| 확장 메모리 한도 | ⚠️ **유일하게 남은 미검증 위험.** 큰 페이지에서 `unitMap` + LLM 응답이 한도를 칠 수 있음 |
| 옵션 페이지 분리(`2026-07-26-options-page-design.md`) | 이식을 막지 않음. 오히려 소폭 유리 |
| MV2 자체 | 지원됨 (단 persistent 제약) |

**결론: 구조적 블로커는 전부 해소됐다. iOS 이식은 가능하다.**

경로는 하나로 좁혀졌다 — **오케스트레이션 주도권을 background에서 content script로 옮기고, 장시간 요청에는 keepalive 핑을 건다** (§2). 남은 미검증 위험은 메모리 한도(§3) 하나뿐이며, 이건 이식을 막는 종류가 아니라 큰 페이지에서 품질을 떨어뜨리는 종류다.

## 0. 실측 데이터 (2026-07-26)

### 긴 POST 완주율 — `POST /v1/chat/completions`, 10줄 번역 1건

한 부팅에서 순차로 던졌을 때:

| 회차 | 1번 | 2번 | 3번 | 4번 |
|---|---|---|---|---|
| A | OK 8초 | OK 8초 | OK 8초 | **중단** |
| B | OK 10초 | OK 8초 | OK 8초 | **중단** |
| C | OK 10초 | OK 8초 | OK 8초 | **중단** |

완주 12건, 소요 8~10초(첫 건만 10초 — 모델 웜업). **3회 완주 후 4회차에서 항상 중단**, 3회 반복 재현.

### background 수명

| 기동 | 생존 | 틱(5초 간격) |
|---|---|---|
| 19:07:48 | 25초 | 5 |
| 19:06:38 | 25초 | 5 |
| 19:05:06 | 30초 | 6 |
| 19:03:51 | 40초 | 8 |
| 18:54:42 | 55초 | 11 |
| 18:53:46 | 30초 | 6 |

### 두 표를 겹쳐 읽으면

**"4번째부터 실패"는 횟수 문제가 아니라 시간 문제다.** 수명 25~30초 ÷ 요청당 8~10초 = 3건. 즉 4번째가 시작될 무렵 이미 벽에 닿는다. 관측된 상한은 **횟수가 아니라 부팅 후 경과 시간**이다.

여기서 나오는 결론 셋:

1. **활동 중에도 죽는다.** fetch가 진행 중이고 5초마다 storage 쓰기가 있는데도 25~30초에서 끊긴다. 유휴 타임아웃이면 활동이 타이머를 늦춰야 하는데 그렇지 않다 — 사실상 hard cap으로 봐야 한다. (덤으로, 하트비트가 측정을 낙관적으로 편향시켰을 거라던 우려는 무의미해졌다.)
2. **자동 부활이 없다.** 19:05:36경 사망 후 19:06:38까지 약 1분간 죽어 있었고, 사용자가 팝업을 열어 요청을 다시 보내야 깨어났다. 이벤트가 없으면 안 깨어난다.
3. **진행 중이던 요청은 통째로 증발한다.** 응답을 받아 처리할 주체가 사라지므로 재시도 외에는 회수 방법이 없다.

### content script 주도 루프 (2026-07-26, 2차 측정)

`POST` 30건을 **content script가 루프를 돌며** background에 하나씩 시켰을 때:

| 항목 | 값 |
|---|---|
| 완주 | **30/30** |
| 요청당 fetch | 8초 |
| 메시징 오버헤드 | 개별 +1~3ms, 평균 6ms |
| **루프 중 background 부팅 수** | **1개** (내내 동일 `bootId`) |
| 그 부팅의 생존 시간 | **4분 5초** (= 30 × 8초, 루프 길이와 일치) |

**앞선 측정에서 25~30초에 죽던 background가 4분 넘게 살았다.** 두 측정의 차이는 하나뿐이다 — 8초마다 들어오는 **content script의 `runtime.sendMessage`**. 긴 POST 측정 때도 fetch는 활발했고 5초마다 storage 쓰기까지 있었지만 죽었으므로, **유휴 타이머를 리셋하는 건 내부 비동기 작업이 아니라 확장 이벤트(메시지) 수신**이라는 결론이 된다. MV2 이벤트 페이지의 알려진 동작과 일치한다.

즉 §2의 제안 구조는 "죽어도 깨운다"보다 한 단계 나은 **"메시지 트래픽이 도는 동안은 애초에 안 죽는다"**로 동작한다. 오버헤드가 사실상 0인 것도 매번 깨울 필요가 없기 때문이다.

**다만 이 측정은 "죽은 background를 깨울 수 있는가"를 시험하지 못했다** — 죽음을 한 번도 겪지 않았으므로. 실제 세션에는 메시지 사이에 공백이 생길 수 있고(사용자 일시정지, 그룹 사이 DOM 주입·검증, 필터/브리프 단계 텀), 그 틈에 죽으면 되살아나야 한다. **반복 사이에 60초 공백을 강제한 3차 측정이 필요하다** (`spike/README.md` 4-D).

### 죽은 background 깨우기 (2026-07-26, 3차 측정)

같은 루프에 **반복 사이 60초 공백**을 넣어 매 회차 사이에 background가 확실히 죽게 한 뒤:

| 회차 | 결과 | fetch | 오버헤드 | bootId |
|---|---|---|---|---|
| 1 | OK 200 | 8초 | +2ms | `ozej1` |
| 2 | OK 200 | 8초 | +48ms | `7k6u4` |
| 3 | OK 200 | 8초 | +38ms | `k67g0` |
| 4 | OK 200 | 8초 | +163ms | `wfi87` |

**`bootId`가 매번 다르다 = 매번 죽었고 매번 되살아났다.** 공백 구간의 background 수명도 25/25/25/30초로 일관됐다.

**결론: content script의 `sendMessage`는 죽은 background를 깨운다.** 기상 비용은 38~163ms로 8초짜리 요청 대비 무시할 수준. §2의 재설계 방향은 이제 두 겹으로 보장된다 — 메시지가 꾸준하면 애초에 안 죽고(2차), 죽더라도 다음 메시지가 깨운다(3차).

### 남은 제약: 단일 요청 길이 (⚠️ 미해결)

**in-flight fetch는 유휴 타이머를 리셋하지 않는다.** 1차 측정이 그 증거다:

```
19:05:06  기동
19:05:30  4번째 요청 시작
19:05:36  기동 후 30초 → fetch가 도는 도중에 사망
```

따라서 **단일 요청의 상한은 `25~30초 − 기동 후 경과시간`**이다. 로컬 LLM이 한 응답에 5분씩 걸리는 경우 그 요청은 iOS에서 완주할 수 없다. 이건 오케스트레이션을 어디에 두든 안 풀린다 — 요청이 살아있는 것과 background가 살아있는 것은 별개다.

### keepalive — 긴 단일 요청 해결 (2026-07-26, 4차 측정)

긴 생성 요청 1건(`max_tokens: 2000`)을 던져놓고, content script가 그동안 10초마다 요청과 **무관한** 핑을 쏘는 조건을 비교했다:

| 조건 | 판정 | 소요 | 핑 | 관측된 부팅 |
|---|---|---|---|---|
| keepalive **OFF** | **DIED** | 30초에 끊김 | 0 | — |
| keepalive **ON** | **ALIVE** | **59초 완주** | 5 | **1개** |

OFF가 정확히 30초(관측된 유휴 수명 상한)에 끊기고 ON이 그 두 배를 완주했으므로 인과가 확정된다. **in-flight fetch는 타이머를 리셋하지 않지만, 그와 별개로 들어오는 메시지는 리셋한다.**

**결론: 긴 요청 제약은 해소 가능하다.** 요청을 던지는 쪽(content script)이 요청이 도는 동안 주기적으로 background를 두드려주면 된다. 핑 간격은 유휴 수명(25초)의 절반 이하가 안전하므로 10초가 적절하다.

> 범위 주의: 실측으로 확인된 건 **59초**까지다. 5분급 요청까지 같은 방식으로 버틴다는 건 외삽이다 — 다만 2차 측정에서 8초 간격 메시지로 background가 4분 5초를 살았으므로 메커니즘상 시간에 비례해 성립할 것으로 본다. 실제로 수 분짜리 모델을 쓸 계획이면 그 조건으로 한 번 더 재볼 것.

### 본 확장 실기 동작 (2026-07-26, 5차)

`persistent: false` + **세션 지속 keepalive**(content script가 `showProgress`~`hideProgress` 구간 내내 10초 핑)만으로 **아이폰에서 실제 페이지 번역이 정상 동작**하는 것을 확인했다. 오케스트레이션은 여전히 background에 있다.

이게 뜻하는 바: **재설계 스펙의 §2~§4(오케스트레이션 주도권 이전)는 iOS 이식의 필수 조건이 아니다.** 세션 keepalive로 충분하다. 다만 벤더 권장안은 여전히 "종료를 견디도록 설계하고 상태를 영속화하라"이므로(아래 참고), 견고성을 위한 선택지로 남는다.

**미검증**: 단일 요청이 5분을 넘는 경우 (아래 참고).

### 5분 벽 — 원인 규명과 해소 (2026-07-26, 6~7차)

**6차**: 단일 LLM 요청이 5분을 넘자 죽었다. keepalive 핑을 보내는 중이었는데도 그랬다.

당시엔 Chrome MV3의 *"단일 요청이 5분 초과 시 종료"* 규칙이 fetch 길이에 걸린 것으로 읽었으나, **오독이었다.** 그 시점 코드에서 해당 fetch는 `start-translate` **메시지 핸들러 안에서** 돌고 있었고, 그 핸들러는 `return true`로 채널을 세션 내내 열어뒀다. 즉 *"요청 하나가 5분 초과"*와 *"미해결 이벤트가 5분 초과"*가 **같은 사건이었고 분리 관측되지 않았다.**

**수정**: 파이프라인을 띄운 뒤 **즉시 `sendResponse` + `return false`**로 채널을 닫게 바꿨다. 그러면 5분 규칙이 세는 단위가 "세션 전체" → "붙들린 이벤트 없음"이 된다.

**7차 (재측정)**: `translationMode: 'full'`로 **단일 요청 455초(7분 35초)가 아이폰에서 완주**했다.

**결론: 5분 벽은 fetch 길이의 문제가 아니라 메시지 채널을 붙든 구조의 문제였다.** 규칙이 세는 건 *이벤트/API 호출의 처리 시간*이지 fetch 자체가 아니다. 따라서:

| 한때 걸었던 제약 | 현재 |
|---|---|
| ~~요청 하나가 5분을 넘으면 안 된다~~ | **해제** — 455초 완주 확인 |
| ~~iOS에서 `translationMode: 'full'` 금지~~ | **해제** — full 모드로 검증한 것이 위 결과다 |
| `maxSegmentChars` 기본 1500 유지 | 유지(성능·품질 이유이지 수명 이유가 아님) |

**대신 지켜야 하는 불변식이 이것으로 대체된다:**

> **어떤 메시지 핸들러도 LLM fetch를 붙들지 않는다.** 위임과 결과 수령을 분리하고, 그동안 keepalive가 유휴 타이머를 막는다.

이는 재설계(§2) 진행 시에도 그대로 지켜야 한다 — content script가 `llm-request` 응답을 `await`하면 같은 구조가 되살아난다. 스펙의 `callLlm`이 즉시 ack + 결과 푸시/폴링 분리로 설계된 이유가 이것이다.

### ⚠️ 백그라운드 진행은 불가 (설계로 못 고침)

화면을 끄거나 홈으로 나가면 **iOS가 Safari 프로세스 전체를 suspend**한다. background 페이지뿐 아니라 **content script도 함께 멈춘다.** 오케스트레이션을 어디에 두든 웹 확장이라는 실행 형태 안에서는 백그라운드 진행을 만들 수 없다.

재설계(§2)가 이 상황에서 주는 것은 진행이 아니라 **복귀 시 이어받기**다 — 그룹 단위로 결과를 즉시 주입·커밋하므로, 돌아왔을 때 남은 그룹부터 이어 돌 수 있다. 지금 구조는 세션 상태가 background 메모리에 있어 suspend 중 죽으면 회복 수단이 없다.

### ⚠️ Chrome MV3 문서가 알려주는 남은 위험

Safari는 이 수치를 문서화하지 않지만, **Chrome MV3 서비스 워커의 공식 종료 규칙이 우리 실측과 정확히 겹친다** — 유휴 30초 종료(이벤트 수신·확장 API 호출이 타이머 리셋), `fetch()` 응답이 30초 넘으면 종료. 그래서 Chrome 문서를 Safari 동작의 **예측 모델**로 쓸 수 있다고 본다.

그 모델이 예고하는 아직 안 겪은 규칙이 하나 있다:

> **단일 요청(이벤트·API 호출)이 5분을 넘으면 종료.** 유휴 타이머와 별개 규칙이며, 둘 다 무력화하는 건 native messaging뿐이다.

즉 keepalive로도 못 넘길 수 있는 벽이 5분에 있을 가능성. 우리 keepalive 실측은 59초까지만 확인했다. 로컬 LLM이 한 응답에 수 분을 쓰는 경우가 정확히 이 구간이므로 **단일 요청 5분 초과 실측이 필요하다**.

- Chrome 공식: [The extension service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle), [Longer extension service worker lifetimes](https://developer.chrome.com/blog/longer-esw-lifetimes)
- 벤더 권장은 "무한정 살려두지 말고, 예기치 않은 종료를 견디도록 설계하고 storage에 상태를 영속화하라" — 재설계 스펙 §2~§4가 곧 이 권장안이다

### 설계에 반영할 제약 (완화됨)

keepalive가 성립하므로 아래는 **필수가 아니라 방어선**이다:
- `translationMode: 'full'`은 iOS에서 여전히 위험하다 — 요청 하나가 극단적으로 길어지고, 실패 시 세션 전체를 잃는다. 금지보다는 비권장 + 기본값 batch 유지
- `maxSegmentChars` 기본 1500(그룹당 실측 8초)은 이미 안전권. 낮출 이유 없음
- **keepalive 핑은 background로 나가는 모든 장시간 요청(번역 그룹·필터·브리프)에 동일하게 걸려야 한다** — 하나라도 빠지면 그 단계에서만 세션이 끊긴다

## 1. 로컬 네트워크 접근 (✅ 검증 완료 — 통과)

아이폰에는 LM Studio가 없다. `http://localhost:1234`가 성립하지 않으므로 같은 네트워크의 맥을 LAN IP로 가리켜야 한다 (`http://192.168.x.x:1234`).

iOS에는 서로 다른 두 층의 차단이 있다:

- **ATS (App Transport Security)** — 평문 HTTP 차단. TLS 관련 에러로 나타남
- **LNP (Local Network Protection)** — 로컬 네트워크 통신 자체에 사용자 권한 필요 (iOS 14+). `NSURLErrorNotConnectedToInternet` 같은 transport 에러로 나타남

이 둘은 별개라 한쪽 설정을 풀어도 다른 쪽 에러는 안 고쳐진다. 앱 레벨 해법은 호스트 앱의 plist에 `NSLocalNetworkUsageDescription` + `NSAppTransportSecurity`를 넣는 것인데, **Safari 웹 확장의 `fetch`가 호스트 앱의 이 설정을 상속받는지는 확인하지 못했다.** 웹 확장은 앱이 아니라 Safari 프로세스 컨텍스트에서 도는 웹 콘텐츠이므로 그대로 적용되지 않을 가능성이 있다.

**검증 결과 (2026-07-26): 통과.** 호스트 앱 Info.plist에 `NSLocalNetworkUsageDescription`도 `NSAppTransportSecurity`도 **넣지 않은 상태**에서 LAN 평문 HTTP `fetch`가 성공했다. 위 문단의 "상속받는지 확인하지 못했다"는 걱정은 해소된 게 아니라 **무의미해졌다** — 애초에 호스트 앱 설정을 탈 필요가 없었다. 확장의 요청은 Safari 컨텍스트에서 나가고, Safari는 이미 로컬 네트워크 권한을 갖고 있는 것으로 보인다.

이식 시 Info.plist를 건드릴 필요가 없다는 뜻이라, 작업량이 예상보다 줄었다.

> 판정 방법 메모: 이 문서가 원래 적어둔 "에러 메시지로 ATS/LNP를 구분"은 실제로는 쓸 수 없다. Safari의 `fetch` 실패는 대개 `TypeError: Load failed`로 뭉개진다. 대신 **타깃(LAN http) + 대조군(공개 http) + 대조군(공개 https)** 세 프로브의 성공/실패 조합으로 갈랐다 (`spike/README.md` 판정표).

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

번역 세션은 큰 페이지에서 수 분이 걸린다. 그 사이 background가 죽으면 세션이 통째로 증발한다. 2024년 iOS 17.4~17.6 시기에 background script가 30~45초 후 죽는다는 보고가 Apple 개발자 포럼에 다수 있었는데, **iOS 18.7 실측 결과 여전히 유효하다 — 오히려 더 짧은 25~30초다** (§0). 이 보고를 "옛날 이야기일 수 있다"고 낙관할 근거는 없어졌다.

### 실측이 바꾼 것

원래 이 문서가 적어둔 재설계 방향은 "background 재기동 시 **재개**"였다. 실측을 보면 그 전제가 무너진다:

- **자동 부활이 없다**(§0-2). 재기동을 누가 트리거하는지가 정해지지 않으면 "재개"는 성립하지 않는다. `chrome.alarms`는 MV2에서 최소 주기가 1분이라 8~10초 단위 파이프라인엔 너무 느리다
- **25~30초 안에 끝나는 세션은 사실상 없다.** 현재 파이프라인은 필터(§2) 1왕복 + 브리프(§2.5) 1왕복만으로 이미 16~20초를 먹는다. 번역 그룹은 시작도 못 한다

그래서 필요한 건 "세션 상태 영속화"가 아니라 **오케스트레이션 주도권을 옮기는 것**이다.

### 유력한 방향 — content script가 루프를 돌고, background는 fetch 대행자로 강등

> 상세 설계안: `docs/superpowers/specs/2026-07-26-ios-content-script-orchestration.md` (미구현, 결정 필요 항목 4건 포함)

핵심 관찰: **content script는 죽지 않는다.** 페이지가 살아있는 한 유지되고, 페이지를 떠나면 어차피 번역 세션도 무의미하다. 반면 background만 25~30초마다 죽는다.

- content script가 세션 상태(남은 그룹, 완료분, 진행률)를 들고 루프를 돈다
- 그룹 하나가 필요할 때마다 `chrome.runtime.sendMessage`로 background를 부른다 — **이 메시지가 곧 background를 깨우는 이벤트**다. 자동 부활이 없다는 문제가 여기서 해소된다
- background는 요청 1건만 처리하고 응답을 돌려주는 **stateless 워커**가 된다. 8~10초짜리 작업이므로 25~30초 수명 안에 넉넉히 들어간다
- **요청이 in-flight인 동안 content script가 10초마다 keepalive 핑을 쏜다** — 이게 없으면 25~30초 넘는 요청은 통째로 증발한다 (§0 4차 측정)
- 결과는 그룹 단위로 즉시 주입·커밋 → 중간에 무슨 일이 나도 이미 번역된 부분은 페이지에 남는다

이 네 가지가 실측으로 전부 뒷받침된다: 메시지가 타이머를 리셋함(2차), 죽어도 깨워짐(3차), 긴 요청도 핑으로 버팀(4차), 기상 비용 무시 가능(3차).

**Mixed Content 제약은 위배되지 않는다.** `fetch`는 여전히 background에서만 일어난다 (`CLAUDE.md` "왜 background page인가"). 옮기는 건 fetch가 아니라 *루프와 상태*다. popup은 여전히 후보가 아니다 — ephemeral이라 닫히면 통째로 사라진다.

부수 효과로 정리해야 할 것들:
- `abortController`(직렬화 불가) → 취소는 content script가 다음 그룹을 요청하지 않는 것으로 자연히 성립. 진행 중인 1건만 낭비되고 끝
- `contextCache` → content script 메모리로 이동하면 오히려 수명이 맞다 (페이지 단위 캐시이므로 의미도 더 정확해짐)
- `llmSemaphore` → 전역 동시성 제한이 background 재기동마다 초기화된다. 루프가 content script에 있으므로 동시성도 거기서 제한하는 게 맞다
- `sweepOnStartup()`의 유령 `inProgress` 정리는 이 구조에서도 여전히 필요

**이 방향은 macOS에도 적용 가능하고, 적용하면 코드가 한 벌로 유지된다.** macOS는 background가 persistent라 루프가 어디 있든 동작하므로, content script 주도로 통일해도 회귀가 없다. 반대로 두 벌로 갈라 유지하는 건 이 프로젝트 규모에서 감당하기 어렵다.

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

## 4.5 이식 실무 메모 (실측 중 걸린 것)

> 프로젝트 재생성 명령과 빌드·설치 절차는 **`docs/xcode-build.md`**로 옮겼다. 아래는 이식 과정에서 부딪힌 원인·증상 기록이다.

- **`xcrun safari-web-extension-converter`는 웹 자산을 복사하지 않고 원본 경로로 참조 등록한다** (`path = ../../../<repo>/<dir>/popup.js`). 장점은 소스를 고치면 다시 빌드만 해도 반영된다는 것. 함정은 **변환 이후 새로 만든 파일은 프로젝트에 등록되지 않아 번들에 안 들어간다**는 것 — manifest만 최신이라 "선언은 있는데 파일이 없는" 상태가 되고, content script라면 `무응답`으로 나타난다. 본 확장은 파일이 많으므로(`content.js`, `content.css`, `options/*`, `icons/*`) 이식 직후 **번들 안 파일 목록을 실제로 확인할 것**:
  ```sh
  ls "<DerivedData>/Build/Products/Debug-iphoneos/<name> Extension.appex"
  ```
- **변환기가 만든 두 타깃의 번들 ID를 반드시 확인할 것.** `--bundle-identifier`는 *확장 타깃*에만 적용되고, **앱 타깃 ID는 `--app-name`에서 따로 파생된다**(공백 → 하이픈). 앱 이름에 공백이 있으면 `com.wony.localtranslate.Extension` / `com.wony.Local-Translate`처럼 어긋나서 빌드가 거부된다:
  ```
  Embedded binary's bundle identifier is not prefixed with the parent app's bundle identifier.
  ```
  고치는 곳은 앱 타깃의 `PRODUCT_BUNDLE_IDENTIFIER`(Signing & Capabilities 또는 pbxproj). 확장 ID가 앱 ID로 시작하기만 하면 된다
- 확장을 재설치해도 **이미 열려 있던 탭에는 content script가 주입되지 않는다.** 탭 새로고침 필요
- **iOS 설정 앱의 확장 권한이 필요한 시점은 content script부터다.** background에서만 도는 기능(이 프로젝트의 LLM 호출 전부)은 사이트 권한 없이도 동작하므로, 권한 문제가 늦게 드러난다

## 5. 확인 못 한 것 (실기 검증 목록)

이 문서에서 **추정으로 남은 항목**. 이식을 진행한다면 이 순서로 확인할 것:

1. ~~background 페이지에서 LAN IP HTTP `fetch` 성공 여부~~ → ✅ **통과** (§1, plist 키 없이)
2. ~~비영속 background가 실제로 얼마나 살아있는지~~ → ✅ **유휴 25~30초, 메시지로 무한 연장 가능** (§0)
2-b. ~~죽은 background를 깨울 수 있는지 / 긴 요청을 버틸 수 있는지~~ → ✅ **둘 다 가능** (§0 3·4차)
3. 확장 메모리 상한 현재값, 중간 크기 페이지 번역 시 실제 사용량 ← **남은 유일한 위험**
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
