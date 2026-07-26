# 설정 전용 페이지(options page) 분리 설계

날짜: 2026-07-26
상태: **구현 완료** (설계 확정 → 구현. 구현 중 조정된 부분은 본문에 인용 블록으로 표시)

## 배경과 문제

`popup/popup.html`의 설정 폼이 11개 항목까지 늘었다 (`lmStudioUrl`, `model`, `maxSegmentChars`, `nodeFallback`, `filterEnabled`, `contextEnabled`, `maxConcurrentRequests`, `maxTokens`, `apiTimeout`, `reasoningEffort` + 주 화면의 `sourceLang`/`translationMode`). 문제는 셋:

1. **공간** — 접히는 패널(`#settingsPanel`)이 열리면 Translate/Undo/Cancel 버튼과 진행률 줄이 아래로 밀린다. 설명문을 붙일 자리가 없어서 `maxConcurrentRequests` 같은 항목은 "서버 병렬 설정과 맞출 것" 같은 필수 힌트조차 짧은 placeholder로만 들어간다.
2. **수명** — 팝업은 ephemeral 문서다. 설정 편집 중 포커스를 잃으면(다른 창 클릭 등) JS 컨텍스트가 통째로 사라져 미저장 입력이 날아간다. 설정처럼 "한 번 앉아서 맞추는" 작업에 부적합한 표면.
3. **역할 혼재** — 팝업은 "지금 이 탭을 번역한다"는 액션 표면인데, 페이지당 한 번도 안 바꾸는 서버 주소·타임아웃 같은 것과 섞여 있다.

Chrome의 `chrome://settings`처럼 별도 페이지(extension options page)로 분리한다.

## 결정 요약

| 결정 | 선택 |
|---|---|
| 분리 경계 | **실행 표면만 팝업에** — 설정 입력 필드 11개 전부 options 페이지로. `sourceLang`/`translationMode`만 팝업에 **중복** 노출(양쪽 편집 가능) |
| 파일 구성 | `options/options.{html,js,css}` — `popup/`과 대칭 |
| 레이아웃 | **2열 마스터-디테일** — 좌측 섹션 목록, 우측 해당 섹션 설정 (§6) |
| 여는 방법 | `chrome.tabs.create(chrome.runtime.getURL(...))` 주 경로 + `options_ui` 선언 병행 (Safari 대응) |
| 설정 버튼 위치 | 팝업의 현재 `#btnSettings` 자리 유지 (주 버튼 아래) |
| 저장 규약 | **부분 갱신** `writeSettings(patch)` — get → merge → set. 전체 객체 통째 쓰기 폐지 |
| 페이지 간 동기화 | `chrome.storage.onChanged` 리스너 — 중복 노출 항목 때문에 **필수**(§4.2) |
| background 설정 신선도 | `handleStartTranslate` 진입 시 `await loadSettings()` 재로드 (§4.3 — **기존 버그 수정 포함**) |
| 저장 UX | 즉시 저장(`change` 이벤트) + "저장됨" 표시. Save 버튼 없음 |
| 용어 중립화 | `lmStudioUrl`→`serverUrl`, `callLMStudioApi`→`callChatCompletions`, UI는 "LLM 서버" (§7) |
| 마이그레이션 | `normalizeSettings(raw)` 순수 함수 — 옛 `lmStudioUrl` 값을 `serverUrl`로 승계 (§7.3) |

## 1. 분리 경계

**팝업**:

```
Translate to Korean / ↩ Undo / ✕ Cancel
● 연결됨 (localhost:1234)                    ← 읽기 전용 표시
▓▓▓▓▓░░░ 62% — 번역 중… (3/8)
원본 언어  [auto  ▾]     ← options에도 중복 노출
번역 모드  [batch ▾]     ← options에도 중복 노출
⚙ 설정 열기 →            ← 현재 #btnSettings 자리 그대로
```

`serverUrl`(옛 `lmStudioUrl`, §7)은 팝업에서 **입력 필드로는 사라지고**, `checkConnection()`이 상태 표시줄에 호스트를 표시하는 용도로만 계속 읽는다.

**options 페이지** — 설정 가능한 값 전부(11개):

| 섹션 | 항목 |
|---|---|
| 번역 | `sourceLang`, `translationMode` (팝업과 공유) |
| 서버 | `serverUrl`, `model` |
| 번역 품질 | `maxSegmentChars`, `filterEnabled`, `contextEnabled`, `nodeFallback` |
| 성능 | `maxConcurrentRequests`, `maxTokens`, `apiTimeout`, `reasoningEffort` |

