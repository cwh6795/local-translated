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

let readContentJs, exitWith;
if (typeof require === 'function') {
  const fs = require('fs');
  const path = require('path');
  readContentJs = () => fs.readFileSync(path.join(__dirname, '..', 'src', 'content.js'), 'utf8');
  exitWith = (code) => process.exit(code);
} else {
  // osascript -l JavaScript — repo 루트에서 실행해야 content.js를 찾음
  ObjC.import('Foundation');
  readContentJs = () => {
    const cwd = $.NSFileManager.defaultManager.currentDirectoryPath.js;
    const s = $.NSString.stringWithContentsOfFileEncodingError(
      cwd + '/src/content.js', $.NSUTF8StringEncoding, null);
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

// extractTextNodes()의 긴 텍스트 분할 분기와 동일한 규칙으로
// originalMap 엔트리를 구성한다 (content.js 쪽 구현과 맞춰서 유지할 것)
function buildSplitEntries(splitLongText, node, fullText) {
  const parts = splitLongText(fullText);
  const entries = [];
  parts.forEach((part, partIndex) => {
    if (/^\s*$/.test(part)) return; // 공백 조각은 번역 세그먼트가 아님
    entries.push({
      id: `t_${partIndex}`,
      text: part,
      node,
      parts,
      partIndex,
      originalFull: fullText,
    });
  });
  return entries;
}

function fillOriginalMap(originalMap, entries) {
  entries.forEach(({ id, text, node, parts, partIndex, originalFull }) => {
    originalMap.set(id, { node, originalText: text, parts, partIndex, originalFull });
  });
}

// ── 테스트 러너 ──────────────────────────────────────────

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ── splitLongText: 무손실 분할 (round-trip) ──────────────

const MAX = 1500; // CONFIG.MAX_TEXT_LENGTH와 동일해야 함

test('splitLongText: 문단(\\n) 경계 분할 후 join하면 원문과 일치', () => {
  const { splitLongText } = load(['splitLongText'], { CONFIG: { MAX_TEXT_LENGTH: MAX } });
  const text = 'A'.repeat(900) + '\n\n' + 'B'.repeat(900) + '\n' + 'C'.repeat(400);
  const parts = splitLongText(text);
  assert.ok(parts.length > 1, '분할이 일어나야 함');
  assert.strictEqual(parts.join(''), text, '조각을 이어붙이면 원문이 복원돼야 함');
});

test('splitLongText: 공백 위치 강제 분할도 무손실이어야 함 (단어 사이 공백 유실 금지)', () => {
  const { splitLongText } = load(['splitLongText'], { CONFIG: { MAX_TEXT_LENGTH: MAX } });
  const text = ('word '.repeat(800)).trim(); // 3999자, 줄바꿈 없음 → 공백 위치에서 강제 분할
  const parts = splitLongText(text);
  assert.ok(parts.length > 1, '분할이 일어나야 함');
  assert.strictEqual(parts.join(''), text, '강제 분할 시에도 공백이 유실되면 안 됨');
});

test('splitLongText: 공백 없는 초장문도 무손실 + 조각 크기 상한', () => {
  const { splitLongText } = load(['splitLongText'], { CONFIG: { MAX_TEXT_LENGTH: MAX } });
  const text = 'X'.repeat(3200);
  const parts = splitLongText(text);
  assert.strictEqual(parts.join(''), text);
  for (const p of parts) {
    assert.ok(p.length <= MAX + 1, `조각이 너무 큼: ${p.length}자`);
  }
});

// ── reassembleParts: 조각 번역 재조립 ────────────────────

test('reassembleParts: 전체 번역 시 모든 조각이 번역으로 치환되고 구분 공백은 보존', () => {
  const { reassembleParts } = load(['reassembleParts']);
  const originalParts = ['Hello world. ', '\n\n', 'Second paragraph.'];
  const translated = [];
  translated[0] = '안녕 세계.';
  translated[2] = '두 번째 문단.';
  const out = reassembleParts(originalParts, translated);
  assert.strictEqual(out, '안녕 세계. \n\n두 번째 문단.',
    '원문 조각의 끝 공백(구분자)은 번역 후에도 보존돼야 함');
});

test('reassembleParts: 누락 인덱스는 원문 조각 유지', () => {
  const { reassembleParts } = load(['reassembleParts']);
  const originalParts = ['first chunk ', 'second chunk'];
  const translated = [];
  translated[1] = '두 번째 조각';
  const out = reassembleParts(originalParts, translated);
  assert.strictEqual(out, 'first chunk 두 번째 조각');
});

// ── injectTranslations: 분할 노드 덮어쓰기 회귀 ──────────

test('injectTranslations: 분할된 노드는 모든 조각의 번역이 반영돼야 함 (마지막 조각만 남으면 안 됨)', () => {
  const originalMap = new Map();
  const translatedNodes = new WeakSet();
  const fns = load(
    ['splitLongText', 'injectTranslations'],
    { CONFIG: { MAX_TEXT_LENGTH: MAX }, console: silentConsole, Node: NodeStub, originalMap, translatedNodes },
    ['reassembleParts', 'markTranslated']
  );

  const fullText = 'A'.repeat(1600) + '\n\n' + 'B'.repeat(1600) + '\n\n' + 'C'.repeat(1600);
  const node = makeFakeTextNode(fullText);
  const entries = buildSplitEntries(fns.splitLongText, node, fullText);
  assert.ok(entries.length >= 3, `분할 세그먼트가 3개 이상이어야 함 (실제 ${entries.length}개)`);
  fillOriginalMap(originalMap, entries);

  const translations = entries.map((e, i) => ({ id: e.id, translation: `[T${i}]` }));
  fns.injectTranslations(translations);

  for (let i = 0; i < entries.length; i++) {
    assert.ok(
      node.textContent.includes(`[T${i}]`),
      `조각 ${i}의 번역([T${i}])이 최종 결과에 없음 — 덮어쓰기 유실. 최종: "${node.textContent.slice(0, 80)}..."`
    );
  }
  assert.ok(node.textContent.includes('\n\n'), '문단 구분(\\n\\n)이 보존돼야 함');
});

test('injectTranslations: 분할 노드 일부 조각 번역 누락 시 해당 조각은 원문 유지', () => {
  const originalMap = new Map();
  const translatedNodes = new WeakSet();
  const fns = load(
    ['splitLongText', 'injectTranslations'],
    { CONFIG: { MAX_TEXT_LENGTH: MAX }, console: silentConsole, Node: NodeStub, originalMap, translatedNodes },
    ['reassembleParts', 'markTranslated']
  );

  const fullText = 'A'.repeat(1600) + '\n\n' + 'B'.repeat(1600);
  const node = makeFakeTextNode(fullText);
  const entries = buildSplitEntries(fns.splitLongText, node, fullText);
  assert.ok(entries.length >= 2);
  fillOriginalMap(originalMap, entries);

  // 첫 조각만 번역이 도착한 상황
  fns.injectTranslations([{ id: entries[0].id, translation: '[ONLY]' }]);

  assert.ok(node.textContent.includes('[ONLY]'), '도착한 번역은 반영돼야 함');
  assert.ok(node.textContent.includes(entries[1].text.trim()),
    '번역이 안 도착한 조각은 원문이 유지돼야 함');
});

test('injectTranslations: 분할 없는 일반 노드는 textContent가 번역으로 교체됨', () => {
  const originalMap = new Map();
  const translatedNodes = new WeakSet();
  const fns = load(
    ['injectTranslations'],
    { console: silentConsole, Node: NodeStub, originalMap, translatedNodes },
    ['reassembleParts', 'markTranslated']
  );

  const node = makeFakeTextNode('Hello');
  originalMap.set('n1', { node, originalText: 'Hello' });
  fns.injectTranslations([{ id: 'n1', translation: '안녕' }]);
  assert.strictEqual(node.textContent, '안녕');
});

// ── undoTranslation: 분할 노드 전체 원문 복원 ────────────

test('undoTranslation: 분할된 노드도 원문 전체가 복원돼야 함 (마지막 조각만 복원되면 안 됨)', () => {
  const originalMap = new Map();
  const translatedNodes = new WeakSet();
  const fns = load(
    ['splitLongText', 'injectTranslations', 'undoTranslation'],
    {
      CONFIG: { MAX_TEXT_LENGTH: MAX },
      console: silentConsole,
      Node: NodeStub,
      originalMap,
      translatedNodes,
      unitMap: new Map(),
      unitUndoRecords: [],
      chrome: chromeStub,
      sendMessageToPopup: () => {},
    },
    ['reassembleParts', 'markTranslated', 'undoUnitTranslations']
  );

  const fullText = 'A'.repeat(1600) + '\n\n' + 'B'.repeat(1600);
  const node = makeFakeTextNode(fullText);
  const entries = buildSplitEntries(fns.splitLongText, node, fullText);
  fillOriginalMap(originalMap, entries);

  const translations = entries.map((e, i) => ({ id: e.id, translation: `[T${i}]` }));
  fns.injectTranslations(translations);
  fns.undoTranslation();

  assert.strictEqual(node.textContent, fullText, 'Undo 후 원문 전체가 복원돼야 함');
});

// ── 재번역 방지: WeakSet 기반 노드 실체 기록 ─────────────

test('injectTranslations: 번역된 노드는 translatedNodes(WeakSet)에 기록되고 DOM에는 흔적을 남기지 않음', () => {
  const originalMap = new Map();
  const translatedNodes = new WeakSet();
  const fns = load(
    ['injectTranslations'],
    { console: silentConsole, Node: NodeStub, originalMap, translatedNodes },
    ['reassembleParts', 'markTranslated']
  );

  const node = makeFakeTextNode('Hello');
  originalMap.set('n1', { node, originalText: 'Hello' });
  fns.injectTranslations([{ id: 'n1', translation: '안녕' }]);

  assert.ok(translatedNodes.has(node), '번역된 노드가 WeakSet에 기록돼야 함');
  assert.strictEqual(Object.keys(node.parentElement.dataset).length, 0,
    'DOM(dataset)에는 흔적을 남기지 않아야 함 — 페이지 프레임워크와의 충돌·좀비 플래그 방지');
});

test('injectTranslations: 분할 노드도 재조립 시 WeakSet에 기록됨', () => {
  const originalMap = new Map();
  const translatedNodes = new WeakSet();
  const fns = load(
    ['splitLongText', 'injectTranslations'],
    { CONFIG: { MAX_TEXT_LENGTH: MAX }, console: silentConsole, Node: NodeStub, originalMap, translatedNodes },
    ['reassembleParts', 'markTranslated']
  );

  const fullText = 'A'.repeat(1600) + '\n\n' + 'B'.repeat(1600);
  const node = makeFakeTextNode(fullText);
  const entries = buildSplitEntries(fns.splitLongText, node, fullText);
  fillOriginalMap(originalMap, entries);
  fns.injectTranslations(entries.map((e, i) => ({ id: e.id, translation: `[T${i}]` })));

  assert.ok(translatedNodes.has(node), '분할 노드도 재조립 후 WeakSet에 기록돼야 함');
});

test('undoTranslation: Undo 시 WeakSet에서 제거되어 재번역 대상으로 복귀', () => {
  const originalMap = new Map();
  const translatedNodes = new WeakSet();
  const fns = load(
    ['undoTranslation'],
    {
      console: silentConsole,
      originalMap,
      translatedNodes,
      unitMap: new Map(),
      unitUndoRecords: [],
      chrome: chromeStub,
      sendMessageToPopup: () => {},
    },
    ['undoUnitTranslations']
  );

  const node = makeFakeTextNode('안녕');
  originalMap.set('n1', { node, originalText: 'Hello' });
  translatedNodes.add(node); // 번역된 상태 시뮬레이션

  fns.undoTranslation();

  assert.strictEqual(node.textContent, 'Hello', '원문 복원');
  assert.ok(!translatedNodes.has(node), 'Undo 후 WeakSet에서 제거돼야 다음 번역 대상에 포함됨');
});

test('isAlreadyTranslated: WeakSet 멤버십을 반영', () => {
  const translatedNodes = new WeakSet();
  const { isAlreadyTranslated } = load(['isAlreadyTranslated'], { translatedNodes });
  const node = makeFakeTextNode('x');
  assert.strictEqual(isAlreadyTranslated(node), false, '미번역 노드는 false');
  translatedNodes.add(node);
  assert.strictEqual(isAlreadyTranslated(node), true, '번역된 노드는 true');
});

test('extractTextNodes 필터가 isAlreadyTranslated를 사용하고 죽은 dataset 체크는 제거됨 (문자열 수준 확인)', () => {
  assert.ok(src.includes('isAlreadyTranslated(node)'),
    'TreeWalker 필터가 isAlreadyTranslated(node)로 재번역을 걸러야 함');
  assert.ok(!src.includes("node.dataset.translated === 'true'"),
    '텍스트 노드에는 dataset이 없어 항상 통과되던 죽은 체크가 제거돼야 함');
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

test('배선: callLlm이 finally에서 keepalive를 멈춘다', () => {
  const s = extract('callLlm');
  assert.ok(s, 'content.js에 callLlm이 없음');
  assert.ok(/finally\s*\{[\s\S]*keepalive\.stop\(\)/.test(s),
    'stop()이 finally에 없으면 요청 실패·예외 시 핑이 영원히 남는다');
  assert.ok(s.includes("action: 'llm-request'"), 'llm-request로 위임해야 함');
  assert.ok(s.includes('requestId'), '요청과 핑이 같은 requestId를 써야 background가 짝지을 수 있다');
});

test('배선: keepalive 간격이 background 유휴 수명의 절반 이하', () => {
  const m = src.match(/const KEEPALIVE_INTERVAL_MS = (\d+)/);
  assert.ok(m, 'KEEPALIVE_INTERVAL_MS 상수가 있어야 함');
  assert.ok(Number(m[1]) <= 12500,
    `실측 유휴 수명 하한 25초의 절반(12.5초) 이하여야 함 — 현재 ${m[1]}ms`);
});

// ── 세션 지속 keepalive (iOS 이식 2단계) ────────────────

test('배선: showProgress/hideProgress가 세션 핑을 켜고 끈다', () => {
  const handler = src.slice(src.indexOf("case 'showProgress'"), src.indexOf("case 'undo'"));
  assert.ok(handler.includes('startSessionKeepalive()'),
    'showProgress에서 안 켜면 background가 세션 도중 유휴로 죽는다');
  assert.ok(handler.includes('stopSessionKeepalive()'),
    'hideProgress에서 안 끄면 핑이 세션 후에도 계속 돈다');
});

test('startSessionKeepalive: 중복 시작해도 타이머는 하나', () => {
  assert.ok(/function startSessionKeepalive\(\)[\s\S]*?if \(sessionKeepalive\) return;/.test(src),
    '중복 시작 방어가 없으면 재번역 때 핑이 두 벌 돈다');
});

test('세션 핑에 상한이 있다 (hideProgress 유실 대비)', () => {
  const m = src.match(/const SESSION_KEEPALIVE_MAX_MS = (\d+)/);
  assert.ok(m, '상한 상수가 있어야 함');
  assert.ok(Number(m[1]) >= 600000, `가장 느린 모델의 큰 페이지를 덮어야 함 — 현재 ${m[1]}ms`);
  assert.ok(src.includes('sessionKeepaliveDeadline'),
    '상한을 실제로 검사하지 않으면 상수만 있고 무의미하다');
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
