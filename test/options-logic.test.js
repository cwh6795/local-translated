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

const sharedSrc = readFile('popup/shared.js');
const pagesSrc = readFile('popup/settings-pages.js');
// 각 화면이 실제로 함께 읽는 것
const optionsSrc = [sharedSrc, pagesSrc, readFile('options/options.js')].join('\n');
const popupSrc = [sharedSrc, pagesSrc, readFile('popup/popup.js')].join('\n');
const DEFAULT_SETTINGS = new Function(sharedSrc + '\nreturn DEFAULT_SETTINGS;')();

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

// ── 테스트 ───────────────────────────────────────────────

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ── 함께 읽는 파일 ───────────────────────────────────────

// 화면마다 읽는 순서. 같은 이름의 함수가 둘이면 뒤의 것이 조용히 이기고, const가 둘이면 스크립트가 통째로 멈춘다
const LOADED = {
  content: JSON.parse(readFile('manifest.json')).content_scripts[0].js,
  background: scriptsOf('background.html', ''),
  popup: scriptsOf('popup/popup.html', 'popup/'),
  options: scriptsOf('options/options.html', 'options/'),
};

function scriptsOf(html, dir) {
  return (readFile(html).match(/<script[^>]* src="[^"]+"/g) || [])
    .map((tag) => (dir + tag.match(/src="([^"]+)"/)[1]).replace(/[^/]+\/\.\.\//, ''));
}

function topNames(rel) {
  return Array.from(readFile(rel).matchAll(/^(?:async )?(?:function|const|let|class) (\w+)/gm), (m) => m[1]);
}

test('함께 쓰는 코드를 모든 화면이 자기 스크립트보다 먼저 읽는다', () => {
  assert.strictEqual(LOADED.content.join(), 'popup/shared.js,content.js');
  assert.strictEqual(LOADED.background.join(), 'popup/shared.js,background.js');
  assert.strictEqual(LOADED.popup.join(), 'popup/shared.js,popup/settings-pages.js,popup/popup.js');
  assert.strictEqual(LOADED.options.join(), 'popup/shared.js,popup/settings-pages.js,options/options.js');
  assert.ok(!/<script(?![^>]*charset="utf-8")/.test(readFile('background.html')), 'charset이 없으면 한글이 깨진다');
});

test('한 화면에서 같은 이름을 두 번 만들지 않는다', () => {
  for (const [page, files] of Object.entries(LOADED)) {
    const seen = new Set();
    for (const name of files.flatMap(topNames)) {
      assert.ok(!seen.has(name), `${page}: ${name}이(가) 두 번 있다`);
      seen.add(name);
    }
  }
});

// 화면마다 하는 일이 정말 다른 것만. 여기에 더하기 전에 shared.js나 settings-pages.js에 둘 수 없는지 볼 것
const DIFFERENT_ON_PURPOSE = ['init', 'loadSettings', 'applySettingsToForm', 'onSettingsWritten', 'setupStorageSync'];

test('같은 함수를 화면마다 따로 만들지 않는다', () => {
  const owner = {};
  for (const rel of new Set(Object.values(LOADED).flat())) {
    for (const [, name] of readFile(rel).matchAll(/^(?:async )?function (\w+)/gm)) {
      if (DIFFERENT_ON_PURPOSE.includes(name)) continue;
      assert.ok(!owner[name], `${name}: ${owner[name]}와 ${rel}에 모두 있다`);
      owner[name] = rel;
    }
  }
});

test('설정 기본값: 없앤 키가 되살아나지 않는다', () => {
  assert.ok(!('batchSize' in DEFAULT_SETTINGS) && !('lmStudioUrl' in DEFAULT_SETTINGS));
});

test('설정 읽기: 없는 값은 기본값, 옛 값은 지금 형태로', () => {
  const { settingsFrom } = loadFrom(sharedSrc, ['settingsFrom', 'normalizeSettings'], { DEFAULT_SETTINGS });
  assert.strictEqual(settingsFrom(undefined).model, DEFAULT_SETTINGS.model);
  assert.strictEqual(settingsFrom({ lmStudioUrl: 'http://old:1' }).serverUrl, 'http://old:1', '기본값이 옛 주소를 덮으면 안 됨');
  assert.strictEqual(settingsFrom({ serverUrl: 'http://new:2', lmStudioUrl: 'http://old:1' }).serverUrl, 'http://new:2');
  assert.strictEqual(settingsFrom({ progressStyle: 'circle' }).progressStyle, 'bar');
  assert.strictEqual(settingsFrom({ progressStyle: 'none' }).progressStyle, 'none');
  for (const files of Object.values(LOADED)) {
    const src = readFile(files[files.length - 1]);
    assert.ok(src.includes('settingsFrom(') && !src.includes('normalizeSettings('), `${files}: settingsFrom으로 읽는다`);
  }
});

// ── 부분 갱신 규약 (stale write 방지) ────────────────────

test('부분 갱신: 저장할 때마다 최신 값을 읽고 바꾼 것만 얹는다', () => {
  let stored = { model: 'm', servers: [1] }, error = null;
  const written = [], waiting = [];
  const chrome = { runtime: { get lastError() { return error; } }, storage: { local: {
    get: (key, cb) => cb({ settings: stored }),
    set: (value, cb) => { if (!error) stored = value.settings; cb(); },
  } } };
  // 동기로 도는 Promise — 이 테스트 실행기는 비동기를 기다리지 못한다
  class Now { constructor(run) { run(() => {}); } then(f) { f(); return this; } static resolve() { return new Now(() => {}); } }
  const { writeSettings } = new Function('chrome', 'Promise', 'DEFAULT_SETTINGS', 'onSettingsWritten',
    [['settingsFrom', sharedSrc], ['normalizeSettings', sharedSrc], ['writeSettings', pagesSrc]].map(([n, src]) => extractFrom(src, n)).join('\n')
    + '\nlet settingsWriteChain = Promise.resolve();\nreturn { writeSettings };')(chrome, Now, DEFAULT_SETTINGS, (merged, err) => written.push(!err));
  writeSettings({ topK: 5 });
  stored = { ...stored, servers: [1, 2] }; // 그 사이 다른 화면이 저장
  writeSettings((s) => ({ servers: [...s.servers, 3] }), (err) => waiting.push(err));
  assert.strictEqual([stored.topK, stored.model, stored.servers.join()].join('|'), '5|m|1,2,3');
  error = { message: 'full' };
  writeSettings({ topK: 9 }, (err) => waiting.push(err));
  assert.strictEqual(stored.topK, 5);
  assert.strictEqual(written.join(), 'true,true,false');
  assert.strictEqual(waiting[1], error, '실패를 알려야 한다');
  assert.ok(extractFrom(pagesSrc, 'writeSettings').includes('settingsWriteChain = settingsWriteChain.then'), '이어서 저장하면 차례로');
  for (const src of [readFile('popup/popup.js'), readFile('options/options.js')]) {
    assert.ok(!/storage\.local\.set\(\{ settings/.test(src), '따로 저장하면 다른 화면의 변경을 덮는다');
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

test('연결 확인: 팝업과 설정이 같은 코드를 쓰고 인증 헤더를 실어 보냄', () => {
  assert.ok(extractFrom(pagesSrc, 'fetchModels').includes('buildApiHeaders(settings)'),
    '토큰이 필요한 서버에서 /v1/models가 401이면 멀쩡한 서버가 연결 실패로 보임');
  assert.ok(extractFrom(popupSrc, 'checkConnection').includes('fetchModels(settings)'));
  assert.ok(extractFrom(optionsSrc, 'refreshModels').includes('fetchModels(current)'));
  for (const name of ['popup', 'options']) {
    assert.ok(!/\bfetch\(/.test(readFile(`${name}/${name}.js`)), `${name}: 따로 물어보면 같은 문제를 다르게 알려준다`);
  }
});

test('연결 실패: 토큰 문제와 닿지 않는 것을 구분해 알려준다', () => {
  const { describeHttpError, describeFetchError } = loadFrom(pagesSrc, ['describeHttpError', 'describeFetchError']);
  assert.ok(describeHttpError(401).short.includes('토큰') && describeHttpError(403).failure.includes('토큰'));
  assert.ok(describeHttpError(404).short.includes('주소') && describeHttpError(500).short.includes('500'));
  assert.ok(describeFetchError({ name: 'AbortError' }).short.includes('10초') && describeFetchError({ name: 'TypeError' }).short.includes('닿지 않음'));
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
  const { readFieldValue } = loadFrom(optionsSrc, ['readFieldValue', 'readOptionalNumber'], { DEFAULT_SETTINGS });
  const int = (field, value) => readFieldValue(field, { value });
  assert.strictEqual(int({ id: 'maxTokens', kind: 'int' }, '2048'), 2048);
  assert.strictEqual(int({ id: 'maxTokens', kind: 'int' }, ''), 0, '빈 값 → 0(자동 계산)');
  assert.strictEqual(int({ id: 'maxSegmentChars', kind: 'int' }, 'abc'), 0, '숫자 아님 → 0');
  assert.strictEqual(int({ id: 'maxConcurrentRequests', kind: 'int', min: 1 }, ''), 1, '동시 요청 수는 0이 아니라 1');
  assert.strictEqual(int({ id: 'maxConcurrentRequests', kind: 'int', min: 1 }, '4'), 4);
  const optional = (field, text) => int({ kind: 'optional', ...field }, text);
  assert.strictEqual(optional({ max: 2 }, ''), '', '비우면 서버 기본값');
  assert.strictEqual(optional({ max: 2 }, '0'), 0, '0은 정한 값');
  assert.strictEqual(optional({ max: 2 }, '0.3'), 0.3);
  assert.strictEqual(optional({ max: 2 }, '9'), 2);
  assert.strictEqual(optional({ max: 2 }, '-1'), '');
  assert.strictEqual(optional({ whole: true }, '20.4'), 20);
});

test('readFieldValue: 텍스트 필드는 trim, 비면 기본값', () => {
  const { readFieldValue } = loadFrom(optionsSrc, ['readFieldValue'], { DEFAULT_SETTINGS });
  assert.strictEqual(readFieldValue({ id: 'serverUrl', kind: 'text' }, { value: '  http://a:1  ' }), 'http://a:1');
  assert.strictEqual(readFieldValue({ id: 'serverUrl', kind: 'text' }, { value: '   ' }),
    'http://localhost:1234', '빈 입력은 기본 주소로 되돌림');
  assert.strictEqual(readFieldValue({ id: 'model', kind: 'text' }, { value: '' }), 'qwen3:8b');
});

test('readFieldValue: 체크박스는 checked 그대로', () => {
  const { readFieldValue } = loadFrom(optionsSrc, ['readFieldValue'], { DEFAULT_SETTINGS });
  assert.strictEqual(readFieldValue({ id: 'filterEnabled', kind: 'bool' }, { checked: false }), false);
  assert.strictEqual(readFieldValue({ id: 'filterEnabled', kind: 'bool' }, { checked: true }), true);
});

test('폼 필드 정의가 DEFAULT_SETTINGS의 설정 키를 빠짐없이 덮음', () => {
  const m = optionsSrc.match(/const FIELDS = \[[\s\S]*?\n\];/);
  assert.ok(m, 'FIELDS 정의를 찾을 수 없음');
  const FIELDS = new Function(m[0] + '\nreturn FIELDS;')();
  const fieldIds = FIELDS.map((f) => f.id).sort();
  // 서버 목록은 단일 입력이 아니라 전용 UI(serverSelect 등)로 편집한다
  const keys = Object.keys(DEFAULT_SETTINGS)
    .filter((k) => k !== 'servers' && k !== 'activeServerId').sort();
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

test('번역 정보: 보던 탭의 것을 고르고, 없으면 마지막 것을 다른 페이지라고 알린다', () => {
  const { pickReport } = loadFrom(optionsSrc, ['pickReport']);
  const reports = { 3: { at: 1, title: '가' }, 7: { at: 2, title: '나' } };
  assert.strictEqual(pickReport(reports, '3').title, '가');
  assert.ok(!pickReport(reports, '3').other);
  assert.ok(pickReport(reports, '9').title === '나' && pickReport(reports, '9').other);
  assert.ok(!pickReport(reports, null).other, '탭을 모르면 안내하지 않는다');
  assert.strictEqual(pickReport({}, '3'), null);
});

test('번역 정보: 분석 메모를 읽고, 하지 않은 단계는 이유를 보여준다', () => {
  const { reportSections, reportText, formatDuration } = loadFrom(optionsSrc, ['reportSections', 'reportText', 'parseBriefText', 'formatDuration']);
  assert.strictEqual([400, 42000, 72400].map(formatDuration).join(), '1초 미만,42초,1분 12초');
  const base = { title: 'T', host: 'h', model: 'm', skipped: ['npm i'], skippedCount: 1, filterOn: true, retried: 2, loops: 1, missed: 1, totalMs: 42000, filterMs: 5000, briefMs: 6000, translateMs: 31000, briefState: 'new',
    brief: '[Document info]\nTitle: T\n\n[Translation brief]\nGenre: docs\nTone: 문어체\nGlossary:\n- weights = 가중치' };
  const show = (r) => reportSections(r).map((s) => s.rows.map((x) => x.slice(0, 2).join('=')).join('|') || s.empty).join('/');
  assert.strictEqual(show(base), '글 종류=docs|말투=문어체/weights=가중치/npm i=/총 시간=42초|번역할 글 고르기=5초|문서 분석=6초|번역=31초/다시 요청=2개|루프 끊음=1번|미번역=1개');
  assert.ok(reportText(base).includes('[번역에서 뺀 글 1개]\nnpm i\n\n[걸린 시간]'));
  const off = show({ ...base, brief: null, briefState: 'off', briefMs: undefined, filterOn: false, filterMs: undefined, skipped: [], skippedCount: 0, missed: undefined, error: '중간에 취소했습니다' });
  assert.ok(off.includes('번역할 글 고르기=꺼짐|문서 분석=꺼짐') && off.includes("'번역할 글 고르기'가 꺼져 있습니다") && off.endsWith('루프 끊음=1번|중간에 취소했습니다='));
  assert.ok(show({ ...base, brief: null, briefError: '시간 초과' }).startsWith('실패 — 시간 초과'));
});

test('주고받은 내용: 같은 페이지의 것만 보여주고, 주소 한 단계씩 돌아간다', () => {
  const { logOf, parentHash, isHome, sectionFromHash, requestName, requestResult, requestRows } = loadFrom(optionsSrc,
    ['logOf', 'parentHash', 'isHome', 'sectionFromHash', 'requestName', 'requestResult', 'requestRows', 'formatDuration'], { SECTIONS: ['translation', 'report'] });
  const log = { at: 5 };
  assert.ok(logOf({ at: 5 }, log) === log && logOf({ at: 4 }, log) === null && logOf(null, log) === null && logOf({ at: 5 }, undefined) === null);
  assert.strictEqual(['#report/log/3', '#report/log', '#report', ''].map(parentHash).join(), '#report/log,#report,,');
  assert.ok(!isHome('#report/log/3') && sectionFromHash('#report/log/3') === 'report');
  const all = [{ name: '번역', no: 1, total: 3 }, { name: '번역', no: 4, total: 5, ms: 9000, problem: '실패', error: '시간 초과', values: { model: 'm', temperature: 0 } }, { name: '문서 분석' }];
  assert.strictEqual(all.map((r) => requestName(r, all)).join(), '번역 1/5,번역 4/5,문서 분석');
  assert.strictEqual(requestResult(all[1]), '실패 · 9초');
  assert.strictEqual(requestRows(all[1]).map((x) => x.slice(0, 2).join('=')).join(), 'model=m'.replace('model', '모델') + ',effort=보내지 않음,temperature=0,걸린 시간=9초,문제=시간 초과');
});

test('isHome: 섹션 주소가 아니면 메뉴 목록', () => {
  const SECTIONS = ['translation', 'server'];
  const { isHome } = loadFrom(optionsSrc, ['isHome'], { SECTIONS });
  assert.strictEqual(isHome(''), true);
  assert.strictEqual(isHome('#nope'), true);
  assert.strictEqual(isHome('#server'), false);
});

test('0이 자동인 숫자 칸은 비워 보여주고, 비우면 0으로 저장한다', () => {
  const { readFieldValue, writeFieldValue } = loadFrom(optionsSrc, ['readFieldValue', 'writeFieldValue'], { DEFAULT_SETTINGS });
  const field = { id: 'maxTokens', kind: 'int', auto: true };
  const el = { value: 'x' };
  writeFieldValue(field, el, 0);
  assert.strictEqual(el.value, '');
  assert.strictEqual(readFieldValue(field, el), 0);
  writeFieldValue(field, el, 4096);
  assert.strictEqual(el.value, 4096);
  writeFieldValue({ id: 'pageButtonIdleSec', kind: 'int' }, el, 0);
  assert.strictEqual(el.value, 0, '선택 목록의 0(사라지지 않음)은 그대로 둔다');
});

test('FIELDS의 모든 항목이 설정 페이지 HTML에 있고, 팝업과 색이 같다', () => {
  const html = readFile('options/options.html');
  const ids = optionsSrc.match(/const FIELDS = \[[\s\S]*?\n\];/)[0].match(/id: '[^']+'/g).map((x) => x.slice(5, -1));
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), id);
  const colors = (css) => css.slice(css.indexOf(':root {'), css.indexOf('--bad-soft', css.indexOf('prefers-color-scheme')));
  assert.strictEqual(colors(readFile('options/options.css')), colors(readFile('popup/popup.css')));
});

// ── 옵션 페이지 진입 (Safari) ────────────────────────────

test('팝업의 설정 버튼은 tabs.create + getURL로 연다 (openOptionsPage 미사용)', () => {
  assert.ok(popupSrc.includes("chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') + from })"),
    'Safari에서 runtime.openOptionsPage()는 동작이 불확실');
  assert.ok(!popupSrc.includes('chrome.runtime.openOptionsPage('),
    'openOptionsPage 호출부가 남아있으면 안 됨 (주석 언급은 무관)');
});

test('배경색: 고른 색과 진하기를 쓰고, 이상한 값은 기본색으로', () => {
  const a = loadFrom(sharedSrc, ['highlightTint']).highlightTint;
  assert.strictEqual(a('#ffcc00', 'medium', false), 'rgba(255, 204, 0, 0.2)');
  assert.strictEqual(a('red;}', 'x', false), 'rgba(127, 119, 221, 0.1)');
});

test('팝업: 창을 넘치면 덜 급한 줄부터 접고, 자리가 나면 편다', () => {
  const on = new Set();
  const heights = { tight: 25, 'fold-run': 76, 'fold-effort': 34 };
  const body = {
    classList: { toggle: (name, want) => (want ? on.add(name) : on.delete(name)) },
    get offsetHeight() { return 450 - Array.from(on).reduce((sum, name) => sum + heights[name], 0); },
  };
  const { fitPopup } = loadFrom(popupSrc, ['fitPopup'], { document: { body }, FIT_STEPS: Object.keys(heights) });
  const fit = (room) => { fitPopup(room); return Array.from(on).join(' '); };
  assert.strictEqual(fit(430), 'tight');
  assert.strictEqual(fit(350), 'tight fold-run');
  assert.strictEqual(fit(200), 'tight fold-run fold-effort', '다 접어도 넘치면 스크롤');
  assert.strictEqual(fit(800), '');
});

test('팝업 HTML에 설정 입력 폼이 남아있지 않음', () => {
  const html = readFile('popup/popup.html');
  assert.ok(!html.includes('settingsPanel'), '설정 패널은 options 페이지로 이동함');
  for (const id of ['serverUrl', 'lmStudioUrl', 'model', 'maxTokens', 'apiTimeout',
                    'nodeFallback', 'filterEnabled', 'contextEnabled',
                    'maxSegmentChars', 'maxConcurrentRequests']) {
    assert.ok(!html.includes(`id="${id}"`), `팝업에 ${id} 입력이 남아있음`);
  }
  for (const id of ['sourceLang', 'translationMode', 'reasoningEffort']) {
    assert.ok(html.includes(`id="${id}"`), `실행용 ${id}는 팝업에 있어야 함`);
  }
});

// ── 등록 서버 목록 ───────────────────────────────────────

const SERVER_FNS = ['serverList', 'activeServer', 'selectServerPatch', 'serverLabel', 'formatServerHost'];
const URL_STUB = function (u) { // JSC에는 URL이 없다
  const m = /^https?:\/\/([^/]+)/.exec(u);
  if (!m) throw new Error('invalid');
  this.host = m[1];
};
const loadOptionsServers = () => loadFrom(optionsSrc,
  [...SERVER_FNS, 'updateServerPatch', 'addServerPatch', 'removeServerPatch'],
  { DEFAULT_SETTINGS, URL: URL_STUB });
const LEGACY = { serverUrl: 'http://a:1', apiToken: 'ta', model: 'ma', servers: [], activeServerId: '' };

test('서버 목록: 도입 이전 설정은 기존 접속 정보가 1번 서버가 된다', () => {
  {
    const f = loadFrom(pagesSrc, SERVER_FNS, { URL: URL_STUB });
    assert.strictEqual(f.serverList(LEGACY).length, 1);
    assert.strictEqual(f.activeServer(LEGACY).serverUrl, 'http://a:1');
    assert.strictEqual(f.activeServer(LEGACY).apiToken, 'ta');
    assert.strictEqual(f.serverLabel({ name: '맥', serverUrl: 'http://a:1' }), '맥 (a:1)');
    assert.strictEqual(f.serverLabel({ name: '', serverUrl: 'http://a:1' }), 'a:1');
    assert.strictEqual(Object.keys(f.selectServerPatch(LEGACY, '없는 id')).length, 0);
  }
});

test('서버 목록: 추가 → 편집 → 전환해도 각 서버의 주소·토큰·모델이 섞이지 않는다', () => {
  const f = loadOptionsServers();
  let s = { ...LEGACY };
  s = { ...s, ...f.addServerPatch(s, 'b') };
  assert.strictEqual(s.servers.length, 2, '기존 서버가 목록에 보존돼야 함');
  assert.strictEqual(s.apiToken, '', '앞 서버의 토큰이 새 서버로 새면 안 됨');
  s = { ...s, ...f.updateServerPatch(s, 'b', { serverUrl: 'http://b:2', apiToken: 'tb', model: 'mb' }) };
  assert.strictEqual(s.serverUrl, 'http://b:2', '쓰는 중인 서버의 편집은 최상위 값에도 반영');
  s = { ...s, ...f.selectServerPatch(s, 'default') };
  assert.strictEqual([s.serverUrl, s.apiToken, s.model].join(), 'http://a:1,ta,ma');
  s = { ...s, ...f.selectServerPatch(s, 'b') };
  assert.strictEqual([s.serverUrl, s.apiToken, s.model].join(), 'http://b:2,tb,mb');
});

test('서버 목록: 쓰지 않는 서버를 편집해도 현재 접속 정보는 그대로', () => {
  const f = loadOptionsServers();
  let s = { ...LEGACY, ...f.addServerPatch(LEGACY, 'b') };
  s = { ...s, ...f.updateServerPatch(s, 'default', { model: '늦게 저장된 모델' }) };
  assert.strictEqual(s.activeServerId, 'b');
  assert.strictEqual(s.model, '', 'b의 모델이 바뀌면 안 됨');
  assert.strictEqual(f.serverList(s)[0].model, '늦게 저장된 모델');
});

test('서버 목록: 삭제하면 남은 서버로 전환, 마지막 하나는 못 지운다', () => {
  const f = loadOptionsServers();
  let s = { ...LEGACY, ...f.addServerPatch(LEGACY, 'b') };
  s = { ...s, ...f.removeServerPatch(s, 'b') };
  assert.strictEqual(s.servers.length, 1);
  assert.strictEqual(s.serverUrl, 'http://a:1');
  assert.strictEqual(Object.keys(f.removeServerPatch(s, 'default')).length, 0);
});

const transfer = () => loadFrom(optionsSrc,
  [...SERVER_FNS, 'normalizeServerUrl', 'exportServersText', 'parseServersText', 'isServerUrl', 'isLoopbackUrl', 'planImport', 'importPatch', 'importKindText'],
  { URL: FakeURL });

// JavaScriptCore에는 URL이 없다
function FakeURL(url) {
  const m = /^(\w+:)\/\/((\[[^\]]+\]|[^:/?#\s]+)(:\d+)?)([/?#]|$)/.exec(url);
  if (!m) throw new Error('Invalid URL');
  this.protocol = m[1];
  this.host = m[2];
  this.hostname = m[3];
}

test('서버 내보내기: 토큰은 고른 경우에만 담고, 다시 읽으면 같다', () => {
  const f = transfer();
  const list = [{ id: 'a', name: '집', serverUrl: 'http://h:1', apiToken: 'secret', model: 'm' }];
  assert.ok(!f.exportServersText(list, false).includes('secret'));
  const back = f.parseServersText(`보냄: ${f.exportServersText(list, true)} 끝`).servers;
  assert.strictEqual(JSON.stringify(back), JSON.stringify([{ name: '집', serverUrl: 'http://h:1', apiToken: 'secret', model: 'm' }]));
});

test('서버 가져오기: 잘린 글·다른 글·잘못된 주소는 통째로 거절', () => {
  const f = transfer();
  const text = f.exportServersText([{ serverUrl: 'http://h:1' }, { serverUrl: 'http://i:1' }], false);
  assert.ok(f.parseServersText(text.slice(0, -20)).error);
  assert.ok(f.parseServersText('').error);
  assert.ok(f.parseServersText('{"a":1}').error);
  assert.ok(f.parseServersText(text.replace('"version": 1', '"version": 2')).error);
  assert.ok(f.parseServersText(text.replace('http://i:1', '')).error);
  assert.ok(f.parseServersText('{"app":"local-translate","version":1,"servers":[null]}').error);
});

test('planImport: 같은 주소는 바꾸고 없으면 추가, 빈 값으로 덮거나 지우지 않는다', () => {
  const f = transfer();
  const mine = [
    { id: 'a', name: '집', serverUrl: 'http://h:1', apiToken: 'tok', model: 'old' },
    { id: 'b', name: '내 것', serverUrl: 'http://only-here:1', apiToken: '', model: '' },
  ];
  const incoming = [
    { name: '', serverUrl: 'http://h:1', apiToken: '', model: 'new' },
    { name: '회사', serverUrl: 'http://w:1', apiToken: '', model: 'w' },
  ];
  const { servers, rows } = f.planImport(mine, incoming, (i) => `n${i}`);
  assert.strictEqual(servers.length, 3);
  assert.strictEqual(JSON.stringify(servers[0]), JSON.stringify({ ...mine[0], model: 'new' }));
  assert.strictEqual(servers[2].id, 'n1');
  assert.strictEqual(rows.map(f.importKindText).join(), '모델 바뀜,새로 추가');
  assert.strictEqual(mine[0].model, 'old', '미리보기가 지금 설정을 건드리면 안 됨');
  const again = f.planImport(servers, incoming, (i) => `m${i}`);
  assert.strictEqual(again.rows.map((x) => x.kind).join(), 'same,same', '두 번 가져와도 늘지 않음');
});

test('planImport: 고르지 않은 서버는 추가도 변경도 하지 않고, 짝은 그대로다', () => {
  const f = transfer();
  const mine = [{ id: 'a', name: 'A', serverUrl: 'http://h:1', apiToken: '', model: 'old' }];
  const incoming = [
    { name: 'A', serverUrl: 'http://h:1', apiToken: '', model: 'new' },
    { name: 'B', serverUrl: 'http://h:1', apiToken: '', model: 'b' },
    { name: 'C', serverUrl: 'http://c:1', apiToken: '', model: 'c' },
  ];
  const { servers, rows } = f.planImport(mine, incoming, (i) => `n${i}`, (i) => i === 1);
  assert.strictEqual(rows.map((x) => x.kind).join(), 'update,add,add', '화면에 보여준 것과 같음');
  assert.strictEqual(servers.map((x) => `${x.name}:${x.model}`).join(), 'A:old,B:b');
});

test('planImport: 한 주소에 모델이 다른 서버 둘이면 이름으로 짝짓는다', () => {
  const f = transfer();
  const mine = [
    { id: 'a', name: 'A', serverUrl: 'http://h:1', apiToken: '', model: 'ma' },
    { id: 'b', name: 'B', serverUrl: 'http://h:1', apiToken: '', model: 'mb' },
  ];
  const { rows } = f.planImport(mine, [{ ...mine[1] }, { ...mine[0] }], String);
  assert.strictEqual(rows.map((x) => x.kind).join(), 'same,same');
});

test('importPatch: 고른 서버는 그대로, 그 서버의 바뀐 모델은 최상위에도', () => {
  const f = transfer();
  const { servers } = f.planImport(f.serverList(LEGACY),
    [{ name: '새', serverUrl: 'http://n:1', apiToken: '', model: 'n' },
      { name: '', serverUrl: LEGACY.serverUrl, apiToken: '', model: '바뀐 모델' }], (i) => `n${i}`);
  const patch = f.importPatch(LEGACY, servers);
  assert.strictEqual(patch.activeServerId, 'default');
  assert.strictEqual(patch.serverUrl, LEGACY.serverUrl);
  assert.strictEqual(patch.model, '바뀐 모델');
});

test('isLoopbackUrl: 기기마다 뜻이 달라지는 주소만', () => {
  const { isLoopbackUrl } = transfer();
  for (const u of ['http://localhost:1', 'http://127.0.0.1:1', 'http://[::1]:1']) assert.ok(isLoopbackUrl(u), u);
  for (const u of ['http://192.168.0.5:1', 'http://localhost.example.com']) assert.ok(!isLoopbackUrl(u), u);
});

test('normalizeServerUrl: 흔한 입력을 요청 가능한 주소로', () => {
  const { normalizeServerUrl } = loadFrom(optionsSrc, ['normalizeServerUrl']);
  assert.strictEqual(normalizeServerUrl(' 192.168.0.5:1234 '), 'http://192.168.0.5:1234');
  assert.strictEqual(normalizeServerUrl('http://h:1/v1/'), 'http://h:1', '/v1은 요청할 때 붙으므로 중복 제거');
  assert.strictEqual(normalizeServerUrl('https://h/proxy/'), 'https://h/proxy');
  assert.strictEqual(normalizeServerUrl(''), '');
});

test('모델 목록: 이상한 응답에도 안전하고 기본 선택은 임베딩 모델을 피한다', () => {
  const { parseModelIds } = loadFrom(pagesSrc, ['parseModelIds']);
  const { pickDefaultModel } = loadFrom(optionsSrc, ['pickDefaultModel']);
  assert.strictEqual(parseModelIds({ data: [{ id: 'a' }, null, {}, { id: 'b' }] }).join(), 'a,b');
  assert.strictEqual(parseModelIds(null).length, 0);
  assert.strictEqual(parseModelIds({ data: 'x' }).length, 0);
  assert.strictEqual(pickDefaultModel(['text-embedding-nomic', 'qwen']), 'qwen');
  assert.strictEqual(pickDefaultModel([]), '');
});

test('기본값 복원: 서버 정보는 건드리지 않고 나머지는 전부 되돌린다', () => {
  const { resetPatch } = loadFrom(optionsSrc, ['resetPatch']);
  const keep = new Function(optionsSrc.match(/const RESET_KEEP = \[[^\]]*\];/)[0] + '\nreturn RESET_KEEP;')();
  const defaults = DEFAULT_SETTINGS;
  const patch = resetPatch(defaults, keep);
  for (const k of ['serverUrl', 'apiToken', 'model', 'servers', 'activeServerId']) {
    assert.ok(!(k in patch), `${k}가 초기화되면 접속 정보를 잃는다`);
  }
  assert.strictEqual(Object.keys(patch).length, Object.keys(defaults).length - 5);
  assert.ok('serverUrl' in defaults, '원본 기본값 객체를 변형하면 안 됨');
});

test('popup: 취소는 안내로, 실패는 에러로 표시', () => {
  assert.ok(popupSrc.includes('if (message.cancelled) showNotice(message.message)'), '취소 분기');
  assert.ok(extractFrom(popupSrc, 'showError').includes("classList.remove('notice')"),
    '취소 뒤 진짜 에러가 회색 안내로 보이면 안 됨');
});

test('popup: 취소 버튼의 잠금이 idle 복귀 때 풀린다', () => {
  const fn = extractFrom(popupSrc, 'resetToIdle');
  assert.ok(fn.includes('btnCancel.disabled = false'),
    '안 풀면 같은 팝업에서 두 번째 취소가 안 눌린다');
});

// ── 단축키 입력 ─────────────────────────────────────────

test('단축키 입력: 조합키가 있어야 저장하고, 지우기·취소·이동 키를 구분한다', () => {
  const { readShortcutKey, formatShortcut } = loadFrom(optionsSrc, ['shortcutFromEvent', 'readShortcutKey', 'formatShortcut'], {});
  const press = (e) => readShortcutKey(e, ['Alt+KeyZ']);
  assert.strictEqual(press({ altKey: true, code: 'KeyQ' }).save, 'Alt+KeyQ');
  assert.strictEqual(press({ code: 'F6' }).save, 'F6', '기능 키는 단독 허용');
  assert.ok(press({ code: 'KeyQ' }).error, '글자 단독은 읽다가 잘못 눌린다');
  assert.ok(press({ shiftKey: true, code: 'KeyQ' }).error);
  assert.ok(press({ altKey: true, code: 'KeyZ' }).error, '다른 동작과 겹침');
  assert.strictEqual(press({ code: 'Backspace' }).save, '', '끄기');
  assert.strictEqual(press({ code: 'Escape' }).blur, true);
  assert.strictEqual(press({ code: 'Tab' }), null);
  assert.strictEqual(press({ altKey: true, code: 'AltLeft' }), null);
  assert.strictEqual(formatShortcut('Ctrl+Alt+Shift+Digit1'), '⌃⌥⇧1');
  assert.strictEqual(formatShortcut(''), '');
});

test('popup 모델 선택: 목록에 없는 모델도 유지하고, 목록을 모르면 잠근다', () => {
  const f = new Function(`${extractFrom(popupSrc, 'modelChoices')}; return modelChoices;`)();
  const show = (r) => `${r.options.map((o) => o.label).join('|')} ${r.disabled}`;
  assert.strictEqual(show(f(['a', 'b'], 'b')), 'a|b false');
  assert.strictEqual(show(f(['a'], 'x')), 'x (서버 목록에 없음)|a false');
  assert.strictEqual(show(f(null, 'x')), 'x true');
  assert.strictEqual(show(f(['a'], '')), '모델을 선택하세요|a false');
});

test('popup Reasoning 선택: 고를 수 있는 값이 설정 페이지와 같다', () => {
  const values = (path) => {
    const html = readFile(path);
    const from = html.indexOf('<select id="reasoningEffort">');
    return (html.slice(from, html.indexOf('</select>', from)).match(/value="[^"]*"/g) || []).join();
  };
  assert.strictEqual(values('popup/popup.html'), values('options/options.html'));
  assert.ok(values('popup/popup.html').includes('"none"'));
  const dial = readFile('content.js').match(/const CHAT_EFFORTS = (\[.*\]);/)[1].replace(/'/g, '"');
  assert.strictEqual(JSON.parse(dial).map(([v]) => `value="${v}"`).join(), values('popup/popup.html'), '질문 창 다이얼도 같다');
});

test('lines 필드: 한 줄에 하나씩, 빈 줄·중복은 버리고 전부 지우면 빈 목록', () => {
  const { readFieldValue, writeFieldValue } = loadFrom(optionsSrc, ['readFieldValue', 'writeFieldValue', 'readLines'], { DEFAULT_SETTINGS });
  const field = { id: 'chatPresets', kind: 'lines' };
  assert.strictEqual(readFieldValue(field, { value: ' 요약해줘 \n\n근거는?\n요약해줘\n' }).join('|'), '요약해줘|근거는?');
  assert.strictEqual(readFieldValue(field, { value: ' \n' }).length, 0, '기본값으로 되살아나면 버튼을 없앨 수 없다');
  const el = {};
  writeFieldValue(field, el, []);
  assert.strictEqual(el.value, '');
  writeFieldValue(field, el, undefined);
  assert.strictEqual(el.value, DEFAULT_SETTINGS.chatPresets.join('\n'));
});

test('ⓘ 버튼마다 보여줄 설명이 있다', () => {
  const html = readFile('options/options.html');
  const targets = [...html.matchAll(/data-info="(\w+)"/g)].map((m) => m[1]);
  assert.ok(targets.length > 0);
  for (const id of targets) assert.ok(html.includes(`<ul id="${id}" hidden><li>`), id);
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