`#settingsPanel`, `#btnSave`, `btnSettings`의 toggle 핸들러는 팝업에서 제거되고, `btnSettings`는 페이지를 여는 버튼으로 의미가 바뀐다. `popup.css`의 `.settings-panel`/`.setting-row`/`.btn-save` 관련 규칙도 함께 정리.

## 2. 파일 구성

```
options/
  options.html   — <meta charset="UTF-8"> 필수 (한국어 라벨 mojibake 방지)
  options.js     — 섹션 라우팅, 폼 로드/저장, writeSettings(patch), onChanged 동기화
  options.css    — 2열 마스터-디테일 레이아웃 (§6)
```

`manifest.json` 추가:

```json
"options_ui": {
  "page": "options/options.html",
  "open_in_tab": true
}
```

`web_accessible_resources`는 **불필요** — 확장 자신의 탭에서 자기 페이지를 여는 것이라 웹 페이지에 노출할 필요가 없다.

## 3. 여는 방법 (Safari)

`chrome.runtime.openOptionsPage()`는 Safari Web Extension에서 동작이 불확실하다(이 프로젝트가 이미 `background` 스크립트 charset, `tabs.sendMessage` resolve 시맨틱 등에서 Safari 특이동작을 겪은 전례가 있음). 확실한 경로를 주로 쓴다:

```js
btnSettings.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') });
  window.close();  // 팝업은 새 탭이 뜨면 어차피 닫힘
});
```

`options_ui`를 매니페스트에 같이 선언하는 이유는 Safari 확장 관리 UI에서의 진입점을 얻기 위함이지, `openOptionsPage()`를 쓰기 위함이 아니다.

**탭 재사용은 하지 않는다** (열 때마다 새 탭). 이미 열린 옵션 탭을 찾아 활성화하려면 `chrome.tabs.query({url})`이 필요하고, 이는 현재 매니페스트에 없는 `tabs` 권한을 요구한다 — 권한을 늘릴 만한 이득이 아니다.

## 4. 설정 저장 규약 (중요 — 지금 구조 그대로면 버그)

### 4.1 팝업의 전체 덮어쓰기 폐지

현재 `popup.js`는 열릴 때 로드한 자기 스냅샷을 통째로 쓴다 (`popup.js:129`, `:318`, `:323`). 쓰는 쪽이 하나뿐이라 지금은 무해하지만, options 페이지가 두 번째 writer가 되는 순간 stale write가 된다:

```
t0  팝업 열림 → settings 스냅샷 A 로드
t1  options 페이지에서 model 변경 → 저장 (B)
t2  팝업에서 원본 언어 드롭다운 변경 → 스냅샷 A를 통째로 set → t1의 model 변경분 소실
```

양쪽 다 **부분 갱신**으로 전환한다. 두 페이지에 각각 같은 헬퍼를 둔다 (이 프로젝트엔 모듈 시스템이 없어 `countUnicodeRange`가 `background.js`/`content.js`에 중복 존재하는 것과 같은 이유):

```js
function writeSettings(patch, done) {
  chrome.storage.local.get('settings', (data) => {
    const merged = { ...DEFAULT_SETTINGS, ...(data.settings || {}), ...patch };
    chrome.storage.local.set({ settings: merged }, () => done && done(chrome.runtime.lastError));
  });
}
```

- 페이지 **내부** 연속 저장(체크박스 연타 등)의 RMW 유실은 `background.js#updateTranslationState()`와 같은 promise 체인 뮤텍스로 직렬화한다.
- 페이지 **간** 경합은 완전히는 못 막지만, 창이 get→set 사이 수 ms로 좁아지고 손실 범위도 "동시에 편집한 그 필드"로 한정된다. 사용자 클릭 주도 저장이라 실질적 위험 없음.

### 4.2 팝업↔페이지 동기화 (중복 노출 때문에 필수)

`sourceLang`/`translationMode`가 팝업과 options 양쪽에 있으므로, 한쪽 변경이 다른 쪽 폼에 반영되지 않으면 **화면에 서로 다른 값이 동시에 보인다**. 양쪽 모두 `chrome.storage.onChanged`(area `local`, key `settings`)를 듣고 폼 값을 갱신한다.

```js
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  applySettingsToForm({ ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) });
});
```

