# Safari Extension - Local Translate (Korean) — Architecture

## 1. 파일 구조

```
src/                     # ← 배포되는 확장 자산은 전부 여기. Xcode 변환기가 가리키는 경로
  manifest.json          # Extension manifest (MV2, non-persistent event page)
  background.html        # background page(event page) 진입점
  background.js          # 번역 오케스트레이션 — API 호출, 배치 처리, 상태 관리
  popup/
    popup.html           # 툴바 팝업 UI (실행 표면 — 번역/취소/원문 보기, 상태, 언어·모드)
    popup.js             # 팝업 UI 로직 (메시징, 상태 표시)
    popup.css            # 팝업 스타일
  options/
    options.html         # 설정 전용 페이지 (2열 마스터-디테일, 확장 자신의 탭에서 열림)
    options.js           # 설정 폼 로드/저장(부분 갱신), 섹션 라우팅, storage 동기화
    options.css          # 설정 페이지 스타일
  content.js             # DOM 조작 — 텍스트 추출/주입, 원문 ↔ 번역 전환, 단축키, 페이지 버튼, 진행률 표시기
  content.css            # 콘텐츠 스크립트용 스타일 (하단 막대 / 우하단 도넛 표시기)
  icons/icon*.png        # 익스텐션 아이콘

docs/  test/  spike/     # 배포물 아님 (번들에 안 들어감)
test-page.html           # 수동 테스트 픽스처 (http로 서빙해서 열 것)
```

**`src/` 분리 이유** (2026-07-27): 변환기가 지정 경로 전체를 확장 자산으로 등록하므로, 루트를 가리키면 문서·테스트·스파이크까지 앱 번들에 실린다(180K → 1.4M). Xcode에서 참조를 지우는 우회는 프로젝트 재생성 시 원상복귀되어, 경계를 저장소 구조에 두었다. **새 확장 파일은 반드시 `src/` 아래에 만들 것.**

**빌드 도구 없음** — 바닐라 HTML/JS/CSS. Safari Extension은 빌드 스테이지를 요구하지 않으므로 그대로 `.html`, `.js`를 Safari에 로드 가능.

---

## 2. 아키텍처 개요

```
┌─────────────────────────────────────────────────────────┐
│                     Safari Browser                       │
│                                                         │
│  ┌──────────────┐    ┌──────────────────────────────┐   │
│  │   Popup      │msg  │      Content Script          │   │
│  │              │────▶│                              │   │
│  │  • Translate │◀────│  • DOM traversal             │   │
│  │  • Progress  │msg  │  • Unit extraction           │   │
│  │  • Settings  │◀────│  • Translation injection     │   │
│  │  • Status    │msg  │  • Undo                      │   │
│  │  • Cancel    │────▶│  • Page progress indicator   │   │
│  └──────────────┘    └──────────┬───────────────────┘   │
│         │                       │                        │
│         │  chrome.storage       │  chrome.tabs           │
│         │  .local               │  .sendMessage          │
│         └───────────────────────┘                        │
│                                                         │
│  ┌──────────────────────────────────────────┐           │
│  │  Background (event page)                  │           │
│  │  • start-translate 수신                   │           │
│  │  • extract-units → content script         │           │
│  │  • callChatCompletions → fetch()              │           │
│  │  • parseLineTranslations → 라인 파싱      │           │
│  │  • inject-units → content script          │           │
│  │  • progress/done/error → popup (tabId 포함)│           │
│  │  • sessions Map(탭별) + translationState  │           │
│  │  • 탭별 AbortController 기반 취소          │           │
│  └──────────────────────────────────────────┘           │
│                                                         │
│  ┌──────────────────────────────────────────┐           │
│  │      LLM 서버 (localhost:1234)            │           │
│  │     POST /v1/chat/completions            │           │
│  └──────────────────────────────────────────┘           │
└─────────────────────────────────────────────────────────┘
```

**핵심 원칙:**
- **Background script가 모두 함** — 번역 오케스트레이션, API 호출, 상태 관리
- **Content script는 DOM만** — 추출/주입/원문 전환/progress 표시
- **Popup은 컨트롤 패널** — 버튼 클릭, 설정, 진행률/상태 피드백
- **Background ↔ Popup** — `chrome.runtime.sendMessage()` (단방향 push)
- **Background ↔ Content** — `chrome.tabs.sendMessage()` (양방향, sendResponse 지원)
- **Content ↔ LLM 서버** — ❌ 안 함. Background가 fetch() 호출 (CORS, 팝업 생명주기 문제 해결)
- **chrome.storage.local** — 상태 지속성 (translationState, settings). 진행 중 세션의 진실의 원천은 background 메모리의 `sessions` Map(탭별) — storage는 UI 영속용 미러

---

## 3. 메시지 프로토콜

### Popup → Background

| action | payload | 설명 |
|--------|---------|------|
| `start-translate` | `{ tabId, settings }` | 번역 시작 |
| `cancel-translate` | `{ tabId }` | 해당 탭의 진행 중인 번역만 취소 |
| `get-session-state` | `{ tabId }` → `{ status, percent, text }` | 팝업 오픈 시 버튼 상태/진행률 복원 질의 (`status`: `'inProgress'`\|`'done'`\|`null`). `'done'`이면 `percent: 100` + 완료 문구를 실어 보내 팝업이 진행률 줄을 그대로 복원 |

### Background → Popup

전부 `tabId` 포함 (popup은 `message.tabId !== currentTabId`면 무시)

