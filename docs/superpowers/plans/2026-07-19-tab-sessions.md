# 탭별 번역 세션 다중화 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** background의 싱글톤 번역 세션(전역 abortController + 단일 슬롯 storage + tabId 없는 메시지)을 탭별 독립 세션으로 다중화한다.

**Architecture:** `Map<tabId, session>`(메모리: AbortController+cancelled+progress 캐시) + `translationState` 단일 storage 키(탭별 엔트리, background 전용 소유·뮤텍스 직렬화) + tabId 라우팅 메시지. 스펙: `docs/superpowers/specs/2026-07-19-tab-sessions-design.md`.

**Tech Stack:** 바닐라 JS (Safari Web Extension MV2, persistent background page), 테스트는 macOS JavaScriptCore(`osascript -l JavaScript`).

## Global Constraints

- 테스트 실행: repo 루트에서 `osascript -l JavaScript test/background-logic.test.js` (node 없음). 하니스는 소스에서 **최상위 `function` 선언 + 닫는 중괄호 컬럼 0**인 함수만 정규식으로 추출 — 새 함수는 반드시 이 형태로 작성.
- 하니스에서 chrome API 사용 불가 — 자동 테스트는 순수 함수 + 문자열 수준(wiring) 검증만. chrome 의존 로직은 순수 함수로 결정 로직을 분리해서 테스트.
- storage 스키마 (정확히 이 값): `translationState = { "<tabId>": "inProgress" | "done" }`. 옛 키 `translationInProgress`/`translationDone`은 폐지·기동 시 제거.
- 세션 객체 (정확히 이 형태): `{ abortController, cancelled, progress: { percent, text } }`. 의도적 중단(사용자 취소·탭 정리)은 반드시 `cancelled = true` 후 abort — 타임아웃과 구분하는 유일한 수단.
- `translationState` 쓰기는 background의 `updateTranslationState()` 뮤텍스를 통해서만. popup은 storage를 직접 읽지도 쓰지도 않음.
- background→popup 메시지 `progress`/`done`/`error`에 `tabId` 필수, `progress`에 `percent` 필수.
- 커밋: `<Verb>: <English summary>` 제목 + 한국어 불릿 본문 + `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`.
- content.js는 이 계획에서 무변경.

**실행 전 준비:** 현재 `feature/block-translation` 브랜치는 main 머지 대기 중. 이 계획은 **머지 완료 후 main에서 새 브랜치 `feature/tab-sessions`를 파서** 실행할 것.

---

### Task 1: 순수 함수 `sweepTranslationState` / `resolveSessionState` (TDD)

**Files:**
- Modify: `background.js` (파일 하단, `detectLanguage` 위쪽 아무 최상위 위치)
- Test: `test/background-logic.test.js`

**Interfaces:**
- Produces: `sweepTranslationState(state, openTabIds, sessionTabIds) → newState` — Task 3의 기동 sweep이 사용
- Produces: `resolveSessionState(session, storageValue) → { status, percent, text }` — Task 4의 get-session-state 응답 조립이 사용. `session`은 세션 객체 또는 null/undefined, `storageValue`는 `'inProgress' | 'done' | undefined`

- [ ] **Step 1: 실패하는 테스트 작성**

`test/background-logic.test.js`의 `test('배치 폴백 + silent 회복 배선 (문자열 수준)', ...)` 앞에 추가:

```js
test('sweepTranslationState: 닫힌 탭/유령 inProgress 삭제, done은 유지', () => {
  const { sweepTranslationState } = load(['sweepTranslationState']);
  const state = { '1': 'inProgress', '2': 'done', '3': 'inProgress', '4': 'done' };
  // 열린 탭: 1,2,3 (4는 닫힘). 살아있는 세션: 1만.
  const next = sweepTranslationState(state, [1, 2, 3], [1]);
  assert.strictEqual(next['1'], 'inProgress', '세션 살아있는 inProgress 유지');
  assert.strictEqual(next['2'], 'done', '세션 없어도 done은 유지 (DOM 번역이 살아있을 수 있음)');
  assert.strictEqual('3' in next, false, '세션 없는 inProgress는 유령 — 삭제');
  assert.strictEqual('4' in next, false, '닫힌 탭 엔트리 삭제');
});

test('sweepTranslationState: 빈/누락 state는 빈 객체', () => {
  const { sweepTranslationState } = load(['sweepTranslationState']);
  assert.strictEqual(Object.keys(sweepTranslationState({}, [1], [])).length, 0);
  assert.strictEqual(Object.keys(sweepTranslationState(undefined, [1], [])).length, 0);
});

test('resolveSessionState: 세션 우선, 유령이면 null', () => {
  const { resolveSessionState } = load(['resolveSessionState']);
  const s = resolveSessionState({ progress: { percent: 40, text: '3/7 요청 완료' } }, 'inProgress');
  assert.strictEqual(s.status, 'inProgress');
  assert.strictEqual(s.percent, 40);
  assert.strictEqual(s.text, '3/7 요청 완료');
  const d = resolveSessionState(null, 'done');
  assert.strictEqual(d.status, 'done');
  const ghost = resolveSessionState(null, 'inProgress');
  assert.strictEqual(ghost.status, null, '세션 없는 inProgress는 유령 — 없음으로 응답');
  const none = resolveSessionState(null, undefined);
  assert.strictEqual(none.status, null);
});
```

