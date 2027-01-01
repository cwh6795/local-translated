# Local Translate - Korean (Safari Web Extension)

로컬 LLM 서버(LM Studio, 향후 vLLM/Ollama)로 웹페이지를 한국어로 번역하는 Safari Web Extension. 클라우드 API 없음 — 전부 로컬 추론 서버(`http://localhost:1234` 기본값)에 직접 요청.

요구사항 원문은 `REQUIREMENTS.md` 참고. 이 문서는 "지금 코드가 실제로 어떻게 동작하는지 + 왜 이렇게 됐는지"를 정리한 것.

## 아키텍처

세 개의 실행 컨텍스트가 메시지로 통신한다. **이 구조는 우연이 아니라 Mixed Content 정책 때문에 강제된 것**이므로 되돌리면 안 됨 (아래 "왜 background page인가" 참고). 여기에 메시지 흐름 밖에 있는 네 번째 문서로 options 페이지가 있다 — storage에 쓰기만 하고 번역 파이프라인과 직접 통신하지 않음.

```
popup (팝업, ephemeral)          background page (event page)         content script (탭에 주입)
─────────────────────           ──────────────────────────           ──────────────────────
실행 표면만 담당.                 번역 오케스트레이션 전체 담당.          DOM 텍스트 추출/주입만 담당.
실행용 설정·서버·모델.            LLM 서버 API 호출 (fetch).           LLM 호출 안 함 (CSP로 막힘).
연결 상태 체크(fetch 직접).       AbortController로 취소 처리.
버튼 클릭 → runtime.sendMessage  chrome.tabs.sendMessage로            chrome.runtime.sendMessage로
  로 background에 위임             content script에 지시                 popup에 진행상황 보고

options 페이지 (확장 자신의 탭)
──────────────────────────
설정 전부 편집 → chrome.storage.local
메시지 안 주고받음. background가 세션 시작 시 storage에서 읽어감
```

- `popup.js → background.js`: `chrome.runtime.sendMessage()`
- `background.js → content.js`: 반드시 `chrome.tabs.sendMessage(tabId, ...)` — `runtime.sendMessage`는 content script에 절대 안 닿음
- `background.js → popup.js`: `chrome.runtime.sendMessage()` (팝업이 닫혀있으면 그냥 씹힘, 에러 아님)
- `content.js → popup.js`: `chrome.runtime.sendMessage()`

### 왜 background page인가 (Mixed Content)

원래는 content script가 직접 LLM 서버를 호출하려 했으나, HTTPS 페이지에서 `fetch('http://localhost:1234/...')`가 브라우저의 Mixed Content 정책으로 차단됨 (사이트 CSP 헤더가 아니라 브라우저 자체 보안 정책 — 어떤 사이트 CSP를 풀어도 못 고침). content script는 호스팅 페이지의 보안 컨텍스트를 그대로 물려받기 때문.

popup/background 페이지는 확장 프로그램의 privileged origin에서 실행되므로 이 제약을 받지 않음. 그래서 번역 오케스트레이션 전체를 `background.js`(persistent background page)로 옮김. popup은 닫히면 JS 컨텍스트가 통째로 사라지는 ephemeral 문서라 오케스트레이션을 맡길 수 없었음.

### 왜 background.html로 감쌌는가 (Safari charset 버그)

`manifest.json`에서 `"background": {"scripts": ["background.js"]}`처럼 스크립트를 직접 지정하면 Safari가 감싸는 HTML 문서 없이 로드하는데, 이 경우 charset 선언할 곳이 없어서 Safari가 기본값(Western Latin-1)으로 해석 — 소스에 박혀있는 한국어 문자열이 전부 mojibake로 깨짐. 파일 자체는 UTF-8로 저장되어 있었음 (`file -I`로 확인).

