# 블록 단위 번역 개편 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 텍스트 노드 단위 번역을 "번역 단위(연속 인라인 묶음)" 단위로 개편 — 마커 태그로 인라인 서식 보존, 단위별 검증·회복, childNodes 스냅샷 Undo.

**Architecture:** content.js에 순수 로직(묶음/직렬화/절단/파싱/재조립)을 주입 가능한 판정 함수와 함께 추가하고, background.js는 글자 예산 패킹과 단위별 회복 오케스트레이션으로 개편한다. 기존 노드별 파이프라인(extractTextNodes/injectTranslations/originalMap)은 폴백 경로로 유지.

**Tech Stack:** Safari Web Extension (MV2, vanilla JS), JavaScriptCore 테스트 하네스 (`osascript -l JavaScript`), LM Studio `/v1/chat/completions`.

**Spec:** `docs/superpowers/specs/2026-07-18-block-translation-design.md`

## Global Constraints

- 이 머신에 node 없음 — 테스트는 repo 루트에서 `osascript -l JavaScript test/<file>.test.js`로 실행
- 하네스는 소스에서 `function 이름(...)`부터 **컬럼 0의 `}`까지** 텍스트 추출 — 새 함수는 전부 최상위 선언 + 닫는 중괄호 컬럼 0
- 정규식 문자 클래스에 CJK/한글 유니코드 범위 금지 (Safari가 Invalid regular expression) — 마커 정규식은 ASCII만 사용하므로 안전
- 커밋: `<Verb>: <English summary>` 제목 + 한국어 불릿 본문 + `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`
- 주석은 한국어, 기존 코드 스타일(2-space, 세미콜론) 유지
- 기존 테스트(`test/content-logic.test.js` 14개, `test/background-logic.test.js` 4개)는 항상 통과 유지
- `maxSegmentChars` 기본 1500, 하한 300 클램프. `nodeFallback` 기본 true

---

### Task 1: Fake DOM 헬퍼 + 요소 분류 + 묶음 알고리즘 (collectRuns)

**Files:**
- Create: `test/unit-logic.test.js` (새 테스트 파일 — 셔틀/extract/load는 `test/content-logic.test.js`와 동일 패턴으로 복사, content.js를 읽음)
- Modify: `content.js` (상수 2개 + 함수 3개 추가 — `extractTextNodes` 위쪽 "DOM 탐색" 섹션에)

**Interfaces:**
- Produces (후속 태스크가 사용):
  - `EXCLUDED_CONTAINER_TAGS: Set<string>` — `'SCRIPT','STYLE','NOSCRIPT','PRE','TEXTAREA','IFRAME'`
  - `PROTECTED_INLINE_TAGS: Set<string>` — `'CODE','KBD','SAMP','VAR','IMG','SVG','BUTTON','INPUT','SELECT'`
  - `classifyElement(el, computeDisplay) → 'skip'|'inline'|'container'` — computeDisplay는 `(el) => display문자열|null` (null이면 태그 목록 폴백)
  - `hasNonInlineContent(el, classify) → boolean` — classify는 `(el) => 'skip'|'inline'|'container'`
  - `collectRuns(root, ctx) → Array<run>` — run은 item 배열, item = `{kind:'text', node}` | `{kind:'pair', el}` | `{kind:'void', el}`. ctx = `{classify(el), isProtected(el), hasNonInline(el), isOversized(el), isTranslated(node)}`
- Fake DOM 헬퍼 (테스트 파일 안, 후속 태스크 테스트가 재사용):
  - `makeText(text) → 텍스트 노드 fake` / `makeEl(tagName, children) → 요소 fake` — parentNode/childNodes/firstChild/nextSibling/firstElementChild/nextElementSibling/textContent(getter)/appendChild/removeChild/insertBefore/isConnected/getAttribute/tagName 구현

- [ ] **Step 1: 새 테스트 파일 골격 + fake DOM 헬퍼 작성**

`test/unit-logic.test.js` 생성. 셔틀(`readContentJs`/`exitWith`), `assert`, `extract`, `load`, `silentConsole`, 테스트 러너(`tests`/`test()`/실행 루프)는 `test/content-logic.test.js`에서 그대로 복사. 그 아래 fake DOM 추가:

```js
// ── Fake DOM (collectRuns/serialize/inject 로직 테스트용) ──

function makeText(text) {
  return {
    nodeType: 3, parentNode: null, nextSibling: null,
    textContent: text, isConnected: true,
    splitText(offset) { // Task 3에서 사용
      const rest = makeText(this.textContent.slice(offset));
      this.textContent = this.textContent.slice(0, offset);
      const parent = this.parentNode;
      if (parent) parent.insertBefore(rest, this.nextSibling);
      return rest;
    },
  };
}

function makeEl(tagName, children = [], attrs = {}) {
  const el = {
    nodeType: 1, tagName: tagName.toUpperCase(),
    parentNode: null, nextSibling: null, isConnected: true,
    childNodes: [],
    _attrs: attrs,
    getAttribute(name) { return this._attrs[name] !== undefined ? this._attrs[name] : null; },
    get firstChild() { return this.childNodes[0] || null; },
    get firstElementChild() { return this.childNodes.find((c) => c.nodeType === 1) || null; },
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    },
    set textContent(v) {
      this.childNodes = [];
      if (v !== '') this.appendChild(makeText(v));
    },
    get nextElementSibling() {
      let n = this.nextSibling;
      while (n && n.nodeType !== 1) n = n.nextSibling;
      return n || null;
    },
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      this.childNodes.push(node);
      relink(this);
      return node;
    },
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i === -1) throw new Error('removeChild: not a child');
      this.childNodes.splice(i, 1);
      node.parentNode = null; node.nextSibling = null;
      relink(this);
      return node;
    },
    insertBefore(node, anchor) {
      if (node.parentNode) node.parentNode.removeChild(node);
      const i = anchor ? this.childNodes.indexOf(anchor) : this.childNodes.length;
      this.childNodes.splice(i === -1 ? this.childNodes.length : i, 0, node);
      relink(this);
      return node;
    },
  };
  children.forEach((c) => el.appendChild(c));
  return el;
}

function relink(el) {
  el.childNodes.forEach((c, i) => {
    c.parentNode = el;
    c.nextSibling = el.childNodes[i + 1] || null;
  });
}
```

**중요:** 하네스의 `load()`는 함수만 추출한다 — `content.js`의 상수(Set)는 딸려오지 않으므로, 상수를 참조하는 함수(`classifyElement` 등)를 로드할 땐 테스트 쪽 사본을 주입해야 한다:

```js
// content.js 상수의 테스트 주입용 사본 — 로직 검증이 목적이므로 내용이 소스와 1:1일 필요는 없음
function tagSets() {
  return {
    EXCLUDED_CONTAINER_TAGS: new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'PRE', 'TEXTAREA', 'IFRAME']),
    PROTECTED_INLINE_TAGS: new Set(['CODE', 'KBD', 'SAMP', 'VAR', 'IMG', 'SVG', 'BUTTON', 'INPUT', 'SELECT']),
    INLINE_TAGS: new Set(['A', 'B', 'I', 'EM', 'STRONG', 'SPAN', 'CODE', 'SUB', 'SUP', 'SMALL', 'MARK', 'U', 'S']),
  };
}
```

테스트에서 쓸 태그 목록 스텁 분류기:

```js
const STUB_INLINE = new Set(['A', 'B', 'I', 'EM', 'STRONG', 'SPAN', 'CODE', 'IMG', 'SUB', 'SUP', 'MARK', 'SMALL', 'U', 'S']);
function stubClassify(el) {
  if (el.tagName === 'SCRIPT' || el.getAttribute('translate') === 'no') return 'skip';
  return STUB_INLINE.has(el.tagName) ? 'inline' : 'container';
}
function stubHasNonInline(el) {
  for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
    if (stubClassify(c) === 'container') return true;
    if (stubHasNonInline(c)) return true;
  }
  return false;
}

function makeCtx(overrides = {}) {
  return {
    classify: overrides.classify || stubClassify,
    isProtected: overrides.isProtected || ((el) => el.tagName === 'CODE' || el.tagName === 'IMG'),
    hasNonInline: overrides.hasNonInline || stubHasNonInline,
    isOversized: overrides.isOversized || (() => false),
    isTranslated: overrides.isTranslated || (() => false),
  };
}
```

- [ ] **Step 2: 실패 테스트 작성**