- [ ] **Step 2: RED 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: 새 테스트 3개가 `background.js에 function sweepTranslationState이(가) 없음` 류로 FAIL, 기존 22개는 PASS.

- [ ] **Step 3: 구현**

`background.js`의 `classifyExtractedNodes` 함수 아래에 추가 (최상위, 닫는 중괄호 컬럼 0):

```js
// ── 탭별 세션: 순수 결정 로직 (JSC 테스트 가능) ──────────

// 기동 sweep: 닫힌 탭 엔트리와 세션 없는 'inProgress'(background 재기동으로 죽은 유령)를
// 정리한 새 state를 반환. 'done'은 세션이 없어도 유지 — DOM 번역이 살아있을 수 있음
function sweepTranslationState(state, openTabIds, sessionTabIds) {
  const open = new Set(openTabIds.map(String));
  const active = new Set(sessionTabIds.map(String));
  const next = {};
  for (const [tabId, status] of Object.entries(state || {})) {
    if (!open.has(tabId)) continue;
    if (status === 'inProgress' && !active.has(tabId)) continue;
    next[tabId] = status;
  }
  return next;
}

// get-session-state 응답 조립: 메모리 세션이 진실의 원천(inProgress),
// 없으면 storage의 done만 인정 — storage에 inProgress가 남아있으면 유령이므로 null
function resolveSessionState(session, storageValue) {
  if (session) {
    return {
      status: 'inProgress',
      percent: session.progress ? session.progress.percent : 0,
      text: session.progress ? session.progress.text : '',
    };
  }
  if (storageValue === 'done') return { status: 'done', percent: null, text: null };
  return { status: null, percent: null, text: null };
}
```

- [ ] **Step 4: GREEN 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: `25 passed, 0 failed` (기존 22 + 신규 3)

- [ ] **Step 5: 커밋**

```bash
git add background.js test/background-logic.test.js
git commit -m "Add: pure session-state helpers (sweep + resolve)

background:
- sweepTranslationState(): 기동 sweep 결정 로직 — 닫힌 탭/유령 inProgress 삭제, done 유지
- resolveSessionState(): get-session-state 응답 조립 — 메모리 세션 우선, 유령은 null

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 2: 세션 Map 도입 + 전역 abortController 폐지 (파이프라인 세션 스레딩)

가장 큰 태스크. 전역 `abortController`와 null 트릭을 완전히 제거하고 `sessions` Map + `session` 파라미터 스레딩으로 교체한다. 중간 상태가 성립하지 않으므로 한 태스크·한 커밋.

**Files:**
- Modify: `background.js` — 상태 블록(기존 34-41행 부근), `setupMessageListener`, `handleStartTranslate` 전체, `filterUnits`/`translateItems`/`callLMStudioApi` 시그니처와 내부
- Test: `test/background-logic.test.js` — 기존 wiring 문자열 2곳 갱신 + 신규 wiring 테스트

**Interfaces:**
- Produces: `sessions` (Map, tabId→세션), `createSession(tabId)`, `cancelSession(tabId)`, `updateTranslationState(mutate)` — Task 3/4가 사용
- Produces: 시그니처 변경 — `filterUnits(units, settings, session, tabId)`, `translateItems(items, settings, effectiveLang, session, tabId, silent)`, `callLMStudioApi(texts, sourceLang, settings, session)`
- Produces: `progress` 메시지 `{ action, tabId, percent, current, total, segment }`, `done`/`error` 메시지에 `tabId`

- [ ] **Step 1: wiring 테스트 갱신 + 추가 (RED)**

`test/background-logic.test.js`에서 기존 두 테스트의 문자열을 세션 형태로 교체:

`filterUnits 배선` 테스트의 취소 전파 assertion을:

```js
  assert.ok(src.includes("if (err.name === 'AbortError' && session.cancelled) throw err;"),
    '사용자 취소는 그룹 fail-open으로 삼키지 말고 전파해야 함');
```

`배치 폴백 + silent 회복 배선` 테스트의 시그니처 assertion을:

```js
  assert.ok(src.includes('function translateItems(items, settings, effectiveLang, session, tabId, silent)'),
    'translateItems가 signal 대신 session을 받아야 함');
