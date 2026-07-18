/**
 * background.js 순수 로직 테스트 (extract-nodes 응답 분류)
 *
 * 실행 (repo 루트에서):
 *   osascript -l JavaScript test/background-logic.test.js
 *   node test/background-logic.test.js
 *
 * 배경: Safari는 content script가 주입되지 않은 탭(file:// 등)에
 * chrome.tabs.sendMessage를 보내면 reject하지 않고 undefined로 resolve함.
 * 이걸 "번역할 텍스트가 없음"과 구분해야 사용자에게 올바른 안내가 나감.
 * 함수 추출 방식은 test/content-logic.test.js와 동일 (최상위 선언 + 컬럼 0 닫는 중괄호).
 */

'use strict';

// ── 런타임 셔틀 (node / osascript JXA 겸용) ──────────────

let readBackgroundJs, exitWith;
if (typeof require === 'function') {
  const fs = require('fs');
  const path = require('path');
  readBackgroundJs = () => fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  exitWith = (code) => process.exit(code);
} else {
  ObjC.import('Foundation');
  readBackgroundJs = () => {
    const cwd = $.NSFileManager.defaultManager.currentDirectoryPath.js;
    const s = $.NSString.stringWithContentsOfFileEncodingError(
      cwd + '/background.js', $.NSUTF8StringEncoding, null);
    if (!s || !s.js) throw new Error('background.js를 읽을 수 없음 — repo 루트에서 실행했는지 확인');
    return s.js;
  };
  exitWith = (code) => { if (code) throw new Error('TESTS FAILED'); };
}

const assert = {
  ok(v, msg) { if (!v) throw new Error(msg || 'assert.ok failed'); },
  strictEqual(a, b, msg) {
    if (a !== b) throw new Error(`${msg || 'not strictly equal'} — actual: ${String(a)}, expected: ${String(b)}`);
  },
};

const src = readBackgroundJs();

function extract(name) {
  const m = src.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'));
  return m ? m[0] : null;
}

function load(names, injected = {}) {
  const sources = names.map((n) => {
    const s = extract(n);
    assert.ok(s, `background.js에 function ${n}이(가) 없음 (미구현?)`);
    return s;
  });
  const keys = Object.keys(injected);
  const body = sources.join('\n') + '\nreturn { ' + names.join(', ') + ' };';
  return new Function(...keys, body)(...keys.map((k) => injected[k]));
}

// ── 테스트 ───────────────────────────────────────────────

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('classifyExtractedNodes: undefined 응답은 content script 미주입(unreachable)', () => {
  const { classifyExtractedNodes } = load(['classifyExtractedNodes']);
  assert.strictEqual(classifyExtractedNodes(undefined), 'unreachable',
    'Safari는 수신자 없는 탭이면 undefined로 resolve — 텍스트 없음과 구분돼야 함');
  assert.strictEqual(classifyExtractedNodes(null), 'unreachable');
});

test('classifyExtractedNodes: 빈 배열은 진짜 텍스트 없음(empty)', () => {
  const { classifyExtractedNodes } = load(['classifyExtractedNodes']);
  assert.strictEqual(classifyExtractedNodes([]), 'empty');
});

test('classifyExtractedNodes: 노드가 있으면 ok', () => {
  const { classifyExtractedNodes } = load(['classifyExtractedNodes']);
  assert.strictEqual(classifyExtractedNodes([{ id: 'a', text: 'hello' }]), 'ok');
});

test('handleStartTranslate가 분류 결과를 실제로 사용함 (문자열 수준 확인)', () => {
  assert.ok(src.includes('classifyExtractedNodes(nodes)'),
    'handleStartTranslate가 classifyExtractedNodes를 호출해야 함');
  assert.ok(src.includes('이 페이지에서는 번역할 수 없습니다'),
    'unreachable 분기의 사용자 안내 메시지가 있어야 함');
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