- **자기 자신이 쓴 변경도 되돌아온다.** 편집 중인 필드를 덮어써 커서가 튀지 않도록, `document.activeElement`인 입력은 갱신에서 제외한다.
- **팝업 쪽 추가 처리**: `serverUrl`이 바뀌면 상태 표시줄이 옛 URL 기준으로 남으므로 `checkConnection()`을 다시 돌린다(§1의 읽기 전용 표시를 신선하게 유지 — 예전 §9의 보류 항목을 여기서 흡수).
- **Safari에서 `onChanged` 신뢰성은 검증 안 된 영역**이다. 이 리스너가 안 오면 "열려 있는 다른 창의 표시가 낡는" 정도로만 열화되고, 저장값 자체와 번역 동작은 §4.1·§4.3이 독립적으로 보장한다. 수동 테스트 항목에 포함(§8).

### 4.3 background의 설정 신선도 — **기존 버그**

`background.js#loadSettings()`는 **기동 시 단 한 번만** 호출된다(`background.js:182`, 다른 호출부 없음). 그런데도 지금 정상 동작하는 이유는 팝업이 `start-translate`에 매번 자기 메모리의 **전체** settings를 실어 보내고(`popup.js:207`), `handleStartTranslate`가 `{...settings, ...incomingSettings}`로 덮어쓰기 때문이다(`background.js:256`). 즉 background의 자체 `settings`는 사실상 안 쓰이고 있다.

팝업에서 서버·튜닝 항목을 빼면 이 가림막이 사라진다 — options 페이지에서 `model`을 바꿔도 background는 **기동 시점의 옛 model**로 요청하게 된다.

**수정**: `handleStartTranslate` 진입 시 재로드한다.

```js
async function handleStartTranslate(tabId, incomingSettings) {
  ...
  await loadSettings();                                   // ← 추가
  const mergedSettings = { ...settings, ...incomingSettings };
```

`storage.onChanged` 리스너 대신 이 방식을 고르는 이유: 세션 시작 시점에 결정적으로 신선하고, Safari의 이벤트 전달 신뢰성에 의존하지 않는다. 한 줄이고 비용은 세션당 storage 읽기 1회. (§4.2의 리스너는 **화면 표시 동기화** 전용이고, 번역이 쓰는 실제 값의 신선도는 이 재로드가 단독으로 보장한다 — 역할이 겹치지 않는다.)

`incomingSettings`는 팝업이 계속 보내되 내용이 `{sourceLang, translationMode}`로 줄어든다 — `background.js:255`의 주석 "incoming은 부분 설정일 수 있음"이 이미 이 계약을 예고하고 있어 코드 변경은 팝업 쪽 한 곳뿐이다.

### 4.4 DEFAULT_SETTINGS 중복

현재 `popup.js:14`, `background.js#loadSettings` 내부 리터럴, `content.js`(세그먼트 예산용 일부) 세 곳에 기본값이 흩어져 있다. options 페이지가 네 번째가 된다. 이번 작업에서 통합하지는 않되(모듈 시스템 부재 + 회귀 위험), **options 페이지의 리터럴은 `popup.js`의 것과 키·값이 정확히 일치**해야 한다. 향후 `defaults.js`를 만들어 `background.html`/양쪽 페이지 HTML에서 먼저 로드하는 방식으로 통합 가능 (범위 밖).

§7.3의 `normalizeSettings`도 같은 4곳에 중복 배치된다. 통합 모듈을 만든다면 `DEFAULT_SETTINGS` + `normalizeSettings` + `writeSettings` 셋이 한 덩어리로 가는 게 자연스럽다.

> 구현 시 보강: 중복이 어긋나는 걸 사람 눈에 맡기지 않도록, `test/options-logic.test.js`가 세 파일에서 `DEFAULT_SETTINGS` 리터럴을 추출·평가해 키 집합과 값이 일치하는지 검사한다. `content.js`는 `maxSegmentChars`만 소비하는 부분 기본값이라 비교 대상에서 제외.

### 4.5 (구현 중 발견) 팝업의 연결 확인이 항상 기본 URL을 쓰던 버그

`popup.js`는 최상위에서 `loadSettings(); checkConnection();`을 나란히 호출했다. `loadSettings`는 `chrome.storage.local.get`의 **콜백**에서 값을 채우므로, 동기적으로 바로 이어 실행되는 `checkConnection()`은 항상 `DEFAULT_SETTINGS`의 `http://localhost:1234`를 찌른다 — 사용자가 다른 주소를 설정해뒀다면 상태 표시줄이 엉뚱한 서버를 기준으로 표시됐다.

