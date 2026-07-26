# content script 주도 오케스트레이션 (iOS 이식 재설계)

날짜: 2026-07-26
상태: **설계안 — 미구현.** 실측 근거는 확보됨(`docs/ios-portability.md` §0), 구현 착수 전 결정이 필요한 항목은 §7에 모아둠.

## 배경과 문제

iPhone Safari로 이식하려면 `persistent: true` background page를 버려야 한다. 그런데 문제는 매니페스트 플래그 한 줄이 아니다 — **iOS의 비영속 background는 유휴 25~30초에 죽고, 자동으로 부활하지 않으며, 진행 중이던 fetch도 함께 증발한다** (iOS 18.7 실측).

현재 아키텍처는 오케스트레이션 전체가 background 메모리에 있다. 필터 1왕복 + 브리프 1왕복만으로 이미 16~20초를 먹으므로, 번역 그룹은 시작도 못 하고 세션이 죽는다.

`docs/ios-portability.md`가 원래 적어둔 방향은 "background 재기동 시 **재개**"였으나, 재기동을 트리거할 주체가 없어 성립하지 않는다(`chrome.alarms`는 MV2 최소 주기 1분으로 8~10초 파이프라인엔 너무 느리다).

## 결정 요약

**오케스트레이션 주도권을 content script로 옮기고, background를 fetch 전담 stateless 워커로 강등한다.**

| | 지금 | 제안 |
|---|---|---|
| 루프·세션 상태 | background 메모리 | **content script 메모리** |
| LLM `fetch` | background | **background (변경 없음)** |
| DOM 추출·주입 | content script | content script (변경 없음) |
| background 기상 | — (죽으면 끝) | **content script의 메시지가 곧 기상 이벤트** |
| 장시간 요청 | in-flight 중 사망 | **10초 keepalive 핑으로 유지** |

**Mixed Content 제약은 위배되지 않는다.** `fetch`는 여전히 background에서만 일어난다(`CLAUDE.md` "왜 background page인가"). 옮기는 것은 fetch가 아니라 *루프와 상태*다. popup은 여전히 후보가 아니다 — ephemeral이라 닫히면 통째로 사라진다.

## 1. 실측 근거 (이 설계가 서 있는 땅)

전부 iOS 18.7 / `gemma-4-12b-it-mlx` 실측. 상세는 `docs/ios-portability.md` §0.

| 관측 | 값 | 이 설계에서의 역할 |
|---|---|---|
| background 유휴 수명 | 25~30초 | 모든 제약의 출발점 |
| content script 메시지 → 타이머 리셋 | 8초 간격 메시지로 **4분 5초** 생존 | 루프가 돌면 애초에 안 죽는다 |
| 죽은 background 기상 | 60초 공백 4회차 전부 성공, **38~163ms** | 죽어도 다음 그룹에서 복구된다 |
| in-flight fetch → 타이머 리셋 **안 함** | fetch 도중 30초에 사망 | keepalive가 필수인 이유 |
| keepalive 핑 | OFF 30초 사망 / **ON 59초 완주**(핑 5회) | 긴 요청 해결책 |
| 번역 그룹 1건(1500자 예산) | 8초 | 그룹 단위는 이미 안전권 |

**외삽 주의**: keepalive로 확인된 최장 요청은 59초다. 수 분급까지 같은 방식으로 버틴다는 건 메커니즘상 추론이며(2차 측정의 4분 5초가 방증), 수 분짜리 모델을 실제로 쓸 계획이면 그 조건으로 재측정할 것.

## 2. 상태 소유권 이동

### 2.1 이동하는 것

| 지금 (background) | 이동 후 | 근거 |
|---|---|---|
| `sessions` Map (tabId → `{abortController, cancelled, progress, startedAt}`) | **content script의 단일 세션 객체** | 페이지당 세션 1개이므로 Map이 불필요해진다. 페이지가 죽으면 세션도 무의미 |
| `contextCache` (tabId → `{url, block}`) | **content script 메모리** | 캐시 수명 = 페이지 수명이 정확한 의미론. `url` 비교로 SPA 이동을 감지하던 우회가 불필요해진다 |
| `settings` (기동 시 1회 로드) | **content script가 세션 시작 시 로드**, 요청마다 background에 전달 | background가 stateless가 되려면 설정을 들고 있으면 안 된다 |

