# 배치 동시 처리(전역 요청 예산) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** LM Studio로 나가는 모든 요청을 전역 세마포어(기본 1)로 묶고, 번역·필터 그룹 루프를 병렬 발사로 바꿔 서버 병렬 설정 시 벽시계 시간을 줄인다.

**Architecture:** `background.js`에 콜백 동기 코어 세마포어(`createLlmSemaphore`)를 추가하고 3개 fetch 지점(`callLMStudioApi`/`filterUnits`/`buildContextBlock`)을 슬롯으로 감싼다. `translateItems#requestGroups`는 워커 풀(워커 수 = 동시성 한도)로, `filterUnits`는 `Promise.allSettled` 전체 발사로 병렬화 — 실제 서버 동시 요청 총량은 세마포어가 전역 보장. 스펙: `docs/superpowers/specs/2026-07-20-batch-concurrency-design.md`.

**스펙 대비 구현 노트:** 스펙 §2의 "전 그룹 동시 발사 + acquire 직후 aborted 재확인"은 슬롯이 `callLMStudioApi` 내부(스펙 §1)에 있어 태스크 레벨에서 성립 불가 — 대신 **워커 풀 커서**(워커가 `aborted` 확인 후 다음 그룹 착수)로 같은 "첫 실패 시 미발사 중단" 의미론을 구현한다. 동작은 스펙 §2·§3 표와 동일.

**Tech Stack:** Vanilla JS (브라우저 확장), 테스트는 macOS 내장 JavaScriptCore(`osascript -l JavaScript`) — **이 머신에 node 없음**.

## Global Constraints

- **전역 예산**: 서버로 나가는 동시 요청 총합 ≤ N (탭 수 무관). 슬롯 적용 지점은 정확히 3곳 — `callLMStudioApi` retry 루프 안 fetch, `filterUnits` 그룹 fetch, `buildContextBlock` 브리프 fetch. **fetch 한 번 = 슬롯 한 번, 반납은 무조건 finally** (누수 시 N=1 기본값에서 확장 전체 정지).
- **설정**: `maxConcurrentRequests: 1` 기본. 클램프는 `effectiveMaxConcurrent(settings)` — 0 이하/미설정 → 1, 상한 16.
- **기본값 1 무회귀**: N=1이면 FIFO 순차 — 기존 동작과 동등해야 함.
- **에러 의미론 (a)**: 그룹 확정 실패(retry 소진) → 미발사 중단, 진행분 완주 후 폐기, 첫 에러 rethrow → 세션 에러. `filterUnits`는 예외 — 그룹 실패는 fail-open(전원 YES), 던지는 건 사용자 취소(`err.name === 'AbortError' && session.cancelled`)뿐.
- **타임아웃**: 타임아웃 타이머는 **슬롯 확보 후** 시작 — 세마포어 대기 시간이 타임아웃에 포함되면 안 됨.
- **세마포어 코어는 동기**: `acquire(cb)`가 슬롯 확보 시점에 `cb(release)`를 동기 호출. 프로미스·타이머 없는 순수 동기 상태 전이 (JSC 동기 러너로 테스트 가능해야 함).
- **JSC 하니스 제약**: 새 함수는 최상위 `function` 선언 + 닫는 중괄호 컬럼 0.
- **테스트 실행**: repo 루트에서 `osascript -l JavaScript test/background-logic.test.js` (전체: 세 파일 순차 실행, 최종 45+14+58 = 117).
- **커밋 컨벤션**: `<Verb>: <영어 요약>` + 한국어 불릿 + `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`.

## 파일 구조

| 파일 | 이번 변경 |
|---|---|
| `background.js` | `createLlmSemaphore`/`llmSemaphore`/`acquireLlmSlot`/`effectiveMaxConcurrent` 신규, 3개 fetch 지점 슬롯 배선, `requestGroups` 워커 풀화, `filterUnits` allSettled 병렬화, `handleStartTranslate`에 `setLimit`, 기본 설정 2곳 |
| `popup/popup.html`, `popup/popup.js` | `maxConcurrentRequests` number input + 로드/저장 |
| `test/background-logic.test.js` | 신규 7개 + 기존 1개 갱신 (51 → 58) |
| `CLAUDE.md`, `ARCHITECTURE.md` | 세마포어·병렬 발사·설정 스키마·테스트 개수 |

---

### Task 1: 세마포어 코어 + 클램프 순수 함수

**Files:**
- Modify: `background.js` — `const contextCache = ...` 선언 뒤에 세마포어 모듈, `effectiveMaxSegmentChars` 함수 뒤에 `effectiveMaxConcurrent`
- Test: `test/background-logic.test.js`

