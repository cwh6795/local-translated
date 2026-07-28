/**
 * options.js / popup.js 순수 로직 + 설정 저장 규약 테스트
 *
 * 실행 (repo 루트에서):
 *   osascript -l JavaScript test/options-logic.test.js
 *   node test/options-logic.test.js
 *
 * 배경: 설정 페이지 분리(2026-07-26)로 storage의 `settings` 키에 writer가 둘이 됐다.
 * 전체 객체를 통째로 저장하면 그 사이 다른 페이지가 저장한 변경이 소실되므로,
 * 양쪽 모두 부분 갱신(get → merge → set)을 써야 한다. 그 규약과, 백엔드 중립
 * 리네임(lmStudioUrl → serverUrl)의 마이그레이션을 문자열·순수 함수 수준에서 검증.
 *
 * 함수 추출 방식은 다른 테스트 파일과 동일 (최상위 선언 + 컬럼 0 닫는 중괄호).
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
    if (a !== b) throw new Error(`${msg || 'not strictly equal'} — actual: ${String(a)}, expected: ${String(b)}`);
  },
};

const optionsSrc = readFile('options/options.js');
const popupSrc = readFile('popup/popup.js');
const backgroundSrc = readFile('background.js');
const contentSrc = readFile('content.js');

function extractFrom(src, name) {
  const m = src.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'));
  return m ? m[0] : null;
}

function loadFrom(src, names, injected = {}) {
  const sources = names.map((n) => {
    const s = extractFrom(src, n);
    assert.ok(s, `function ${n}이(가) 없음 (미구현?)`);
    return s;
  });
  const keys = Object.keys(injected);
  const body = sources.join('\n') + '\nreturn { ' + names.join(', ') + ' };';
  return new Function(...keys, body)(...keys.map((k) => injected[k]));
}

// DEFAULT_SETTINGS 객체 리터럴을 그대로 평가 — 파일 간 키·값 일치 비교용
function extractDefaults(src) {
  const m = src.match(/const DEFAULT_SETTINGS = \{[\s\S]*?\n\};/);
  assert.ok(m, 'DEFAULT_SETTINGS 리터럴을 찾을 수 없음');
  return new Function(m[0] + '\nreturn DEFAULT_SETTINGS;')();
}

// ── 테스트 ───────────────────────────────────────────────

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ── DEFAULT_SETTINGS 일치 (모듈 시스템이 없어 3곳에 중복 존재) ──

test('DEFAULT_SETTINGS: popup/options/background 3곳의 키·값이 정확히 일치', () => {
  const o = extractDefaults(optionsSrc);
  const p = extractDefaults(popupSrc);
  const b = extractDefaults(backgroundSrc);
  const keys = Object.keys(o).sort();
  assert.strictEqual(Object.keys(p).sort().join(','), keys.join(','), 'popup의 키 집합 불일치');
  assert.strictEqual(Object.keys(b).sort().join(','), keys.join(','), 'background의 키 집합 불일치');
  for (const k of keys) {
    assert.strictEqual(String(p[k]), String(o[k]), `popup.${k} 기본값 불일치`);
    assert.strictEqual(String(b[k]), String(o[k]), `background.${k} 기본값 불일치`);
  }
});

test('DEFAULT_SETTINGS: 은퇴한 키(batchSize)·옛 키(lmStudioUrl)가 부활하지 않음', () => {
  const o = extractDefaults(optionsSrc);
  assert.ok(!('batchSize' in o), 'batchSize는 블록 단위 개편으로 은퇴함');
  assert.ok(!('lmStudioUrl' in o), 'lmStudioUrl은 serverUrl로 리네임됨');
  assert.strictEqual(o.serverUrl, 'http://localhost:1234');
});

// ── normalizeSettings (4개 파일에 같은 형태로 중복) ──────

test('normalizeSettings: 4개 파일 모두에 존재하고 동일하게 동작', () => {
  for (const [label, src] of [['options', optionsSrc], ['popup', popupSrc],
                              ['background', backgroundSrc], ['content', contentSrc]]) {
    const { normalizeSettings } = loadFrom(src, ['normalizeSettings']);
    const s = normalizeSettings({ lmStudioUrl: 'http://old:1', model: 'm' });
    assert.strictEqual(s.serverUrl, 'http://old:1', `${label}: 옛 값 승계 실패`);
    assert.ok(!('lmStudioUrl' in s), `${label}: 옛 키가 남음`);
    assert.strictEqual(normalizeSettings({ serverUrl: 'http://new:2', lmStudioUrl: 'http://old:1' }).serverUrl,
      'http://new:2', `${label}: 새 키 우선 규칙 불일치`);
  }
});

// ── 부분 갱신 규약 (stale write 방지) ────────────────────

test('부분 갱신: popup·options 모두 전체 객체 덮어쓰기를 하지 않음', () => {
  for (const [label, src] of [['options', optionsSrc], ['popup', popupSrc]]) {
    assert.ok(!/storage\.local\.set\(\{ settings \}\)/.test(src),
      `${label}: 스냅샷 통째 저장이 남아있음 — 다른 페이지의 변경을 덮어씀`);
    assert.ok(src.includes('function writeSettings(patch, done)'),
      `${label}: writeSettings(patch) 부분 갱신 헬퍼가 있어야 함`);
  }
});

test('부분 갱신: writeSettings가 읽은 값 위에 patch를 얹고 직렬화함', () => {
  for (const [label, src] of [['options', optionsSrc], ['popup', popupSrc]]) {
    const fn = extractFrom(src, 'writeSettings');
    assert.ok(fn.includes("chrome.storage.local.get('settings'"), `${label}: 저장 전 현재 값을 읽어야 함`);
    assert.ok(fn.includes('...(data.settings || {}), ...patch'), `${label}: patch가 마지막에 얹혀야 함`);
    assert.ok(fn.includes('settingsWriteChain = settingsWriteChain.then'),
      `${label}: 연속 저장의 RMW 유실 방지를 위해 promise 체인으로 직렬화`);
  }
});

test('popup: 활성 탭 조회가 단계적 폴백을 가짐 (iOS currentWindow 빈 결과 대응)', () => {
  assert.ok(popupSrc.includes('function resolveActiveTabId'), 'resolveActiveTabId가 있어야 함');
  const fn = popupSrc.slice(popupSrc.indexOf('async function resolveActiveTabId'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert.ok(body.includes('currentWindow: true'), '1순위: currentWindow');
  assert.ok(body.includes('lastFocusedWindow: true'), '2순위: lastFocusedWindow');
  assert.ok(/\{\s*active: true\s*\}/.test(body), '3순위: active만');
  assert.ok(body.includes('{},'), '4순위: 무조건 — 여기까지 와야 iOS에서 안 막힌다');
  assert.ok(!popupSrc.includes('chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {'),
    '단일 질의 직접 호출이 남아있으면 폴백을 우회한다');
});

test('popup: 번역 클릭 시 활성 탭을 재조회한다 (init 실패 후 회복)', () => {
  const start = popupSrc.indexOf("btnTranslate.addEventListener('click'");
  const handler = popupSrc.slice(start, popupSrc.indexOf('활성 탭을 찾을 수 없습니다', start));
  assert.ok(handler.includes('await resolveActiveTabId()'),
    'init 조회가 비었을 때 재시도가 없으면 currentTabId가 null로 굳는다');
});

test('부분 갱신: popup이 start-translate에 실행용 설정만 실어 보냄', () => {
  assert.ok(popupSrc.includes('settings: { sourceLang: settings.sourceLang, translationMode: settings.translationMode }'),
    '서버·튜닝 설정은 background가 storage에서 재로드하므로 보낼 필요 없음');
  assert.ok(!popupSrc.includes('settings: { ...settings }'), '전체 스냅샷 전송은 폐지됨');
});

// ── 동기화 (중복 노출 항목) ──────────────────────────────

test('동기화: 양쪽 다 storage.onChanged를 듣고, options는 편집 중 필드를 건너뜀', () => {
  for (const [label, src] of [['options', optionsSrc], ['popup', popupSrc]]) {
    assert.ok(src.includes('chrome.storage.onChanged.addListener'),
      `${label}: sourceLang/translationMode가 양쪽에 노출되므로 동기화 필요`);
    assert.ok(src.includes("area !== 'local'"), `${label}: local 영역만 반영`);
  }
  const fn = extractFrom(optionsSrc, 'applySettingsToForm');
  assert.ok(fn.includes('document.activeElement'),
    '자기 변경이 되돌아와 편집 중 입력의 커서를 리셋하면 안 됨');
});

test('buildApiHeaders: background·popup 두 곳이 동일하게 동작', () => {
  for (const [label, src] of [['background.js', backgroundSrc], ['popup.js', popupSrc]]) {
    const { buildApiHeaders } = loadFrom(src, ['buildApiHeaders']);
    assert.strictEqual(buildApiHeaders({ apiToken: 'tok' })['Authorization'], 'Bearer tok', label);
    assert.ok(!('Authorization' in buildApiHeaders({ apiToken: '' })), label + ': 빈 토큰이면 헤더 없음');
  }
});

test('배선: popup의 연결 확인도 인증 헤더를 실어 보냄', () => {
  const fn = extractFrom(popupSrc, 'checkConnection');
  assert.ok(fn.includes('buildApiHeaders(settings)'),
    '토큰이 필요한 서버에서 /v1/models가 401이면 멀쩡한 서버가 연결 실패로 보임');
});

test('동기화: popup은 serverUrl·apiToken 변경 시 연결 상태를 다시 확인', () => {
  const fn = extractFrom(popupSrc, 'setupStorageSync');
  assert.ok(fn.includes('checkConnection()'),
    '옵션에서 서버를 바꾸면 열려 있는 팝업의 상태 표시줄이 옛 서버 기준으로 남음');
  assert.ok(fn.includes('serverUrl') && fn.includes('apiToken'),
    '토큰만 고쳐도 401 → 200이 될 수 있으므로 URL과 같이 재확인 대상');
});

test('연결 확인은 설정 로드 후에 실행 (기본 URL로 엉뚱한 서버를 찌르지 않도록)', () => {
  const fn = extractFrom(popupSrc, 'loadSettings');
  assert.ok(fn.includes('checkConnection()'),
    'storage 콜백 안에서 호출해야 serverUrl이 실제 설정값');
  assert.ok(!/^checkConnection\(\);$/m.test(popupSrc),
    '최상위에서 바로 호출하면 loadSettings 콜백보다 먼저 실행됨');
});

// ── 폼 값 정규화 (팝업의 기존 규칙 유지) ─────────────────

test('readFieldValue: 숫자 필드는 parseInt || 기본, 동시 요청 수만 하한 1', () => {
  const DEFAULT_SETTINGS = extractDefaults(optionsSrc);
  const { readFieldValue } = loadFrom(optionsSrc, ['readFieldValue'], { DEFAULT_SETTINGS });
  const int = (field, value) => readFieldValue(field, { value });
  assert.strictEqual(int({ id: 'maxTokens', kind: 'int' }, '2048'), 2048);
  assert.strictEqual(int({ id: 'maxTokens', kind: 'int' }, ''), 0, '빈 값 → 0(자동 계산)');
  assert.strictEqual(int({ id: 'maxSegmentChars', kind: 'int' }, 'abc'), 0, '숫자 아님 → 0');
  assert.strictEqual(int({ id: 'maxConcurrentRequests', kind: 'int', min: 1 }, ''), 1, '동시 요청 수는 0이 아니라 1');
  assert.strictEqual(int({ id: 'maxConcurrentRequests', kind: 'int', min: 1 }, '4'), 4);
});

test('readFieldValue: 텍스트 필드는 trim, 비면 기본값', () => {
  const DEFAULT_SETTINGS = extractDefaults(optionsSrc);
  const { readFieldValue } = loadFrom(optionsSrc, ['readFieldValue'], { DEFAULT_SETTINGS });
  assert.strictEqual(readFieldValue({ id: 'serverUrl', kind: 'text' }, { value: '  http://a:1  ' }), 'http://a:1');
  assert.strictEqual(readFieldValue({ id: 'serverUrl', kind: 'text' }, { value: '   ' }),
    'http://localhost:1234', '빈 입력은 기본 주소로 되돌림');
  assert.strictEqual(readFieldValue({ id: 'model', kind: 'text' }, { value: '' }), 'qwen3:8b');
});

test('readFieldValue: 체크박스는 checked 그대로', () => {
  const DEFAULT_SETTINGS = extractDefaults(optionsSrc);
  const { readFieldValue } = loadFrom(optionsSrc, ['readFieldValue'], { DEFAULT_SETTINGS });
  assert.strictEqual(readFieldValue({ id: 'filterEnabled', kind: 'bool' }, { checked: false }), false);
  assert.strictEqual(readFieldValue({ id: 'filterEnabled', kind: 'bool' }, { checked: true }), true);
});

test('폼 필드 정의가 DEFAULT_SETTINGS의 설정 키를 빠짐없이 덮음', () => {
  const m = optionsSrc.match(/const FIELDS = \[[\s\S]*?\n\];/);
  assert.ok(m, 'FIELDS 정의를 찾을 수 없음');
  const FIELDS = new Function(m[0] + '\nreturn FIELDS;')();
  const fieldIds = FIELDS.map((f) => f.id).sort();
  const keys = Object.keys(extractDefaults(optionsSrc)).sort();
  assert.strictEqual(fieldIds.join(','), keys.join(','),
    '설정 키와 폼 필드가 1:1이어야 함 — 어긋나면 편집 불가능한 설정이 생김');
});

// ── 섹션 라우팅 ──────────────────────────────────────────

test('SECTIONS의 모든 섹션이 HTML에 패널·네비 항목을 갖는다', () => {
  const m = optionsSrc.match(/const SECTIONS = \[[^\]]*\];/);
  assert.ok(m, 'SECTIONS 정의를 찾을 수 없음');
  const SECTIONS = new Function(m[0] + '\nreturn SECTIONS;')();
  const html = readFile('options/options.html');
  for (const name of SECTIONS) {
    assert.ok(html.includes(`id="panel-${name}"`), `${name} 패널이 HTML에 없음 (빈 화면이 됨)`);
    assert.ok(html.includes(`data-section="${name}"`), `${name} 네비 항목이 HTML에 없음 (진입 불가)`);
  }
});

test('sectionFromHash: 알 수 없는 해시는 첫 섹션으로', () => {
  const SECTIONS = ['translation', 'server', 'quality', 'performance', 'display'];
  const { sectionFromHash } = loadFrom(optionsSrc, ['sectionFromHash'], { SECTIONS });
  assert.strictEqual(sectionFromHash('#server'), 'server');
  assert.strictEqual(sectionFromHash('server'), 'server', '# 없이도 허용');
  assert.strictEqual(sectionFromHash('#nope'), 'translation');
  assert.strictEqual(sectionFromHash(''), 'translation');
  assert.strictEqual(sectionFromHash(undefined), 'translation');
});

// ── 옵션 페이지 진입 (Safari) ────────────────────────────

test('팝업의 설정 버튼은 tabs.create + getURL로 연다 (openOptionsPage 미사용)', () => {
  assert.ok(popupSrc.includes("chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') })"),
    'Safari에서 runtime.openOptionsPage()는 동작이 불확실');
  assert.ok(!popupSrc.includes('chrome.runtime.openOptionsPage('),
    'openOptionsPage 호출부가 남아있으면 안 됨 (주석 언급은 무관)');
});

test('팝업 HTML에 설정 입력 폼이 남아있지 않음', () => {
  const html = readFile('popup/popup.html');
  assert.ok(!html.includes('settingsPanel'), '설정 패널은 options 페이지로 이동함');
  for (const id of ['serverUrl', 'lmStudioUrl', 'model', 'maxTokens', 'apiTimeout',
                    'reasoningEffort', 'nodeFallback', 'filterEnabled', 'contextEnabled',
                    'maxSegmentChars', 'maxConcurrentRequests']) {
    assert.ok(!html.includes(`id="${id}"`), `팝업에 ${id} 입력이 남아있음`);
  }
  assert.ok(html.includes('id="sourceLang"') && html.includes('id="translationMode"'),
    '실행용 2개는 팝업에 남아야 함');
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