해결: `background.html`을 새로 만들어서 `<meta charset="UTF-8">` + `<script charset="utf-8" src="background.js">`로 감싸고, `manifest.json`을 `"background": {"page": "background.html"}`로 변경(당시엔 `persistent: true`였고, 지금은 `false`). (Apple Developer Forums thread #660798 참고)

## 저장소 배치

**확장으로 실제 배포되는 자산은 전부 `src/` 안에만 둔다.** 나머지(문서·테스트·픽스처)는 루트에 남는다.

```
src/            ← Xcode 변환기가 가리키는 곳. 이 안의 것만 앱 번들에 들어간다
  manifest.json  background.html  background.js  content.js  content.css
  icons/  options/  popup/
docs/  test/  spike/  design/  ← 배포물 아님 (design/icons: 아이콘 시안 + 생성기)
CLAUDE.md  ARCHITECTURE.md  REQUIREMENTS.md  test-page.html
```

2026-07-27에 분리했다. 이전엔 확장 자산이 루트에 흩어져 있어서 `xcrun safari-web-extension-converter`가 **repo 전체를 확장 자산으로 등록**했고, 그 결과 `docs/`·`test/`·`spike/`·`CLAUDE.md`가 앱 번들에 그대로 실려 나갔다(필요 180K vs 실제 1.4M). Xcode에서 참조를 지우는 우회도 있었으나 **프로젝트를 재생성하면 원상복귀**되므로, 경계를 저장소 구조 자체에 두는 쪽을 택했다.

- **새 확장 파일은 반드시 `src/` 아래의 기존 폴더(`popup/` 등) 안에** 만들 것. `src/` 바로 아래면 Xcode 프로젝트를 다시 만들어야 한다. 루트에 만들면 번들에 안 들어가고, manifest가 선언만 하고 파일이 없는 상태가 된다(증상: content script 무응답)
- **Xcode 프로젝트는 저장소에 두지 않는다** — 생성물이며 명령 한 줄로 재생성된다. 웹 자산을 복사가 아니라 **원본 경로로 참조**하므로 `src/`를 고치면 Run만으로 반영되지만, repo와 프로젝트 폴더가 같은 부모 아래 형제로 있어야 한다. 재생성 명령·빌드·설치·함정은 **`docs/xcode-build.md`** 참고
- 테스트는 repo 루트에서 실행하며 소스를 `src/` 기준으로 읽는다(`cwd + '/src/background.js'` 등)
- **아이콘은 손으로 고치지 말고 `swift design/icons/make-icons.swift`로 생성**할 것. 채택 색은 파일 상단 `applied`(현재 `blue-purple`)이고, 32px 이하는 가독성 때문에 별도 레이아웃이다. 나머지 색 시안은 `design/icons/`에 보관
- `test-page.html`은 배포물이 아니므로 루트에 남는다 — http 서빙 경로는 그대로 `http://localhost:8765/test-page.html`

## 파일별 책임

경로는 전부 `src/` 기준이다.

| 파일 | 역할 |
|---|---|
| `manifest.json` | MV2. `background.page: "background.html"`, **`persistent: false`**(2026-07-26, iOS 이식 2단계 — 아래 "비영속 background와 세션 keepalive" 참고). content_scripts는 모든 `http(s)://*/*`에 `document_idle`로 주입 |
| `background.html` | `background.js`를 감싸는 얇은 wrapper (charset 고정용, 로직 없음) |
| `background.js` | 번역 오케스트레이션 전체: 메시지 리스너, LLM 서버 API 호출, 번역 파싱, 언어 감지, 취소 처리 |
| `popup/popup.html`, `popup.js`, `popup.css` | 실행 표면. 위에서부터 연결 상태와 `설정`, 번역(또는 취소)·질문하기, 번역이 남아 있으면 `원문 보기`·`새로 번역`, 진행률·알림, 설정 묶음 둘(서버·모델·Reasoning / 원본 언어·번역 모드). 색은 `popup.css`의 `:root` 변수에만 두고 기기의 밝은·어두운 화면을 따른다 |
| `options/options.html`, `options.js`, `options.css` | 설정 전용 페이지. 5섹션(번역/서버/번역 품질/성능/표시)과 보기 전용 `번역 정보`, 서버 여러 개 등록·모델 목록 조회·기본값 복원, Save 버튼 없이 즉시 저장. 넓은 화면은 왼쪽 메뉴, 좁은 화면(≤680px)은 **메뉴 목록에서 안으로 들어가는 방식**이다(아래 참고). 색은 `popup.css`와 같은 값이고 테스트가 비교한다 |
| `popup/shared.js` | **네 곳(content·background·팝업·설정)이 모두 쓰는 것**: `DEFAULT_SETTINGS`, `settingsFrom`, `buildApiHeaders`, `pageKeyOf`, 단축키 표기, 배경색, 글자 세기, `stripMarkers`. 각자 자기 스크립트보다 먼저 읽는다 |
| `popup/settings-pages.js` | 팝업과 설정만 함께 쓰는 것: `writeSettings`, 등록 서버 목록, 연결 확인(`fetchModels`)과 실패 안내 |
| `content.js`, `content.css` | 블록 단위 추출/직렬화/절단·마커 주입·원문 ↔ 번역 전환(주 경로) + 노드별 폴백 경로, 페이지 진행률 표시기(하단 막대, `progressStyle`로 숨김) |
| `test-page.html` | 수동 테스트용 로컬 픽스처 페이지 |

**같은 함수를 화면마다 다시 만들지 말 것.** 두 곳 이상에서 쓰면 위의 두 파일에 둔다. 모듈 시스템 없이 차례로 읽는 방식이라 한 화면의 파일들은 이름 공간이 하나다 — 같은 이름의 함수가 둘이면 뒤의 것이 조용히 이기고, `const`가 둘이면 스크립트가 통째로 멈춘다. 테스트가 둘 다 막는다. 두 파일이 `popup/` 안에 있는 이유는 `src/` 바로 아래의 새 파일이 Xcode 프로젝트를 다시 만들기 전까지 번들에서 빠지기 때문이다.

## 메시지 프로토콜

**popup → background**
- `{action: 'start-translate', tabId, settings, fresh}` — 번역 시작. `fresh`면 저장된 번역을 쓰지 않는다
- `{action: 'cancel-translate', tabId}` — 해당 탭의 진행 중인 번역만 취소
- `{action: 'get-session-state', tabId}` → `{status: 'inProgress'|'done'|null, percent, text}` `sendResponse` — 팝업 오픈 시 버튼 상태·진행률 복원용 단일 질의(popup은 `translationState`에 직접 접근 안 함)

**background → content** (`chrome.tabs.sendMessage`, content script 없으면 `.catch(() => {})`으로 무시)
- `{action: 'extract-units', fresh}` → content가 블록 단위 배열(`{id, text}[]`, text는 마커 문자열)을 **읽는 순서로** `sendResponse`
- `{action: 'saved-applied', left}` — 저장된 번역을 썼다는 페이지 안내
- `{action: 'reading-order'}` → 지금 화면 기준 읽는 순서의 단위 id 배열. 그룹을 보내기 직전마다 묻는다
- `{action: 'inject-units', results}` — 단위별 번역 결과 주입, content가 단위별 상태(`'ok'|'invalid'|'gone'`) 배열 `sendResponse`. **한 세션에 여러 번 온다**(그룹 완료마다 = 부분 적용, 아래 "번역 파이프라인" §6 참고) — 핸들러가 호출마다 무상태여야 하는 이유이고, 여기서 표시기를 내리면 안 되는 이유
- `{action: 'extract-fallback-nodes', unitId}` — 마커 검증 실패 단위의 서브트리를 노드별 세그먼트로 재추출(레거시 폴백 경로 진입점), content가 세그먼트 배열 `sendResponse`
- `{action: 'inject-translations', translations}` — 번역 결과 DOM에 주입. **레거시 노드별 경로** — invalid 단위 회복 라운드(nodeFallback ON, 아래 "번역 파이프라인" §8 참고)에서 실제로 사용됨
- `{action: 'nudge'}` — 핑을 보내 달라는 요청. 번역이 도는 동안 10초마다
- `{action: 'showProgress' | 'hideProgress'}`, `{action: 'setProgress', percent, text}` — 페이지 진행률 표시기 (표시 스타일과 무관하게 항상 전송 — content가 그릴지 말지 결정)
- `{action: 'show-notice', message, failed}` — `failed`면 빨갛게 12초(아니면 4초). 단축키·페이지 버튼으로 시작·취소한 세션(`session.notifyPage`)의 에러·취소 안내를 페이지에 띄움. 팝업이 닫혀 있어 보여줄 곳이 없기 때문

**background → popup** (`chrome.runtime.sendMessage`, 팝업 닫혀있으면 그냥 안 옴). 전부 `tabId` 포함 — popup은 `message.tabId !== currentTabId`면 무시(다른 탭 진행률이 새지 않도록)
- `{action: 'progress', tabId, percent, current, total, segment}`
- `{action: 'done', tabId, segments, elapsedSec, text}` — `text`는 `formatDoneText(segments, elapsedSec, missed)` 결과(`"번역 완료 · 128개 세그먼트 · 42초"`, 저장된 번역을 썼으면 `"저장된 번역 120개 · 새 번역 3개 · 4초"`, 원문이 남은 유닛이 있으면 끝에 ` · 3개 미번역`). popup은 이걸 그대로 진행률 줄에 씀 — 문구 조립을 background 한 곳에만 두어 재오픈 복원 문구와 항상 일치시키기 위함
- `{action: 'error', tabId, message}` — 사용자 취소도 이 채널로 오되 `cancelled: true`가 붙고 popup은 회색 안내로 표시, 이중 시작 거부도 이 채널
- 세션의 `progress` 필드(`{percent, text}`)는 진행 중 `session.progress`에도 매 라운드 기록됨 — `get-session-state` 응답이 여기서 값을 읽어 팝업 재오픈 시 진행률을 복원

**content → popup / background**
- `{action: 'toggle-translate', cancel}` — 단축키·페이지 버튼. `cancel`이면 취소만 한다(그사이 번역이 끝났어도 새로 시작하지 않는다). 없으면 시작만 하고(이미 번역 중이면 그대로 둔다) `{ok: true}`로 답한다. 답이 없으면 확장을 다시 설치해 연결이 끊긴 페이지이므로 새로 고치라고 안내한다(`requestToggle`)
- `{action: 'open-popup'}` → `{ok}` — 페이지 버튼을 꾹 누름
- options → background: `saved-count`, `saved-clear` → `{count}`
- `{action: 'translate-text', requestId, text, context, previous?}`, `{action: 'cancel-text', requestId}` — 선택 번역. 결과는 background → content `{action: 'text-translated', requestId, text | error}`
- `chat-ask {askId, chatId, question, quote, around, images, effort, page?}`, `chat-stop`, `chat-retry`, `chat-seen`, `chat-delete`, `chat-list`, `chat-ping` — 질문하기. 전부 `at`(지금 주소)을 싣고 `{chats}`를 돌려받는다. background → content는 `chat-state {chats}`, `chat-delta {chatId, turnId, answer, phase}`, `chat-nudge`(핑을 보내 달라는 요청)

**popup → content**
- `open-chat` — '이 페이지에 질문하기'
- `get-view-state`, `toggle-view` → `{hasTranslation, showingOriginal}` 응답

## 번역 파이프라인

2026-07-18에 텍스트 노드 단위에서 **블록(번역 단위) 단위**로 개편함. 설계 배경과 대안 검토는 `docs/superpowers/specs/2026-07-18-block-translation-design.md` 참고. 인라인 태그(`<a>`, `<b>`)가 텍스트 노드를 쪼개면서 문장이 문맥 없이 조각조각 번역되던 문제(기계번역 티의 근본 원인)를 해소하는 게 목적. 노드별 파이프라인(`extractFallbackNodes`/`injectTranslations`/`originalMap`)은 **마커 검증 실패 단위의 폴백 전용**으로 남아 있다.

1. `content.js#extractUnits()` — 4단계로 블록 단위를 만든다:
   - **`collectRuns()`**: 트리를 걸으며 연속된 인라인 형제(텍스트 노드 포함)를 묶음(run)으로 수집. 판정은 `computeDisplayReal()`(실물 `getComputedStyle().display` — `inline*` → inline, `none`(또는 `visibility:hidden`/`opacity:0`) → skip, 그 외 → container, 판정 불가 시 `INLINE_TAGS` 태그 목록으로 폴백). `PROTECTED_INLINE_TAGS`(`CODE KBD SAMP VAR IMG SVG BUTTON INPUT SELECT`)는 내용을 노출하지 않는 `void` 아이템으로 묶음에 포함. `hasNonInlineContent()`로 카드 링크(`<a><div>…</div></a>`)를 감지하거나, 인라인 요소 자신의 직렬화 크기가 절단 예산을 넘으면(`isOversized`, `measureItem() > maxLen`) 인라인이라도 컨테이너로 강등해 재귀. `translatedNodes`(WeakSet)에 이미 기록된 노드는 묶음 경계로 취급 — 재번역 방지가 여전히 노드 실체 기준으로 동작
   - **`splitOversizedTextItems()`**: `getMaxSegmentChars()`(설정값, 기본 1500) 초과하는 텍스트 아이템만 DOM `splitText()`로 실제 형제 노드로 쪼갬 — 무손실, 렌더링 무영향. 이후 파이프라인이 노드 단위로 균일해짐
   - **`cutRun()`**: 노드 경계에서만 자르는 greedy 절단 — 마커쌍이 구조적으로 갈라질 수 없음
   - **`serializeRun()`**: 마커 문자열 생성. 서식 인라인 요소는 등장 순서 번호가 붙은 태그쌍 `<a0>…</a0>`(속성 미노출, 중첩은 재귀 직렬화, **태그 이름의 숫자는 뺀다** — `h2`의 0번이 `<h20>`이 되면 'h의 20번'으로 읽혀 맞는 번역도 버려짐), 보호 요소·**보이는 텍스트 없는** pair(아이콘 `<i>`, script만 품은 커스텀 요소 등)는 self-closing void `<code1/>` — 판정은 `hasVisibleText()`(script/style/noscript/template 서브트리 제외 재귀). `textContent` 기준이면 `<faceplate-loader><script>…</script></faceplate-loader>`의 JS가 "내용 있음"으로 오판되어 LLM에 노출됨(Reddit 회귀). 마커 태그명은 하이픈 허용(`[a-z][a-z-]*`) — 커스텀 엘리먼트 마커를 `parseMarkerString`/`stripMarkers`가 못 읽으면 완벽한 에코도 invalid로 떨어지고 마커뿐 유닛도 안 버려짐. **태그 체크는 전부 `tagName.toUpperCase()` 정규화** — SVG 등 외래 네임스페이스 요소는 tagName이 소문자라, 정규화 없이는 `<svg>` 안 `<style>`의 base64 폰트 CSS가 제외/보호/hasVisibleText 체크를 전부 우회해 LLM에 노출됨 (Reddit 회귀). 텍스트는 `normalizeWhitespace()`로 연속 공백/줄바꿈을 스페이스 1개로 정규화(HTML 인라인 렌더링과 동치, 예전 라인 포맷의 "텍스트 내 줄바꿈이 라인 파서를 깨는" 잠복 버그도 함께 해소)
   - **마커 줄이기** (`peelRun`, 2026-12-25): 글은 하나도 빼지 않고 표시만 줄인다. ① 글을 통째로 감싼 요소는 보내지 않고 안쪽 글만 바꾼다 ② 겹겹이 싸인 요소는 마커 하나(`el` = 옮길 바깥 요소, `host` = 글이 바뀌는 안쪽 요소) ③ 문장 양 끝의 아이콘·각주 번호는 제자리에 둔다 ④ 각주 번호·쪼개진 숫자·코드만 감싼 링크는 void 하나. 토큰: 위키백과 -30%, MDN -43% 이상, HN -21%, Reddit -3%. 태그 이름을 `a`로 줄이는 것은 효과가 없었다
     - 숫자(`3 replies`), 코드, 수식, `alt`가 있는 그림은 양 끝에 있어도 보낸다 — 빼면 어순이 틀어진다
     - 그래서 **`unit.nodes`의 부모가 블록이 아닐 수 있다.** 블록이 필요하면 `unit.block`을 쓸 것. 감싼 요소는 `translatedNodes`에 없으므로 번역 여부는 `translatedPart`로 판단한다
   각 단위는 `unitMap`에 `{nodes, markers, text, host, block, …}`로 저장하고 `unit_<id>_<random>` ID 부여. 공백/마커뿐인 조각은 버리고, `shouldSkipUnit()`(마커 벗긴 평문 기준)이 **번역할 글자가 없는 조각**(`•`·숫자·이모지뿐 — `countAllLetters() === 0`), **유닛 전체가 비번역 형식인 조각**(URL·`data:` URI·이메일·`@유저명`·숫자+단위·시간 — kiss-translator BUILTIN_SKIP_PATTERNS에서 선별한 `^...$` 앵커드 정규식이라 문장 속 URL은 안 걸림), **이미 한국어인 조각**도 버림 — 후자는 `isAlreadyKorean()`(글자 중 한글 비율 ≥ 30%, 최소 길이 가드 없음)이 WeakSet이 못 잡는 두 경우를 받아냄: 사이트가 노드를 복제해 기번역 텍스트가 새 노드로 재등장(Reddit 무한스크롤), 사이트가 처음부터 한국어로 준 UI 문자열("답글 달기"). kiss-translator의 "감지 언어 == 타깃 → 스킵"과 같은 메커니즘.
1.5. `background.js#checkServer()` — 서버에 `GET /v1/models`로 먼저 물어본다. 닿지 않으면 바로 실패시키고(안 그러면 전처리·분석·번역이 차례로 재시도한 뒤에야 실패), 8초 안에 답이 없을 뿐이면 안내만 하고 계속한다(추론 중에 다른 요청에 답하지 못하는 서버가 있음)
2. `background.js#filterUnits()` — **번역 전 LLM 전처리** (`settings.filterEnabled`, **기본 false** — 2026-12-25에 껐다. 페이지 글을 한 번 더 읽히느라 첫 번역이 늦고, 규칙(`shouldSkipUnit`)이 이미 대부분을 거른다. 효과를 켜고 끄며 잰 적은 없다): 추출된 단위를 `packUnits`로 그룹핑해 같은 모델에 "번역할 내용인가?" YES/NO 분류를 요청 (`reasoning_effort`는 설정값, 타임아웃은 `prepTimeout()` — `apiTimeout` 설정값, 없으면 30초·생각을 켰으면 90초). **그룹 요청은 전부 동시 발사**(`Promise.allSettled(groups.map(runFilterGroup))`) — 그룹 인덱스 `g` 기반으로 `allDecisions`에 병합하므로 완료 순서와 무관하게 정확. 서버로 나가는 실제 동시 요청 총량은 §4의 전역 세마포어가 별도로 제한(아래 "동시 요청 세마포어" 참고). 응답 파싱은 순수 함수 `parseFilterDecisions(rawResponse, groupSize)` — 비매칭 라인(프리앰블/빈 줄)은 파싱 예산을 소모하지 않고, 범위 밖 인덱스는 버리고, 모델이 응답을 반복하면 첫 블록이 이김. **fail-open 원칙**: 미분류·파싱 불가·그룹 요청 실패·타임아웃 전부 YES(번역함)로 처리 — 최악의 경우가 "불필요한 번역"이지 "번역 누락"이 아니도록(병렬 발사로 바뀌어도 무변경). 단, 사용자 취소(`AbortError` + `session.cancelled`)는 fail-open 대상이 아니라 삼키지 않고 전파 — `allSettled`라 여러 그룹이 동시에 취소로 던져도 `rejected` 첫 건만 rethrow해 unhandled rejection 없이 즉시 중단. NO로 분류된 단위는 번역 요청에서 제외. 진행 표시는 필터 진입 즉시 "처리 중 · 번역할 글 고르기", 그룹 완료마다 뒤에 g/G(percent 0 고정 — 메인 진행률 바가 두 번 도는 것 방지, 아래 "진행률 보고 시점" 참고). LLM 왕복이 통째로 한 번 더 도는 구조라 큰 페이지에선 전처리 시간이 체감될 수 있음(병렬 발사·세마포어 상향으로 완화 가능)
2.5. `background.js#buildContextBlock()` — (필터 통과한 단위 대상) 문서 전역 컨텍스트 블록을 **페이지당 1회** 조립. 같은 페이지의 재번역 세션(동적 콘텐츠 추가 번역)은 탭별 캐시 `contextCache`(tabId → `{url, block}`)에서 첫 세션의 블록을 그대로 재사용해 브리프 왕복을 생략 — 재생성하면 샘플이 새 유닛 몇 개뿐이라 글로서리가 첫 세션과 어긋나는 세션 간 드리프트가 생김(gemma-4-e2b 실측: 1차 9개·2차 5개 글로서리가 서로 다르게 나옴). 캐시 저장은 브리프 층 성공 시에만(메타만으로 강등된 세션은 캐시 안 함 → 다음 세션이 재시도), 무효화는 `cleanupTab()`(탭 닫힘/페이지 이동)에 편승하고 다른 페이지(SPA 이동, `pageKeyOf`로 비교 — 목차 링크 `#`은 같은 페이지)면 캐시를 무시하고 새로 생성해 덮어씀. 두 층: **메타데이터 층**(`chrome.tabs.get`으로 title+hostname, 조회 실패 시 층 생략) + **브리프 층**(같은 모델에 LLM 1왕복 — `buildBriefSample()`이 유닛 평문(마커 벗김)을 앞에서부터 `briefSampleChars`(기본 1500, 하한 300)자까지 모아 샘플로 보내고 — 1500자보다 많으면 모델이 읽을 수 있는 양의 60%로 자르고 제한 시간도 늘린다(`prepTimeout`), 응답을 `parseBrief()`가 Genre/Tone 라인 필수·글로서리 최대 `glossaryTerms`개(기본 15, 최대 100)로 파싱해 재조립, 프롬프트는 옮기는 법이 갈릴 용어만 고르라고 적는다 — 기준이 없으면 일상 단어로 15개를 채웠다(2026-12-28 Qwen4 실측). 채울 필요 없다는 말은 따로 적지 않는다(사용자 결정), 말투는 말끝 기준 네 가지(한다체·합니다체·해요체·반말 구어체) 중 하나를 고르고 분위기를 덧붙이게 한다 — 예시 두 개만 주면 그 둘만 돌아왔다. 커뮤니티 글은 반말이다, 길이 제한은 없고(800자를 넘으면 통째로 버리던 것은 2026-12-27에 없앰), 한 줄 안에서 같은 말을 되풀이하면(`isLooping`) 그 용어만 뺀다. 글 종류·말투가 그러면 메모를 버린다. 반복 응답은 첫 블록이 이김 — 첫 Genre/Tone 이후 라인 시작에 Genre/Tone이 재등장하면 수집 중단(`parseFilterDecisions`와 같은 원칙, gemma-4-e2b가 temp 0에서 브리프를 통째로 반복하는 퇴행 실측), 같은 term 글로서리는 첫 등장만 유지). `filterUnits()`와 동형 **fail-open**: 브리프 요청 실패·응답 파싱 불가는 메타데이터 층만으로 강등, 사용자 취소(`AbortError` + `session.cancelled`)는 전파해 즉시 중단. 브리프 요청 직전에 "처리 중 · 문서 분석"을 씀(percent 0 고정) — 브리프가 끝나면 §4 진입 시점에 "생각 중 · 0/N"으로 즉시 교체됨(아래 "진행률 보고 시점" 참고). `composeContextBlock()`이 두 층 다 없으면 null 반환 — 이하 파이프라인은 컨텍스트 없이 기존과 동일하게 흐름(off 시 무회귀). 결과(non-null이면)는 이후 메인 패스·§8 폴백 회복 패스 양쪽 모든 그룹 요청의 시스템 프롬프트에 동일하게 주입됨(`buildSystemPrompt()`, 아래 "시스템 프롬프트 설계" 참고). `settings.contextEnabled`(기본 true)가 false면 이 단계는 즉시 null 반환하고 건너뜀
3. `background.js#detectLanguage()` — (필터 통과한) 첫 단위 텍스트로 휴리스틱 언어 감지(유니코드 범위 비율). `sourceLang: 'auto'`일 때만 사용. 로직은 이전과 동일
4. `background.js#translateItems()` — batch/full 공통 루프 (블록 단위든 §8의 폴백 노드 세그먼트든 `{id, text}` 형태면 동일하게 처리). 메인 패스는 호출 전에 `dedupeUnits()`로 **직렬화 문자열이 완전히 같은 유닛을 대표 1개로 축약**하고(마커 포함 원문 비교 — 마커 번호가 유닛별 ordinal이라 구조+텍스트가 같으면 문자열도 동일, 구조가 다르면 안 묶여 마커 검증도 안전), 호출 후 `fanOutTranslations()`로 대표 번역을 중복 유닛에 복사(대표 누락 시 중복도 원문 유지). 문맥 주입은 전역 컨텍스트 방식으로 도입되어 dedup 규칙 유지 — 그룹별 상이 문맥(슬라이딩 윈도우 등) 도입 시 재검토:
   - **batch**: `packUnits()`가 `effectiveMaxSegmentChars(settings)`(=`getMaxSegmentChars()`와 동일 규칙, 기본 1500·하한 300) 글자 예산까지 단위를 greedy로 채워 그룹을 구성. 예산을 초과하는 단독 단위도 버리지 않고 단독 그룹으로 보냄(절단은 이미 §1에서 끝남)
   - **full**: 전체 단위를 한 그룹으로 묶어 한 번에 요청 (`packUnits` 안 씀)
   - **그룹 요청은 `requestGroups()`의 워커 풀이 처리** — 워커 수 = `Math.min(effectiveMaxConcurrent(settings), groups.length)`, 각 워커는 `aborted` 플래그를 확인하며 `groups` 배열에서 다음 그룹을 커서(`next`)로 집어 순서 없이 병렬 소진. 실제 서버로 나가는 동시 요청 총량은 워커 수와 무관하게 전역 세마포어 `llmSemaphore`가 최종 보장(탭 수와도 무관, 아래 "동시 요청 세마포어" 참고). **그룹 하나가 확정 실패해도 나머지는 계속한다**(2026-12-24, 이전엔 "그룹 실패 = 세션 실패"). 실패 그룹의 항목은 누락으로 남아 아래 재요청 패스가 한 번 더 시도하고, 그래도 안 되면 원문 유지 + 완료 문구에 `N개 미번역`. 세션을 실패시키는 건 세 경우뿐: 사용자 취소 / **연속 실패가 워커 수를 넘음**(`shouldStopAfterFailure` — 서버가 죽었는데 남은 그룹마다 타임아웃 최대 10분을 기다리는 것 방지. 워커 수 기준인 이유는 병렬 요청이 순간 장애 한 번에 같이 실패할 수 있어서) / 메인 패스에서 하나도 못 건짐. 재요청·회복(silent) 패스의 실패는 세션을 죽이지 않는다. progress 보고는 완료 순서 기준(`doneGroups`, `done`)이라 병렬 완료 순서가 뒤섞여도 percent는 글이 추가될 때(`session.addItems`)만 빼고 늘기만 함(먼저 끝난 그룹이 먼저 반영)
   - 두 모드 모두 응답에서 `id`가 없거나 빈 줄로 번역된 항목은 **누락**으로 집계 → 누락분만 모아 `packUnits`로 재패킹해 **1회만** 재요청(이 재요청도 같은 워커 풀 경유). 이 재요청은 내부적으로 `requestGroups(..., 'retry')`로 실행되는데, progress 보고 가드가 `phase === 'main' && !silent`라서 **retry phase는 `silent` 값과 무관하게 항상 보고가 생략됨**(phase 불일치 때문). `silent: true` 인자는 별도 용도로, invalid 단위 회복 라운드(§8)가 실패 세그먼트를 위해 `translateItems`를 다시 호출할 때 **그 두 번째 호출 자신의 main phase** 진행률 보고를 끄는 데 쓰임(메인 진행률 바가 0→100%로 두 번 도는 것 방지). 재시도 후에도 없는 id는 원문 유지로 넘어감. **full 모드에서 인덱스 하나만 누락돼도 전체를 batch로 처음부터 다시 돌리던 예전 방식은 폐지** — 아래 "알려진 이슈" 참고
5. `background.js#callChatCompletions()` — LLM 서버의 OpenAI 호환 `/v1/chat/completions` 호출. 번호 매긴 라인 포맷(`0: text\n1: text...`) 유지 — 시스템 프롬프트에 마커(`<a0>`/`<code1/>`) 보존 규칙이 추가됨 (아래 "시스템 프롬프트 설계" 참고)
6. **부분 적용 (streaming injection)** — 2026-12-25부터 **한 줄 단위**다. 번역 요청은 `stream: true`로 받고(`readTranslationStream`), 줄바꿈까지 온 줄만(`finishedLines`) 적용한다. 스트리밍을 무시하는 서버는 그룹 단위로 적용된다. 같은 번호가 다시 오면 먼저 적용한 것이 이기고, 중간에 끊기면 못 받은 줄만 다시 요청한다
   - **루프 끊기**(`shouldStopReading`, 2026-12-27): 글자가 계속 나오는 동안은 시간 제한이 끊어 주지 않아(1500자 묶음에 최대 약 3만 토큰) 받는 중에 직접 본다. 답의 끝에서 같은 토막이 네 번 넘게 이어지고 120자가 넘거나, 같은 번호가 세 번 오거나, 다 받았는데 더 쓰면 연결을 끊는다. 끝난 줄은 쓰고 못 받은 줄은 재요청 패스가 한 번 더 시도한다. 원문부터 반복하는 글은 루프로 보지 않는다. 선택 번역·문단 다시 번역도 같은 길이다. 질문하기의 답에는 없다(보면서 `중지`할 수 있다)
   - **보이는 곳부터**: `inReadingOrder`가 보이는 본문 → 보이는 메뉴 → 아래 → 위 → 안 보이는 메뉴 → 접힌 글 순으로 정렬한다. 번역 중 스크롤하면 `groupToTranslateNext`가 지금 보는 곳의 그룹을 먼저 고른다
   - 화면 위쪽 글을 바꿀 때는 `keepScrollPosition`으로 읽던 곳을 붙잡되, 스크롤하는 중(`lastUserScrollAt`)에는 하지 않는다
   - 바뀐 글은 `fadeInUnit`이 서서히 나타나게 한다(Web Animations — 페이지의 style·class를 건드리지 않음)
   - 측정(위키백과, Qwen4, 1024×768): 첫 번역 22초 → 10초. 전체 시간은 그대로다
   - `translateItems`는 줄이 끝날 때마다 새로 채워진 `{id, translated}[]`로 말미 인자 `onGroupTranslated`를 부르고, `handleStartTranslate`의 `injectBatch`가 **그 그룹만 즉시 `inject-units`로 주입**한다(main/retry 두 phase 모두). 전부 끝난 뒤 한 번에 덮어쓰던 예전 방식은 폐지 — 큰 페이지에서 마지막 그룹이 끝날 때까지 화면이 원문 그대로라 체감 대기가 실제보다 길었고, 중간 취소 시 그때까지의 번역이 통째로 버려졌다. 성립 근거는 content의 `inject-units` 핸들러가 **호출마다 무상태**(`unitMap`은 세션 내내 유지, `unitUndoRecords`는 append)이고 유닛끼리 노드 집합이 겹치지 않는다는 것
   - 대표→중복 **팬아웃은 주입 시점에 그 자리에서** 한다(`groups.get(id)`). 중복 id는 어떤 그룹에도 안 들어가므로(reps에서 빠짐) 이중 주입이 안 생긴다. 반환 Map 대상의 `fanOutTranslations()`는 그대로 유지 — 완료 세그먼트 수와 §8 평문 폴백 경로가 그 맵을 쓴다
   - 워커 풀이 병렬이라 **주입은 `injectChain` 프로미스 체인으로 직렬화**한다(`updateTranslationState`와 같은 패턴). 훅이 던져도 삼킨다 — 주입 실패로 번역 세션을 죽일 이유가 없다
   - `translateItems` 반환 후 **최종 스윕**: `injectedIds`에 없는 것만 한 번 더 주입(훅 누락·주입 실패 안전망, 정상 흐름에선 보통 비어 있음). 그 뒤 `await injectChain`을 거쳐야 invalid 집계가 완전해진다
   - `injectedIds`(주입을 **시도한** id)와 `appliedCount`(상태가 `'ok'`인 것만)를 구분한다 — 전자는 스윕 중복 방지용, 후자는 "실제로 DOM이 바뀌었나"라서 취소 시 Undo 노출 판단에 쓴다(아래 "취소 흐름" 참고)
7. (받은 번역은 모델이 준 것이든 저장해 둔 것이든 **`applyTranslations` 하나로만** 넣는다 — 스크롤 보정·높이·효과·배경이 거기 있고, 직접 `injectUnit`을 부르면 테스트가 막는다. 서식 복구는 `applyNodeTranslations`) `content.js#injectUnit()` — 단위 하나를 검증 후 원자적으로 교체:
   - `parseMarkerString()`으로 응답을 트리로 파싱 → `validateAgainstMarkers()`로 단위의 기대 마커(직렬화 시 기록) 대비 번호별 정확히 1회·kind 일치 검증. 실패하면 `'invalid'` 반환, **DOM은 전혀 건드리지 않음**
   - 검증 통과 시: DOM 변형 전에 재사용될 마커 요소 전부를 한 번에 스냅샷(순서 무관하게 안전하려면 지연 촬영 금지 — 먼저 변형하면 재부모교체로 아직 안 찍은 조상이 자식을 잃은 채 찍혀버림) → `buildNodesFromTree()`가 pair 마커는 **원본 요소 실체를 재사용**(이벤트 리스너·프레임워크 연결 보존)해 재조립 → 원본 노드들을 떼고 새 노드열을 삽입 → 삽입된 최상위 노드를 `translatedNodes`에 기록
   - 첫 노드가 `!isConnected`거나 단위의 노드들이 서로 다른 부모를 갖게 됐으면(프레임워크가 일부만 옮긴 경우) `'gone'` 반환, DOM 불변
8. **invalid 단위 회복** (`background.js#handleStartTranslate()` 내부): 검증 실패 단위 id를 모아 `settings.nodeFallback`(기본 true)에 따라 분기
   - **ON**: 실패 단위마다 `extract-fallback-nodes`로 서브트리를 레거시 텍스트 노드 세그먼트로 재추출 → 전부 모아 **한 번의 번역 패스**로 처리(batch 모드 강제) → `inject-translations`(레거시 경로)로 주입. 서식은 100% 보존되지만 문장 맥락 없이 노드별 번역이라 이 개편 이전의 방식(§1 이전)으로 저하
   - **OFF**: `stripMarkers()`로 마커 토큰만 제거한 평문을 `plain: true`와 함께 `inject-units`로 재전송 — 번역은 살리고 해당 단위의 서식만 포기
9. **원문 ↔ 번역 전환** (`toggleView`) — 번역을 버리지 않고 양쪽 노드 실체를 `unitUndoRecords`에 모두 보관해 LLM 없이 오간다. 원문으로는 역순(`hideUnitRecord`), 번역으로는 정순(`showUnitRecord`). 노드별 폴백 경로는 `hideNodeTranslations`/`showNodeTranslations`
   - 재사용 요소(`<a>` 등)는 `insertedNodes`와 `originalNodes` **양쪽에 다 있다** — "번역 노드가 DOM에 있나"만으로 지금 번역 화면인지 판단하면 안 됨(`r.translated`로 판단)
   - `setChildrenOf`는 전부 비운 뒤 채운다 — 원문과 번역의 중첩이 뒤집힌 경우 하나씩 처리하면 조상을 자손에 넣게 되어 예외가 난다
   - 원문을 보는 동안 사이트가 그 글을 바꿨으면 낡은 번역으로 덮지 않고 기록을 버린다(다시 번역 대상)
   - 수동 번역 중에는 전환하지 않는다. 원문을 보던 중 번역을 시작하면 먼저 번역 화면으로 돌아온다
   - 같은 글을 처음부터 다시 번역하려면 페이지를 새로 고쳐야 한다

### 저장된 번역 (`saveTranslations`)

2026-12-25 추가, 기본 켜짐. 번역한 글을 background의 IndexedDB(`translations`)에 **원문(마커 포함) → 번역**으로 두고, 다시 번역할 때 원문이 같은 글은 모델 없이 채운다. 나머지만 전처리·번역으로 보낸다. 전부 저장돼 있으면 서버가 꺼져 있어도 된다.

- **페이지를 열었다고 저절로 적용하지 않는다** — 번역 버튼을 눌렀을 때만이다(사용자 결정). 자동 번역은 이미 버튼을 누른 페이지라 함께 쓴다
- 페이지가 아니라 글 단위라, 일부만 바뀐 페이지도 바뀐 글만 새로 번역한다. 40자 미만은 사이트마다 뜻이 달라 같은 사이트에서만 쓴다(`savedKey`). 모델을 바꿔도 저장된 것을 쓴다
- 페이지에 제대로 적용된(`'ok'`) 번역만 저장한다. 전처리에서 제외된 글은 `null`로 저장해 다시 묻지 않는다(전처리를 끄면 무시하고 번역한다 — `leftToTranslate`). 서식 복구(§8)를 거친 글은 저장하지 않는다
- 저장소를 못 열거나 3초 안에 답이 없으면 저장 없이 번역한다. 개인정보 보호 창에서는 읽지도 쓰지도 않는다
- 30일 동안 쓰지 않은 것과 50MB를 넘는 것(오래된 순)은 하루 한 번 지운다(`trimSaved`)
- `storage.local`이 아닌 이유: iOS 27.3 시뮬레이터에서 10MB에 막혔고, IndexedDB는 200MB까지 들어갔으며 Safari를 다시 켜도 남았다. 문단 2만 개가 약 13MB. macOS와 실제 아이폰은 재지 않았다
- **새로 번역**(`fresh`): 가끔 쓰는 기능이라 페이지에는 두지 않고 **팝업에만** 둔다(사용자 결정). 번역이 남아 있는 페이지라면 언제든 '원문 보기' 옆에 나온다(`#viewRow`). 이미 번역된 글도 다시 보내고(`known: true` — 전처리 생략), 앞의 번역을 화면에 둔 채 `replaceUnit`이 하나씩 바꾼다. 새 응답의 마커가 틀리면 `'kept'`로 앞의 번역을 남긴다

### 번역 정보 (설정 › 번역 정보)

2026-12-27 추가. 마지막 수동 번역에서 모델이 무엇을 했는지 보여준다: 문서 분석(글 종류·말투), 용어집, 번역에서 뺀 글, 단계별 시간, 문제(다시 요청·루프 끊음·미번역). 콘솔을 볼 수 없는 iOS에서도 전처리 결과를 보기 위한 것이다.

- 세션이 도는 동안 `session.report`에 모으고 끝날 때(취소·실패 포함) `saveReport`가 `storage.session`의 `pageReports`에 탭 번호로 적는다. 페이지의 글이 들어 있어 디스크에 두지 않는다. 탭을 닫거나 옮기면 지우고, iOS는 닫힌 탭을 알려주지 않을 수 있어 최근 10개만 둔다
- 자동 번역 묶음은 기록하지 않는다. 다만 수동 번역에 끼어든 글(`addItems`)은 들어간다. 번역할 글이 없어 바로 끝난 번역은 앞의 기록을 덮지 않는다
- 팝업이 `options.html?tab=<번호>`로 열어 보던 탭의 것을 보여준다(`pickReport`). 기록이 없으면 마지막으로 번역한 페이지를 보여주고 그렇다고 알린다
- 화면과 `복사`는 같은 `reportSections`를 쓴다. 모양은 사용자가 시안에서 고름: 제목은 회색 바탕, 내용은 흰 카드, 용어집·뺀 글은 3개까지 보이고 펼친다. 두 칸으로 압축하지 말 것

#### 주고받은 내용

2026-12-28 추가. 번역 정보 맨 아래에서 `모델에 보낸 요청` → 요청 목록(`#report/log`) → 요청 하나(`#report/log/<id>`)로 들어간다. 요청 값, 보낸 글, 받은 답 원문(끊긴 답은 끊긴 데까지)이 나온다.

- 요청마다 `startLog`가 `session.log`에 적고 `endLog`가 값·시간·문제를 채운다. 재시도도 한 번으로 센다. **모델에 새로 요청하는 코드를 넣으면 이 둘도 부를 것**
- 커서 `pageLog`에 **마지막으로 번역한 페이지 것 하나만** 둔다(`at`이 같은 기록의 것). 50만 자를 넘으면 앞의 요청부터 버리고(`trimLog`) 몇 번 지웠는지 알린다. 저장에 실패해도 번역 정보는 남는다
- 시스템 프롬프트는 요청마다 줄 수만 달라 한 번만 둔다. API 토큰은 body에 없어 남지 않는다. 전체 `복사`에는 넣지 않는다
- 자동 번역·선택 번역·질문하기와 모델의 생각(`reasoning_content`)은 적지 않는다

### 자동 번역 (`autoTranslate`)

2026-12-24 추가, 기본 켜짐(2026-12-25부터). **번역 버튼을 한 번 누른 페이지에서만** 새로 나타난 글을 이어서 번역한다. 수동 번역이 끝나면(또는 남은 글이 없으면) background가 `auto-arm`을 보내고, 이후 "무엇을·언제"는 전부 `content.js`가 정한다. 켜짐 상태(`auto` 객체)도 content에만 있어 문서가 사라지면 함께 사라진다.

흐름: `MutationObserver` → 바뀐 블록만 `extractUnits(root, …)` → 화면 위아래 한 화면 이내에 올 때까지 대기(`IntersectionObserver`) → `auto-translate` → 기존 `inject-units`로 적용 → `auto-result`

- 이미 번역해 둔 페이지에서 설정을 켜면 그 자리에서 시작한다(`setupSettingsSync`)
- **꺼짐**: 번역 취소 / 페이지 이동(SPA 포함) / 설정 끔 / 사용자가 끔(도는 페이지 버튼, `⌥A`, 팝업의 '끄기') / 서버 실패 연속 2번. 사유는 `autoStopReason`
- **페이지 버튼도 함께 돈다**(`isAutoBusy`, 2026-12-25): 하단 막대와 같은 때에 켜지고 꺼져서 묶음 사이에 깜빡이지 않는다. 돌 때 누르면 그 묶음만이 아니라 **자동 번역 자체를 끈다**(`cancelAuto`) — 묶음만 취소하면 다음 글에서 곧바로 다시 돈다. 돌기 시작하고 1초 안에 누르면 원문 보기로 본다(화살표를 누르려던 것)
- **다시 켜기**(`resumeAuto`): 안내의 '다시 켜기', 팝업의 '다시 켜기', 그리고 원문을 봤다가 **번역으로 돌아올 때 저절로**. 안내는 곧 사라져 기회를 놓치면 켤 수 없기 때문이다. 사용자가 껐거나 서버 실패로 꺼진 경우만이고, 설정이 꺼져 있거나 다른 페이지로 갔으면 켜지 않는다
- **쉼**(꺼지지 않음): 원문을 보는 중 / 탭이 가려짐 / 10분간 조작 없음
- **같은 페이지인지는 어디서든 `pageKey()`(background는 `pageKeyOf(url)`)로 비교한다.** 목차 링크(`#`)를 눌러도 `popstate`가 오므로, 거기서 바로 기록을 버리면 원문으로 돌아갈 수 없다(2026-12-27에 고침, `onPopState`). `#/글`처럼 해시로 화면을 바꾸는 사이트는 다른 페이지로 본다
- SPA 이동 판정(`isRouteChange`)은 주소 변경 + (방문 기록 증가 또는 클릭·Enter 직후). 스크롤에 맞춰 `replaceState`만 하는 사이트에서 꺼지지 않게 하기 위함
- **우리가 DOM을 바꾸는 코드는 반드시 `withoutObserving()` 안에서** — 안 그러면 주입·텍스트 분할을 사이트의 새 글로 보고 중복 추출한다
- 수동 번역이 우선: 자동 세션(`session.auto`)이 도는 중이면 취소하고 끝나길 기다린 뒤 시작. 자동 세션은 진행률·완료 상태·에러를 팝업에 보내지 않는다
- 낭비 방지: 글이 바뀌는 중이면 1.5초 잠잠해질 때까지(최대 10초) 대기 / 같은 원문은 `translationCache`로 LLM 없이 적용 / 같은 자리의 글이 **교체**되는 경우 요청 5번까지(추가만 되는 피드는 제한 없음) / 요청 뒤 원문이 바뀌었으면 낡은 번역을 버림
- 편집 영역(`isContentEditable`)은 제외
- **놓치지 않기**(2026-12-26, 레딧 댓글 일부가 원문으로 남던 문제):
  - 번역해 넣은 요소는 안쪽 노드까지 `translatedNodes`에 기록한다(`markTranslated`). 기록에 없는 글이 그 안에 있으면 사이트가 나중에 붙인 새 글이다(`hasNewText`)
  - 숨어 있어 건너뛴 요소는 `auto.hidden`에 두고 1초마다 다시 본다(`checkHidden`) — 스타일만 바뀌는 것은 `MutationObserver`로 알 수 없다
  - 응답에서 빠진 글은 `missed`로 받아 새 글처럼 한 번 더 보낸다(`retryMissed`). 수동 번역에서 빠진 글도 같다
  - 20자 이상인데 원문 그대로 돌아온 응답은 빠진 것으로 본다(`isEcho`, 저장된 번역도 같음)
- 진행률은 수동 번역과 **같은 표시기**로 보여준다(`renderAutoProgress`, 2026-12-25 — 별도 알림 `새 글 번역 중`은 폐지). 묶음마다 0부터 돌지 않고, 끝낸 글 + 지금 묶음 + 화면 근처에서 기다리는 글을 전체로 보고 content가 직접 센다. 0.5초 안에 끝나면 띄우지 않는다
- **수동 번역 도중에 나타난 글은 그 번역에 끼워 넣는다**(2026-12-25). `extract-units` 때 이미 새 글 찾기를 켜 두고(`startAuto`), 찾은 글을 `joinManualTranslation` → background의 `session.addItems`로 넘긴다. 메인 번역 단계에서만 받고, 그 밖에는 거절되어 3초 뒤 다시 시도한다. 추가분도 전처리를 거친다(`dropUntranslatable`). 취소·실패하면 `hideProgress`의 `keepAuto: false`로 함께 꺼진다
- 글이 추가되면 전체가 늘어 **퍼센트가 되감기고**, 그 이유를 `+6` 배지(`showAdded`)로 2초간 알린다. 사용자가 고른 방식이므로 숫자를 멈춰 두는 쪽으로 바꾸지 말 것

메시지: background → content `auto-arm {missed}`, `auto-result {ok, missed}` / popup → content `get-auto-state`, `auto-stop`, `auto-resume` / content → background `auto-translate {units, join}`(즉시 `{accepted}` 응답, `join`이면 진행 중인 수동 번역에 끼워 넣기), `auto-cancel` / content → popup `auto-state {active, reason, canResume}`

### 단축키 (`shortcutTranslate`, `shortcutToggle`, `shortcutChat`)

기본 `⌥A` 번역/취소(자동 번역으로 버튼이 도는 중이면 자동 번역 끄기), `⌥Z` 원문 ↔ 번역, `⌥X` 질문하기. 값은 `'Alt+KeyA'` 꼴이고 빈 문자열이면 꺼짐. content script가 `keydown`(capture)을 직접 받는다 — 설정 화면에서 자유롭게 바꾸기 위함이고, 대신 content script가 없는 화면에서는 동작하지 않는다.

- 글자(`event.key`)가 아니라 **키 위치(`event.code`)** 로 비교 — 한글 입력 상태와 `⌥` 특수문자에 영향받지 않음
- 입력창·편집 영역에서는 무시(`⌥`+글자가 특수문자 입력이라서), 페이지가 만든 가짜 키 입력(`isTrusted: false`)도 무시
- 저장할 때와 누를 때 같은 `shortcutFromEvent`(`popup/shared.js`)를 쓴다

### 페이지 버튼 (`pageButton`)

2026-12-24 추가. 페이지 우하단에 뜨는 버튼(`#lm-translate-button`). 44px 동그라미에 그림(`PAGE_ICONS`)으로 **누르면 할 일**을 보여준다: 번역 전 번역 그림(文A), 번역 후 되돌리기 화살표(원문)/번역 그림 전환. 누른 직후부터 번역이 끝날 때까지는 번역 그림에 테두리가 돌고(`lm-busy`) 누르면 취소된다 — `×`나 글자(`가`·`A`)가 아니라 이 모양을 사용자가 골랐다. 취소하면 `번역이 취소되었습니다.` 안내가 뜬다. 그림이 바뀔 때는 돌면서 바뀌고, 그림이 그대로인 번역 시작·적용 전 취소에는 살짝 비튼다(`twistPageButton`). 세 그림(`pageButtonArt`)은 늘 들어 있고 `data-icon`과 `lm-busy`로 보일 것만 고른다 — 갈아끼우면 움직임이 사라진다. 뜻은 `aria-label`과 툴팁에 글자로 남는다. 값은 `'auto'`(외국어 페이지에만, 기본. 언어는 `lang`이 아니라 실제 글로 판단 — `looksKorean`) / `'on'` / `'off'`. 번역 중의 `취소`도 똑같이 숨는다.

- **숨김은 `pageButtonHidden` 하나이고 질문 버튼도 함께 따른다**: 아래로 스크롤하거나 `pageButtonIdleSec`(기본 3초, 0 = 안 숨김) 동안 가만히 있으면(`wakePageButton`의 타이머) 오른쪽으로 흐려진다. 위로 스크롤, 화면 톡 치기, 위아래로 밀었는데 페이지가 움직이지 않을 때(`onPageSwipe` — 링크로 가득해 톡 칠 곳이 없는 페이지용. 오른쪽에서 밀기는 Safari의 앞으로 가기와 겹친다), 마우스를 오른쪽 아래로 가져가기(`onPagePointer`)로 다시 나온다. 질문 창이 열려 있는 동안에는 이 설정과 상관없이 둘 다 숨긴다

- **페이지를 옮기면 새 페이지든 뒤로 가기든 버튼이 움직임 없이 바로 있다**(`onPageMoved`, 2026-12-26 사용자 결정). 그 뒤로는 사용자가 스크롤하거나 톡 칠 때(또는 가만히 있을 때)만 바뀌고, 이때는 미끄러진다. 옮길 때마다 미끄러져 나오기, 새 페이지에서만 서서히 나타나고 뒤로 가면 숨기기도 써 봤으나 바꿨다
  - 옮긴 뒤 사용자가 만지기 전(`movedAt`)의 스크롤은 Safari나 사이트가 자리를 되돌리는 것이라 버튼을 바꾸지 않는다. 뒤로 가면 새로 읽는 사이트(fmkorea)에서 나왔다가 바로 숨던 원인이다
  - 옮긴 것을 아는 길: 새로 읽은 페이지는 `setupPageButton`, 멈춰 있던 페이지는 `pageshow`, 화면만 바꾸는 사이트(Reddit)는 뒤로는 `popstate`, 앞으로는 알려 주는 이벤트가 없어 누른 뒤 5초 동안 주소를 본다(`watchPageMove`)
  - 누르고 5초 넘게 지나서, 또는 누르지 않았는데 바뀌는 화면은 1초마다 주소를 보는 `checkPageMove`가 알아챈다
  - **지금 화면에서 한 번역만 센다**(2026-12-28): 화면을 옮길 때마다 `pageNo`가 늘고 `unit.page`에 적는다. 앞 화면에서 번역한 메뉴가 남아 되돌리기 화살표가 계속 보이던 문제 때문이다. 기록은 버리지 않아서, 새 화면을 번역한 뒤 원문을 보면 메뉴도 함께 돌아간다
  - 떠난 페이지는 멈춘 채 남으므로 `pagehide`에서 미리 보이게 해 둔다(`showButtonsNow`)
  - 링크를 톡 친 것은 버튼을 부르지 않는다(옮겨 간 페이지에 있다). 밀어서 뒤로 가는 손짓도 `pointerup`으로 끝나므로 톡 치기는 움직인 거리로 가린다
- **터치는 `touchend`에서 직접 처리하고 `preventDefault`** — `click`만 쓰면 iOS가 두 번 톡 치기를 페이지 확대로 처리하고, 그 판정을 기다리느라 반응도 늦다. `touch-action: manipulation`으로는 안 막혔다(iOS 27.3 시뮬레이터)
- 누른 직후(`pageButtonPending`)부터 테두리가 돈다 — 쉬던 background가 깨어나는 데 몇 초 걸려 눌렸는지 알 수 없었다. 확장이 받았다고 답한 뒤에도 시작되지 않으면 10초 뒤 멈춘다
- **꾹 누르기(0.5초, iOS 기본값)·오른쪽 클릭은 팝업을 연다**(`setupPageButtonHold`, 2026-12-28). background의 `browserAction.openPopup()`이 진짜 팝업을 띄운다(iOS 27.3 시뮬레이터 확인). 번역 중에 꾹 눌러도 취소되지 않는다(`pageButtonHeld`). 10px 넘게 움직이면 스크롤로 본다. 팝업을 띄운 채 앱을 다시 설치하면 Safari가 아직 열린 것으로 알고 거절한다(`Another popup is already open`) — Safari를 껐다 켜면 풀린다
- 버튼을 바꾸는 코드는 `renderPageButton()` 하나이고 `withoutObserving()` 안에서 돈다

**알려주는 메시지는 모양이 하나다**(2026-12-25): `#lm-translate-notice`, `#lm-selection-toast`, 설정 화면의 `.save-toast` 모두 진한 검정·실패는 빨강(`#a81c1c`)·모서리 22px·14px 굵게·아래 가운데이고, 안내와 선택 번역 알림이 함께 뜨면 위아래로 쌓인다. 버튼(`번역 중… ×`, 사진 고르기, 질문 버튼)과 말풍선은 이 규칙에 들지 않는다.

페이지 글 안에 넣는 요소(`.lm-paragraph-bar`)는 자리를 `margin`으로 맞추지 말 것 — Reddit처럼 첫 요소의 `margin-top`을 지우는 사이트에서 밀린다.

페이지에 띄운 안내·버튼·말풍선을 없앨 때는 `el.remove()`가 아니라 **`fadeOut(el)`**, 찾을 때는 `getElementById`가 아니라 **`pageUi(id)`** 를 쓸 것 — 사라지는 0.25초 동안 같은 id의 요소가 아직 남아 있다.

### 선택 번역 (`selectionTranslate`)

2026-12-24 추가, 기본 켜짐. 글을 선택하고 `번역`(`#lm-selection-button`)을 누르면 **맡겨 두고 계속 읽는** 방식이다. 느린 모델은 수십 초가 걸려서, 말풍선을 띄워 둔 채 기다리게 하던 첫 방식은 폐지했다. 페이지 원문은 바꾸지 않으며 페이지 번역 세션(`sessions`)과도 무관하다.

- 맡긴 번역은 `selectionJobs` 목록에 있고 상태는 `waiting → done | error`. 기다리는 동안 밑줄과 `번역 중… ×`(누르면 취소), 끝나면 글이 보일 때 말풍선(`#lm-translate-bubble`), 지나쳤거나 다른 말풍선을 읽거나 글을 선택하는 중이면 알림(`#lm-selection-toast`). 알림을 누르면 그 글로 돌아간다
- **말풍선을 닫는 것과 취소는 다르다.** 바깥 누르기·Esc는 닫기만 하고, 밑줄을 누르면 다시 열린다. 취소는 `×`, 페이지 이동, 설정 끔뿐(`#` 이동은 제외)
- 밑줄은 CSS Highlight(`::highlight(lm-selection)`)라 페이지 DOM이 바뀌지 않는다. DOM이 아니어서 클릭은 `onPagePress`가 좌표로 판정한다. 미지원이거나 링크·버튼 안의 글이면 밑줄을 누를 수 없으므로 `번역` 표시를 남긴다(`needsChip`)
- 위치는 살아 있는 `Range`에서 매번 다시 구한다(`refreshJobPositions`). 페이지가 그 글을 바꾸면 Range가 접히므로 마지막 자리(`job.box`)를 쓴다
- 흐름: `translate-text` → background가 **즉시 응답**하고 `handleTranslateText`가 번역 → `text-translated`. 페이지가 받았다고 답하지 않은 결과는 `textResults`에 두었다가 **핑 응답의 `result`로** 보낸다. 핑 응답이 `known: false`인데 결과도 없으면 background가 요청을 잊은 것이므로 세 번까지 다시 요청한다
- 다른 탭을 보고 있으면 타이머가 느려진다 → `PING_STALE_MS`를 150초로 두고, 탭으로 돌아오면 바로 핑을 보낸다. 대신 탭 닫힘·이동은 `cleanupTab`이 직접 요청을 끊는다
- 200자 이하를 선택하면 앞뒤 글(최대 500자)을 컨텍스트로 함께 보낸다 — 단어 하나로는 뜻을 정할 수 없음
- **터치 기기에서는 버튼을 화면 오른쪽 아래에 고정**(`선택 번역`)한다. iOS가 선택한 글 근처에 자기 메뉴를 띄워 그 자리의 버튼을 덮는다(시뮬레이터 확인)
- `llmSemaphore`를 함께 쓰므로 `maxConcurrentRequests: 1`이면 여러 개를 맡겨도 하나씩 처리한다

### 질문하기 (챗봇)

2026-12-24 추가. 페이지 전체나 선택한 글에 대해 묻는다. **대화는 페이지가 아니라 탭에 붙는다** — 질문을 맡기고 다른 링크로 가도 답을 계속 만들고, 옮겨 간 페이지에서 볼 수 있다. 창을 내리는 것은 취소가 아니며 취소는 `중지`뿐이다.

- 여는 곳: 팝업 버튼, `⌥X`, 질문 버튼(`chatButton`: 모든 페이지의 오른쪽 아래, 번역 버튼 위에 뜨는 말풍선 아이콘. 상태는 글자가 아니라 말풍선 안의 그림으로 보여준다(`launcherIcon`) — 첫 글자가 나오기 전 `생각 중…`은 점 세 개, 그 뒤 `답변 중…`은 써지는 글줄, `답변 완료`는 체크와 보라색, `답변 실패`는 느낌표와 빨간색. 그림은 돌지 않고 부드럽게 바뀐다(번역 버튼은 돌면서, 질문 버튼은 부드럽게 — 사용자가 고름). 글자는 `aria-label`과 툴팁에 남는다. 그동안에도 번역 버튼과 함께 숨고, `답변 중…`이나 `답변 완료`·`답변 실패`로 바뀌면 숨어 있던 질문 버튼만 나왔다가(`callChatLauncher`) 같은 시간 뒤에 숨는다. 터치 기기에서 글을 선택하면 그 자리에 선택 버튼이 뜨므로 숨긴다), 글 선택 시 `질문하기`(`#lm-ask-button`), 선택 번역 말풍선. 창은 저절로 뜨지 않고 버튼 상태만 `생각 중…` → `답변 중…` → `답변 완료` → `대화`로 바뀐다
- 미리 둔 질문(`chatPresets`, 문자열 배열)은 입력칸 위의 버튼이고 누르면 바로 보낸다. 직접 쓰는 중, 답을 기다리는 중, 이전 페이지의 대화를 보는 중에는 숨긴다. 붙인 글·사진은 보내면 떼어 낸다(대화에 남아 있어 이어서 물을 수 있다). 빈 배열은 '버튼 없음'이므로 기본값으로 되돌리지 말 것
- **생각 다이얼**(`buildEffortDial`, 2026-12-25): 입력칸 왼쪽의 `effort` — `off/low/medium/high/xhigh/max`(팝업·설정의 Reasoning과 같은 목록). 누르면 `max`가 맨 위인 목록이 위로 펼쳐지고, 그대로 밀어서 고른다. 톡 치기·휠·화살표 키로도 바뀐다. 드럼처럼 돌리는 첫 방식은 화면 맨 아래라 아래로 끌 자리가 없어 바꿨다. **질문에만** 쓰고 설정은 바꾸지 않는다. 마지막에 고른 값을 storage의 `chatEffort` 키(`settings` 밖)에 기억하고, 고른 적이 없으면 설정의 Reasoning을 따른다. '기본값으로 복원'이 이 키와 `chatSize`도 지운다. 번역은 빠르게, 질문은 깊게 쓰기 위함이다. 질문마다 `turn.effort`로 저장되어 background가 다시 살아나도 유지되고, '다시 묻기'는 지금 다이얼 값을 쓴다. 생각에 쓸 토큰은 `CHAT_THINK_TOKENS`만큼 더 주되 모델이 읽을 수 있는 양의 25%를 넘지 않는다
- **생각 내용**(2026-12-26): 모델이 생각을 보내면 답 위에 `생각 중…`/`생각 완료됨 · N초` 줄이 생기고 오른쪽의 `보기`·`펼치기`·`숨기기`로 여닫는다. 처음에는 접혀 있고, **생각이 끝나도 저절로 접지 않는다**(사용자 결정). 펼친 상태는 다시 그려도 남게 `chatThinkOpen`에 둔다. `reasoning_content`·`reasoning`·본문 속 `<think>`를 모두 읽고(`visibleThinking`), 보여주기만 할 뿐 이어지는 질문에 싣지 않는다. 모델이 쓴 언어 그대로다
- 모델이 effort 단계를 지원하지 않거나 글·사진을 일부만 읽은 것은 `turn.notice`로 **답 위에** 답하기 전부터 보여준다(긴 답 아래에 있으면 못 본다). `turn.note`는 답이 끝난 뒤의 안내다
- 미리 둔 질문은 터치 기기에서 한 줄이고 옆으로 민다. 입력 줄은 effort·사진·입력칸·보내기 순이고 높이는 모두 38px다(사용자가 시안에서 고름)
- **사진 질문**: 데스크톱은 사진에 마우스를 올리면 오른쪽 위에 뜨는 작은 유리 아이콘(`#lm-image-button` — `paintGlass`가 뒤의 사진을 캔버스에 휘어 그린다. Safari 27은 `backdrop-filter: url()`을 무시하고 `-apple-visual-effect`도 웹페이지에서는 안 된다. 2초간 마우스를 멈추면 사진을 가리지 않게 사라진다), 터치 기기는 입력칸 왼쪽의 사진 버튼(`startImagePick` — 창을 내리고 `완료`를 누를 때까지 누른 사진을 크기와 상관없이 받는다. 다시 누르면 빠진다. `잠시 멈춤`을 누르면 사진 위에 놓인 페이지의 버튼(슬라이드 넘기기)을 누를 수 있다. 같은 `<img>`에 다른 사진을 넣는 슬라이드가 있어 사진은 요소가 아니라 주소로 구분한다. 버튼은 페이지에 사진이 없어도 보인다). 인용과 같은 자리(`chatQuote.images`)를 쓰고 질문 버튼은 `imagePresets`로 바뀐다. 사진 설명과 주변 글(`textAroundImage`)을 함께 보낸다
  - 사진은 **background가 주소로 직접 받는다**(`loadPageImage`). 페이지의 canvas·fetch는 다른 서버의 사진에서 막히고, 확장의 fetch는 CORS 허용이 없어도 된다(macOS Safari 27.2 실측, iOS 미확인). `captureVisibleTab`도 되지만 쓰지 않는다. 받을 때 API 토큰을 보내지 말 것
  - 한 질문에 5장까지(`IMAGE_MAX`). 창에 붙어 있는 동안 다른 사진을 누르면 더해지고, 창을 내려도 보내기 전까지 남는다. 예전 대화는 사진이 `turn.image` 하나라 background는 반드시 `turnImages(turn)`로 읽는다. 일부를 못 가져오면 빼고 답하며 알린다
  - 긴 변 1280px JPEG로 바꿔 보내고, 같은 사진은 대화에 한 번만 싣는다. 사진을 못 보는 모델이라고 서버가 알려주면(`readsImages`) 보내지 않고 안내한다
  - CSS 배경 이미지와 `<canvas>`는 대상이 아니다
- 화면은 `#lm-chat`의 **closed Shadow DOM**(`CHAT_CSS`) — 사이트 CSS·스크립트와 서로 닿지 않는다. 입력 중인 키가 사이트 단축키나 우리 단축키를 건드리지 않게 `isChatHost`로 거른다. 창 윗부분을 위로 끌면 화면 거의 전체로 커지고(`.tall`), 아래로 끌면 원래 크기로 돌아왔다가 내려간다(`setupChatDrag`, 갈 곳은 `chatDragEnd`). 다시 열면 늘 원래 크기다. **마우스를 쓰는 기기는 다르다**(2026-12-26): 위·왼쪽 변과 왼쪽 위 모서리를 끌어 크기를 바꾸고(`chatGrip`), 바꾼 크기는 storage의 `chatSize`(`settings` 밖)에 기억해 모든 사이트에 쓴다. 두 번 클릭하면 기본 크기다. 위치 옮기기는 넣지 않았다. 창은 애니메이션이 끝난 뒤에 숨긴다(`showChatPanel`, 시간은 `CHAT_CLOSE_MS`와 CSS가 같아야 함). 터치 기기에서는 입력칸을 직접 누를 때만 키보드를 띄우고(`focusChatInput`), 키보드가 뜬 채 닫으면 미끄러지지 않고 흐려진다(`still`) — 창과 키보드가 함께 움직이면 창이 튄다
- 진실의 원천은 background의 `chats`이고 storage(`chats`, 본문은 `chatPage:<id>`)에도 적는다. 개인정보 보호 창의 대화는 저장하지 않는다. 최대 20개
- **아이폰을 잠갔다 돌아오면 확장이 13~30초 동안 답하지 못한다**(iOS 27.3 시뮬레이터 실측, 2026-12-26). 새로 켜지느라 늦거나, 멈춘 채로 남아 Safari가 끝낼 때 빈 답이 온다. 그래서 질문·선택 번역·번역 시작은 `sendUntilAnswered`로 보내 빈 답이면 다시 보낸다. 두 번 받을 수 있으므로 질문은 `askId`로 구분한다. 1.5초가 넘으면 깨우는 중이라고 알리고, 대화가 있는 페이지는 돌아오는 순간 미리 깨운다. 빈 답이 이어지면 약 15초 동안 여섯 번까지 보낸다(`ANSWER_RETRY_MS`)
- **끝내 답을 못 받으면 `원인 복사`를 보여준다**(2026-12-26, `reportNoAnswer`·`showChatNoAnswer`). 아이폰에서는 콘솔을 볼 수 없어, 페이지가 보낸 메시지의 결과(`contacts`)와 background의 기록(`noteEvent` → storage의 `diagnosis`, 40개)을 글로 복사한다. 주소와 글은 넣지 말 것. 복사할 글은 누르기 전에 만들어 둔다 — 누른 뒤에 기다리면 Safari가 복사를 막는다
- **답이 도는 중 background가 죽으면** 질문이 `waiting`으로 남고, 페이지가 보내는 다음 `chat-*` 메시지에서 다시 요청한다. 평소에는 background가 10초마다 `chat-nudge`를 보내고 페이지가 핑으로 답해 살려 둔다
- **Safari를 껐다 켜면 탭 번호가 바뀐다**(iOS 27.3 시뮬레이터 실측). `storage.session`의 `chatRun`이 달라졌으면 옛 번호를 버리고(`releaseOldTabs`), 마지막 주소(`at`)가 같은 탭에 돌려준다(`claimChats`). 번호를 그대로 믿으면 대화를 잃거나 남의 탭에 붙는다. 주인을 못 찾은 대화는 7일 뒤 지운다
- 전체 질문은 본문(`chatPageText`)을 시스템 프롬프트 맨 앞에 고정해 보내고(이어지는 질문에서 프롬프트 캐시 재사용), 선택 질문은 그 글과 앞뒤만 보낸다. 모델이 읽을 수 있는 양(`modelInfo` — LM Studio·vLLM·llama.cpp가 알려주는 필드가 각각 다르다)의 60%를 넘으면 앞부분만 보내고 몇 %를 읽었는지 알려준다. 서버가 알려주지 않으면 64000으로 보고(2026-12-27 사용자 결정), 길다고 거절하면 절반씩 4000까지 줄여 다시 보낸다
- **번역한 페이지는 원문과 번역을 함께 보낸다**(2026-12-27 사용자 결정). 원문을 보는 중이든 번역을 보는 중이든 같다
  - 전체 질문: 원문 줄 바로 아래에 `→ 번역`을 붙인다(`readableText`의 `side: 'both'`, 화면에 없는 쪽은 `translatedTexts`가 기록에서 읽는다). 둘을 합쳐 `chatBothMaxTokens`를 넘으면 원문만 보낸다(`createChat`이 대화를 만들 때 한 번 정한다). 0이면 늘 함께
  - 선택 질문: 선택이 걸친 글의 짝(`selectionPair`)을 `turn.pair`로 늘 붙인다. 한도와 상관없다. 앞뒤 글과 사진 주변 글은 화면에 보이는 쪽만이다
- 답은 마크다운으로 요청하고(`buildChatRequest`) 창에서 직접 그린다(`markdownBlocks` → `answerBlock`). `innerHTML`은 쓰지 않는다. 답 속의 주소는 누를 수 없는 글로만 보여주고 사진은 불러오지 않는다(페이지에 숨은 지시가 내용을 빼돌리는 것 방지)
- 답은 SSE로 흘려받는다(`streamAnswer`). 시간 제한은 전체가 아니라 **마지막 조각 이후** 기준이다
- `llmSemaphore`를 함께 쓰되 `acquire(cb, true)`로 줄 맨 앞에 선다 — 페이지 번역의 남은 그룹을 다 기다리지 않게
- iOS는 입력칸을 보이게 하려고 페이지를 스크롤하므로 키보드가 내려가면 되돌린다(`chatScrollY`). 키보드와 창 사이로 페이지가 비치는 틈은 iOS가 그 영역에서 페이지 요소를 잘라 생기며 CSS로 못 메웠다

### 진행률 보고 시점 (`reportProgress`)

팝업(`action: 'progress'`) + 페이지 표시기(`action: 'setProgress'`, 위 "페이지 진행률 표시기" 참고) + `session.progress`(팝업 재오픈 복원용) 세 채널을 `reportProgress(tabId, session, percent, text, current, total)` 하나가 동기화한다. **보고 종류가 두 가지이고, 섞으면 안 된다**:

- **단계 시작 보고** — 단계에 진입하는 즉시 그 단계 이름을 쓴다. 단계 전환을 사용자가 제때 인지하는 유일한 수단
- **단계 내 진척 보고** — 한 단계가 N개 요청으로 쪼개질 때만, 요청 완료마다 `(g/N)`을 갱신

2026-07-25 이전엔 `'문서 분석 중…'`만 시작 시점 보고이고 나머지가 전부 완료 시점 보고였다. 그래서 브리프 응답이 온 뒤에도 다음 갱신자(**첫 번역 그룹 완료**)까지 문구가 그대로 멈춰, 분석이 안 끝난 것처럼 보였음 — 실제로 그 침묵 구간에서 제일 긴 건 분석이 아니라 첫 번역 그룹의 LLM 왕복.

현재 보고 지점 전체:

| 시점 | 종류 | percent | text |
|---|---|---|---|
| `handleStartTranslate` 세션 시작 직후 | 시작 | 0 | `처리 중 · 글 모으기` |
| `filterUnits()` 진입 | 시작 | 0 | `처리 중 · 번역할 글 고르기` |
| 필터 그룹 완료마다 | 진척 | 0 | `처리 중 · 번역할 글 고르기 g/G` |
| `buildContextBlock()` 브리프 요청 직전 | 시작 | 0 | `처리 중 · 문서 분석` |
| `translateItems#requestGroups` main 진입 | 시작 | 0 | `생각 중 · 0/N` |
| 번역이 적용될 때마다 | 진척 | 계산값 | `번역 중 · g/N` |
| 동 retry 패스 진입 | 시작 | 직전값 유지 | `처리 중 · 빠진 글 다시 번역` |
| 최종 스윕 직전 (남은 게 있을 때만) | 시작 | 100 | `처리 중 · 번역 적용` |
| invalid 단위 회복 패스 진입 | 시작 | 100 | `처리 중 · 서식 복구` |
| 완료(`action: 'done'`) | 종료 | 100 | `번역 완료 · N개 세그먼트 · S초` |

- 필터·분석 단계가 percent 0 고정인 이유는 위와 같음(메인 바 재주행 방지). 주입·회복 단계가 100 고정인 것도 같은 이유
- **문구는 `<단계> 중 · 자세한 내용` 꼴이고 팝업에 나타난다**(페이지에는 넣지 않는다 — 사용자 결정). 단계는 네 가지: `대기 중`(슬롯을 바로 못 얻음 — `acquireLlmSlot(onWait)`. 우리 확장의 다른 요청만 알 수 있고 다른 프로그램이 서버를 쓰는 것은 모른다), `처리 중`, `생각 중`(요청 뒤 첫 글자 전), `번역 중`. 생각 중과 번역 중은 그룹마다 오간다(`setStage`)
- **부분 적용(§6) 이후 `번역 중 · g/N`은 "번역 + 페이지 적용까지 끝난 분량"을 뜻한다** — 별도의 적용 단계가 사실상 사라져 `처리 중 · 번역 적용`은 최종 스윕이 비어있지 않을 때만 뜬다(정상 흐름에선 거의 안 뜸)
- **`silent: true`로 부른 `translateItems`(§8 회복 패스)는 단계 시작 보고도 생략한다** — 그 단계 문구는 `handleStartTranslate`가 `'처리 중 · 서식 복구'`로 이미 썼고, 여기서 또 쓰면 메인 진행률이 0→100%로 두 번 돈다
- 스킵되는 단계는 문구도 안 뜬다(필터 off, 문맥 off, `contextCache` 히트로 브리프 생략). 이땐 직전 단계 문구가 다음 단계 진입까지 유지되지만, 모든 단계가 시작 시점 보고를 하므로 침묵 구간이 한 단계를 넘지 않음
- 세션 시작 직후(`createSession`)의 `session.progress`는 `{percent: 0, text: ''}`인데, popup은 `text`가 비면 `'처리 중'` 폴백을 쓴다(`popup.js#restoreSessionState`). 첫 시작 보고가 즉시 나가므로 이 폴백은 사실상 안 보임
- **완료 문구만 `reportProgress`를 안 거친다** — 세션이 이미 끝나 `session.progress`가 무의미하고(`finally`에서 `sessions.delete`), 영속 복원은 `translationState`의 done 엔트리가 담당하기 때문. popup의 `done` 핸들러가 `showDoneProgress(message.text)`로 막대만 내리고 문구를 남긴다. 소요시간은 `createSession`의 `startedAt` 기준이라 추출·전처리·분석·번역·주입 전부 포함 — 사용자가 버튼 누르고 기다린 시간과 일치. 1초 미만도 `Math.max(1, …)`로 `1초`로 표시
- 완료 문구가 사라지는 시점: 재번역 시작 / 페이지 이동·탭 닫힘(`cleanupTab`) / 에러·취소. 상태 표시줄(`statusText`)은 건드리지 않으므로 LLM 서버 연결 상태 표시와 충돌하지 않는다

### 페이지 진행률 표시기 (`progressStyle`)

페이지 맨 아래의 가로 막대다. `settings.progressStyle`은 `'bar'`(표시, 기본) / `'none'`(표시 안 함). 우하단 도넛(`'circle'`)은 버튼 테두리가 돌게 된 뒤 겹쳐 보여서 2026-12-25에 없앴고, 저장된 `'circle'`은 `normalizeSettings()`가 `'bar'`로 바꾼다. **버튼 = 작업 중이고 누르면 취소, 막대 = 얼마나 됐나**로 역할을 나눈다 — 버튼은 가만히 있으면 숨으므로 진행률을 버튼 테두리에 넣지 말 것. background는 이 값을 보지 않는다: `showProgress`/`setProgress`/`hideProgress`는 이 값과 무관하게 **항상** 나가고, 그릴지 말지는 content script가 정한다.

- **표시와 세션 keepalive는 별개 관심사다.** `'none'`이어도 `showProgress`/`hideProgress` 케이스는 `startSessionKeepalive`/`stopSessionKeepalive`를 그대로 호출한다 — 여기서 두 관심사를 섞으면 **표시를 끈 사용자만** iOS에서 background가 유휴로 죽어 번역이 끊긴다. `showProgressBar`/`hideProgressBar`/`updateProgressBar` 어느 것도 keepalive를 만지지 않는 게 그 경계이고, 테스트가 문자열 수준으로 박제한다
- **0%인 동안에는 짧은 조각이 좌우로 흐른다**(`lm-waiting`) — 글 모으기·고르기·문서 분석·첫 번역 대기가 모두 0%라, 버튼까지 숨으면 화면에 아무 표시가 없었다. '동작 줄이기'를 켠 기기에서는 움직이지 않고 막대가 옅어졌다 진해진다
- 상태는 DOM이 아니라 `progressState = {percent, text, visible}`에 있다 — 번역 중에 껐다 켜면 요소를 새로 만들기 때문
- content script는 페이지 수명 내내 살아있어 init의 1회 설정 로드로는 옵션 변경이 반영되지 않는다 → `setupSettingsSync()`가 `chrome.storage.onChanged`를 구독해 즉시 다시 그린다. (`maxSegmentChars`는 세션 시작 시점에 읽히므로 이 동기화 없이도 신선했지만, 표시기는 이미 화면에 있는 DOM이라 다르다)
- **클래스 이름은 전부 `lm-` 접두사** (`lm-visible`/`lm-bar`, 컨테이너 id는 이미 `lm-translate-progress`). 여긴 그 페이지의 전역 CSS 네임스페이스라, `ring`·`bar` 같은 흔한 이름을 쓰면 사이트 CSS가 우리 요소를 그대로 때린다 — 실제로 어떤 사이트의 `.ring` 규칙이 SVG에 파란 배경을 칠해 옛 도넛 위에 파란 사각형이 떴다. `.visible`이 물렸다면 표시기가 통째로 안 보였을 것(원인 추적이 훨씬 어려운 증상). 테스트가 마크업·CSS 양쪽에서 접두사 없는 이름을 금지한다
- 같은 이유로 표시기 CSS는 **상속·기본값을 기대하지 않는다** — 폰트·박스 모델·색·배경을 전부 명시하고, 페이지가 태그 선택자(`svg`, `span`)로 건드릴 수 있는 것은 되돌려 놓는다. 오버레이지 페이지 콘텐츠가 아니므로 `user-select: none`도 함께 붙인다

### 번역한 글 표시 (`highlightTranslated`)

2026-12-26 추가, 기본 꺼짐. 번역한 글 뒤에 옅은 보라색 배경을 깐다(사용자가 시안에서 고름). 페이지의 요소·스타일을 바꾸지 않도록 CSS Highlight(`lm-translated`, 밝은 글자에는 `lm-translated-dark`)로 칠한다.

- `injectUnit`이 새로 만든 텍스트 노드(`record.texts`)만 칠한다 — 그대로 둔 코드·그림과 사이트가 나중에 붙인 원문에는 배경이 없어, 번역되지 않은 부분을 알아볼 수 있다
- 원문 그대로 돌아온 글(제품명 등)은 칠하지 않는다
- 번역이 적용될 때는 더하고(`applyTranslations` 안의 `tintTranslated`), 원문 ↔ 번역 전환과 설정 변경 때는 처음부터 다시 칠한다(`retintTranslated`)
- `StaticRange`를 쓴다. 살아 있는 `Range`는 수천 개가 쌓이면 페이지가 바뀔 때마다 느려진다

- 색과 진하기는 고를 수 있다(`highlightColor`, `highlightStrength`). `::highlight()`에는 요소의 스타일로 색을 줄 수 없고 `<style>`은 페이지의 CSP에 막힐 수 있어 `adoptedStyleSheets`로 넣는다(`applyTintColor`). `content.css`의 색은 그것이 실패했을 때의 기본값이다
- **Safari는 블록 상자와 같은 부모에 든 글에는 `::highlight` 배경을 칠하지 않는다**(iOS 27.3 시뮬레이터 실측). `<li>글<ul>…</ul></li>` 같은 글에는 배경이 안 보인다

### 문단 하나만 원문 보기 · 다시 번역

2026-12-26 추가. 번역된 문단을 `⌥`+클릭하면(터치 기기는 글을 선택하고 `문단 원문`) 그 문단만 원문으로 바뀌고, 원문을 보는 동안에만 문단 끝에 `번역으로`·`다시 번역`(`.lm-paragraph-bar`)이 붙는다. 한 알약 안의 그림 둘이고(사용자가 고름), 번역 중에는 도는 화살표 하나만 남아 테두리가 돌며 누르면 취소된다. 실패한 이유는 글로 보여준다. 상태는 `paragraphs` 배열이고, 원문 ↔ 번역은 페이지 전체 전환과 같은 `unitUndoRecords`를 쓴다.

- 원문 노드를 잠시 `translatedNodes`에 넣는다(`marks`). 안 그러면 자동 번역이 새로 나타난 글로 보고 번역한다. 걷는 곳은 `closeParagraph` 하나다
- 터치 기기에서 `선택한 글 질문`은 선택한 글만, `문단 원문`은 선택이 걸친 문단 전부를 다룬다. 어디까지 바뀌는지 누르기 전에 알 수 있게 그 문단들 위에 옅은 표시(`.lm-paragraph-scope`)를 얹는다
- 링크·버튼 위의 `⌥`+클릭은 받지 않는다(링크는 Safari의 내려받기). 문단 상자의 빈 곳도 무시한다(`isInRecord`)
- 다시 번역은 선택 번역과 같은 길로 요청한다(`startTextJob`, `translate-text`의 `previous`). 앞의 번역과 앞뒤 글, 이 페이지의 문서 분석(설정을 껐으면 빼고)을 함께 보낸다. 새 번역은 `save-translation`으로 저장해 다음에도 쓴다
- Qwen4가 원문에 없는 `<k0>` 표시를 드물게 끼워 넣어 `dropStrayMarkers`로 뺀다
- 버튼 줄은 `inline-flex`여야 한다 — 블록이면 위의 Safari 문제로 원문의 회색 배경이 사라진다
- 서식 복구(노드별 폴백)를 거친 글은 기록이 달라 대상이 아니다

### 바뀔 때의 움직임 (`switchEffect`, `smoothHeight`)

2026-12-26 추가. 둘은 따로 켜고 끈다. '동작 줄이기'를 켠 기기에서는 둘 다 움직이지 않는다.

- **전환 효과**(`playSwitch`): 원문 ↔ 번역 전환에만. View Transitions로 화면을 찍어 겹치므로 페이지 요소를 건드리지 않는다. 효과 CSS를 `content.css`에 두면 사이트 자신의 화면 전환까지 바뀌므로 `animate({pseudoElement})`로 넣고, 끝나면 반드시 취소한다. 지원하지 않는 Safari(18 미만)에서는 효과 없이 바뀐다
- **원문 ↔ 번역은 `switchView` 하나로만 바꾼다**(2026-12-27). `showOriginal`/`showTranslation`을 직접 부르면 그 길에서만 효과가 빠진다 — 원문을 보다 `⌥A`를 누르면 효과 없이 바뀌던 원인이고, 테스트가 막는다. 원문을 보는 중의 `⌥A`는 페이지 버튼처럼 번역으로 돌아가기만 한다(남은 글은 `continueManual`이 잇는다)
- **화면은 한 박자 뒤에 바뀐다** — `switchView` 직후에 `showingOriginal`을 읽지 말고 `done`이나 `afterSwitch`에서 읽을 것. `extract-units`도 그래서 기다린다. 1초 안에 시작되지 않으면 효과 없이 바꾼다
- **높이**(`changeSmoothly`): 전환할 때와 번역이 하나씩 적용될 때. 화면에 보이고 글만 든 평범한 블록만 움직인다. 화면 위쪽으로 걸친 블록은 바로 바꿔 `keepScrollPosition`과 어긋나지 않게 한다. 표의 칸, 줄 수를 제한한 글, 다른 블록을 품은 상자는 제외

### 동시 요청 세마포어 (`llmSemaphore`)

2026-07-20에 도입. LLM 서버로 나가는 **모든** fetch(번역 그룹·필터 그룹·브리프)가 공유하는 전역 슬롯 풀 — 탭(세션) 수와 무관하게 서버로 나가는 동시 요청 총량을 한도로 제한한다. `createLlmSemaphore(initialLimit)`이 코어를 만들고, `const llmSemaphore = createLlmSemaphore(1)` 전역 인스턴스 하나를 모든 fetch 지점이 공유한다.

- **콜백 동기 코어**: `acquire(cb)`는 슬롯이 비어있으면 `cb(release)`를 그 자리에서 동기 호출한다. 프로미스나 타이머를 안 거치는 순수 동기 상태 전이라서, 이 프로젝트의 테스트 하니스(node 없이 macOS 내장 JavaScriptCore를 `osascript -l JavaScript`로 돌리는 동기 러너)로 그대로 검증 가능하다는 게 이 형태를 고른 이유. 호출부는 `acquireLlmSlot()` 프로미스 래퍼(`new Promise((resolve) => llmSemaphore.acquire(resolve))`)로 감싸 `await`로 쓴다. FIFO 대기열(`waiters`)이라 먼저 `acquire`한 쪽이 먼저 슬롯을 받는다. `setLimit(n)`은 상향 시 대기자를 즉시 깨우고, 하향 시엔 이미 잡힌 슬롯을 강제 회수하지 않고 새 배정만 축소한다. `release()`는 중복 호출 방어(내부 `released` 플래그)가 있어 이중 반납으로 한도를 초과 실행하는 사고를 막는다.
- **슬롯 적용 3곳**: `callChatCompletions`의 retry 루프 안 fetch(시도마다 매번 재획득), `filterUnits#runFilterGroup`의 fetch, `buildContextBlock`의 브리프 fetch. **fetch 한 번 = 슬롯 한 번, 반납은 무조건 `finally`** — 이 불변식이 깨지면(에러 경로에서 반납 누락 등) 한도가 영구히 줄어드는 슬롯 누수가 생긴다.
- **타이머는 슬롯 확보 후 시작**: 세 지점 모두 `await acquireLlmSlot()`으로 슬롯을 받은 다음에야 `setTimeout(() => controller.abort(), timeout)`을 건다. 세마포어 대기 시간이 타임아웃에 포함되면 `maxConcurrentRequests: 1`(순차) 상태에서 뒤쪽 그룹이 앞 그룹 처리를 기다리는 동안 자기 타임아웃 시계가 이미 돌고 있었던 셈이 되어, 차례가 오기도 전에 타임아웃으로 죽는 오판이 생긴다.
- **`translateItems#requestGroups`의 워커는 슬롯을 직접 획득하지 않는다** — 슬롯 획득은 `callChatCompletions` 내부에서만 일어난다. 워커 풀이 바깥에서 한 번 더 슬롯을 잡으면 `maxConcurrentRequests: 1`에서 워커 자신이 쥔 슬롯을 기다리며 `callChatCompletions` 내부 획득이 영원히 못 깨는 데드락이 된다.
- **`setLimit`은 세션 시작 시 갱신**: `handleStartTranslate()`가 `createSession()` 직후 `llmSemaphore.setLimit(effectiveMaxConcurrent(mergedSettings))`를 호출한다. 세마포어가 전역 싱글턴이고 설정도 전역 storage라, "마지막으로 시작된 세션의 설정값"이 곧 현재 한도가 된다 — 두 탭이 다른 `maxConcurrentRequests`로 번역을 시작하면 나중 시작한 쪽 값이 이긴다(둘 다 같은 storage를 저장/로드하므로 실제로는 거의 항상 같은 값).

### 비영속 background와 세션 keepalive (iOS 이식 2단계 — **현재 활성**)

2026-07-26에 `persistent: true` → **`false`**로 전환. iOS는 비영속을 요구하고, macOS도 같이 바꾼 이유는 **"background가 죽어서 생기는 버그"가 개발 머신에서 재현되게** 하기 위함이다(`true`로 두면 그 부류 버그가 아이폰에서만 터지고, 아이폰 디버깅은 재설치·7일 프로비저닝 만료 때문에 훨씬 비싸다).

비영속 background는 **유휴 25~30초에 죽는다**(iOS 18.7 실측). 그리고 **진행 중인 `fetch`는 유휴 타이머를 리셋하지 않는다** — 반면 content script가 보내는 메시지는 리셋한다. 그래서:

- `content.js#startSessionKeepalive()` / `stopSessionKeepalive()` — **`showProgress` ~ `hideProgress` 구간 내내** 10초마다 핑. 이 구간이 곧 세션 수명이라 오케스트레이션이 background에 남아있어도 죽지 않는다
- **`hideProgress`는 `handleStartTranslate`의 `finally`에서 나간다** — 완료·에러·취소뿐 아니라 `try` 안의 조기 return(추출 실패, 필터 후 0건)까지 덮어야 핑이 확실히 멈춘다. 옛 코드처럼 done/catch 두 곳에만 두면 조기 return 시 핑이 영원히 돌고 진행률 바도 안 사라진다
- **background가 10초마다 페이지에 말을 걸고(`keepAwake` → `nudge`) 페이지가 핑으로 답한다**(2027-01-01). 페이지의 타이머만 믿으면 안 된다: macOS Safari는 가려진 탭을 통째로 멈춰 핑이 끊기고, 마지막 메시지에서 정확히 30초 뒤 background를 닫는다(기록 확인). 멈춘 탭도 메시지를 받으면 깨어나 답한다. 수동·자동·선택 번역이 모두 쓴다. 시뮬레이터는 가려진 탭을 멈추지 않아 그냥은 재현되지 않는다 — 시험용 복사본에서 페이지의 핑 타이머를 끄면 된다(30.9초에 끊김 → 고친 뒤 끝까지 감)
- **번역 도중 background가 꺼지면 페이지가 알아챈다**(2027-01-01). 꺼지면 `hideProgress`가 오지 않아 막대가 끝없이 움직였다. 핑의 답에 실린 `busy`(이 탭의 번역이 도는가)가 `false`이거나 여섯 번 이어서 답이 없으면 `onSessionLost`가 막대를 멈추고 `이어서 번역`을 보여준다. 탭으로 돌아오면 바로 확인한다. 자동 번역 묶음은 실패로 세고 다시 보낸다. 꺼진 번역의 `번역 정보`는 남지 않는다
- **`contextCache`가 메모리 Map → `chrome.storage.local`로 이동**했다. 이 캐시는 세션과 세션 *사이*를 건너야 의미가 있는데(재번역 시 글로서리 드리프트 방지), 비영속에서는 그 사이에 background가 죽는다. 닫힌 탭 엔트리는 `sweepOnStartup()`이 함께 청소한다(영속이 됐으니 안 하면 계속 쌓임)
- background의 저장은 `saveLocal()`로 한다(실패하면 최대 3번 재시도). macOS Safari는 확장이 **다시 설치되는 순간**의 저장을 공간이 남아도 `Exceeded storage quota`로 거절한다(2026-12-24 실측)
- **iOS에서는 background의 `chrome.tabs.query({})`가 콜백을 부르지 않는다**(iOS 27.3 시뮬레이터 실측) → `sweepOnStartup()`이 동작하지 않는다. 새로 저장하는 것은 이 청소에 기대지 말 것
- 반대로 **`inFlight` 맵은 메모리에 그대로 둔다** — fetch 수명 안에만 살면 되고, background가 죽으면 in-flight fetch도 함께 죽으므로 소실이 무해하다. 이 구분이 "무엇을 storage로 내리는가"의 기준이다

이 단계는 **오케스트레이션을 옮기지 않고** 세션 keepalive만으로 iOS를 감당할 수 있는지 보는 최소 변경이다. 감당되면 재설계 스펙의 §2~§4(주도권 이전)는 불필요해지거나 연기된다. 판단 근거는 실기 결과.

### keepalive / in-flight 추적 (선택 번역이 사용)

2026-07-26에 추가. **페이지 번역은 이 경로를 쓰지 않고**, 선택 번역이 `createKeepalive`와 `inFlight`를 쓴다. **`stop()`은 요청이 어떻게 끝나든 불려야 한다** — 빠지면 핑이 영원히 남는다. 설계 전문은 `docs/superpowers/specs/2026-07-26-ios-content-script-orchestration.md`, 실측 근거는 `docs/ios-portability.md` §0.

배경: iOS의 비영속 background는 유휴 25~30초에 죽는데 **진행 중인 fetch는 유휴 타이머를 리셋하지 않는다**(실측). 반면 content script가 보내는 메시지는 리셋한다. 그래서 LLM 요청이 도는 동안 content script가 10초마다 핑을 보내 background를 살려둔다.

- `content.js#createKeepalive(requestId, deps)` — 타이머 수명 관리의 **콜백 동기 코어**. `setInterval`/`clearInterval`/`send`를 주입받는 이유는 `llmSemaphore`와 같다(JSC 동기 러너로 검증하기 위함). 중복 start/stop 방어 포함
- `background.js`의 `inFlight` Map(`requestId → {controller, lastPingAt}`) + `touchInFlight`(핑 수신) + `sweepStaleInFlight`(핑 끊긴 요청 abort) + 10초 주기 청소기
- **핑이 끊겼다 = 요청을 기다리던 쪽이 사라졌다.** 명시적 취소·탭 닫힘·페이지 이동·content script 사망이 전부 이 하나로 수렴한다. 안 끊으면 버려진 요청이 `llmSemaphore` 슬롯을 최대 `apiTimeout`(자동 계산 시 10분)까지 쥐어 다른 탭이 통째로 멈춘다
- 이 맵은 **fetch가 도는 동안에만** 존재하는 상태다. background가 죽으면 맵도 사라지지만 in-flight fetch도 함께 죽으므로 소실이 무해하다 — 유휴 구간을 건너 살아남아야 했던 `sessions` Map과 다른 성격

### 시스템 프롬프트 설계 (중요 — 건드릴 때 주의)

포맷 엄격성과 번역 자연스러움이 서로 경쟁하는 관계라는 걸 실측으로 확인함:
- 처음엔 포맷 규칙만 있었음 → 번역이 "기계번역 티" 심하게 남 (직역, 문맥 무시)
- 자연스러운 번역 지시를 길게 추가했더니 → 작은 모델에서 인덱스 누락 발생 (특히 full mode, 40개 항목 한 번에 보낼 때)
- 현재 절충안: 스타일 지시는 한 문장으로 짧게, 포맷 규칙(특히 "정확히 N줄" 요구)은 프롬프트 **맨 끝**에 동적으로 `${texts.length}` 값을 박아서 재강조 (recency 효과 — 모델이 프롬프트 뒷부분 지시를 더 잘 따르는 경향 이용)

블록 단위 개편(위 "번역 파이프라인" 참고)으로 마커(`<a0>…</a0>`/`<code1/>`) 보존 규칙 4문장("태그 쌍을 유지하고 원본 내용에 대응하는 단어를 감싸라", "번호를 추가/삭제/재부여하지 말라" 등)이 스타일 지시 문장과 **같은 단락**에 이어붙는 형태로 추가됨 — 각 문장은 짧고 명령형으로 유지했지만 "스타일 지시는 한 문장" 원칙 자체는 "스타일+서식 보존 지시는 한 단락"으로 완화된 셈. 대신 라인 수/인덱스를 다루는 포맷 규칙 단락과 `CRITICAL: 정확히 N줄` 재강조는 위치·문구 모두 손대지 않아 recency 절충 구조는 그대로 유지됨.

이 균형을 다시 깨는 방향(스타일 지시 늘리기, 포맷 강조 줄이기)으로 수정할 땐 반드시 **작은/약한 모델 + full mode + 항목 수 많은 페이지**로 회귀 테스트할 것.

문맥 주입(§2.5) 도입으로 컨텍스트 섹션(`"Context about the document (REFERENCE ONLY — never translate or output this section):"` 헤더 + 메타데이터/브리프 본문 + `"Use the glossary renderings consistently whenever these terms appear."` 꼬리)이 스타일+마커 보존 단락 뒤·포맷 규칙 단락 앞에 삽입됨(`buildSystemPrompt()`). `CRITICAL: 정확히 N줄` 재강조는 여전히 프롬프트 맨 끝 불변 — recency 효과와 KV 캐시 재사용 둘 다 최적(세션 내내 그룹마다 바뀌는 값은 `${count}`뿐, 컨텍스트 블록도 세션 중 고정). `contextBlock`이 `null`(off거나 두 층 다 실패)이면 `buildSystemPrompt()`가 만드는 문자열이 이 기능 도입 이전 프롬프트와 완전히 동일함이 테스트로 박제되어 있음(off 시 무회귀 보장).

## 설정 스키마 (`chrome.storage.local.settings`)

```js
{
  serverUrl: 'http://localhost:1234',   // 옛 키 lmStudioUrl은 settingsFrom()이 승계
  apiToken: '',              // 비면 Authorization 헤더 자체를 안 보냄 (buildApiHeaders, 아래 참고)
  model: 'qwen3:8b',
  sourceLang: 'auto',        // 'auto'|'en'|'ja'|'zh'|'de'|'fr'|'es'
  translationMode: 'batch',  // 'batch'|'full'
  maxTokens: 0,              // 0 = 자동 계산 (아래 참고)
  apiTimeout: 0,             // 0 = 자동 계산
  reasoningEffort: 'none',   // 'none'(화면에는 off)|'low'|'medium'|'high'|'xhigh'|'max'
  thinkingBudget: '',        // 생각에 쓸 수 있는 토큰. '' = 보내지 않음, 0 = 정말 0을 보낸다 — 아래 참고
  maxSegmentChars: 0,        // 0 = 1500, 하한 300으로 클램프. 블록 절단/패킹 공통 예산 (batchSize 은퇴 후 대체)
  nodeFallback: true,        // true = 마커 검증 실패 단위를 노드별 레거시 경로로 회복(서식 보존), false = 마커만 벗긴 평문 주입(번역만 보존)
  filterEnabled: false,      // true = 번역 전 LLM 전처리 — 비번역 단위(JS 코드·식별자 등)를 YES/NO 분류로 제외 (파이프라인 §2, fail-open)
  contextEnabled: true,      // true = 문맥 주입 — 문서 전역 컨텍스트(메타데이터+브리프)를 모든 요청에 주입 (파이프라인 §2.5, fail-open)
  maxConcurrentRequests: 1,  // 전역 동시 LLM 요청 수. effectiveMaxConcurrent()가 1~16 클램프. 1(기본) = FIFO 순차로 기존과 동등. 서버가 병렬 추론을 지원할 때만 올릴 것 (LM Studio 병렬 설정 / vLLM / Ollama num_parallel)
  temperature: '',           // '' = 보내지 않음(서버 기본값). topP, topK도 같다 — samplingParams()
  topP: '',
  topK: '',
  highlightTranslated: false, // true = 번역한 글에 옅은 배경 — 위 "번역한 글 표시" 참고
  highlightColor: '#7f77dd', // 그 배경의 색
  highlightStrength: 'light', // 'light' | 'medium' | 'strong'
  switchEffect: 'wave',      // 'wave'(위에서부터) | 'fade'(겹쳐서) | 'none' — 위 "바뀔 때의 움직임" 참고
  smoothHeight: true,        // 글 길이가 달라질 때 높이를 서서히
  progressStyle: 'bar',      // 'bar'(하단 막대) | 'none'(숨김). content.js만 소비 — 아래 "페이지 진행률 표시기" 참고
  briefSampleChars: 0,       // 문서 분석에 보낼 글자 수. 0 = 1500, 하한 300
  glossaryTerms: 0,          // 문서 분석이 뽑는 용어 수. 0 = 15, 최대 100
  saveTranslations: true,    // 번역을 저장해 두고 같은 글에 다시 쓴다 — 위 "저장된 번역" 참고
  autoTranslate: true,       // true = 번역한 페이지에서 새로 나타난 글을 이어서 번역 — 위 "자동 번역" 참고
  shortcutTranslate: 'Alt+KeyA', // 위 "단축키" 참고. '' = 끔
  shortcutToggle: 'Alt+KeyZ',
  shortcutChat: 'Alt+KeyX',
  pageButton: 'auto',        // 'auto'(외국어 페이지에만) | 'on' | 'off' — 위 "페이지 버튼" 참고
  pageButtonIdleSec: 3,      // 가만히 있으면 버튼을 숨기기까지의 초. 0 = 숨기지 않음
  selectionTranslate: true,  // 글을 선택하면 번역 버튼 표시 — 위 "선택 번역" 참고
  chatButton: true,          // 페이지 구석의 질문 버튼 — 위 "질문하기" 참고
  chatPresets: ['세 줄로 요약해줘', '쉽게 설명해줘', '핵심 용어를 설명해줘'], // 질문 창에 미리 두는 질문
  chatBothMaxTokens: 0,      // 질문할 때 원문과 번역을 합쳐 이 토큰 수를 넘으면 원문만 보낸다. 0 = 늘 함께
  imageButton: true,         // 사진에 질문하기
  imagePresets: ['이 사진 설명해줘', '사진 속 글자 번역해줘', '이 도표 해석해줘'], // 사진에 미리 두는 질문
  servers: [],               // 등록 서버 [{id, name, serverUrl, apiToken, model}] — 아래 "등록 서버 목록" 참고
  activeServerId: '',
}
```

- **`batchSize`는 제거됨** (블록 단위 개편으로 "몇 개씩 묶을지"가 "글자 예산으로 얼마나 채울지"(`maxSegmentChars`)로 대체됨). UI, 로직, 기본 설정 객체 리터럴(`background.js`/`content.js`) 어디에도 남아있지 않음 — `chrome.storage.local`에 저장된 옛 값이 있어도 스프레드 병합 시 그냥 무시됨(읽는 코드가 없으므로)
- **샘플링 값은 정한 것만 보낸다**(`samplingParams`, 2026-12-26 사용자 결정). 모델마다 맞는 값이 달라 서버에 맡긴다. 전처리·문서 분석·문단 다시 번역도 예외 없이 같다. `0`은 정한 값이므로 `||`로 다루지 말 것
- **생각 토큰 한도**(`thinkingBudget`, 2026-12-29)는 `samplingParams`가 함께 보낸다. 번역·전처리·문서 분석·질문에 모두 쓴다(사용자 결정). 이름이 서버마다 달라 llama.cpp의 `thinking_budget_tokens`와 vLLM의 `thinking_token_budget`을 둘 다 보내고, 거절당하면 `postChat`이 한도만 뺀다. 0도 정한 값이라 기본값은 빈 값이다. Qwen4(llama.cpp)는 정한 수에서 정확히 멈추는 것을 확인했고 vLLM·LM Studio·Ollama는 재지 않았다
- `maxTokens`/`apiTimeout` 자동 계산: `autoMaxTokens = max(2048, 1024 + totalChars*20)`, `autoTimeout = min(600000, 120000 + totalChars*500)` (요청 한 번이 **첫 글자를 쓰기까지**의 시간. 쓰기 시작하면 마지막 조각 뒤 2분(`WRITE_IDLE_MS`)만 재서, 느려도 쓰고 있는 번역은 끊지 않는다. 직접 정한 `apiTimeout`은 두 경우 모두에 쓴다. 2~10분. 바닥이 20초였을 땐 생각하는 모델로 짧은 글을 번역하면 반드시 시간 초과였다)
- `reasoningEffort`: OpenAI 표준 필드명 `reasoning_effort`를 body에 그대로 추가만 함. **모델별 분기 로직 없음 — 의도적임.** vLLM/Ollama의 OpenAI 호환 엔드포인트는 이 필드를 받아서 서버가 알아서 모델별로 내부 변환(vLLM: `enable_thinking` 자동 주입, Ollama: 내부 `think` 필드로 매핑)해줌. LiteLLM 소스를 직접 까본 결과, LiteLLM도 self-hosted 모델(Ollama/vLLM 경유)에 대해서는 모델별 매핑 코드를 안 짜고 그냥 이 필드를 통과시키기만 함 — 그러니 이 프로젝트도 모델명으로 분기하는 대신 표준 필드만 통과시키는 걸로 결정함.
- **`'none'`도 항상 명시해서 보낸다** (`postChat`, 2026-12-24). 예전엔 번역 요청에서만 필드를 뺐는데, 그러면 reasoning 모델이 자기 기본값(예: muse-glimmer는 `xhigh`)으로 돈다. 이 값을 모르는 서버가 400을 주면 필드를 빼고 한 번 더 보낸다
- **지원하는 단계는 모델마다 다르다** — 목록은 모델과 상관없이 여섯 단계를 모두 보여주고, 서버가 effort를 이유로 거절하면 가까운 아래 단계부터, 아래가 다 안 되면 위 단계로 다시 보낸다(`otherEfforts`). 모델 이름으로 나누지 않는다. 상태 코드도 서버마다 달라 거절 문구를 본다. 질문하기는 바꿔 답한다고 답 위에 알린다. 예: Qwen4(llama.cpp)는 `low`·`high`·`xhigh`만 받는다(2026-12-25 실측)
- **LM Studio는 `none`을 받고도 무시할 수 있다**(2026-12-24 실측): 끄기를 지원하는 inkling-2-mini도 계속 생각했고, muse-glimmer-1.5는 `low`~`xhigh`만 지원한다. `low`는 LM Studio에서도 통하므로 느리면 `low`를 권할 것. 모델별 허용값은 `GET /api/v1/models`의 `capabilities.reasoning.allowed_options`
- **LM Studio는 이 필드를 안정적으로 지원 안 함** (공식 문서 미기재, gpt-oss 한정 지원도 API 값이 무시되고 UI 설정값이 우선되는 미해결 버그 있음 — `lmstudio-bug-tracker#988`). 지금 당장은 켜도 눈에 띄는 효과가 없을 수 있음. vLLM/Ollama로 백엔드를 바꾸면 그때부터 제대로 작동하는 "미래 배선"으로 넣어둔 것.
- **평소 쓰는 모델은 Qwen4-35B(llama.cpp)이고 실행 설정·샘플링 권장값·측정은 `docs/qwen4-local.md`에 있다.** 한국어에 중국어·영어를 섞던 문제(2026-12-24, LoRA 없이 `none`에서 질문하기 6/6·페이지 번역 4/6)는 한국어 보정 LoRA로 크게 줄었다(한자 0, 다른 조각은 번역 줄의 2~3%에 남음). Temperature는 0.3이 낫다(2026-12-28, 섞인 줄 1.6%, 서버 기본값 1.0은 7.0%). 확장은 값을 보내지 않으므로 설정에 직접 넣는다. 확장에 한자 감지·재번역은 넣지 않기로 했다. `none`은 llama.cpp에서 실제로 생각을 끈다
- Gemma 4는 아예 다른 메커니즘(`<|think|>` 토큰을 system 프롬프트 맨 앞에 직접 삽입 — JSON 파라미터 아님)이라 `reasoning_effort`로 커버 안 됨. 아직 미구현.
- **`apiToken`은 `Authorization: Bearer <토큰>` 고정** (2026-07-26 추가). 헤더 조립은 `buildApiHeaders(settings)`(`popup/shared.js`) 한 곳이다. **토큰이 비면 헤더 키 자체를 안 붙인다** — 빈 Bearer가 나가면 토큰을 안 쓰는 로컬 서버가 401로 거절할 수 있어서. 기본값 `''`이므로 기존 로컬 사용은 요청 바이트까지 완전히 동일. 연결 확인에도 반드시 같은 헤더를 실을 것(빠지면 인증 서버가 멀쩡한데 팝업에 "연결 실패"로 뜸). 헤더 이름을 설정으로 빼는 안(`x-api-key` 등)은 설정 개수·"Bearer를 내가 써야 하나" 혼란 때문에 채택 안 함 — OpenAI 호환 엔드포인트(vLLM `--api-key`, Ollama, LiteLLM, OpenRouter)는 전부 Bearer라 실익이 없었음. **토큰은 `chrome.storage.local`에 평문 저장**된다(확장에 별도 보안 저장소가 없음). 옵션 UI는 `type="password"` + '표시' 토글이고, 그 토글은 화면 표시 전용이라 `FIELDS`에 없고 저장도 안 됨. 요청 로그(`console.log(JSON.stringify(body))`)는 body만 찍으므로 헤더는 안 새지만, **로그에 헤더를 추가하면 토큰이 콘솔에 남는다**

### 등록 서버 목록 (`servers`)

2026-12-24 추가. **실제로 쓰이는 값은 항상 최상위 `serverUrl`/`apiToken`/`model`이고 `servers`는 보관함**이다. 서버 전환 = 보관함의 값을 최상위로 복사(`selectServerPatch`). 그래서 background는 목록의 존재를 모르고, 요청 코드도 바뀌지 않았다.

- 옵션에서 주소·토큰·모델을 고치면 최상위와 목록의 해당 서버에 **함께** 써야 한다(`updateServerPatch`). 한쪽만 쓰면 전환했다 돌아올 때 편집이 사라진다
- 목록이 비어 있으면(도입 이전 설정) `serverList()`가 최상위 값을 1번 서버로 취급 — 별도 마이그레이션 없음
- 목록 갱신은 반드시 `writeSettings((s) => patch)` **함수형**으로 — 배열을 낡은 스냅샷으로 통째로 덮는 사고 방지
- 모델 목록·연결 테스트는 `GET /v1/models` 하나(`popup/settings-pages.js#fetchModels`, 팝업과 공용). 목록을 못 읽거나 '직접 입력'이면 텍스트 입력으로 폴백. 빠른 서버 전환 시 앞 서버의 늦은 응답은 시퀀스 번호로 버린다(popup의 `checkConnection`도 동일)
- popup의 모델 선택도 `updateServerPatch`로 저장한다. 연결 확인(`checkConnection`)이 받은 목록을 쓰고, 목록을 모르면 저장된 모델만 보여주고 잠근다
- '기본값으로 복원'은 접속 정보(`RESET_KEEP`)를 건드리지 않는다

### 서버 내보내기 · 가져오기

2026-12-27 추가. 설정 › 서버 맨 아래에서 등록 서버의 이름·주소·모델을 JSON으로 복사하거나 파일로 내보내고, 다른 기기에서 붙여넣거나 파일로 가져온다. 다른 설정은 담지 않는다.

- 내보낼 때(`openExportDialog`)와 가져올 때(`openImportDialog`) 모두 같은 모양의 창에서 서버를 고른다. 처음에는 전부 고른 상태다. 이미 똑같이 있는 서버는 아래에 따로 모으고 고르게 하지 않는다
- 두 방법(클립보드·파일)은 우열이 없으므로 `.tile`로 같은 색·크기다. 닫기는 왼쪽 위 `X` 하나이고 아래에는 할 일만 둔다(사용자가 시안에서 고름). 가져오기는 `#importSource`에서 방법을 고르고 `#importDialog`에서 서버를 확인한다
- 창이 떠 있으면 알림이 그 뒤에 가려지므로, 오류를 알릴 때는 창을 먼저 닫는다
- **토큰은 스위치를 켰을 때만 담는다.** 스위치 상태는 저장하지 않는다(늘 꺼진 채 시작). 토큰을 쓰는 서버가 없으면 숨기고, 있지만 고르지 않았으면 흐리게만 한다 — 숨기면 줄이 밀려 이어서 누른 것이 엉뚱한 서버에 닿는다
- 줄을 빨리 이어 누르면 iOS가 마지막 것만 `click`으로 보낸다. `touch-action: manipulation`으로는 안 막혀 `touchend`에서 직접 처리한다(`onQuickTap`)
- 가져오기는 바로 적용하지 않고 `openImportDialog`가 추가·변경을 먼저 보여준다. 화면과 저장이 같은 `planImport`를 쓰고, 저장할 때 최신 설정으로 다시 계산한다. 고르지 않은 서버도 짝은 지어야 화면과 결과가 같다(`isPicked`)
- 주소가 같으면 바꾸고 없으면 추가한다. 지우지 않으며, 비어 있는 값(빠진 토큰·이름·모델)으로는 덮지 않는다. 한 주소에 서버가 여럿이면 이름까지 같은 것을 먼저 짝짓는다. 고른 서버는 그대로다
- 하나라도 잘못됐으면 전부 거절한다(`parseServersText`)
- `localhost`는 기기마다 뜻이 다르므로 확인 창에서 알리고, `주소 고치기`를 누르면 입력칸이 나온다(`isLoopbackUrl`, `addAddressFix`)
- 확인 창의 버튼은 `mousedown`을 막아 포커스를 유지한다 — 안 그러면 iOS가 키보드를 내리며 창을 옮겨 첫 번째 누름이 사라진다
- 파일은 터치 기기에서 공유 창(`navigator.share`), 나머지는 내려받기다. 클립보드를 읽지 못하면 직접 붙여넣는 칸이 나온다. 다른 앱에서 복사한 것이면 iOS가 `붙여넣기` 확인을 한 번 더 띄운다

### 설정 읽기/쓰기 규약 (writer가 둘 — 어기면 조용한 데이터 손실)

설정 편집 표면이 popup 하나였을 땐 "열 때 로드한 스냅샷을 통째로 저장"이 안전했지만, options 페이지가 두 번째 writer가 되면서 깨졌다. 지금 지켜야 하는 것:

1. **쓰기는 반드시 `writeSettings(patch)`**(`popup/settings-pages.js`) — `get` → 병합 → `set`. 전체 객체를 통째로 쓰면 그 사이 다른 페이지가 저장한 변경이 소실된다. 같은 페이지 내 연속 저장은 `settingsWriteChain` promise 체인으로 직렬화(`updateTranslationState()`와 같은 패턴)
2. **읽기는 반드시 `settingsFrom(stored)`를 거침**(`popup/shared.js`) — 없는 값은 기본값, 옛 값(`lmStudioUrl`, 도넛 표시)은 지금 형태로. 옛 값을 먼저 고친 뒤 기본값과 합친다. 2026-12-27까지는 순서가 반대라 옛 주소를 물려받지 못했다
3. **background는 세션 시작마다 `await loadSettings()`** (`handleStartTranslate` 진입) — popup이 `start-translate`에 싣는 건 `{sourceLang, translationMode}`뿐이라, options에서 바뀐 서버·튜닝 설정은 이 재로드로만 신선해진다. **기동 시 1회 로드에만 의존하던 옛 구조는 popup이 매번 전체 설정을 보내서 가려져 있던 버그** — 팝업에서 항목을 뺀 지금은 재로드가 유일한 신선도 보장 수단이다
4. **기본값은 `popup/shared.js`의 `DEFAULT_SETTINGS` 하나**다. 저장한 뒤 화면마다 할 일은 각자의 `onSettingsWritten`에 둔다

화면 동기화는 위와 **별개 축**이다. `chrome.storage.onChanged`로 popup·options가 서로의 변경을 폼에 반영한다 — `sourceLang`/`translationMode`가 양쪽에 노출되므로 없으면 두 화면에 다른 값이 동시에 보인다. options는 편집 중(`document.activeElement`) 입력을 갱신에서 제외해 커서가 튀지 않게 하고, popup은 `serverUrl`이 바뀌면 `checkConnection()`을 다시 돌린다(상태 표시줄이 옛 서버 기준으로 남지 않도록). Safari에서 이 이벤트가 안 와도 저장값·번역 동작은 1~3이 독립적으로 보장한다 — **화면 동기화에 정합성을 의존하지 말 것**.

**설정 페이지의 화면 이동**: 지금 화면은 주소의 해시가 정한다. 해시가 없으면 좁은 화면은 메뉴 목록(`.layout.home`), 넓은 화면은 첫 섹션이다. 그래서 Safari의 밀어서 뒤로 가기로도 목록에 돌아온다. `‹ 설정`은 목록에서 들어온 기록(`history.state.fromParent`)이 있으면 `history.back()`, 없으면 해시를 한 단계 줄인다(`parentHash`). 섹션 안에서 더 들어갈 때는 `openInside`를 쓰고, 돌아오면 보던 자리로 간다. 미끄러지는 움직임은 버튼을 눌렀을 때만 넣는다(밀기는 Safari가 스스로 움직인다). 설명은 짧게 써서 늘 보이게 하고, 긴 10곳만 이름 옆의 작은 `ⓘ`(`.info`, `setupInfo`)로 연다 — 좁은 화면은 아래에서 올라오는 창, 넓은 화면은 누른 자리의 말풍선이고 `<dialog>` 하나를 함께 쓴다. 고를 때 꼭 필요한 내용은 `ⓘ`에 숨기지 말 것(줄 안에서 펼치던 `자세히`는 폭이 좁아 읽기 어려워 2026-12-26에 없앴다). 0이 자동인 숫자 칸(`FIELDS`의 `auto`)은 비워서 보여준다

옵션 페이지는 `chrome.tabs.create({url: chrome.runtime.getURL('options/options.html')})`로 연다. `chrome.runtime.openOptionsPage()`는 Safari에서 동작이 불확실해 쓰지 않는다 — 매니페스트의 `options_ui` 선언은 Safari 확장 관리 UI의 진입점 용도.

## 상태 관리 (탭별 세션)

background 메모리의 `sessions` Map(tabId → `{abortController, cancelled, discarded, progress, startedAt}`)이 진행 중 세션의 진실의 원천. UI 영속 상태는 `chrome.storage.local`의 단일 키

```js
translationState = {
  "<tabId>": { status: 'inProgress' } | { status: 'done', segments, elapsedSec, missed, saved }
}
```

**background만 접근**(popup은 `get-session-state` 질의만), 쓰기는 `updateTranslationState()` promise 체인 뮤텍스로 직렬화(동시 세션 RMW 유실 방지). 엔트리가 문자열이 아니라 객체인 이유는 완료 문구(세그먼트 수 + 소요시간)를 팝업 재오픈 후에도 복원하기 위함 — `resolveSessionState()`가 `done` 엔트리에서 `formatDoneText()`로 문구를 재조립해 `{status:'done', percent:100, text}`로 응답한다. **status 읽기는 항상 `entryStatus(entry)`를 거칠 것**: 옛 버전이 저장한 문자열 엔트리(`'inProgress'`/`'done'`)도 마이그레이션 없이 읽히게 하는 지점이고, 이 경우 소요시간이 없으므로 `text: null`로 강등되어 팝업이 진행률 줄을 안 띄운다(Undo 버튼만 복원). 수명주기: 탭 닫힘(`onRemoved`)·페이지 이동(`onUpdated` `status: 'loading'`) 시 `cleanupTab()`, background 기동 시 `sweepOnStartup()`이 닫힌 탭/유령 `inProgress` 정리(`'done'`은 유지). 옛 단일 슬롯 키(`translationInProgress`/`translationDone`)는 폐지됨 — `sweepOnStartup()`이 기동 시 해당 키를 `chrome.storage.local.remove()`로 청소만 함(마이그레이션 없음, 옛 값은 버려도 무해).

## 취소 흐름 (탭별 세션)

- `start-translate` → `createSession(tabId)`. 같은 탭 이중 시작(`sessions.has(tabId)`)은 `action: 'error'`로 거부
- `cancel-translate {tabId}` → `cancelSession(tabId)`: `cancelled = true` 세운 뒤 `.abort()` — **의도적 중단은 반드시 cancelled를 먼저 세움** (타임아웃과 구분하는 유일한 수단; 옛 "전역 abortController가 null이면 취소" 트릭은 폐지)
- **페이지 버튼·단축키로 취소하면 화면은 background를 기다리지 않고 바로 멈춘다**(`cancelManual`). 누른 직후 아직 준비 중일 때도 취소된다. background 쪽도 기다리는 곳마다 취소를 듣는다: 슬롯 대기(`acquireLlmSlot`의 `signal`), 재시도 전 쉬는 시간(`pause`), 준비 단계(`throwIfCancelled`). 정리 중에 다시 시작하면 `session.finished`를 기다린 뒤 시작하고, 기다리는 사이 또 취소하면 시작하지 않는다(`waitingStarts`). **기다리는 코드를 새로 넣으면 취소도 듣게 할 것**
- **취소·실패로 끝난 번역은 원문을 봤다가 번역으로 돌아올 때 이어서 번역한다**(`continueManual`). 취소 안내의 `이어서 번역`(8초)도 같은 일을 한다. 이어진 번역을 또 취소해도 다음에 돌아올 때 다시 이어진다(사용자 결정). 글이 하나라도 번역된 뒤에는 페이지 버튼이 원문 ↔ 번역 전환이라, 이것이 없으면 버튼으로는 남은 글을 번역할 길이 없다. background가 `hideProgress`의 `unfinished`로 알리고, 남은 글이 없으면 취소하면서 꺼진 자동 번역만 다시 켜고, 다른 페이지로 옮겼으면 아무것도 하지 않는다
- 취소 판별은 `err.name === 'AbortError' && session.cancelled` — `handleStartTranslate`의 catch, `filterUnits`의 catch(fail-open 예외로 전파), `buildContextBlock`의 catch(동일), `callChatCompletions`의 retry 탈출 네 곳에서 이 조건으로 판별
- 탭 닫힘/이동 정리(`cleanupTab()`)도 `cancelSession()`을 통해 `cancelled = true`를 세움 — retry 없이 즉시 종료됨(의도). 추가로 `session.discarded = true`를 세워 사용자 취소와 구분한다: 문서가 사라졌으므로 `appliedCount > 0`이어도 `done` 엔트리를 남기지 않는다(안 그러면 `cleanupTab()`이 지운 엔트리를 catch가 되살려 새 페이지에 "번역 완료"가 뜬다)
- 타임아웃용 로컬 `AbortController`와 세션의 `abortController.signal`은 `combineSignals()`로 결합해서 `fetch`에 전달 (기존과 동일)
- **`AbortSignal.any()`를 쓰지 말 것**(2026-12-29). Safari가 기다리는 동안 묶은 신호를 버려 취소와 제한 시간이 요청에 닿지 않는다(iOS 27.3 시뮬레이터: 메모리를 계속 쓰며 8초 뒤 취소하니 끊기지 않고 답이 끝날 때까지 돌았다). 가끔 취소한 뒤에도 팝업에 `생각 중`과 취소 버튼이 남고 서버가 계속 일하던 원인이다. `combineSignals()`가 직접 잇는다
- **번역 중에 다른 곳으로 가면 그 번역은 멈춘다.** 일반 링크는 `onUpdated`의 `loading`이 끊는다. 이것은 **누르자마자** 오고 새 페이지가 도착할 때까지 앞 페이지가 보인다(iOS 27.3 시뮬레이터: 7초 걸리는 페이지). 그래서 `hideProgress`는 그때도 보내고, 받는 쪽은 `manualRunning`일 때만 듣는다. 3초 뒤에도 그 페이지면 `이어서 번역`을 보여준다(`offerContinue`). 화면만 바꾸는 사이트는 이것이 오지 않아 content의 `leaveManual`이 끊는다. 떠난 페이지의 안내는 새 페이지에 뜰 수 있어 보내지 않고, 뒤로 돌아온 페이지는 `onPageRevived`가 스스로 정리한다
- **부분 적용분은 취소·실패해도 되돌리지 않고 남긴다** (부분 적용 도입 후, 위 "번역 파이프라인" §6 참고). `handleStartTranslate`의 catch가 `appliedCount > 0`이면 `translationState` 엔트리를 지우는 대신 `{status: 'done', segments: appliedCount, elapsedSec}`로 남기고, `action: 'error'` 메시지에 `undoable: true`를 실어 popup이 Undo 버튼을 살려둔다(`popup.js`의 `case 'error'`). **엔트리를 지우면 popup이 Undo를 무조건 숨겨 반쯤 번역된 페이지를 되돌릴 방법이 없어진다** — 조기 return 경로(추출 실패, 필터 후 0건)는 적용된 게 없으므로 `undoable`을 안 실어 기존대로 숨겨진다

## Safari 특유의 이슈 (재발 방지용 기록)

- **정규식 문자 클래스에 CJK/한글 유니코드 범위를 넣으면 Safari가 `Invalid regular expression`을 던짐.** `countUnicodeRange()`처럼 `charCodeAt` 순회로 직접 범위 비교하는 방식으로 우회함 (`popup/shared.js`)
- **background script는 감싸는 HTML 문서 없이 로드하면 charset이 Latin-1로 기본 설정됨** (위 "왜 background.html로 감쌌는가" 참고)
- `AbortSignal.any()`는 믿을 수 없다 — 위 "취소 흐름" 참고
- **iOS Safari는 포커스된 입력의 글자가 16px 미만이면 화면을 확대한다**(그리고 되돌리지 않는다). `popup.css`(`pointer: coarse`)·`options.css`(폭 조건도 포함) 끝의 `@media` 블록이 폼 컨트롤만 16px로 올려 확대 조건 자체를 없앤다 — `user-scalable=no`로 줌을 막는 방향은 안 씀(핀치 줌은 살려둔다). **폼 컨트롤을 추가하면 이 블록에도 넣을 것**
- **macOS Safari는 팝업을 열 때 첫 버튼(`설정`)에 포커스를 준다** → 포커스 테두리는 Tab·화살표 키를 누른 뒤에만 그린다(`.by-keyboard`)
- **팝업을 연 직후 높이가 바뀌는 요소를 두지 말 것**: 설정을 읽은 뒤 서버 줄을 끼워 넣었더니 macOS 팝업 아래가 잘렸다(2026-12-24, 원인은 추정). 터치용 스타일에 폭 조건을 거는 것도 금물 — macOS 팝업이 360px라 함께 걸린다
- **iPhone의 팝업은 화면 절반 높이로 뜨고 확장이 높이를 바꿀 수 없다**(iOS 27.3 시뮬레이터, 내용을 760px로 늘려도 그대로). 내용을 위로 밀면 전체 화면으로 펼쳐진다. 그래서 `설정`을 맨 위에 두고, 번역이 끝나면 막대는 내리고 문구만 남긴다(`showDoneProgress`). 창보다 길어지면 `fitPopup`이 간격을 좁히고 원본 언어·번역 모드, Reasoning 순으로 접는다(창이 커지면 다시 편다). 번역이 끝난 뒤 자동 번역 안내까지 떠도 iPhone 17의 절반 높이에 다 들어온다. macOS도 연 뒤에 늘어난 내용만큼 창이 커진다고 믿지 말 것
- **팝업 `body`에 폭을 고정하지 말 것**: iOS 팝업은 시트로 뜨고 폭이 기기마다 다르다. `width: 360px`이면 시트 오른쪽에 죽은 여백이 남으므로 `min-width: 360px`(=macOS 팝업 폭) + `max-width: 100%`로 둔다. `<meta name="viewport" content="width=device-width, initial-scale=1">`도 함께 필요
- **content script가 없는 탭에 `chrome.tabs.sendMessage`를 보내면 Safari는 reject하지 않고 `undefined`로 resolve함** (Chrome은 reject). 그래서 `file://` 페이지(manifest matches가 http/https뿐이라 미주입)에서 번역하면 에러가 아니라 "응답 없음"처럼 보임 — `background.js#classifyExtractedNodes()`가 `undefined`(미주입)와 빈 배열(텍스트 없음)을 구분해서 각각 다른 안내 메시지를 냄

## 알려진 이슈 / 미해결

- **자동 테스트는 순수 로직만 부분 커버**: Safari Web Extension이라 브라우저 자동화(Playwright 등)는 어려움. 네 파일(`test/unit-logic.test.js` 61개, `test/content-logic.test.js` 100개, `test/background-logic.test.js` 168개, `test/options-logic.test.js` 51개, 총 380개)이 각각 블록 단위 추출/직렬화/절단/패킹/주입/Undo, 텍스트 노드 분할/재조립/Undo(레거시)·진행률 표시기 스타일, background 오케스트레이션 순수 로직(필터 파싱, 문맥 주입 브리프 파싱/조립·배선, 탭별 세션 배선, 세마포어 배선·워커 풀·filterUnits 병렬 발사, 부분 적용 배선, 설정 재로드·리네임 마이그레이션·인증 헤더 조립 포함), 설정 저장 규약(부분 갱신·동기화 배선, 폼 값 정규화, 섹션 라우팅)과 함께 쓰는 코드의 읽는 순서·이름 겹침을 커버 — repo 루트에서 `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js && osascript -l JavaScript test/background-logic.test.js && osascript -l JavaScript test/options-logic.test.js`로 실행 (macOS 내장 JavaScriptCore, 이 머신엔 node 없음). `unit-logic.test.js`는 fake DOM 헬퍼를 자체 구현해 `collectRuns`/`serializeRun`/`injectUnit` 등을 브라우저 없이 검증. 소스에서 함수를 텍스트 추출해 평가하는 방식이라 **함수는 최상위 선언 + 닫는 중괄호가 컬럼 0**이어야 추출됨. E2E는 여전히 Safari 개발자 메뉴 수동 리로드 + `test-page.html`(1500자 초과 문단 픽스처 포함)로 수동 확인. **test-page.html은 반드시 http로 서빙해서 열 것** — `python3 -m http.server 8765` 후 `http://localhost:8765/test-page.html`. `file://`로 열면 content script가 주입되지 않아 번역 불가 (위 Safari 이슈 참고)
- **원격(외부) 서버는 실측 미검증**: `apiToken`으로 인증은 붙였지만 `manifest.json`의 `permissions`는 `activeTab`+`storage` 그대로다. localhost fetch가 되는 건 Safari가 content_scripts의 `http(s)://*/*` 웹사이트 접근 승인으로 커버해주는 것으로 보이며, 같은 승인이면 원격 https 서버도 될 가능성이 높다는 판단으로 권한 추가를 보류함(넓은 host permission이 Safari 권한 프롬프트 범위를 바꿀 수 있어서). 실제 원격 서버에서 권한/CORS 에러가 나면 그때 `"http://*/*", "https://*/*"`를 `permissions`에 추가할 것
- **`reasoningEffort`가 Gemma 4에서 작동 안 함**: 위 설정 스키마 섹션 참고. Gemma는 `<|think|>` 토큰 삽입 방식이 필요하고 아직 미구현
- **iPhone Safari 이식 진행 중**: 2026-07-26 iOS 18.7 실기 측정으로 **구조적 블로커는 전부 해소됨** — LAN 평문 HTTP fetch 가능(호스트 앱 plist 불필요), background 유휴 수명 25~30초는 세션 keepalive로 극복. 실측 원시값·해석은 `docs/ios-portability.md` §0, 재설계 스펙은 `docs/superpowers/specs/2026-07-26-ios-content-script-orchestration.md`. **남은 미검증 위험은 확장 메모리 한도 하나뿐**

## 커밋 컨벤션

`<Verb>: <summary>` 제목 한 줄 + 필요시 영역별 불릿 본문. Verb는 `Add`/`Fix`/`Refactor` 등 관례적 영어 동사, 본문 불릿은 한국어. 예:

```
Fix: cancel short-circuits retry loop, add AbortSignal.any Safari fallback; tune prompt for natural translation

background:
- callChatCompletions: 사용자 취소(AbortError) 감지 시 retry 루프 즉시 탈출
- combineSignals(): AbortSignal.any 미지원 구버전 Safari 대응 폴백
```