**Interfaces:**
- Consumes: 없음 (자립)
- Produces:
  - `createLlmSemaphore(initialLimit) → { acquire(cb), setLimit(n) }` — cb는 슬롯 확보 시점에 `cb(release)`로 동기 호출, FIFO, release 중복 호출 무해
  - `const llmSemaphore = createLlmSemaphore(1)` — 전역 인스턴스
  - `acquireLlmSlot() → Promise<release>` — 호출부 편의 래퍼 (Task 2·3이 `const releaseSlot = await acquireLlmSlot()` 형태로 사용)
  - `effectiveMaxConcurrent(settings) → number` — 1~16 클램프 (Task 3의 워커 수·`setLimit`이 사용)

- [ ] **Step 1: 실패하는 테스트 4개 작성**

`test/background-logic.test.js`의 마지막 `test(...)` 블록 뒤(러너 앞)에 추가:

```js
// ── 배치 동시 처리: 세마포어 ─────────────────────────────

test('createLlmSemaphore: 한도 내 즉시 배정, 초과분 FIFO 대기, release로 승계', () => {
  const { createLlmSemaphore } = load(['createLlmSemaphore']);
  const sem = createLlmSemaphore(2);
  const got = [];
  const releases = [];
  sem.acquire((r) => { got.push('a'); releases.push(r); });
  sem.acquire((r) => { got.push('b'); releases.push(r); });
  sem.acquire((r) => { got.push('c'); releases.push(r); });
  assert.strictEqual(got.join(''), 'ab', '한도 2 — 세 번째는 대기');
  releases[0]();
  assert.strictEqual(got.join(''), 'abc', 'release 시 FIFO로 대기자 승계');
});

test('createLlmSemaphore: setLimit 상향은 대기자 즉시 깨움, 하향은 기존 슬롯 유지', () => {
  const { createLlmSemaphore } = load(['createLlmSemaphore']);
  const sem = createLlmSemaphore(1);
  const got = [];
  const rel = [];
  sem.acquire((r) => { got.push(1); rel.push(r); });
  sem.acquire((r) => { got.push(2); rel.push(r); });
  sem.acquire((r) => { got.push(3); rel.push(r); });
  assert.strictEqual(got.length, 1, '한도 1 — 나머지 대기');
  sem.setLimit(3);
  assert.strictEqual(got.length, 3, '상향 시 대기자 즉시 깨움');
  sem.setLimit(1);
  sem.acquire((r) => { got.push(4); rel.push(r); });
  rel[0]();
  assert.strictEqual(got.length, 3, '하향 후엔 inUse가 한도 위인 동안 새 배정 없음');
  rel[1]();
  rel[2]();
  assert.strictEqual(got.length, 4, 'inUse가 한도 아래로 내려오면 재개');
});

test('createLlmSemaphore: release 중복 호출은 이중 반납되지 않음', () => {
  const { createLlmSemaphore } = load(['createLlmSemaphore']);
  const sem = createLlmSemaphore(1);
  const got = [];
  let release1;
  sem.acquire((r) => { release1 = r; });
  sem.acquire(() => { got.push('w1'); });
  sem.acquire(() => { got.push('w2'); });
  release1();
  release1(); // 중복 — 무시돼야 함
  assert.strictEqual(got.join(''), 'w1', '중복 release가 두 번째 대기자까지 깨우면 한도 초과 실행 사고');
});

test('effectiveMaxConcurrent: 미설정/0/음수 → 1, 상한 16 클램프', () => {
  const { effectiveMaxConcurrent } = load(['effectiveMaxConcurrent']);
  assert.strictEqual(effectiveMaxConcurrent({}), 1);
  assert.strictEqual(effectiveMaxConcurrent({ maxConcurrentRequests: 0 }), 1);
  assert.strictEqual(effectiveMaxConcurrent({ maxConcurrentRequests: -2 }), 1);
  assert.strictEqual(effectiveMaxConcurrent({ maxConcurrentRequests: 4 }), 4);
  assert.strictEqual(effectiveMaxConcurrent({ maxConcurrentRequests: 99 }), 16);
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: FAIL — `background.js에 function createLlmSemaphore이(가) 없음` 류로 신규 4개 실패, 기존 51개 통과.

- [ ] **Step 3: 구현**

(a) `background.js`의 `const contextCache = new Map(); // tabId → { url, block }` 줄 뒤에 추가:

