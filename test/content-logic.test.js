/**
 * content.js 순수 로직 테스트 (긴 텍스트 분할 → 재조립 → Undo)
 *
 * 실행 (repo 루트에서):
 *   osascript -l JavaScript test/content-logic.test.js   ← macOS 내장 JavaScriptCore (Safari와 동일 엔진)
 *   node test/content-logic.test.js                      ← node가 설치돼 있다면 이것도 가능
 *
 * content.js는 브라우저 전용(content script)이라 require 불가 —
 * 소스에서 함수를 텍스트로 추출해 스텁(chrome/Node/console)과 함께 평가한다.
 * 함수 추출은 "function <이름>(...)"부터 컬럼 0의 "}"까지를 잘라내는 방식이므로,
 * content.js의 함수들은 최상위 선언 + 닫는 중괄호가 줄 맨 앞이어야 한다 (현재 컨벤션 그대로).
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
const NodeStub = { TEXT_NODE: 3 };
const chromeStub = { storage: { local: { remove() {} } } };

function makeFakeTextNode(text) {
  return {
    nodeType: 3,
    isConnected: true,
    textContent: text,
    parentElement: { dataset: {} },
  };
}

// ── 테스트 러너 ──────────────────────────────────────────

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ── splitLongText: 무손실 분할 (round-trip) ──────────────

const MAX = 1500;

test('splitLongText: 문단(\\n) 경계 분할 후 join하면 원문과 일치', () => {
  const { splitLongText } = load(['splitLongText']);
  const text = 'A'.repeat(900) + '\n\n' + 'B'.repeat(900) + '\n' + 'C'.repeat(400);
  const parts = splitLongText(text, MAX);
  assert.ok(parts.length > 1, '분할이 일어나야 함');
  assert.strictEqual(parts.join(''), text, '조각을 이어붙이면 원문이 복원돼야 함');
});

test('splitLongText: 공백 위치 강제 분할도 무손실이어야 함 (단어 사이 공백 유실 금지)', () => {
  const { splitLongText } = load(['splitLongText']);
  const text = ('word '.repeat(800)).trim(); // 3999자, 줄바꿈 없음 → 공백 위치에서 강제 분할
  const parts = splitLongText(text, MAX);
  assert.ok(parts.length > 1, '분할이 일어나야 함');
  assert.strictEqual(parts.join(''), text, '강제 분할 시에도 공백이 유실되면 안 됨');
});

test('splitLongText: 공백 없는 초장문도 무손실 + 조각 크기 상한', () => {
  const { splitLongText } = load(['splitLongText']);
  const text = 'X'.repeat(3200);
  const parts = splitLongText(text, MAX);
  assert.strictEqual(parts.join(''), text);
  for (const p of parts) {
    assert.ok(p.length <= MAX + 1, `조각이 너무 큼: ${p.length}자`);
  }
});

// ── injectTranslations: 노드별 폴백 주입 ─────────────────

test('injectTranslations: 분할 없는 일반 노드는 textContent가 번역으로 교체됨', () => {
  const originalMap = new Map();
  const translatedNodes = new WeakSet();
  const fns = load(
    ['keepEdgeSpaces', 'injectTranslations'],
    { console: silentConsole, Node: NodeStub, originalMap, translatedNodes }
  );

  const node = makeFakeTextNode('Hello');
  originalMap.set('n1', { node, originalText: 'Hello' });
  fns.injectTranslations([{ id: 'n1', translation: '안녕' }]);
  assert.strictEqual(node.textContent, '안녕');
});

// ── 노드별 폴백 경로의 원문 ↔ 번역 전환 ─────────────────

test('원문 ↔ 번역: 노드별로 번역한 글도 원문으로 돌아가고 다시 번역으로 바뀐다', () => {
  const originalMap = new Map();
  const translatedNodes = new WeakSet();
  const fns = load(
    ['keepEdgeSpaces', 'injectTranslations', 'hideNodeTranslations', 'showNodeTranslations'],
    { console: silentConsole, Node: NodeStub, originalMap, translatedNodes }
  );
  const fullText = ' Hello ';
  const node = makeFakeTextNode(fullText);
  originalMap.set('n1', { node, originalText: fullText });
  fns.injectTranslations([{ id: 'n1', translation: '안녕' }]);
  const translated = node.textContent;
  assert.strictEqual(translated, ' 안녕 ');

  fns.hideNodeTranslations();
  assert.strictEqual(node.textContent, fullText);
  fns.showNodeTranslations();
  assert.strictEqual(node.textContent, translated);

  fns.hideNodeTranslations();
  node.textContent = 'site changed this';
  fns.showNodeTranslations();
  assert.strictEqual(node.textContent, 'site changed this', '사이트가 바꾼 글을 낡은 번역으로 덮지 않음');
  assert.ok(!translatedNodes.has(node), '다시 번역 대상');
});

test('원문 ↔ 번역: 번역하지 못한 노드는 건드리지 않는다', () => {
  const node = makeFakeTextNode('Hello');
  const originalMap = new Map([['n1', { node, originalText: 'OLD' }]]);
  const fns = load(['hideNodeTranslations', 'showNodeTranslations'], { originalMap, translatedNodes: new WeakSet() });
  fns.hideNodeTranslations();
  assert.strictEqual(node.textContent, 'Hello');
});

// ── 단축키 ───────────────────────────────────────────────

function pressKey(over, settings = { shortcutTranslate: 'Alt+KeyA', shortcutToggle: 'Alt+KeyZ' }, autoBusy = false, manualRunning = false, showingOriginal = false) {
  const box = { sent: [], toggled: 0, prevented: false };
  const fns = load(['shortcutFromEvent', 'isTypingTarget', 'onShortcutKey', 'isChatHost'], {
    settings, CHAT_HOST_ID: 'lm-chat', manualRunning, pageButtonPending: null,
    showingOriginal, hasTranslation: () => true, switchView: (original) => box.sent.push(original ? 'original' : 'translation'),
    cancelManual: () => box.sent.push('cancel'),
    toggleView: () => { box.toggled++; },
    startManual: () => box.sent.push('toggle-translate'),
    isAutoBusy: () => autoBusy, cancelAuto: () => box.sent.push('cancel-auto'),
  });
  fns.onShortcutKey({ isTrusted: true, altKey: true, code: 'KeyA', target: 'BODY',
    composedPath: () => [{ tagName: typeof over.target === 'string' ? over.target : 'BODY', isContentEditable: !!over.editable }],
    preventDefault: () => { box.prevented = true; }, stopImmediatePropagation() {}, ...over });
  return box;
}

test('단축키: 설정한 키만 받고, 받은 키는 페이지로 넘기지 않는다', () => {
  const a = pressKey({ key: 'ㅁ' });
  assert.strictEqual(a.sent.join(), 'toggle-translate', '한글 입력 상태에서도 키 위치로 인식');
  assert.ok(a.prevented);
  assert.strictEqual(pressKey({ code: 'KeyZ' }).toggled, 1);
  assert.strictEqual(pressKey({}, undefined, true).sent.join(), 'cancel-auto', '자동 번역 중이면 버튼과 똑같이 끈다');
  assert.strictEqual(pressKey({}, undefined, false, true).sent.join(), 'cancel', '번역 중이면 바로 취소');
  assert.strictEqual(pressKey({}, undefined, false, false, true).sent.join(), 'translation', '원문을 보는 중이면 버튼과 똑같이 번역으로 돌아간다');
  assert.strictEqual(pressKey({ target: { id: 'lm-chat' } }).sent.length, 0, '질문을 쓰는 중에는 번역하지 않는다');
  const other = pressKey({ shiftKey: true });
  assert.ok(other.sent.length === 0 && !other.prevented, '조합이 다르면 무시');
  assert.strictEqual(pressKey({}, { shortcutTranslate: '', shortcutToggle: '' }).sent.length, 0, '끈 단축키');
});

test('단축키: 글을 쓰는 중, 꾹 누름, 페이지가 만든 가짜 입력은 무시한다', () => {
  for (const over of [{ target: 'INPUT' }, { target: 'textarea' }, { editable: true }, { repeat: true }, { isTrusted: false }]) {
    const r = pressKey(over);
    assert.ok(r.sent.length === 0 && !r.prevented, JSON.stringify(over));
  }
});

// ── 재번역 방지: WeakSet 기반 노드 실체 기록 ─────────────

test('injectTranslations: 원문 앞뒤 공백을 지켜 옆의 링크와 붙지 않게 함', () => {
  const originalMap = new Map();
  const nodes = ['The ', 'Moon', '\n  pulls on the ocean'].map((textContent) => ({ textContent, isConnected: true, nodeType: 3 }));
  nodes.forEach((node, i) => originalMap.set(`n${i}`, { node, originalText: node.textContent }));
  const fns = load(
    ['keepEdgeSpaces', 'injectTranslations'],
    { originalMap, translatedNodes: new WeakSet(), console: { log() {}, warn() {}, error() {} } },
  );
  fns.injectTranslations(['그', '달', ' 바다를 끌어당긴다 '].map((translation, i) => ({ id: `n${i}`, translation })));
  assert.strictEqual(nodes.map((n) => n.textContent).join('|'), '그 |달|\n  바다를 끌어당긴다');
});

test('injectTranslations: 번역된 노드는 translatedNodes(WeakSet)에 기록되고 DOM에는 흔적을 남기지 않음', () => {
  const originalMap = new Map();
  const translatedNodes = new WeakSet();
  const fns = load(
    ['keepEdgeSpaces', 'injectTranslations'],
    { console: silentConsole, Node: NodeStub, originalMap, translatedNodes }
  );

  const node = makeFakeTextNode('Hello');
  originalMap.set('n1', { node, originalText: 'Hello' });
  fns.injectTranslations([{ id: 'n1', translation: '안녕' }]);

  assert.ok(translatedNodes.has(node), '번역된 노드가 WeakSet에 기록돼야 함');
  assert.strictEqual(Object.keys(node.parentElement.dataset).length, 0,
    'DOM(dataset)에는 흔적을 남기지 않아야 함 — 페이지 프레임워크와의 충돌·좀비 플래그 방지');
});

test('번역한 글 표시: 번역한 글만 칠하고, 원문을 보거나 끄면 지운다', () => {
  const env = {
    settings: { highlightTranslated: true }, highlights: new Map(), translatedNodes: new Set(),
    unitUndoRecords: [], originalMap: new Map(),
    Highlight: class { constructor() { this.nodes = []; } add(r) { this.nodes.push(r.startContainer); } },
    StaticRange: class { constructor(o) { Object.assign(this, o); } },
  };
  const node = (data, color = 'rgb(20, 20, 20)', isConnected = true) => ({ data, length: data.length, isConnected, parentNode: { color } });
  const plain = node('번역'), dark = node('어두운 화면', 'rgba(230, 230, 240, 0.9)');
  env.unitUndoRecords.push({ texts: [plain, node(' '), node('떨어진 글', undefined, false)] }, { texts: [dark] });
  const legacy = node('노드별'), untouched = node('원문');
  env.translatedNodes.add(legacy);
  env.originalMap.set('a', { node: legacy }).set('b', { node: untouched });
  const paint = (showingOriginal) => {
    load(['retintTranslated', 'tintTranslated', 'isLightColor'], {
      ...env, showingOriginal, CSS: { highlights: env.highlights }, canUnderline: () => true, applyTintColor() {}, getComputedStyle: (el) => el,
    }).retintTranslated();
    return Array.from(env.highlights, ([name, h]) => name + ':' + h.nodes.map((n) => n.data).join()).join(' ');
  };
  assert.strictEqual(paint(false), 'lm-translated:번역,노드별 lm-translated-dark:어두운 화면');
  assert.strictEqual(paint(true), '');
  paint(false);
  env.settings.highlightTranslated = false;
  assert.strictEqual(paint(false), '');
});

test('높이도 부드럽게: 보이는 글 블록만 옛 높이에서 새 높이로, 도는 중이면 이어서 움직인다', () => {
  const played = [];
  let grow = 0;
  const block = (name, top, display = 'block', children = []) => {
    const el = { name, display, children, isConnected: true, base: 60, held: null };
    el.getBoundingClientRect = () => ({ top, height: el.held === null ? el.base + grow : el.held });
    el.animate = ([from, to]) => { played.push(`${name}:${from.height}>${to.height}`); el.held = 70; return { cancel: () => { el.held = null; } }; };
    return el;
  };
  const p = block('p', 100);
  const units = [p, p, block('above', -20), block('below', 900), block('td', 100, 'table-cell'), block('card', 100, 'block', [{ display: 'flex' }]),
    block('li', 200, 'list-item', [{ display: 'inline-block' }])].map((b) => ({ block: b }));
  const settings = {}, heightAnimations = new Map();
  const { changeSmoothly } = load(['changeSmoothly', 'smoothBlocks', 'isSmoothBlock'], {
    settings, heightAnimations, SWITCH_MS: 1, prefersStill: () => false, window: { innerHeight: 800 }, getComputedStyle: (el) => el,
  });
  const change = () => { grow += 30; };
  changeSmoothly(units, change);
  assert.strictEqual(played.join(' '), 'p:60px>90px li:60px>90px');
  played.length = 0;
  changeSmoothly(units.slice(0, 1), change);
  assert.strictEqual(played.join(), 'p:70px>120px', '움직이는 중이던 높이에서 이어진다');
  played.length = 0;
  settings.smoothHeight = false;
  changeSmoothly(units, change);
  assert.strictEqual(played.join(), '');
  assert.strictEqual(grow, 90, '꺼도 바뀌기는 한다');
});

test('전환 효과: 화면이 그려지지 않아도 한 번은 바뀌고, 끄면 바로 바뀐다', () => {
  const run = (effect, { hidden = false, supported = true } = {}) => {
    let changes = 0, start, late;
    const idle = { catch() {}, then: () => idle };
    const { playSwitch } = load(['playSwitch'], {
      settings: { switchEffect: effect }, prefersStill: () => false, setTimeout: (fn) => { late = fn; },
      document: { hidden, startViewTransition: supported && ((fn) => { start = fn; return { ready: idle, finished: idle, updateCallbackDone: idle, skipTransition() {} }; }) },
    });
    playSwitch(() => { changes++; });
    const now = changes;
    if (late) { late(); start(); }
    return now + '/' + changes;
  };
  assert.strictEqual(run('fade'), '0/1');
  assert.strictEqual(run('wave'), '0/1');
  assert.strictEqual(run('none'), '1/1');
  assert.strictEqual(run('fade', { hidden: true }), '1/1');
  assert.strictEqual(run('fade', { supported: false }), '1/1', '지원하지 않는 Safari');
});

// ── 실행 ─────────────────────────────────────────────────

// ── keepalive 동기 코어 (iOS 이식 1단계) ────────────────
//
// createKeepalive를 콜백 동기 코어로 짠 이유가 여기 있다 — 이 하니스는
// 프로미스·타이머를 못 돌리므로, 타이머 수명 관리를 주입 가능한 형태로
// 분리해야 검증된다 (llmSemaphore와 같은 설계 이유).

function fakeTimers() {
  const t = {
    nextHandle: 1,
    active: new Map(), // handle → { fn, ms }
    cleared: [],
    setInterval(fn, ms) {
      const h = t.nextHandle++;
      t.active.set(h, { fn, ms });
      return h;
    },
    clearInterval(h) {
      t.cleared.push(h);
      t.active.delete(h);
    },
    fire(h) { t.active.get(h).fn(); },
  };
  return t;
}

test('createKeepalive: start가 핑 타이머를 걸고, 핑에 requestId가 실린다', () => {
  const { createKeepalive } = load(['createKeepalive']);
  const timers = fakeTimers();
  const sent = [];
  const ka = createKeepalive('req_1', {
    send: (msg) => sent.push(msg),
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    intervalMs: 10000,
  });

  assert.strictEqual(ka.isRunning(), false, '시작 전엔 안 돌아야 함');
  ka.start();
  assert.strictEqual(ka.isRunning(), true);
  assert.strictEqual(timers.active.size, 1);
  assert.strictEqual([...timers.active.values()][0].ms, 10000);

  timers.fire([...timers.active.keys()][0]);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].action, 'keepalive');
  assert.strictEqual(sent[0].requestId, 'req_1',
    'requestId가 없으면 background가 어느 요청이 살아있는지 못 가림');
});

test('createKeepalive: stop이 타이머를 해제한다 (핑 누수 방지)', () => {
  const { createKeepalive } = load(['createKeepalive']);
  const timers = fakeTimers();
  const ka = createKeepalive('req_1', {
    send() {}, setInterval: timers.setInterval, clearInterval: timers.clearInterval, intervalMs: 10000,
  });
  ka.start();
  const handle = [...timers.active.keys()][0];
  ka.stop();
  assert.strictEqual(timers.cleared[0], handle);
  assert.strictEqual(timers.active.size, 0);
  assert.strictEqual(ka.isRunning(), false);
});

test('createKeepalive: 중복 start는 타이머를 하나만 유지', () => {
  const { createKeepalive } = load(['createKeepalive']);
  const timers = fakeTimers();
  const ka = createKeepalive('req_1', {
    send() {}, setInterval: timers.setInterval, clearInterval: timers.clearInterval, intervalMs: 10000,
  });
  ka.start();
  ka.start();
  assert.strictEqual(timers.active.size, 1, '두 번 걸리면 하나는 영원히 안 꺼진다');
});

test('createKeepalive: 중복 stop은 남의 핸들을 건드리지 않는다', () => {
  const { createKeepalive } = load(['createKeepalive']);
  const timers = fakeTimers();
  const mk = (id) => createKeepalive(id, {
    send() {}, setInterval: timers.setInterval, clearInterval: timers.clearInterval, intervalMs: 10000,
  });
  const a = mk('a');
  a.start();
  a.stop();
  const b = mk('b');
  b.start();
  a.stop(); // 이미 멈춘 걸 또 멈춤
  assert.strictEqual(timers.active.size, 1, 'b의 타이머가 살아있어야 함');
  assert.strictEqual(timers.cleared.length, 1, '이중 정지가 남의 핸들을 해제하면 안 됨');
});

test('배선: keepalive 간격이 background 유휴 수명의 절반 이하', () => {
  const m = src.match(/const KEEPALIVE_INTERVAL_MS = (\d+)/);
  assert.ok(m, 'KEEPALIVE_INTERVAL_MS 상수가 있어야 함');
  assert.ok(Number(m[1]) <= 12500,
    `실측 유휴 수명 하한 25초의 절반(12.5초) 이하여야 함 — 현재 ${m[1]}ms`);
});

// ── 세션 지속 keepalive (iOS 이식 2단계) ────────────────

test('배선: showProgress/hideProgress가 세션 핑을 켜고 끈다', () => {
  const handler = src.slice(src.indexOf("case 'showProgress'"), src.indexOf("case 'auto-arm'"));
  assert.ok(handler.includes('startSessionKeepalive()'),
    'showProgress에서 안 켜면 background가 세션 도중 유휴로 죽는다');
  assert.ok(handler.includes('endManual(') && extract('endManual').includes('stopSessionKeepalive()'),
    'hideProgress에서 안 끄면 핑이 세션 후에도 계속 돈다');
});

// 부분 적용(streaming injection)으로 inject-units는 한 세션에 여러 번 온다 —
// 여기서 표시기를 내리면 첫 그룹이 적용되는 순간 진행률이 사라진다
test('배선: inject-units는 표시기를 내리지 않는다 (부분 적용으로 여러 번 온다)', () => {
  const handler = src.slice(src.indexOf("case 'inject-units'"), src.indexOf("case 'extract-fallback-nodes'"));
  assert.ok(handler.includes('sendResponse(statuses)'), 'inject-units 핸들러를 찾았는지 확인');
  assert.ok(!/^\s*hideProgressBar\(\);/m.test(handler),
    'inject-units에서 표시기를 내리면 부분 적용 중간에 진행률이 사라진다 — hideProgress가 내린다');
});

test('startSessionKeepalive: 중복 시작해도 타이머는 하나', () => {
  assert.ok(/function startSessionKeepalive\(\)[\s\S]*?if \(sessionKeepalive\) return;/.test(src),
    '중복 시작 방어가 없으면 재번역 때 핑이 두 벌 돈다');
});

function sessionEnv(env) {
  const did = [], later = [], listeners = [];
  const fns = load(['pingSession', 'onSessionPing', 'onSessionLost'], {
    SESSION_MAX_MISSES: 6, sessionKeepalive: 'run', sessionMisses: 0, manualRunning: true, auto: null,
    sendSessionPing: () => ({ then() { did.push('sent'); } }),
    setTimeout: (fn) => later.push(fn), endManual: (keep, unfinished) => did.push(`end ${unfinished}`),
    offerContinue: (text) => did.push(text), finishAutoBatch: (batch, r) => did.push(`auto ${r.ok}`), stopSessionKeepalive: () => did.push('stop'),
    document: { hidden: false, addEventListener: (type, fn) => listeners.push(fn), removeEventListener: () => { listeners.length = 0; } }, ...env,
  });
  return { ...fns, did, later, listeners };
}

test('번역 도중 background가 꺼졌으면 계속 기다리지 않고 이어서 번역을 보여준다', () => {
  const lost = sessionEnv();
  lost.onSessionPing('run', { ok: true, busy: false });
  assert.strictEqual(lost.did.join(), '', '끝났다는 소식이 뒤따라올 수 있어 잠깐 기다린다');
  lost.later[0]();
  assert.strictEqual(lost.did.join(), 'end true,번역이 중간에 끊겼습니다.');

  const fine = sessionEnv();
  fine.onSessionPing('run', { ok: true, busy: true });
  fine.onSessionPing('run', { ok: true });
  fine.onSessionPing('run', undefined);
  fine.onSessionPing('앞의 번역', { busy: false });
  assert.strictEqual(fine.later.length, 0);
});

test('background가 계속 답하지 않아도 끝없이 기다리지 않는다', () => {
  const env = sessionEnv();
  for (let i = 0; i < 6; i++) env.pingSession();
  assert.strictEqual(env.did.join(), 'sent,sent,sent,sent,sent,sent');
  env.pingSession();
  assert.strictEqual(env.did.slice(6).join(), 'end true,번역이 중간에 끊겼습니다.');
});

test('탭이 가려진 동안 끊긴 것을 알았으면 돌아왔을 때 알린다', () => {
  const doc = { hidden: true };
  const env = sessionEnv({ document: Object.assign(doc, { addEventListener: (t, fn) => { doc.fn = fn; }, removeEventListener: () => { doc.removed = true; } }) });
  env.onSessionLost();
  assert.strictEqual(env.did.join(), 'end true');
  doc.hidden = false;
  doc.fn();
  assert.strictEqual(env.did.join(), 'end true,번역이 중간에 끊겼습니다.');
  assert.ok(doc.removed);
});

test('background가 말을 걸면 기다리는 번역마다 핑을 보낸다', () => {
  const run = (sessionKeepalive, jobs) => {
    const did = [];
    load(['answerNudge'], { sessionKeepalive, pingSession: () => did.push('page'), sendSessionPing: () => did.push('plain'),
      textJobs: () => jobs.map(([id, state]) => ({ state, ping: () => did.push(id) })) }).answerNudge();
    return did.join();
  };
  assert.strictEqual(run({}, [['a', 'waiting'], ['b', 'done']]), 'a,page');
  assert.strictEqual(run(null, [['a', 'waiting']]), 'a');
  assert.strictEqual(run(null, []), 'plain', '늘 답해야 background가 꺼지지 않는다');
});

test('자동 번역 묶음이 끊기면 실패로 세고, 수동 번역 안내는 띄우지 않는다', () => {
  const env = sessionEnv({ manualRunning: false, auto: { inFlight: {} } });
  env.onSessionLost();
  assert.strictEqual(env.did.join(), 'auto false');
});

// ── 진행률 표시기 (하단 막대) ───────────

// ensureProgressIndicator/renderProgress 검증용 최소 DOM.
// 실제 브라우저 동작 중 이 코드가 쓰는 것만 흉내낸다 (getElementById/createElement/
// body.appendChild/remove/dataset/classList/querySelector)
function makeFakeDoc() {
  const store = new Map();
  const doc = {
    _store: store,
    body: { appendChild(el) { store.set(el.id, el); } },
    createElement: (tag) => makeFakeEl(doc, tag),
    getElementById: (id) => store.get(id) || null,
  };
  return doc;
}

function makeFakeEl(doc, tag) {
  const classes = new Set();
  return {
    tagName: String(tag).toUpperCase(),
    id: '',
    className: '',
    innerHTML: '',
    title: '',
    dataset: {},
    style: {},
    _children: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); },
    },
    _classes: classes,
    remove() { doc._store.delete(this.id); this._removed = true; },
    querySelector(sel) {
      const cls = sel.replace(/^\./, '');
      if (!this.innerHTML.includes(cls)) return null;
      if (!this._children[sel]) this._children[sel] = { style: {}, textContent: '' };
      return this._children[sel];
    },
  };
}

function loadProgress(settings, document, progressState) {
  return load(['clampPercent', 'ensureProgressIndicator', 'renderProgress'], {
    settings, document, progressState,
    PROGRESS_ID: 'lm-translate-progress',
    PROGRESS_MARKUP: src.match(/const PROGRESS_MARKUP = '(.*)';/)[1],
  });
}

test("진행률 표시기: 한 번 만든 요소를 다시 쓰고, 'none'이면 DOM에서 없앤다", () => {
  const settings = {};
  const doc = makeFakeDoc();
  const { ensureProgressIndicator } = loadProgress(settings, doc, {});
  const el = ensureProgressIndicator();
  assert.ok(el, '옛 설정에는 이 키가 없다 — 기본은 표시');
  assert.strictEqual(ensureProgressIndicator(), el, '매번 재생성 금지');
  settings.progressStyle = 'none';
  assert.strictEqual(ensureProgressIndicator(), null);
  assert.strictEqual(doc.getElementById('lm-translate-progress'), null,
    '요소가 남아있으면 껐는데도 페이지에 흔적이 남는다');
});

test('renderProgress: 진행률을 막대 너비로 그리고 범위 밖은 자른다', () => {
  const doc = makeFakeDoc();
  const progressState = { percent: 25, text: '번역 중 · 1/4', visible: true };
  const { renderProgress, clampPercent } = loadProgress({ progressStyle: 'bar' }, doc, progressState);
  renderProgress();
  const el = doc.getElementById('lm-translate-progress');
  assert.strictEqual(el.querySelector('.lm-bar').style.width, '25%');
  assert.ok(el._classes.has('lm-visible'), 'lm-visible이 붙어야 실제로 보인다');
  assert.strictEqual(el.title, '번역 중 · 1/4', '단계 문구는 툴팁으로');
  progressState.visible = false;
  renderProgress();
  assert.ok(!el._classes.has('lm-visible'), 'hide 후에는 숨겨져야 함');
  assert.ok(!el._classes.has('lm-waiting'));
  const waiting = (percent, visible) => { Object.assign(progressState, { percent, visible }); renderProgress(); return el._classes.has('lm-waiting'); };
  assert.strictEqual([waiting(0, true), waiting(1, true), waiting(0, false)].join(), 'true,false,false', '첫 번역 전에만 흐른다');
  assert.strictEqual([-20, 180, undefined].map(clampPercent).join(), '0,100,0');
});

test("배선: 표시 스타일이 'none'이어도 세션 keepalive는 돈다", () => {
  const handler = src.slice(src.indexOf("case 'showProgress'"), src.indexOf("case 'auto-arm'"));
  assert.ok(!handler.includes('progressStyle'),
    '표시 여부로 핑을 분기하면 표시를 끈 사용자만 iOS에서 background가 죽는다');
  for (const fn of ['showProgressBar', 'hideProgressBar', 'updateProgressBar']) {
    const s = extract(fn);
    assert.ok(s && !s.includes('SessionKeepalive'),
      `${fn}이 keepalive를 만지면 표시 설정과 세션 수명이 얽힌다`);
  }
});

function readContentCss() {
  return (typeof require === 'function')
    ? require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'content.css'), 'utf8')
    : $.NSString.stringWithContentsOfFileEncodingError(
        $.NSFileManager.defaultManager.currentDirectoryPath.js + '/src/content.css',
        $.NSUTF8StringEncoding, null).js;
}

test('표시기의 클래스 이름은 전부 lm- 접두사 (페이지 CSS와의 이름 충돌 방지)', () => {
  const markup = src.match(/const PROGRESS_MARKUP = .*/)[0];
  const css = readContentCss();

  for (const m of markup.match(/class="([^"]+)"/g) || []) {
    const name = m.slice(7, -1);
    assert.ok(name.indexOf('lm-') === 0,
      `클래스 "${name}"에 접두사가 없음 — 여긴 페이지의 전역 CSS 네임스페이스다 (사이트의 .${name} 규칙이 표시기를 때린다)`);
  }
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, ''); // 주석은 검사 대상 아님 (설명에 옛 이름이 나온다)
  for (const bare of ['.ring', '.bar', '.visible', '.ring-fill', '.ring-label', '.ring-track']) {
    assert.ok(!new RegExp('\\' + bare + '(?![\\w-])').test(rules),
      `content.css에 접두사 없는 선택자 ${bare}가 남아있음`);
  }
  assert.ok(!/classList\.(add|remove|toggle)\('visible'/.test(src),
    "'visible'은 사이트에서 흔한 클래스명 — .visible { display: none }을 만나면 표시기가 통째로 사라진다");
});