| action | payload | 설명 |
|--------|---------|------|
| `progress` | `{ tabId, percent, current, total, segment }` | 진행률. `segment`가 표시 문구 (`reportProgress()`가 유일한 발신자 — 아래 §4 참고) |
| `done` | `{ tabId, segments: number, elapsedSec: number, text: string }` | 번역 완료. `text`는 `formatDoneText(segments, elapsedSec, missed)` 결과(`"번역 완료 · 128개 세그먼트 · 42초"`, 원문이 남은 유닛이 있으면 ` · N개 미번역` 추가) — 재오픈 복원 문구와 포맷터를 공유해 항상 일치 |
| `error` | `{ tabId, message: string }` | 에러 발생 (사용자 취소·이중 시작 거부도 이 채널) |

### Background ↔ Content

| direction | action | payload | 설명 |
|-----------|--------|---------|------|
| B→C | `extract-units` | `{}` | 번역 단위 추출 요청 |
| C→B | (response) | `{ id, text }[]` | 추출된 단위 목록 |
| B→C | `inject-units` | `{ results: [{ id, translated }] }` | 번역 결과 주입 — **그룹 완료마다 여러 번** (부분 적용) |
| C→B | (response) | `{ id, status }[]` | 주입 상태 (ok/invalid/gone) |
| B→C | `extract-fallback-nodes` | `{ unitId }` | 마커 검증 실패 단위 폴백 노드 추출 |
| C→B | (response) | `{ id, text }[]` | 폴백 세그먼트 목록 |
| B→C | `inject-translations` | `{ translations: [{ id, translation }] }` | 레거시 노드별 주입 (폴백) |
| B→C | `setProgress` | `{ percent, text }` | 페이지 진행률 표시기 갱신 (스타일은 content가 결정) |
| B→C | `showProgress` | `{}` | 표시기 표시 + 세션 keepalive 시작 |
| B→C | `hideProgress` | `{}` | 표시기 숨김 + 세션 keepalive 종료 |
| P→C | `toggle-view`, `get-view-state` | `{}` → `{hasTranslation, showingOriginal}` | 원문 ↔ 번역 전환 / 상태 조회 |
| B→C | `show-notice` | `{message}` | 단축키·페이지 버튼으로 실행한 번역의 에러·취소 안내 |
| C→B | `toggle-translate` | `{}` | 단축키·페이지 버튼 — 진행 중이면 취소, 아니면 시작 |
| C→B | `translate-text` | `{requestId, text, context}` | 선택 번역 요청. 즉시 응답하고 결과는 아래 메시지로 보냄 |
| C→B | `cancel-text` | `{requestId}` | 선택 번역 취소(`×`·페이지 이동) |
| B→C | `text-translated` | `{requestId, text}` 또는 `{requestId, error}` | 선택 번역 결과 |
| C→B | `chat-ask` | `{chatId, question, quote, around, image, page, at}` | 질문하기. `chatId`가 없으면 `page`로 새 대화를 만듦. `{chatId, chats}` 응답 |
| C→B | `chat-stop` `chat-retry` `chat-seen` `chat-delete` `chat-list` `chat-ping` | `{chatId, turnId, at}` | 대화 조작·조회. `{chats}` 응답 |
| B→C | `chat-state` / `chat-delta` | `{chats}` / `{chatId, turnId, answer, phase}` | 대화 상태 / 만들어지는 중인 답 |
| B→C | `chat-nudge` | `{}` | background를 깨워 두도록 `chat-ping`을 보내 달라는 요청 |
| P→C | `open-chat` | `{}` | 팝업의 '이 페이지에 질문하기' |

### Storage Keys

| key | value | 설명 |
|-----|-------|------|
| `settings` | `{ serverUrl, model, sourceLang, translationMode, maxTokens, apiTimeout, reasoningEffort, maxSegmentChars, nodeFallback, filterEnabled, contextEnabled, maxConcurrentRequests, progressStyle }` | 사용자 설정 |
| `translationState` | `{ "<tabId>": { status: 'inProgress' } \| { status: 'done', segments, elapsedSec } }` | 탭별 UI 영속 상태. 엔트리가 객체인 이유는 완료 문구(세그먼트 수+소요시간)를 팝업 재오픈 후에도 복원하기 위함 — 읽을 땐 항상 `entryStatus(entry)`를 거칠 것(옛 버전이 저장한 문자열 엔트리도 마이그레이션 없이 읽히는 지점, 이 경우 소요시간이 없어 진행률 줄 없이 Undo 버튼만 복원). **background만 접근**(popup은 `get-session-state` 질의), 쓰기는 `updateTranslationState()`로 직렬화. 진행 중 세션 자체(AbortController 등)의 진실의 원천은 background 메모리의 `sessions` Map — 이 키는 미러일 뿐. 옛 단일 슬롯 키 `translationInProgress`/`translationDone`은 폐지(기동 시 청소만 함) |

---

## 4. 번역 파이프라인 (Background Script)