```

그리고 신규 테스트 추가:

```js
test('탭별 세션: 전역 abortController 폐지 + 세션 배선 (문자열 수준)', () => {
  assert.ok(src.includes('const sessions = new Map()'), '세션 Map 존재');
  assert.ok(src.includes('function createSession('), '세션 생성 헬퍼');
  assert.ok(src.includes('function cancelSession('), '세션 취소 헬퍼');
  assert.ok(src.includes('function updateTranslationState('), 'storage 쓰기 뮤텍스');
  assert.ok(src.includes("err.name === 'AbortError' && session.cancelled"),
    '취소 판별은 session.cancelled');
  assert.ok(!src.includes('abortController === null'),
    '옛 null 트릭이 소스에서 완전히 사라져야 함');
  assert.ok(!src.includes('let abortController'), '전역 abortController 변수 폐지');
  assert.ok(src.includes('sessions.delete(tabId)'), '세션 수명 관리');
});

test('탭별 세션: popup 메시지에 tabId/percent 포함 (문자열 수준)', () => {
  assert.ok(/action: 'progress',\s+tabId,\s+percent: pct,/.test(src),
    'progress에 tabId와 percent (공백 무관 매치)');
  assert.ok(src.includes("action: 'done', tabId,"), 'done에 tabId');
  assert.ok(!src.includes('translationInProgress: { tabId }'), '단일 슬롯 storage 쓰기 폐지');
});
```

- [ ] **Step 2: RED 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: 갱신한 2개 + 신규 2개 FAIL (아직 구현 전), 나머지 PASS.

- [ ] **Step 3: 상태 블록 교체**

`background.js`의 `// ── 취소 처리 (AbortController) ──` 블록(전역 `abortController` 변수 + `cancelCurrentTranslation`)을 통째로 다음으로 교체 (`combineSignals`는 그대로 둠):

```js
// ── 탭별 번역 세션 ───────────────────────────────────────
// AbortController는 직렬화 불가 → 메모리 Map. UI 상태는 팝업 재오픈에도 보여야 함 → storage.
// Map에 존재한다 = 그 탭에서 번역 진행 중.

const sessions = new Map(); // tabId → { abortController, cancelled, progress: { percent, text } }

function createSession(tabId) {
  const session = {
    abortController: new AbortController(),
    cancelled: false,
    progress: { percent: 0, text: '' },
  };
  sessions.set(tabId, session);
  return session;
}

// 의도적 중단(사용자 취소·탭 닫힘/이동 정리)은 cancelled를 먼저 세움 —
// 타임아웃 abort와 구분하는 유일한 수단 (옛 "전역이 null이면 취소" 트릭 대체)
function cancelSession(tabId) {
  const session = sessions.get(tabId);
  if (session) {
    session.cancelled = true;
    session.abortController.abort();
  }
}

// translationState = { "<tabId>": "inProgress" | "done" } — background 전용 소유.
// 동시 세션의 read-modify-write 유실 방지를 위해 쓰기를 promise 체인으로 직렬화
let stateWriteChain = Promise.resolve();
function updateTranslationState(mutate) {
  stateWriteChain = stateWriteChain.then(() => new Promise((resolve) => {
    chrome.storage.local.get('translationState', (data) => {
      const current = data.translationState || {};
      const next = mutate({ ...current });
      if (JSON.stringify(next) === JSON.stringify(current)) { resolve(); return; }
      chrome.storage.local.set({ translationState: next }, () => resolve());
    });
  }));
  return stateWriteChain;
}
```

- [ ] **Step 4: 메시지 리스너 교체**

`setupMessageListener` 안의 두 분기를 다음으로 교체:

```js
    if (message.action === 'start-translate') {
      console.log('[LM Translate Background] start-translate received, settings:', JSON.stringify(message.settings));
      handleStartTranslate(message.tabId, message.settings);
      return true; // sendResponse 채널 열림 유지
    }
    if (message.action === 'cancel-translate') {
      console.log(`[LM Translate Background] cancel-translate received for tab ${message.tabId}`);
      cancelSession(message.tabId);
      return false;
    }
```

- [ ] **Step 5: handleStartTranslate 세션화**

함수 전체를 다음으로 교체 (파이프라인 단계 로직은 그대로, 세션/storage/메시지만 변경):