test('배선: 설정 변경이 표시기에 즉시 반영된다 (content script는 재로드되지 않음)', () => {
  const s = extract('setupSettingsSync');
  assert.ok(s, 'content.js에 setupSettingsSync가 없음');
  assert.ok(s.includes('chrome.storage.onChanged.addListener'), 'storage 변경을 구독해야 함');
  assert.ok(s.includes('renderProgress()'),
    '설정만 갱신하고 다시 그리지 않으면 다음 페이지 로드까지 옛 표시기가 남는다');
  assert.ok(/function init\(\)[\s\S]*?setupSettingsSync\(\)/.test(src), 'init에서 구독을 시작해야 함');
});

// ── 자동 번역 ────────────────────────────────────────────

test('자동 번역: 다른 페이지로 간 것과 주소만 고쳐 쓴 것을 구분한다', () => {
  const { isRouteChange } = load(['isRouteChange'], { AUTO: { NAV_CLICK_MS: 2000 } });
  const prev = { key: '/a', historyLength: 3 };
  assert.strictEqual(isRouteChange(prev, { key: '/a', historyLength: 4, sinceClick: 0 }), false, '주소 그대로');
  assert.strictEqual(isRouteChange(prev, { key: '/b', historyLength: 4, sinceClick: 9e9 }), true, 'pushState');
  assert.strictEqual(isRouteChange(prev, { key: '/b', historyLength: 3, sinceClick: 100 }), true, '클릭 직후');
  assert.strictEqual(isRouteChange(prev, { key: '/b', historyLength: 3, sinceClick: 9e9 }), false, '스크롤에 따른 replaceState');
});