번역 자체는 background가 자기 설정으로 요청하므로 영향이 없었고 표시만 틀렸다. `serverUrl`을 읽는 팝업의 유일한 지점이 이 함수가 되면서 드러나 함께 고쳤다 — `checkConnection()` 호출을 `loadSettings`의 storage 콜백 안으로 옮김.

## 5. 저장 UX

Save 버튼 없이 **즉시 저장**한다. Save 버튼을 유지하면 "미저장 상태로 탭을 떠남" + "팝업이 들고 있는 스냅샷과 어긋남" 문제가 그대로 남는다.

- 체크박스/`<select>`: `change` 이벤트에 즉시 `writeSettings({key: value})`
- 텍스트/숫자 입력(`serverUrl`, `model`, 숫자 4종): `input`이 아니라 **`change`**(blur 또는 Enter)에 저장 — 키 입력마다 storage에 쓰지 않기 위함
- 피드백: 우측 패널 상단(또는 항목 옆)에 "저장됨" 문구를 2초 표시 — 팝업의 `showStatus`/`hideStatus`와 같은 수명
- 숫자 필드 정규화는 팝업의 기존 규칙을 그대로 옮긴다 — `parseInt(v) || 0`, `maxConcurrentRequests`만 `|| 1`. 클램프는 지금처럼 소비 시점(`effectiveMaxConcurrent`, `effectiveMaxSegmentChars`)에서 하고 저장값은 날것 그대로 둔다(기존 동작 보존)

## 6. 2열 마스터-디테일 레이아웃

좌측에 섹션 목록, 우측에 선택된 섹션의 설정만 표시한다. 항목이 11개라 한 화면에 다 늘어놓으면 다시 "긴 목록"이 되고, 섹션을 나누면 항목마다 설명문을 넉넉히 붙일 수 있다.

```
┌──────────────────┬───────────────────────────────────────────────┐
│  Local Translate │  서버                                          │
│                  │                                               │
│  번역            │  서버 주소                                     │
│▶ 서버            │  [ http://localhost:1234              ]       │
│  번역 품질       │  로컬 LLM 서버 주소 (LM Studio, vLLM, Ollama). │
│  성능            │  클라우드 API는 쓰지 않음.                      │
│                  │                                               │
│                  │  모델                                          │
│                  │  [ qwen3:8b                           ]       │
│                  │  서버에 로드된 모델 이름.                       │
│                  │                                               │
│                  │                                  저장됨 ✓      │
└──────────────────┴───────────────────────────────────────────────┘
```

- **섹션 4개**: 번역 / 서버 / 번역 품질 / 성능 (§1 표와 동일)
- **전환은 클라이언트 사이드** — 섹션 패널 전부를 DOM에 두고 `hidden` 토글. 재로드·재요청 없음
- **해시 라우팅** `#server` 등을 지원하고 기본은 첫 섹션(번역). 팝업이 특정 섹션을 직접 열 여지를 남기는 것(예: 연결 실패 시 `#server`로 바로 보내기 — 실제 사용은 범위 밖)
- **좁은 창**: 사이드바를 상단 가로 탭으로 접는 단일 브레이크포인트 하나만 둔다. 옵션 페이지는 일반 탭이라 폭이 충분한 게 보통 — 과설계 금지
- **폭**: 컨텐츠 최대폭을 두고 가운데 정렬(전폭 늘어짐 방지). 사이드바는 고정폭
- 팝업의 기존 색/타이포는 이어받되 컴팩트한 간격은 완화한다 (설명문이 들어갈 여백 확보)

## 7. 용어 중립화 (백엔드 비종속)

백엔드가 항상 LM Studio는 아니다 — vLLM/Ollama 전환이 이미 예정되어 있고, `reasoningEffort` 배선도 그 전제로 들어갔다. 지금 안 바꾸면 옵션 페이지에 `LM Studio URL` 라벨을 **새로** 심게 되므로 이번 작업에 함께 포함한다.

세 백엔드 모두 OpenAI 호환 `/v1/chat/completions`를 쓰므로, 이름은 "업체"가 아니라 "역할/행위" 기준으로 짓는다. `llmSemaphore`·`acquireLlmSlot`은 이미 중립적이라 **그대로 둔다**.

### 7.1 코드 식별자

| 현재 | 변경 | 위치 |
|---|---|---|
| `lmStudioUrl` | `serverUrl` | `popup.js:15,44,100,116,149` · `background.js:20,194,541,824,995` · `content.js:45` + 신설 `options.js` |
| `callLMStudioApi` | `callChatCompletions` | `background.js:994` 정의, `:945` 호출, `background-logic.test.js` 4곳(소스 문자열 검증이라 **같이 안 고치면 테스트가 깨짐**) |