```
start-translate 수신
    │
    ▼
┌─────────────────────────────┐
│  createSession(tabId)        │  sessions Map(메모리), startedAt 기록
│  translationState[tabId]=    │  storage.local
│    {status:'inProgress'}     │
│  popup/progress 초기화       │  progress 0%, Cancel 버튼 표시
│  ▸ "페이지 텍스트 추출 중…"  │  단계 시작 보고
└──────────┬──────────────────┘
           │
           ▼
┌─────────────────────────────┐
│  extract-units (content)    │  DOM 탐색 → 블록 단위 추출
│                             │  classifyElement → collectRuns →
│                             │  serializeRun → 마커 문자열 생성
│                             │  shouldSkipUnit → 글자 없음 /
│                             │  한국어 / 비번역 형식(URL·data:
│                             │  URI·이메일 등 앵커드 패턴) 스킵
└──────────┬──────────────────┘
           │
           ▼
┌─────────────────────────────┐
│  filterUnits (background)   │  번역 불필요 단위 제거
│                             │  동일한 LLM 모델에 YES/NO 질문:
│                             │  "이 단위에 번역할 내용이 있는가?"
│                             │  prompt: 0: text\n1: text\n...
│                             │  응답: 0: YES\n1: NO\n...
│                             │  인터페이스 고정 → 구현 교체 용이
│                             │  (LLM YES/NO → ...)
│                             │  그룹 전부 Promise.allSettled로
│                             │  동시 발사 (실제 동시 fetch 수는
│                             │  전역 세마포어가 제한 — §8 참고)
│  ▸ "번역 전 전처리 중…"      │  진입 즉시 + 그룹 완료마다 (g/G)
└──────────┬──────────────────┘
           │
           ▼
    units = [{id, text}]
    (텍스트 + 마커 태그)
           │
           ▼
┌─────────────────────────────┐
│  buildContextBlock          │  페이지당 1회(contextCache 재사용), 필터 통과 단위 대상
│  (background)               │  메타데이터층: chrome.tabs.get
│                             │  (title+hostname, 실패 시 생략)
│                             │  브리프층: LLM 1왕복(temp=0)
│                             │  샘플 1500자 → Genre/Tone/
│                             │  글로서리≤15 파싱, 800자 초과
│                             │  시 통째 폐기 → null
│                             │  fail-open(filterUnits와 동형),
│                             │  취소는 전파. contextEnabled=
│                             │  false 또는 두 층 다 없으면 null
│                             │  → 이하 무회귀
│  ▸ "문서 분석 중…"           │  브리프 요청 직전 (캐시 히트/off면 생략)
└──────────┬──────────────────┘
           │
           ▼
    contextBlock (string | null)
    → 이후 모든 그룹 요청의
      시스템 프롬프트에 동일 주입
           │
           ▼
┌─────────────────────────────┐
│  언어 감지                  │  휴리스틱 (유니코드 범위 비율)
│                             │  첫 단위 텍스트로 판정
│                             │  sourceLang: 'auto'일 때만
└──────────┬──────────────────┘
           │
           ▼
┌─────────────────────────────┐
│  dedupeUnits: run 내 dedup   │  동일 직렬화 문자열 유닛은
│                             │  대표 1회만 번역, 번역 후
│                             │  fanOutTranslations로 복사
│                             │  (문맥 주입은 전역 컨텍스트라
│                             │  모든 유닛에 동일 적용 — dedup
│                             │  규칙 무변경. 그룹별 상이 문맥
│                             │  도입 시 재검토)
└──────────┬──────────────────┘
           │
           ▼
┌─────────────────────────────┐
│  packUnits: 그룹화           │  maxSegmentChars(기본 1500)까지
│                             │  greedy 패킹 (batch 모드)
│                             │  full 모드: 전체 한 그룹
└──────────┬──────────────────┘
           │
           ▼
┌─────────────────────────────┐
│  callChatCompletions             │  POST /v1/chat/completions
│  워커 풀로 그룹 병렬 호출     │  system: 번역 프롬프트 +
│  (워커 수 =                  │  reasoning_effort 지원
│   effectiveMaxConcurrent,   │  timeout 자동 계산 +
│   실동시량은 전역 세마포어)  │  사용자 취소 AbortSignal
│  그룹 실패는 건너뛰고 계속,   │  retry 1회
│  취소·연속 실패만 중단       │
│  ▸ "번역 중… (0/N)"          │  main 진입 즉시 + 그룹 완료마다 (g/N)
│  ▸ "누락분 재요청 중…"       │  retry 패스 진입 (percent 유지)
└──────────┬──────────────────┘
           │
           ▼
┌─────────────────────────────┐
│  parseLineTranslations       │  markdown 코드 블록 제거
│                             │  "0: ...\n1: ..." 라인 파싱
│                             │  누락 인덱스 감지
└──────────┬──────────────────┘
           │
           ▼
┌─────────────────────────────┐
│  inject-units (content)      │  ★ 그룹 완료마다 즉시 (부분 적용)
│                             │  마커 문자열 파싱 + 검증
│                             │  validateAgainstMarkers:
│                             │  - 번호 정확히 1회 등장
│                             │  - kind 일치
│                             │  - 교차 중첩 없음
│  ▸ "번역 결과 적용 중…"      │  최종 스윕에 남은 게 있을 때만
└──────────┬──────────────────┘
           │
           ▼
    status: ok | invalid | gone
           │
     ┌─────┴──────┐
     │ invalid    │ ok/gone
     │ 단위 있음   │
     ▼            │
┌─────────────┐  │
│ 폴백 처리   │  │
│ ▸ "서식 복구│  │  회복 패스는 silent — 문구는
│    중…"     │  │  handleStartTranslate가 씀
│             │  │
│ nodeFallback│  │
│ = true:     │  │
│  extract-   │  │
│  fallback-  │  │
│  nodes →   │  │
│  재번역     │  │
│             │  │
│ nodeFallback│  │
│ = false:    │  │
│  plain=true │  │
│  (마커 벗   │  │
│   킨 평문) │  │
└──────┬──────┘  │
       │         │
       ▼         ▼
┌─────────────────────────────┐
│  translationState[tabId]=    │  {status:'done', segments,
│    완료 엔트리                │   elapsedSec} — 재오픈 복원용
│  sessions.delete(tabId)      │  (finally, 항상 실행)
│  페이지 하단 바 숨김          │  hideProgress → content
│  done 메시지 → popup (tabId) │  팝업 진행률 줄은 숨기지 않고
│                             │  "번역 완료 · N개 · S초"로 교체
└─────────────────────────────┘
```