```js
async function handleStartTranslate(tabId, incomingSettings) {
  // 같은 탭 이중 시작 방어 (팝업 UI상 정상 경로론 불가능하지만 메시지 레이스 대비)
  if (sessions.has(tabId)) {
    chrome.runtime.sendMessage({ action: 'error', tabId, message: '이미 이 탭에서 번역이 진행 중입니다.' });
    return;
  }
  const session = createSession(tabId);

  // 설정 병합 (incoming은 부분 설정일 수 있음)
  const mergedSettings = { ...settings, ...incomingSettings };

  await updateTranslationState((state) => { state[tabId] = 'inProgress'; return state; });

  // 페이지 progress bar 표시
  chrome.tabs.sendMessage(tabId, { action: 'showProgress' }).catch(() => {});

  try {
    // 1. content script에서 번역 단위 추출
    console.log(`[LM Translate Background] Starting translation for tab ${tabId}, mode: ${mergedSettings.translationMode}`);
    const units = await chrome.tabs.sendMessage(tabId, { action: 'extract-units' });
    console.log(`[LM Translate Background] Extracted ${units?.length || 0} units`);

    const extractResult = classifyExtractedNodes(units);
    if (extractResult !== 'ok') {
      console.log(`[LM Translate Background] extract-nodes result: ${extractResult} — sending error to popup`);
      await updateTranslationState((state) => { delete state[tabId]; return state; });
      chrome.runtime.sendMessage({
        action: 'error',
        tabId,
        message: extractResult === 'unreachable'
          ? '이 페이지에서는 번역할 수 없습니다. (http/https 페이지에서만 동작 — file://나 브라우저 내장 페이지는 불가)'
          : '번역할 텍스트가 없습니다.',
      });
      return;
    }

    // 2. 필터링: 번역 불필요 단위 제거 (LLM YES/NO)
    let translateUnits = units;
    if (mergedSettings.filterEnabled !== false) {
      const { filtered } = await filterUnits(units, mergedSettings, session, tabId);
      translateUnits = filtered;
      console.log(`[LM Translate Background] After filter: ${translateUnits.length}/${units.length} units for translation`);
    } else {
      console.log(`[LM Translate Background] Filter disabled, passing all ${units.length} units through`);
    }

    if (translateUnits.length === 0) {
      console.log('[LM Translate Background] No units to translate after filtering');
      await updateTranslationState((state) => { delete state[tabId]; return state; });
      chrome.runtime.sendMessage({ action: 'error', tabId, message: '번역할 텍스트가 없습니다.' });
      return;
    }

    // 3. 언어 감지
    const detectedLang = detectLanguage(translateUnits[0].text);
    const effectiveLang = mergedSettings.sourceLang === 'auto' ? detectedLang : mergedSettings.sourceLang;
    console.log(`[LM Translate Background] Detected language: ${detectedLang}, effective: ${effectiveLang}`);

    // 4. run 내 dedup — 직렬화 문자열이 완전히 같은 유닛은 대표 1회만 번역
    const { reps, groups } = dedupeUnits(translateUnits);
    if (reps.length < translateUnits.length) {
      console.log(`[LM Translate Background] Dedup: ${translateUnits.length} units → ${reps.length} representatives`);
    }

    // 5. 번역 (그룹 요청 + 누락 재요청) + 대표 번역을 중복 유닛에 팬아웃
    const translations = await translateItems(reps, mergedSettings, effectiveLang, session, tabId);
    fanOutTranslations(translations, groups);

    // 6. 주입 — content가 단위별 검증 후 상태 반환
    const results = [];
    translations.forEach((translated, id) => results.push({ id, translated }));
    console.log(`[LM Translate Background] Injecting ${results.length} units`);
    const statuses = await chrome.tabs.sendMessage(tabId, { action: 'inject-units', results });

    // 7. 마커 검증 실패 단위 회복
    const invalidIds = (statuses || []).filter((s) => s.status === 'invalid').map((s) => s.id);
    if (invalidIds.length > 0) {
      console.log(`[LM Translate Background] ${invalidIds.length} units failed marker validation`);
      if (mergedSettings.nodeFallback !== false) {
        // 노드별 폴백: 실패 단위들의 텍스트 노드를 모아 한 번의 번역 패스로 처리 (서식 100% 보존)
        const allSegs = [];
        for (const unitId of invalidIds) {
          const segs = await chrome.tabs.sendMessage(tabId, { action: 'extract-fallback-nodes', unitId });
          if (segs && segs.length > 0) allSegs.push(...segs);
        }
        if (allSegs.length > 0) {
          const segSettings = { ...mergedSettings, translationMode: 'batch' };
          const segTranslations = await translateItems(allSegs, segSettings, effectiveLang, session, tabId, true);
          const legacy = [];
          segTranslations.forEach((translation, id) => legacy.push({ id, translation }));
          await chrome.tabs.sendMessage(tabId, { action: 'inject-translations', translations: legacy });
        }
      } else {
        // 옵션 OFF: 마커 벗긴 평문 주입 (번역은 살리고 해당 단위 서식만 포기)
        const plainResults = invalidIds
          .filter((id) => translations.has(id))
          .map((id) => ({ id, translated: translations.get(id), plain: true }));
        await chrome.tabs.sendMessage(tabId, { action: 'inject-units', results: plainResults });
      }
    }

    // 8. 완료 — done 기록
    await updateTranslationState((state) => { state[tabId] = 'done'; return state; });
    chrome.tabs.sendMessage(tabId, { action: 'hideProgress' }).catch(() => {});
    console.log(`[LM Translate Background] Translation done, sending to popup: ${results.length} segments`);
    chrome.runtime.sendMessage({ action: 'done', tabId, segments: results.length });

  } catch (err) {
    const isUserCancel = err.name === 'AbortError' && session.cancelled;
    await updateTranslationState((state) => { delete state[tabId]; return state; });
    chrome.tabs.sendMessage(tabId, { action: 'hideProgress' }).catch(() => {});
    if (isUserCancel) {
      console.log('[LM Translate Background] Translation cancelled by user');
      chrome.runtime.sendMessage({ action: 'error', tabId, message: '번역이 취소되었습니다.' });
    } else {
      console.error(`[LM Translate Background] Translation failed, sending error to popup: ${err.message}`);
      chrome.runtime.sendMessage({ action: 'error', tabId, message: `번역 실패: ${err.message}` });
    }
  } finally {
    sessions.delete(tabId);
  }
}
```