`background.js:5`, `content.js:5`의 헤더 주석과 `background.js:46,992,1011`의 구획 주석도 함께 정리.

### 7.2 사용자 노출 문구 — "LLM 서버"

상태 표시줄은 제품명 대신 **실제 호스트**를 보여준다. 백엔드가 무엇이든 문구가 틀리지 않고, 여러 서버를 오갈 때 어디에 붙었는지가 바로 보인다.

| 위치 | 현재 | 변경 |
|---|---|---|
| `popup.html:27`, `popup.js:142` | `LM Studio 확인 중...` | `LLM 서버 확인 중...` |
| `popup.js:161,229` | `LM Studio 연결됨 (http://localhost:1234)` | `연결됨 (localhost:1234)` — 스킴 제거, host:port만 |
| `popup.js:145,165` | `LM Studio 연결 실패` | `연결 실패 — LLM 서버에 닿지 않음` |
| `popup.js:231` | `LM Studio 연결 끊김` | `LLM 서버 연결 끊김` |
| `popup.html:58` | `LM Studio URL` 라벨 | options로 이동 → `서버 주소` + 설명문 `로컬 LLM 서버 주소 (LM Studio, vLLM, Ollama 등)` |
| `popup.html:94` | `LM Studio 서버의 병렬 처리 설정과 맞출 것…` | `LLM 서버의 병렬 처리 설정과 맞출 것…` (options로 이동) |
| `background.js:1098` | `(타임아웃 — LM Studio 응답이 너무 느림)` | `(타임아웃 — LLM 서버 응답이 너무 느림)` |
| `background.js:1099` | `(CORS — LM Studio 설정에서 "Allow all origins" 체크)` | `(CORS — LLM 서버 설정에서 교차 출처 요청 허용 필요. LM Studio는 "Allow all origins")` |
| `manifest.json:5` | `…using local LM Studio — no cloud API needed` | `…using a local LLM server — no cloud API needed` |

CORS 힌트만 제품명을 남긴다 — 조치 방법이 LM Studio에서만 그 UI 문구이고, 지금 사용자의 실제 백엔드이기 때문. "일반 원칙 + 구체 예시" 형태로 둔다.

### 7.3 마이그레이션

키 이름이 바뀌므로 이미 저장된 `lmStudioUrl` 값을 승계해야 한다. 읽기 경로 한 곳(순수 함수)에서 처리한다:

```js
function normalizeSettings(raw) {
  const s = { ...(raw || {}) };
  if (s.serverUrl === undefined && typeof s.lmStudioUrl === 'string') {
    s.serverUrl = s.lmStudioUrl;
  }
  delete s.lmStudioUrl;
  return s;
}
```

> 구현 시 조정: 기본값 채우기를 이 함수에서 빼고 **옛 키 승계 단일 책임**으로 좁혔다. 호출부가 `normalizeSettings({ ...DEFAULT_SETTINGS, ...(data.settings || {}) })` 형태로 스프레드를 담당한다. 이유는 `content.js`가 완전한 `DEFAULT_SETTINGS`를 갖지 않는 부분 기본값 컨텍스트라서 — 함수 안에 defaults를 넣으면 네 곳의 구현이 서로 달라진다. 지금은 네 파일의 함수 본문이 문자 그대로 동일하고, 그 동작 일치를 `test/options-logic.test.js`가 검증한다.

- **적용 지점**: `popup.js#loadSettings`, `options.js#loadSettings`, `background.js#loadSettings`, `content.js#loadSettings`, `background.js#handleStartTranslate`의 병합, 그리고 §4.1 `writeSettings`의 merge — 즉 `settings`를 읽는 **모든** 곳. 어느 하나라도 빠지면 그 컨텍스트만 기본 URL로 되돌아간다
- **쓰기 시 옛 키가 자연 소멸한다**: `writeSettings`가 `normalizeSettings` 결과를 저장하므로 첫 저장 시점에 `lmStudioUrl`이 storage에서 사라진다. 별도 정리 코드 불필요
- **`serverUrl`이 이미 있으면 옛 키는 무시**한다(우선순위 명시) — 다운그레이드 후 재업그레이드 같은 순서에서 옛 값이 새 값을 덮어쓰지 않도록
- 옛 `batchSize` 잔존값은 읽는 코드가 없어 그대로 무시된다 (기존과 동일)