### 진행률 보고 시점 (`reportProgress`)

팝업(`action: 'progress'`) + 페이지 하단 바(`action: 'setProgress'`) + `session.progress`(재오픈 복원용) 세 채널을 `reportProgress(tabId, session, percent, text, current, total)` 하나가 동기화한다. 위 다이어그램의 `▸` 표시가 전부 이 함수의 호출 지점.

**보고는 두 종류이고 섞으면 안 된다.**

- **단계 시작 보고** — 단계 진입 즉시 그 단계 이름을 쓴다. 단계 전환을 사용자가 제때 인지하는 유일한 수단
- **단계 내 진척 보고** — 한 단계가 N개 요청으로 쪼개질 때만, 요청 완료마다 `(g/N)` 갱신

2026-07-25 이전엔 `'문서 분석 중…'`만 시작 시점 보고이고 나머지가 전부 완료 시점 보고라, 브리프 응답이 온 뒤에도 다음 갱신자(**첫 번역 그룹 완료**)까지 문구가 멈춰 분석이 안 끝난 것처럼 보였다. 실제로 그 침묵 구간에서 제일 긴 건 분석이 아니라 첫 번역 그룹의 LLM 왕복.

- 필터·분석 단계는 `percent` 0 고정, 주입·회복 단계는 100 고정 — 메인 진행률 바가 0→100%를 두 번 도는 것 방지
- `silent: true`로 부른 `translateItems`(폴백 회복 패스)는 단계 시작 보고도 생략. 그 문구는 `handleStartTranslate`가 `'서식 복구 중…'`으로 이미 씀
- 스킵되는 단계는 문구도 안 뜬다(필터 off, 문맥 off, `contextCache` 히트). 모든 단계가 시작 시점 보고를 하므로 침묵 구간이 한 단계를 넘지 않음
- **완료 문구만 `reportProgress`를 안 거친다** — 세션이 이미 끝나 `session.progress`가 무의미하고(`finally`에서 `sessions.delete`), 영속 복원은 `translationState`의 done 엔트리가 담당. 소요시간은 `createSession`의 `startedAt` 기준이라 추출·전처리·분석·번역·주입 전부 포함(1초 미만은 `1초`)

---

## 5. 블록 단위 번역 (Marker-Based)

### 직렬화 (Content Script)

```
DOM 트리를 순회하며 인라인/텍스트 형제를 run으로 묶음
    │
    ▼
각 run → 마커 문자열 직렬화
    │
    │  <span>Hello</span> world  →  <span0>Hello</span0> world
    │  <code>const x = 1;</code> →  <code0/> (보호 태그 — 내용 미노출)
    │  빈 요소 <i class="icon"/>  →  <i0/> (void로 강등)
    │  <x-loader><script>…</script></x-loader> → <x-loader0/>
    │    (보이는 텍스트 없음 → void, script 내용 미노출)
    │
    ▼
마커: [{kind: 'pair', el: <span>}, {kind: 'pair', el: <code>}, ...]
텍스트: "<span0>Hello</span0> world"
```

### 주입 (Content Script)

```
LLM 응답: "<span0>안녕</span0> 세계"
    │
    ▼
parseMarkerString() → 트리 파싱
    │  교차 중첩/짝 오류 → null (검증 실패)
    │
    ▼
validateAgainstMarkers(tree, markers)
    │  각 번호 정확히 1회 등장, kind 일치
    │
    ▼
검증 통과: 원본 요소 재사용 + 텍스트 교체
    │  → data-translated 플래그 없음 (JS WeakSet로 추적)
    │  → Undo: 스냅샷 기반 원본 자식 복원
    │
검증 실패: DOM 불변 → 폴allback 경로로 이동
```

### 왜 마커 방식인가?

- **원본 요소 재사용** — 리스너/프레임워크 연결 보존
- **서식 100% 보존** — 태그 구조가 LLM 응답에 정확히 재현됨
- **검증으로 안전** — 교차 중첩 등 malformed 응답은 DOM에 반영 안 함
- **Undo 신뢰성** — 스냅샷 기반 원본 복원

---

## 6. DOM 주입 전략 (폴백: 레거시 textNode)

긴 텍스트(1500자 초과)는 DOM `splitText`로 분할 → 재조립 (`reassembleParts`).
분할 노드는 WeakSet + originalMap으로 추적, 원문 보기 시 `originalFull`로 전체 복원.

### 부분 적용 (streaming injection)

`translateItems`가 그룹 완료마다 말미 인자 `onGroupTranslated`를 부르고, `handleStartTranslate`의 `injectBatch`가 그 그룹만 즉시 주입한다. 전부 모아 한 번에 덮어쓰지 않는다.

- 성립 근거: content의 `inject-units` 핸들러가 **호출마다 무상태**(`unitMap`은 세션 내내 유지, `unitUndoRecords`는 append)이고 유닛끼리 노드 집합이 겹치지 않는다
- 워커 풀이 병렬이라 주입은 `injectChain` 프로미스 체인으로 **직렬화**. 훅이 던져도 삼킨다(주입 실패로 번역 세션을 죽이지 않음)
- 대표→중복 팬아웃은 주입 시점에 그 자리에서(`groups.get(id)`). 마지막에 `injectedIds`에 없는 것만 한 번 더 훑는 **최종 스윕**이 안전망
- **취소·실패해도 적용분은 되돌리지 않는다** — `appliedCount > 0`이면 `translationState`에 `done` 엔트리를 남기고 `error` 메시지에 `undoable: true`를 실어 popup이 Undo를 살려둔다. 안 그러면 반쯤 번역된 페이지를 되돌릴 방법이 없다

---

## 7. 언어 감지 (휴리스틱)

