# Local Translate - Korean (Safari Web Extension)

로컬 LM Studio(또는 향후 vLLM/Ollama)에 돌아가는 LLM으로 웹페이지를 한국어로 번역하는 Safari Web Extension. 클라우드 API 없음 — 전부 로컬 추론 서버(`http://localhost:1234` 기본값)에 직접 요청.

요구사항 원문은 `REQUIREMENTS.md` 참고. 이 문서는 "지금 코드가 실제로 어떻게 동작하는지 + 왜 이렇게 됐는지"를 정리한 것.

## 아키텍처

세 개의 실행 컨텍스트가 메시지로 통신한다. **이 구조는 우연이 아니라 Mixed Content 정책 때문에 강제된 것**이므로 되돌리면 안 됨 (아래 "왜 background page인가" 참고).

```
popup (팝업, ephemeral)          background page (persistent)         content script (탭에 주입)
─────────────────────           ──────────────────────────           ──────────────────────
UI만 담당.                       번역 오케스트레이션 전체 담당.          DOM 텍스트 추출/주입만 담당.
설정 읽기/저장.                   LM Studio API 호출 (fetch).           LLM 호출 안 함 (CSP로 막힘).
연결 상태 체크(fetch 직접).       AbortController로 취소 처리.
버튼 클릭 → runtime.sendMessage  chrome.tabs.sendMessage로            chrome.runtime.sendMessage로
  로 background에 위임             content script에 지시                 popup에 진행상황 보고
```

- `popup.js → background.js`: `chrome.runtime.sendMessage()`
- `background.js → content.js`: 반드시 `chrome.tabs.sendMessage(tabId, ...)` — `runtime.sendMessage`는 content script에 절대 안 닿음
- `background.js → popup.js`: `chrome.runtime.sendMessage()` (팝업이 닫혀있으면 그냥 씹힘, 에러 아님)
- `content.js → popup.js`: `chrome.runtime.sendMessage()`

### 왜 background page인가 (Mixed Content)

원래는 content script가 직접 LM Studio를 호출하려 했으나, HTTPS 페이지에서 `fetch('http://localhost:1234/...')`가 브라우저의 Mixed Content 정책으로 차단됨 (사이트 CSP 헤더가 아니라 브라우저 자체 보안 정책 — 어떤 사이트 CSP를 풀어도 못 고침). content script는 호스팅 페이지의 보안 컨텍스트를 그대로 물려받기 때문.

popup/background 페이지는 확장 프로그램의 privileged origin에서 실행되므로 이 제약을 받지 않음. 그래서 번역 오케스트레이션 전체를 `background.js`(persistent background page)로 옮김. popup은 닫히면 JS 컨텍스트가 통째로 사라지는 ephemeral 문서라 오케스트레이션을 맡길 수 없었음.

### 왜 background.html로 감쌌는가 (Safari charset 버그)

`manifest.json`에서 `"background": {"scripts": ["background.js"]}`처럼 스크립트를 직접 지정하면 Safari가 감싸는 HTML 문서 없이 로드하는데, 이 경우 charset 선언할 곳이 없어서 Safari가 기본값(Western Latin-1)으로 해석 — 소스에 박혀있는 한국어 문자열이 전부 mojibake로 깨짐. 파일 자체는 UTF-8로 저장되어 있었음 (`file -I`로 확인).