- [ ] **Step 6: filterUnits 세션 스레딩**

시그니처와 주석의 인터페이스 표기를 `filterUnits(units, settings, session, tabId)`로 변경. 내부 두 곳:

`fetchSignal` 계산을:

```js
      const fetchSignal = session
        ? combineSignals([controller.signal, session.abortController.signal])
        : controller.signal;
```

catch의 취소 rethrow를:

```js
      // 사용자 취소는 fail-open 대상이 아님 — 남은 그룹/번역까지 즉시 중단되도록 전파
      if (err.name === 'AbortError' && session.cancelled) throw err;
```

- [ ] **Step 7: translateItems 세션 스레딩 + progress 캐시/percent**

시그니처를 `async function translateItems(items, settings, effectiveLang, session, tabId, silent)`로 변경. `requestGroups` 안의 `callLMStudioApi` 호출을 `callLMStudioApi(group.map((u) => u.text), effectiveLang, settings, session)`으로. progress 보고 블록을:

```js
      if (phase === 'main' && !silent) {
        const pct = Math.round((done / items.length) * 100);
        const text = `${i + 1}/${groups.length} 요청 완료`;
        session.progress = { percent: pct, text };
        chrome.runtime.sendMessage({
          action: 'progress',
          tabId,
          percent: pct,
          current: done,
          total: items.length,
          segment: text,
        });
        chrome.tabs.sendMessage(tabId, {
          action: 'setProgress',
          percent: pct,
          text,
        }).catch(() => {});
      }
```

- [ ] **Step 8: callLMStudioApi 세션 스레딩**

시그니처를 `async function callLMStudioApi(texts, sourceLang, settings, session)`으로 변경. `combinedSignal` 계산을:

```js
      const combinedSignal = session
        ? combineSignals([controller.signal, session.abortController.signal])
        : controller.signal;
```

retry catch의 취소 판별을:

```js
      const isAbort = err.name === 'AbortError';
      const isUserCancel = isAbort && session?.cancelled;
```

(탭 닫힘 정리도 `cancelled = true`를 세우므로 재시도 없이 즉시 종료됨 — 의도된 동작.)

- [ ] **Step 9: GREEN + 전체 스위트 + 문법 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js && osascript -l JavaScript test/background-logic.test.js`
Expected: 전부 PASS (background 26개 포함).

Run (문법 컴파일 확인): `osascript -l JavaScript -e 'ObjC.import("Foundation"); const s=$.NSString.stringWithContentsOfFileEncodingError("'$PWD'/background.js",$.NSUTF8StringEncoding,null).js; new Function(s); "syntax OK"'`
Expected: `syntax OK`

- [ ] **Step 10: 커밋**

```bash
git add background.js test/background-logic.test.js
git commit -m "Refactor: per-tab translation sessions replace global abortController

background:
- sessions Map<tabId, {abortController, cancelled, progress}> — 전역 abortController와 \"null이면 사용자 취소\" 트릭 완전 폐지
- 취소 판별을 session.cancelled 명시 플래그로 교체 (handleStartTranslate/filterUnits/callLMStudioApi 3곳)
- filterUnits/translateItems/callLMStudioApi 시그니처: signal → session 스레딩
- translationState 단일 키(탭별 엔트리) + updateTranslationState 뮤텍스 — 단일 슬롯 키 2개 폐지
- progress/done/error 메시지에 tabId, progress에 percent 추가 + 세션에 진행률 캐시

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 3: 수명주기 — 탭 닫힘/이동 정리 + 기동 sweep

**Files:**
- Modify: `background.js` — 초기화 블록(`loadSettings(); setupMessageListener();` 부근)과 세션 블록 아래
- Test: `test/background-logic.test.js`

**Interfaces:**
- Consumes: `cancelSession(tabId)`, `updateTranslationState(mutate)`, `sweepTranslationState(...)` (Task 1·2)
- Produces: `cleanupTab(tabId)`, `setupTabLifecycleListeners()`, `sweepOnStartup()` — 초기화에서 호출

- [ ] **Step 1: wiring 테스트 (RED)**

```js
test('탭 수명주기: onRemoved/onUpdated 정리 + 기동 sweep 배선 (문자열 수준)', () => {
  assert.ok(src.includes('chrome.tabs.onRemoved.addListener'), '탭 닫힘 정리');
  assert.ok(src.includes('chrome.tabs.onUpdated.addListener'), '페이지 이동 정리');
  assert.ok(src.includes("changeInfo.status === 'loading'"), '새 문서 로드 시작 시 정리');
  assert.ok(src.includes('function cleanupTab('), '정리 헬퍼');
  assert.ok(src.includes('sweepTranslationState(state, openIds'), '기동 sweep이 순수 함수 사용');
  assert.ok(src.includes("chrome.storage.local.remove(['translationInProgress', 'translationDone'])"),
    '폐지된 단일 슬롯 키 제거');
});
```