```js
test('classifyElement: computeDisplay 우선, 폴백은 태그 목록', () => {
  const { classifyElement } = load(['classifyElement'], tagSets());
  const span = makeEl('span');
  assert.strictEqual(classifyElement(span, () => 'block'), 'container', 'CSS가 block이면 span도 컨테이너');
  assert.strictEqual(classifyElement(span, () => 'inline'), 'inline');
  assert.strictEqual(classifyElement(span, () => 'inline-block'), 'inline', 'inline-* 는 인라인');
  assert.strictEqual(classifyElement(span, () => 'none'), 'skip', 'display:none은 스킵');
  assert.strictEqual(classifyElement(span, () => null), 'inline', '판정 불가 시 태그 목록 폴백');
  assert.strictEqual(classifyElement(makeEl('div'), () => null), 'container');
  assert.strictEqual(classifyElement(makeEl('script'), () => 'block'), 'skip', '제외 컨테이너는 항상 스킵');
  assert.strictEqual(classifyElement(makeEl('p', [], { translate: 'no' }), () => 'block'), 'skip');
});

test('hasNonInlineContent: 카드 링크(<a>안의 <div>) 감지', () => {
  const fns = load(['classifyElement', 'hasNonInlineContent'], tagSets());
  const plain = makeEl('a', [makeText('here')]);
  const card = makeEl('a', [makeEl('div', [makeText('title')])]);
  const nested = makeEl('a', [makeEl('b', [makeEl('div', [makeText('deep')])])]);
  assert.strictEqual(fns.hasNonInlineContent(plain, stubClassify), false);
  assert.strictEqual(fns.hasNonInlineContent(card, stubClassify), true);
  assert.strictEqual(fns.hasNonInlineContent(nested, stubClassify), true, '중첩된 비인라인도 감지');
});

test('collectRuns: 평범한 문단 → 인라인들이 한 묶음', () => {
  const { collectRuns } = load(['collectRuns']);
  const p = makeEl('p', [makeText('Click '), makeEl('a', [makeText('here')]), makeText(' now.')]);
  const runs = collectRuns(p, makeCtx());
  assert.strictEqual(runs.length, 1);
  assert.strictEqual(runs[0].length, 3);
  assert.strictEqual(runs[0][0].kind, 'text');
  assert.strictEqual(runs[0][1].kind, 'pair');
  assert.strictEqual(runs[0][2].kind, 'text');
});

test('collectRuns: 혼합 컨테이너 — 컨테이너가 연속을 끊어 3단위로 분리', () => {
  const { collectRuns } = load(['collectRuns']);
  const div = makeEl('div', [
    makeText('Posted yesterday.'),
    makeEl('p', [makeText('The update is out.')]),
    makeText('Thanks!'),
  ]);
  const runs = collectRuns(div, makeCtx());
  assert.strictEqual(runs.length, 3, '맨몸텍스트 / p 내부 / 맨몸텍스트');
  assert.strictEqual(runs[0][0].node.textContent, 'Posted yesterday.');
  assert.strictEqual(runs[1][0].node.textContent, 'The update is out.');
  assert.strictEqual(runs[2][0].node.textContent, 'Thanks!');
});

test('collectRuns: 카드 링크는 컨테이너로 재귀', () => {
  const { collectRuns } = load(['collectRuns']);
  const card = makeEl('a', [
    makeEl('h3', [makeText('Title')]),
    makeEl('p', [makeText('Summary')]),
  ]);
  const runs = collectRuns(makeEl('div', [card]), makeCtx());
  assert.strictEqual(runs.length, 2, 'h3와 p가 각각 단위');
});

test('collectRuns: 보호 요소는 void 아이템으로 묶음에 포함', () => {
  const { collectRuns } = load(['collectRuns']);
  const p = makeEl('p', [makeText('Run '), makeEl('code', [makeText('npm i')]), makeText(' now.')]);
  const runs = collectRuns(p, makeCtx());
  assert.strictEqual(runs.length, 1);
  assert.strictEqual(runs[0][1].kind, 'void');
});

test('collectRuns: skip 요소와 번역된 노드는 묶음 경계', () => {
  const { collectRuns } = load(['collectRuns']);
  const done = makeText('already translated');
  const div = makeEl('div', [
    makeText('before'),
    makeEl('script', [makeText('x')]),
    makeText('after'),
    done,
    makeText('tail'),
  ]);
  const runs = collectRuns(div, makeCtx({ isTranslated: (n) => n === done }));
  assert.strictEqual(runs.length, 3, 'script와 번역된 노드가 각각 경계');
  assert.strictEqual(runs[2][0].node.textContent, 'tail');
});

test('collectRuns: 과대 인라인 요소는 컨테이너로 강등', () => {
  const { collectRuns } = load(['collectRuns']);
  const bigEm = makeEl('em', [makeText('HUGE')]);
  const p = makeEl('p', [makeText('Intro.'), bigEm, makeText('Closing.')]);
  const runs = collectRuns(p, makeCtx({ isOversized: (el) => el === bigEm }));
  assert.strictEqual(runs.length, 3, '앞 / em 내부 / 뒤로 분리');
  assert.strictEqual(runs[1][0].node.textContent, 'HUGE');
});
```

- [ ] **Step 3: 실패 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js`
Expected: FAIL — `content.js에 function classifyElement이(가) 없음 (미구현?)` 류의 실패. 하네스 자체 에러(문법 등)면 하네스 먼저 수정.

- [ ] **Step 4: content.js에 구현 추가**

`content.js`의 `EXCLUDED_TAGS` 선언 아래에 상수 추가, "DOM 탐색 / 텍스트 추출" 섹션 위에 새 섹션 추가:

```js
// 블록 단위 번역용 태그 분류 (기존 EXCLUDED_TAGS는 노드별 폴백 경로가 계속 사용)
const EXCLUDED_CONTAINER_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'PRE', 'TEXTAREA', 'IFRAME',
]);
const PROTECTED_INLINE_TAGS = new Set([
  'CODE', 'KBD', 'SAMP', 'VAR', 'IMG', 'SVG', 'BUTTON', 'INPUT', 'SELECT',
]);
const INLINE_TAGS = new Set([
  'A', 'B', 'I', 'EM', 'STRONG', 'SPAN', 'CODE', 'SUB', 'SUP', 'SMALL',
  'MARK', 'U', 'S', 'ABBR', 'TIME', 'KBD', 'SAMP', 'VAR', 'IMG', 'SVG',
  'BUTTON', 'INPUT', 'SELECT', 'LABEL', 'Q', 'CITE', 'DFN', 'BDI', 'BDO', 'WBR',
]);
```

```js
// ── 블록 단위 추출: 분류/묶음 (순수 로직 — 판정 주입 가능) ──

// 요소 분류: 'skip'(통째로 제외) | 'inline'(묶음 멤버 후보) | 'container'(재귀)
// computeDisplay(el)는 CSS display 문자열 또는 null(판정 불가 → 태그 목록 폴백)
function classifyElement(el, computeDisplay) {
  if (EXCLUDED_CONTAINER_TAGS.has(el.tagName)) return 'skip';
  if (el.getAttribute && el.getAttribute('translate') === 'no') return 'skip';
  const display = computeDisplay ? computeDisplay(el) : null;
  if (display === 'none') return 'skip';
  if (display !== null) {
    return display.indexOf('inline') === 0 ? 'inline' : 'container';
  }
  return INLINE_TAGS.has(el.tagName) ? 'inline' : 'container';
}

// 인라인 요소 내부에 비인라인 자손이 있는가 (카드 링크 감지 — 있으면 컨테이너 취급)
function hasNonInlineContent(el, classify) {
  for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
    const cls = classify(child);
    if (cls === 'container') return true;
    if (cls === 'inline' && hasNonInlineContent(child, classify)) return true;
  }
  return false;
}

// 트리를 걸으며 연속된 인라인/텍스트 형제를 묶음(run)으로 수집.
// 컨테이너/skip/번역된 노드는 연속을 끊는다. CSS anonymous box 모델과 같은 규칙.
function collectRuns(root, ctx) {
  const runs = [];
  let current = [];
  function flush() {
    if (current.length) { runs.push(current); current = []; }
  }
  function visit(container) {
    for (let child = container.firstChild; child; child = child.nextSibling) {
      if (ctx.isTranslated(child)) { flush(); continue; }
      if (child.nodeType === 3) { current.push({ kind: 'text', node: child }); continue; }
      if (child.nodeType !== 1) continue; // 주석 등
      const cls = ctx.classify(child);
      if (cls === 'skip') { flush(); continue; }
      if (cls === 'inline') {
        if (ctx.isProtected(child)) { current.push({ kind: 'void', el: child }); continue; }
        if (ctx.hasNonInline(child) || ctx.isOversized(child)) { flush(); visit(child); continue; }
        current.push({ kind: 'pair', el: child });
        continue;
      }
      flush();
      visit(child);
    }
    flush();
  }
  visit(root);
  return runs;
}
```

- [ ] **Step 5: 통과 확인 + 기존 테스트 회귀**

Run: `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js && osascript -l JavaScript test/background-logic.test.js`
Expected: 신규 8개 + 기존 14개 + 4개 전부 PASS

- [ ] **Step 6: Commit**

```bash
git add content.js test/unit-logic.test.js
git commit -m "$(cat <<'EOF'
Add: block-unit grouping algorithm (collectRuns) with injectable judges

content:
- classifyElement/hasNonInlineContent/collectRuns — 연속 인라인 묶음, 카드 링크 재귀, 보호 요소 void, skip/번역노드 경계, 과대 인라인 강등 훅
- EXCLUDED_CONTAINER_TAGS/PROTECTED_INLINE_TAGS/INLINE_TAGS 상수 (기존 EXCLUDED_TAGS는 폴백 경로용으로 유지)

test:
- test/unit-logic.test.js 신설 — fake DOM 헬퍼 + 분류/묶음 8케이스

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 2: 직렬화 (serializeRun) — 마커 번호 부여, 중첩, 공백 정규화

**Files:**
- Modify: `content.js` (Task 1 섹션 아래에 함수 2개 추가)
- Test: `test/unit-logic.test.js`

**Interfaces:**
- Consumes: Task 1의 run/item 구조, fake DOM 헬퍼
- Produces:
  - `normalizeWhitespace(s) → string` — 연속 공백/줄바꿈을 스페이스 1개로
  - `serializeRun(run, isProtected) → { text: string, markers: Array<{kind:'pair'|'void', el}> }` — markers[n]이 번호 n의 원본 요소. 내용 없는 pair 요소는 void로 자동 강등

- [ ] **Step 1: 실패 테스트 작성**