### 2.2 남는 것

- **`llmSemaphore`는 background에 그대로 둔다.** 세마포어는 *현재 in-flight인 fetch*만 지키는데, background가 죽으면 in-flight도 함께 죽는다. 즉 재기동 시 초기화되는 것이 오히려 정확하다. 탭 간 전역 한도도 유지된다(content script로 내리면 탭별 한도로 쪼개져 회귀).
- `setLimit`은 지금처럼 세션 시작 시가 아니라 **요청마다 전달받은 설정으로 갱신**한다(background가 설정을 기억하지 못하므로).

### 2.3 없어지는 것

- **`translationState` (`chrome.storage.local`)** — 팝업 재오픈 시 상태 복원용이었으나, content script가 살아있으면 팝업이 직접 물어보면 된다. 페이지가 리로드되면 번역 결과 자체가 사라지므로 상태도 함께 사라지는 게 옳다.
  - 이에 딸린 `updateTranslationState()` 뮤텍스, `sweepOnStartup()`, `entryStatus()`(옛 문자열 엔트리 호환), `resolveSessionState()`, `cleanupTab()`의 상태 정리 부분이 함께 정리된다.
  - **단, `onRemoved`/`onUpdated` 리스너 자체는 남긴다** — 이유는 §5.3.
- **`abortController` / `combineSignals()`의 세션 신호 결합** — §5.1 참고. 타임아웃용 로컬 컨트롤러는 background에 그대로 남는다.

## 3. 메시지 프로토콜 재설계

### 3.1 사라지는 메시지 (내부 함수 호출로 강등)

지금 `background → content`로 오가는 아래 메시지들은 **전부 content script 내부 함수 호출이 된다.** 메시징 왕복이 통째로 사라지는 게 이 재설계의 부수적 이득이다.

`extract-units` · `inject-units` · `extract-fallback-nodes` · `inject-translations` · `showProgress` · `setProgress` · `hideProgress` · `undo`

`popup → background`의 `start-translate` · `cancel-translate` · `get-session-state`도 사라지고 아래로 대체된다.

### 3.2 새 프로토콜

**popup → content** (`chrome.tabs.sendMessage(tabId, …)`)

- `{action: 'start-translate', settings}` — 실행용 설정(`sourceLang`, `translationMode`)만. 나머지는 content가 storage에서 로드
- `{action: 'cancel-translate'}`
- `{action: 'get-session-state'}` → `{status: 'inProgress'|'done'|null, percent, text}` `sendResponse`

> Safari는 content script가 없는 탭에 보내면 reject 대신 `undefined`로 resolve한다(`CLAUDE.md` "Safari 특유의 이슈"). popup은 **응답 유무로** "이 페이지에선 번역 불가"를 판별해야 한다 — 지금 `classifyExtractedNodes()`가 background에서 하던 역할이 popup으로 옮겨온다.

**content → background** (`chrome.runtime.sendMessage`)

> **어떤 메시지도 LLM fetch를 붙들지 않는다.** 이게 이 프로토콜의 핵심 불변식이다 — 붙드는 순간 그 요청이 "5분 넘는 미해결 이벤트"가 되어 background가 죽는다(실측 확인, `docs/ios-portability.md` §0 6차).

- `{action: 'llm-request', requestId, kind, payload, settings}` → **즉시** `{accepted: true, requestId}` 응답. background는 fetch를 띄워놓고 채널을 바로 닫는다
  - `kind`: `'translate' | 'filter' | 'brief'`. 프롬프트 조립은 background 유지(§7-①)
  - 이 메시지가 **background 기상 이벤트**를 겸한다
- `{action: 'keepalive', requestId}` → `{ok: true, known: boolean, done: [...]}`
  - `known: false`면 background가 그 사이 재기동돼 요청을 잃은 것 → content가 **그 그룹만 재시도**(세션은 유지)
  - `done`은 아직 회수되지 않은 완료 결과 — 푸시가 유실됐을 때의 보조 경로

**background → content** (`chrome.tabs.sendMessage`)

- `{action: 'llm-result', requestId, ok, text, errName, errMessage}` — fetch가 끝나는 즉시 푸시(주 경로). 폴링만 쓰면 최대 핑 간격(10초)만큼 지연이 붙는다

