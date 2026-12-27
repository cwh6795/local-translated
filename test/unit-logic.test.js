/**
 * collectRuns/classifyElement/hasNonInlineContent 블록 단위 로직 테스트
 *
 * 실행 (repo 루트에서):
 *   osascript -l JavaScript test/unit-logic.test.js   ← macOS 내장 JavaScriptCore
 *   node test/unit-logic.test.js                      ← node가 설치돼 있다면 이것도 가능
 */

'use strict';

// ── 런타임 셔틀 (node / osascript JXA 겸용) ──────────────

let readFile, exitWith;
if (typeof require === 'function') {
  const fs = require('fs');
  const path = require('path');
  readFile = (rel) => fs.readFileSync(path.join(__dirname, '..', 'src', rel), 'utf8');
  exitWith = (code) => process.exit(code);
} else {
  // osascript -l JavaScript — repo 루트에서 실행해야 content.js를 찾음
  ObjC.import('Foundation');
  readFile = (rel) => {
    const cwd = $.NSFileManager.defaultManager.currentDirectoryPath.js;
    const s = $.NSString.stringWithContentsOfFileEncodingError(
      cwd + '/src/' + rel, $.NSUTF8StringEncoding, null);
    if (!s || !s.js) throw new Error(rel + '을(를) 읽을 수 없음 — repo 루트에서 실행했는지 확인');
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

const src = readFile('popup/shared.js') + '\n' + readFile('content.js');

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

// 마커를 줄이는 함수들 — serializeRun이 쓴다
const PEEL = ['childItems', 'itemNode', 'isFootnoteMark', 'holdsContent', 'isEdgeNoise', 'peelRun', 'countAllLetters', 'countUnicodeRange'];

function makeText(text) {
  return {
    nodeType: 3, parentNode: null, nextSibling: null,
    textContent: text, isConnected: true,
    get nodeValue() { return this.textContent; },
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
    hasNewText: overrides.hasNewText,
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
  const { collectRuns } = load(['collectRuns', 'translatedPart', 'hasVisibleText', 'countAllLetters', 'countUnicodeRange']);
  const p = makeEl('p', [makeText('Click '), makeEl('a', [makeText('here')]), makeText(' now.')]);
  const runs = collectRuns(p, makeCtx());
  assert.strictEqual(runs.length, 1);
  assert.strictEqual(runs[0].length, 3);
  assert.strictEqual(runs[0][0].kind, 'text');
  assert.strictEqual(runs[0][1].kind, 'pair');
  assert.strictEqual(runs[0][2].kind, 'text');
});

test('collectRuns: 혼합 컨테이너 — 컨테이너가 연속을 끊어 3단위로 분리', () => {
  const { collectRuns } = load(['collectRuns', 'translatedPart', 'hasVisibleText', 'countAllLetters', 'countUnicodeRange']);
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
  const { collectRuns } = load(['collectRuns', 'translatedPart', 'hasVisibleText', 'countAllLetters', 'countUnicodeRange']);
  const card = makeEl('a', [
    makeEl('h3', [makeText('Title')]),
    makeEl('p', [makeText('Summary')]),
  ]);
  const runs = collectRuns(makeEl('div', [card]), makeCtx());
  assert.strictEqual(runs.length, 2, 'h3와 p가 각각 단위');
});

test('collectRuns: 보호 요소는 void 아이템으로 묶음에 포함', () => {
  const { collectRuns } = load(['collectRuns', 'translatedPart', 'hasVisibleText', 'countAllLetters', 'countUnicodeRange']);
  const p = makeEl('p', [makeText('Run '), makeEl('code', [makeText('npm i')]), makeText(' now.')]);
  const runs = collectRuns(p, makeCtx());
  assert.strictEqual(runs.length, 1);
  assert.strictEqual(runs[0][1].kind, 'void');
});

test('collectRuns: skip 요소와 번역된 노드는 묶음 경계', () => {
  const { collectRuns } = load(['collectRuns', 'translatedPart', 'hasVisibleText', 'countAllLetters', 'countUnicodeRange']);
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
  const { collectRuns } = load(['collectRuns', 'translatedPart', 'hasVisibleText', 'countAllLetters', 'countUnicodeRange']);
  const bigEm = makeEl('em', [makeText('HUGE')]);
  const p = makeEl('p', [makeText('Intro.'), bigEm, makeText('Closing.')]);
  const runs = collectRuns(p, makeCtx({ isOversized: (el) => el === bigEm }));
  assert.strictEqual(runs.length, 3, '앞 / em 내부 / 뒤로 분리');
  assert.strictEqual(runs[1][0].node.textContent, 'HUGE');
});

test('collectRuns: 이미 전부 번역된 인라인 요소는 경계 취급 (노드별 폴백 재번역 방지)', () => {
  const { collectRuns } = load(['collectRuns', 'translatedPart', 'hasVisibleText', 'countAllLetters', 'countUnicodeRange']);
  const innerTextNode = makeText('여기');
  const p = makeEl('p', [makeText('New sibling text. '), makeEl('a', [innerTextNode])]);
  const runs = collectRuns(p, makeCtx({ isTranslated: (n) => n === innerTextNode }));
  assert.strictEqual(runs.length, 1, '<a>는 경계 — 앞 텍스트만으로 묶음 1개');
  assert.strictEqual(runs[0].length, 1, '<a>가 묶음에 포함되지 않음(스킵)');
  assert.strictEqual(runs[0][0].kind, 'text');
  assert.strictEqual(runs[0][0].node.textContent, 'New sibling text. ');

  const untranslatedInner = makeText('여기');
  const p2 = makeEl('p', [makeText('New sibling text. '), makeEl('a', [untranslatedInner])]);
  const runs2 = collectRuns(p2, makeCtx({ isTranslated: () => false }));
  assert.strictEqual(runs2.length, 1);
  assert.strictEqual(runs2[0].length, 2, '번역 안 된 <a>는 그대로 pair로 포함 — 과잉 스킵 아님');
});

test('normalizeWhitespace: 연속 공백/줄바꿈 → 스페이스 1개', () => {
  const { normalizeWhitespace } = load(['normalizeWhitespace']);
  assert.strictEqual(normalizeWhitespace('a  b\n\n c\td'), 'a b c d');
});

test('serializeRun: 숫자가 든 태그(h2)도 그대로 돌아오면 검증을 통과한다', () => {
  const { serializeRun, parseMarkerString, validateAgainstMarkers } = load(
    ['serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL, 'parseMarkerString', 'validateAgainstMarkers']);
  const run = ['h2', 'x-card2-v3'].map((tag) => ({ kind: 'pair', el: makeEl(tag, [makeText('Overview')]) }));
  const { text, markers } = serializeRun(run, () => false);
  assert.strictEqual(text, '<h0>Overview</h0><x-card-v1>Overview</x-card-v1>');
  assert.ok(validateAgainstMarkers(parseMarkerString(text), markers));
});

test('serializeRun: 마커 번호는 등장 순서, 속성 미포함, 텍스트 정규화', () => {
  const { serializeRun, normalizeWhitespace } = load(['serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL]);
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
  const fns = load(['serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL]);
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
  const fns = load(['serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL]);
  const inner = makeEl('b', [makeText('the docs')]);
  const codeEl = makeEl('code', [makeText('x')]);
  const a = makeEl('a', [makeText('see '), inner, makeText(' and '), codeEl]);
  const run = [{ kind: 'pair', el: a }];
  const { text, markers } = fns.serializeRun(run, (el) => el.tagName === 'CODE');
  assert.strictEqual(text, '<a0>see <b1>the docs</b1> and <code2/></a0>');
  assert.strictEqual(markers[2].kind, 'void');
});

test('serializeRun: 텍스트 없는 pair 요소(아이콘 등)는 void로 자동 강등', () => {
  const fns = load(['serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL]);
  const icon = makeEl('i', []);
  const run = [{ kind: 'pair', el: icon }, { kind: 'text', node: makeText(' Home') }];
  const { text, markers } = fns.serializeRun(run, () => false);
  assert.strictEqual(text, '<i0/> Home');
  assert.strictEqual(markers[0].kind, 'void');
});

test('splitLongText: 정한 길이로 나누고 이어 붙이면 원문', () => {
  const { splitLongText } = load(['splitLongText']);
  const text = 'word '.repeat(50).trim(); // 249자
  const parts = splitLongText(text, 100);
  assert.ok(parts.length >= 3, 'maxLen=100으로 분할돼야 함');
  assert.strictEqual(parts.join(''), text, '무손실 유지');
});

test('splitDomTextNode: DOM splitText로 실제 노드를 쪼갬 (무손실)', () => {
  const { splitDomTextNode } = load(['splitDomTextNode', 'splitLongText']);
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

test('parseMarkerString: 하이픈 커스텀 엘리먼트 마커 인식 (Reddit shreddit-* 회귀)', () => {
  const fns = load(['parseMarkerString', 'validateAgainstMarkers']);
  const tree = fns.parseMarkerString('<faceplate-timeago0> <time1>1개월 전</time1> </faceplate-timeago0>');
  assert.ok(tree, '하이픈 태그 파싱 성공해야 함');
  assert.strictEqual(tree.children[0].kind, 'pair');
  assert.strictEqual(tree.children[0].tag, 'faceplate-timeago');
  assert.strictEqual(tree.children[0].num, 0);
  const markers = [{ kind: 'pair', el: {} }, { kind: 'pair', el: {} }];
  assert.strictEqual(fns.validateAgainstMarkers(tree, markers), true,
    '모델이 완벽히 에코해도 invalid로 떨어지던 회귀');
  const voidTree = fns.parseMarkerString('<shreddit-async-loader0/>');
  assert.strictEqual(voidTree.children[0].kind, 'void');
  assert.strictEqual(voidTree.children[0].tag, 'shreddit-async-loader');
});

test('stripMarkers: 하이픈 마커도 벗겨냄 — 마커뿐 유닛이 추출에서 버려지도록', () => {
  const { stripMarkers } = load(['stripMarkers']);
  assert.strictEqual(stripMarkers('<shreddit-async-loader0/>').trim(), '');
  assert.strictEqual(stripMarkers('<activate-feature0><button1/></activate-feature0>').trim(), '');
  assert.strictEqual(stripMarkers('<faceplate-timeago0>1개월 전</faceplate-timeago0>'), '1개월 전');
});

test('isAlreadyKorean: 타깃 언어(한국어) 유닛 스킵 판정 — 글자 중 한글 비율 30%', () => {
  const { isAlreadyKorean } = load(['isAlreadyKorean', 'countAllLetters', 'countUnicodeRange']);
  assert.strictEqual(isAlreadyKorean('1개월 전'), true, '짧아도 한글이면 스킵 (detectLanguage의 10자 가드와 다름)');
  assert.strictEqual(isAlreadyKorean('답글 달기'), true);
  assert.strictEqual(isAlreadyKorean('Lmstudio가 최고입니다.'), true, '라틴 용어 섞인 한국어 번역문 (재전송 누수 회귀)');
  assert.strictEqual(isAlreadyKorean('1 month ago'), false, '영어는 번역 대상');
  assert.strictEqual(isAlreadyKorean('I love 김치 so much'), false, '영문 속 한국어 단어는 번역 대상');
  assert.strictEqual(isAlreadyKorean('3日前'), false, '일본어/한자는 번역 대상');
  assert.strictEqual(isAlreadyKorean('•'), false, '글자 없는 유닛은 스킵 아님 (기존 동작 유지)');
  assert.strictEqual(isAlreadyKorean(''), false);
});

test('shouldSkipUnit: 글자 없음 + 한국어 두 규칙의 합성', () => {
  const { shouldSkipUnit } = load(['shouldSkipUnit', 'isAlreadyKorean', 'countAllLetters', 'countUnicodeRange']);
  assert.strictEqual(shouldSkipUnit('•'), true, '기호뿐 — 번역할 글자 없음');
  assert.strictEqual(shouldSkipUnit('3:42'), true, '숫자/구두점뿐');
  assert.strictEqual(shouldSkipUnit('$1,234'), true);
  assert.strictEqual(shouldSkipUnit('1개월 전'), true, '한국어 규칙 경유');
  assert.strictEqual(shouldSkipUnit('1 month ago'), false, '영어는 번역 대상');
  assert.strictEqual(shouldSkipUnit('42 km'), false, '글자가 하나라도 있으면 번역 대상');
  assert.strictEqual(shouldSkipUnit('3日前'), false, '한자는 글자로 집계 — 일본어 페이지 보호');
});

test('classifyElement: SVG 네임스페이스의 소문자 tagName도 제외/인라인 판정 (base64 폰트 노출 회귀)', () => {
  const { classifyElement } = load(['classifyElement'], tagSets());
  const svgStyle = makeEl('style', [makeText('url(data:font/woff;base64,AAAA)')]);
  svgStyle.tagName = 'style'; // SVG 네임스페이스 요소는 tagName이 소문자
  assert.strictEqual(classifyElement(svgStyle, () => 'block'), 'skip',
    '소문자 style도 제외 컨테이너로 스킵돼야 함');
  const svgA = makeEl('a', [makeText('link')]);
  svgA.tagName = 'a';
  assert.strictEqual(classifyElement(svgA, () => null), 'inline', '소문자 a도 태그 목록 폴백에서 인라인');
});

test('hasVisibleText: SVG 네임스페이스 소문자 style의 CSS는 보이는 텍스트가 아님', () => {
  const { hasVisibleText } = load(['hasVisibleText']);
  const style = makeEl('style', [makeText('url(data:font/woff;base64,AAAA)')]);
  style.tagName = 'style';
  const svg = makeEl('svg', [style]);
  svg.tagName = 'svg';
  assert.strictEqual(hasVisibleText(svg), false,
    'svg 안 style의 CSS가 보이는 텍스트로 집계되면 base64가 LLM에 노출됨');
});

test('태그 체크의 대소문자 정규화 배선 (문자열 수준)', () => {
  assert.ok(src.includes('PROTECTED_INLINE_TAGS.has(el.tagName.toUpperCase())'),
    'extractUnits의 isProtected가 SVG 소문자 tagName을 정규화해야 함');
});

test('shouldSkipUnit: 앵커드 형식 패턴 — URL/data URI/이메일/유저명/숫자단위/시간', () => {
  const { shouldSkipUnit } = load(['shouldSkipUnit', 'isAlreadyKorean', 'countAllLetters', 'countUnicodeRange']);
  assert.strictEqual(shouldSkipUnit('https://ollama.com/library'), true, 'URL만 있는 유닛');
  assert.strictEqual(shouldSkipUnit('url(data:application/x-font-woff;charset=utf-8;base64,d09GRgABAAAA'), true, 'base64 data URI (2차 방어)');
  assert.strictEqual(shouldSkipUnit('user@example.com'), true, '이메일');
  assert.strictEqual(shouldSkipUnit('@freia_pr_fr'), true, '@유저명');
  assert.strictEqual(shouldSkipUnit('42px'), true, '숫자+단위');
  assert.strictEqual(shouldSkipUnit('12:30'), true, '시간');
  assert.strictEqual(shouldSkipUnit('Check out https://ollama.com for details'), false,
    '문장 속 URL은 번역 대상 (앵커 덕분에 안전)');
  assert.strictEqual(shouldSkipUnit('1 month ago'), false);
});

test('extractUnits가 스킵 판정을 배선함 (문자열 수준)', () => {
  assert.ok(src.includes('shouldSkipUnit(plain)'),
    'extractUnits가 마커 벗긴 평문으로 스킵을 판정해야 함');
  const fnStart = src.indexOf('function extractUnits');
  const fnEnd = src.indexOf('\n}', fnStart);
  const body = src.slice(fnStart, fnEnd);
  assert.ok(body.includes('shouldSkipUnit'), '스킵 판정이 extractUnits 안에 있어야 함');
  assert.ok(body.indexOf('shouldSkipUnit') < body.indexOf('unitMap.set'),
    '스킵은 unitMap 등록 전이어야 함 (하류 전체가 혜택)');
});

test('hasVisibleText: script/style 서브트리는 보이는 텍스트가 아님', () => {
  const { hasVisibleText } = load(['hasVisibleText']);
  const loader = makeEl('faceplate-loader', [makeText(' '), makeEl('script', [makeText('SML.load(["x"]);')])]);
  assert.strictEqual(hasVisibleText(loader), false, 'script 안 JS는 보이는 텍스트가 아님');
  const span = makeEl('span', [makeText('Hello'), makeEl('script', [makeText('x')])]);
  assert.strictEqual(hasVisibleText(span), true, '보이는 텍스트가 하나라도 있으면 true');
  assert.strictEqual(hasVisibleText(makeEl('i', [])), false, '빈 요소');
  assert.strictEqual(hasVisibleText(makeEl('span', [makeEl('b', [makeText('deep')])])), true, '중첩 텍스트 인식');
});

test('serializeRun: script만 품은 인라인 요소는 void로 강등 — JS 미노출 (faceplate-loader 회귀)', () => {
  const fns = load(['serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL]);
  const loader = makeEl('faceplate-loader', [makeText(' '), makeEl('script', [makeText('SML.load(["B0gCrsHjsR"]);')])]);
  const { text, markers } = fns.serializeRun([{ kind: 'pair', el: loader }], () => false);
  assert.strictEqual(text, '<faceplate-loader0/>');
  assert.strictEqual(markers[0].kind, 'void');
  assert.ok(text.indexOf('SML.load') === -1, 'JS 코드는 LLM에 노출 금지');
});

test('serializeRun: 보이는 텍스트 있는 요소 안의 script 자식은 보내지 않는다', () => {
  const fns = load(['serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL]);
  const a = makeEl('a', [makeText('Hello '), makeEl('script', [makeText('evil();')])]);
  const { text, markers } = fns.serializeRun([{ kind: 'pair', el: a }], () => false);
  assert.strictEqual(text, '<a0>Hello </a0>');
  assert.strictEqual(markers.length, 1);
  assert.ok(text.indexOf('evil') === -1);
});

// ── 헬퍼: p 안의 run을 추출·직렬화해 unit 구성 (실제 extractUnits 흐름 축소판) ──

function buildUnit(fns, parent, isProtected) {
  const runs = fns.collectRuns(parent, makeCtx({ isProtected: isProtected || (() => false) }));
  const run = runs[0];
  const { text, markers } = fns.serializeRun(run, isProtected || (() => false));
  const nodes = run.map((item) => item.kind === 'text' ? item.node : item.el);
  return { nodes, markers, text };
}

function loadInjectFns(translatedNodes, unitUndoRecords) {
  return load(
    ['collectRuns', 'translatedPart', 'serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL, 'parseMarkerString',
     'validateAgainstMarkers', 'stripMarkers', 'buildNodesFromTree', 'markerPlace', 'liveNodes', 'markTranslated', 'injectUnit', 'siblingsText'],
    {
      isProtectedInline: () => false,
      console: silentConsole,
      translatedNodes,
      unitUndoRecords,
      document: { createTextNode: (t) => makeText(t) },
    }
  );
}

// ── 마커 줄이기 ──────────────────────────────────────────

function peeledUnit(fns, block) {
  const { host, items } = fns.peelRun(fns.childItems(block, () => false), null, () => false);
  const { text, markers } = fns.serializeRun(items, () => false);
  const nodes = items.map(fns.itemNode);
  return { nodes, markers, text: text.trim(), host, source: fns.siblingsText(nodes), lead: /^\s/.test(text), tail: /\s$/.test(text) };
}

function loadPeelFns(records = [], translatedNodes = new WeakSet()) {
  return load(
    ['serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL, 'parseMarkerString', 'validateAgainstMarkers',
     'stripMarkers', 'buildNodesFromTree', 'markerPlace', 'liveNodes', 'markTranslated', 'injectUnit', 'siblingsText', 'setChildrenOf',
     'hideUnitRecord', 'showUnitRecord', 'collectRuns', 'translatedPart'],
    { console: silentConsole, translatedNodes, unitUndoRecords: records, isProtectedInline: () => false,
      document: { createTextNode: (t) => makeText(t) } });
}

test('마커 줄이기: 글을 통째로 감싼 요소와 아이콘은 보내지 않고 그대로 둔다', () => {
  const records = [];
  const fns = loadPeelFns(records);
  const icon = makeEl('svg');
  const label = makeEl('span', [makeText('Comments ')]);
  const a = makeEl('a', [icon, label, makeEl('i')]);
  const p = makeEl('p', [makeText('\n '), a, makeText(' ')]);
  const unit = peeledUnit(fns, p);
  assert.strictEqual(unit.text, 'Comments');
  assert.strictEqual(fns.injectUnit(unit, '댓글', false), 'ok');
  assert.strictEqual(label.textContent, '댓글 ', '옆 글자와 붙지 않게 공백 유지');
  assert.strictEqual(a.childNodes[0], icon);
  assert.strictEqual(a.childNodes.length, 3);
  fns.hideUnitRecord(records[0]);
  assert.strictEqual(label.textContent, 'Comments ');
  fns.showUnitRecord(records[0]);
  assert.strictEqual(label.textContent, '댓글 ');
});

test('마커 줄이기: 겹겹이 싸인 요소는 마커 하나로 보내고, 겹친 구조는 지킨다', () => {
  const records = [];
  const fns = loadPeelFns(records);
  const inner = makeEl('span', [makeText('here')]);
  const icon = makeEl('svg');
  const a = makeEl('a', [inner, icon]);
  const p = makeEl('p', [makeText('Click '), a, makeText(' now')]);
  const unit = peeledUnit(fns, p);
  assert.strictEqual(unit.text, 'Click <a0>here</a0> now');
  assert.strictEqual(fns.injectUnit(unit, '지금 <a0>여기</a0>를 클릭', false), 'ok');
  assert.strictEqual(p.textContent, '지금 여기를 클릭');
  assert.strictEqual(inner.parentNode, a);
  assert.strictEqual(inner.textContent, '여기');
  assert.strictEqual(a.childNodes[1], icon);
  fns.hideUnitRecord(records[0]);
  assert.strictEqual(p.textContent, 'Click here now');
});

test('원문 ↔ 번역: 글 사이에 낀 주석 노드의 순서도 원래대로', () => {
  const records = [];
  const fns = loadPeelFns(records);
  const comment = Object.assign(makeText(''), { nodeType: 8 });
  const p = makeEl('p', [makeText('One '), comment, makeEl('b', [makeText('two')])]);
  const before = p.childNodes.slice();
  assert.strictEqual(fns.injectUnit(peeledUnit(fns, p), '하나 <b0>둘</b0>', false), 'ok');
  fns.hideUnitRecord(records[0]);
  assert.ok(before.every((n, i) => p.childNodes[i] === n));
});

test('마커 줄이기: 각주 번호는 자리만 표시하고, 숫자와 코드는 문장에 남긴다', () => {
  const fns = loadPeelFns();
  const note = () => makeEl('sup', [makeEl('a', [makeEl('span', [makeText('[')]), makeText('1'), makeEl('span', [makeText(']')])])]);
  const p = makeEl('p', [makeText('One.'), note(), makeText(' Two.'), note()]);
  assert.strictEqual(peeledUnit(fns, p).text, 'One.<sup0/> Two.');
  const count = makeEl('p', [makeEl('b', [makeText('3')]), makeText(' replies')]);
  assert.strictEqual(peeledUnit(fns, count).text, '<b0>3</b0> replies');
  const code = makeEl('code', [makeText('npm i')]);
  const isCode = (el) => el === code;
  const use = makeEl('p', [makeText('Use '), code]);
  assert.strictEqual(fns.peelRun(fns.childItems(use, isCode), null, isCode).items.length, 2, '어순이 바뀔 수 있어 남긴다');
  const link = { kind: 'pair', el: makeEl('a', [makeEl('b', [code])]) };
  assert.strictEqual(fns.serializeRun([link], isCode).text, '<a0/>', '코드만 감싼 링크는 하나로');
  const math = makeEl('p', [makeText('where n is '), makeEl('span', [makeEl('img', [], { alt: 'x^2' })])]);
  assert.strictEqual(peeledUnit(fns, math).text, 'where n is <span0/>');
});

test('마커 줄이기: 감싼 요소를 남겨도 번역한 글을 다시 번역하지 않고, 덧붙은 새 글만 고른다', () => {
  const translatedNodes = new WeakSet();
  const fns = loadPeelFns([], translatedNodes);
  const span = makeEl('span', [makeText('Hello '), makeEl('b', [makeText('you')])]);
  const p = makeEl('p', [span, makeEl('sup', [makeText('[2]')])]);
  assert.strictEqual(fns.injectUnit(peeledUnit(fns, p), '안녕 <b0>너</b0>', false), 'ok');
  assert.strictEqual(fns.translatedPart(p, (n) => translatedNodes.has(n)), 'all');
  const added = makeText(' More text');
  span.appendChild(added);
  const runs = fns.collectRuns(p, makeCtx({ isTranslated: (n) => translatedNodes.has(n) }));
  assert.ok(runs.some((run) => run.length === 1 && run[0].node === added));
  assert.ok(!runs.some((run) => run.some((item) => item.el === span)));
});

test('덧붙은 글: 번역해 넣은 요소 안에 사이트가 글을 더 붙이면 그 글만 고른다', () => {
  const translatedNodes = new WeakSet();
  const fns = loadPeelFns([], translatedNodes);
  const { hasNewText } = load(['hasNewText', 'hasVisibleText', 'countAllLetters', 'countUnicodeRange']);
  const span = makeEl('span', [makeText('Hello '), makeEl('b', [makeText('you')])]);
  const code = makeEl('code', [makeText('x')]);
  const p = makeEl('p', [span, makeText(' and '), code]);
  const isCode = (el) => el === code;
  const seen = new Set();
  const isTranslated = (n) => translatedNodes.has(n) || seen.has(n);
  const isNew = (n) => hasNewText(n, (x) => translatedNodes.has(x), isTranslated, isCode);
  const pick = () => fns.collectRuns(p, makeCtx({ isTranslated, hasNewText: isNew })).map((run) => run.map((i) => i.node || i.el));
  seen.add(span);
  assert.ok(!pick().flat().includes(span.childNodes[0]), '보내 둔 글은 다시 고르지 않는다');
  seen.clear();
  const { items } = fns.peelRun(fns.childItems(p, isCode), null, isCode);
  const unit = { nodes: items.map((i) => i.node || i.el), ...fns.serializeRun(items, isCode) };
  assert.strictEqual(fns.injectUnit(unit, unit.text.replace('Hello', '안녕').replace('you', '너').replace('and', '그리고'), false), 'ok');
  assert.strictEqual(pick().length, 0, '번역 직후에는 새 글이 없다');
  code.appendChild(makeText('more'));
  assert.strictEqual(pick().length, 0, '코드 안은 보지 않는다');
  const added = makeText('the rest of the comment');
  span.appendChild(added);
  assert.strictEqual(pick().length, 1);
  assert.strictEqual(pick()[0][0], added);
});

test('마커 줄이기: 기다리는 동안 사이트가 같은 글로 새로 그려도 적용하고, 다른 글이면 두지 않는다', () => {
  const fns = loadPeelFns();
  const span = makeEl('span', [makeText('Hello')]);
  const p = makeEl('p', [span]);
  const unit = peeledUnit(fns, p);
  const redraw = (text) => { span.childNodes[0].isConnected = false; span.textContent = text; };
  redraw('Hello');
  assert.strictEqual(fns.injectUnit(unit, '안녕', false), 'ok');
  assert.strictEqual(p.textContent, '안녕');
  redraw('Bye');
  assert.strictEqual(fns.injectUnit(unit, '안녕', false), 'gone');
});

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

test('injectUnit: 원문 그대로 돌아온 글은 번역한 글로 표시하지 않는다', () => {
  const records = [];
  const fns = loadInjectFns(new WeakSet(), records);
  const make = () => buildUnit(fns, makeEl('p', [makeText('Fetch '), makeEl('a', [makeText('API')])]));
  assert.strictEqual(fns.injectUnit(make(), 'Fetch  <a0>API</a0>', false), 'ok');
  assert.strictEqual(fns.injectUnit(make(), '가져오기 <a0>API</a0>', false), 'ok');
  assert.strictEqual(records.map((r) => r.texts.length).join(), '0,2');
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

test('새로 번역: 보이는 번역을 새것으로 바꾸고, 잘못된 응답이면 앞의 번역을 둔다', () => {
  const records = [];
  const fns = load(
    ['serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL, 'parseMarkerString', 'validateAgainstMarkers',
     'stripMarkers', 'buildNodesFromTree', 'markerPlace', 'liveNodes', 'markTranslated', 'injectUnit', 'replaceUnit', 'shownNodes', 'siblingsText',
     'setChildrenOf', 'hideUnitRecord', 'collectRuns', 'translatedPart'],
    { console: silentConsole, paragraphs: [], translatedNodes: new WeakSet(), unitUndoRecords: records, isProtectedInline: () => false,
      document: { createTextNode: (t) => makeText(t) } });
  const a = makeEl('a', [makeText('here')], { href: '/x' });
  const p = makeEl('p', [makeText('Click '), a, makeText(' now.')]);
  const unit = buildUnit(fns, p);
  fns.injectUnit(unit, '<a0>여기</a0>를 클릭.', false);
  assert.strictEqual(fns.replaceUnit(unit, '여기를 누르세요.'), 'kept', '링크가 빠진 응답');
  assert.strictEqual(p.textContent, '여기를 클릭.');
  assert.strictEqual(fns.replaceUnit(unit, '지금 <a0>이곳</a0>을 누르세요.'), 'ok');
  assert.strictEqual(p.textContent, '지금 이곳을 누르세요.');
  assert.ok(p.childNodes.includes(a), '링크 실체 유지');
  assert.strictEqual(fns.shownNodes(unit)[0], p.childNodes[0]);
  fns.hideUnitRecord(unit.record);
  assert.strictEqual(p.textContent, 'Click here now.', '원문 보기는 처음 원문으로');
});

test('문단만 원문 보기: 그 문단만 바뀌고, 다시 번역한 것이 자리를 잡으며, 원문은 새 글로 보이지 않는다', () => {
  const translatedNodes = new WeakSet();
  const sent = [], noop = () => {};
  const names = ['serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL, 'parseMarkerString', 'validateAgainstMarkers',
    'stripMarkers', 'buildNodesFromTree', 'markerPlace', 'liveNodes', 'markTranslated', 'injectUnit', 'replaceUnit', 'siblingsText',
    'setChildrenOf', 'hideUnitRecord', 'showUnitRecord', 'showRecords', 'collectRuns', 'translatedPart',
    'openParagraph', 'markOriginal', 'closeParagraph', 'cancelParagraph', 'retranslateParagraph', 'dropStrayMarkers', 'finishParagraph'];
  const env = {
    console: silentConsole, translatedNodes, isProtectedInline: () => false, document: { createTextNode: (t) => makeText(t) },
    withoutObserving: (f) => f(), changeSmoothly: (u, f) => f(), fadeInUnit: noop, paintParagraphs: noop, retintTranslated: noop,
    renderParagraphBar: (p) => { p.bar = { remove: noop }; }, auto: null, newRequestId: () => 'r1', passageAround: () => '',
    startTextJob: (job) => sent.push(job.text + '|' + job.previous), stopJobPing: noop, rememberTranslation: noop,
    sendToBackground: (m) => sent.push(m.action), showPageNotice: (t) => sent.push(t),
  };
  const keys = Object.keys(env);
  const fns = new Function(...keys, `let unitUndoRecords = [], paragraphs = [];
    ${names.map(extract).join('\n')}
    return { ${names.join(', ')}, open: () => paragraphs, records: () => unitUndoRecords };`)(...keys.map((k) => env[k]));
  const make = (word) => {
    const el = makeEl('p', [makeText('Click '), makeEl('a', [makeText(word)], { href: '/x' }), makeText(' now.')]);
    const unit = buildUnit(fns, el);
    unit.block = el;
    fns.injectUnit(unit, `<a0>${word}-번역</a0>를 클릭.`, false);
    return el;
  };
  const p = make('here'), other = make('there');
  fns.openParagraph(p);
  assert.strictEqual(p.textContent + other.textContent, 'Click here now.there-번역를 클릭.');
  assert.ok(translatedNodes.has(p.childNodes[0]) && translatedNodes.has(p.childNodes[1].childNodes[0]), '자동 번역이 다시 집지 않는다');
  const open = fns.open()[0], original = p.childNodes[0];
  fns.retranslateParagraph(open);
  assert.strictEqual(sent.pop(), 'Click <a0>here</a0> now.|here-번역를 클릭.');
  fns.finishParagraph(open, '링크가 빠진 답', undefined);
  assert.strictEqual(p.textContent + open.error, 'Click here now.다시 번역하지 못했습니다', '틀린 답이면 원문 그대로');
  fns.finishParagraph(open, '<k0>지금</k0> <a0>여기</a0>를 누르세요.', undefined);
  assert.strictEqual(p.textContent, '지금 여기를 누르세요.');
  assert.strictEqual(sent.join() + fns.open().length + fns.records().length, 'save-translation02');
  assert.ok(!translatedNodes.has(original), '원문 표시를 걷는다');
  fns.openParagraph(p);
  fns.closeParagraph(fns.open()[0]);
  assert.strictEqual(p.textContent, '지금 여기를 누르세요.');
});

test('원문 ↔ 번역: 원본 노드 실체가 원래 순서로 돌아오고, 다시 번역으로 바꿀 수 있다', () => {
  const translatedNodes = new WeakSet();
  const records = [];
  const fns = load(
    ['collectRuns', 'translatedPart', 'serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL, 'parseMarkerString',
     'validateAgainstMarkers', 'stripMarkers', 'buildNodesFromTree', 'markerPlace', 'liveNodes', 'markTranslated', 'injectUnit', 'siblingsText', 'setChildrenOf', 'hideUnitRecord', 'showUnitRecord'],
    {
      console: silentConsole,
      translatedNodes,
      unitUndoRecords: records,
      isProtectedInline: () => false,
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

  fns.hideUnitRecord(records[0]);
  assert.strictEqual(p.childNodes.length, 3);
  assert.strictEqual(p.childNodes[0], t1, '원본 텍스트 노드 실체 복귀');
  assert.strictEqual(p.childNodes[1], a);
  assert.strictEqual(a.textContent, 'here', '재사용된 요소 내부도 원본 복원');
  assert.strictEqual(p.textContent, 'Click here now.');
  fns.hideUnitRecord(records[0]);
  assert.strictEqual(p.textContent, 'Click here now.', '두 번 숨겨도 그대로');

  assert.strictEqual(fns.showUnitRecord(records[0]), true);
  assert.strictEqual(p.textContent, '여기를 지금 클릭.');
  assert.strictEqual(p.childNodes[0], a, '번역에서도 원본 요소 실체를 재사용');

  fns.hideUnitRecord(records[0]);
  t1.textContent = 'New text ';
  assert.strictEqual(fns.showUnitRecord(records[0]), false, '원문이 바뀌었으면 낡은 번역으로 덮지 않음');
  assert.strictEqual(p.textContent, 'New text here now.');
  assert.ok(!translatedNodes.has(a), '다시 번역할 수 있는 글로');
});

test('원문 ↔ 번역: 원본과 다른 중첩으로 재배치된 번역도 양방향으로 요소가 고아가 되지 않음', () => {
  // 회귀 테스트: buildNodesFromTree가 스냅샷을 지연 촬영하면, 번역이 마커 검증은
  // 통과하면서도 원래 <a> 밑에 있던 <b>를 <i> 밑으로 옮겨버릴 경우 <a>의 스냅샷이
  // (이미 <b>가 빠져나간 뒤) 늦게 찍혀서 undo 후 <b>가 DOM에서 통째로 사라짐
  const translatedNodes = new WeakSet();
  const records = [];
  const fns = load(
    ['collectRuns', 'translatedPart', 'serializeRun', 'normalizeWhitespace', 'hasVisibleText', ...PEEL, 'parseMarkerString',
     'validateAgainstMarkers', 'stripMarkers', 'buildNodesFromTree', 'markerPlace', 'liveNodes', 'markTranslated', 'injectUnit', 'siblingsText', 'setChildrenOf', 'hideUnitRecord', 'showUnitRecord'],
    {
      console: silentConsole,
      translatedNodes,
      unitUndoRecords: records,
      isProtectedInline: () => false,
      unitMap: new Map(),
      document: { createTextNode: (t) => makeText(t) },
    }
  );
  // 원본: <p>foo <a>bar <b>baz</b></a> <i>qux</i> end</p> → a=marker0, b=marker1, i=marker2
  const b = makeEl('b', [makeText('baz')]);
  const a = makeEl('a', [makeText('bar '), b]);
  const i = makeEl('i', [makeText('qux')]);
  const fooText = makeText('foo ');
  const spaceText = makeText(' ');
  const endText = makeText(' end');
  const p = makeEl('p', [fooText, a, spaceText, i, endText]);
  const unit = buildUnit(fns, p);

  // 번역: b(marker1)를 a(marker0) 밑이 아니라 i(marker2) 밑에 중첩 — 마커는 정확히 1회씩이라 검증은 통과
  const status = fns.injectUnit(unit, 'foo <i2>qux <b1>바즈</b1></i2> <a0>바</a0> end', false);
  assert.strictEqual(status, 'ok', '마커 번호는 모두 1회씩 등장하므로 검증은 통과함');

  fns.hideUnitRecord(records[0]);

  assert.strictEqual(p.childNodes.length, 5, '원본 최상위 노드 5개 전부 복원');
  assert.strictEqual(p.childNodes[0], fooText);
  assert.strictEqual(p.childNodes[1], a);
  assert.strictEqual(p.childNodes[2], spaceText);
  assert.strictEqual(p.childNodes[3], i);
  assert.strictEqual(p.childNodes[4], endText);
  assert.strictEqual(a.textContent, 'bar baz', '<a> 내부 <b>가 원래대로 복원됨');
  assert.strictEqual(b.parentNode, a, '<b> 요소가 고아가 되지 않고 원래 부모(a)로 복귀');
  assert.strictEqual(i.textContent, 'qux', '<i> 내부는 원래 텍스트만 남음');
  assert.strictEqual(p.textContent, 'foo bar baz qux end', 'p 전체 텍스트 완전 복원');

  fns.showUnitRecord(records[0]);
  assert.strictEqual(p.textContent, 'foo qux 바즈 바 end');
  assert.strictEqual(b.parentNode, i);
});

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

test('fadeInUnit: 글을 혼자 감싼 요소만 움직이고, 다른 글이 섞여 있으면 바뀐 요소만', () => {
  const run = (others, reduce) => {
    const moved = [];
    const node = (name, type, text) => ({ nodeType: type, textContent: text, animate: () => moved.push(name) });
    const inserted = [node('글자', 3, '번역'), node('링크', 1, '링크')];
    const parent = { childNodes: [...inserted, ...others], animate: () => moved.push('부모') };
    load(['fadeInUnit'], { window: { matchMedia: () => ({ matches: !!reduce }) } })
      .fadeInUnit({ parent, insertedNodes: inserted });
    return moved.join();
  };
  assert.strictEqual(run([{ textContent: ' \n' }]), '부모');
  assert.strictEqual(run([{ textContent: '다른 글' }]), '링크');
  assert.strictEqual(run([], true), '', '동작 줄이기를 켠 사용자');
});

test('readingRank: 보이는 본문 먼저, 메뉴와 접힌 글은 나중에', () => {
  const { readingRank } = load(['readingRank']);
  const view = { width: 1000, height: 800 };
  const box = (top, left = 0) => ({ top, bottom: top + 20, left, right: left + 100, width: 100, height: 20 });
  const rank = (b, aside) => readingRank(b, view, !!aside);
  const order = [rank(box(100)), rank(box(100), true), rank(box(900)), rank(box(-50)), rank(box(900), true), rank(null)];
  assert.strictEqual(order.join(), '0,1,2,3,4,5');
  assert.strictEqual(rank(box(100, 1200)), 2, '옆으로 밀려나 안 보이는 글');
  assert.strictEqual(rank({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }), 5);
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
  assert.ok(src.includes('function extractUnits(root = document.body') && src.includes('collectRuns(root'), 'extractUnits는 기본으로 body 전체에 collectRuns를 적용');
  assert.ok(src.includes('splitOversizedTextItems('), 'extractUnits가 과대 텍스트 분할을 거침');
  assert.ok(src.includes('cutRun('), 'extractUnits가 절단을 거침');
});

// ── 질문하기: 원문과 번역 함께 읽기 ─────────────────────

function loadReader(records, originalMap = new Map(), translatedNodes = new WeakSet()) {
  return load(['translatedTexts', 'recordText', 'isUnreadable', 'readableText', 'selectionPair'], {
    unitUndoRecords: records, originalMap, translatedNodes, IMAGE_MARK: '[IMAGE]', SELECTION_MAX_CHARS: 5000,
    CHAT_SKIP_TAGS: new Set(['SCRIPT', 'BUTTON']), isNodeSelected: (range, n) => range.picked.includes(n),
    getComputedStyle: (el) => ({ display: STUB_INLINE.has(el.tagName) ? 'inline' : 'block', visibility: 'visible' }),
  });
}

test('질문하기: 원문을 보든 번역을 보든 원문 줄 아래에 번역을 붙여 읽는다', () => {
  const records = [];
  const fns = loadPeelFns(records);
  const p = makeEl('p', [makeText('Click '), makeEl('a', [makeEl('b', [makeText('here')])]), makeText(' now')]);
  const root = makeEl('div', [p, makeEl('p', [makeText('GitHub')])]);
  assert.strictEqual(fns.injectUnit(peeledUnit(fns, p), '지금 <a0>여기</a0>를 클릭', false), 'ok');
  const { readableText } = loadReader(records);
  const check = (shown) => {
    assert.strictEqual(readableText(root), `${shown}\n\nGitHub`);
    assert.strictEqual(readableText(root, { side: 'both' }), 'Click here now\n→ 지금 여기를 클릭\n\nGitHub');
    assert.strictEqual(readableText(root, { side: 'original' }), 'Click here now\n\nGitHub');
  };
  check('지금 여기를 클릭');
  fns.hideUnitRecord(records[0]);
  check('Click here now');
  fns.showUnitRecord(records[0]);
  check('지금 여기를 클릭');
});

test('질문하기: 서식 복구를 거친 글도 양쪽을 읽고, 번역하지 못한 글은 한 번만', () => {
  const done = makeText('안녕');
  const failed = makeText('Bye');
  const map = new Map([['a', { node: done, originalText: 'Hello' }], ['b', { node: failed, originalText: 'Bye' }]]);
  const { readableText } = loadReader([], map, new WeakSet([done]));
  const root = makeEl('div', [makeEl('p', [done]), makeEl('p', [failed])]);
  assert.strictEqual(readableText(root, { side: 'both' }), 'Hello\n→ 안녕\n\nBye');
});

test('질문하기: 선택한 글이 걸친 문단의 짝을 읽는 순서로 붙인다', () => {
  const records = [];
  const fns = loadPeelFns(records);
  const ps = ['One', 'Two', 'Three'].map((t) => makeEl('p', [makeText(t)]));
  [1, 0, 2].forEach((i) => fns.injectUnit(peeledUnit(fns, ps[i]), ['하나', '둘', '셋'][i], false)); // 번역된 순서는 다르다
  const shown = ps.map((p) => p.childNodes[0]);
  shown.forEach((n, i) => { n.compareDocumentPosition = (other) => (shown.indexOf(other) > i ? 4 : 2); });
  const { selectionPair } = loadReader(records);
  assert.strictEqual(selectionPair({ picked: shown.slice(0, 2) }), 'One\nTwo');
  assert.strictEqual(selectionPair({ picked: [] }), '', '번역하지 않은 글');
  assert.strictEqual(selectionPair({ picked: shown, collapsed: true }), '', '페이지가 바뀌어 자리를 잃은 선택');
  fns.hideUnitRecord(records[2]);
  assert.strictEqual(selectionPair({ picked: ps[2].childNodes }), '셋', '원문을 골랐으면 번역');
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