```javascript
// background.js — 첫 번역 단위의 텍스트로 판정 (charCodeAt 순회 — Safari 정규식 CJK 클래스 버그 우회)
function detectLanguage(text) {
  // 휴리스틱: 유니코드 범위 비율
  //  - Hangul (0xAC00-0xD7A3) → ko
  //  - Hiragana/Katakana → ja
  //  - CJK Han (Kana 없이) → zh
  //  - Cyrillic → ru
  //  - Latin → en
  // 기본값: en
}
```

**popup에서 수동 선택 가능** — `sourceLang` 설정으로 자동 감지 우회.
(content.js에도 `<html lang>`/meta를 보는 동명 함수가 남아있지만 호출부 없는 레거시 — 실제 감지는 background.js가 수행)

---

## 8. LLM 서버 API 호출

### 요청 형식

```
POST {serverUrl}/v1/chat/completions
Content-Type: application/json

{
  "model": "{model}",
  "messages": [
    {
      "role": "system",
      "content": "You are a professional translator. Translate the following numbered text strings to Korean. ..."
    },
    {
      "role": "user",
      "content": "0: text0\n1: text1\n2: text2"
    }
  ],
  "temperature": 0.3,
  "max_tokens": 2048,          // 자동 계산 또는 사용자 설정
  "reasoning_effort": "medium" // 선택적 (reasoning 모델용)
}
```

### 시스템 프롬프트 구조 (`buildSystemPrompt()`)

```
[스타일 지시 1문장] + [마커(<a0>…</a0>/<code1/>) 보존 규칙 4문장]
    │
    ▼  (contextBlock이 null이 아닐 때만)
[문맥 섹션] "Context about the document (REFERENCE ONLY — never
             translate or output this section):" +
            {메타데이터층: title/hostname} + {브리프층: Genre/Tone/글로서리} +
            "Use the glossary renderings consistently whenever these terms appear."
    │
    ▼
[포맷 규칙 단락] (라인 수/인덱스 형식)
    │
    ▼
[CRITICAL: 정확히 N줄 재강조]  ← 항상 프롬프트 맨 끝, 위치/문구 불변
```

`contextBlock`은 `buildContextBlock()`이 페이지당 1회 계산해(탭별 `contextCache`가 같은 URL의 재번역 세션에 첫 블록을 재사용 — 세션 간 글로서리 드리프트 방지, 무효화는 `cleanupTab()`과 URL 불일치) 메인 패스·§4 다이어그램의 폴백 처리 라운드 양쪽 모든 그룹 요청에 동일하게 주입됨(그룹마다 바뀌는 값은 카운트 `N`뿐이라 KV 캐시 재사용에도 유리). `contextBlock === null`(설정 off 또는 두 층 다 실패)이면 문맥 섹션이 통째로 빠져 문맥 주입 도입 이전 프롬프트 문자열과 완전히 동일 — 이 무회귀는 테스트로 박제되어 있음.

### 자동 계산

| 파라미터 | 자동 공식 | 최대 |
|----------|-----------|------|
| `max_tokens` | `max(2048, 1024 + ceil(totalChars * 20))` | 사용자 설정 우선 |
| `timeout` | `min(600000, 120000 + totalChars * 500)` | 10분 |

### 동시 요청 세마포어 (`llmSemaphore`)

LLM 서버로 나가는 모든 fetch(번역 그룹·필터 그룹·브리프)가 공유하는 전역 슬롯 풀. 탭(세션) 수와 무관하게 서버로 나가는 동시 요청 총량을 한도로 제한한다.

```
createLlmSemaphore(initialLimit)
    │  FIFO 대기열(waiters), inUse 카운터
    │  acquire(cb) → 슬롯 있으면 cb(release) 동기 호출
    │  (프로미스/타이머 없는 순수 동기 전이 — JSC 동기
    │   테스트 하니스로 그대로 검증 가능하다는 게 선택 이유)
    ▼
const llmSemaphore = createLlmSemaphore(1)   ← 전역 싱글턴
    │
    ▼
acquireLlmSlot()  =  new Promise(r => llmSemaphore.acquire(r))
    │
    ▼  슬롯 적용 3곳 (fetch 한 번 = 슬롯 한 번, 반납은 무조건 finally)
    ├─ callChatCompletions   — retry 루프 안, 시도마다 재획득
    ├─ filterUnits#runFilterGroup — 그룹마다 획득
    └─ buildContextBlock — 브리프 fetch 1회
    │
    ▼  타이머는 슬롯 확보 후 시작
       (세마포어 대기가 타임아웃에 포함되면 순차 모드에서
        뒤쪽 그룹이 자기 차례 오기 전에 타임아웃으로 죽는 오판)
```

- `setLimit(n)`: 상향 시 대기자 즉시 깨움, 하향 시 새 배정만 축소(이미 잡힌 슬롯은 자연 반납). `handleStartTranslate()`가 세션 생성 직후 `llmSemaphore.setLimit(effectiveMaxConcurrent(mergedSettings))`로 갱신 — 전역 싱글턴 + 전역 storage 설정이라 마지막 시작 세션 값이 현재 한도가 됨
- `translateItems#requestGroups`의 워커 풀은 슬롯을 직접 획득하지 않음 — 슬롯 획득은 `callChatCompletions` 내부에서만 일어남(워커가 바깥에서 한 번 더 잡으면 `maxConcurrentRequests: 1`에서 데드락)
- `release()`는 중복 호출 방어(내부 플래그) — 이중 반납으로 한도 초과 실행되는 사고 방지
- `effectiveMaxConcurrent(settings)`: 0 이하/미설정 → 1, 상한 16

### 취소 (탭별 sessions Map)