test('자동 번역: 탭이 가려졌거나 10분간 조작이 없으면 쉰다', () => {
  const { isAutoPaused } = load(['isAutoPaused'], { AUTO: { IDLE_MS: 600000 } });
  assert.strictEqual(isAutoPaused(false, 1000), false);
  assert.strictEqual(isAutoPaused(true, 1000), true);
  assert.strictEqual(isAutoPaused(false, 600001), true);
});

test('자동 번역: 가까운 글부터 한도까지, 한도를 넘는 단독 글도 하나는 보낸다', () => {
  const { pickAutoBatch } = load(['pickAutoBatch']);
  const c = [{ id: 'far', length: 10, distance: 500 }, { id: 'near', length: 10, distance: 0 }, { id: 'mid', length: 10, distance: 100 }];
  assert.strictEqual(pickAutoBatch(c, 2, 1000).join(), 'near,mid');
  assert.strictEqual(pickAutoBatch(c, 9, 25).join(), 'near,mid');
  assert.strictEqual(pickAutoBatch([{ id: 'big', length: 99999, distance: 0 }], 9, 25).join(), 'big');
  assert.strictEqual(pickAutoBatch([], 9, 25).length, 0);
});

test('자동 번역: 문장이 온전한 블록까지 올라가고, 제외 영역 안은 무시한다', () => {
  const { autoScanRoot, outermostRoots } = load(['autoScanRoot', 'outermostRoots']);
  const el = (kind, parentElement) => ({ kind, parentElement,
    contains(o) { for (let c = o; c; c = c.parentElement) if (c === this) return true; return false; } });
  const body = el('container', null);
  const p = el('container', body);
  const b = el('inline', p);
  assert.ok(autoScanRoot(b, (e) => e.kind) === p);
  assert.ok(autoScanRoot(b, (e) => (e === body ? 'skip' : e.kind)) === null, '조상이 제외 대상');
  const roots = outermostRoots([p, body, b]);
  assert.ok(roots.length === 1 && roots[0] === body);
});

test('자동 번역: 키보드로 스크롤하는 것은 페이지 이동의 신호가 아니다', () => {
  const clickedAt = (event) => {
    const auto = { lastActivityAt: 0, lastClickAt: 0 };
    const { onAutoActivity } = load(['onAutoActivity'], {
      auto, AUTO: { IDLE_MS: 9e15 }, scheduleAutoScan() {}, scheduleAutoFlush() {}, document: {},
    });
    onAutoActivity(event);
    return auto.lastClickAt > 0;
  };
  assert.strictEqual(clickedAt({ type: 'keydown', key: ' ' }), false);
  assert.strictEqual(clickedAt({ type: 'keydown', key: 'ArrowDown' }), false);
  assert.strictEqual(clickedAt({ type: 'keydown', key: 'Enter' }), true, '링크에서 Enter');
  assert.strictEqual(clickedAt({ type: 'click' }), true);
});

test('자동 번역: 번역해 둔 페이지에서 설정을 켜면 바로 시작한다', () => {
  const run = (before, after, translated, manualRunning) => {
    const did = [];
    let onChanged;
    const noop = () => {};
    const { setupSettingsSync } = load(['setupSettingsSync'], {
      chrome: { storage: { onChanged: { addListener: (f) => { onChanged = f; } } } },
      chatUi: null, settings: { autoTranslate: before }, tintKey: () => '', settingsFrom: (s) => s, manualRunning, hasTranslation: () => translated,
      renderProgress: noop, renderPageButton: noop, renderChatPresets: noop, hideImageButton: noop, renderAutoProgress: noop,
      closeSelectionTranslate: noop, startAuto: () => did.push('start'), stopAuto: () => did.push('stop'),
    });
    setupSettingsSync();
    onChanged({ settings: { newValue: { autoTranslate: after } } }, 'local');
    return did.join();
  };
  assert.strictEqual(run(false, true, true, false), 'start');
  assert.strictEqual(run(false, true, false, false), '', '번역하지 않은 페이지');
  assert.strictEqual(run(false, true, true, true), '', '번역 중이면 끝난 뒤에 켜진다');
  assert.strictEqual(run(true, true, true, false), '', '다른 설정을 바꿨을 때');
  assert.strictEqual(run(true, false, true, false), 'stop');
});

test('자동 번역: 서버 실패가 연속 2번이면 끄고, 성공하면 다시 센다', () => {
  const mk = () => {
    const env = { stopped: null, unitMap: new Map([['u', {}]]), auto: { failures: 0, queue: new Set(), inFlight: null } };
    const { finish } = new Function('AUTO', 'env', `
      const resumeAuto = () => {};
      let auto = env.auto; const unitMap = env.unitMap;
      const clearTimeout = () => {}, stopSessionKeepalive = () => {}, renderAutoProgress = () => {}, progressState = { visible: false }, showPageNotice = (text) => { env.notice = text; }, pruneUndoRecords = () => {}, retryMissed = () => {}, scheduleAutoFlush = () => {};
      const stopAuto = (r) => { env.stopped = r; };
      ${extract('finishAutoBatch')}
      return { finish: (ok) => { const b = { ids: ['u'], done: new Set() }; auto.inFlight = b; finishAutoBatch(b, { ok }); } };`)({ MAX_FAILURES: 2 }, env);
    return { env, finish };
  };
  const a = mk();
  a.finish(false);
  assert.strictEqual(a.env.stopped, null);
  assert.ok(a.env.auto.queue.has('u'), '실패한 글은 다시 시도');
  a.finish(false);
  assert.strictEqual(a.env.stopped, 'server');
  assert.ok(a.env.notice, '꺼졌다고 페이지에 알린다');
  const b = mk();
  b.finish(false); b.finish(true); b.finish(false);
  assert.strictEqual(b.env.stopped, null);
});

test('자동 번역: 모델이 빠뜨린 글은 한 번 더 보내고, 그래도 빠지면 그만둔다', () => {
  const block = { isConnected: true };
  const run = () => new Function('env', `
    const { auto, unitMap, scheduleAutoScan } = env, AUTO = { MAX_RETRIES: 1 };
    ${extract('forgetUnit')}
    ${extract('retryMissed')}
    return retryMissed;`);
  const node = {};
  const scans = [];
  const env = { auto: { retries: new Map(), seen: new Set([node]) }, unitMap: new Map([['u', { text: 'Hi', nodes: [node], block }]]), scheduleAutoScan: (el) => scans.push(el) };
  const retry = run()(env);
  retry(['u', '없는 id']);
  assert.ok(scans.length === 1 && scans[0] === block && !env.auto.seen.has(node), '새 글처럼 다시 찾는다');
  env.unitMap.set('u2', { text: 'Hi', nodes: [node], block });
  retry(['u2']);
  assert.strictEqual(scans.length, 1);
});

test('자동 번역: 숨어 있던 글이 보이면 다시 훑는다', () => {
  const el = (cls, isConnected = true) => ({ cls, isConnected });
  const still = el('skip'), shown = el('container'), gone = el('container', false);
  const scans = [];
  const env = { auto: { hidden: new Set([still, shown, gone]) }, scans };
  const check = new Function('env', `
    const { auto, scans } = env, AUTO = { HIDDEN_PER_CHECK: 300 }, document = { hidden: false }, showingOriginal = false;
    const classifyElement = (e) => e.cls, computeDisplayReal = null, scheduleAutoScan = (e) => scans.push(e);
    ${extract('checkHidden')}
    return checkHidden;`)(env);
  check();
  check();
  assert.ok(scans.length === 1 && scans[0] === shown);
  assert.ok(env.auto.hidden.size === 1 && env.auto.hidden.has(still));
});

test('번역을 화면에 넣는 길은 applyTranslations 하나다 (한 곳에서만 효과가 빠지지 않게)', () => {
  const rest = ['applyTranslations', 'finishParagraph', 'replaceUnit', 'injectUnit', 'applyNodeTranslations', 'injectTranslations'].reduce((s, name) => s.replace(extract(name), ''), src).replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/\b(injectUnit|replaceUnit|injectTranslations)\(/.test(rest));
});

test('번역을 화면에 넣기: 위쪽 글이 바뀔 때만 읽던 곳을 붙잡고, 효과와 배경을 함께 넣는다', () => {
  const run = ({ bottom = 100, scrolledAt = 0, showingOriginal = false, status = 'ok' } = {}) => {
    const did = [], unitUndoRecords = [], units = [];
    const { applyTranslations } = load(['applyTranslations', 'changeUnits'], {
      auto: null, showingOriginal, unitUndoRecords, lastUserScrollAt: scrolledAt, unitBox: () => ({ bottom }), withoutObserving: (fn) => fn(),
      keepScrollPosition: (fn) => { did.push('hold'); fn(); }, changeSmoothly: (list, fn, hold) => { units.push(...list); hold(fn); },
      injectUnit: () => { if (status === 'ok') unitUndoRecords.push({ texts: [] }); return status; }, replaceUnit: () => 'replaced',
      rememberTranslation: () => did.push('remember'), hideUnitRecord: () => did.push('hide'), fadeInUnit: () => did.push('fade'), tintTranslated: () => did.push('tint'),
    });
    const result = applyTranslations([{ id: 'a', unit: { text: 'x' }, translated: '가' }, { id: 'b', translated: '나' }]);
    return `${did.join()}|${result.map((r) => r.status).join()}|${units.length}`;
  };
  assert.strictEqual(run(), 'remember,fade,tint|ok,gone|1');
  assert.strictEqual(run({ bottom: -5 }), 'hold,remember,fade,tint|ok,gone|1');
  assert.strictEqual(run({ bottom: -5, scrolledAt: Date.now() }), 'remember,fade,tint|ok,gone|1', '스크롤하는 중');
  assert.strictEqual(run({ showingOriginal: true }), 'remember,hide|ok,gone|0');
  assert.strictEqual(run({ status: 'invalid' }), '|invalid,gone|1');
});

test('자동 번역: 사이트가 다시 그린 글은 모델 없이 같은 길로 넣는다', () => {
  const applied = [], unitMap = new Map([['u', { text: 'Hello', raw: 'Hello', spot: {}, nodes: [{ isConnected: true }] }]]);
  const { flushAuto } = load(['flushAuto'], {
    auto: { queue: new Set(['u']), touchedAt: new Map(), pendingSince: new Map(), lastActivityAt: 0 },
    AUTO: { SETTLE_MS: 0, SETTLE_MAX_MS: 0 }, unitMap, showingOriginal: false, manualRunning: false,
    document: {}, isAutoPaused: () => false, unitRawText: () => 'Hello', lastTouchedAt: () => 0,
    translationCache: new Map([['Hello', '안녕']]), pickAutoBatch: () => [], applyTranslations: (items) => applied.push(...items),
  });
  flushAuto();
  assert.strictEqual(applied.map((i) => i.translated).join(), '안녕');
  assert.strictEqual(unitMap.size, 0);
});

test('자동 번역: 원문을 보는 동안은 쉰다', () => {
  for (const name of ['runAutoScan', 'flushAuto']) {
    assert.ok(/if \([^\n]*showingOriginal\) return;/.test(extract(name)), `${name} — 원문을 새 글로 보고 다시 번역하면 안 됨`);
  }
});

test('자동 번역: 꺼도 번역을 다시 보면 켜지고, 기다리던 글을 잊지 않는다', () => {
  const run = (over = {}, route = '/a') => {
    const env = { auto: { route: { key: '/a', historyLength: 1 }, queue: new Set(['q']), waiting: new Map([['el', ['w1', 'w2']]]), mutations: { disconnect() {} }, visibility: { disconnect() {} } },
      unitMap: new Map([['q', 1], ['w1', 1], ['w2', 1], ['done', 1]]), started: 0, settings: { autoTranslate: true }, ...over };
    const api = new Function('env', 'route', `
      let switching = null, auto = env.auto, autoStopReason = null, autoStopRoute = null, showingOriginal = false, manualRunning = false;
      const continueManual = () => false;
      const playSwitch = (change) => change(), changeSmoothly = (units, change) => change(), unitUndoRecords = [];
      const { unitMap, settings } = env, AUTO_ACTIVITY_EVENTS = [], AUTO = { NAV_CLICK_MS: 2000 }, history = { length: 1 };
      const document = { removeEventListener() {} }, noop = () => {}, clearTimeout = noop, clearInterval = noop, renderAutoProgress = noop, renderPageButton = noop,
        reportAutoState = noop, retintTranslated = noop, scheduleAutoFlush = noop, fadeOut = noop, pageUi = noop, pageKey = () => route, hasTranslation = () => true;
      const showOriginal = () => { showingOriginal = true; }, showTranslation = () => { showingOriginal = false; }, keepScrollPosition = (fn) => fn();
      const startAuto = () => { env.started++; auto = {}; };
      ${['stopAuto', 'isRouteChange', 'canResumeAuto', 'resumeAuto', 'switchView', 'afterSwitch', 'toggleView'].map(extract).join('\n')}
      return { stopAuto, toggleView, resumeAuto };`)(env, route);
    return { env, ...api };
  };
  const a = run();
  a.stopAuto('user');
  assert.strictEqual(Array.from(a.env.unitMap.keys()).join(), 'done', '남겨 두면 다시 켤 때 이미 다룬 글로 보고 건너뛴다');
  a.toggleView();
  assert.strictEqual(a.env.started, 0, '원문을 보는 동안은 꺼진 채');
  a.toggleView();
  assert.strictEqual(a.env.started, 1);
  const link = run();
  link.stopAuto('user'); link.toggleView(); link.resumeAuto();
  assert.strictEqual(link.env.started, 1, '원문을 보던 중 다시 켜기 — 번역으로 돌아가면서 한 번만 켠다');
  const started = (r, reason) => { r.stopAuto(reason); r.toggleView(); r.toggleView(); return r.env.started; };
  assert.strictEqual(started(run({ settings: { autoTranslate: false } }), 'user'), 0, '설정을 끈 경우');
  assert.strictEqual(started(run({}, '/b'), 'user'), 1, '스크롤에 맞춰 주소만 고쳐 쓰는 사이트');
  assert.strictEqual(started(run(), 'restart'), 0, '번역 전체를 취소한 경우');
});