- [ ] **Step 2: RED 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: 신규 1개 FAIL.

- [ ] **Step 3: 구현**

세션 블록(`updateTranslationState`) 아래에 추가:

```js
// ── 탭 수명주기 정리 ─────────────────────────────────────
// 유령 상태 3원천: 탭 닫힘 / 페이지 이동(새 문서 = content 상태 소멸) / background 재기동

function cleanupTab(tabId) {
  cancelSession(tabId); // 진행 중이면 abort(cancelled=true) — handleStartTranslate의 finally가 sessions.delete
  updateTranslationState((state) => { delete state[tabId]; return state; });
}

function setupTabLifecycleListeners() {
  chrome.tabs.onRemoved.addListener((tabId) => cleanupTab(tabId));
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'loading') cleanupTab(tabId);
  });
}

// 기동 sweep: storage에 남은 엔트리를 열린 탭/살아있는 세션과 대조해 정리.
// 폐지된 옛 단일 슬롯 키 2개도 이때 제거 (마이그레이션 없음 — 옛 값은 버려도 무해)
function sweepOnStartup() {
  chrome.storage.local.remove(['translationInProgress', 'translationDone']);
  chrome.tabs.query({}, (tabs) => {
    const openIds = tabs.map((t) => t.id);
    updateTranslationState((state) => sweepTranslationState(state, openIds, [...sessions.keys()]));
  });
}
```

초기화 블록을:

```js
loadSettings();
setupMessageListener();
setupTabLifecycleListeners();
sweepOnStartup();
```

- [ ] **Step 4: GREEN + 커밋**

Run: `osascript -l JavaScript test/background-logic.test.js` → 전부 PASS.

```bash
git add background.js test/background-logic.test.js
git commit -m "Add: tab lifecycle cleanup and startup sweep

background:
- cleanupTab(): 탭 닫힘(onRemoved)·페이지 이동(onUpdated loading) 시 세션 abort + state 엔트리 삭제 — done 상태로 페이지 이동하면 새 페이지에서 Undo 버튼이 헛되이 뜨던 기존 버그도 함께 수정
- sweepOnStartup(): 열린 탭 대조 sweep + 폐지된 단일 슬롯 키 제거

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 4: `get-session-state` 핸들러

**Files:**
- Modify: `background.js` — `setupMessageListener`
- Test: `test/background-logic.test.js`

**Interfaces:**
- Consumes: `resolveSessionState(session, storageValue)` (Task 1), `sessions` (Task 2)
- Produces: 메시지 `{action: 'get-session-state', tabId}` → 응답 `{status: 'inProgress'|'done'|null, percent, text}` — Task 5의 popup이 사용

- [ ] **Step 1: wiring 테스트 (RED)**

```js
test('get-session-state: 세션+storage 합성 응답 배선 (문자열 수준)', () => {
  assert.ok(src.includes("message.action === 'get-session-state'"), '핸들러 존재');
  assert.ok(src.includes('resolveSessionState(sessions.get('), '순수 함수로 응답 조립');
});

test('undone 수신 시 background가 done 엔트리 정리 (문자열 수준)', () => {
  assert.ok(src.includes("message.action === 'undone'"), 'background도 undone 수신');
  assert.ok(src.includes('sender.tab'), 'tabId는 sender.tab에서 — 위조 불가');
});
```

- [ ] **Step 2: RED 확인 후 구현**

`setupMessageListener`의 `cancel-translate` 분기 아래에 추가:

```js
    if (message.action === 'get-session-state') {
      const tabId = message.tabId;
      chrome.storage.local.get('translationState', (data) => {
        const storageValue = (data.translationState || {})[tabId];
        sendResponse(resolveSessionState(sessions.get(tabId) || null, storageValue));
      });
      return true; // 비동기 sendResponse
    }
    if (message.action === 'undone' && sender.tab) {
      // content의 undo 완료 브로드캐스트 — done 엔트리 정리는 background 소관
      // (popup 경유 없이 sender.tab.id로 어느 탭인지 위조 불가능하게 판별)
      updateTranslationState((state) => { delete state[sender.tab.id]; return state; });
      return false;
    }
```

- [ ] **Step 3: GREEN + 커밋**

Run: `osascript -l JavaScript test/background-logic.test.js` → 전부 PASS (총 30개: 22+3+2+1+2).

```bash
git add background.js test/background-logic.test.js
git commit -m "Add: get-session-state query and undone cleanup in background

background:
- get-session-state: 팝업 오픈 시 단일 질의로 버튼 상태+진행률 복원 — sessions(메모리)와 translationState(storage) 합성, 유령 상태는 null
- undone 수신 시 sender.tab.id로 done 엔트리 정리 (popup의 storage 접근 제거 대비)

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 5: popup.js — tabId 라우팅과 storage 접근 제거