**content → popup** (`chrome.runtime.sendMessage`)

- `{action: 'progress', percent, current, total}`
- `{action: 'done', segments, elapsedSec, text}`
- `{action: 'error', message}`

popup은 지금처럼 `sender.tab.id !== currentTabId`면 무시한다. 지금은 background가 메시지에 `tabId`를 실어 보내지만, content script가 보내면 `sender.tab`으로 확인 가능하므로 **`tabId` 필드가 불필요해진다** (`undone` 메시지가 이미 이 방식이다).

## 4. keepalive 배선

### 4.1 단일 진입점

**모든 LLM 요청은 content script의 헬퍼 하나를 거친다.** 지금 background에 흩어진 세 fetch 지점(번역 그룹 `callChatCompletions`, 필터 그룹 `runFilterGroup`, 브리프)이 전부 이 헬퍼를 통과해야 한다 — **하나라도 빠지면 그 단계에서만 세션이 끊긴다.**

```js
const KEEPALIVE_INTERVAL_MS = 10000; // 유휴 수명 25초의 절반 이하

// ❌ 처음 설계 (결함) — 응답을 기다리므로 fetch가 도는 내내 메시지 채널이 열려 있다.
//    그러면 요청 하나가 곧 '5분 넘는 미해결 이벤트'가 되어 background가 종료된다.
//    return await chrome.runtime.sendMessage({ action: 'llm-request', ... });
//
// ✅ 고친 설계 — 위임과 결과 수령을 분리한다. 어떤 메시지도 fetch를 붙들지 않는다.
async function callLlm(kind, payload, settings) {
  const requestId = newRequestId();
  // 1) 위임: background는 fetch를 띄우고 **즉시** 응답한다 → 채널이 바로 닫힌다
  const ack = await chrome.runtime.sendMessage({
    action: 'llm-request', requestId, kind, payload, settings,
  });
  if (!ack || !ack.accepted) throw new Error('요청 위임 실패');

  // 2) 대기: 핑을 계속 보내며(=background를 살려두며) 결과가 오기를 기다린다.
  //    결과는 background가 tabs.sendMessage로 푸시하고(주 경로),
  //    핑 응답의 done 배열이 미회수분을 회수한다(보조 경로).
  //    핑 응답이 이 requestId를 '모른다'고 하면 background가 재기동된 것 —
  //    그 그룹만 재시도하면 되고 세션은 살아남는다.
  return await awaitLlmResult(requestId);
}
```

> **2026-07-26 설계 수정**: 처음엔 `callLlm`이 `llm-request`의 응답을 `await`하는 형태였는데, 그러면 fetch가 도는 내내 메시지 채널이 열려 있어 **`start-translate`에서 막 제거한 "미해결 이벤트 5분 사망" 구조를 그대로 되살리는** 결함이었다. 위임(즉시 ack)과 결과 수령(푸시 + 핑 폴링)을 분리해 해결했다. 부수 효과로 `known: false` 신호를 통해 **background 재기동 시 그 그룹만 재시도**하는 복구 경로가 공짜로 생긴다.

- **간격 10초 근거**: 실측 유휴 수명 하한이 25초이므로 그 절반 이하. 5초로 줄일 이유는 없고(실측에서 10초로 59초 요청이 버텼다), 20초는 하한에 너무 가깝다.
- **`finally`에서 반드시 `clearInterval`** — `llmSemaphore`의 "fetch 한 번 = 슬롯 한 번, 반납은 무조건 finally"와 같은 성격의 불변식이다.
- macOS에서는 무해한 no-op이다(persistent background의 유휴 타이머는 애초에 없다). 플랫폼 분기 없이 항상 보낸다 — §6 참고.

### 4.2 병렬 요청과의 관계

`maxConcurrentRequests > 1`이면 여러 요청이 동시에 뜨고 각자 핑 타이머를 갖는다. 핑은 즉시 응답하는 빈 메시지라 비용이 무시할 수준이므로 중복 허용한다(전역 단일 타이머로 묶으면 "마지막 요청이 끝났는데 타이머가 남는" 정리 버그가 생기기 쉽다).

## 5. 취소·진행률·재시도 의미론 변경