해결: `background.html`을 새로 만들어서 `<meta charset="UTF-8">` + `<script charset="utf-8" src="background.js">`로 감싸고, `manifest.json`을 `"background": {"page": "background.html", "persistent": true}`로 변경. (Apple Developer Forums thread #660798 참고)

## 파일별 책임

| 파일 | 역할 |
|---|---|
| `manifest.json` | MV2. `background.page: "background.html"`, `persistent: true`. content_scripts는 모든 `http(s)://*/*`에 `document_idle`로 주입 |
| `background.html` | `background.js`를 감싸는 얇은 wrapper (charset 고정용, 로직 없음) |
| `background.js` | 번역 오케스트레이션 전체: 메시지 리스너, LM Studio API 호출, 번역 파싱, 언어 감지, 취소 처리 |
| `popup/popup.html`, `popup.js`, `popup.css` | UI만. 설정 폼, 상태 표시, 버튼 3개(Translate/Undo/Cancel) |
| `content.js`, `content.css` | DOM 텍스트 노드 추출(TreeWalker), 번역 결과 주입, Undo(원문 복원), 페이지 하단 progress bar |
| `test-page.html` | 수동 테스트용 로컬 픽스처 페이지 |

## 메시지 프로토콜

**popup → background**
- `{action: 'start-translate', tabId, settings}` — 번역 시작
- `{action: 'cancel-translate'}` — 진행 중인 번역 취소

**background → content** (`chrome.tabs.sendMessage`, content script 없으면 `.catch(() => {})`으로 무시)
- `{action: 'extract-nodes'}` → content가 텍스트 노드 배열 `sendResponse`
- `{action: 'inject-translations', translations}` — 번역 결과 DOM에 주입
- `{action: 'showProgress' | 'hideProgress'}`, `{action: 'setProgress', percent, text}` — 페이지 하단 progress bar
- `{action: 'undo'}` — 원문 복원

**background → popup** (`chrome.runtime.sendMessage`, 팝업 닫혀있으면 그냥 안 옴)
- `{action: 'progress', current, total, segment}`
- `{action: 'done', segments}`
- `{action: 'error', message}` — 사용자 취소도 이 채널로 옴 (`message: '번역이 취소되었습니다.'`)

**content → popup**
- `{action: 'undone'}`

## 번역 파이프라인

1. `content.js#extractTextNodes()` — TreeWalker로 `SCRIPT/STYLE/NOSCRIPT/PRE/CODE/TEXTAREA/INPUT/BUTTON/SELECT/IFRAME` 제외, `translate="no"` 제외, 안 보이는 요소 제외, 1500자 넘으면 `splitLongText()`로 무손실 분할(`parts.join('') === 원문` 보장, 공백/줄바꿈 조각은 번역 세그먼트에서 제외). 분할 조각들은 같은 텍스트 노드를 참조하며 `parts`/`partIndex`/`originalFull`을 함께 `originalMap`에 저장 — 주입 시 재조립과 Undo 전문 복원에 사용. 각 세그먼트에 `trans_<id>_<random>` ID 부여. **재번역 방지는 `translatedNodes`(WeakSet, 노드 실체 기준)** — DOM 속성에 흔적을 남기지 않으므로 동적으로 추가된 새 노드(더보기/무한스크롤/채팅, 프레임워크 리렌더 포함)는 자동으로 번역 대상이 되고, Undo 시 WeakSet에서 제거되어 재번역 가능해짐. 조상 요소에 플래그를 찍는 방식으로 되돌리지 말 것 — 같은 컨테이너에 나중에 추가된 텍스트까지 부당하게 스킵됨
2. `background.js#detectLanguage()` — 첫 노드 텍스트로 휴리스틱 언어 감지(유니코드 범위 비율). `sourceLang: 'auto'`일 때만 사용
3. 번역 모드:
   - **batch**: `settings.batchSize`(기본 3)개씩 묶어서 순차 요청, 배치마다 progress 보고
   - **full**: 전체 텍스트를 한 번에 요청. 인덱스 누락 감지되면 자동으로 batch mode로 폴백(전체 재시도, 처음 시도한 full 요청은 버려짐 — 알려진 비효율, 아래 "알려진 이슈" 참고)
4. `background.js#callLMStudioApi()` — LM Studio `/v1/chat/completions` 호출. 번호 매긴 라인 포맷(`0: text\n1: text...`) 사용 — JSON 배열/객체보다 약한 모델에서 안정적이고, 인덱스별 누락 감지가 쉬움
5. `background.js#parseLineTranslations()` — 응답을 라인 파싱, 누락 인덱스 수집. markdown 코드펜스(` ``` `) 자동 제거
6. `content.js#injectTranslations()` — `id`로 원본 노드 찾아 `textContent` 교체. SPA에서 노드가 이미 DOM에서 빠졌으면(`!node.isConnected`) 스킵. **분할 노드는 조각별로 바로 쓰면 서로 덮어쓰므로**(같은 노드 참조) `pendingSplits`에 노드 단위로 모았다가 `reassembleParts()`로 한 번에 재조립해서 기록 — 누락 조각은 원문 유지, 원문 조각 끝 공백(구분자)은 번역 뒤에 복원

### 시스템 프롬프트 설계 (중요 — 건드릴 때 주의)

포맷 엄격성과 번역 자연스러움이 서로 경쟁하는 관계라는 걸 실측으로 확인함:
- 처음엔 포맷 규칙만 있었음 → 번역이 "기계번역 티" 심하게 남 (직역, 문맥 무시)
- 자연스러운 번역 지시를 길게 추가했더니 → 작은 모델에서 인덱스 누락 발생 (특히 full mode, 40개 항목 한 번에 보낼 때)
- 현재 절충안: 스타일 지시는 한 문장으로 짧게, 포맷 규칙(특히 "정확히 N줄" 요구)은 프롬프트 **맨 끝**에 동적으로 `${texts.length}` 값을 박아서 재강조 (recency 효과 — 모델이 프롬프트 뒷부분 지시를 더 잘 따르는 경향 이용)

이 균형을 다시 깨는 방향(스타일 지시 늘리기, 포맷 강조 줄이기)으로 수정할 땐 반드시 **작은/약한 모델 + full mode + 항목 수 많은 페이지**로 회귀 테스트할 것.

## 설정 스키마 (`chrome.storage.local.settings`)

```js
{
  lmStudioUrl: 'http://localhost:1234',
  model: 'qwen3:8b',
  batchSize: 3,              // 1-15, full mode에서는 무시됨
  sourceLang: 'auto',        // 'auto'|'en'|'ja'|'zh'|'de'|'fr'|'es'
  translationMode: 'batch',  // 'batch'|'full'
  maxTokens: 0,              // 0 = 자동 계산 (아래 참고)
  apiTimeout: 0,             // 0 = 자동 계산
  reasoningEffort: 'none',   // 'none'|'low'|'medium'|'high'
}
```

- `maxTokens`/`apiTimeout` 자동 계산: `autoMaxTokens = max(2048, 1024 + totalChars*20)`, `autoTimeout = min(600000, 20000 + totalChars*500)` (최대 10분)
- `reasoningEffort`: OpenAI 표준 필드명 `reasoning_effort`를 body에 그대로 추가만 함. **모델별 분기 로직 없음 — 의도적임.** vLLM/Ollama의 OpenAI 호환 엔드포인트는 이 필드를 받아서 서버가 알아서 모델별로 내부 변환(vLLM: `enable_thinking` 자동 주입, Ollama: 내부 `think` 필드로 매핑)해줌. LiteLLM 소스를 직접 까본 결과, LiteLLM도 self-hosted 모델(Ollama/vLLM 경유)에 대해서는 모델별 매핑 코드를 안 짜고 그냥 이 필드를 통과시키기만 함 — 그러니 이 프로젝트도 모델명으로 분기하는 대신 표준 필드만 통과시키는 걸로 결정함.
- **LM Studio는 현재 이 필드를 안정적으로 지원 안 함** (공식 문서 미기재, gpt-oss 한정 지원도 API 값이 무시되고 UI 설정값이 우선되는 미해결 버그 있음 — `lmstudio-bug-tracker#988`). 지금 당장은 켜도 눈에 띄는 효과가 없을 수 있음. vLLM/Ollama로 백엔드를 바꾸면 그때부터 제대로 작동하는 "미래 배선"으로 넣어둔 것.
- Gemma 4는 아예 다른 메커니즘(`<|think|>` 토큰을 system 프롬프트 맨 앞에 직접 삽입 — JSON 파라미터 아님)이라 `reasoning_effort`로 커버 안 됨. 아직 미구현.

## 상태 관리 (Undo/취소 버튼 영속성)

팝업이 닫히면 JS 컨텍스트가 사라지므로, 버튼 상태를 `chrome.storage.local`에 별도 보관:
- `translationInProgress: {tabId}` — 번역 진행 중. 팝업 재오픈 시 Cancel 버튼 표시
- `translationDone: {tabId}` — 번역 완료(되돌리기 가능). 팝업 재오픈 시 Undo 버튼 표시 — **Translate 버튼도 함께 유지됨** (번역 후 동적 추가된 콘텐츠의 추가 번역 허용; 이미 번역된 노드는 content.js의 `translatedNodes` WeakSet이 걸러줌)
- 두 키는 상호 배타적으로 관리됨 (배치 시작 시 `Done` 제거, 완료 시 `InProgress` 제거)

## 취소 흐름 (AbortController)

- `background.js` 전역 `abortController` 변수 — `start-translate`마다 새로 생성
- `cancel-translate` 수신 시 `.abort()` 호출 후 즉시 `abortController = null`
- 타임아웃용 로컬 `AbortController`와 사용자 취소용 전역 signal을 `combineSignals()`로 결합해서 `fetch`에 전달
- 사용자 취소 여부 판별: `err.name === 'AbortError' && abortController === null` (타임아웃이면 전역 `abortController`는 null이 안 됨 — 로컬 타임아웃 controller만 abort됨)
- `combineSignals()`는 `AbortSignal.any()` 우선 사용, 미지원 구버전 Safari는 `addEventListener` → 그것도 안 되면 50ms `setInterval` 폴링까지 단계적 폴백
- 사용자 취소 감지 시 `callLMStudioApi`의 retry 루프를 즉시 `throw`로 탈출 (재시도 대기 없이 바로 종료)

## Safari 특유의 이슈 (재발 방지용 기록)

- **정규식 문자 클래스에 CJK/한글 유니코드 범위를 넣으면 Safari가 `Invalid regular expression`을 던짐.** `countUnicodeRange()`처럼 `charCodeAt` 순회로 직접 범위 비교하는 방식으로 우회함 (`background.js`, `content.js` 둘 다 동일 로직 중복 존재 — 리팩터링 시 공유 모듈로 뺄 수 있으면 좋음)
- **background script는 감싸는 HTML 문서 없이 로드하면 charset이 Latin-1로 기본 설정됨** (위 "왜 background.html로 감쌌는가" 참고)
- `AbortSignal.any()`는 비교적 최근 API — 구버전 Safari 대응 폴백이 `combineSignals()`에 들어있음 (검증 안 됨, 실제 구버전에서 테스트 필요)
- **content script가 없는 탭에 `chrome.tabs.sendMessage`를 보내면 Safari는 reject하지 않고 `undefined`로 resolve함** (Chrome은 reject). 그래서 `file://` 페이지(manifest matches가 http/https뿐이라 미주입)에서 번역하면 에러가 아니라 "응답 없음"처럼 보임 — `background.js#classifyExtractedNodes()`가 `undefined`(미주입)와 빈 배열(텍스트 없음)을 구분해서 각각 다른 안내 메시지를 냄

## 알려진 이슈 / 미해결

- **Full mode 인덱스 누락 시 전체 재시도**: 단 하나만 누락돼도 처음 시도한 full 요청을 통째로 버리고 batch mode로 처음부터 다시 돎. 부분 재요청(누락된 인덱스만 다시 묻기)으로 최적화 여지 있음
- **취소 완료 메시지가 에러 UI로 표시됨**: `'번역이 취소되었습니다.'`가 `action: 'error'` + 빨간 에러박스로 뜸. 사용자가 직접 취소한 건데 에러처럼 보임 — 별도 상태(success 스타일)로 분리하면 UX 개선됨
- **Cancel 버튼에 중복클릭 방지 가드 없음**: `btnUndo`는 `disabled` 체크가 있는데 `btnCancel`은 없음. 기능적으로는 무해(background의 `cancelCurrentTranslation()`이 idempotent)하지만 스타일 불일치
- **자동 테스트는 순수 로직만 부분 커버**: Safari Web Extension이라 브라우저 자동화(Playwright 등)는 어려움. `test/content-logic.test.js`가 분할/재조립/Undo 순수 로직을 커버 — repo 루트에서 `osascript -l JavaScript test/content-logic.test.js`로 실행 (macOS 내장 JavaScriptCore, 이 머신엔 node 없음). content.js 소스에서 함수를 텍스트 추출해 평가하는 방식이라 **함수는 최상위 선언 + 닫는 중괄호가 컬럼 0**이어야 추출됨. E2E는 여전히 Safari 개발자 메뉴 수동 리로드 + `test-page.html`(1500자 초과 문단 픽스처 포함)로 수동 확인. **test-page.html은 반드시 http로 서빙해서 열 것** — `python3 -m http.server 8765` 후 `http://localhost:8765/test-page.html`. `file://`로 열면 content script가 주입되지 않아 번역 불가 (위 Safari 이슈 참고)
- **`reasoningEffort`가 Gemma 4에서 작동 안 함**: 위 설정 스키마 섹션 참고. Gemma는 `<|think|>` 토큰 삽입 방식이 필요하고 아직 미구현

## 커밋 컨벤션

`<Verb>: <summary>` 제목 한 줄 + 필요시 영역별 불릿 본문. Verb는 `Add`/`Fix`/`Refactor` 등 관례적 영어 동사, 본문 불릿은 한국어. 예:

```
Fix: cancel short-circuits retry loop, add AbortSignal.any Safari fallback; tune prompt for natural translation

background:
- callLMStudioApi: 사용자 취소(AbortError) 감지 시 retry 루프 즉시 탈출
- combineSignals(): AbortSignal.any 미지원 구버전 Safari 대응 폴백
```