popup은 테스트 하니스가 없음 — 문법 컴파일 확인 + 수동 E2E(Task 6)로 검증.

**Files:**
- Modify: `popup/popup.js`

**Interfaces:**
- Consumes: `get-session-state` 응답(Task 4), tabId 실린 `progress`/`done`/`error`(Task 2)
- Produces: `cancel-translate`에 `tabId` 포함

- [ ] **Step 1: currentTabId 확보 + 상태 복원 교체**

초기화 블록(57-61행)을:

```js
console.log('[LM Translate Popup] init');
let currentTabId = null;
loadSettings();
checkConnection();
chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  currentTabId = tabs[0] ? tabs[0].id : null;
  restoreSessionState();
});
```

`checkUndoState`와 `checkTranslationProgress` 두 함수를 삭제하고 다음으로 교체:

```js
// 팝업 오픈 시 background에 단일 질의로 버튼 상태+진행률 복원.
// storage 직접 접근 없음 — translationState는 background 전용 소유
function restoreSessionState() {
  if (currentTabId === null) return;
  chrome.runtime.sendMessage({ action: 'get-session-state', tabId: currentTabId }, (state) => {
    if (!state) return;
    if (state.status === 'inProgress') {
      btnTranslate.style.display = 'none';
      btnUndo.style.display = 'none';
      btnCancel.style.display = '';
      progressContainer.classList.add('visible');
      progressFill.style.width = `${state.percent || 0}%`;
      progressText.textContent = state.text ? `${state.percent || 0}% — ${state.text}` : '번역 중...';
    } else if (state.status === 'done') {
      // Translate는 숨기지 않음 — 번역 후 동적 추가 콘텐츠의 추가 번역 허용
      btnUndo.style.display = '';
    }
  });
}
```

- [ ] **Step 2: Translate 클릭이 currentTabId 사용**

`btnTranslate` 클릭 리스너의 `chrome.tabs.query(...)` 블록을:

```js
  if (currentTabId === null) {
    resetToIdle();
    showError('활성 탭을 찾을 수 없습니다.');
    return;
  }
  chrome.runtime.sendMessage({
    action: 'start-translate',
    tabId: currentTabId,
    settings: { ...settings },
  });
```

- [ ] **Step 3: onMessage 필터 + percent 사용 + storage 쓰기 제거**

리스너를 다음으로 교체:

```js
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // 자기 탭 것만 반영 — background 메시지는 message.tabId, content의 undone은 sender.tab.id로 판별
  if (['progress', 'done', 'error'].includes(message.action) && message.tabId !== currentTabId) {
    return false;
  }
  if (message.action === 'undone' && sender.tab && sender.tab.id !== currentTabId) {
    return false;
  }

  switch (message.action) {
    case 'progress':
      updateProgress(message.percent, message.segment);
      break;

    case 'status':
      if (message.connected) {
        setStatus('connected', `LM Studio 연결됨 (${message.url})`);
      } else {
        setStatus('disconnected', 'LM Studio 연결 끊김');
      }
      break;

    case 'done':
      resetToIdle();
      btnUndo.style.display = '';
      progressContainer.classList.remove('visible');
      showStatus(`번역 완료 (${message.segments}개 세그먼트)`);
      setTimeout(() => hideStatus(), 3000);
      break;

    case 'error':
      resetToIdle();
      btnUndo.style.display = 'none';
      progressContainer.classList.remove('visible');
      showError(message.message);
      break;

    case 'undone':
      resetToIdle();
      btnUndo.style.display = 'none';
      progressContainer.classList.remove('visible');
      showStatus('원문으로 복원됨');
      setTimeout(() => hideStatus(), 3000);
      break;

    default:
      break;
  }

  return false;
});
```

`updateProgress`를 percent 직접 수신으로:

```js
function updateProgress(percent, segment) {
  const pct = percent || 0;
  progressFill.style.width = `${pct}%`;
  progressText.textContent = `${pct}% — ${segment || ''}`;
}
```

- [ ] **Step 4: Cancel/Undo가 currentTabId 사용**

```js
btnCancel.addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'cancel-translate', tabId: currentTabId });
});

btnUndo.addEventListener('click', () => {
  if (btnUndo.disabled) return;
  btnUndo.disabled = true;
  if (currentTabId !== null) {
    chrome.tabs.sendMessage(currentTabId, { action: 'undo' });
  }
});
```

파일 상단 주석(8행)의 "translationDone 체크 / translationInProgress 체크" 표기도 "get-session-state 질의"로 갱신.

- [ ] **Step 5: 문법 확인 + 잔존 참조 검사**

Run: `osascript -l JavaScript -e 'ObjC.import("Foundation"); const s=$.NSString.stringWithContentsOfFileEncodingError("'$PWD'/popup/popup.js",$.NSUTF8StringEncoding,null).js; new Function(s); "syntax OK"'`
Expected: `syntax OK`