### 5.1 취소

지금은 `cancelSession()`이 `cancelled = true`를 세우고 `abortController.abort()`로 **진행 중인 fetch까지 즉시 끊는다.**

이동 후에는 content script가 `cancelled` 플래그를 세우고 **다음 그룹을 요청하지 않는 것**으로 취소가 성립한다. 진행 중인 요청 1건은 서버에서 계속 돌다가 응답이 버려진다.

**이게 왜 단순한 낭비를 넘어서는가**: 버려진 요청은 응답이 오거나 타임아웃될 때까지 **`llmSemaphore` 슬롯을 계속 쥔다.** `apiTimeout` 자동 계산은 최대 10분까지 잡히므로 최악의 경우 슬롯 하나가 10분간 묶이고, `maxConcurrentRequests: 1`(기본값)이면 **다른 탭의 번역이 그동안 전부 멈춘다.** 탭 닫힘/페이지 이동(§5.3)은 더 흔하고 더 나쁘다 — 사용자는 떠났는데 서버는 계속 돌고 슬롯은 잠긴다.

**따라서 in-flight를 끊는 수단이 필요하다.** §7-② 참고.

> **"stateless 원칙을 깬다"는 우려는 기각한다.** abort를 하려면 background가 `requestId → AbortController` 맵을 두 메시지 사이에 들고 있어야 하는 건 맞다. 하지만 background가 그 사이에 죽으면 **in-flight fetch도 함께 죽으므로 끊을 대상이 이미 없다** — 맵 소실이 무해하고 abort가 no-op으로 퇴화할 뿐이다.
>
> 정확한 기준은 이것이다: **fetch가 도는 동안에만 존재하는 상태는 괜찮다. 유휴 구간을 건너 살아남아야 하는 상태가 문제다.** `sessions` Map이 이식을 막았던 건 세션이 유휴 구간을 여러 번 건너야 했기 때문이고, `inFlight` 맵은 정의상 fetch 수명 안에만 존재한다(그 구간은 keepalive가 살려둔다).
- `AbortError` + `session.cancelled` 조합으로 "사용자 취소 vs 타임아웃"을 가르던 4개 지점(`handleStartTranslate` catch, `filterUnits` catch, `buildContextBlock` catch, `callChatCompletions` retry 탈출)은 **content script의 `cancelled` 플래그 확인 한 곳으로 통합**된다. fail-open 원칙(필터·브리프 실패는 삼키고 진행, 취소만 전파)은 그대로 유지.

### 5.2 진행률

`reportProgress()`가 지금 동기화하는 세 채널 중 두 개가 **로컬 함수 호출**이 된다:

| 채널 | 지금 | 이동 후 |
|---|---|---|
| 페이지 하단 바 | `tabs.sendMessage({action:'setProgress'})` | 직접 DOM 갱신 |
| `session.progress` | background 메모리 | content script 메모리 |
| 팝업 | `runtime.sendMessage({action:'progress'})` | 동일 (유일하게 남는 메시지) |

`CLAUDE.md` "진행률 보고 시점"의 **단계 시작 보고 / 단계 내 진척 보고 구분과 표의 11개 지점은 의미론 그대로 유지한다.** 옮기는 건 전달 수단뿐이다.

### 5.3 탭 수명주기

`translationState`가 사라져도 `tabs.onRemoved` / `onUpdated` 리스너는 남긴다:

- 페이지 이동/탭 닫힘 시 content script는 자동 소멸하므로 세션 정리는 저절로 된다
- 다만 **background가 그 시점에 in-flight 요청을 들고 있을 수 있다.** 응답을 받아줄 content script가 없는데 요청은 계속 돌고 세마포어 슬롯도 잠긴 채다
- **§7-② (c)를 택하면 이 절이 통째로 불필요해진다** — content script가 죽으면 핑도 함께 끊기므로 background가 스스로 정리한다. 탭 닫힘·페이지 이동·크래시·명시적 취소가 전부 "핑이 끊겼다" 하나로 수렴한다. `onRemoved`/`onUpdated` 리스너에 별도 처리를 넣을 필요가 없다

### 5.4 재시도 / 누락분