test('배선: 수동 번역이 끝나면 막대를 내린 뒤 버튼을 그린다 (자동 번역 중으로 보고 계속 돌지 않게)', () => {
  const handler = extract('endManual');
  assert.ok(handler.indexOf('hideProgressBar') < handler.indexOf('settlePageButton()'));
});

// ── 페이지 버튼 ─────────────────────────────────────────

test('페이지 버튼: 자동이면 외국어 페이지에만, 번역했으면 계속 보인다', () => {
  const { shouldShowPageButton: f } = load(['shouldShowPageButton']);
  assert.strictEqual(f('auto', false, false), true);
  assert.strictEqual(f('auto', true, false), false, '한국어 페이지');
  assert.strictEqual(f('auto', true, true), true, '번역했으면 되돌릴 수 있어야 함');
  assert.strictEqual(f('on', true, false), true);
  assert.strictEqual(f('off', false, true), false);
});

test('페이지 버튼: 언어는 lang보다 실제 글을 믿는다', () => {
  const { looksKorean } = load(['looksKorean', 'isAlreadyKorean', 'countAllLetters', 'countUnicodeRange']);
  const en = 'The moon pulls on the ocean every day';
  const ko = '달은 날마다 바다를 끌어당깁니다';
  assert.strictEqual(looksKorean([en, en, ko], 'ko', '홈'), false, '메뉴만 한국어인 해외 사이트');
  assert.strictEqual(looksKorean([ko, ko, en], 'en', 'Blog'), true, 'lang을 안 고친 한국 사이트');
  assert.strictEqual(looksKorean([], 'ko-KR', 'Home'), true, '긴 글이 없으면 lang');
  assert.strictEqual(looksKorean([], 'en', '홈'), false);
  assert.strictEqual(looksKorean([], '', '한국어 제목'), true);
});

test('페이지 버튼: 누르면 할 일을 알려주고 그대로 한다', () => {
  const { pageButtonLabel } = load(['pageButtonLabel']);
  assert.strictEqual(pageButtonLabel(false, false, false), '번역');
  assert.strictEqual(pageButtonLabel(true, true, false), '취소');
  assert.strictEqual(pageButtonLabel(false, true, false), '원문');
  assert.strictEqual(pageButtonLabel(false, true, true), '번역');

  assert.strictEqual(pageButtonLabel(false, false, false, true), '시작 중');
  assert.strictEqual(pageButtonLabel(true, false, false, true), '취소 중');

  const button = () => {
    const el = { on: {}, dataset: {}, setAttribute() {}, classList: { toggle: (c, v) => { el.on[c] = v; }, contains: (c) => !!el.on[c] } };
    return el;
  };
  const twists = [];
  let chatOpen = false;
  const look = (running, translated, original, pending, autoBusy, el = button()) => {
    load(['renderPageButton', 'pageButtonLabel'], {
      isAutoBusy: () => !!autoBusy, autoBusySince: 0,
      settings: {}, manualRunning: running, twistPageButton: (_, direction) => twists.push(direction), showingOriginal: original, pageButtonPending: pending ? 1 : null, pageButtonHidden: false, chatOpen, PAGE_BUTTON_ID: 'b',
      hasTranslation: () => translated, shouldShowPageButton: () => true, isKoreanPage: () => false, withoutObserving: (f) => f(), pageUi: () => el, renderChatLauncher: () => {},
    }).renderPageButton();
    return el.dataset.icon + (el.on['lm-busy'] ? '…' : '');
  };
  assert.strictEqual([look(false, false, false), look(false, false, false, true), look(true, true, false), look(false, true, false), look(false, true, true), look(false, true, false, false, true)].join(' '),
    'translate translate… translate… original translate translate…');
  assert.strictEqual(twists.join(), '', '처음 뜰 때는 움직이지 않는다');
  const el = button();
  look(false, false, false, false, false, el);
  look(false, false, false, true, false, el);
  look(true, false, false, false, false, el);
  assert.strictEqual(twists.join(), '1', '번역 시작에 한 번만');
  look(false, true, false, false, false, el);
  look(false, true, false, false, true, el);
  look(false, true, false, false, false, el);
  assert.strictEqual(twists.join(), '1', '그림이 바뀔 때는 비틀지 않는다');
  look(false, false, false, false, false, el);
  look(true, false, false, false, false, el);
  look(false, false, false, false, false, el);
  assert.strictEqual(twists.join(), '1,1,-1', '적용 전에 취소하면 반대로');
  assert.strictEqual(el.on['lm-hidden'], false);
  chatOpen = true;
  look(false, false, false, false, false, el);
  assert.strictEqual(el.on['lm-hidden'], true, '질문 창이 열려 있으면 늘 숨긴다');

  const tap = (running, translated, isTrusted = true, busyFor = null, pending = null) => {
    const did = [];
    const { tap: go } = new Function('did', `
      let lastTapAt = 0, pageButtonHeld = false, pageButtonPending = ${pending}; let manualRoute = null; const pageKey = () => '/a', history = { length: 1 }; const cancelManual = () => did.push('cancel'); const ANSWER_LIMIT_MS = 1, waitForStart = () => { pageButtonPending = 1; }, renderPageButton = () => {}, settlePageButton = () => {};
      const manualRunning = ${running};
      const hasTranslation = () => ${translated}, toggleView = () => did.push('toggle');
      const requestToggle = () => did.push('toggle-translate'), cancelAuto = () => did.push('cancel-auto');
      const isAutoBusy = () => ${busyFor !== null}, autoBusySince = Date.now() - ${busyFor || 0};
      ${extract('onPageButtonTap')}
      const fadeOut = () => {}, pageUi = () => {};
      ${extract('startManual')}
      return { tap: onPageButtonTap };`)(did);
    const event = { isTrusted, stopPropagation() {} };
    go(event); go(event);
    return did.join();
  };
  assert.strictEqual(tap(false, false), 'toggle-translate', '연달아 눌러도 한 번');
  assert.strictEqual(tap(true, true), 'cancel', '번역 중이면 취소가 우선');
  assert.strictEqual(tap(false, false, true, null, 1), 'cancel', '아직 준비 중이어도 취소된다');
  assert.strictEqual(tap(false, true), 'toggle');
  assert.strictEqual(tap(false, false, false), '', '페이지가 만든 가짜 클릭');
  assert.strictEqual(tap(false, true, true, 5000), 'cancel-auto', '자동 번역으로 도는 중이면 끈다');
  assert.strictEqual(tap(false, true, true, 300), 'toggle', '화살표를 누르려는 순간 돌기 시작했으면 원문 보기');
});

test('페이지 버튼: 꾹 누르면 팝업이 열리고, 뗄 때 번역이 시작되거나 취소되지 않는다', () => {
  const on = {}, did = [], env = {};
  const el = { classList: { add: () => { env.big = true; }, remove: () => { env.big = false; } }, addEventListener: (type, fn) => { on[type] = fn; } };
  const page = new Function('el', 'env', 'did', `let pageButtonHeld = false; const HOLD_MS = 500, withoutObserving = (fn) => fn(), askForPopup = () => did.push('popup');
    const setTimeout = (fn) => { env.fire = fn; return 1; }, clearTimeout = () => { env.fire = null; };
    ${extract('setupPageButtonHold')}
    setupPageButtonHold(el);
    return { held: () => pageButtonHeld };`)(el, env, did);
  const at = (x, more) => ({ isTrusted: true, isPrimary: true, button: 0, clientX: x, clientY: 0, preventDefault() {}, ...more });
  on.pointerdown(at(0));
  assert.ok(env.big, '누르는 동안 커진다');
  on.pointerup(at(0));
  assert.ok(!env.big && !env.fire && !page.held(), '짧게 누르기는 그대로');
  on.pointerdown(at(0)); on.pointermove(at(4)); assert.ok(env.fire, '손끝이 조금 흔들린 것');
  on.pointermove(at(20)); assert.ok(!env.fire, '스크롤');
  on.pointerdown(at(0)); env.fire();
  assert.ok(did.join() === 'popup' && page.held() && !env.big);
  on.contextmenu(at(0)); assert.strictEqual(did.length, 1, '꾹 누른 뒤 메뉴 이벤트가 또 와도 한 번');
  on.pointerdown(at(0)); assert.ok(!page.held(), '다음에 누를 때는 다시 평소대로');
  on.pointerdown(at(0, { button: 2 })); assert.ok(!env.fire);
  on.contextmenu(at(0)); assert.strictEqual(did.length, 2, '오른쪽 클릭');
  assert.ok(/if \(pageButtonHeld\) return;/.test(extract('onPageButtonTap')));
});

test('번역 요청: 확장과 연결이 끊긴 페이지면 새로 고치라고 알린다', () => {
  const run = (reply) => {
    const did = [];
    const { requestToggle } = load(['requestToggle'], {
      toggleRequest: 0, pageButtonPending: 1, waitForStart: (ms) => did.push(ms),
      settlePageButton: () => did.push('settle'), reportNoAnswer: (text) => did.push(text),
      sendUntilAnswered: (message, done) => done(reply),
    });
    requestToggle();
    return did.join('|');
  };
  assert.strictEqual(run({ ok: true }), '10000');
  assert.ok(run(undefined).includes('새로 고쳐'));
});

test('확장에 보내기: 멈춰 있던 확장이 빈 답을 주면 켜질 때까지 다시 보낸다', () => {
  const run = (replies, { wanted = () => true, limit } = {}) => {
    const timers = [], got = [];
    let sent = 0;
    const { sendUntilAnswered } = load(['sendUntilAnswered'], {
      ANSWER_LIMIT_MS: 45000, ANSWER_RETRY_MS: [1, 2],
      setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout: (id) => { timers[id - 1].off = true; },
      sendToBackground: () => { const r = replies[sent++]; return { then: (fn) => { if (r !== 'never') fn(r); } }; },
    });
    sendUntilAnswered({}, (r) => got.push(r || 'none'), () => wanted(sent));
    for (let i = 0; i < timers.length; i++) if (!timers[i].off && (limit || timers[i].ms < 45000)) timers[i].fn();
    return sent + ':' + got.join();
  };
  assert.strictEqual(run(['a']), '1:a');
  assert.strictEqual(run([undefined, 'b']), '2:b');
  assert.strictEqual(run([undefined, undefined, undefined, 'x']), '3:none', '연결이 끊긴 페이지는 정한 횟수에서 그친다');
  assert.strictEqual(run(['never'], { limit: true }), '1:none', '답이 영영 안 와도 끝난다');
  assert.strictEqual(run([undefined, 'b'], { wanted: (sent) => sent === 0 }), '1:', '그사이 취소했으면 다시 보내지 않는다');
});

test('원인 복사: 보낸 메시지와 결과를 적되 페이지 주소와 글은 넣지 않는다', () => {
  const contacts = [];
  const run = (sendMessage) => {
    const { sendToBackground } = load(['sendToBackground'], { contacts, chrome: { runtime: { sendMessage } }, location: { href: 'https://secret.example' } });
    sendToBackground({ action: 'chat-ask', question: '비밀' });
  };
  run(() => { throw new Error('invalidated'); });
  assert.strictEqual(contacts[0].result, '보내지 못함: invalidated');
  const { pageDiagnosis } = load(['pageDiagnosis', 'clockText'], {
    contacts, pageLoadedAt: 0, lastShownAt: 0, chrome: { runtime: {} }, navigator: { userAgent: 'UA' },
  });
  const text = pageDiagnosis(1000);
  assert.ok(text.includes('chat-ask → 보내지 못함: invalidated (0.0초)'));
  assert.ok(text.includes('확장 연결 없음'));
  assert.ok(!/secret|비밀/.test(text));
});

test('번역 취소: background의 답을 기다리지 않고 바로 멈춘다', () => {
  const did = [];
  const { cancelManual } = load(['cancelManual', 'endManual', 'requestToggle'], {
    manualRunning: true, stopAuto: () => did.push('auto'), withoutObserving: (fn) => fn(),
    hideProgressBar: () => did.push('bar'), settlePageButton: () => did.push('button'),
    unfinishedRoute: null, manualRoute: null, pageKey: () => '/a', history: { length: 1 },
    stopSessionKeepalive: () => did.push('ping'), showPageNotice: (text) => did.push(text),
    onContinueTap: () => {}, toggleRequest: 0,
    sendUntilAnswered: (message) => did.push(message.cancel), // 답이 안 온다
  });
  cancelManual();
  assert.strictEqual(did.join(), 'auto,bar,button,ping,번역이 취소되었습니다.,true');
});

test('번역하던 중에 화면을 옮기면 앞 화면의 번역만 조용히 멈춘다', () => {
  const run = (manualRunning, from, pageButtonPending = null) => {
    const did = [];
    load(['leaveManual'], { manualRunning, pageButtonPending, manualRoute: from && { key: from }, pageKey: () => '/b',
      endManual: (keep, unfinished) => did.push(`end ${unfinished}`), requestToggle: (cancel) => did.push(`cancel ${cancel}`) }).leaveManual();
    return did.join();
  };
  assert.strictEqual(run(true, '/a'), 'end true,cancel true');
  assert.strictEqual(run(true, '/b'), '', '새 화면에서 막 시작한 번역');
  assert.strictEqual(run(false, null), '');
  assert.strictEqual(run(false, '/a'), '', '끝난 번역');
  assert.strictEqual(run(false, '/a', 7), 'end true,cancel true', '누르고 시작되기 전에 옮겼다');
});

test('링크를 눌러 번역이 끊겼는데 페이지가 그대로면 이어서 번역할 수 있다', () => {
  const run = (env) => {
    const did = [];
    load(['offerContinue'], { manualRunning: false, pageButtonPending: null, unfinishedRoute: { key: '/a' }, pageKey: () => '/a',
      onContinueTap: null, showPageNotice: (text, failed, action) => did.push(action.label), ...env }).offerContinue();
    return did.join();
  };
  assert.strictEqual(run({}), '이어서 번역');
  assert.strictEqual(run({ manualRunning: true }) + run({ pageButtonPending: 1 }) + run({ unfinishedRoute: null }) + run({ pageKey: () => '/b' }), '');
  assert.ok(/case 'hideProgress':[^\n]*\n\s*if \(manualRunning\)/.test(src), '새 페이지가 앞 페이지의 종료 신호를 받아도 아무 일이 없다');
});