전역 `abortController` 변수는 없음 — 탭마다 `sessions.get(tabId)`가 독립된 `{abortController, cancelled, progress}`를 가짐. 한 탭 취소가 다른 탭 번역에 영향 없음.

```
start-translate(tabId) → createSession(tabId)
    │  sessions.set(tabId, { abortController: new AbortController(), cancelled: false, progress })
    ▼
fetch에서 combineSignals([timeoutSignal, session.abortController.signal]) 사용
    │
    ▼
cancel-translate({tabId}) → cancelSession(tabId)
    → session.cancelled = true (먼저 세움 — 타임아웃과 구분하는 유일한 수단)
    → session.abortController.abort()
    → fetch 즉시 AbortError
    → retry 루프 즉시 탈출 (err.name === 'AbortError' && session.cancelled 체크)
    → "번역이 취소되었습니다." 메시지 → popup (tabId 포함, cancelled: true → 회색 안내로 표시)
```

탭 닫힘(`onRemoved`)·페이지 이동(`onUpdated` loading)도 `cleanupTab()` → `cancelSession()` 경유로 동일하게 처리됨 (retry 없이 즉시 종료). 단 `session.discarded`로 표시해, 부분 적용분이 있어도 `done` 엔트리를 남기지 않음 (되돌릴 문서가 사라졌으므로).

### Safari 구버전 호환

`AbortSignal.any()` 미지원 Safari를 위해 `combineSignals()` polyfill 제공:
1. `AbortSignal.any()` 시도
2. 실패 → `addEventListener('abort')` 시도
3. 실패 → `setInterval` 폴백 (50ms마다 abort 상태 확인)

---

## 9. UI 레이아웃 (popup + options)

팝업은 **실행 표면**, 설정은 **별도 페이지**로 분리됨 (2026-07-26). 설계 근거는
`docs/superpowers/specs/2026-07-26-options-page-design.md`.

```
┌──────────────────────────┐        options/options.html (일반 탭)
│  🌐 Local Translate       │        ┌────────────┬──────────────────────────┐
│  ● 연결됨 (localhost:1234) │        │ Local Tr…  │  서버                     │
│                           │        │            │                          │
│  [    한국어로 번역     ]  │        │  번역      │  서버 주소                │
│  [     원문 보기       ]   │        │▶ 서버      │  [http://localhost:1234] │
│  [   ✕ 번역 취소      ]   │        │  번역 품질 │  로컬 LLM 서버 주소…      │
│                           │        │  성능      │                          │
│  ████░░ 60%               │        │  표시      │  모델                     │
│  60% — 번역 중… (3/8)      │        │            │  [qwen3:8b]              │
│                           │        │            │              저장됨 ✓     │
│  ─────────────────────    │        └────────────┴──────────────────────────┘
│  원본 언어    [영어 ▼]     │
│  번역 모드  [Batch — 빠름▼]│  ← 둘 다 options에도 중복 노출 (양방향 동기화)
│  ⚙ 설정 열기               │  ← tabs.create로 options 페이지 열기
│                           │
│  [에러 메시지]             │  ← 에러 시 표시 (빨강 배경)
└──────────────────────────┘
```

iOS에서는 팝업이 시트로 뜨면서 시트 헤더에도 확장 이름이 박히지만, 팝업 자신의 제목 줄은
그대로 둔다(중복이 어색하다고 판단해 지웠다가 되돌림 — 제목이 없는 쪽이 더 허전했다).
`body`는 폭을 고정하지 않는다(`min-width: 360px` + `max-width: 100%`) — 예전의
`width: 360px`은 macOS 팝업 폭과 같았지만 iOS 시트에서는 오른쪽에 죽은 여백이 됐다.

**섹션 구성** (좌측 목록 = 마스터, 우측 = 디테일. 패널은 전부 DOM에 두고 `hidden` 토글, 해시 라우팅 `#server` 지원):

| 섹션 | 항목 |
|---|---|
| 번역 | `sourceLang`, `translationMode` — 팝업과 공유 |
| 서버 | `serverUrl`, `model` — 서버·모델 선택은 팝업과 공유 |
| 번역 품질 | `maxSegmentChars`, `nodeFallback`, `filterEnabled`, `contextEnabled` |
| 성능 | `maxConcurrentRequests`, `maxTokens`, `apiTimeout`, `reasoningEffort` |
| 표시 | `progressStyle` — 페이지 진행률 표시기, `pageButton` — 페이지 버튼 (번역 동작에는 무영향) |

**Save 버튼 없음** — `change` 이벤트(텍스트는 blur·Enter)마다 즉시 저장하고 "저장됨 ✓"를 2초 표시. Save 버튼을 두면 미저장 이탈과 페이지 간 스냅샷 불일치가 남는다.

**상태별 UI:**
| 상태 | Translate | Undo | Cancel | Progress |
|------|-----------|------|--------|----------|
| 대기 | 표시 | 숨김 | 숨김 | 숨김 |
| 번역 중 | 숨김 | 숨김 | 표시 | 표시 (`60% — 번역 중… (3/8)`) |
| 완료 | 표시 | 표시 | 숨김 | 표시 (`100% — 번역 완료 · 128개 세그먼트 · 42초`) |
| 에러 | 표시 | 숨김 | 숨김 | 숨김 |

- 완료 상태에서 Translate를 숨기지 않는 이유: 번역 후 동적으로 추가된 콘텐츠(무한 스크롤 등)를 이어서 번역할 수 있어야 함
- 완료 문구는 팝업을 닫았다 열어도 `restoreSessionState()`가 `translationState`에서 복원. 사라지는 시점은 재번역 시작 / 페이지 이동·탭 닫힘 / 에러·취소. 상태 표시줄(LLM 서버 연결 상태)은 건드리지 않아 서로 충돌하지 않음

