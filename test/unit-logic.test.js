/**
 * collectRuns/classifyElement/hasNonInlineContent 블록 단위 로직 테스트
 *
 * 실행 (repo 루트에서):
 *   osascript -l JavaScript test/unit-logic.test.js   ← macOS 내장 JavaScriptCore
 *   node test/unit-logic.test.js                      ← node가 설치돼 있다면 이것도 가능
 */

'use strict';

// ── 런타임 셔틀 (node / osascript JXA 겸용) ──────────────

let readContentJs, exitWith;
if (typeof require === 'function') {
  const fs = require('fs');
  const path = require('path');
  readContentJs = () => fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
  exitWith = (code) => process.exit(code);
} else {
  // osascript -l JavaScript — repo 루트에서 실행해야 content.js를 찾음
  ObjC.import('Foundation');
  readContentJs = () => {
    const cwd = $.NSFileManager.defaultManager.currentDirectoryPath.js;
    const s = $.NSString.stringWithContentsOfFileEncodingError(
      cwd + '/content.js', $.NSUTF8StringEncoding, null);
    if (!s || !s.js) throw new Error('content.js를 읽을 수 없음 — repo 루트에서 실행했는지 확인');
    return s.js;
  };
  exitWith = (code) => { if (code) throw new Error('TESTS FAILED'); };
}

const assert = {
  ok(v, msg) { if (!v) throw new Error(msg || 'assert.ok failed'); },
  strictEqual(a, b, msg) {
    if (a !== b) {
      const show = (x) => typeof x === 'string' ? JSON.stringify(x.length > 80 ? x.slice(0, 80) + '…' : x) : String(x);
      throw new Error(`${msg || 'not strictly equal'} — actual: ${show(a)}, expected: ${show(b)}`);
    }
  },
};

const src = readContentJs();

// ── 함수 추출 유틸 ───────────────────────────────────────

function extract(name) {
  const m = src.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'));
  return m ? m[0] : null;
}

// names의 함수들을 추출해 injected 스코프에서 평가하고 함수 객체로 돌려준다.
// optionalNames는 아직 없으면 건너뜀 (RED 단계에서 미구현 함수 허용용).
function load(names, injected = {}, optionalNames = []) {
  const sources = [];
  for (const n of names) {
    const s = extract(n);
    assert.ok(s, `content.js에 function ${n}이(가) 없음 (미구현?)`);
    sources.push(s);
  }
  const present = [];
  for (const n of optionalNames) {
    const s = extract(n);
    if (s) { sources.push(s); present.push(n); }
  }
  const keys = Object.keys(injected);
  const body = sources.join('\n') + '\nreturn { ' + names.concat(present).join(', ') + ' };';
  return new Function(...keys, body)(...keys.map((k) => injected[k]));
}

// ── 스텁 ─────────────────────────────────────────────────

const silentConsole = { log() {}, warn() {}, error() {} };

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

// content.js 상수의 테스트 주입용 사본 — 로직 검증이 목적이므로 내용이 소스와 1:1일 필요는 없음
function tagSets() {
  return {
    EXCLUDED_CONTAINER_TAGS: new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'PRE', 'TEXTAREA', 'IFRAME']),
    PROTECTED_INLINE_TAGS: new Set(['CODE', 'KBD', 'SAMP', 'VAR', 'IMG', 'SVG', 'BUTTON', 'INPUT', 'SELECT']),
    INLINE_TAGS: new Set(['A', 'B', 'I', 'EM', 'STRONG', 'SPAN', 'CODE', 'SUB', 'SUP', 'SMALL', 'MARK', 'U', 'S']),
  };
}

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

// ── 테스트 러너 ──────────────────────────────────────────

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ── 테스트 ──────────────────────────────────────────────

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

// ── 실행 ─────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.log(`  FAIL  ${name}`);
    console.log(`        ${String(err.message).split('\n')[0]}`);
    failed++;
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
exitWith(failed > 0 ? 1 : 0);