Run: `grep -n "translationInProgress\|translationDone" popup/popup.js`
Expected: 출력 없음 (참조 완전 제거).

- [ ] **Step 6: 커밋**

```bash
git add popup/popup.js
git commit -m "Refactor: popup routes by tabId and stops touching translation storage

popup:
- currentTabId 1회 확보, progress/done/error는 message.tabId, undone은 sender.tab.id로 자기 탭 것만 반영 (크로스토크 해소)
- 버튼 상태 복원을 get-session-state 단일 질의로 교체 — 재오픈 시 진행률 즉시 표시
- progress는 background가 준 percent 직접 사용, cancel-translate에 tabId 포함
- translationInProgress/translationDone 직접 접근 전부 제거 (background 전용 소유)

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 6: 문서 갱신 + 수동 E2E 체크리스트

**Files:**
- Modify: `CLAUDE.md` — "상태 관리", "취소 흐름", "메시지 프로토콜" 섹션, 테스트 개수
- Modify: `ARCHITECTURE.md` — Storage Keys 표, 메시지 표, 취소 다이어그램

- [ ] **Step 1: CLAUDE.md 갱신**

"상태 관리 (Undo/취소 버튼 영속성)" 섹션을 다음 요지로 교체:

```markdown
## 상태 관리 (탭별 세션)

background 메모리의 `sessions` Map(tabId → {abortController, cancelled, progress})이 진행 중 세션의 진실의 원천. UI 영속 상태는 `chrome.storage.local`의 단일 키 `translationState = { "<tabId>": "inProgress" | "done" }` — **background만 접근**(popup은 `get-session-state` 질의만), 쓰기는 `updateTranslationState()` promise 체인 뮤텍스로 직렬화(동시 세션 RMW 유실 방지). 수명주기: 탭 닫힘(onRemoved)·페이지 이동(onUpdated loading) 시 `cleanupTab()`, background 기동 시 `sweepOnStartup()`이 닫힌 탭/유령 inProgress 정리('done'은 유지). 옛 단일 슬롯 키(`translationInProgress`/`translationDone`)는 폐지됨.
```

"취소 흐름 (AbortController)" 섹션을 다음 요지로 교체:

```markdown
## 취소 흐름 (탭별 세션)

- `start-translate` → `createSession(tabId)`. 같은 탭 이중 시작은 에러로 거부
- `cancel-translate {tabId}` → `cancelSession(tabId)`: `cancelled = true` 세운 뒤 `.abort()` — **의도적 중단은 반드시 cancelled를 먼저 세움** (타임아웃과 구분하는 유일한 수단; 옛 "전역 abortController가 null이면 취소" 트릭은 폐지)
- 취소 판별 3곳 모두 `err.name === 'AbortError' && session.cancelled`: handleStartTranslate catch, filterUnits catch(fail-open 예외), callLMStudioApi retry 탈출
- 탭 닫힘/이동 정리도 `cancelled = true` — retry 없이 즉시 종료됨 (의도)
- 타임아웃용 로컬 controller와 세션 signal은 `combineSignals()`로 결합 (기존과 동일)
```

메시지 프로토콜 섹션: `cancel-translate`에 `{tabId}`, `get-session-state` 신설(`{tabId}` → `{status, percent, text}`), `undone`을 background도 수신, background→popup 3종에 `tabId`(+progress에 `percent`) 반영. 테스트 개수: `test/background-logic.test.js` 30개, 총 89개 (45+14+30)로 갱신.

- [ ] **Step 2: ARCHITECTURE.md 갱신**

Storage Keys 표에서 `translationInProgress`/`translationDone` 행을 `translationState` 행으로 교체, 메시지 표에 tabId/percent/get-session-state 반영, 취소 다이어그램의 전역 abortController 표기를 sessions Map으로 교체.

- [ ] **Step 3: 전체 스위트 + 커밋**

Run: 세 스위트 전부 → PASS 확인.

```bash
git add CLAUDE.md ARCHITECTURE.md
git commit -m "Docs: reflect per-tab session architecture

- CLAUDE.md/ARCHITECTURE.md: sessions Map, translationState 단일 키, tabId 라우팅, get-session-state, 수명주기 정리 반영

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

- [ ] **Step 4: 수동 E2E (사람이 수행 — Safari, 탭 2개)**

1. 탭 A(긴 페이지) 번역 시작 → 탭 B도 시작 → 둘 다 각자 진행률로 완료
2. A 진행 중 B 팝업 열기 → A의 진행률이 B에 안 뜸
3. 동시 진행 중 B에서 Cancel → B만 취소, A 계속
4. A 완료 후 B 완료 → A 팝업에 Undo 유지, A Undo → A만 복원
5. 번역 중 팝업 닫았다 재오픈 → 진행률 즉시 복원
6. 번역 중 탭 닫기 → 콘솔 에러 없이 정리, 다른 탭 무영향
7. done 상태에서 페이지 이동 → 새 페이지 팝업에 Undo 안 뜸