`translateItems`의 "누락 인덱스 1회 재요청" 로직은 **의미론·코드 모두 그대로 content script로 옮긴다.** `requestGroups`의 워커 풀도 그대로다. 단:

- `phase === 'main' && !silent` 진행률 가드 규칙 유지
- 워커 풀은 이제 background 세마포어와 **이중으로** 동시성을 제한한다(워커 수 = content, 슬롯 = background). 지금도 같은 이중 구조이므로 변경 없음

## 6. macOS 무회귀

**단일 코드 경로를 유지한다.** 플랫폼 분기는 두지 않는다 — 이 규모의 프로젝트에서 두 벌 유지는 감당이 안 되고, 재설계된 구조는 macOS에서도 정상 동작한다.

| 항목 | macOS 영향 |
|---|---|
| keepalive 핑 | 무해한 no-op. 10초마다 빈 메시지 1건 |
| `persistent: false`로 전환 | background가 stateless가 되므로 안전. **다만 이건 macOS 동작을 바꾸는 변경이라 §7-③에서 결정** |
| 세마포어 | background 유지이므로 탭 간 전역 한도 그대로 |
| 설정 신선도 | content가 세션 시작 시 `loadSettings()` — 지금 `handleStartTranslate`가 하던 것과 동등 |
| Mixed Content | fetch 위치 불변이므로 영향 없음 |
| 진행률 문구 | 의미론 동일(§5.2) |

**검증 방법**: 재설계 전후로 같은 페이지(`test-page.html` + 실제 사이트 1~2곳)를 번역해 세그먼트 수·소요시간·Undo 동작을 비교한다.

## 7. 결정이 필요한 것 (구현 착수 전)

① **프롬프트 조립을 어디에 둘 것인가** → **결정: (a) background 유지** (2026-07-26)
   - (a) background 유지 — `llm-request`는 `{kind, units}` 정도만 넘기고 `buildSystemPrompt`/`packUnits`/`parseLineTranslations`는 background에 남긴다. 코드 이동 최소, 그러나 background가 완전한 stateless는 아님(순수 함수뿐이라 재기동에 무해하긴 함)
   - (b) content로 이동 — background는 `{url, headers, body}`를 그대로 fetch만 하는 얇은 프록시가 된다. 가장 깨끗하지만 이동 코드량이 크고, `CLAUDE.md`의 시스템 프롬프트 설계(recency 절충)를 건드릴 위험
   - **권장: (a)**. 순수 함수는 background에 있어도 재기동에 무해하고, 회귀 위험이 가장 작다

② **취소 시 in-flight 요청을 끊을 것인가** (§5.1, §5.3)
   - (a) 끊지 않음 — 응답을 버린다. 단순하지만 **세마포어 슬롯이 최대 10분 묶여 다른 탭을 멈춘다**
   - (b) `{action: 'abort', requestId}` 메시지 + background의 `inFlight` 맵
   - (c) **(b) + keepalive 채널 재활용** — 핑에 `requestId`를 실어 보내고, background는 **일정 시간 핑이 끊긴 요청을 스스로 abort**한다. 명시적 취소는 "핑을 멈추는 것"으로 성립하고, **탭 닫힘·페이지 이동·content script 사망까지 같은 메커니즘 하나로 덮인다**(§5.3의 별도 처리가 불필요해짐)
   - **권장: (c).** (a)의 슬롯 점유 문제가 단순 낭비를 넘어 기능적 회귀이고, (c)는 (b)와 같은 비용으로 세 가지 경우를 한꺼번에 처리한다
   - 미결: 핑 끊김 판정 임계값. 핑 간격 10초의 3배인 **30초**를 초안으로 둔다(일시적 메시지 유실에 과민반응하지 않도록)