---

## 10. 설정 (chrome.storage.local)

```json
{
  "serverUrl": "http://localhost:1234",
  "model": "qwen3:8b",
  "sourceLang": "auto",
  "translationMode": "batch",
  "maxTokens": 0,
  "apiTimeout": 0,
  "reasoningEffort": "none",
  "maxSegmentChars": 0,
  "nodeFallback": true,
  "filterEnabled": true,
  "contextEnabled": true,
  "maxConcurrentRequests": 1,
  "progressStyle": "bar",
  "autoTranslate": false,
  "shortcutTranslate": "Alt+KeyA",
  "shortcutToggle": "Alt+KeyZ",
  "shortcutChat": "Alt+KeyX",
  "pageButton": "auto",
  "selectionTranslate": true,
  "chatButton": true,
  "chatPresets": ["세 줄로 요약해줘", "쉽게 설명해줘", "핵심 용어를 설명해줘"],
  "imageButton": true,
  "imagePresets": ["이 사진 설명해줘", "사진 속 글자 번역해줘", "이 도표 해석해줘"]
}
```

| 필드 | 기본값 | 설명 |
|------|--------|------|
| `serverUrl` | `http://localhost:1234` | 로컬 LLM 서버 주소 (LM Studio, vLLM, Ollama 등). 옛 키 `lmStudioUrl`은 `normalizeSettings()`가 승계 |
| `model` | `qwen3:8b` | 사용할 모델 이름 |
| `sourceLang` | `auto` | `auto` 또는 `en`, `ja`, `zh`, `de`, `fr`, `es` |
| `translationMode` | `batch` | `batch`(빠름, 배치 단위 컨텍스트) / `full`(느림, 전체 페이지 컨텍스트) |
| `maxTokens` | 0 | 최대 토큰 수 (0 = 자동 계산) |
| `apiTimeout` | 0 | API 타임아웃 ms (0 = 자동 계산) |
| `reasoningEffort` | `none` | reasoning 모델 설정 (`none`, `low`, `medium`, `high`) |
| `maxSegmentChars` | 0 | 세그먼트당 최대 글자 수 (0 = 1500, 하한 300) |
| `nodeFallback` | `true` | 마커 검증 실패 시 노드별 폴백 (false = 마커 벗긴 평문 주입) |
| `filterEnabled` | `true` | 번역 전 LLM 전처리 — 비번역 단위(JS 코드·식별자 등) YES/NO 분류로 제거 |
| `contextEnabled` | `true` | 문맥 주입 — 문서 전역 컨텍스트(메타데이터+브리프)를 모든 요청에 주입 (fail-open) |
| `maxConcurrentRequests` | `1` | 전역 동시 LLM 요청 수. `effectiveMaxConcurrent()`가 1~16 클램프. 1(기본) = FIFO 순차로 기존과 동등, 서버가 병렬 추론을 지원할 때만 올릴 것 |
| `progressStyle` | `bar` | 페이지 진행률 표시기 — `bar`(하단 막대) / `circle`(우하단 도넛) / `none`(숨김). content.js만 소비하며, `none`이어도 세션 keepalive는 그대로 동작 |
| `autoTranslate` | `false` | 번역한 페이지에서 새로 나타난 글을 화면 근처에 왔을 때 이어서 번역 |
| `shortcutTranslate` | `Alt+KeyA` | 번역/취소 단축키 (빈 문자열 = 끔) |
| `shortcutToggle` | `Alt+KeyZ` | 원문 ↔ 번역 전환 단축키 |
| `shortcutChat` | `Alt+KeyX` | 질문하기 단축키 |
| `pageButton` | `auto` | 페이지 버튼 — `auto`(외국어 페이지에만) / `on` / `off` |
| `selectionTranslate` | `true` | 글을 선택하면 번역 버튼을 띄우고, 맡긴 번역이 끝나면 말풍선이나 알림으로 표시 |
| `chatButton` | `true` | 페이지 구석의 질문 버튼 표시 |
| `chatPresets` | 질문 3개 | 질문 창에 버튼으로 미리 두는 질문. 빈 배열이면 버튼 없음 |
| `imageButton` | `true` | 사진에 질문하기 (마우스를 올리면 버튼, 터치는 창 안의 '사진 고르기') |
| `imagePresets` | 질문 3개 | 사진을 붙였을 때 `chatPresets` 대신 보이는 질문 |

### 읽기/쓰기 규약 (writer가 둘)

설정 페이지 분리로 `settings` 키에 쓰는 컨텍스트가 popup·options 둘이 됐다. 지켜야 할 세 가지:

1. **쓰기는 항상 부분 갱신** — `writeSettings(patch)`가 `get` → 병합 → `set`. 전체 객체를 통째로 저장하면 그 사이 다른 페이지가 저장한 변경이 소실된다. 같은 페이지 내 연속 저장은 promise 체인으로 직렬화
2. **읽기는 항상 `normalizeSettings()`를 거침** — 옛 `lmStudioUrl` 값을 `serverUrl`로 승계하는 지점. popup/options/background/content 네 곳 모두에 같은 형태로 존재하고, 하나라도 빠지면 그 컨텍스트만 기본 주소로 되돌아간다. `serverUrl`이 이미 있으면 옛 키는 무시
3. **background는 세션 시작마다 재로드** — `handleStartTranslate()`가 `await loadSettings()`. popup이 `start-translate`에 실어 보내는 건 실행용 2개(`sourceLang`/`translationMode`)뿐이라, options에서 바뀐 서버·튜닝 설정은 이 재로드로만 신선해진다. (기동 시 1회 로드에만 의존하던 옛 구조는 팝업이 매번 전체 설정을 보내서 가려져 있던 버그였음)