```js

// ── 전역 LLM 요청 세마포어 ───────────────────────────────
// LM Studio로 나가는 모든 fetch(번역 그룹·필터 그룹·브리프)의 동시 실행 총량을 제한 —
// 탭(세션) 수와 무관한 전역 예산. 기본 1 = FIFO 순차라 기존 동작과 동등, 서버의 병렬
// 처리 설정과 맞출 때만 올리는 opt-in (maxConcurrentRequests 설정).
// acquire(cb)는 슬롯 확보 시점에 cb(release)를 동기 호출 — 프로미스·타이머 없는 순수
// 동기 상태 전이라 JSC 하니스의 동기 러너로 그대로 테스트 가능.

function createLlmSemaphore(initialLimit) {
  let limit = Math.max(1, initialLimit || 1);
  let inUse = 0;
  const waiters = []; // FIFO — 먼저 acquire한 쪽이 먼저 슬롯을 받음

  function makeRelease() {
    let released = false; // 중복 호출 방어 — 이중 반납으로 한도 초과 실행되는 사고 방지
    return function release() {
      if (released) return;
      released = true;
      inUse--;
      dispatch();
    };
  }

  function dispatch() {
    while (inUse < limit && waiters.length > 0) {
      inUse++;
      waiters.shift()(makeRelease());
    }
  }

  return {
    acquire(cb) {
      waiters.push(cb);
      dispatch();
    },
    // 상향 시 대기자 즉시 깨움, 하향 시 새 배정만 축소 (이미 잡힌 슬롯은 자연 반납)
    setLimit(n) {
      limit = Math.max(1, n);
      dispatch();
    },
  };
}

const llmSemaphore = createLlmSemaphore(1);

// 호출부 편의 래퍼 — 사용법: const releaseSlot = await acquireLlmSlot(); try { … } finally { releaseSlot(); }
function acquireLlmSlot() {
  return new Promise((resolve) => llmSemaphore.acquire(resolve));
}
```

(b) `effectiveMaxSegmentChars`의 닫는 중괄호 뒤에 추가:

```js

// 동시 요청 한도 클램프 — 0 이하/미설정은 1(순차), 상한 16 (로컬 서버 보호)
function effectiveMaxConcurrent(settings) {
  const v = settings.maxConcurrentRequests > 0 ? settings.maxConcurrentRequests : 1;
  return Math.min(16, v);
}
```

- [ ] **Step 4: 통과 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: PASS — 55 passed, 0 failed.

- [ ] **Step 5: 커밋**