### 7.4 문서 범위

**고침**: `CLAUDE.md`, `ARCHITECTURE.md`, `REQUIREMENTS.md`, `manifest.json` description, 소스 주석, 이 설계안.

**안 고침**: `docs/superpowers/plans/*.md`(4개), 기존 `docs/superpowers/specs/*.md`(4개), `docs/ios-portability.md`. 날짜가 박힌 과거 결정 기록이고, 그 시점엔 실제로 LM Studio가 유일한 전제였다 — 예컨대 2026-07-20 동시성 설계의 "LM Studio가 병렬 추론을 지원하는 환경"은 당시 실측 근거라 바꾸면 맥락이 어긋난다.

## 8. 테스트

- **자동** (`osascript -l JavaScript`, node 없음) — 결과: `test/options-logic.test.js` 16개 신설 + `background-logic.test.js` 58→70개, 전체 117→145개 통과
  - `normalizeSettings(raw)` (§7.3) — 옛 `lmStudioUrl` 승계, `serverUrl` 존재 시 옛 키 무시, 결과에 `lmStudioUrl` 부재, 비문자열·null 입력 안전. **네 파일의 구현이 모두 같게 동작하는지**까지 검증
  - `DEFAULT_SETTINGS` 3파일(popup/options/background) 키·값 일치, 은퇴 키(`batchSize`)·옛 키 부활 방지, `FIELDS` 정의가 설정 키를 빠짐없이 덮는지
  - `readFieldValue` 폼 값 정규화(숫자 `|| 0`·동시 요청 수만 `|| 1`, 텍스트 trim·빈 값 기본값 복귀, 체크박스), `sectionFromHash` 라우팅
  - `background-logic.test.js`에 "`handleStartTranslate`가 세션마다 설정을 재로드한다"(§4.3) 배선 테스트 추가. 기존 `callLMStudioApi` 문자열 검증 4곳은 `callChatCompletions`로 갱신 (§7.1)
  - **하니스 제약: 함수는 최상위 선언 + 닫는 중괄호가 컬럼 0**

  > 구현 시 조정: `writeSettings`의 **비동기** 병합 자체는 이 하니스로 검증하지 않는다 — JSC 동기 러너에서 promise 콜백 플러시가 보장되지 않기 때문(세마포어를 콜백 동기 코어로 만든 것과 같은 제약). 대신 실제 위험인 "전체 객체 통째 저장"을 문자열 수준에서 막았다: `storage.local.set({ settings })` 부재, `get('settings')` 선행, `...(data.settings || {}), ...patch` 순서, `settingsWriteChain` 직렬화를 각각 검증.
- **수동**:
  1. options에서 `model` 변경 → 팝업 재오픈 없이 바로 번역 → 새 model로 요청되는지 background 로그로 확인 (§4.3 회귀 가드)
  2. 팝업·options 동시에 열고 각각 다른 항목 변경 → 양쪽 다 살아남는지 (§4.1)
  3. 팝업·options 동시에 열고 `sourceLang`을 한쪽에서 변경 → 다른 쪽 폼이 따라오는지, `lmStudioUrl` 변경 시 팝업 상태 표시줄이 재검사되는지 (§4.2)
  4. options에서 텍스트 입력 중 다른 창이 같은 키를 바꿔도 커서가 안 튀는지 (§4.2 activeElement 제외)
  5. Safari에서 `⚙ 설정 열기`가 실제로 탭을 여는지, 섹션 전환·해시 라우팅 동작 (§6)
  6. 한국어 라벨 mojibake 없는지 (charset)
  7. 팝업을 열자마자 상태 표시줄이 **설정한 서버** 기준으로 확인되는지 (아래 §4.5)
  8. **리네임 전 버전에서 설정해둔 URL이 그대로 살아있는지** — 옛 코드로 저장 → 새 코드 로드 → options의 `서버 주소`에 옛 값이 보이고 번역도 그 주소로 나가는지 (§7.3)

## 9. 범위 밖 (후속 검토)

- 옵션 페이지의 `/v1/models` 모델 드롭다운, 연결 테스트 버튼, "기본값으로 복원" 버튼 — 공간이 생기면서 가능해지는 것들이지만 이번 이동 작업과 분리
- `DEFAULT_SETTINGS` 공유 모듈화 (§4.4)
- 팝업에서 연결 실패 시 options의 `#server` 섹션으로 유도하는 동선 (§6의 해시 라우팅은 배선만 해둠)