③ **`persistent: false`를 macOS에도 적용할 것인가** → **결정: (a) 양쪽 다 `false`** (2026-07-26)
   - `persistent: true`는 "브라우저 시작부터 종료까지 background 페이지를 메모리에 계속 띄워둔다"는 뜻이고, `false`는 **이벤트 페이지** — 유휴 시 브라우저가 내리고, 다음 이벤트(메시지 등)가 오면 `background.js`를 **처음부터 다시 실행**한다. 모듈 최상위 변수는 그때 전부 초기화된다. 지금 `sessions`/`contextCache`가 macOS에서 멀쩡한 건 오직 `true` 덕분이다
   - 재설계 후에는 background에 유휴 구간을 건너 지킬 상태가 없으므로 안전하다
   - **진짜 이득은 단일 매니페스트가 아니라 개발 피드백이다** — macOS도 이벤트 페이지가 되면 "background가 죽어서 생기는 버그"가 개발 머신에서 재현된다. `true`로 두면 그 부류 버그가 아이폰에서만 터지고, 아이폰은 재설치·7일 프로비저닝 만료 때문에 디버깅 비용이 훨씬 비싸다
   - 전제 조건: `chrome.runtime.onMessage` 리스너가 최상위에서 동기 등록돼야 한다(현재 코드는 이미 그렇다)

④ **이행 단계를 어떻게 쪼갤 것인가** — §8

## 8. 이행 계획 (제안)

### 왜 쪼개는가

이 재설계는 파이프라인 전체를 관통한다. 한 번에 갈아엎으면 **며칠간 아무것도 동작하지 않는 상태**가 되고, 그 끝에 버그가 나면 원인이 12군데 중 어디인지 알 수 없다. 그래서 각 단계가 다음 세 조건을 만족하도록 자른다:

1. **단독으로 커밋 가능** — 그 단계까지만 적용해도 말이 되는 변경
2. **끝난 시점에 확장이 macOS에서 정상 동작** — 반쯤 옮겨진 상태로 방치되지 않음
3. **검증 방법이 있음** — 자동 테스트 또는 `test-page.html` 수동 확인

즉 "큰 변경 하나"가 아니라 **"각각 되돌릴 수 있는 작은 변경 여섯 개"**로 만든다. 3단계에서 문제가 생기면 1~2단계는 남기고 3단계만 되돌리면 된다.

### 단계

| # | 내용 | 끝난 뒤 상태 | 검증 | 상태 |
|---|---|---|---|---|
| 1 | **keepalive/abort 메커니즘** — content의 `createKeepalive`+`callLlm`, background의 `inFlight` 맵·핑 수신·stale 청소 | 지금과 동일하게 동작 (아직 아무도 안 씀) | 동기 코어 단위테스트 14개 | ✅ 완료 |
| 2 | ~~`llm-request` 프록시 + 필터·브리프 이전~~ → **세션 지속 keepalive + `contextCache` 영속화 + `persistent: false`** | iOS에서 실제 번역 동작 | macOS `test-page.html` ✅ / 아이폰 실기 ✅ | ✅ 완료 |
| 3 | **번역 루프 이전** (`translateItems`+`requestGroups`+재시도) | 파이프라인 전체가 새 경로 | 세그먼트 수·소요시간 전후 비교 | ⬜ |
| 4 | **세션 상태·진행률·취소 이전** (`translationState` 제거 포함) | background가 stateless 완성 | 진행률 11개 지점 픽스처, 취소·Undo 수동 | ⬜ |
| 5 | **`persistent: false` 전환 + iOS 실기** | 이식 완료 | macOS 회귀 + 아이폰 E2E | ⬜ |

> **2026-07-26 계획 변경 — 2단계를 "최소 변경으로 먼저 돌려보기"로 교체했다.** 원래 2단계(필터·브리프 이전)는 `persistent: true`를 유지하므로 **아이폰에서 확인할 게 아무것도 없었다** — 5단계까지 가야 처음으로 실기 검증이 가능한 구조였다. 대신 세션 지속 keepalive + `persistent: false`라는 훨씬 작은 변경으로 곧장 실기에 올렸고, **그것만으로 아이폰에서 실제 번역이 동작했다**(`docs/ios-portability.md` §0 5차).
>
> 따라서 **§2~§4(오케스트레이션 주도권 이전)는 iOS 이식의 필수 조건이 아니다.** 아래 3~5단계는 "필요해서 하는 일"에서 "견고성을 위해 선택할 수 있는 일"로 성격이 바뀌었다. 판단 기준은 §11.