test('번역하던 중에 떠난 페이지로 뒤로 가면 버튼이 끝없이 돌지 않는다', () => {
  const run = (manualRunning, pageButtonPending, auto) => {
    const did = [];
    load(['onPageRevived'], { manualRunning, pageButtonPending, auto, unitMap: new Map([['a', 1]]), clearTimeout() {},
      endManual: () => did.push('end'), stopSessionKeepalive: () => did.push('ping'), renderAutoProgress: () => did.push('bar'), scheduleAutoFlush: () => did.push('again') }).onPageRevived();
    return did.join();
  };
  assert.strictEqual(run(true, null, null), 'end');
  assert.strictEqual(run(false, 3, null), 'end', '누르자마자 떠났다');
  assert.strictEqual(run(false, null, null), '');
  const auto = { inFlight: { ids: ['a', 'gone'], timer: 1 }, queue: new Set() };
  assert.strictEqual(run(false, null, auto), 'ping,bar,again', '자동 번역은 보내던 묶음을 다시 보낸다');
  assert.ok(auto.inFlight === null && Array.from(auto.queue).join() === 'a');
});

test('원문 ↔ 번역: 어디서 바꾸든 switchView 하나를 거친다 (한 곳에서만 효과가 빠지지 않게)', () => {
  const rest = src.replace(extract('switchView'), '').replace(/^function show(Original|Translation)\(\)/gm, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/\bshow(Original|Translation)\(\)/.test(rest));
  const started = /case 'showProgress':[\s\S]*?return false;/.exec(src)[0];
  assert.ok(started.indexOf('manualRunning = true') < started.indexOf('switchView(false)'), '번역으로 돌아가면서 또 시작하지 않게');
  assert.ok(/case 'extract-units':\s*afterSwitch\(/.test(src), '바뀌기 전의 원문을 뽑지 않게');
});

test('원문 ↔ 번역: 화면이 바뀌기 전에 또 바꾸면 마지막에 고른 쪽만 남는다', () => {
  const run = (steps) => new Function('steps', `
    let switching = null, showingOriginal = false, manualRunning = false, pending = null;
    const did = [], noop = () => {}, unitUndoRecords = [], retintTranslated = noop, renderPageButton = noop, keepScrollPosition = noop;
    const playSwitch = (change) => { did.push('effect'); pending = change; }, changeSmoothly = (units, change) => change();
    const showOriginal = () => { showingOriginal = true; did.push('original'); }, showTranslation = () => { showingOriginal = false; did.push('translation'); };
    const continueManual = () => { did.push('continue'); return true; }, resumeAuto = noop, hasTranslation = () => true;
    ${['switchView', 'afterSwitch', 'toggleView'].map(extract).join('\n')}
    const frame = () => { const change = pending; pending = null; if (change) change(); };
    steps({ toggleView, switchView, afterSwitch, frame, did, manual: () => { manualRunning = true; switchView(false); } });
    return did.join();`)(steps);
  assert.strictEqual(run((v) => { v.toggleView(); v.frame(); v.toggleView(); v.frame(); }), 'effect,original,effect,translation,continue');
  assert.strictEqual(run((v) => { v.toggleView(); v.toggleView(); v.frame(); }), 'effect', '제자리');
  assert.strictEqual(run((v) => { v.toggleView(); v.frame(); v.manual(); v.afterSwitch(() => v.did.push('extract')); v.frame(); }),
    'effect,original,effect,translation,extract', '번역을 시작하면 돌아온 뒤에 글을 뽑고, 이어서 번역은 따로 시작하지 않는다');
  assert.strictEqual(run((v) => { v.toggleView(); v.manual(); v.afterSwitch(() => v.did.push('extract')); v.frame(); }), 'effect,extract', '원문으로 가던 중에 번역 시작');
});

test('취소한 번역: 번역을 다시 볼 때 남은 글이 있으면 이어서 번역한다', () => {
  const run = (left, { unfinished = true, route = '/a', tapped } = {}) => {
    const env = { did: [], left, unitMap: new Map([['old', 1]]) };
    const { endManual, toggleView, onContinueTap } = new Function('env', `
      let switching = null, manualRunning = true, showingOriginal = false, unfinishedRoute = null, manualRoute = null, key = '/a';
      const { unitMap } = env, AUTO = { NAV_CLICK_MS: 2000 }, history = { length: 1 }, noop = () => {};
      const stopAuto = noop, hideProgressBar = noop, settlePageButton = noop, stopSessionKeepalive = noop, renderPageButton = noop;
      const fadeOut = noop, pageUi = noop, pageButtonPending = null, retintTranslated = noop;
      const playSwitch = (change) => change(), changeSmoothly = (units, change) => change(), unitUndoRecords = [];
      const withoutObserving = (fn) => fn(), keepScrollPosition = (fn) => fn(), hasTranslation = () => true, pageKey = () => key;
      const showOriginal = () => { showingOriginal = true; }, showTranslation = () => { showingOriginal = false; };
      const resumeAuto = () => env.did.push('auto'), startManual = () => env.did.push('start'), startAuto = () => env.did.push('arm');
      const extractUnits = () => { env.left.forEach((id) => unitMap.set(id, 1)); return env.left.map((id) => ({ id })); };
      ${['endManual', 'isRouteChange', 'countLeftover', 'continueManual', 'onContinueTap', 'switchView', 'afterSwitch', 'toggleView'].map(extract).join('\n')}
      return { endManual: (...a) => { endManual(...a); key = ${JSON.stringify(route)}; if (key !== '/a') history.length++; }, toggleView, onContinueTap };`)(env);
    endManual(false, unfinished);
    if (tapped) {
      if (tapped === 'original') toggleView();
      onContinueTap(); onContinueTap();
      return env.did.join();
    }
    toggleView();
    assert.strictEqual(env.did.join(), '', '원문을 볼 때는 시작하지 않는다');
    toggleView(); toggleView(); toggleView();
    assert.strictEqual(Array.from(env.unitMap.keys()).join(), 'old', '세어 본 글을 남기지 않는다');
    return env.did.join();
  };
  assert.strictEqual(run(['u1']), 'start,auto', '한 번만 시작한다');
  assert.strictEqual(run(['u1'], { tapped: 'notice' }), 'start', '안내의 이어서 번역');
  assert.strictEqual(run(['u1'], { tapped: 'original' }), 'start', '원문을 보던 중에 눌러도 한 번만');
  assert.strictEqual(run([]), 'arm,auto', '남은 글이 없으면 자동 번역만 켠다');
  assert.strictEqual(run(['u1'], { unfinished: false }), 'auto,auto', '끝까지 마친 번역');
  assert.strictEqual(run(['u1'], { route: '/b' }), 'auto,auto', '다른 페이지로 옮겼음');
});

test('페이지 버튼: 손을 뗄 때 처리하고 기본 동작(두 번 톡 확대)을 막는다', () => {
  const touch = (x, y, cancelable = true) => {
    const did = [];
    const { end } = new Function('did', `
      const onPageButtonTap = () => did.push('tap');
      ${extract('onPageButtonTouchEnd')}
      return { end: onPageButtonTouchEnd };`)(did);
    end({ cancelable, preventDefault: () => did.push('prevent'), changedTouches: [{ clientX: x, clientY: y }],
      currentTarget: { getBoundingClientRect: () => ({ left: 0, right: 50, top: 0, bottom: 40 }) } });
    return did.join();
  };
  assert.strictEqual(touch(10, 10), 'prevent,tap');
  assert.strictEqual(touch(90, 10), 'prevent', '버튼 밖에서 떼면 취소');
  assert.strictEqual(touch(10, 10, false), '', '버튼 위에서 시작한 스크롤');
});

test('페이지 버튼: 아래로 내리면 숨고 올리면 나타난다', () => {
  const env = { y: 0, movedAt: 0, noticeMove: null };
  const step = new Function('env', `
    let lastScrollY = 0, pageButtonHidden = false; const PAGE_BUTTON_ID = 'x';
    const document = { documentElement: { scrollHeight: 2000 } }, pageUi = () => ({});
    const window = { innerHeight: 800, get scrollY() { return env.y; } };
    const tapWakeTimer = 1, clearTimeout = () => {}, renderPageButton = () => {}, wakePageButton = () => { pageButtonHidden = false; };
    ${extract('pageScrollY')}
    ${extract('onPageScroll').replace(/movedAt|noticeMove/g, 'env.$&')}
    return (y) => { env.y = y; onPageScroll(); return pageButtonHidden; };`)(env);
  assert.strictEqual(step(100), true);
  assert.strictEqual(step(96), true, '작은 흔들림은 무시');
  assert.strictEqual(step(60), false);
  assert.strictEqual(step(1200), true);
  step(1260);
  assert.strictEqual(step(1200), true, '바닥에서 튕겨 돌아오는 건 위로 스크롤이 아님');
  assert.strictEqual(step(0), false);
  step(900);
  env.movedAt = Date.now() - 5000;
  assert.strictEqual(step(300), true, '옮긴 뒤 만지기 전에는 늦게 되돌리는 스크롤도 무시');
  assert.strictEqual(step(0), true, '화면만 바꾸는 사이트가 맨 위로 옮기는 것도');
  env.movedAt = 0;
  step(100);
  step(50);
  env.movedAt = Date.now();
  assert.strictEqual(step(1000), false, '보이는 버튼을 숨기지도 않는다');
  step(900);
  env.movedAt = 0;
  assert.strictEqual(step(200), false);
  step(900);
  env.noticeMove = () => true;
  assert.strictEqual(step(0), true, '새 화면을 그리며 맨 위로 옮긴 것은 화면 이동으로 다룬다');
});

test('페이지 버튼: 가만히 있으면 숨고, 구석에 마우스를 대거나 화면을 톡 치면 나타난다', () => {
  const env = { pending: null, hover: false, settings: { pageButtonIdleSec: 4 } };
  const ui = new Function('env', `
    let pageButtonHidden = true, pageButtonIdleTimer = null, tapWakeTimer = null, chatUi = null, idle = null, pressedAt = null, movedAt = 0;
    const settings = env.settings, PAGE_BUTTON_ID = 'x', window = { innerWidth: 1000, innerHeight: 800 };
    const pageUi = () => ({ matches: () => env.hover }), isTouchDevice = () => false, renderPageButton = () => {};
    const clearTimeout = () => { idle = null; };
    const setTimeout = (fn, ms) => { if (ms === 4000) idle = fn; else fn(); return 1; };
    ${['pageButtonIdleSec', 'wakePageButton', 'isPointingAtButtons', 'onPageTouched', 'onPagePointer', 'isLinkPress'].map(extract).join('\n').replace(/pageButtonPending/g, 'env.pending')}
    return { press: (clientX, clientY) => onPageTouched({ type: 'pointerdown', clientX, clientY }), touched: (type, ago) => { movedAt = Date.now() - ago; onPageTouched({ type }); return movedAt === 0; },
      pointer: (e) => { onPagePointer({ composedPath: () => [], ...e }); return pageButtonHidden; }, wait: () => { if (idle) idle(); return pageButtonHidden; } };`)(env);
  assert.strictEqual(ui.pointer({ type: 'pointermove', pointerType: 'mouse', clientX: 300, clientY: 700 }), true, '본문 위에서는 그대로');
  assert.strictEqual(ui.pointer({ type: 'pointermove', pointerType: 'mouse', clientX: 950, clientY: 700 }), false);
  env.hover = true;
  assert.strictEqual(ui.wait(), false, '버튼을 가리키는 중에는 숨지 않는다');
  env.hover = false;
  env.pending = 1;
  assert.strictEqual(ui.wait(), false, '누르고 응답을 기다리는 중');
  env.pending = null;
  assert.strictEqual(ui.wait(), true);
  assert.strictEqual(ui.pointer({ type: 'pointermove', pointerType: 'touch', clientX: 950, clientY: 700 }), true);
  ui.press(1, 100);
  assert.strictEqual(ui.pointer({ type: 'pointerup', pointerType: 'touch', clientX: 600, clientY: 100 }), true, '밀어서 뒤로 가기');
  ui.press(98, 101);
  assert.strictEqual(ui.pointer({ type: 'pointerup', pointerType: 'touch', clientX: 100, clientY: 100, composedPath: () => [{ tagName: 'SPAN' }, { tagName: 'A', href: '/x' }] }), true, '링크를 누르고 떠날 때는 부르지 않는다');
  assert.strictEqual(ui.pointer({ type: 'pointerup', pointerType: 'touch', clientX: 100, clientY: 100 }), false);
  assert.ok(ui.touched('keydown', 100) && ui.touched('wheel', 1500) && !ui.touched('wheel', 100), '돌아온 직후의 wheel은 밀던 관성');
  env.settings.pageButtonIdleSec = 0;
  ui.pointer({ type: 'pointermove', pointerType: 'mouse', clientX: 950, clientY: 700 });
  assert.strictEqual(ui.wait(), false, '0이면 숨기지 않는다');
});

test('같은 페이지인지: #은 페이지 안의 이동이지만 #/로 화면을 바꾸는 사이트는 다른 페이지다', () => {
  const key = (hash) => load(['pageKeyOf']).pageKeyOf(`https://a.b/x?q${hash}`);
  assert.ok(key('') === key('#sec') && key('') === 'https://a.b/x?q');
  assert.ok(key('#/1') !== key('#/2') && key('#!/1') !== key(''));
  assert.ok(!/location\.pathname \+ location\.search(?!; \/\/ 해시)/.test(src), '주소를 따로 비교하면 판단이 어긋난다');
});

test('페이지 버튼: 위아래로 밀었는데 페이지가 움직이지 않으면 나온다', () => {
  const run = ({ from = 0, to = from, x = 0, y = 40, height = 2000, fingers = 1, inner } = {}) => {
    let woke = 0;
    const window = { scrollY: from, innerHeight: 800 }, document = { documentElement: { scrollHeight: height } };
    const { onPageSwipe } = load(['onPageSwipe', 'pageScrollY'], { swipe: null, window, document, wakePageButton: () => { woke++; } });
    const touch = (type, clientX, clientY) => onPageSwipe({ type, touches: { length: fingers }, changedTouches: [{ clientX, clientY }] });
    touch('touchstart', 100, 300);
    window.scrollY = to;
    onPageSwipe({ type: 'scroll', target: inner ? {} : document });
    touch('touchend', 100 + x, 300 + y);
    return woke;
  };
  assert.strictEqual(run(), 1, '맨 위에서 아래로');
  assert.strictEqual(run({ to: -60 }), 1, '맨 위에서 더 당겨 튕긴 것');
  assert.strictEqual(run({ height: 700, y: -40 }), 1, '스크롤이 없는 페이지에서 위로');
  assert.strictEqual(run({ from: 1200, to: 1260, y: -40 }), 1, '맨 아래에서 더 민 것');
  assert.strictEqual(run({ from: 500, to: 540, y: -40 }), 0, '읽어 내려가는 중');
  assert.strictEqual(run({ y: 10 }), 0, '톡 친 것');
  assert.strictEqual(run({ x: 80 }), 0, '옆으로 민 것 — 뒤로 가기, 사진 넘기기');
  assert.strictEqual(run({ fingers: 2 }), 0, '확대');
  assert.strictEqual(run({ inner: true }), 0, '페이지 안의 상자를 스크롤한 것');
});

test('페이지 버튼: 어떻게 옮기든 움직임 없이 바로 보인다', () => {
  const on = {}, env = { key: 'a', length: 1, tick: null, snaps: 0 };
  const el = { style: {}, getBoundingClientRect: () => { if (el.style.transition === 'none') env.snaps++; } };
  const deps = {
    window: { scrollY: 0, addEventListener: (name, fn) => { on[name] = fn; } }, pageUi: () => el, PAGE_BUTTON_ID: 'x', AUTO: { NAV_CLICK_MS: 1000 },
    history: { get length() { return env.length; } }, pageKey: () => env.key, renderPageButton: () => {}, onPageSwipe: 0, onPageScroll: 0, onPagePointer: 0, onPageTouched: 0,
    leaveManual: () => { env.left = (env.left || 0) + 1; }, onPageRevived: () => { env.revived = true; },
    chatUi: null, forgetPage: () => { env.forgot = (env.forgot || 0) + 1; }, pageButtonIdleSec: () => 0, setTimeout: () => 1, clearTimeout: () => {}, setInterval: (fn) => { env.tick = fn; return 1; }, clearInterval: () => { env.tick = null; },
  };
  const page = new Function(...Object.keys(deps), `let lastScrollY, movedAt, shownView, moveTimer, noticeMove, lateButtonTimer, tapWakeTimer, pageButtonIdleTimer, pageButtonHidden = true, pageNo = 0;
    ${['checkPageMove', 'setupPageButton', 'onPopState', 'onPageMoved', 'showButtonsNow', 'wakePageButton', 'watchPageMove', 'isLinkPress', 'isRouteChange'].map(extract).join('\n')}
    setupPageButton();
    return { check: checkPageMove, no: () => pageNo, hidden: () => pageButtonHidden, hide: () => { pageButtonHidden = true; } };`)(...Object.values(deps));
  const appears = (fn) => { page.hide(); const before = env.snaps; fn(); return !page.hidden() && env.snaps === before + 1; };
  const click = (link, key, length) => { on.click({ isTrusted: true, composedPath: () => (link ? [{ tagName: 'A', href: 'x' }] : []) }); env.key = key; env.length = length; env.tick(); };
  assert.ok(!page.hidden() && env.snaps === 1, '새로 읽은 페이지');
  assert.ok(appears(on.pagehide), '떠날 때 미리 보이게 해 둔다');
  assert.ok(!appears(() => on.pageshow({ persisted: false })));
  assert.ok(appears(() => on.pageshow({ persisted: true })), '멈춰 있던 페이지로 뒤로 가기');
  assert.ok(appears(() => click(true, 'b', 2)), '화면만 바꾸는 사이트에서 새 화면으로');
  assert.ok(!appears(on.popstate), '페이지 안의 이동(#)');
  assert.ok(!env.forgot, '목차 링크를 눌러도 번역 기록을 버리지 않는다');
  assert.ok(appears(() => { env.key = 'a'; on.popstate(); }), '화면만 바꾸는 사이트에서 뒤로');
  assert.strictEqual(env.forgot, 1);
  assert.ok(appears(() => click(true, 'c', 2)), '뒤로 갔다가 새 화면으로 — 방문 기록 수가 그대로');
  assert.ok(!appears(() => click(false, 'c2', 2)), '스크롤에 맞춰 주소만 고쳐 쓰는 사이트');
  assert.ok(appears(() => click(false, 'd', 3)), '링크가 아닌 버튼으로 이동');
  for (let i = 0; i < 20 && env.tick; i++) env.tick();
  const no = page.no();
  assert.ok(!appears(() => { env.key = 'd2'; page.check(); }) && page.no() === no, '스크롤에 맞춰 주소만 고쳐 쓴 것');
  assert.ok(!appears(page.check), '그 주소를 다음 비교의 기준으로 삼는다');
  assert.ok(appears(() => { env.key = 'e'; env.length = 4; page.check(); }) && page.no() === no + 1, '누르지 않았는데 옮긴 사이트');
  on.pageshow({ persisted: true });
  assert.strictEqual(page.no(), no + 1, '멈춰 있던 페이지로 돌아온 것은 같은 화면이다');
  assert.ok(env.revived && env.left === page.no(), '화면이 바뀔 때마다 앞 화면의 번역을 멈춘다');
});

test('페이지 버튼: 앞 화면에서 번역한 메뉴가 남아 있어도 번역된 페이지로 보지 않는다', () => {
  const at = (page) => ({ parent: { isConnected: true }, unit: { page } }), records = [at(0)];
  const node = { isConnected: true }, originalMap = new Map();
  const { hasTranslation } = load(['hasTranslation'], { pageNo: 1, unitUndoRecords: records, originalMap, translatedNodes: new Set([node]) });
  assert.ok(!hasTranslation() && hasTranslation(true));
  originalMap.set('a', { node, unit: { page: 0 } });
  assert.ok(!hasTranslation(), '서식 복구로 번역한 글');
  records.push(at(1));
  assert.ok(hasTranslation(), '새 화면을 번역하면');
});

// ── 선택 번역 ───────────────────────────────────────────

test('선택 번역: 번역할 글이 있을 때만, 줄은 유지하고 공백은 정리한다', () => {
  const { selectionText } = load(['selectionText', 'countAllLetters', 'countUnicodeRange', 'isAlreadyKorean']);
  assert.strictEqual(selectionText('  Hello   world \n\n  Next\tline '), 'Hello world\nNext line');
  assert.strictEqual(selectionText(' 123 — '), '');
  assert.strictEqual(selectionText('이미 한국어 문장입니다'), '');
});

test('선택 번역: 짧게 선택하면 앞뒤 글을 함께 보낸다', () => {
  const { selectionContext: f } = load(['selectionContext'], { SELECTION_CONTEXT_CHARS: 500 });
  assert.strictEqual(f('bank', 'We sat on the  bank of the river.'), 'We sat on the bank of the river.');
  assert.strictEqual(f('Same text', 'Same text'), '');
  assert.strictEqual(f('x'.repeat(201), 'x'.repeat(400)), '');
  const long = f('target', 'a '.repeat(1000) + 'target' + ' b'.repeat(1000));
  assert.ok(long.length === 500 && long.includes('target'));
});

test('선택 번역: 말풍선은 아래 → 위 → 화면 안쪽 순으로 자리를 잡는다', () => {
  const { placeBox } = load(['placeBox']);
  const view = { width: 400, height: 800 }, size = { width: 200, height: 100 };
  const at = (top, bottom, left) => { const r = placeBox({ top, bottom, left }, size, view, 8); return `${r.left},${r.top}`; };
  assert.strictEqual(at(100, 120, 50), '50,128');
  assert.strictEqual(at(700, 720, 390), '188,592', '오른쪽도 넘지 않음');
  assert.strictEqual(at(0, 800, 0), '12,688');
});

const loadJobs = (jobs, inView) => {
  const log = [];
  const api = new Function('log', 'selectionJobs', 'inView', `
    const document = { hidden: false }, pageUi = () => null, fadeOut = () => {}, SELECTION_MAX_RETRIES = 3, BUBBLE_ID = 'b';
    let openJob = null, bubbleOffset = null, selectionTarget = null;
    const paragraphs = [];
    const sendToBackground = (m) => log.push(m.action + m.requestId), renderJobs = () => {};
    const isJobInView = () => inView, openBubble = (job) => { openJob = job; job.seen = true; log.push('열림' + job.id); };
    ${['textJobs', 'finishSelectionRequest', 'stopJobPing', 'removeJob', 'closeBubble', 'unseenJobs', 'onSelectionPing'].map(extract).join('\n')}
    return { finishSelectionRequest, removeJob, closeBubble, unseenJobs, onSelectionPing, ids: () => selectionJobs.map((j) => j.id).join() };`)(log, jobs, inView);
  return { ...api, log };
};
const waitingJob = (id) => ({ id, state: 'waiting', seen: false, retries: 0, range: { collapsed: false }, keepalive: { stop() {} } });

test('문단 원문: 선택이 걸친 문단만 고르고, 경계에 닿기만 한 문단은 뺀다', () => {
  const p = [0, 1, 2].map((i) => ({ i, nodeType: 3, length: 10, isConnected: true, contains(n) { return n === this; } }));
  const unitUndoRecords = p.map((n) => ({ insertedNodes: [n], unit: { block: n.i } }));
  const { translatedBlocksIn } = load(['translatedBlocksIn', 'isNodeSelected'], { showingOriginal: false, unitUndoRecords });
  const pick = (a, startOffset, b, endOffset) => translatedBlocksIn({
    startContainer: p[a], startOffset, endContainer: p[b], endOffset, intersectsNode: (n) => n.i >= a && n.i <= b,
  }).join();
  assert.strictEqual(pick(1, 2, 1, 5), '1');
  assert.strictEqual(pick(0, 3, 2, 4), '0,1,2');
  assert.strictEqual(pick(1, 2, 2, 0), '1', '다음 문단의 첫머리');
  assert.strictEqual(pick(0, 10, 1, 4), '1', '앞 문단의 끝');
  unitUndoRecords[1].translated = [];
  assert.strictEqual(pick(0, 3, 2, 4), '0,2', '이미 원문인 문단');
});

test('선택 번역: 말풍선을 닫아도 번역은 남고, ×를 눌러야 취소된다', () => {
  const [a, b] = [waitingJob(1), waitingJob(2)];
  const f = loadJobs([a, b], true);
  f.finishSelectionRequest(1, '번역');
  f.closeBubble();
  assert.strictEqual(f.ids(), '1,2');
  f.removeJob(b);
  f.finishSelectionRequest(2, '늦은 답');
  assert.strictEqual(f.log.join(), '열림1,cancel-text2');
  assert.strictEqual(f.ids(), '1');
});

test('선택 번역: 지나쳤거나 다른 말풍선을 읽는 중이면 알림으로 알린다', () => {
  const away = loadJobs([waitingJob(1)], false);
  away.finishSelectionRequest(1, '번역');
  assert.strictEqual(away.log.join() + away.unseenJobs().length, '1');
  const busy = loadJobs([waitingJob(1), waitingJob(2)], true);
  busy.finishSelectionRequest(1, '번역');
  busy.finishSelectionRequest(2, '번역');
  assert.strictEqual(busy.log.join(), '열림1');
  assert.strictEqual(busy.unseenJobs().map((j) => j.id).join(), '2');
});

test('선택 번역: 실패한 것은 말풍선을 닫으면 잊는다', () => {
  const f = loadJobs([waitingJob(1)], true);
  f.finishSelectionRequest(1, null, '실패');
  f.closeBubble();
  assert.strictEqual(f.ids(), '');
});

test('선택 번역: 핑으로 결과를 받고, 요청이 사라졌으면 세 번까지 다시 보낸다', () => {
  const job = waitingJob(1);
  const f = loadJobs([job], true);
  let sent = 0;
  const ping = (r) => f.onSelectionPing(1, r, () => { sent += 1; });
  ping(undefined);
  ping({ known: true });
  assert.strictEqual(sent, 0);
  for (let i = 0; i < 3; i++) ping({ known: false });
  assert.strictEqual(`${sent} ${job.state}`, '3 waiting');
  ping({ known: false, result: { text: '번역' } });
  ping({ known: false });
  assert.strictEqual(`${sent} ${job.state} ${job.result}`, '3 done 번역', '끝난 뒤의 핑은 무시');
  const lost = waitingJob(2);
  const g = loadJobs([lost], true);
  for (let i = 0; i < 4; i++) g.onSelectionPing(2, { known: false }, () => {});
  assert.strictEqual(lost.state, 'error');
});

test('선택 번역: 알림 문구', () => {
  const { toastText } = load(['toastText']);
  const [ok, bad] = [{ state: 'done' }, { state: 'error' }];
  assert.strictEqual(toastText([ok]), '번역 완료 · 보기');
  assert.strictEqual(toastText([bad]), '번역 실패 · 보기');
  assert.strictEqual(toastText([ok, ok]), '번역 2개 완료 · 보기');
  assert.strictEqual(toastText([ok, bad]), '번역 2개 · 실패 1 · 보기');
});

// ── 질문하기 (챗봇) ──────────────────────────────────────

test('질문하기: 묻기는 지금 페이지의 대화를, 다시 보기는 진행 중인 대화를 연다', () => {
  const { pickChat } = load(['pickChat']);
  const turn = (state, seen) => [{ state, seen }];
  const list = [
    { id: 'old', url: 'x', turns: turn('done', true) },
    { id: 'here', url: 'p', turns: turn('done', true) },
    { id: 'busy', url: 'y', turns: turn('waiting', false) },
  ];
  assert.strictEqual(pickChat(list, 'ask', 'p'), 'here');
  assert.strictEqual(pickChat(list, 'ask', 'new'), null, '새 페이지에서는 새 대화');
  assert.strictEqual(pickChat(list, 'resume', 'p'), 'busy');
  assert.strictEqual(pickChat(list.slice(0, 1), 'resume', 'p'), 'old');
});

test('질문하기: 버튼 글자', () => {
  const { chatLauncherLabel } = load(['chatLauncherLabel', 'isChatBusy']);
  const chat = (state, seen, phase) => ({ turns: [{ state, seen, phase }] });
  assert.strictEqual(chatLauncherLabel([chat('done', false, 'writing'), chat('waiting', false, 'thinking')], false), '생각 중…');
  assert.strictEqual(chatLauncherLabel([chat('waiting', false, ''), chat('waiting', false, 'writing')], false), '답변 중…');
  assert.strictEqual(chatLauncherLabel([chat('done', false)], false), '답변 완료');
  assert.strictEqual(chatLauncherLabel([chat('error', false)], false), '답변 실패');
  assert.strictEqual(chatLauncherLabel([chat('done', false), chat('error', false)], false), '답변 완료', '누르면 열리는 대화를 따른다');
  assert.strictEqual(chatLauncherLabel([chat('error', true)], false), '대화');
  assert.strictEqual(chatLauncherLabel([chat('done', true)], false), '대화');
  assert.strictEqual(chatLauncherLabel([], true), '질문');
  assert.strictEqual(chatLauncherLabel([], false), '');
});

test('질문하기: 답의 마크다운을 블록으로 나눈다', () => {
  const { markdownBlocks } = load(['markdownBlocks', 'tableCells']);
  const same = (text, expected) => assert.strictEqual(JSON.stringify(markdownBlocks(text)), JSON.stringify(expected), text);
  same('## 제목\n첫 줄\n둘째 줄\n\n다음 문단', [
    { type: 'heading', level: 2, text: '제목' }, { type: 'text', text: '첫 줄\n둘째 줄' }, { type: 'text', text: '다음 문단' }]);
  same('1. 하나\n\n   설명\n   - 안쪽\n2. 둘\n\n끝', [
    { type: 'item', depth: 0, mark: '1.', text: '하나\n설명' }, { type: 'item', depth: 1, mark: '•', text: '안쪽' },
    { type: 'item', depth: 0, mark: '2.', text: '둘' }, { type: 'text', text: '끝' }]);
  same('| 가 | 나 |\n|---|:-:|\n| 1 | a\\|b |\n뒤', [{ type: 'table', rows: [['가', '나'], ['1', 'a|b']] }, { type: 'text', text: '뒤' }]);
  same('> 인용\n> - 둘\n---', [
    { type: 'quote', blocks: [{ type: 'text', text: '인용' }, { type: 'item', depth: 0, mark: '•', text: '둘' }] }, { type: 'rule' }]);
  // 코드 안의 기호는 그대로 두고, 아직 닫히지 않은 코드도 받는다
  same('```js\n# a\n\n- b\n```\n글', [{ type: 'code', text: '# a\n\n- b' }, { type: 'text', text: '글' }]);
  same('```\nx = 1', [{ type: 'code', text: 'x = 1' }]);
  same('**굵게** 시작\n#해시태그 | 표 아님', [{ type: 'text', text: '**굵게** 시작\n#해시태그 | 표 아님' }]);
});

test('질문하기: 써지는 중인 굵은 글씨는 미리 닫는다', () => {
  const { closeBold } = load(['closeBold']);
  assert.strictEqual(closeBold('- **가**\n- 나는 **다 '), '- **가**\n- 나는 **다**');
  assert.strictEqual(closeBold('**가*'), '**가**');
  assert.strictEqual(closeBold('**가**'), '**가**');
  assert.strictEqual(closeBold('- **'), '- ');
  assert.strictEqual(closeBold('**가** 나'), '**가** 나');
});

test('질문하기: 줄 안의 서식을 읽고, 주소와 사진은 글로만 남긴다', () => {
  const { markdownInline } = load(['markdownInline']);
  const show = (text) => markdownInline(text).map((p) => (p.style ? `[${p.style}:${p.text}]` : p.text)).join('');
  assert.strictEqual(show('**"달"**은 `a*b*c` *참* ~~옛~~'), '[bold:"달"]은 [code:a*b*c] [italic:참] [strike:옛]');
  assert.strictEqual(show('**굵은 `코드`와 *기울임***'), '[bold:굵은 ][bold code:코드][bold:와 ][bold italic:기울임]');
  assert.strictEqual(show('2*3*4, a * b * c, snake_case_name, **안 닫힘'), '2*3*4, a * b * c, snake_case_name, **안 닫힘');
  assert.strictEqual(show('\\*별\\* 가<br>나 <b>태그</b>'), '*별* 가\n나 <b>태그</b>');
  assert.strictEqual(show('[문서](https://a.b/c) ![그림](https://a.b/x.png?q=1)'), '문서 (https://a.b/c) 그림 (https://a.b/x.png?q=1)');
});

test('질문 버튼: 어디서나 아이콘이고 번역 버튼과 함께 숨으며, 끄면 없앤다', () => {
  const run = (hasPageButton, chatButton, state, phase) => {
    const on = {};
    const launcher = {
      setAttribute: (name, value) => { on[name] = value; },
      classList: { toggle: (name, value) => { on[name] = value; } },
    };
    const ui = { launcher, panel: { hidden: true }, host: { isConnected: true, remove: () => { on.removed = true; } } };
    const { renderChatLauncher } = load(['renderChatLauncher', 'formatShortcut', 'chatLauncherLabel', 'isChatBusy'], {
      settings: { chatButton, shortcutChat: 'Alt+KeyX' }, PAGE_BUTTON_ID: 'b',
      document: {}, pageUi: () => (hasPageButton ? {} : null), chatList: state ? [{ turns: [{ state, phase }] }] : [], chatOpen: false, chatUi: ui,
      pageButtonHidden: true, chatLauncherCalled: false, lastLauncherLabel: '', callChatLauncher: () => {}, showChatPanel: () => {}, withoutObserving: (fn) => fn(), buildChatUi: () => ui,
    });
    renderChatLauncher();
    return { ...on, state: ['thinking', 'writing', 'ready', 'unanswered'].filter((c) => on[c]).join(), title: launcher.title };
  };
  const idle = run(true, true);
  assert.strictEqual(idle.state, '');
  assert.strictEqual(idle.title, '이 페이지에 질문하기 (⌥X)');
  assert.ok(idle.raised && idle.away);
  const alone = run(false, true);
  assert.ok(!alone.removed && !alone.raised, '한국어 페이지처럼 번역 버튼이 없어도 뜬다');
  const busy = run(true, true, 'waiting');
  assert.ok(busy.state === 'thinking' && busy.away, '답을 기다리는 동안에도 함께 숨는다');
  assert.strictEqual(busy['aria-label'], '생각 중…', '화면을 읽어 주는 기능에는 글로');
  assert.strictEqual(run(true, true, 'waiting', 'writing').state, 'writing');
  assert.strictEqual(run(true, true, 'done').state, 'ready');
  assert.strictEqual(run(true, true, 'error').state, 'unanswered');
  assert.ok(run(false, false).removed);
});

test('질문 버튼: 숨어 있어도 답이 오면 한 번 나왔다가 같은 시간 뒤에 숨는다', () => {
  const env = { label: '생각 중…', hidden: false, open: false, on: {}, timer: null };
  const render = new Function('env', `
    const settings = { pageButtonIdleSec: 3 }, PAGE_BUTTON_ID = 'b', chatList = [], pageButtonHidden = true;
    const pageUi = () => ({}), document = { get hidden() { return env.hidden; } };
    const setTimeout = (fn, ms) => { env.timer = fn; env.ms = ms; return 1; }, clearTimeout = () => { env.timer = null; };
    const chatLauncherLabel = () => env.label, isPointingAtButtons = () => false, withoutObserving = (fn) => fn(), showChatPanel = () => {};
    const chatUi = { panel: {}, host: { isConnected: true }, launcher: { setAttribute() {}, classList: { toggle: (c, v) => { env.on[c] = v; } } } };
    let chatLauncherCalled = false, chatLauncherTimer = null, lastLauncherLabel = '';
    ${['pageButtonIdleSec', 'callChatLauncher', 'renderChatLauncher'].map(extract).join('\n').replace(/\bchatOpen\b/g, 'env.open')}
    return renderChatLauncher;`)(env);
  render();
  assert.ok(env.on.away, '생각 중에도 숨어 있다');
  env.label = '답변 중…';
  render();
  assert.ok(!env.on.away, '답이 시작되면 나온다');
  env.timer();
  assert.ok(env.on.away);
  env.label = '답변 완료';
  render();
  assert.ok(!env.on.away && env.ms === 3000);
  env.timer();
  assert.ok(env.on.away);
  env.timer = null;
  render();
  assert.ok(env.on.away && !env.timer, '다시 그려도 또 나오지 않는다');
  env.label = '생각 중…'; render();
  env.label = '답변 실패'; render();
  assert.ok(!env.on.away, '실패해도 나온다');
  env.timer();
  env.label = '생각 중…'; render();
  env.label = '답변 완료'; env.hidden = true; render();
  assert.ok(!env.on.away && !env.timer, '다른 탭을 보는 동안에는 시간을 세지 않는다');
});

test('질문 창: 내려가는 애니메이션이 끝난 뒤에 숨기고, 그 사이 다시 열면 숨기지 않는다', () => {
  const on = new Set();
  let covered = '';
  const panel = {
    hidden: false, style: { getPropertyValue: () => covered, removeProperty() {} },
    classList: {
      add: (c) => on.add(c), remove: (...cs) => cs.forEach((c) => on.delete(c)), contains: (c) => on.has(c),
      toggle: (c, value) => (value ? on.add(c) : on.delete(c)),
    },
  };
  const timers = [];
  const show = new Function('chatUi', 'setTimeout', `
    let chatOpen; const CHAT_CLOSE_MS = 200, renderChatLauncher = () => {};
    ${extract('showChatPanel')}
    return (open) => { chatOpen = open; showChatPanel(); };`)({ panel }, (fn) => timers.push(fn));
  show(false); show(false);
  assert.strictEqual(timers.length, 1, '다시 그려도 한 번만 닫는다');
  assert.ok(!panel.hidden && on.has('closing') && !on.has('still'));
  show(true);
  timers.pop()();
  assert.ok(!panel.hidden && !on.has('closing'), '닫히는 중에 다시 열었다');
  show(false);
  timers.pop()();
  assert.ok(panel.hidden && !on.has('closing'));
  show(true);
  covered = '336px';
  show(false);
  assert.ok(on.has('still'), '키보드가 떠 있으면 미끄러지지 않고 흐려진다');
});

test('질문 창: 윗부분을 충분히 끌어내리거나 빠르게 튕기면 닫고, 아니면 제자리로 돌린다', () => {
  let size = null;
  const run = (moves, type = 'pointerup', up = {}, tall = false, high = 740) => {
    const on = {};
    const head = { addEventListener: (name, fn) => { on[name] = fn; }, setPointerCapture() {} };
    const panel = {
      tall, style: { getPropertyValue: () => '', setProperty() {}, removeProperty() {} },
      classList: { contains: () => panel.tall, toggle: (_, on) => { panel.tall = on; } },
      get offsetHeight() { return panel.tall ? high : 600; },
    };
    let closed = false;
    const { setupChatDrag } = load(['setupChatDrag', 'chatDragEnd'], { chatOpen: true, isTouchDevice: () => true, closeChat: () => { closed = true; }, setTimeout: () => 1, clearTimeout: () => {} });
    setupChatDrag(head, panel);
    on.pointerdown({ isPrimary: true, button: 0, clientX: 0, clientY: 0, timeStamp: 0 });
    let last;
    moves.forEach(([x, y, at]) => { last = { clientX: x, clientY: y, timeStamp: at, pointerId: 1 }; on.pointermove(last); });
    on[type]({ ...last, ...up, type });
    let blocked = false;
    on.click({ detail: 1, stopPropagation() {}, preventDefault: () => { blocked = true; } });
    size = panel.tall ? 'tall' : 'low';
    return [closed, panel.style.transform, blocked].join();
  };
  assert.strictEqual(run([[0, 60, 200], [0, 130, 600]]), 'true,translateY(130px),true', '충분히 내림');
  assert.strictEqual(run([[0, 20, 20], [0, 50, 40]]), 'true,translateY(50px),true', '빠르게 튕김');
  assert.strictEqual(run([[0, 30, 200], [0, 50, 600]]), 'false,none,true', '조금만 내림');
  assert.strictEqual(run([[0, 3, 20]], 'pointerup', { clientY: 200, timeStamp: 600 }), 'true,translateY(200px),true', '중간 움직임이 빠져도 뗀 자리로 판단');
  assert.strictEqual(run([[0, 60, 200], [0, 130, 600]], 'pointercancel'), 'false,none,true');
  assert.strictEqual(run([[40, 10, 100], [90, 150, 300]]), 'false,,false', '옆으로 밀기는 무시');
  assert.strictEqual(run([[2, 3, 50]]), 'false,,false', '그냥 누르면 버튼이 눌린다');
  const sized = (...args) => { const [closed] = run(...args).split(','); return closed === 'true' ? 'close' : size; };
  const up = [[0, -60, 200], [0, -100, 600]];
  assert.strictEqual(sized(up), 'tall', '위로 끌면 커진다');
  assert.strictEqual(sized([[0, -20, 20], [0, -40, 40]]), 'tall', '위로 튕김');
  assert.strictEqual(sized([[0, -20, 200], [0, -40, 600]]), 'low', '조금만 올림');
  assert.strictEqual(sized(up, 'pointerup', {}, false, 600), 'low', '키보드가 떠서 더 커질 자리가 없다');
  const fromTall = (moves) => sized(moves, 'pointerup', {}, true);
  assert.strictEqual(fromTall([[0, 60, 200], [0, 110, 600]]), 'low', '큰 창을 내리면 먼저 작아진다');
  assert.strictEqual(fromTall([[0, 20, 20], [0, 50, 40]]), 'low', '튕겨도 닫히지 않는다');
  assert.strictEqual(fromTall([[0, 20, 200], [0, 40, 600]]), 'tall');
  assert.strictEqual(fromTall([[0, 200, 200], [0, 270, 600]]), 'close', '끝까지 내리면 닫는다');
});

test('자동 번역 진행률: 적용된 만큼 차고, 끝나면 내리되 수동 번역의 표시는 건드리지 않는다', () => {
  const env = { auto: null, manualRunning: false, log: [], timer: null };
  const render = new Function('env', `
    let autoProgressTimer = null; const progressState = { visible: false };
    const setTimeout = (fn, ms) => { env.timer = fn; return 1; }, clearTimeout = () => { env.timer = null; };
    const withoutObserving = (fn) => fn();
    const updateProgressBar = (percent) => { progressState.visible = true; env.log.push(percent); };
    const hideProgressBar = () => { progressState.visible = false; env.log.push('hide'); };
    const showAdded = (n) => env.log.push('+' + n), renderPageButton = () => {};
    ${extract('renderAutoProgress').replace(/\bauto\b/g, 'env.auto').replace(/\bmanualRunning\b/g, 'env.manualRunning')}
    return renderAutoProgress;`)(env);
  const fire = () => { const fn = env.timer; env.timer = null; if (fn) fn(); };
  render(); fire();
  assert.strictEqual(env.log.join(), '', '할 일이 없으면 띄우지 않는다');
  const batch = { ids: ['a', 'b', 'c', 'd'], done: new Set() };
  env.auto = { inFlight: batch, queue: new Set(), finished: 0, shownTotal: 0 };
  render();
  assert.strictEqual(env.log.join(), '', '금방 끝날 수 있으니 잠시 기다린다');
  batch.done.add('a');
  fire();
  batch.done.add('b');
  render();
  assert.strictEqual(env.log.join(), '25,50');
  env.auto.inFlight = null;
  render();
  env.manualRunning = true;
  fire();
  assert.strictEqual(env.log.join(), '25,50', '그 사이 시작한 수동 번역의 표시를 내리지 않는다');
  env.manualRunning = false;
  render(); fire();
  assert.strictEqual(env.log.join(), '25,50,hide');
});

test('자동 번역 진행률: 글이 추가되면 배지를 띄우고 되감기며, 묶음이 이어져도 0부터 다시 돌지 않는다', () => {
  const env = { log: [], timer: null };
  const render = new Function('env', `
    let autoProgressTimer = null, manualRunning = false; const progressState = { visible: false };
    const setTimeout = (fn) => { env.timer = fn; return 1; }, clearTimeout = () => { env.timer = null; };
    const withoutObserving = (fn) => fn();
    const updateProgressBar = (percent) => { progressState.visible = true; env.log.push(Math.round(percent)); };
    const hideProgressBar = () => { progressState.visible = false; };
    const showAdded = (n) => env.log.push('+' + n), renderPageButton = () => {};
    ${extract('renderAutoProgress').replace(/\bauto\b/g, 'env.auto')}
    return renderAutoProgress;`)(env);
  const first = { ids: ['a', 'b'], done: new Set(['a']) };
  env.auto = { inFlight: first, queue: new Set(), finished: 0, shownTotal: 0 };
  render(); env.timer();
  env.auto.queue = new Set(['c', 'd']);
  render();
  assert.strictEqual(env.log.join(), '50,25,+2', '처음 뜰 때는 배지가 없다');
  env.auto.finished = 2;
  env.auto.queue.clear();
  env.auto.inFlight = { ids: ['c', 'd'], done: new Set() };
  render();
  assert.strictEqual(env.log.join(), '50,25,+2,50', '다음 묶음은 이어서 — 같은 글을 또 추가됐다고 하지 않는다');
  env.auto.inFlight = null;
  render(); env.timer();
  assert.strictEqual(env.auto.finished, 0, '표시기를 내리면 새로 센다');
});

test('배선: 묶음을 보낼 때 대기열에서 뺀 뒤 진행률을 그린다 (같은 글을 두 번 세지 않게)', () => {
  const fn = extract('sendAutoBatch');
  assert.ok(fn.indexOf('a.queue.delete(id)') < fn.indexOf('renderAutoProgress()'));
});

test('수동 번역 도중 나타난 글: 끼워 넣기를 요청하고, 거절되면 되돌려 두었다가 다시 시도한다', () => {
  const run = (response) => {
    const unit = { spot: {}, text: 'New' };
    const env = { log: [], auto: { queue: new Set(['u']), churned: new WeakSet(), spotCount: new Map(), pendingSince: new Map() } };
    new Function('env', 'unit', `
      const auto = env.auto, unitMap = new Map([['u', unit]]), AUTO = { RETRY_MS: 3000 };
      const chrome = { runtime: { sendMessage: (m, cb) => { env.sent = m; env.joining = auto.joining; cb(env.response); } } };
      const withoutObserving = (fn) => fn(), showAdded = (n) => env.log.push('+' + n), scheduleAutoFlush = (ms) => env.log.push(ms);
      env.response = ${JSON.stringify(response)};
      ${extract('countSpots')}
      ${extract('joinManualTranslation')}
      joinManualTranslation(['u']);`)(env, unit);
    assert.ok(env.sent.join && env.joining && !env.auto.joining);
    return [env.log.join(), env.auto.queue.has('u')].join('|');
  };
  assert.strictEqual(run({ accepted: true }), '+1,|false');
  assert.strictEqual(run({ accepted: false }), '3000|true');
});

test('사진 버튼의 유리: 사진이 실제로 그려진 자리를 찾고, 가운데는 휘지 않는다', () => {
  const at = (objectFit, objectPosition) => {
    const { paintedImageBox } = load(['paintedImageBox'], {
      getComputedStyle: () => ({ objectFit, objectPosition, borderLeftWidth: '10px', borderTopWidth: '0px' }),
    });
    const b = paintedImageBox({
      naturalWidth: 400, naturalHeight: 100, getBoundingClientRect: () => ({ left: 0, top: 0, right: 210, bottom: 100 }),
    });
    return [b.x, b.y, b.width, b.height].join();
  };
  assert.strictEqual(at('fill'), '10,0,200,100');
  assert.strictEqual(at('cover', '50% 50%'), '-90,0,400,100');
  assert.strictEqual(at('contain', '0% 100%'), '10,50,200,50');
  assert.strictEqual(at('none', '5px 0px'), '15,0,400,100');
  const { glassBend } = load(['glassBend']);
  assert.strictEqual(glassBend(0.3), 1);
  assert.strictEqual(glassBend(1), 0.5);
});

test('renderChatPresets: 쓰는 중·목록·이전 페이지의 대화에서는 숨기고, 누르면 그 질문을 보낸다', () => {
  const sent = [];
  let photo;
  const run = (over) => {
    photo = {};
    const presets = { dataset: {}, replaceChildren(...els) { this.els = els; } };
    const { renderChatPresets } = load(['renderChatPresets', 'chatPresetList', 'attachedImages'], {
      chatUi: { presets, photo, input: { value: over.typed || '' } }, chatOpen: true, chatView: over.view || 'talk',
      chatQuote: over.quote || null,
      chatList: [{ id: 'c', url: over.url || 'here', turns: over.turns || [] }], chatCurrent: 'c', chatPageUrl: () => 'here',
      settings: { imageButton: over.imageButton, chatPresets: 'presets' in over ? over.presets : ['요약해줘', ' '], imagePresets: ['사진 설명'] },
      chatButton: (cls, text, onPress) => ({ text, onPress }), sendQuestion: (q) => sent.push(q),
    });
    renderChatPresets();
    return presets;
  };
  const shown = run({});
  assert.strictEqual(shown.hidden, false);
  assert.strictEqual(shown.els.map((e) => e.text).join('|'), '요약해줘');
  assert.strictEqual(photo.hidden, false);
  shown.els[0].onPress();
  assert.strictEqual(sent.join('|'), '요약해줘');
  assert.strictEqual(run({ typed: '근' }).hidden, true);
  assert.strictEqual(run({ turns: [{ state: 'waiting' }] }).hidden, true, '보낸 뒤에는 질문만 남긴다');
  assert.strictEqual(run({ turns: [{ state: 'waiting' }], quote: { images: [{ image: 'a.png' }] } }).hidden, false, '기다리는 중에 새 사진을 붙이면 보인다');
  assert.strictEqual(run({ turns: [{ state: 'done' }] }).hidden, false);
  assert.strictEqual(run({ view: 'list' }).hidden, true);
  assert.strictEqual(run({ url: 'before' }).hidden, true);
  assert.strictEqual(run({ presets: [], imageButton: false }).hidden, true);
  assert.strictEqual(run({ presets: undefined, imageButton: false }).hidden, true);
  assert.strictEqual(run({ quote: { images: [{ image: 'a.png' }] } }).els.map((e) => e.text).join('|'), '사진 설명', '사진을 붙였으면 사진용 질문');
  assert.strictEqual(photo.hidden, true, '사진을 더하는 것은 붙인 사진 옆의 +');
  assert.strictEqual(run({ presets: [] }).hidden, true);
  assert.strictEqual(photo.hidden, false, '사진 고르기는 질문 버튼이 없어도 남는다');
  run({ imageButton: false });
  assert.strictEqual(photo.hidden, true);
});

test('질문 창 크기: 끈 변만 바뀌고 정해진 범위를 넘지 않는다', () => {
  const { resizedChat } = load(['resizedChat'], {});
  const from = { width: 400, height: 600 };
  const room = { width: 1200, height: 900 };
  const run = (side, dx, dy, size = {}) => JSON.stringify(resizedChat(size, side, from, dx, dy, room));
  assert.strictEqual(run('left', -100, -50), '{"width":500}');
  assert.strictEqual(run('top', -100, -50, { width: 500 }), '{"width":500,"height":650}');
  assert.strictEqual(run('corner', -100, -50), '{"width":500,"height":650}');
  assert.strictEqual(run('corner', 900, 900), '{"width":320,"height":360}');
  assert.strictEqual(run('corner', -2000, -2000), '{"width":1168,"height":868}');
});

test('생각 내용: 펼치고 숨길 수 있고, 생각이 끝나도 펼친 채로 둔다', () => {
  const chatThinkOpen = new Set();
  const part = () => ({ textContent: '' });
  const think = { children: [part(), part()], classList: { toggle: (_, on) => { think.busy = on; } }, setAttribute() {} };
  const thinking = part();
  const { renderThinking } = load(['renderThinking', 'thinkingLabel'], { chatThinkOpen, chatUi: { answers: new Map([['t', { think, thinking }]]) } });
  const show = (turn) => {
    renderThinking({ id: 't', state: 'waiting', answer: '', thinking: 'hm', thinkMs: 0, ...turn });
    return think.hidden ? '없음' : `${think.children[0].textContent}/${think.children[1].textContent}/${thinking.hidden ? '접힘' : thinking.textContent}`;
  };
  assert.strictEqual(show({ thinking: '' }), '없음', '생각을 끄면 줄도 없다');
  assert.strictEqual(show(), '생각 중…/보기/접힘');
  assert.ok(think.busy);
  chatThinkOpen.add('t');
  assert.strictEqual(show({ thinking: 'hmm' }), '생각 중…/숨기기/hmm');
  assert.strictEqual(show({ thinking: 'hmm', answer: '답', thinkMs: 7200 }), '생각 완료됨 · 7초/숨기기/hmm', '저절로 접지 않는다');
  assert.ok(!think.busy);
  chatThinkOpen.clear();
  assert.strictEqual(show({ answer: '답', state: 'done' }), '생각 완료됨/펼치기/접힘');
  assert.strictEqual(show({ state: 'stopped' }), '생각하다 멈췄어요/보기/접힘');
});

test('생각 다이얼: 마지막에 고른 값을 쓰고, 고른 적이 없으면 설정을 따른다', () => {
  const run = (chatEffort, settings) => load(['currentChatEffort'], { chatEffort, settings }).currentChatEffort();
  assert.strictEqual(run('high', { reasoningEffort: 'low' }), 'high');
  assert.strictEqual(run('none', { reasoningEffort: 'low' }), 'none', 'off도 고른 값이다');
  assert.strictEqual(run('', { reasoningEffort: 'low' }), 'low');
});

test('생각 다이얼: 위로 밀수록 깊은 단계, 목록 밖이면 끝 단계나 그대로', () => {
  const { dialLevelAt } = load(['dialLevelAt'], { DIAL_STEP: 22 });
  assert.strictEqual(dialLevelAt(495, 500, 6), 0);
  assert.strictEqual(dialLevelAt(440, 500, 6), 2);
  assert.strictEqual(dialLevelAt(10, 500, 6), 5);
  assert.strictEqual(dialLevelAt(505, 500, 6), 0);
  assert.strictEqual(dialLevelAt(530, 500, 6), -1, '아직 다이얼 위');
});

test('사진 붙이기: 차례로 더하고, 같은 사진은 한 번, 정해진 수까지만', () => {
  const img = (src) => ({ src, currentSrc: '', alt: src, closest: () => null });
  const out = new Function(`
    let chatQuote = { text: '선택한 글' };
    const IMAGE_MAX = 2, imageAddress = (i) => i.src, textAroundImage = () => '';
    ${['attachedImages', 'imageSource', 'isAttached', 'detachImage', 'attachImage'].map(extract).join('\n')}
    return { attachImage, detachImage, list: () => attachedImages(), quote: () => chatQuote };`)();
  const a = img('a.png');
  assert.strictEqual(out.attachImage(a), '');
  assert.strictEqual(out.attachImage(a), '');
  assert.strictEqual(out.attachImage(img('b.png')), '');
  assert.ok(out.attachImage(img('c.png')).includes('2장까지'));
  assert.strictEqual(out.list().map((i) => i.image).join(), 'a.png,b.png');
  assert.ok(out.attachImage(img('')).includes('가져올 수 없'));
  out.detachImage(out.list()[0]);
  assert.strictEqual(out.list().map((i) => i.image).join(), 'b.png');
  out.detachImage(out.list()[0]);
  assert.strictEqual(out.quote(), null);
});

test('사진 고르기 표시: 같은 자리에 다른 사진이 들어오거나 잘려 안 보이면 숨긴다', () => {
  const el = { isConnected: true, currentSrc: 'a.png' };
  const run = (item, seen) => load(['isImageShowing', 'imageSource'], {
    window: { innerWidth: 400, innerHeight: 800 }, document: { elementsFromPoint: () => seen },
  }).isImageShowing(item, { left: 0, right: 100, top: 0, bottom: 100 });
  assert.strictEqual(run({ el, src: 'a.png' }, [{}, el]), true, '버튼이 위에 얹혀 있어도');
  assert.strictEqual(run({ el, src: 'b.png' }, [el]), false);
  assert.strictEqual(run({ el, src: 'a.png' }, [{}]), false);
});

test('fadeOut: 서서히 없애고, 두 번 불러도 한 번만, 사라지는 중인 것은 찾지 않는다', () => {
  const later = [];
  const on = new Set();
  const el = { classList: { add: (c) => on.add(c), contains: (c) => on.has(c) }, removed: 0, remove() { this.removed++; } };
  let asked = '';
  const { fadeOut, pageUi } = load(['fadeOut', 'pageUi'], {
    withoutObserving: (f) => f(), setTimeout: (f, ms) => later.push([f, ms]), FADE_OUT_MS: 250,
    document: { querySelector: (q) => { asked = q; return null; } },
  });
  fadeOut(null);
  fadeOut(el);
  fadeOut(el);
  assert.strictEqual(later.length, 1);
  assert.strictEqual(el.removed, 0);
  later[0][0]();
  assert.strictEqual(el.removed, 1);
  pageUi('lm-x');
  assert.strictEqual(asked, '#lm-x:not(.lm-leaving)');
  assert.ok(readContentCss().includes(`opacity ${later[0][1] / 1000}s`), 'CSS와 같은 시간');
});

test('질문 창: 터치 기기에서는 키보드를 저절로 띄우지 않는다', () => {
  const focused = (touch) => {
    let n = 0;
    load(['focusChatInput'], { isTouchDevice: () => touch, chatUi: { input: { focus: () => { n++; } } } }).focusChatInput();
    return n;
  };
  assert.strictEqual(focused(true), 0);
  assert.strictEqual(focused(false), 1);
  assert.strictEqual(src.split('input.focus(').length - 1, 1, '입력칸 포커스는 focusChatInput으로만');
});

test('sendQuestion: 보내면 붙인 사진을 떼고, 실패하면 그대로 둔다', () => {
  let message;
  // 바깥 변수(chatQuote)가 바뀌는지 봐야 해서 load 대신 직접 평가한다
  const run = (reply) => new Function('sendUntilAnswered', `
    const setTimeout = () => 1, clearTimeout = () => {}, newRequestId = () => 'ask1';
    let chatSending = false, chatView = 'talk', chatCurrent = 'c', chatQuote = { images: [{ el: 1, image: 'a.png', text: '', around: '' }, { el: 2, image: 'b.png', text: '', around: '' }] };
    const chatUi = { input: { value: '' }, hint: {}, body: {} };
    const growChatInput = () => {}, applyChats = () => {}, isTouchDevice = () => false;
    ${extract('attachedImages')}
    ${extract('sendQuestion')}
    const currentChatEffort = () => 'high', showChatNoAnswer = () => {};
    sendQuestion('번역해줘');
    return chatQuote;`)((m, done) => { message = m; done(reply); });
  assert.strictEqual(run({ chatId: 'c', chats: [] }), null);
  assert.strictEqual(message.askId, 'ask1', '다시 보내도 같은 질문임을 background가 알아본다');
  assert.strictEqual(JSON.stringify(message.images), '[{"image":"a.png","text":"","around":""},{"image":"b.png","text":"","around":""}]', '페이지 요소는 보내지 않는다');
  assert.strictEqual(run(undefined).images.length, 2);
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