```js
test('normalizeWhitespace: 연속 공백/줄바꿈 → 스페이스 1개', () => {
  const { normalizeWhitespace } = load(['normalizeWhitespace']);
  assert.strictEqual(normalizeWhitespace('a  b\n\n c\td'), 'a b c d');
});

test('serializeRun: 마커 번호는 등장 순서, 속성 미포함, 텍스트 정규화', () => {
  const { serializeRun, normalizeWhitespace } = load(['serializeRun', 'normalizeWhitespace']);
  const a = makeEl('a', [makeText('here')], { href: '/docs' });
  const b = makeEl('b', [makeText('more')]);
  const run = [
    { kind: 'text', node: makeText('Click ') },
    { kind: 'pair', el: a },
    { kind: 'text', node: makeText('\n  to see ') },
    { kind: 'pair', el: b },
    { kind: 'text', node: makeText('.') },
  ];
  const { text, markers } = serializeRun(run, () => false);
  assert.strictEqual(text, 'Click <a0>here</a0> to see <b1>more</b1>.');
  assert.strictEqual(markers.length, 2);
  assert.strictEqual(markers[0].el, a, 'markers[0]은 원본 <a> 요소 참조');
  assert.strictEqual(markers[1].el, b);
});

test('serializeRun: 보호 요소는 self-closing, 내용 미노출', () => {
  const fns = load(['serializeRun', 'normalizeWhitespace']);
  const code = makeEl('code', [makeText('npm install')]);
  const run = [
    { kind: 'text', node: makeText('Run ') },
    { kind: 'void', el: code },
    { kind: 'text', node: makeText(' now.') },
  ];
  const out = fns.serializeRun(run, () => false);
  assert.strictEqual(out.text, 'Run <code0/> now.');
  assert.ok(out.text.indexOf('npm install') === -1, '보호 내용은 LLM에 노출 금지');
});

test('serializeRun: 중첩 인라인 재귀 직렬화 + 내부 보호 요소', () => {
  const fns = load(['serializeRun', 'normalizeWhitespace']);
  const inner = makeEl('b', [makeText('the docs')]);
  const codeEl = makeEl('code', [makeText('x')]);
  const a = makeEl('a', [makeText('see '), inner, makeText(' and '), codeEl]);
  const run = [{ kind: 'pair', el: a }];
  const { text, markers } = fns.serializeRun(run, (el) => el.tagName === 'CODE');
  assert.strictEqual(text, '<a0>see <b1>the docs</b1> and <code2/></a0>');
  assert.strictEqual(markers[2].kind, 'void');
});

test('serializeRun: 텍스트 없는 pair 요소(아이콘 등)는 void로 자동 강등', () => {
  const fns = load(['serializeRun', 'normalizeWhitespace']);
  const icon = makeEl('i', []);
  const run = [{ kind: 'pair', el: icon }, { kind: 'text', node: makeText(' Home') }];
  const { text, markers } = fns.serializeRun(run, () => false);
  assert.strictEqual(text, '<i0/> Home');
  assert.strictEqual(markers[0].kind, 'void');
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js`
Expected: FAIL — `function normalizeWhitespace이(가) 없음`

- [ ] **Step 3: content.js에 구현 추가**

```js
// ── 블록 단위 직렬화: 마커 태그 문자열 생성 ──────────────

// HTML 렌더링이 인라인 줄바꿈을 스페이스로 취급하므로 표시 결과와 동치 —
// 번호 라인 포맷의 "텍스트 내 줄바꿈" 파싱 깨짐도 함께 해소
function normalizeWhitespace(s) {
  return s.replace(/\s+/g, ' ');
}

// run을 LLM용 마커 문자열로 직렬화. 번호는 단위 안 등장 순서.
// markers[n] = { kind, el } — 주입 시 번호로 원본 요소를 찾는 신원 정보
function serializeRun(run, isProtected) {
  const markers = [];
  function serializeElement(el, kind) {
    const n = markers.length;
    const tag = el.tagName.toLowerCase();
    if (kind === 'void') {
      markers.push({ kind: 'void', el });
      return '<' + tag + n + '/>';
    }
    // 텍스트 없는 pair(아이콘 <i> 등)는 void로 강등 — 빈 태그쌍은 모델이 자주 삼킴
    if (normalizeWhitespace(el.textContent).trim() === '') {
      markers.push({ kind: 'void', el });
      return '<' + tag + n + '/>';
    }
    markers.push({ kind: 'pair', el });
    let inner = '';
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3) inner += normalizeWhitespace(child.textContent);
      else if (child.nodeType === 1) inner += serializeElement(child, isProtected(child) ? 'void' : 'pair');
    }
    return '<' + tag + n + '>' + inner + '</' + tag + n + '>';
  }
  let text = '';
  for (const item of run) {
    if (item.kind === 'text') text += normalizeWhitespace(item.node.textContent);
    else text += serializeElement(item.el, item.kind);
  }
  return { text, markers };
}
```

- [ ] **Step 4: 통과 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js`
Expected: 전부 PASS (누적 13개)

- [ ] **Step 5: Commit**

```bash
git add content.js test/unit-logic.test.js
git commit -m "$(cat <<'EOF'
Add: run serialization to numbered marker tags

content:
- serializeRun: 등장순 번호 마커(<a0>쌍/<code1/> void), 중첩 재귀, 속성 미노출, 빈 pair는 void 강등
- normalizeWhitespace: 공백/줄바꿈 정규화 (라인 포맷 줄바꿈 버그 해소)

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 3: 절단 — splitLongText 파라미터화, DOM splitText, greedy cut

**Files:**
- Modify: `content.js` (`splitLongText` 시그니처 확장 + 함수 3개 추가)
- Test: `test/unit-logic.test.js`

**Interfaces:**
- Consumes: `splitLongText(text)` (기존), Task 1 run 구조, Task 2 `normalizeWhitespace`
- Produces:
  - `splitLongText(text, maxLen)` — maxLen 생략 시 기존처럼 `CONFIG.MAX_TEXT_LENGTH` (기존 호출/테스트 무변경)
  - `measureItem(item) → number` — 직렬화 길이 근사 (text: 정규화 길이 / void: 10 / pair: 텍스트 길이+12)
  - `splitOversizedTextItems(run, maxLen, doSplit) → run` — doSplit(node, maxLen)은 DOM splitText 실행 후 노드 배열 반환 (주입 가능)
  - `splitDomTextNode(node, maxLen) → Array<textNode>` — 실제 doSplit 구현 (splitLongText 경계로 node.splitText 연쇄)
  - `cutRun(run, maxLen, measure) → Array<run>` — greedy 노드 경계 절단

- [ ] **Step 1: 실패 테스트 작성**

```js
test('splitLongText: maxLen 파라미터 지원 (기본값은 CONFIG 유지)', () => {
  const { splitLongText } = load(['splitLongText'], { CONFIG: { MAX_TEXT_LENGTH: 1500 } });
  const text = 'word '.repeat(50).trim(); // 249자
  const parts = splitLongText(text, 100);
  assert.ok(parts.length >= 3, 'maxLen=100으로 분할돼야 함');
  assert.strictEqual(parts.join(''), text, '무손실 유지');
  assert.strictEqual(splitLongText(text).length, 1, '파라미터 생략 시 CONFIG(1500) 기준 — 분할 없음');
});

test('splitDomTextNode: DOM splitText로 실제 노드를 쪼갬 (무손실)', () => {
  const { splitDomTextNode } = load(['splitDomTextNode', 'splitLongText'], { CONFIG: { MAX_TEXT_LENGTH: 1500 } });
  const parent = makeEl('p', [makeText('word '.repeat(60).trim())]); // 299자
  const node = parent.firstChild;
  const nodes = splitDomTextNode(node, 100);
  assert.ok(nodes.length >= 3);
  assert.strictEqual(nodes[0], node, '첫 노드는 원본 노드 실체');
  assert.strictEqual(nodes.map((n) => n.textContent).join(''), 'word '.repeat(60).trim(), '합치면 원문');
  assert.strictEqual(parent.childNodes.length, nodes.length, '쪼개진 노드들이 형제로 DOM에 존재');
});

test('cutRun: 한도 초과 시 노드 경계에서 greedy 절단 — 마커쌍은 안 갈라짐', () => {
  const { cutRun } = load(['cutRun']);
  const items = [
    { kind: 'text', node: makeText('A'.repeat(600)) },
    { kind: 'pair', el: makeEl('a', [makeText('L'.repeat(120))]) },
    { kind: 'text', node: makeText('B'.repeat(500)) },
    { kind: 'pair', el: makeEl('b', [makeText('E'.repeat(400))]) },
    { kind: 'text', node: makeText('C'.repeat(700)) },
  ];
  const measure = (item) => item.kind === 'text' ? item.node.textContent.length : item.el.textContent.length + 12;
  const pieces = cutRun(items, 1500, measure);
  assert.strictEqual(pieces.length, 2, '1500 한도에서 2조각');
  assert.strictEqual(pieces[0].length, 3, 'A/링크/B까지 (600+132+500=1232, +강조 412는 초과)');
  assert.strictEqual(pieces[1].length, 2, '강조/C');
});

test('cutRun: 한도 이하 run은 그대로 1조각', () => {
  const { cutRun } = load(['cutRun']);
  const items = [{ kind: 'text', node: makeText('short') }];
  assert.strictEqual(cutRun(items, 1500, () => 5).length, 1);
});

test('splitOversizedTextItems: 과대 텍스트 아이템만 doSplit으로 교체', () => {
  const { splitOversizedTextItems } = load(['splitOversizedTextItems']);
  const small = makeText('small');
  const parent = makeEl('p', [makeText('X'.repeat(250))]);
  const big = parent.firstChild;
  const run = [{ kind: 'text', node: small }, { kind: 'text', node: big }];
  const out = splitOversizedTextItems(run, 100, (node, maxLen) => {
    // 테스트용 doSplit: 100자씩 fake splitText
    const nodes = [node];
    while (nodes[nodes.length - 1].textContent.length > maxLen) {
      nodes.push(nodes[nodes.length - 1].splitText(maxLen));
    }
    return nodes;
  });
  assert.strictEqual(out[0].node, small, '작은 아이템은 그대로');
  assert.ok(out.length >= 4, '250자가 3개 이상으로 쪼개져 run에 펼쳐짐');
  assert.strictEqual(out.map((i) => i.node.textContent).join(''), 'small' + 'X'.repeat(250));
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js`
Expected: FAIL — splitLongText는 maxLen 무시로 1번 테스트 FAIL, 나머지는 함수 없음

- [ ] **Step 3: 구현**

`splitLongText` 시그니처만 변경 (본문 로직 무변경):

```js
function splitLongText(text, maxLenOverride) {
  const parts = [];
  const maxLen = maxLenOverride || CONFIG.MAX_TEXT_LENGTH;
  ...(이하 기존 본문 그대로, `const maxLen = CONFIG.MAX_TEXT_LENGTH;` 줄만 삭제)...
}
```

새 함수 3개 추가:

```js
// ── 블록 단위 절단: 노드 경계 greedy ─────────────────────

// 직렬화 길이 근사 — 모델이 실제로 받는 양 기준 (마커 오버헤드 포함)
function measureItem(item) {
  if (item.kind === 'text') return normalizeWhitespace(item.node.textContent).length;
  if (item.kind === 'void') return 10; // "<tagN/>" 근사
  return normalizeWhitespace(item.el.textContent).length + 12; // 태그쌍 근사
}

// 과대 텍스트 노드를 DOM splitText로 실제 형제 노드들로 쪼갬 —
// 조각들이 독립 노드가 되므로 이후 파이프라인 전체가 단위 단위로 균일해짐.
// splitText는 렌더링 무영향(표준 DOM), Undo 스냅샷은 쪼개진 이후를 기록하므로 안전
function splitDomTextNode(node, maxLen) {
  const parts = splitLongText(node.textContent, maxLen);
  const nodes = [node];
  let rest = node;
  for (let i = 0; i < parts.length - 1; i++) {
    rest = rest.splitText(parts[i].length);
    nodes.push(rest);
  }
  return nodes;
}

// run 안의 과대 텍스트 아이템을 쪼개진 노드 아이템들로 펼침 (doSplit 주입 가능)
function splitOversizedTextItems(run, maxLen, doSplit) {
  const out = [];
  for (const item of run) {
    if (item.kind !== 'text' || item.node.textContent.length <= maxLen) {
      out.push(item);
      continue;
    }
    for (const n of doSplit(item.node, maxLen)) out.push({ kind: 'text', node: n });
  }
  return out;
}

// 노드 경계 greedy 절단 — 한도를 넘게 만드는 아이템을 다음 조각으로 밀어냄.
// 노드 사이에서만 자르므로 마커쌍이 구조적으로 갈라질 수 없음
function cutRun(run, maxLen, measure) {
  const pieces = [];
  let current = [];
  let size = 0;
  for (const item of run) {
    const len = measure(item);
    if (current.length > 0 && size + len > maxLen) {
      pieces.push(current);
      current = [];
      size = 0;
    }
    current.push(item);
    size += len;
  }
  if (current.length) pieces.push(current);
  return pieces;
}
```

- [ ] **Step 4: 통과 확인 + 기존 테스트 회귀 (splitLongText 시그니처 변경 영향)**

Run: `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js`
Expected: 전부 PASS

- [ ] **Step 5: Commit**

```bash
git add content.js test/unit-logic.test.js
git commit -m "$(cat <<'EOF'
Add: greedy node-boundary cutting for oversized units

content:
- cutRun: 노드 경계 greedy 절단 (마커쌍 분리 구조적 불가)
- splitDomTextNode/splitOversizedTextItems: 과대 텍스트 노드를 DOM splitText로 실제 분할
- splitLongText: maxLen 파라미터화 (기본값 CONFIG 유지 — 기존 경로 무변경)
- measureItem: 직렬화 길이 근사 (마커 오버헤드 포함)

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 4: 응답 파서 + 검증 + 마커 제거 (parseMarkerString / validateAgainstMarkers / stripMarkers)

**Files:**
- Modify: `content.js` (함수 3개 추가)
- Test: `test/unit-logic.test.js`

**Interfaces:**
- Consumes: Task 2의 markers 배열 형태 `[{kind, el}]`
- Produces:
  - `parseMarkerString(text) → {children} | null` — children 원소: `{kind:'text', text}` | `{kind:'pair', tag, num, children}` | `{kind:'void', tag, num}`. 짝 안 맞음/교차 중첩이면 null
  - `validateAgainstMarkers(tree, markers) → boolean` — 기대 마커 각각 정확히 1회, kind 일치, 미지 번호 없음
  - `stripMarkers(text) → string` — 모든 마커 토큰 제거한 평문 (nodeFallback OFF 주입용)

- [ ] **Step 1: 실패 테스트 작성**

```js
test('parseMarkerString: 정상 파싱 — 어순 교차/중첩/void', () => {
  const { parseMarkerString } = load(['parseMarkerString']);
  const tree = parseMarkerString('<b1>자세한 내용</b1>을 보려면 <a0>여기</a0>를 <code2/> 클릭.');
  assert.ok(tree, '파싱 성공해야 함');
  assert.strictEqual(tree.children.length, 6);
  assert.strictEqual(tree.children[0].kind, 'pair');
  assert.strictEqual(tree.children[0].num, 1, '등장 순서가 아니라 태그의 번호');
  assert.strictEqual(tree.children[0].children[0].text, '자세한 내용');
  assert.strictEqual(tree.children[4].kind, 'void');
  assert.strictEqual(tree.children[4].num, 2);
});

test('parseMarkerString: 닫힘 누락/교차 중첩은 null', () => {
  const { parseMarkerString } = load(['parseMarkerString']);
  assert.strictEqual(parseMarkerString('<a0>열림만'), null, '닫힘 누락');
  assert.strictEqual(parseMarkerString('<a0>x<b1>y</a0>z</b1>'), null, '교차 중첩');
  assert.strictEqual(parseMarkerString('짝 없는 닫힘</a0>'), null);
});

test('validateAgainstMarkers: 기대 마커 정확히 1회씩 → true', () => {
  const fns = load(['parseMarkerString', 'validateAgainstMarkers']);
  const markers = [{ kind: 'pair', el: {} }, { kind: 'pair', el: {} }, { kind: 'void', el: {} }];
  const tree = fns.parseMarkerString('<b1>둘</b1> 다음 <a0>하나</a0> 그리고 <code2/>');
  assert.strictEqual(fns.validateAgainstMarkers(tree, markers), true);
});

test('validateAgainstMarkers: 누락/중복/미지 번호/kind 불일치 → false', () => {
  const fns = load(['parseMarkerString', 'validateAgainstMarkers']);
  const markers = [{ kind: 'pair', el: {} }, { kind: 'void', el: {} }];
  assert.strictEqual(fns.validateAgainstMarkers(fns.parseMarkerString('<a0>only</a0>'), markers), false, '1번 누락');
  assert.strictEqual(fns.validateAgainstMarkers(fns.parseMarkerString('<a0>x</a0><a0>y</a0><img1/>'), markers), false, '0번 중복');
  assert.strictEqual(fns.validateAgainstMarkers(fns.parseMarkerString('<a0>x</a0><img1/><b9>?</b9>'), markers), false, '미지 번호');
  assert.strictEqual(fns.validateAgainstMarkers(fns.parseMarkerString('<a0>x</a0><img1>y</img1>'), markers), false, 'void가 pair로 옴');
});