> 원래 1·2단계를 "keepalive 헬퍼"와 "`llm-request` 프록시 신설"로 나눴으나, **구현해보니 둘이 분리되지 않았다** — 핑의 `requestId`가 `llm-request`에서 나오므로 keepalive만 따로 만들면 검증할 대상이 없다. 그래서 1단계를 "메커니즘 전체(양쪽 배선 + 테스트)"로 묶고, 프록시는 첫 소비자(필터·브리프)와 함께 2단계로 내렸다. 프록시를 소비자 없이 만들면 end-to-end 검증이 불가능해 §8의 조건 3을 못 지킨다.

2단계를 필터·브리프부터 잡은 이유: 파이프라인에서 가장 독립적이고 **fail-open이라 실패해도 세션이 안 죽는다.** 새 경로에 문제가 있어도 번역은 계속되므로 위험이 가장 낮은 시험대다.

## 9. 테스트

`CLAUDE.md`에 기록된 제약을 그대로 따른다 — node 없음, `osascript -l JavaScript`로 실행, **함수는 최상위 선언 + 닫는 중괄호 컬럼 0**이어야 소스에서 추출 가능.

- **이동하는 테스트**: `test/background-logic.test.js`의 오케스트레이션 관련 케이스(세션 배선, 필터 병렬 발사, 진행률 보고)는 content script 쪽으로 옮겨야 한다. 순수 파싱 함수(`parseFilterDecisions`, `parseBrief`, `parseLineTranslations`, `buildSystemPrompt`) 테스트는 §7-① (a)를 택하면 그대로 남는다
- **새로 필요한 테스트**:
  - `callLlm` 헬퍼가 `finally`에서 `clearInterval`을 반드시 부르는가 (성공/실패/예외 3경로)
  - 취소 플래그가 다음 그룹 착수를 막는가, 진행 중 응답을 버리는가
  - 진행률 11개 보고 지점의 문구·percent가 이동 후에도 동일한가 (`CLAUDE.md` 표를 그대로 픽스처로)
  - popup이 content script 무응답(`undefined`)을 "번역 불가 페이지"로 판별하는가
- **수동 E2E**: `test-page.html`(http 서빙 필수) + iOS 실기. iOS는 §6의 비교 항목을 동일하게 확인

## 11. 3~5단계를 계속할 것인가 (2026-07-26 이후 판단 기준)

2단계만으로 iOS가 동작하므로, 나머지는 **필요가 아니라 선택**이다. 아래 중 하나라도 걸리면 진행할 근거가 된다.

| 신호 | 의미 |
|---|---|
| ~~단일 요청 5분 초과가 죽는다~~ | ✅ **해소됨** (2026-07-26). 원인은 fetch 길이가 아니라 메시지 채널을 붙든 구조였고, 즉시 ack로 고친 뒤 **455초 요청 완주** 확인. 이 신호는 더 이상 3단계의 근거가 아니다 |
| **화면 끄기·앱 전환 후 복귀 시 이어받기가 필요하다** | iOS가 Safari를 suspend하면 어떤 설계로도 진행은 못 하지만, 재설계는 **복귀 후 남은 그룹부터 이어 돌기**를 가능하게 한다. 현재는 세션이 깨진다 → 이게 지금 3단계의 **주된** 근거 |
| 유휴 외의 이유로 background가 죽는 사례가 실제로 관측됨 | 메모리 압박·OS 종료 등. keepalive로는 못 막으므로 재개 가능한 구조가 필요 |
| 큰 페이지에서 메모리 한도에 걸림 | §3. 세션을 잘게 쪼개 즉시 커밋하는 구조가 완화책 |
| 전부 문제없음 | **3~5단계 보류.** 벤더 권장(종료 견디기·상태 영속화)에는 어긋나지만, 실측상 필요 없는 복잡도를 미리 지불하지 않는다 |

보류하더라도 1단계의 `callLlm`/`inFlight` 배선은 남겨둔다 — 나중에 3단계를 시작할 때의 진입점이고, 지금도 죽은 코드일 뿐 해가 없다.

## 10. 범위 밖

- 메모리 한도(`docs/ios-portability.md` §3) — 이식을 막는 종류가 아니라 큰 페이지에서 품질을 떨어뜨리는 종류. 구현 중 실측
- iOS 옵션 페이지 UI 조정(2열 레이아웃이 아이폰 폭에서 안 됨) — 독립 작업
- `reasoningEffort`의 Gemma 지원, 원격 서버 실측 — 이 재설계와 무관