```bash
git add background.js test/background-logic.test.js
git commit -m "Add: global LLM request semaphore core (sync callback, FIFO)

background:
- createLlmSemaphore: 콜백 동기 코어 — FIFO 대기열, setLimit 상향 즉시 깨움, release 중복 방어
- llmSemaphore 전역 인스턴스(기본 1) + acquireLlmSlot 프로미스 래퍼
- effectiveMaxConcurrent: maxConcurrentRequests 1~16 클램프

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 2: callLMStudioApi·buildContextBlock 슬롯 배선 (타이머 순서 포함)

**Files:**
- Modify: `background.js` — `callLMStudioApi` retry 루프 내부, `buildContextBlock` 브리프 fetch 구간
- Test: `test/background-logic.test.js`

**Interfaces:**
- Consumes: Task 1의 `acquireLlmSlot()`
- Produces: 두 fetch 지점이 슬롯으로 감싸짐 (`filterUnits`는 Task 3에서 병렬화와 함께 배선 — 이 Task의 배선 테스트는 acquire 2곳을 기대하고, Task 3이 3곳으로 갱신)

- [ ] **Step 1: 실패하는 테스트 1개 작성**

```js
test('배선: 슬롯이 fetch를 감싸고 finally에서 반납, 타이머는 슬롯 확보 후 시작', () => {
  const count = (s, sub) => s.split(sub).length - 1;
  assert.ok(src.includes('const llmSemaphore = createLlmSemaphore(1)'), '전역 세마포어 인스턴스');
  assert.strictEqual(count(src, 'const releaseSlot = await acquireLlmSlot()'), 2,
    'callLMStudioApi·buildContextBlock 두 곳 (filterUnits는 병렬화 태스크에서 합류)');
  assert.strictEqual(count(src, 'releaseSlot();'), 2, '반납 호출 수 일치 — 전부 finally 안');
  for (const fnName of ['async function callLMStudioApi', 'async function buildContextBlock']) {
    const start = src.indexOf(fnName);
    const fn = src.slice(start, src.indexOf('\n}', start));
    const iAcq = fn.indexOf('await acquireLlmSlot()');
    const iTimer = fn.indexOf('setTimeout(() => controller.abort(), timeout)');
    assert.ok(iAcq !== -1 && iTimer !== -1 && iAcq < iTimer,
      `${fnName}: 타이머가 슬롯 확보 뒤 — 세마포어 대기가 타임아웃에 포함되면 안 됨`);
  }
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: FAIL — 신규 1개 실패 (`acquireLlmSlot` 호출부 부재), 기존 55개 통과.

- [ ] **Step 3: callLMStudioApi 재구조화**

retry 루프의 `try { ... } catch (err) {` 에서 try 블록 전체(기존 `const controller = ...`부터 `throw new Error('예상과 다른 API 응답 형식 — choices[0].message 없음');`까지)를 다음으로 교체 — catch 블록은 무변경:

```js
    try {
      const releaseSlot = await acquireLlmSlot();
      const controller = new AbortController();
      // 타이머는 슬롯 확보 후 시작 — 세마포어 대기 시간이 타임아웃에 포함되면
      // N=1에서 뒤쪽 그룹이 자기 차례가 오기 전에 타임아웃으로 죽는 오판이 생김
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        // 타임아웃 + 사용자 취소 신호 결합 (Safari 구버전 fallback 포함)
        const combinedSignal = session
          ? combineSignals([controller.signal, session.abortController.signal])
          : controller.signal;

        const response = await fetch(apiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: combinedSignal,
        });

        if (!response.ok) {
          const errorBody = await response.text();
          throw new Error(`HTTP ${response.status}: ${response.statusText} (에러 본문: ${errorBody.slice(0, 200)})`);
        }

        const data = await response.json();

        // ── 응답 덤프 ────────────────────────────────────────
        const responseText = data.choices?.[0]?.message?.content || '(no content)';
        console.log(`[LM Translate Background] ── RESPONSE JSON ──`);
        console.log(JSON.stringify(data, null, 2));
        console.log(`[LM Translate Background] ── RESPONSE TEXT (${responseText.length} chars) ──`);
        console.log(responseText);

        if (data.choices && data.choices[0] && data.choices[0].message) {
          return data.choices[0].message.content;
        }

        throw new Error('예상과 다른 API 응답 형식 — choices[0].message 없음');
      } finally {
        clearTimeout(timer); // 기존엔 성공 경로만 clear — 에러 시 타이머 잔존도 함께 정리
        releaseSlot();
      }
    } catch (err) {
```

(기존 fetch 성공 직후의 단독 `clearTimeout(timer);` 줄은 finally로 이동하므로 삭제.)

- [ ] **Step 4: buildContextBlock 재구조화**

`if (sample) {` 블록 안에서 기존:

```js
    const controller = new AbortController();
    const timeout = settings.apiTimeout > 0 ? settings.apiTimeout : 30000; // 브리프도 필터와 동일 규칙
    const timer = setTimeout(() => controller.abort(), timeout);
```

를 다음으로 교체:

```js
    const releaseSlot = await acquireLlmSlot();
    const controller = new AbortController();
    const timeout = settings.apiTimeout > 0 ? settings.apiTimeout : 30000; // 브리프도 필터와 동일 규칙
    // 타이머는 슬롯 확보 후 시작 — 세마포어 대기 시간이 타임아웃에 포함되지 않도록
    const timer = setTimeout(() => controller.abort(), timeout);
```

그리고 같은 블록의 `} finally { clearTimeout(timer); }` 를:

```js
    } finally {
      clearTimeout(timer);
      releaseSlot();
    }
```

- [ ] **Step 5: 통과 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: PASS — 56 passed, 0 failed.

- [ ] **Step 6: 커밋**

```bash
git add background.js test/background-logic.test.js
git commit -m "Refactor: gate translate/brief fetches through global semaphore

background:
- callLMStudioApi: 시도마다 슬롯 확보 → 타이머 시작 → fetch, finally에서 타이머 정리+슬롯 반납
  (타이머를 슬롯 확보 뒤로 옮겨 세마포어 대기가 타임아웃에 포함되는 오판 방지)
- buildContextBlock: 브리프 fetch 동일 배선
- N=1 기본값에선 FIFO라 동작 변화 없음 (filterUnits 배선은 병렬화 커밋에서)

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 3: 루프 병렬화 — translateItems 워커 풀, filterUnits allSettled, setLimit

**Files:**
- Modify: `background.js` — `translateItems#requestGroups` 전면 교체, `filterUnits` 그룹 루프 전면 교체, `handleStartTranslate`에 `setLimit` 1줄
- Test: `test/background-logic.test.js` (신규 2개 + Task 2 배선 테스트 갱신)

**Interfaces:**
- Consumes: Task 1의 `acquireLlmSlot`/`effectiveMaxConcurrent`/`llmSemaphore.setLimit`, Task 2의 슬롯 배선 패턴
- Produces: 없음 (말단 동작 변경)

- [ ] **Step 1: 실패하는 테스트 작성 (신규 2개 + 기존 1개 갱신)**

(a) Task 2에서 추가한 `'배선: 슬롯이 fetch를 감싸고 finally에서 반납, 타이머는 슬롯 확보 후 시작'` 테스트에서 다음 세 줄을 갱신:

```js
  assert.strictEqual(count(src, 'const releaseSlot = await acquireLlmSlot()'), 3,
    'callLMStudioApi·filterUnits·buildContextBlock 세 곳');
  assert.strictEqual(count(src, 'releaseSlot();'), 3, '반납 호출 수 일치 — 전부 finally 안');
  for (const fnName of ['async function callLMStudioApi', 'async function filterUnits', 'async function buildContextBlock']) {
```

(b) 신규 2개:

```js
test('배선: translateItems 워커 풀 — aborted 중단, 완료 순서 진행률, 워커 수 한도', () => {
  const start = src.indexOf('async function translateItems(');
  const fn = src.slice(start, src.indexOf('\n}', start));
  assert.ok(fn.includes('let aborted = false'), '첫 확정 실패 시 새 착수 중단 플래그');
  assert.ok(fn.includes('firstError'), '첫 에러 기록 후 전 워커 완주 뒤 rethrow');
  assert.ok(fn.includes('while (!aborted && next < groups.length)'), '워커가 aborted 확인 후 다음 그룹 착수');
  assert.ok(fn.includes('Math.min(effectiveMaxConcurrent(settings), groups.length)'), '워커 수 = 동시성 한도');
  assert.ok(fn.includes('${doneGroups}/${groups.length} 요청 완료'), '진행률 텍스트가 완료 순서 기준');
  assert.ok(!fn.includes('for (let i = 0; i < groups.length; i++)'), '순차 for 루프 제거');
});

test('배선: filterUnits allSettled 병렬 + handleStartTranslate setLimit', () => {
  const start = src.indexOf('async function filterUnits(');
  const fn = src.slice(start, src.indexOf('\n}', start));
  assert.ok(fn.includes('Promise.allSettled'), '취소 시 다중 rejection이 unhandled로 새지 않게');
  assert.ok(fn.includes('runFilterGroup(group, g)'), '그룹 인덱스 캡처 — 완료 순서 무관 병합');
  assert.ok(!fn.includes('for (let g = 0; g < groups.length; g++)'), '순차 for 루프 제거');
  assert.ok(src.includes('llmSemaphore.setLimit(effectiveMaxConcurrent(mergedSettings))'), '세션 시작 시 한도 갱신');
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: FAIL — 갱신 1개(acquire 2≠3) + 신규 2개 실패, 나머지 53개 통과.

- [ ] **Step 3: `translateItems#requestGroups` 교체**

기존 `async function requestGroups(groups, phase) { ... }` 전체를 다음으로 교체:

```js
  async function requestGroups(groups, phase) {
    let done = 0;
    let doneGroups = 0;
    let aborted = false;   // 첫 확정 실패 시 새 그룹 착수 중단 — "그룹 실패 = 세션 실패" 의미론 유지
    let firstError = null;

    async function runGroup(group) {
      let rawResponse;
      try {
        rawResponse = await callLMStudioApi(group.map((u) => u.text), effectiveLang, settings, session, contextBlock);
      } catch (err) {
        if (!firstError) firstError = err;
        aborted = true;
        return;
      }
      const { results } = parseLineTranslations(rawResponse, group.length);
      group.forEach((u, j) => {
        if (results[j] !== undefined && results[j].trim() !== '') translations.set(u.id, results[j]);
      });
      done += group.length;
      doneGroups++;
      if (phase === 'main' && !silent) {
        const pct = Math.round((done / items.length) * 100);
        const text = `${doneGroups}/${groups.length} 요청 완료`;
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
    }

    // 워커 풀: 동시 착수 수를 한도로 제한 (서버 동시 요청 총량은 전역 세마포어가 최종 보장).
    // 워커가 aborted를 확인하고 다음 그룹을 안 집는 것이 "첫 실패 시 미발사 중단"의 구현.
    // runGroup은 던지지 않으므로(firstError 기록) Promise.all이 unhandled rejection 없이 안전
    let next = 0;
    async function worker() {
      while (!aborted && next < groups.length) {
        const group = groups[next++];
        await runGroup(group);
      }
    }
    const workerCount = Math.min(effectiveMaxConcurrent(settings), groups.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (firstError) throw firstError;
  }
```

- [ ] **Step 4: `filterUnits` 그룹 루프 교체**

`const allDecisions = new Map();` 선언부터 순차 `for (let g = 0; ...) { ... }` 루프 끝까지를 다음으로 교체 (뒤따르는 `filtered`/`skipped` 조립부는 무변경):

```js
  // 전역 decisions (인덱스 → YES/NO)
  const allDecisions = new Map();
  let doneGroups = 0;

  // 그룹 인덱스 g 기반 병합이라 완료 순서와 무관하게 정확.
  // 그룹 실패는 fail-open(전원 YES)으로 태스크가 자체 처리 — 던지는 건 사용자 취소뿐
  async function runFilterGroup(group, g) {
    const groupSize = group.length;

    const prompt = `You are a translator assistant. For each text unit below, decide if it contains user-facing text that should be translated.

Rules:
- YES = natural language text, UI labels, button text, headings, paragraphs, comments, etc.
- NO = JavaScript code, module loaders, base64/hash arrays, HTML marker tags only, empty/whitespace, identifiers, URLs.

Text units:
${group.map((u, i) => `${i}: ${u.text}`).join('\n')}

Respond with EXACTLY one line per unit:
0: YES
1: NO
2: YES
...

Count: ${groupSize} units. Return exactly ${groupSize} lines.`;

    const url = settings.lmStudioUrl.replace(/\/$/, '');
    const body = {
      model: settings.model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: Math.max(2560, groupSize * 80),
      temperature: 0,
      // reasoning 모델이라도 필터는 단순 분류 — reasoning 토큰이 답변을 삼키지 않게 끔
      // (reasoning_effort: 'none'은 vLLM/Ollama/gpt-oss 모두 표준 필드로 받아서 내부에서 처리)
      reasoning_effort: 'none',
    };

    const releaseSlot = await acquireLlmSlot();
    const controller = new AbortController();
    const timeout = settings.apiTimeout > 0 ? settings.apiTimeout : 30000; // 필터는 30초
    // 타이머는 슬롯 확보 후 시작 — 세마포어 대기 시간이 타임아웃에 포함되지 않도록
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const fetchSignal = session
        ? combineSignals([controller.signal, session.abortController.signal])
        : controller.signal;

      console.log(`[LM Translate Background] ── FILTER REQUEST JSON ──`);
      console.log(JSON.stringify(body, null, 2));
      console.log(`[LM Translate Background] ── FILTER REQUEST UNITS ──`);
      console.log(group.map((u, i) => `${i}: ${u.text}`).join('\n'));

      const response = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: fetchSignal,
      });

      if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(`HTTP ${response.status}: ${errorBody.slice(0, 200)}`);
      }

      const data = await response.json();
      const rawResponse = data.choices?.[0]?.message?.content || '';

      console.log(`[LM Translate Background] ── FILTER RESPONSE JSON ──`);
      console.log(JSON.stringify(data, null, 2));
      console.log(`[LM Translate Background] ── FILTER RESPONSE TEXT ──`);
      console.log(rawResponse);

      // 파싱 — 미분류/범위 밖/반복 응답은 parseFilterDecisions가 fail-open으로 처리
      const decisions = parseFilterDecisions(rawResponse, groupSize);

      // 전역 decisions에 병합 (인덱스 = 전역 순서)
      let globalIdx = 0;
      for (let p = 0; p < g; p++) globalIdx += groups[p].length;
      group.forEach((u, localIdx) => {
        allDecisions.set(globalIdx + localIdx, decisions.get(localIdx));
      });

    } catch (err) {
      // 사용자 취소는 fail-open 대상이 아님 — 남은 그룹/번역까지 즉시 중단되도록 전파
      if (err.name === 'AbortError' && session.cancelled) throw err;
      console.warn(`[LM Translate Background] filterUnits group ${g} FAILED: ${err.message} — passing all units in this group through`);
      // 실패한 그룹의 모든 단위 → YES
      let globalIdx = 0;
      for (let p = 0; p < g; p++) globalIdx += groups[p].length;
      group.forEach((u, localIdx) => {
        allDecisions.set(globalIdx + localIdx, true);
      });
    } finally {
      clearTimeout(timer);
      releaseSlot();
    }

    // 필터 단계 진행 표시 — 완료 순서 기준 카운트 (메인 번역이 0%부터 시작하므로 percent는 0 고정)
    doneGroups++;
    chrome.tabs.sendMessage(tabId, {
      action: 'setProgress',
      percent: 0,
      text: `번역 전 전처리 중… (${doneGroups}/${groups.length})`,
    }).catch(() => {});
  }

  // allSettled: 취소 시 여러 태스크가 동시에 던져도 unhandled rejection 없이 첫 이유만 전파
  const outcomes = await Promise.allSettled(groups.map((group, g) => runFilterGroup(group, g)));
  const rejected = outcomes.find((o) => o.status === 'rejected');
  if (rejected) throw rejected.reason;
```

- [ ] **Step 5: `handleStartTranslate`에 setLimit 추가**

`const mergedSettings = { ...settings, ...incomingSettings };` 줄 바로 뒤에:

```js
  // 전역 세마포어 한도 갱신 — 설정은 전역 storage라 마지막 시작 세션 값이 곧 현재 설정값
  llmSemaphore.setLimit(effectiveMaxConcurrent(mergedSettings));
```

- [ ] **Step 6: 통과 확인 (전체 스위트)**

Run: `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js && osascript -l JavaScript test/background-logic.test.js`
Expected: 45 + 14 + 58 = 117 passed, 0 failed.

- [ ] **Step 7: 커밋**

```bash
git add background.js test/background-logic.test.js
git commit -m "Add: parallel group dispatch — worker pool for translate, allSettled for filter

background:
- requestGroups: 순차 for → 워커 풀(워커 수 = effectiveMaxConcurrent) — aborted 플래그로
  첫 확정 실패 시 새 착수 중단, 전 워커 완주 후 첫 에러 rethrow (세션 실패 의미론 유지)
- 진행률을 완료 순서 기준으로 (doneGroups 카운트, percent 단조 증가)
- filterUnits: 전 그룹 allSettled 병렬 발사 + 슬롯 배선 — 그룹 실패 fail-open 유지,
  취소 다중 rejection이 unhandled로 새지 않게 첫 이유만 전파
- handleStartTranslate: 세션 시작 시 llmSemaphore.setLimit 갱신

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 4: 설정·popup UI + 문서 갱신

**Files:**
- Modify: `background.js` (설정 리터럴 2곳), `popup/popup.html`, `popup/popup.js`, `CLAUDE.md`, `ARCHITECTURE.md`
- Test: 없음 (popup은 하니스 밖, 문서는 테스트 대상 아님 — 전체 스위트 무회귀 확인만)

**Interfaces:**
- Consumes: Task 1의 `effectiveMaxConcurrent` (클램프 규칙 서술용), Task 3의 배선 (문서 서술 대상)
- Produces: 없음 (말단)

- [ ] **Step 1: background.js 설정 리터럴 2곳**

파일 상단 `let settings = {...}`와 `loadSettings()` 내부 기본값 객체 **양쪽**의 `contextEnabled: true,` 다음 줄에 (각자의 들여쓰기에 맞춰):

```js
  maxConcurrentRequests: 1,
```

- [ ] **Step 2: popup.html — contextEnabled 그룹 뒤에 추가**

```html
    <div class="setting-group">
      <label for="maxConcurrentRequests">동시 요청 수 (기본 1)</label>
      <input type="number" id="maxConcurrentRequests" min="1" max="16" value="1">
      <span class="setting-hint">LM Studio 서버의 병렬 처리 설정과 맞출 것 — 서버가 순차 처리면 효과 없음</span>
    </div>
```

- [ ] **Step 3: popup.js 4곳**

(a) `DEFAULT_SETTINGS`의 `contextEnabled: true,` 줄 뒤:

```js
  maxConcurrentRequests: 1,  // 전역 동시 LLM 요청 수 (서버 병렬 설정과 맞출 것)
```

(b) DOM 참조부 `const contextEnabled = $('#contextEnabled');` 뒤:

```js
const maxConcurrentRequests = $('#maxConcurrentRequests');
```

(c) `loadSettings()`의 `contextEnabled.checked = ...` 줄 뒤:

```js
    maxConcurrentRequests.value = settings.maxConcurrentRequests ?? 1;
```

(d) `saveSettings()`의 `settings.contextEnabled = ...` 줄 뒤:

```js
  settings.maxConcurrentRequests = parseInt(maxConcurrentRequests.value) || 1;
```

- [ ] **Step 4: CLAUDE.md / ARCHITECTURE.md 갱신**

두 문서 모두, 각 문서의 기존 스타일에 맞춰 (편집 전 해당 섹션을 먼저 읽을 것):

1. **설정 스키마**: `maxConcurrentRequests: 1` 항목 추가 — "전역 동시 LLM 요청 수. `effectiveMaxConcurrent()`가 1~16 클램프. 1(기본) = FIFO 순차로 기존과 동등. 서버가 병렬 추론을 지원할 때만 올릴 것 (LM Studio 병렬 설정 / vLLM / Ollama num_parallel)"
2. **번역 파이프라인 §4 (`translateItems`)**: 그룹 순차 요청 서술을 워커 풀 병렬 발사로 갱신 — "워커 수 = `effectiveMaxConcurrent`, 실제 서버 동시 요청 총량은 전역 세마포어 `llmSemaphore`가 탭 수와 무관하게 보장. 첫 확정 실패 시 새 착수 중단·완주 후 첫 에러 rethrow(세션 실패 의미론 유지). 진행률은 완료 순서 기준(단조 증가)"
3. **§2 (`filterUnits`)**: 그룹 요청이 allSettled 병렬 발사임을 추가 (fail-open·취소 전파 의미론 무변경)
4. **세마포어 자체 서술** (상태 관리 섹션 또는 파이프라인 인근): 콜백 동기 코어인 이유(JSC 동기 테스트), 슬롯 적용 3곳, "fetch 한 번 = 슬롯 한 번, 반납은 무조건 finally" 불변식, 타이머가 슬롯 확보 후 시작하는 이유, `setLimit`이 세션 시작 시 갱신되는 것
5. **테스트 개수**: `background-logic.test.js` 51 → 58, 총 110 → 117

- [ ] **Step 5: 전체 스위트 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js && osascript -l JavaScript test/background-logic.test.js`
Expected: 45 + 14 + 58 = 117 passed, 0 failed.

- [ ] **Step 6: 커밋**

```bash
git add background.js popup/popup.html popup/popup.js CLAUDE.md ARCHITECTURE.md
git commit -m "Add: maxConcurrentRequests setting; document batch concurrency

popup:
- 동시 요청 수 number input (1~16, 기본 1) + DEFAULT_SETTINGS/load/save 배선

docs:
- CLAUDE.md/ARCHITECTURE.md: 세마포어·워커 풀·filterUnits 병렬·설정 스키마·테스트 117개

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

## 수동 E2E 체크리스트 (전체 Task 완료 후, Safari + LM Studio 병렬 설정 on)

1. `maxConcurrentRequests: 4` + 긴 페이지 batch → LM Studio 서버 로그에서 동시 요청 4개 확인 + 체감 속도 향상
2. **기본값 1 무회귀**: 설정 안 건드린 상태로 번역 → 오늘과 동일한 순차 처리 (요청이 하나씩 나감)
3. 병렬 진행 중 Cancel → 즉시 전체 중단 ("번역이 취소되었습니다.")
4. **탭 2개 동시 번역(병렬 4)** → 서버 동시 요청 총합 ≤ 4 (전역 예산 핵심 검증 — LM Studio 개발자 로그 타임스탬프로 확인), 두 탭 모두 정상 완료
5. 진행률 바가 병렬 완료 순서에서도 단조 증가로 자연스럽게 참

## Self-Review 기록

- 스펙 결정 요약 표 6항목 전부 매핑: 세마포어(T1), 슬롯 3곳+타이머 순서(T2·T3), 워커 풀+에러 의미론 (a)(T3), filterUnits 병렬+fail-open(T3), 설정 기본 1(T4), 전역 예산(T1 setLimit + T3 배선)
- 스펙 §2의 "전 그룹 동시 발사+acquire 후 aborted 재확인"과 §1의 "슬롯은 fetch 내부"가 태스크 레벨에서 양립 불가한 잠재 모순 → 워커 풀 커서로 해소 (플랜 헤더 "스펙 대비 구현 노트"에 명시, 동작은 스펙 §2·§3 표와 동일)
- Task 2의 중간 상태(필터 미배선)는 배선 테스트가 acquire 2곳을 기대하도록 작성하고 Task 3이 3곳으로 갱신 — 각 커밋이 독립적으로 green
- 시그니처 일관성 확인: `acquireLlmSlot()` → `releaseSlot()`, `effectiveMaxConcurrent(settings)`, `runFilterGroup(group, g)`, `llmSemaphore.setLimit(effectiveMaxConcurrent(mergedSettings))`
- filterUnits의 `runGroup` 내 진행 표시가 취소 rethrow 경로에선 실행되지 않음(finally 밖) — 취소 시 카운트 갱신 불필요라 의도와 일치