화면 동기화는 별개로 `chrome.storage.onChanged`가 담당한다 — `sourceLang`/`translationMode`가 양쪽에 노출되므로 한쪽 변경이 다른 쪽 폼에 반영돼야 하고, popup은 `serverUrl` 변경 시 연결 상태도 다시 확인한다. options는 편집 중(`document.activeElement`) 입력을 갱신에서 제외해 커서가 튀지 않게 한다. Safari에서 이 이벤트가 안 와도 저장값·번역 동작은 위 1~3이 독립적으로 보장한다.

---

## 11. Safari Extension 유효성

### Manifest 버전

```json
{
  "manifest_version": 2,
  "name": "Local Translate - Korean",
  "version": "1.0.0",
  "description": "Translate web pages to Korean using a local LLM server",
  "permissions": ["activeTab", "storage"],
  "background": {
    "page": "background.html",
    "persistent": false
  },
  "options_ui": {
    "page": "options/options.html",
    "open_in_tab": true
  },
  "browser_action": {
    "default_popup": "popup/popup.html"
  },
  "content_scripts": [{
    "matches": ["http://*/*", "https://*/*"],
    "js": ["content.js"],
    "css": ["content.css"],
    "run_at": "document_idle"
  }]
}
```

**persistent: false** (2026-07-26 전환) — iOS는 비영속을 요구하고, macOS도 같이 바꿔 "background가 죽어서 생기는 버그"가 개발 머신에서 재현되게 했다.

비영속 background는 유휴 25~30초에 죽고 **진행 중인 fetch는 유휴 타이머를 리셋하지 않는다**(iOS 18.7 실측). 두 가지로 해결한다:

1. **세션 지속 keepalive** — content script가 `showProgress`~`hideProgress` 구간 내내 10초마다 핑. 메시지 수신이 유휴 타이머를 리셋한다
2. **메시지가 fetch를 붙들지 않게 함** — `start-translate` 핸들러는 파이프라인을 띄우고 즉시 `sendResponse` + `return false`. 채널을 열어두면 세션 전체가 "미해결 이벤트 하나"가 되어 **5분 규칙**(단일 요청이 5분 초과 시 종료)에 걸린다

이 둘을 갖춘 뒤 **단일 요청 455초(7분 35초, full 모드)가 아이폰에서 완주**하는 것을 실측했다. 상세는 `docs/ios-portability.md` §0.

### Safari 특이사항

- `chrome.storage` → Safari 네임스페이스로 지원
- `browser_action` (Safari 용어) — popup 연결
- `options_ui`는 Safari 확장 관리 UI의 진입점 용도로만 선언. 팝업의 설정 버튼은 `chrome.runtime.openOptionsPage()`가 아니라 `chrome.tabs.create({url: chrome.runtime.getURL('options/options.html')})`를 쓴다 — Safari에서 `openOptionsPage()`는 동작이 불확실
- `content_scripts`의 `matches`: `file://` 제외 (http/https만)
- `AbortSignal.any()` polyfill 포함 (Safari < 16.4 대응)
- regex character class에서 CJK/Hangul 범위 사용 금지 (`countAllLetters` 참고)
- 개발: Safari Develop → Extensions → 디렉토리 로드

---

## 12. 고려사항 및 트레이드오프

| 결정 | 이유 | 대안 |
|------|------|------|
| 바닐라 JS | 빌드 도구 불필요, Safari 호환성 좋음 | React/Vue — 필요 이상으로 복잡 |
| Background script 오케스트레이션 | 팝업 생명주기 문제 해결, fetch 가능 | Content script 전담 — CORS, 팝업 닫힘 시 중단 |
| Persistent background | 긴 번역 중 suspend 방지 | Service worker (MV3) — Safari MV3는 suspend/restart 정상 |
| 블록 단위 + 마커 | DOM 구조 보존, 서식 100% | textNode 직접 교체 — 프레임워크 연결 끊어질 수 있음 |
| WeakSet for translated | GC 자동 정리, 프레임워크 노드 교체 대응 | data-translated attribute — DOM 오염 |
| Undo: 스냅샷 | 원본 자식 노드 완전 복원 | data-original attribute — 구조 변경 대응 불가 |
| 자동 번역 (`autoTranslate`, 기본 꺼짐) | 무한 스크롤·더보기로 나타난 글을 화면 근처에서 이어서 번역 | 글이 계속 나타나는 페이지에서는 LLM 요청이 이어짐 — 끄는 조건은 `CLAUDE.md` "자동 번역" 참고 |
| 배치 단위 프로그레시브 | UX 좋음 (실시간 피드백) | 전체 후 한 번 — 사용자 대기 시간 김 |
| 누락 항목 재요청 | LLM이 가끔 줄 건너뜀 대응 | 실패 시 전체 재시도 — 비효율적 |
| `file://` 제외 | Safari content script 주입 안 됨 | — |

---

## 13. 로그 구조

```
[REQUEST JSON]           ← 전체 body JSON dump
[REQUEST USER MESSAGES]  ← 0: ...\n1: ... 포맷
... (API 호출) ...
[RESPONSE JSON]          ← 전체 API 응답 JSON dump
[RESPONSE TEXT]          ← raw LLM 응답 (0: ...\n1: ... 포맷)
[parseLineTranslations]  ← expected N, got M, missing: [...] 요약
```

- `callChatCompletions`에서 request/response 양쪽 모두 덤프 + 포맷팅
- `parseLineTranslations`에서 중복 raw 응답 로그 제거
- popup의 모든 로그는 background로 이동 (popup은 transient하므로)