test('stripMarkers: 마커만 제거하고 텍스트 보존', () => {
  const { stripMarkers } = load(['stripMarkers']);
  assert.strictEqual(stripMarkers('<b1>자세한 내용</b1>을 <a0>여기</a0>서 <code2/> 확인'),
    '자세한 내용을 여기서  확인');
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js`
Expected: FAIL — `function parseMarkerString이(가) 없음`

- [ ] **Step 3: 구현**

```js
// ── 번역 응답 마커 파싱/검증 ─────────────────────────────

// LLM 응답의 마커 문자열을 트리로 파싱. 문법: <tagN>…</tagN> | <tagN/>
// (ASCII만 사용 — Safari 정규식 CJK 클래스 금지 이슈와 무관)
// 짝 안 맞음/교차 중첩이면 null — 검증 실패로 취급돼 DOM을 건드리지 않게 됨
function parseMarkerString(text) {
  const re = /<(\/?)([a-z]+)([0-9]+)(\/?)>/g;
  const root = { children: [] };
  const stack = [root];
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const top = stack[stack.length - 1];
    if (m.index > last) top.children.push({ kind: 'text', text: text.slice(last, m.index) });
    last = re.lastIndex;
    const closing = m[1] === '/';
    const selfClosing = m[4] === '/';
    const tag = m[2];
    const num = parseInt(m[3], 10);
    if (selfClosing) {
      top.children.push({ kind: 'void', tag, num });
    } else if (closing) {
      const open = stack.pop();
      if (stack.length === 0 || open.tag !== tag || open.num !== num) return null; // 짝/교차 오류
    } else {
      const node = { kind: 'pair', tag, num, children: [] };
      top.children.push(node);
      stack.push(node);
    }
  }
  if (stack.length !== 1) return null; // 닫힘 누락
  if (last < text.length) root.children.push({ kind: 'text', text: text.slice(last) });
  return root;
}

// 기대 마커(직렬화 시 기록) 대비 응답 트리 검증 — 각 번호 정확히 1회, kind 일치
function validateAgainstMarkers(tree, markers) {
  if (!tree) return false;
  const seen = new Array(markers.length).fill(0);
  let ok = true;
  function walk(children) {
    for (const c of children) {
      if (c.kind === 'text') continue;
      if (c.num < 0 || c.num >= markers.length || markers[c.num].kind !== c.kind) { ok = false; return; }
      seen[c.num]++;
      if (c.kind === 'pair') walk(c.children);
      if (!ok) return;
    }
  }
  walk(tree.children);
  return ok && seen.every((n) => n === 1);
}

// 마커 토큰만 제거한 평문 — nodeFallback OFF 시 서식 포기 주입용
function stripMarkers(text) {
  return text.replace(/<\/?[a-z]+[0-9]+\/?>/g, '');
}
```

- [ ] **Step 4: 통과 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js`
Expected: 전부 PASS

- [ ] **Step 5: Commit**

```bash
git add content.js test/unit-logic.test.js
git commit -m "$(cat <<'EOF'
Add: marker response parser and validation

content:
- parseMarkerString: 마커 트리 파싱 (짝 오류/교차 중첩 → null)
- validateAgainstMarkers: 번호별 정확히 1회 + kind 일치 검증 — 실패 시 DOM 불변 보장의 근거
- stripMarkers: nodeFallback OFF용 평문화

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 5: 재구성 주입 + childNodes 스냅샷 Undo + WeakSet 기록

**Files:**
- Modify: `content.js` (상태 2개 + 함수 4개 추가, `undoTranslation` 수정)
- Test: `test/unit-logic.test.js`

**Interfaces:**
- Consumes: Task 4 파서/검증, Task 2 markers, fake DOM
- Produces:
  - 상태: `let unitMap = new Map();` (id → `{nodes, markers, text}`), `let unitUndoRecords = [];`
  - `buildNodesFromTree(children, markers, makeTextNode, snapshots) → Array<node>` — pair 요소 재사용(스냅샷 기록 후 내부 교체), void 요소 그대로, 텍스트는 makeTextNode로 생성
  - `injectUnit(unit, translated, plain) → 'ok'|'invalid'|'gone'` — plain=true면 검증 없이 stripMarkers 평문 텍스트 노드 1개로 교체
  - `undoUnitTranslations() → number` — 스냅샷 역순 복원, WeakSet 제거, unitMap/records 클리어
  - `undoTranslation()` (기존 수정): 기존 originalMap 복원 + `undoUnitTranslations()` 호출
- 주의: `injectUnit`은 전역 `translatedNodes`/`unitUndoRecords`와 전역 `document`를 사용 — 테스트에서는 `document: { createTextNode: (t) => makeText(t) }` 스텁 주입

- [ ] **Step 1: 실패 테스트 작성**

```js
// 헬퍼: p 안의 run을 추출·직렬화해 unit 구성 (실제 extractUnits 흐름 축소판)
function buildUnit(fns, parent, isProtected) {
  const runs = fns.collectRuns(parent, makeCtx({ isProtected: isProtected || (() => false) }));
  const run = runs[0];
  const { text, markers } = fns.serializeRun(run, isProtected || (() => false));
  const nodes = run.map((item) => item.kind === 'text' ? item.node : item.el);
  return { nodes, markers, text };
}

function loadInjectFns(translatedNodes, unitUndoRecords) {
  return load(
    ['collectRuns', 'serializeRun', 'normalizeWhitespace', 'parseMarkerString',
     'validateAgainstMarkers', 'stripMarkers', 'buildNodesFromTree', 'injectUnit'],
    {
      console: silentConsole,
      translatedNodes,
      unitUndoRecords,
      document: { createTextNode: (t) => makeText(t) },
    }
  );
}

test('injectUnit: 어순 교차 번역 — 링크가 올바른 원본 요소에 씌워짐', () => {
  const translatedNodes = new WeakSet();
  const records = [];
  const fns = loadInjectFns(translatedNodes, records);
  const a = makeEl('a', [makeText('here')], { href: '/docs' });
  const b = makeEl('b', [makeText('more details')]);
  const p = makeEl('p', [makeText('Click '), a, makeText(' to see '), b, makeText('.')]);
  const unit = buildUnit(fns, p);
  const status = fns.injectUnit(unit, '<b1>자세한 내용</b1>을 보려면 <a0>여기</a0>를 클릭.', false);
  assert.strictEqual(status, 'ok');
  assert.strictEqual(p.textContent, '자세한 내용을 보려면 여기를 클릭.');
  assert.strictEqual(a.textContent, '여기', '원본 <a> 요소 실체가 재사용됨');
  assert.strictEqual(a._attrs.href, '/docs', 'href는 그대로');
  assert.strictEqual(b.textContent, '자세한 내용');
  assert.strictEqual(p.childNodes.indexOf(b) < p.childNodes.indexOf(a), true, '어순 교차 반영');
});

test('injectUnit: 검증 실패 시 DOM 불변 + invalid 반환', () => {
  const fns = loadInjectFns(new WeakSet(), []);
  const a = makeEl('a', [makeText('here')]);
  const p = makeEl('p', [makeText('Click '), a, makeText('.')]);
  const unit = buildUnit(fns, p);
  const before = p.textContent;
  assert.strictEqual(fns.injectUnit(unit, '마커를 다 잃어버린 번역', false), 'invalid');
  assert.strictEqual(p.textContent, before, 'DOM은 그대로여야 함');
});

test('injectUnit: plain 모드는 검증 없이 평문 주입 (서식 포기)', () => {
  const translatedNodes = new WeakSet();
  const fns = loadInjectFns(translatedNodes, []);
  const a = makeEl('a', [makeText('here')]);
  const p = makeEl('p', [makeText('Click '), a, makeText('.')]);
  const unit = buildUnit(fns, p);
  assert.strictEqual(fns.injectUnit(unit, '<a0>여기</a0>를 클릭 <b7>깨진마커', true), 'ok');
  assert.strictEqual(p.textContent, '여기를 클릭 깨진마커');
  assert.strictEqual(p.childNodes.length, 1, '평문 텍스트 노드 1개로 교체');
});

test('injectUnit: 주입된 최상위 노드들이 WeakSet에 기록됨', () => {
  const translatedNodes = new WeakSet();
  const fns = loadInjectFns(translatedNodes, []);
  const a = makeEl('a', [makeText('here')]);
  const p = makeEl('p', [makeText('Click '), a, makeText('.')]);
  const unit = buildUnit(fns, p);
  fns.injectUnit(unit, 'x <a0>y</a0> z', false);
  for (const n of p.childNodes) {
    assert.ok(translatedNodes.has(n), '주입 결과 최상위 노드는 전부 기록');
  }
});

test('undoUnitTranslations: 원본 노드 실체가 원래 순서로 복원 + WeakSet 제거', () => {
  const translatedNodes = new WeakSet();
  const records = [];
  const fns = load(
    ['collectRuns', 'serializeRun', 'normalizeWhitespace', 'parseMarkerString',
     'validateAgainstMarkers', 'stripMarkers', 'buildNodesFromTree', 'injectUnit', 'undoUnitTranslations'],
    {
      console: silentConsole,
      translatedNodes,
      unitUndoRecords: records,
      unitMap: new Map(),
      document: { createTextNode: (t) => makeText(t) },
    }
  );
  const a = makeEl('a', [makeText('here')], { href: '/x' });
  const t1 = makeText('Click ');
  const t2 = makeText(' now.');
  const p = makeEl('p', [t1, a, t2]);
  const unit = buildUnit(fns, p);
  fns.injectUnit(unit, '<a0>여기</a0>를 지금 클릭.', false);
  assert.ok(p.textContent.indexOf('여기') !== -1, '번역 반영 전제');

  fns.undoUnitTranslations();
  assert.strictEqual(p.childNodes.length, 3);
  assert.strictEqual(p.childNodes[0], t1, '원본 텍스트 노드 실체 복귀');
  assert.strictEqual(p.childNodes[1], a);
  assert.strictEqual(a.textContent, 'here', '재사용된 요소 내부도 원본 복원');
  assert.strictEqual(p.textContent, 'Click here now.');
  for (const n of p.childNodes) assert.ok(!translatedNodes.has(n), 'WeakSet에서 제거');
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js`
Expected: FAIL — `function buildNodesFromTree이(가) 없음`

- [ ] **Step 3: 구현**

content.js 상태 섹션에 추가:

```js
let unitMap = new Map();       // unitId → { nodes, markers, text } (블록 단위 번역)
let unitUndoRecords = [];      // 주입 역연산 기록 — { parent, originalNodes, insertedNodes, snapshots }
```

주입 섹션에 함수 추가:

```js
// ── 블록 단위 주입 / Undo ────────────────────────────────

// 검증 통과한 마커 트리를 실제 노드 나열로 재조립.
// pair는 원본 요소 실체 재사용(리스너/프레임워크 연결 보존) — 내부 교체 전에
// childNodes 스냅샷을 snapshots에 기록해 Undo가 원상 복구할 수 있게 함
function buildNodesFromTree(children, markers, makeTextNode, snapshots) {
  const out = [];
  for (const c of children) {
    if (c.kind === 'text') { out.push(makeTextNode(c.text)); continue; }
    const el = markers[c.num].el;
    if (c.kind === 'void') { out.push(el); continue; }
    snapshots.push({ el, children: Array.prototype.slice.call(el.childNodes) });
    const newChildren = buildNodesFromTree(c.children, markers, makeTextNode, snapshots);
    while (el.firstChild) el.removeChild(el.firstChild);
    for (const nc of newChildren) el.appendChild(nc);
    out.push(el);
  }
  return out;
}

// 단위 하나를 번역 결과로 교체. plain=true면 검증 없이 마커 벗긴 평문 주입.
// 반환: 'ok' | 'invalid'(검증 실패 — DOM 불변) | 'gone'(노드가 DOM에서 사라짐)
function injectUnit(unit, translated, plain) {
  let newTreeChildren;
  const snapshots = [];
  if (plain) {
    newTreeChildren = [{ kind: 'text', text: stripMarkers(translated) }];
  } else {
    const tree = parseMarkerString(translated);
    if (!validateAgainstMarkers(tree, unit.markers)) return 'invalid';
    newTreeChildren = tree.children;
  }
  const first = unit.nodes[0];
  if (!first || !first.isConnected) return 'gone';
  const parent = first.parentNode;
  for (const n of unit.nodes) {
    if (n.parentNode !== parent) return 'gone'; // 프레임워크가 일부를 옮김 — 건드리지 않음
  }
  const anchor = unit.nodes[unit.nodes.length - 1].nextSibling;
  const inserted = buildNodesFromTree(newTreeChildren, unit.markers, (t) => document.createTextNode(t), snapshots);
  for (const n of unit.nodes) parent.removeChild(n);
  for (const n of inserted) parent.insertBefore(n, anchor);
  for (const n of inserted) translatedNodes.add(n);
  unitUndoRecords.push({ parent, originalNodes: unit.nodes, insertedNodes: inserted, snapshots });
  return 'ok';
}

// 블록 단위 Undo — 역순으로: 재사용 요소 내부를 스냅샷으로 복원 후
// 주입 노드들을 들어내고 원본 노드 실체를 제자리에 되꽂음
function undoUnitTranslations() {
  let count = 0;
  for (let i = unitUndoRecords.length - 1; i >= 0; i--) {
    const r = unitUndoRecords[i];
    for (const s of r.snapshots) {
      while (s.el.firstChild) s.el.removeChild(s.el.firstChild);
      for (const c of s.children) s.el.appendChild(c);
    }
    const alive = r.insertedNodes.filter((n) => n.parentNode === r.parent);
    if (alive.length > 0) {
      const anchor = alive[alive.length - 1].nextSibling;
      for (const n of alive) r.parent.removeChild(n);
      for (const n of r.originalNodes) r.parent.insertBefore(n, anchor);
      count++;
    }
    for (const n of r.insertedNodes) translatedNodes.delete(n);
  }
  unitUndoRecords = [];
  unitMap.clear();
  return count;
}
```

`undoTranslation()` 수정 — originalMap 루프와 clear 사이에 한 줄 추가:

```js
  originalMap.clear();
  count += undoUnitTranslations(); // 블록 단위 번역도 복원
```

(`let count = 0;` 기존 선언 그대로 사용)

- [ ] **Step 4: 통과 확인 + 전체 회귀**

Run: `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js`
Expected: 전부 PASS. content-logic의 undoTranslation 테스트는 `undoUnitTranslations`가 optionalNames가 아니므로 — **주의**: 기존 content-logic.test.js의 `load(['undoTranslation'], …)`이 새 호출 때문에 `undoUnitTranslations is not defined`로 깨질 수 있음. 그 경우 content-logic.test.js의 해당 두 테스트 `load` 호출에 `optionalNames`로 `'undoUnitTranslations'`를 추가하고 injected에 `unitMap: new Map(), unitUndoRecords: []`를 추가한다 (테스트 수정은 이 호환 목적에 한정).

- [ ] **Step 5: Commit**

```bash
git add content.js test/unit-logic.test.js test/content-logic.test.js
git commit -m "$(cat <<'EOF'
Add: unit injection with element reuse and snapshot-based undo

content:
- buildNodesFromTree/injectUnit: 마커 트리 재조립, 원본 요소 실체 재사용(리스너 보존), 검증 실패 시 DOM 불변, plain 모드
- undoUnitTranslations: childNodes 스냅샷 역순 복원 — 원본 노드 실체 복귀 + WeakSet 해제
- undoTranslation이 블록 단위 기록도 함께 복원

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 6: extractUnits 통합 + 실물 판정 함수 + content 메시지 핸들러

**Files:**
- Modify: `content.js` (`extractUnits`, `computeDisplayReal`, `extractFallbackNodes`, `getMaxSegmentChars` 추가 + 메시지 핸들러에 case 3개 추가)
- Test: `test/unit-logic.test.js` (문자열 수준 + extractFallbackNodes 로직)

**Interfaces:**
- Consumes: Task 1-5 전부
- Produces:
  - `getMaxSegmentChars() → number` — `settings.maxSegmentChars > 0 ? … : 1500`, `Math.max(300, …)` 클램프
  - `extractUnits() → Array<{id, text}>` — unitMap 채움. id 형식 `unit_<translationId>_<random6>`
  - `extractFallbackNodes(unitId) → Array<{id, text}>` — 단위 서브트리의 텍스트 노드를 legacy originalMap에 등록 (기존 inject-translations/undo 경로와 호환)
  - 메시지: `'extract-units'` → units 배열 sendResponse / `'inject-units'` (message.results = `[{id, translated, plain?}]`) → `[{id, status}]` sendResponse / `'extract-fallback-nodes'` (message.unitId) → 세그먼트 배열 sendResponse

- [ ] **Step 1: 실패 테스트 작성**

```js
test('extractFallbackNodes: 단위 서브트리의 텍스트 노드를 legacy 세그먼트로 등록', () => {
  const originalMap = new Map();
  const unitMap = new Map();
  const fns = load(
    ['extractFallbackNodes'],
    { console: silentConsole, originalMap, unitMap, translationId: 0,
      EXCLUDED_CONTAINER_TAGS: new Set(['SCRIPT']), PROTECTED_INLINE_TAGS: new Set(['CODE']),
      Math, // Math.random 사용
    }
  );
  const a = makeEl('a', [makeText('here')]);
  const code = makeEl('code', [makeText('npm i')]);
  const t1 = makeText('Click ');
  makeEl('p', [t1, a, code]);
  unitMap.set('u1', { nodes: [t1, a, code], markers: [], text: '' });
  const segs = fns.extractFallbackNodes('u1');
  assert.strictEqual(segs.length, 2, 'Click 과 here — code 내용은 제외');
  assert.strictEqual(segs[0].text, 'Click');
  assert.strictEqual(segs[1].text, 'here');
  assert.strictEqual(originalMap.size, 2, 'legacy originalMap에 등록돼 기존 주입/undo와 호환');
  assert.strictEqual(fns.extractFallbackNodes('없는id').length, 0);
});

test('getMaxSegmentChars: 0=기본 1500, 하한 300 클램프', () => {
  const mk = (v) => load(['getMaxSegmentChars'], { settings: { maxSegmentChars: v } }).getMaxSegmentChars();
  assert.strictEqual(mk(0), 1500);
  assert.strictEqual(mk(4000), 4000);
  assert.strictEqual(mk(50), 300, '너무 작은 값은 300으로');
});

test('extractUnits/메시지 핸들러 배선 (문자열 수준 확인)', () => {
  assert.ok(src.includes("case 'extract-units':"), 'extract-units 핸들러 필요');
  assert.ok(src.includes("case 'inject-units':"), 'inject-units 핸들러 필요');
  assert.ok(src.includes("case 'extract-fallback-nodes':"), 'extract-fallback-nodes 핸들러 필요');
  assert.ok(src.includes('collectRuns(document.body'), 'extractUnits가 collectRuns를 body에 적용');
  assert.ok(src.includes('splitOversizedTextItems('), 'extractUnits가 과대 텍스트 분할을 거침');
  assert.ok(src.includes('cutRun('), 'extractUnits가 절단을 거침');
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js`
Expected: FAIL — 함수/문자열 없음

- [ ] **Step 3: 구현**

```js
// ── 블록 단위 추출: 브라우저 통합 ────────────────────────

function getMaxSegmentChars() {
  const v = settings.maxSegmentChars > 0 ? settings.maxSegmentChars : 1500;
  return Math.max(300, v);
}

// 실물 display 판정 — 가시성 체크 통합 (hidden/opacity 0도 'none' 취급)
function computeDisplayReal(el) {
  try {
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.opacity === '0') return 'none';
    return style.display;
  } catch (err) {
    return null; // 판정 불가 → 태그 목록 폴백
  }
}

function extractUnits() {
  const maxLen = getMaxSegmentChars();
  const classify = (el) => classifyElement(el, computeDisplayReal);
  const ctx = {
    classify,
    isProtected: (el) => PROTECTED_INLINE_TAGS.has(el.tagName),
    hasNonInline: (el) => hasNonInlineContent(el, classify),
    isOversized: (el) => measureItem({ kind: 'pair', el }) > maxLen,
    isTranslated: (node) => translatedNodes.has(node),
  };
  const units = [];
  const runs = collectRuns(document.body, ctx);
  for (const run of runs) {
    const prepared = splitOversizedTextItems(run, maxLen, (node, len) => splitDomTextNode(node, len));
    for (const piece of cutRun(prepared, maxLen, measureItem)) {
      const { text, markers } = serializeRun(piece, ctx.isProtected);
      const trimmed = text.trim();
      if (!trimmed || stripMarkers(trimmed).trim() === '') continue; // 공백/마커뿐인 조각 제외
      const id = `unit_${translationId}_${Math.random().toString(36).slice(2, 8)}`;
      unitMap.set(id, {
        nodes: piece.map((item) => item.kind === 'text' ? item.node : item.el),
        markers,
        text: trimmed,
      });
      units.push({ id, text: trimmed });
    }
  }
  translationId++;
  return units;
}

// 마커 검증에 실패한 단위의 노드별 폴백용 — 단위 서브트리 텍스트 노드를
// legacy originalMap에 등록해 기존 inject-translations/undo 경로를 그대로 탄다
function extractFallbackNodes(unitId) {
  const unit = unitMap.get(unitId);
  if (!unit) return [];
  const segs = [];
  function visit(node) {
    if (node.nodeType === 3) {
      const text = node.textContent.trim();
      if (!text) return;
      const id = `trans_${translationId}_${Math.random().toString(36).slice(2, 8)}`;
      segs.push({ id, text });
      originalMap.set(id, { node, originalText: text });
      return;
    }
    if (node.nodeType !== 1) return;
    if (EXCLUDED_CONTAINER_TAGS.has(node.tagName) || PROTECTED_INLINE_TAGS.has(node.tagName)) return;
    for (let c = node.firstChild; c; c = c.nextSibling) visit(c);
  }
  for (const n of unit.nodes) visit(n);
  return segs;
}
```

`setupMessageHandler`의 switch에 case 추가 (`case 'extract-nodes':` 위에):

```js
      case 'extract-units': {
        console.log('[LM Translate] extract-units requested');
        const units = extractUnits();
        console.log(`[LM Translate] extracted ${units.length} units`);
        sendResponse(units);
        return false;
      }

      case 'inject-units': {
        const statuses = message.results.map(({ id, translated, plain }) => {
          const unit = unitMap.get(id);
          if (!unit) return { id, status: 'gone' };
          return { id, status: injectUnit(unit, translated, !!plain) };
        });
        console.log(`[LM Translate] inject-units: ${JSON.stringify(statuses.map((s) => s.status))}`);
        hideProgressBar();
        sendResponse(statuses);
        return false;
      }

      case 'extract-fallback-nodes': {
        const segs = extractFallbackNodes(message.unitId);
        console.log(`[LM Translate] extract-fallback-nodes(${message.unitId}): ${segs.length} segments`);
        sendResponse(segs);
        return false;
      }
```

(주의: 기존 case들이 `const nodes = …` 식 선언을 쓰므로 새 case는 위처럼 블록 `{}`로 감싸 lexical 충돌 방지)

- [ ] **Step 4: 통과 확인 + 전체 회귀**

Run: `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js && osascript -l JavaScript test/background-logic.test.js`
Expected: 전부 PASS

- [ ] **Step 5: Commit**

```bash
git add content.js test/unit-logic.test.js
git commit -m "$(cat <<'EOF'
Add: extractUnits browser integration and unit message handlers

content:
- extractUnits: collectRuns→분할→절단→직렬화 파이프라인, unitMap 등록
- computeDisplayReal: getComputedStyle 판정 + 가시성 통합 (실패 시 태그 목록 폴백)
- extractFallbackNodes: 실패 단위를 legacy 노드별 경로로 브리지
- 메시지: extract-units / inject-units(단위별 상태 응답) / extract-fallback-nodes

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 7: background — packUnits + 설정 헬퍼

**Files:**
- Modify: `background.js` (`classifyExtractedNodes` 아래에 함수 2개 추가, settings 기본값 확장)
- Test: `test/background-logic.test.js`

**Interfaces:**
- Consumes: 없음 (순수 함수)
- Produces:
  - `packUnits(units, limit) → Array<Array<unit>>` — `{text}` 배열을 글자 예산 greedy 패킹. 단위 하나가 limit보다 커도 단독 그룹으로 포함(절단은 content 책임 — 여기선 버리지 않음)
  - `effectiveMaxSegmentChars(settings) → number` — content의 `getMaxSegmentChars`와 동일 규칙 (`maxSegmentChars > 0 ? v : 1500`, 하한 300)
  - settings 기본값에 `maxSegmentChars: 0, nodeFallback: true` 추가 (`let settings = {…}`와 `loadSettings` 내부 기본값 객체 둘 다)

- [ ] **Step 1: 실패 테스트 작성** (`test/background-logic.test.js`에 추가 — 이 파일의 기존 load/extract 패턴 사용)

```js
test('packUnits: 글자 예산 greedy 패킹', () => {
  const { packUnits } = load(['packUnits']);
  const u = (n, len) => ({ id: n, text: 'x'.repeat(len) });
  const groups = packUnits([u('a', 30), u('b', 600), u('c', 800), u('d', 25), u('e', 1200)], 1500);
  assert.strictEqual(groups.length, 3);
  assert.strictEqual(groups[0].map((x) => x.id).join(','), 'a,b,c', '1430자까지 채움');
  assert.strictEqual(groups[1].map((x) => x.id).join(','), 'd,e');
});

test('packUnits: 예산보다 큰 단위도 단독 그룹으로 포함 (버리지 않음)', () => {
  const { packUnits } = load(['packUnits']);
  const groups = packUnits([{ id: 'big', text: 'x'.repeat(3000) }, { id: 's', text: 'y' }], 1500);
  assert.strictEqual(groups.length, 2);
  assert.strictEqual(groups[0][0].id, 'big');
});

test('effectiveMaxSegmentChars: 0=1500, 하한 300', () => {
  const { effectiveMaxSegmentChars } = load(['effectiveMaxSegmentChars']);
  assert.strictEqual(effectiveMaxSegmentChars({ maxSegmentChars: 0 }), 1500);
  assert.strictEqual(effectiveMaxSegmentChars({ maxSegmentChars: 50 }), 300);
  assert.strictEqual(effectiveMaxSegmentChars({ maxSegmentChars: 2000 }), 2000);
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: FAIL — `function packUnits이(가) 없음`

- [ ] **Step 3: 구현**

`background.js`의 `classifyExtractedNodes` 아래:

```js
// ── 단위 패킹 (batch 모드 요청 구성) ─────────────────────

// content의 getMaxSegmentChars와 동일 규칙 — 절단 한도이자 패킹 예산
function effectiveMaxSegmentChars(settings) {
  const v = settings.maxSegmentChars > 0 ? settings.maxSegmentChars : 1500;
  return Math.max(300, v);
}

// 단위들을 글자 예산까지 greedy로 채워 요청 그룹 구성.
// 예산 초과 단위도 단독 그룹으로 포함 (절단은 content 책임 — 여기서 버리면 번역 누락)
function packUnits(units, limit) {
  const groups = [];
  let current = [];
  let size = 0;
  for (const u of units) {
    if (current.length > 0 && size + u.text.length > limit) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(u);
    size += u.text.length;
  }
  if (current.length) groups.push(current);
  return groups;
}
```

settings 기본값 두 곳(`let settings = {…}`, `loadSettings`의 스프레드 앞 기본 객체)에 각각 추가:

```js
  maxSegmentChars: 0,
  nodeFallback: true,
```

- [ ] **Step 4: 통과 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: 기존 4개 + 신규 3개 PASS

- [ ] **Step 5: Commit**

```bash
git add background.js test/background-logic.test.js
git commit -m "$(cat <<'EOF'
Add: char-budget packing for unit requests

background:
- packUnits: 글자 예산 greedy 패킹 (batchSize 개수 기반 대체 준비)
- effectiveMaxSegmentChars: content와 동일 규칙 (0=1500, 하한 300)
- settings 기본값에 maxSegmentChars/nodeFallback 추가

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 8: background — 파이프라인 개편 (단위별 회복 오케스트레이션 + 프롬프트 마커 규칙)

**Files:**
- Modify: `background.js` (`handleStartTranslate` 개편, `translateInBatches` → `translateItems`로 대체, 시스템 프롬프트 수정)
- Test: `test/background-logic.test.js` (문자열 수준) + 수동

**Interfaces:**
- Consumes: Task 7 `packUnits`/`effectiveMaxSegmentChars`, content의 `extract-units`/`inject-units`/`extract-fallback-nodes`(Task 6), 기존 `callLMStudioApi`/`parseLineTranslations`/`classifyExtractedNodes`
- Produces:
  - `translateItems(items, mergedSettings, effectiveLang, signal, tabId) → Map<id, string>` — 그룹 요청 + 누락분 1회 재요청. items = `[{id, text}]` (단위든 폴백 세그먼트든 동일 취급)
  - `handleStartTranslate` 신규 흐름: extract-units → translateItems → inject-units → invalid 회복(nodeFallback ON: extract-fallback-nodes→translateItems→inject-translations / OFF: inject-units plain 재전송)

- [ ] **Step 1: 실패 테스트 작성** (문자열 수준 — 오케스트레이션은 chrome API 의존이라 로직 테스트 불가, 배선만 검증)

```js
test('handleStartTranslate가 단위 파이프라인으로 배선됨 (문자열 수준)', () => {
  assert.ok(src.includes("action: 'extract-units'"), 'extract-units 사용');
  assert.ok(src.includes("action: 'inject-units'"), 'inject-units 사용');
  assert.ok(src.includes("action: 'extract-fallback-nodes'"), '폴백 브리지 사용');
  assert.ok(src.includes('nodeFallback'), 'nodeFallback 옵션 분기 존재');
  assert.ok(!src.includes('settings.batchSize'), 'batchSize 참조 제거 (패킹으로 대체)');
  assert.ok(src.includes('function translateItems('), '공용 번역 루프 존재');
});

test('시스템 프롬프트: 마커 규칙 포함 + N줄 재강조는 맨 끝 유지 (문자열 수준)', () => {
  assert.ok(src.includes('self-closing'), '마커 규칙 문구 존재');
  const promptStart = src.indexOf('You are a professional translator');
  const markerRule = src.indexOf('Never add, drop, or renumber tags');
  const critical = src.indexOf('CRITICAL: You MUST return exactly');
  assert.ok(promptStart !== -1 && markerRule !== -1 && critical !== -1);
  assert.ok(markerRule < critical, 'N줄 재강조(CRITICAL)가 프롬프트 맨 끝 (recency 효과 유지)');
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: 신규 2개 FAIL

- [ ] **Step 3: 구현**

**(a)** `translateInBatches` 함수를 `translateItems`로 대체 (전체 교체):

```js
// ── 단위/세그먼트 공용 번역 루프 ─────────────────────────
// items = [{id, text}] — 블록 단위든 폴백 노드 세그먼트든 동일하게 처리.
// 그룹 요청 → 라인 파싱 → id별 수집, 누락분은 1회 재패킹 재요청.
// 반환 Map에 없는 id = 재시도까지 실패 (원문 유지가 올바른 처리)

async function translateItems(items, settings, effectiveLang, signal, tabId) {
  const limit = effectiveMaxSegmentChars(settings);
  const translations = new Map();

  async function requestGroups(groups, phase) {
    let done = 0;
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      const rawResponse = await callLMStudioApi(group.map((u) => u.text), effectiveLang, settings, signal);
      const { results } = parseLineTranslations(rawResponse, group.length);
      group.forEach((u, j) => {
        if (results[j] !== undefined) translations.set(u.id, results[j]);
      });
      done += group.length;
      if (phase === 'main') {
        const pct = Math.round((done / items.length) * 100);
        chrome.runtime.sendMessage({
          action: 'progress',
          current: done,
          total: items.length,
          segment: `${i + 1}/${groups.length} 요청 완료`,
        });
        chrome.tabs.sendMessage(tabId, {
          action: 'setProgress',
          percent: pct,
          text: `${i + 1}/${groups.length} 요청 완료`,
        }).catch(() => {});
      }
    }
  }

  const groups = settings.translationMode === 'full' ? [items] : packUnits(items, limit);
  await requestGroups(groups, 'main');

  // 단위별 회복 1단계: 응답 누락분만 재패킹해 재요청 (full이어도 batch식으로)
  const missing = items.filter((u) => !translations.has(u.id));
  if (missing.length > 0) {
    console.log(`[LM Translate Background] ${missing.length} items missing — retrying once`);
    await requestGroups(packUnits(missing, limit), 'retry');
  }

  return translations;
}
```

**(b)** `handleStartTranslate`의 try 블록 내부(1~4단계)를 다음으로 교체 (상태 저장/에러 처리 등 바깥은 그대로):

```js
    // 1. content script에서 번역 단위 추출
    console.log(`[LM Translate Background] Starting translation for tab ${tabId}, mode: ${mergedSettings.translationMode}`);
    const units = await chrome.tabs.sendMessage(tabId, { action: 'extract-units' });
    console.log(`[LM Translate Background] Extracted ${units?.length || 0} units`);

    const extractResult = classifyExtractedNodes(units);
    if (extractResult !== 'ok') {
      // …(기존 unreachable/empty 처리 블록 그대로)…
      return;
    }

    // 2. 언어 감지
    const detectedLang = detectLanguage(units[0].text);
    const effectiveLang = mergedSettings.sourceLang === 'auto' ? detectedLang : mergedSettings.sourceLang;
    console.log(`[LM Translate Background] Detected language: ${detectedLang}, effective: ${effectiveLang}`);

    // 3. 번역 (그룹 요청 + 누락 재요청)
    const translations = await translateItems(units, mergedSettings, effectiveLang, abortController?.signal, tabId);

    // 4. 주입 — content가 단위별 검증 후 상태 반환
    const results = [];
    translations.forEach((translated, id) => results.push({ id, translated }));
    console.log(`[LM Translate Background] Injecting ${results.length} units`);
    const statuses = await chrome.tabs.sendMessage(tabId, { action: 'inject-units', results });

    // 5. 마커 검증 실패 단위 회복
    const invalidIds = (statuses || []).filter((s) => s.status === 'invalid').map((s) => s.id);
    if (invalidIds.length > 0) {
      console.log(`[LM Translate Background] ${invalidIds.length} units failed marker validation`);
      if (mergedSettings.nodeFallback !== false) {
        // 노드별 폴백: 실패 단위의 텍스트 노드를 legacy 경로로 번역·주입 (서식 100% 보존)
        for (const unitId of invalidIds) {
          const segs = await chrome.tabs.sendMessage(tabId, { action: 'extract-fallback-nodes', unitId });
          if (!segs || segs.length === 0) continue;
          const segSettings = { ...mergedSettings, translationMode: 'batch' };
          const segTranslations = await translateItems(segs, segSettings, effectiveLang, abortController?.signal, tabId);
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
```

이후 기존 5단계(완료 처리)는 변수명만 정리: `segments: allTranslations.length` → `segments: results.length`.

**(c)** 시스템 프롬프트 수정 — `callLMStudioApi`의 system content에서 `Preserve HTML tags inside strings.` 문장을 다음으로 교체 (CRITICAL 블록은 맨 끝 그대로):

```
Strings may contain numbered tags like <a0>…</a0> or <b1>…</b1>, and self-closing placeholders like <code2/> or <img3/>. Keep every tag pair in your translation, wrapped around the words that correspond to its original content. Keep self-closing placeholders where they naturally belong in the translated sentence. Never add, drop, or renumber tags.
```

- [ ] **Step 4: 통과 확인 + 전체 회귀**

Run: `osascript -l JavaScript test/background-logic.test.js && osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js`
Expected: 전부 PASS

- [ ] **Step 5: Commit**

```bash
git add background.js test/background-logic.test.js
git commit -m "$(cat <<'EOF'
Refactor: per-unit recovery pipeline replaces mode-level retry

background:
- translateItems: 단위/폴백 세그먼트 공용 루프 — 예산 패킹, 누락분만 1회 재요청 (full 전체 재시도 이슈 소멸)
- handleStartTranslate: extract-units→inject-units→invalid 회복 (nodeFallback ON: 노드별 폴백 / OFF: 평문 주입)
- 프롬프트에 마커 보존 규칙 추가 (N줄 재강조는 맨 끝 유지)
- batchSize 참조 제거

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
EOF
)"
```

**Amendment (Task 8 리뷰 반영, 사용자 승인):** 폴백 재요청은 실패 단위들의 세그먼트를 모아 단일 `translateItems` 패스로 처리하고, `translateItems`는 6번째 인자 `silent`를 받아 회복 라운드의 진행률 보고를 생략한다. 빈 문자열 번역은 누락으로 취급한다.

---

### Task 9: popup — batchSize 은퇴, maxSegmentChars/nodeFallback 추가

**Files:**
- Modify: `popup/popup.html` (batchSize 그룹 → 새 입력 2개)
- Modify: `popup/popup.js` (DEFAULT_SETTINGS, 요소 참조, load/save, updateBatchSizeState 제거)

**Interfaces:**
- Consumes: background/content가 읽는 settings 키 `maxSegmentChars`(number), `nodeFallback`(boolean)
- Produces: 저장되는 settings에서 batchSize 제거 (기존 저장값이 남아 있어도 background가 더 이상 참조 안 함 — 무해)

- [ ] **Step 1: popup.html 수정**

batchSize `setting-group` div를 다음 두 그룹으로 교체:

```html
    <div class="setting-group">
      <label for="maxSegmentChars">Max Chars per Request (0=자동)</label>
      <input type="number" id="maxSegmentChars" min="0" value="0" placeholder="0=기본 1500">
      <span class="setting-hint">번역 단위 절단 한도이자 요청당 글자 예산 (하한 300)</span>
    </div>
    <div class="setting-group">
      <label for="nodeFallback">
        <input type="checkbox" id="nodeFallback" checked>
        서식 실패 시 노드별 재번역 (링크/서식 보존)
      </label>
      <span class="setting-hint">끄면 실패한 단위는 서식 없는 평문으로 주입</span>
    </div>
```

- [ ] **Step 2: popup.js 수정**

- `DEFAULT_SETTINGS`: `batchSize: 3,` 삭제, `maxSegmentChars: 0,`과 `nodeFallback: true,` 추가
- 요소 참조: `const batchSize = $('#batchSize');` → `const maxSegmentChars = $('#maxSegmentChars');`와 `const nodeFallback = $('#nodeFallback');`
- `loadSettings`: `batchSize.value = settings.batchSize;` 삭제, 추가:

```js
    maxSegmentChars.value = settings.maxSegmentChars ?? 0;
    nodeFallback.checked = settings.nodeFallback !== false;
```

- `loadSettings` 끝의 `updateBatchSizeState();` 호출 삭제
- `saveSettings`: `settings.batchSize = …` 줄 삭제, 추가:

```js
  settings.maxSegmentChars = parseInt(maxSegmentChars.value) || 0;
  settings.nodeFallback = nodeFallback.checked;
```

- `translationMode` change 리스너에서 `updateBatchSizeState();` 호출 삭제, `updateBatchSizeState` 함수 전체 삭제

- [ ] **Step 3: 문법 확인** (하네스로 파싱만 검증)

Run: `osascript -l JavaScript -e "ObjC.import('Foundation'); var s = \$.NSString.stringWithContentsOfFileEncodingError(\$.NSFileManager.defaultManager.currentDirectoryPath.js + '/popup/popup.js', \$.NSUTF8StringEncoding, null).js; new Function(s.replace(/^const \\\$ =/m, 'var \$ =')); 'SYNTAX OK'"`
Expected: `SYNTAX OK` (참조 에러가 아닌 문법 검증만 — DOM 없이 실행은 불가)

- [ ] **Step 4: Commit**

```bash
git add popup/popup.html popup/popup.js
git commit -m "$(cat <<'EOF'
Refactor: retire batchSize; add maxSegmentChars and nodeFallback settings

popup:
- batchSize 입력 제거 (글자 예산 패킹으로 대체됨)
- maxSegmentChars(0=기본 1500)/nodeFallback(기본 ON) 추가
- updateBatchSizeState 제거

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 10: test-page.html 픽스처 + 수동 E2E

**Files:**
- Modify: `test-page.html` (Comments 섹션 앞에 픽스처 추가)

**Interfaces:** 없음 (수동 검증용)

- [ ] **Step 1: 픽스처 추가**

`<h2>Comments</h2>` 앞에 삽입:

```html
  <!-- 블록 단위 번역 픽스처 — 마커/보호 토큰/혼합 컨테이너/카드 링크/CSS 배신 수동 검증용 -->
  <h2>Inline Markup</h2>
  <p>Please read <a href="https://example.com/docs">the documentation</a> first,
     or ask a question in <a href="https://example.com/forum">the community forum</a>
     if something is <b>not clear</b> to you.</p>
  <p>Run <code>npm install</code> before starting, then check the
     <img src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" alt="status" width="12" height="12">
     status badge and press <em>the green button</em>.</p>

  <div style="border:1px solid #d8dee4; border-radius:6px; padding:8px;">
    Bare intro text directly inside a div.
    <p>A real paragraph between bare texts.</p>
    And a bare closing remark after the paragraph.
  </div>

  <a href="https://example.com/article" style="display:block; border:1px solid #d8dee4; border-radius:6px; padding:8px; margin:16px 0; text-decoration:none; color:inherit;">
    <h3 style="margin:0 0 4px">Card Link Headline</h3>
    <p style="margin:0">This whole card is wrapped in an anchor tag, so the heading and this summary must be translated as separate units.</p>
  </a>

  <div>
    <span style="display:block">First visual line made with a block-styled span.</span>
    <span style="display:block">Second visual line that must be a separate unit.</span>
  </div>
```

- [ ] **Step 2: 수동 E2E 체크리스트 실행**

```bash
python3 -m http.server 8765 --bind 127.0.0.1 &
```

Safari에서 `http://localhost:8765/test-page.html` 열고 확장 리로드 후 번역. 확인 항목:
1. 링크 2개 문단: 두 링크가 살아 있고 각각 원래 URL(docs/forum) 유지, 어순이 자연스러움
2. `npm install`이 번역 안 된 채 `<code>`로 유지, 이미지가 문장 내 위치 유지
3. div 직속 맨몸 텍스트 2개와 사이 `<p>`가 각각 자연스러운 별도 문장
4. 카드 링크: 제목/요약 각각 번역, 카드 클릭 동작 유지
5. block-span 두 줄이 각각 번역 (한 문장으로 안 뭉침)
6. 1772자 문단: 전체 번역 + Undo 시 전문 복원
7. Undo: 서식·링크 포함 완전 복원 (특히 링크 문단)
8. Load more comments → 재번역 시 새 댓글만 번역
9. full 모드로도 1-8 반복
10. 설정에서 Max Chars 500으로 줄여 절단 경로 확인, nodeFallback OFF로 한 번 확인

- [ ] **Step 3: Commit**

```bash
git add test-page.html
git commit -m "$(cat <<'EOF'
Add: block-translation fixtures to test page

test-page:
- 링크 2개(어순 교차)/code+img 보호/혼합 컨테이너/카드 링크/display:block span 픽스처

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 11: CLAUDE.md 갱신 + 최종 회귀

**Files:**
- Modify: `CLAUDE.md`

- [ ] **Step 1: CLAUDE.md 갱신**

수정할 절 (스펙 문서 `docs/superpowers/specs/2026-07-18-block-translation-design.md` 링크 추가):
- "번역 파이프라인": 텍스트 노드 단위 설명을 블록 단위(collectRuns→직렬화→절단→패킹→단위별 검증·회복→재구성 주입)로 교체. 노드별 경로는 "폴백 전용"으로 강등 표기
- "설정 스키마": `batchSize` 제거, `maxSegmentChars`/`nodeFallback` 추가
- "메시지 프로토콜": `extract-units`/`inject-units`/`extract-fallback-nodes` 추가
- "알려진 이슈": "Full mode 인덱스 누락 시 전체 재시도" 항목 삭제(해소), 라인 포맷 줄바꿈 잠복 이슈 언급이 있으면 해소 표기
- "자동 테스트" 항목에 `test/unit-logic.test.js` 추가
- 시스템 프롬프트 설계 절에 마커 규칙 추가 사실 반영

- [ ] **Step 2: 전체 테스트 최종 회귀**

Run: `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js && osascript -l JavaScript test/background-logic.test.js`
Expected: 전부 PASS

- [ ] **Step 3: Commit**

```bash
git add CLAUDE.md
git commit -m "$(cat <<'EOF'
Add: document block-unit translation architecture in CLAUDE.md

docs:
- 파이프라인/설정/메시지 프로토콜을 블록 단위 기준으로 갱신, 해소된 이슈 정리

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
EOF
)"
```
