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

const src = readFile('popup/shared.js') + '\n' + readFile('background.js');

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
  assert.ok(src.includes('페이지를 새로 고친 뒤 다시 눌러 주세요'),
    'unreachable 분기의 사용자 안내 메시지가 있어야 함');
});

test('packUnits: 글자 예산 greedy 패킹', () => {
  const { packUnits } = load(['packUnits']);
  const u = (n, len) => ({ id: n, text: 'x'.repeat(len) });
  const groups = packUnits([u('a', 30), u('b', 600), u('c', 800), u('d', 25), u('e', 1200), u('f', 200)], 1500);
  assert.strictEqual(groups.length, 2, 'a(30)+b(600)+c(800)+d(25)=1455 < 1500, then e(1200) exceeds; e(1200)+f(200)=1400 fits');
  assert.strictEqual(groups[0].map((x) => x.id).join(','), 'a,b,c,d');
  assert.strictEqual(groups[1].map((x) => x.id).join(','), 'e,f', 'split 후 두 번째 그룹도 multi-unit 누적 검증');
});

test('packUnits: 예산보다 큰 단위도 단독 그룹으로 포함 (버리지 않음)', () => {
  const { packUnits } = load(['packUnits']);
  const groups = packUnits([{ id: 'big', text: 'x'.repeat(3000) }, { id: 's', text: 'y' }], 1500);
  assert.strictEqual(groups.length, 2);
  assert.strictEqual(groups[0][0].id, 'big');
});

test('packUnits: 빈 배열', () => {
  const { packUnits } = load(['packUnits']);
  const groups = packUnits([], 1500);
  assert.strictEqual(groups.length, 0, '빈 입력은 빈 배열 반환');
});

test('packUnits: 경계값 정확히 맞춤 (split 조건 > 사용)', () => {
  const { packUnits } = load(['packUnits']);
  const u = (n, len) => ({ id: n, text: 'x'.repeat(len) });
  const groups = packUnits([u('x', 1000), u('y', 500)], 1500);
  assert.strictEqual(groups.length, 1, 'x(1000)+y(500)=1500 정확히 맞으면 한 그룹');
  assert.strictEqual(groups[0].map((x) => x.id).join(','), 'x,y', 'split 조건이 > 이므로 정확한 경계는 포함');
});

test('effectiveMaxSegmentChars: 0=1500, 하한 300', () => {
  const { effectiveMaxSegmentChars } = load(['effectiveMaxSegmentChars']);
  assert.strictEqual(effectiveMaxSegmentChars({ maxSegmentChars: 0 }), 1500);
  assert.strictEqual(effectiveMaxSegmentChars({ maxSegmentChars: 50 }), 300);
  assert.strictEqual(effectiveMaxSegmentChars({ maxSegmentChars: 2000 }), 2000);
});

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

test('parseFilterDecisions: 기본 파싱 (대소문자 무시)', () => {
  const { parseFilterDecisions } = load(['parseFilterDecisions']);
  const d = parseFilterDecisions('0: YES\n1: NO\n2: yes', 3);
  assert.strictEqual(d.get(0), true);
  assert.strictEqual(d.get(1), false);
  assert.strictEqual(d.get(2), true, '소문자 yes도 인식');
});

test('parseFilterDecisions: 프리앰블/빈 줄이 뒤쪽 정답 라인을 잘라먹지 않음', () => {
  const { parseFilterDecisions } = load(['parseFilterDecisions']);
  const d = parseFilterDecisions('Here are the results:\n\n0: YES\n1: NO', 2);
  assert.strictEqual(d.get(0), true, '비매칭 라인이 파싱 예산을 소모하면 안 됨');
  assert.strictEqual(d.get(1), false, '마지막 정답 라인까지 파싱되어야 함');
});

test('parseFilterDecisions: 범위 밖 인덱스는 무시, 미분류는 YES (fail-open)', () => {
  const { parseFilterDecisions } = load(['parseFilterDecisions']);
  const d = parseFilterDecisions('0: NO\n7: NO', 2);
  assert.strictEqual(d.get(0), false);
  assert.strictEqual(d.get(1), true, '미분류 인덱스는 번역 누락 방지 위해 YES');
  assert.strictEqual(d.has(7), false, 'groupSize 밖 인덱스는 버려야 함');
});

test('parseFilterDecisions: 모델이 응답을 반복해도 첫 블록이 이김', () => {
  const { parseFilterDecisions } = load(['parseFilterDecisions']);
  const d = parseFilterDecisions('0: YES\n1: NO\n0: YES\n1: YES', 2);
  assert.strictEqual(d.get(1), false, '전체 인덱스 수집 완료 후 반복 블록은 무시');
});

test('parseFilterDecisions: 빈 응답/형식 불일치는 전부 YES', () => {
  const { parseFilterDecisions } = load(['parseFilterDecisions']);
  const d1 = parseFilterDecisions('', 2);
  assert.strictEqual(d1.get(0), true);
  assert.strictEqual(d1.get(1), true);
  const d2 = parseFilterDecisions('0: YES — because it is prose', 1);
  assert.strictEqual(d2.get(0), true, '설명이 붙은 라인은 비매칭 → 기본 YES');
});

test('filterUnits 배선: 사용자 취소 전파 + fail-open 통과 (문자열 수준)', () => {
  assert.ok(src.includes('function filterUnits('), '필터 모듈 존재');
  assert.ok(src.includes('parseFilterDecisions(rawResponse, groupSize)'),
    'filterUnits가 파싱을 순수 함수에 위임해야 함');
  assert.ok(src.includes("if (err.name === 'AbortError' && session.cancelled) throw err;"),
    '사용자 취소는 그룹 fail-open으로 삼키지 말고 전파해야 함');
});

test('dedupeUnits: 직렬화 문자열이 완전히 같은 유닛은 대표 1개로 축약', () => {
  const { dedupeUnits } = load(['dedupeUnits']);
  const units = [
    { id: 'u1', text: '<span0>Reply</span0>' },
    { id: 'u2', text: 'Hello world' },
    { id: 'u3', text: '<span0>Reply</span0>' },
    { id: 'u4', text: '<span0>Reply</span0>' },
    { id: 'u5', text: 'Reply' }, // 마커 없는 평문은 구조가 다르므로 별개 유닛
  ];
  const { reps, groups } = dedupeUnits(units);
  assert.strictEqual(reps.length, 3, '중복 3개가 대표 1개로');
  assert.strictEqual(reps.map((r) => r.id).join(','), 'u1,u2,u5', '대표는 첫 등장, 순서 유지');
  assert.strictEqual(groups.get('u1').join(','), 'u3,u4', '대표 id → 나머지 중복 id들');
  assert.strictEqual(groups.has('u2'), false, '중복 없는 유닛은 groups에 없음');
});

test('dedupeUnits: 중복 없으면 원본 그대로', () => {
  const { dedupeUnits } = load(['dedupeUnits']);
  const units = [{ id: 'a', text: 'x' }, { id: 'b', text: 'y' }];
  const { reps, groups } = dedupeUnits(units);
  assert.strictEqual(reps.length, 2);
  assert.strictEqual(groups.size, 0);
});

test('fanOutTranslations: 대표 번역을 중복 유닛들에 복사, 누락 대표는 팬아웃 안 함', () => {
  const fns = load(['dedupeUnits', 'fanOutTranslations']);
  const translations = new Map([['u1', '<span0>답글</span0>']]);
  const groups = new Map([['u1', ['u3', 'u4']], ['u9', ['u10']]]); // u9는 번역 누락(재시도 후에도 없음)
  fns.fanOutTranslations(translations, groups);
  assert.strictEqual(translations.get('u3'), '<span0>답글</span0>');
  assert.strictEqual(translations.get('u4'), '<span0>답글</span0>');
  assert.strictEqual(translations.has('u10'), false, '대표가 누락이면 중복도 원문 유지로 남아야 함');
});

test('handleStartTranslate가 dedup을 배선함 (문자열 수준)', () => {
  assert.ok(src.includes('dedupeUnits(translateUnits)'), '메인 번역 전에 dedup');
  assert.ok(src.includes('fanOutTranslations('), '번역 후 팬아웃');
  const dedupIdx = src.indexOf('dedupeUnits(translateUnits)');
  const translateIdx = src.indexOf('await translateItems(', dedupIdx);
  assert.ok(dedupIdx !== -1 && translateIdx !== -1 && dedupIdx < translateIdx,
    'dedup은 translateItems 호출 전이어야 함');
});

test('sweepTranslationState: 닫힌 탭/유령 inProgress 삭제, done은 유지', () => {
  const { sweepTranslationState, entryStatus } = load(['sweepTranslationState', 'entryStatus']);
  const done2 = { status: 'done', segments: 12, elapsedSec: 42 };
  const state = {
    '1': { status: 'inProgress' },
    '2': done2,
    '3': { status: 'inProgress' },
    '4': { status: 'done', segments: 3, elapsedSec: 7 },
  };
  // 열린 탭: 1,2,3 (4는 닫힘). 살아있는 세션: 1만.
  const next = sweepTranslationState(state, [1, 2, 3], [1]);
  assert.strictEqual(entryStatus(next['1']), 'inProgress', '세션 살아있는 inProgress 유지');
  assert.strictEqual(next['2'], done2, '세션 없어도 done은 유지 — 소요시간까지 통째로 보존');
  assert.strictEqual('3' in next, false, '세션 없는 inProgress는 유령 — 삭제');
  assert.strictEqual('4' in next, false, '닫힌 탭 엔트리 삭제');
});

test('sweepTranslationState: 빈/누락 state는 빈 객체', () => {
  const { sweepTranslationState } = load(['sweepTranslationState']);
  assert.strictEqual(Object.keys(sweepTranslationState({}, [1], [])).length, 0);
  assert.strictEqual(Object.keys(sweepTranslationState(undefined, [1], [])).length, 0);
});

// 옛 버전은 엔트리를 문자열('inProgress'|'done')로 저장했음 — 마이그레이션 없이 읽히기만 하면 됨
test('entryStatus: 객체 엔트리와 레거시 문자열 엔트리 둘 다 status를 뽑음', () => {
  const { entryStatus, sweepTranslationState } = load(['entryStatus', 'sweepTranslationState']);
  assert.strictEqual(entryStatus({ status: 'done', segments: 1, elapsedSec: 2 }), 'done');
  assert.strictEqual(entryStatus('inProgress'), 'inProgress');
  assert.strictEqual(entryStatus(undefined), null);
  const next = sweepTranslationState({ '1': 'inProgress', '2': 'done' }, [1, 2], []);
  assert.strictEqual('1' in next, false, '레거시 문자열 유령도 sweep 대상');
  assert.strictEqual(next['2'], 'done', '레거시 done 문자열은 유지');
});

test('formatDoneText: 세그먼트 수 + 소요시간(초)', () => {
  const { formatDoneText } = load(['formatDoneText']);
  assert.strictEqual(formatDoneText(128, 42), '번역 완료 · 128개 세그먼트 · 42초');
});

test('resolveSessionState: 세션 우선, 유령이면 null', () => {
  const { resolveSessionState } = load(['resolveSessionState', 'entryStatus', 'formatDoneText']);
  const s = resolveSessionState({ progress: { percent: 40, text: '번역 중… (3/7)' } }, { status: 'inProgress' });
  assert.strictEqual(s.status, 'inProgress');
  assert.strictEqual(s.percent, 40);
  assert.strictEqual(s.text, '번역 중… (3/7)');
  const ghost = resolveSessionState(null, { status: 'inProgress' });
  assert.strictEqual(ghost.status, null, '세션 없는 inProgress는 유령 — 없음으로 응답');
  const stopped = resolveSessionState({ cancelled: true, progress: { percent: 0, text: '생각 중' } }, { status: 'inProgress' });
  assert.strictEqual(stopped.status, null, '취소하고 정리하는 중 — 팝업에 취소 버튼을 다시 띄우지 않는다');
  const none = resolveSessionState(null, undefined);
  assert.strictEqual(none.status, null);
});

// 완료 문구는 팝업이 닫혔다 열려도 복원돼야 함 — storage 엔트리에서 그대로 재조립
test('취소 신호: 어느 쪽을 끊어도 요청에 닿고, Safari가 버리는 AbortSignal.any는 쓰지 않는다', () => {
  function AbortController() {
    const heard = [];
    this.signal = { aborted: false, addEventListener: (type, fn) => heard.push(fn) };
    this.abort = () => { if (this.signal.aborted) return; this.signal.aborted = true; heard.forEach((fn) => fn()); };
  }
  const { combineSignals } = load(['combineSignals'], { AbortController });
  for (const which of [0, 1]) {
    const both = [new AbortController(), new AbortController()];
    const signal = combineSignals(both.map((c) => c.signal));
    assert.ok(!signal.aborted);
    both[which].abort();
    assert.ok(signal.aborted);
    assert.ok(combineSignals(both.map((c) => c.signal)).aborted, '이미 취소한 뒤의 요청');
  }
  assert.ok(!/AbortSignal\.any\(/.test(src.replace(/^\s*\/\/.*$/gm, '')));
});

test('떠난 페이지의 안내를 새 페이지에 보내지 않는다', () => {
  const sent = [];
  const chrome = { runtime: { sendMessage: () => sent.push('popup') }, tabs: { sendMessage: () => { sent.push('page'); return { catch() {} }; } } };
  const { reportError } = load(['reportError'], { chrome });
  reportError(1, { notifyPage: true }, { message: 'x' });
  reportError(1, { notifyPage: true, discarded: true }, { message: 'x' });
  assert.strictEqual(sent.join(), 'popup,page,popup');
  assert.ok(/action: 'hideProgress', keepAuto, unfinished, left: session\.discarded/.test(src), '새 페이지가 도착하기 전까지는 앞 페이지가 보인다');
});

test('resolveSessionState: done은 percent 100 + 완료 문구, 레거시 문자열은 문구 없음', () => {
  const { resolveSessionState } = load(['resolveSessionState', 'entryStatus', 'formatDoneText']);
  const d = resolveSessionState(null, { status: 'done', segments: 128, elapsedSec: 42 });
  assert.strictEqual(d.status, 'done');
  assert.strictEqual(d.percent, 100);
  assert.strictEqual(d.text, '번역 완료 · 128개 세그먼트 · 42초');

  const legacy = resolveSessionState(null, 'done');
  assert.strictEqual(legacy.status, 'done', 'Undo 버튼 복원은 되어야 함');
  assert.strictEqual(legacy.text, null, '소요시간이 없으므로 진행률 줄은 안 띄움');
  assert.strictEqual(legacy.percent, null);
});

test('배치 폴백 + silent 회복 배선 (문자열 수준)', () => {
  assert.ok(src.includes('function translateItems(items, settings, effectiveLang, session, tabId, silent, contextBlock, onGroupTranslated, nextGroup)'),
    'translateItems가 signal 대신 session을 받아야 함 (contextBlock 추가)');
  assert.ok(src.includes("phase === 'main' && !silent"),
    'silent일 때 진행률 보고를 생략해야 함 (회복 라운드 진행률 역행 방지)');
  assert.ok(src.includes("text.trim() === ''"),
    '빈 줄 번역은 누락으로 취급해야 함');
});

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
  assert.ok(/action: 'done',\s+tabId,/.test(src), 'done에 tabId');
  assert.ok(!src.includes('translationInProgress: { tabId }'), '단일 슬롯 storage 쓰기 폐지');
});

// 소요시간은 세션 시작(createSession) 기준 — 사용자가 버튼 누르고 기다린 전체 시간
test('소요시간 배선: startedAt 기록 → storage 저장 → done 메시지 문구 (문자열 수준)', () => {
  assert.ok(/startedAt: Date\.now\(\)/.test(src), 'createSession이 시작 시각 기록');
  const hsStart = src.indexOf('async function handleStartTranslate(');
  const hsFn = src.slice(hsStart, src.indexOf('\n}', hsStart));
  assert.ok(hsFn.includes('Math.max(1, Math.round((Date.now() - session.startedAt) / 1000))'),
    '초 단위 반올림, 1초 미만도 0초가 아닌 1초');
  assert.ok(hsFn.includes("state[tabId] = { status: 'done', segments, elapsedSec, missed, saved: savedCount }"),
    'storage에 소요시간까지 저장해야 팝업 재오픈 시 복원됨');
  assert.ok(hsFn.includes('text: formatDoneText(segments, elapsedSec, missed, savedCount)'),
    'done 메시지도 같은 포맷터를 거쳐 팝업/재오픈 문구가 일치');
});

test('reportProgress: 팝업/페이지 하단 바/session.progress 3채널 동기화', () => {
  const start = src.indexOf('function reportProgress(');
  assert.ok(start !== -1, 'reportProgress 헬퍼 존재');
  const fn = src.slice(start, src.indexOf('\n}', start));
  assert.ok(fn.includes('session.progress = { percent, text }'), 'session.progress 갱신 — 재오픈 시 get-session-state가 이 값을 읽음');
  assert.ok(/action: 'progress',[\s\S]*?tabId,[\s\S]*?percent,/.test(fn), '팝업에 action:progress + tabId + percent');
  assert.ok(fn.includes("action: 'setProgress', percent, text"), '페이지 하단 바에 동일 percent/text 전달');

  assert.ok(src.includes('reportProgress(tabId, session, 0, `처리 중 · 번역할 글 고르기 ${doneGroups}/${groups.length}`, doneGroups, groups.length)'),
    'filterUnits도 reportProgress를 거쳐 팝업/session.progress까지 갱신 (이전엔 페이지 하단 바만 갱신해 팝업이 "번역 중..."에 머물렀음)');
  assert.ok(src.includes('reportProgress(tabId, session, 0, analyzing)'),
    'buildContextBlock도 reportProgress를 거쳐야 팝업 재오픈 시 문구가 복원됨');

  const tiStart = src.indexOf('async function translateItems(');
  const tiFn = src.slice(tiStart, src.indexOf('\n}', tiStart));
  assert.ok(tiFn.includes('reportProgress(tabId, session, pct, text, done, items.length)'),
    '메인 번역 진행률도 같은 헬퍼로 통일');
});

// 단계 전환은 "그 단계에 진입할 때" 보고해야 함. 예전엔 '문서 분석 중…'만 시작 시점 보고이고
// 나머지가 전부 완료 시점 보고라, 브리프 응답이 온 뒤에도 첫 번역 그룹이 끝날 때까지 문구가
// '문서 분석 중…'에 멈춰 있었음 — 아래 지점들이 그 침묵 구간을 메움
test('단계 시작 보고: 추출/전처리/번역/재요청/주입/서식복구 진입 시점마다 문구 갱신', () => {
  const hsStart = src.indexOf('async function handleStartTranslate(');
  const hsFn = src.slice(hsStart, src.indexOf('\n}', hsStart));
  assert.ok(hsFn.includes("reportProgress(tabId, session, 0, '처리 중 · 글 모으기')"),
    'extract-units 이전 — 세션 시작 직후 문구');
  assert.ok(hsFn.includes("reportProgress(tabId, session, 100, '처리 중 · 번역 적용')"),
    'inject-units 직전 문구');
  assert.ok(hsFn.includes("reportProgress(tabId, session, 100, '처리 중 · 서식 복구')"),
    'invalid 단위 회복 패스는 silent라 여기서만 문구를 씀');

  const fuStart = src.indexOf('async function filterUnits(');
  const fuFn = src.slice(fuStart, src.indexOf('\n}', fuStart));
  assert.ok(fuFn.includes("reportProgress(tabId, session, 0, '처리 중 · 번역할 글 고르기')"),
    '필터 진입 즉시 — 첫 그룹 완료를 기다리지 않음');

  const tiStart = src.indexOf('async function translateItems(');
  const tiFn = src.slice(tiStart, src.indexOf('\n}', tiStart));
  assert.ok(tiFn.includes('reportProgress(tabId, session, 0, `${stage} · 0/${groups.length}`, 0, items.length)'),
    'main 진입 즉시 — 여기서 문구가 바뀌어야 "문서 분석 중…"이 안 걸림');
  assert.ok(tiFn.includes("reportProgress(tabId, session, pct, '처리 중 · 빠진 글 다시 번역')"),
    'retry 패스도 진입 시 문구 (직전 percent 유지)');
  assert.ok(/if \(!silent\) \{/.test(tiFn),
    '회복 패스(silent)는 단계 시작 보고도 생략 — 문구는 handleStartTranslate가 씀');
});

test('탭 수명주기: onRemoved/onUpdated 정리 + 기동 sweep 배선 (문자열 수준)', () => {
  assert.ok(src.includes('chrome.tabs.onRemoved.addListener'), '탭 닫힘 정리');
  assert.ok(src.includes('chrome.tabs.onUpdated.addListener'), '페이지 이동 정리');
  assert.ok(src.includes("changeInfo.status === 'loading'"), '새 문서 로드 시작 시 정리');
  assert.ok(src.includes('function cleanupTab('), '정리 헬퍼');
  assert.ok(src.includes('sweepTranslationState(state, openIds'), '기동 sweep이 순수 함수 사용');
  assert.ok(src.includes("chrome.storage.local.remove(['translationInProgress', 'translationDone'])"),
    '폐지된 단일 슬롯 키 제거');
});

test('get-session-state: 세션+storage 합성 응답 배선 (문자열 수준)', () => {
  assert.ok(src.includes("message.action === 'get-session-state'"), '핸들러 존재');
  assert.ok(src.includes('resolveSessionState(sessions.get('), '순수 함수로 응답 조립');
});

// ── 문맥 주입: 순수 함수 ─────────────────────────────────

test('stripMarkers(bg): pair/void/하이픈 마커 제거, 평문 유지', () => {
  const { stripMarkers } = load(['stripMarkers']);
  assert.strictEqual(stripMarkers('<a0>Hello</a0> <code1/> world'), 'Hello  world');
  assert.strictEqual(stripMarkers('<faceplate-timeago0><time1>1 month ago</time1></faceplate-timeago0>'), '1 month ago');
  assert.strictEqual(stripMarkers('plain text < 5 > 3'), 'plain text < 5 > 3');
});

test('buildBriefSample: 마커 벗긴 평문을 개행 연결', () => {
  const { stripMarkers, buildBriefSample } = load(['stripMarkers', 'buildBriefSample']);
  const units = [
    { id: 'u1', text: '<a0>Docker</a0> is a container platform.' },
    { id: 'u2', text: 'It ships images.' },
  ];
  assert.strictEqual(buildBriefSample(units, 1500), 'Docker is a container platform.\nIt ships images.');
});

test('buildBriefSample: 정한 글자 수 도달 시 중단, 빈 평문 유닛 건너뜀', () => {
  const { stripMarkers, buildBriefSample } = load(['stripMarkers', 'buildBriefSample']);
  const big = 'x'.repeat(800);
  const units = [
    { id: 'u1', text: big },
    { id: 'u2', text: '<code0/>' },      // 마커 벗기면 빈 문자열 — 건너뜀
    { id: 'u3', text: big },              // 여기서 누적 1600 ≥ 1500 — 포함 후 중단
    { id: 'u4', text: 'MUST NOT APPEAR' },
  ];
  const sample = buildBriefSample(units, 1500);
  assert.strictEqual(sample, big + '\n' + big);
  assert.ok(!sample.includes('MUST NOT APPEAR'));
  assert.strictEqual(buildBriefSample([], 1500), '');
});

test('parseBrief: 정상 Genre/Tone/Glossary 파싱', () => {
  const { parseBrief } = load(['parseBrief', 'isLooping']);
  const raw = 'Genre: technical documentation\nTone: 격식체 문어체\nGlossary:\n- container = 컨테이너\n- image = 이미지';
  assert.strictEqual(parseBrief(raw),
    'Genre: technical documentation\nTone: 격식체 문어체\nGlossary:\n- container = 컨테이너\n- image = 이미지');
});

test('parseBrief: 코드펜스 감싼 응답도 파싱 (parseLineTranslations와 동일 요구)', () => {
  const { parseBrief } = load(['parseBrief', 'isLooping']);
  const raw = '```\nGenre: news article\nTone: 문어체\n```';
  assert.strictEqual(parseBrief(raw), 'Genre: news article\nTone: 문어체');
});

test('parseBrief: Genre 또는 Tone 없으면 null (fail-open 강등)', () => {
  const { parseBrief } = load(['parseBrief', 'isLooping']);
  assert.strictEqual(parseBrief('Tone: 문어체\nGlossary:\n- a = 가'), null);
  assert.strictEqual(parseBrief('Genre: blog'), null);
  assert.strictEqual(parseBrief('I cannot determine the genre, sorry.'), null);
  assert.strictEqual(parseBrief(''), null);
  assert.strictEqual(parseBrief(null), null);
});

test('parseBrief: 글로서리 15개 초과분 절단', () => {
  const { parseBrief } = load(['parseBrief', 'isLooping']);
  const gloss = Array.from({ length: 20 }, (_, i) => `- term${i} = 역어${i}`).join('\n');
  const brief = parseBrief(`Genre: docs\nTone: 문어체\nGlossary:\n${gloss}`);
  assert.ok(brief.includes('- term14 = 역어14'), '15번째(인덱스 14)까지는 유지');
  assert.ok(!brief.includes('- term15 = 역어15'), '16번째부터 절단');
});

test('parseBrief: 길어도 버리지 않고, 되풀이하는 줄만 뺀다', () => {
  const { parseBrief } = load(['parseBrief', 'isLooping']);
  const many = Array.from({ length: 15 }, (_, i) => `- a rather long technical term number ${i} used in this document = 꽤 긴 역어 ${i}`);
  const long = ['Genre: docs', 'Tone: 문어체', 'Glossary:', ...many].join('\n');
  assert.ok(long.length > 800);
  assert.strictEqual(parseBrief(long), long);
  assert.strictEqual(parseBrief(`Genre: docs\nTone: 문어체\nGlossary:\n- a = 가\n- b = ${'가중치 '.repeat(50)}\n- c = 다`),
    'Genre: docs\nTone: 문어체\nGlossary:\n- a = 가\n- c = 다');
  assert.strictEqual(parseBrief(`Genre: docs\nTone: ${'문어체, '.repeat(50)}`), null, '말투부터 되풀이하면 버린다');
});

test('용어집 개수: 정한 만큼만 받는다', () => {
  const { glossaryTerms, parseBrief } = load(['glossaryTerms', 'parseBrief', 'isLooping']);
  assert.strictEqual([undefined, 0, 3, 40, 999].map((n) => glossaryTerms({ glossaryTerms: n })).join(), '15,15,3,40,100');
  const raw = 'Genre: docs\nTone: 문어체\nGlossary:\n- a = 가\n- b = 나\n- c = 다';
  assert.strictEqual(parseBrief(raw, 2), 'Genre: docs\nTone: 문어체\nGlossary:\n- a = 가\n- b = 나');
});

test('isLooping: 같은 말이 이어질 때만', () => {
  const { isLooping } = load(['isLooping']);
  assert.ok(isLooping('번역 결과는 다음과 같습니다. '.repeat(4)));
  assert.ok(isLooping(`정상 글 ${'하'.repeat(30)}`));
  for (const ok of ['ㅋㅋㅋㅋㅋㅋ', '- container = 컨테이너', '자연스러운 구어체, 자연스러운 문어체', '1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12', '']) assert.ok(!isLooping(ok), ok);
});

test('문서 분석: 보낼 글자 수를 정할 수 있고, 많이 보내면 기다리는 시간도 는다', () => {
  const { briefSampleChars, prepTimeout } = load(['briefSampleChars', 'prepTimeout']);
  assert.strictEqual([undefined, 0, 100, 9000].map((n) => briefSampleChars({ briefSampleChars: n })).join(), '1500,1500,300,9000');
  assert.strictEqual(prepTimeout({}), 30000);
  assert.strictEqual(prepTimeout({}, 1500), 30000);
  assert.strictEqual(prepTimeout({}, 9500), 110000);
  assert.strictEqual(prepTimeout({}, 1500, 10), 50000);
  assert.strictEqual(prepTimeout({ apiTimeout: 5000 }, 9500), 5000, '직접 정한 값이 먼저');
});

test('parseBrief: 반복 응답은 첫 블록이 이김 (gemma temp0 퇴행 방어)', () => {
  const { parseBrief } = load(['parseBrief', 'isLooping']);
  const raw = 'Genre: forum thread\nTone: 구어체\nGlossary:\n- weight = 가중치\n- API = API\nGenre: forum thread\nTone: 구어체\nGlossary:\n- weight = 가중치\n- model = 모델';
  assert.strictEqual(parseBrief(raw),
    'Genre: forum thread\nTone: 구어체\nGlossary:\n- weight = 가중치\n- API = API',
    '두 번째 Genre 라인부터 수집 중단 — 반복 블록의 "- model"이 새 항목으로 들어오면 안 됨');
});

test('parseBrief: 같은 term 글로서리 중복 제거 (대소문자 무시, 첫 등장 유지)', () => {
  const { parseBrief } = load(['parseBrief', 'isLooping']);
  const raw = 'Genre: docs\nTone: 문어체\nGlossary:\n- weight = 가중치\n- Weight = 무게\n- api = API\n- weight = 웨이트';
  assert.strictEqual(parseBrief(raw),
    'Genre: docs\nTone: 문어체\nGlossary:\n- weight = 가중치\n- api = API',
    'term이 같으면 첫 등장 역어가 이김');
});

test('parseBrief: 줄바꿈 없이 붙은 반복(실측 로그 형태)도 이후 블록 차단', () => {
  const { parseBrief } = load(['parseBrief', 'isLooping']);
  // gemma-4-e2b 실측: 첫 블록 마지막 글로서리 라인 꼬리에 반복 블록의 Genre가 줄바꿈 없이 붙음
  const raw = 'Genre: forum thread\nTone: 구어체\nGlossary:\n- open weights = 오픈 가중치Genre: forum thread\nTone: 구어체\nGlossary:\n- local = 로컬';
  assert.strictEqual(parseBrief(raw),
    'Genre: forum thread\nTone: 구어체\nGlossary:\n- open weights = 오픈 가중치Genre: forum thread',
    '오염 라인 자체는 남지만(값 가드 미채택 트레이드오프) 뒤따르는 반복 블록 항목은 라인 시작 Tone/Genre에서 차단');
});

test('composeContextBlock: 메타+브리프 2층 조립', () => {
  const { composeContextBlock } = load(['composeContextBlock']);
  const block = composeContextBlock(
    { title: 'Docker Docs', host: 'docs.docker.com' },
    'Genre: docs\nTone: 문어체');
  assert.strictEqual(block,
    '[Document info]\nTitle: Docker Docs\nSite: docs.docker.com\n\n[Translation brief]\nGenre: docs\nTone: 문어체');
});

test('composeContextBlock: 브리프 실패 시 메타만 (우아한 강등)', () => {
  const { composeContextBlock } = load(['composeContextBlock']);
  assert.strictEqual(composeContextBlock({ title: 'T', host: '' }, null), '[Document info]\nTitle: T');
  assert.strictEqual(composeContextBlock({ title: '', host: 'a.com' }, null), '[Document info]\nSite: a.com');
});

test('composeContextBlock: 층이 하나도 없으면 null', () => {
  const { composeContextBlock } = load(['composeContextBlock']);
  assert.strictEqual(composeContextBlock(null, null), null);
  assert.strictEqual(composeContextBlock({ title: '', host: '' }, null), null);
});

test('buildSystemPrompt: contextBlock=null이면 기존 프롬프트와 완전 일치 (off 시 무회귀 박제)', () => {
  const { buildSystemPrompt } = load(['buildSystemPrompt']);
  const expected = `You are a professional translator. Translate the following numbered text strings to Korean (from en).

Translate naturally, the way a native Korean speaker would write it — not a literal word-for-word conversion. Strings may contain numbered tags like <a0>…</a0> or <b1>…</b1>, and self-closing placeholders like <code2/> or <img3/>. Keep every tag pair in your translation, wrapped around the words that correspond to its original content. Keep self-closing placeholders where they naturally belong in the translated sentence. Never add, drop, or renumber tags.

Return the translations in the EXACT same format: one line per input string, with the same index and colon prefix. If a string cannot be translated, repeat the original text.

Format:
0: <translation of input 0>
1: <translation of input 1>
2: <translation of input 2>

Example:
0: 안녕하세요
1: 세계
2: 안녕하세요

CRITICAL: You MUST return exactly 3 lines, indexed 0 through 2, with no gaps. Before answering, recount your lines against the input count. Even if a translation feels awkward or repetitive, NEVER omit, merge, or skip a line.`;
  assert.strictEqual(buildSystemPrompt(' (from en)', null, 3), expected);
});

test('buildSystemPrompt: 컨텍스트는 스타일 단락 뒤·포맷 규칙 앞, CRITICAL은 맨 끝 유지', () => {
  const { buildSystemPrompt } = load(['buildSystemPrompt']);
  const p = buildSystemPrompt('(auto-detect)', '[Document info]\nTitle: T', 5);
  const iStyle = p.indexOf('Never add, drop, or renumber tags.');
  const iCtx = p.indexOf('Context about the document (REFERENCE ONLY — never translate or output this section):');
  const iBlock = p.indexOf('[Document info]\nTitle: T');
  const iGloss = p.indexOf('Use the glossary renderings consistently whenever these terms appear.');
  const iFormat = p.indexOf('Return the translations in the EXACT same format');
  assert.ok(iStyle !== -1 && iCtx !== -1 && iBlock !== -1 && iGloss !== -1 && iFormat !== -1, '모든 섹션 존재');
  assert.ok(iStyle < iCtx && iCtx < iBlock && iBlock < iGloss && iGloss < iFormat, '섹션 순서: 스타일 → 컨텍스트 → 포맷 규칙');
  assert.ok(p.endsWith('NEVER omit, merge, or skip a line.'), 'CRITICAL 재강조가 맨 끝 (recency 절충 구조 유지)');
  assert.ok(p.includes('CRITICAL: You MUST return exactly 5 lines, indexed 0 through 4'));
});

test('배선: callChatCompletions가 contextBlock을 받아 buildSystemPrompt로 조립', () => {
  assert.ok(src.includes('function callChatCompletions(texts, sourceLang, settings, session, contextBlock, onLines, onStage'),
    'callChatCompletions 시그니처에 contextBlock');
  assert.ok(src.includes('buildSystemPrompt(sourceLangLabel, contextBlock, texts.length)'),
    '시스템 프롬프트가 buildSystemPrompt 호출로 조립');
});

test('샘플링 값: 정한 것만 보내고, 비우면 서버 기본값에 맡긴다', () => {
  const { samplingParams } = load(['samplingParams']);
  assert.strictEqual(JSON.stringify(samplingParams({ temperature: '', topP: '', topK: '' })), '{}');
  assert.strictEqual(JSON.stringify(samplingParams({ temperature: 0, topP: 0.8, topK: 20 })), '{"temperature":0,"top_p":0.8,"top_k":20}');
  assert.strictEqual(JSON.stringify(samplingParams({ thinkingBudget: '' })), '{}', '생각 토큰 한도도 비우면 보내지 않는다');
  assert.strictEqual(JSON.stringify(samplingParams({ thinkingBudget: 0 })), '{"thinking_budget_tokens":0,"thinking_token_budget":0}', '0은 정한 값');
  assert.ok(!/temperature: [\d.]/.test(src), '요청에 값을 박아 두지 않는다');
  assert.strictEqual(src.split('...samplingParams(').length - 1, 4, '번역·전처리·문서 분석·질문');
});

test('배선: translateItems가 contextBlock을 받아 callChatCompletions에 전달', () => {
  assert.ok(src.includes('function translateItems(items, settings, effectiveLang, session, tabId, silent, contextBlock, onGroupTranslated, nextGroup)'),
    'translateItems 시그니처에 contextBlock');
  assert.ok(src.includes('callChatCompletions(group.map((u) => u.text), effectiveLang, settings, session, contextBlock, take,'),
    '그룹 요청에 contextBlock 전달');
});

test('배선: handleStartTranslate가 필터 뒤에 buildContextBlock 호출, 메인·폴백 translateItems에 전달', () => {
  assert.ok(src.includes('await buildContextBlock(savedCount > 0 ? units : translateUnits, mergedSettings, session, tabId)'),
    '필터 통과 유닛으로 buildContextBlock 호출');
  const iCtx = src.indexOf('await buildContextBlock(savedCount');
  const iDetect = src.indexOf('const detectedLang = detectLanguage(');
  assert.ok(iCtx !== -1 && iDetect !== -1 && iCtx < iDetect, '컨텍스트 조립은 언어 감지 앞');
  assert.ok(src.includes('translateItems(reps, mergedSettings, effectiveLang, session, tabId, false, contextBlock, injectBatch, nextGroup)'),
    '메인 패스에 contextBlock 전달 (+ 부분 적용 훅)');
  assert.ok(src.includes('translateItems(allSegs, segSettings, effectiveLang, session, tabId, true, contextBlock)'),
    '폴백 회복 라운드에도 같은 contextBlock 전달');
});

test('배선: buildContextBlock — off 가드, 세션 신호 결합, 취소 전파(fail-open 예외)', () => {
  const fnStart = src.indexOf('async function buildContextBlock(units, settings, session, tabId)');
  assert.ok(fnStart !== -1, 'buildContextBlock 시그니처');
  const fn = src.slice(fnStart, src.indexOf('\n}', fnStart));
  assert.ok(fn.includes('settings.contextEnabled === false'), 'contextEnabled off 가드');
  assert.ok(fn.includes('session.abortController.signal'), '사용자 취소 신호 결합');
  assert.ok(fn.includes("err.name === 'AbortError' && session.cancelled"), '사용자 취소는 fail-open 대상이 아님 — 전파');
  assert.ok(fn.includes('처리 중 · 문서 분석'), '브리프 생성 중 페이지 바 표시');
  assert.ok(fn.includes("(tab.title || '').slice(0, 200)"), '제목 200자 캡 — 무제한 프롬프트 주입 방지');
  assert.ok(fn.includes('Keep every value short — no explanations, no parentheses.'),
    '브리프 값 간결 지시 — 영어 해설이 글로서리 값에 붙어 토큰 낭비·800자 캡 조기 도달하는 것 방지');
});

test('배선: contextCache — 같은 URL 재사용, 브리프 성공 시에만 저장, cleanupTab 무효화', () => {
  // 저장소가 메모리 Map → chrome.storage.local로 바뀜 (persistent:false 대응).
  // 캐시 의미론(URL 일치 시 재사용, 브리프 성공 시에만 저장, 탭 정리 시 무효화)은 불변.
  assert.ok(src.includes("const CONTEXT_CACHE_KEY = 'contextCache'"), 'contextCache storage 키 선언');
  const fnStart = src.indexOf('async function buildContextBlock(units, settings, session, tabId)');
  const fn = src.slice(fnStart, src.indexOf('\n}', fnStart));
  assert.ok(fn.includes('await readContextCache(tabId)'), '캐시 조회');
  assert.ok(fn.includes('pageKeyOf(cached.url) === pageKeyOf(tabUrl)'), 'URL 일치 시에만 재사용 — SPA 이동으로 다른 글의 글로서리를 들고 가는 것 방어');
  assert.ok(fn.includes('return cached.block'), '히트 시 브리프 왕복 생략');
  assert.ok(/if \(brief && tabUrl\) \{[\s\S]*?cache\[tabId\] = \{ url: tabUrl, block \}/.test(fn),
    '브리프 성공 시에만 저장 — 실패(메타만) 세션은 다음 세션이 재시도');
  const cleanupStart = src.indexOf('function cleanupTab(tabId)');
  const cleanupFn = src.slice(cleanupStart, src.indexOf('\n}', cleanupStart));
  assert.ok(cleanupFn.includes('updateContextCache('), '탭 닫힘/페이지 이동 시 캐시 무효화');
});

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

test('reasoning_effort: none도 보내고, 거절(400)당하면 빼고 다시 보낸다', () => {
  const run = (statuses, effort, why = 'reasoning_effort "x" is not supported') => {
    const sent = [];
    // 동기 러너라 await를 걷어내고 실행한다
    const postChat = new Function('fetch', 'buildApiHeaders', 'otherEfforts', 'console',
      extract('postChat').replace(/await /g, '') + '\nreturn postChat;')(
      (u, o) => { sent.push(JSON.parse(o.body).reasoning_effort || '없음'); return { status: statuses[sent.length - 1], ok: statuses[sent.length - 1] === 200, clone: () => ({ text: () => why }) }; },
      () => ({}), load(['otherEfforts'], { EFFORTS: ['low', 'medium', 'high', 'xhigh', 'max'] }).otherEfforts, { warn() {} });
    postChat('u', { reasoning_effort: effort }, {}, null);
    return sent;
  };
  assert.strictEqual(run([200], 'none').join(), 'none');
  assert.strictEqual(run([400, 200], 'none').join(), 'none,없음');
  assert.strictEqual(run([400, 400, 400, 400, 400], 'low').join(), 'low,medium,high,xhigh,max', '전부 안 되면 몰래 빼지 않고 거절을 알린다');
  assert.strictEqual(run([400, 200], 'max').join(), 'max,xhigh', '모르는 단계면 하나 낮춘다');
  assert.strictEqual(run([400, 200], 'medium').join(), 'medium,low');
  assert.strictEqual(run([422, 500, 200], 'medium').join(), 'medium,low,high', '아래가 안 되면 위로. 상태 코드는 서버마다 다르다');
  assert.strictEqual(run([500], 'none').join(), 'none');
  assert.strictEqual(run([400], 'max', 'context too long').join(), 'max', '다른 이유의 거절은 그대로 알린다');
  assert.strictEqual(src.split("reasoning_effort: settings.reasoningEffort || 'none'").length - 1, 3, '세 요청이 같은 설정을 따른다');
});

test('생각 토큰 한도: 거절당하면 한도만 빼고, effort 거절과 섞지 않는다', () => {
  const run = (replies, effort) => {
    const sent = [];
    const postChat = new Function('fetch', 'buildApiHeaders', 'otherEfforts', 'console',
      extract('postChat').replace(/await /g, '') + '\nreturn postChat;')(
      (u, o) => {
        const b = JSON.parse(o.body);
        sent.push(`${b.reasoning_effort || '없음'}${'thinking_budget_tokens' in b || 'thinking_token_budget' in b ? '+한도' : ''}`);
        const [status, why] = replies[sent.length - 1] || [200, ''];
        return { status, ok: status === 200, clone: () => ({ text: () => why }) };
      },
      () => ({}), load(['otherEfforts'], { EFFORTS: ['low', 'medium', 'high', 'xhigh', 'max'] }).otherEfforts, { warn() {} });
    postChat('u', { reasoning_effort: effort, thinking_budget_tokens: 0, thinking_token_budget: 0 }, {}, null);
    return sent.join();
  };
  assert.strictEqual(run([], 'low'), 'low+한도');
  assert.strictEqual(run([[400, 'unknown field thinking_budget_tokens']], 'low'), 'low+한도,low', 'effort는 그대로');
  assert.strictEqual(run([[500, 'thinking_token_budget needs a reasoning parser']], 'low'), 'low+한도,low');
  assert.strictEqual(run([[400, 'bad request']], 'none'), 'none+한도,none', '이유를 말하지 않는 서버');
  assert.strictEqual(run([[400, 'reasoning_effort "medium" is not supported']], 'medium'), 'medium+한도,low+한도', 'effort만 바꾼다');
  assert.strictEqual(run([[400, 'reasoning_effort unknown'], [400, 'thinking_budget_tokens unknown']], 'none'), 'none+한도,없음+한도,없음', '둘 다 모르는 서버');
  assert.strictEqual(run([[400, 'context too long']], 'low'), 'low+한도', '글이 긴 것은 한도 탓이 아니다');
  assert.strictEqual(run([[500, 'boom']], 'low'), 'low+한도');
});

test('생각 토큰 한도만큼 답할 자리를 더 준다', () => {
  const { chatThinkTokens, prepReasoningTokens } = load(['chatThinkTokens', 'prepReasoningTokens'], { CHAT_THINK_TOKENS: { low: 4096 } });
  assert.strictEqual([chatThinkTokens({ reasoningEffort: 'low', thinkingBudget: '' }), chatThinkTokens({ reasoningEffort: 'low', thinkingBudget: 9000 }), chatThinkTokens({ reasoningEffort: 'none', thinkingBudget: 9000 })].join(), '4096,9000,0');
  assert.strictEqual([prepReasoningTokens({ reasoningEffort: 'low', thinkingBudget: 100 }), prepReasoningTokens({ reasoningEffort: 'low', thinkingBudget: 9000 })].join(), '4096,9000');
});

test('전처리·문서 분석 제한 시간: 생각을 켜면 늘리고, 사용자 값이 우선', () => {
  const { prepTimeout, prepReasoningTokens } = load(['prepTimeout', 'prepReasoningTokens']);
  assert.strictEqual(prepTimeout({}), 30000);
  assert.strictEqual(prepTimeout({ reasoningEffort: 'low' }), 90000);
  assert.strictEqual(prepTimeout({ reasoningEffort: 'low', apiTimeout: 5000 }), 5000);
  assert.strictEqual(prepReasoningTokens({ reasoningEffort: 'none' }), 0);
  assert.ok(prepReasoningTokens({ reasoningEffort: 'low' }) > 0);
});

test('배선: 슬롯이 fetch를 감싸고 finally에서 반납, 타이머는 슬롯 확보 후 시작', () => {
  const count = (s, sub) => s.split(sub).length - 1;
  assert.ok(src.includes('const llmSemaphore = createLlmSemaphore(1)'), '전역 세마포어 인스턴스');
  assert.strictEqual(count(src, 'const releaseSlot = await acquireLlmSlot('), 3,
    'callChatCompletions·filterUnits·buildContextBlock 세 곳');
  assert.strictEqual(count(src, 'releaseSlot();'), 3, '반납 호출 수 일치 — 전부 finally 안');
  for (const fnName of ['async function callChatCompletions', 'async function filterUnits', 'async function buildContextBlock']) {
    const start = src.indexOf(fnName);
    const fn = src.slice(start, src.indexOf('\n}', start));
    const iAcq = fn.indexOf('await acquireLlmSlot(');
    const iTimer = fn.indexOf('setTimeout(() => controller.abort(), timeout)');
    assert.ok(iAcq !== -1 && iTimer !== -1 && iAcq < iTimer,
      `${fnName}: 타이머가 슬롯 확보 뒤 — 세마포어 대기가 타임아웃에 포함되면 안 됨`);
  }
});

test('배선: translateItems 워커 풀 — aborted 중단, 완료 순서 진행률, 워커 수 한도', () => {
  const start = src.indexOf('async function translateItems(');
  const fn = src.slice(start, src.indexOf('\n}', start));
  assert.ok(fn.includes('let aborted = false'), '취소·연속 실패 시 새 착수 중단 플래그');
  assert.ok(fn.includes('while (!aborted && waiting.length > 0)'), '워커가 aborted 확인 후 다음 그룹 착수');
  assert.ok(fn.includes('Math.min(effectiveMaxConcurrent(settings), groups.length)'), '워커 수 = 동시성 한도');
  assert.ok(fn.includes('${stage} · ${doneGroups}/${groups.length}'), '진행률 텍스트가 완료 순서 기준');
  assert.ok(!fn.includes('for (let i = 0; i < groups.length; i++)'), '순차 for 루프 제거');
});

// ── 부분 적용 (streaming injection) ─────────────────────
// 그룹이 끝날 때마다 그 그룹만 즉시 주입. JSC 동기 러너로는 async 흐름을 실행할 수
// 없으므로(세마포어가 콜백 동기 코어인 것과 같은 이유) 배선을 문자열 수준으로 박제한다

test('배선: translateItems가 줄이 끝날 때마다 훅을 부른다 (예외는 삼킴)', () => {
  const start = src.indexOf('async function translateItems(');
  const fn = src.slice(start, src.indexOf('\n}', start));
  assert.ok(fn.includes('await onGroupTranslated(translated)'),
    '주입이 끝난 뒤 다음 그룹으로 — 훅을 기다려야 주입 순서가 보장된다');
  assert.ok(/try \{[\s\S]*?await onGroupTranslated\(translated\);[\s\S]*?\} catch/.test(fn),
    '주입 실패로 번역 세션을 죽이면 안 됨');
  assert.ok(/applying\.push\(applyTranslated\(translated\)\);\s*reportMain\(\)/.test(fn),
    '훅은 phase 가드 밖 — retry로 늦게 도착한 유닛도 즉시 적용돼야 함');
  assert.strictEqual(fn.split('await Promise.all(applying)').length - 1, 2, '성공·실패 모두 적용이 끝난 뒤 진행');
});

test('배선: handleStartTranslate의 injectBatch — 직렬화, dup 팬아웃, invalid 누적, 최종 스윕', () => {
  const hsStart = src.indexOf('async function handleStartTranslate(');
  const hsFn = src.slice(hsStart, src.indexOf('\n}', hsStart));
  assert.ok(hsFn.includes('injectChain = injectChain.then('),
    '워커 풀이 병렬이라 주입은 프로미스 체인으로 직렬화해야 함');
  assert.ok(hsFn.includes("for (const dupId of (groups.get(id) || []))"),
    '대표 번역을 중복 유닛에 그 자리에서 팬아웃 (중복은 어떤 그룹에도 없으므로 이중 주입 없음)');
  assert.ok(hsFn.includes("if (s.status === 'invalid') invalidIdSet.add(s.id)"),
    'invalid는 배치마다 누적 — 회복 패스가 전체를 봐야 함');
  assert.ok(hsFn.includes('!injectedIds.has(r.id)'),
    '최종 스윕은 부분 주입에서 빠진 것만 (훅 누락·주입 실패 안전망)');
  assert.ok(hsFn.includes('await injectChain;'),
    '마지막 배치가 반영된 뒤에야 invalid 집계가 완전해진다');
  const iSweep = hsFn.indexOf('const leftover =');
  const iInvalid = hsFn.indexOf('const invalidIds = Array.from(invalidIdSet)');
  assert.ok(iSweep !== -1 && iInvalid !== -1 && iSweep < iInvalid, '회복 패스는 스윕 뒤');
});

test('배선: 취소·실패해도 부분 적용분은 done으로 남고 Undo가 살아난다', () => {
  const hsStart = src.indexOf('async function handleStartTranslate(');
  const hsFn = src.slice(hsStart, src.indexOf('\n}', hsStart));
  assert.ok(hsFn.includes('let appliedCount = 0;\n  let savedCount = 0;'),
    '집계는 catch에서도 읽어야 하므로 try 바깥 선언');
  assert.ok(hsFn.includes("else if (s.status === 'ok') { appliedCount++;"),
    "'gone'/'invalid'는 DOM을 안 건드리므로 Undo 대상이 아님");
  assert.ok(hsFn.includes('const undoable = (appliedCount > 0 || !!previousDone) && !session.discarded'), '부분 적용 여부 판별');
  assert.ok(hsFn.includes("state[tabId] = { status: 'done', segments: appliedCount, elapsedSec: partialElapsedSec, saved: savedCount }"),
    '엔트리를 지우면 팝업이 Undo를 숨겨 반쯤 번역된 페이지를 되돌릴 수 없다');
  assert.ok(hsFn.includes("message: '번역이 취소되었습니다.', undoable"),
    '취소 메시지에 undoable — popup이 Undo 표시 여부를 여기서 정함');
  assert.ok(/message: `번역 실패: \$\{err\.message\}`, undoable/.test(hsFn),
    '실패 메시지에도 undoable');
});

test('배선: filterUnits allSettled 병렬 + handleStartTranslate setLimit', () => {
  const start = src.indexOf('async function filterUnits(');
  const fn = src.slice(start, src.indexOf('\n}', start));
  assert.ok(fn.includes('Promise.allSettled'), '취소 시 다중 rejection이 unhandled로 새지 않게');
  assert.ok(fn.includes('runFilterGroup(group, g)'), '그룹 인덱스 캡처 — 완료 순서 무관 병합');
  assert.ok(!fn.includes('for (let g = 0; g < groups.length; g++)'), '순차 for 루프 제거');
  assert.ok(src.includes('llmSemaphore.setLimit(effectiveMaxConcurrent(mergedSettings))'), '세션 시작 시 한도 갱신');
});

// ── 설정 리네임 마이그레이션 (lmStudioUrl → serverUrl) ───

test('normalizeSettings: 옛 lmStudioUrl 값을 serverUrl로 승계', () => {
  const { normalizeSettings } = load(['normalizeSettings']);
  const s = normalizeSettings({ lmStudioUrl: 'http://192.168.0.5:8000', model: 'q' });
  assert.strictEqual(s.serverUrl, 'http://192.168.0.5:8000', '리네임 전 저장값이 살아남아야 함');
  assert.strictEqual(s.model, 'q', '다른 키는 그대로');
});

test('normalizeSettings: 결과에 옛 키가 남지 않음 (첫 저장 시 storage에서 소멸)', () => {
  const { normalizeSettings } = load(['normalizeSettings']);
  const s = normalizeSettings({ lmStudioUrl: 'http://a:1' });
  assert.ok(!('lmStudioUrl' in s), 'lmStudioUrl 키가 제거돼야 함');
});

test('normalizeSettings: serverUrl이 이미 있으면 옛 키는 무시', () => {
  const { normalizeSettings } = load(['normalizeSettings']);
  const s = normalizeSettings({ serverUrl: 'http://new:2', lmStudioUrl: 'http://old:1' });
  assert.strictEqual(s.serverUrl, 'http://new:2', '다운그레이드 후 재업그레이드에서 옛 값이 새 값을 덮지 않도록');
});

test('normalizeSettings: 옛 키가 문자열이 아니거나 입력이 비어도 안전', () => {
  const { normalizeSettings } = load(['normalizeSettings']);
  assert.strictEqual(normalizeSettings({ lmStudioUrl: 1234 }).serverUrl, undefined, '문자열 아닌 값은 승계 안 함');
  assert.strictEqual(normalizeSettings(null).serverUrl, undefined, 'null 입력에 throw하지 않음');
  assert.strictEqual(normalizeSettings({ serverUrl: 'http://x:1' }).serverUrl, 'http://x:1', '옛 키 없는 정상 입력');
});

test('배선: 옛 주소 키를 직접 읽지 않는다', () => {
  assert.ok(!src.includes('settings.lmStudioUrl'), 'background 어디에도 옛 키 소비가 남으면 안 됨');
  assert.ok(src.includes('settings.serverUrl.replace'), 'API 호출은 serverUrl을 씀');
});

test('배선: handleStartTranslate가 세션마다 설정을 재로드', () => {
  const start = src.indexOf('async function handleStartTranslate(');
  const fn = src.slice(start, src.indexOf('\n}', start));
  assert.ok(fn.includes('await loadSettings()'),
    'popup이 실행용 일부만 보내므로, 옵션 페이지에서 바뀐 설정은 여기서만 신선해짐');
  assert.ok(fn.indexOf('await loadSettings()') < fn.indexOf('const mergedSettings'),
    '재로드는 병합보다 먼저');
});

// ── API 토큰 (Authorization 헤더) ────────────────────────

test('buildApiHeaders: 토큰이 있으면 Bearer, 없으면 헤더 자체를 안 붙임', () => {
  const { buildApiHeaders } = load(['buildApiHeaders']);
  const withToken = buildApiHeaders({ apiToken: 'sk-abc123' });
  assert.strictEqual(withToken['Authorization'], 'Bearer sk-abc123', 'Bearer 접두어를 붙여 전송');
  assert.strictEqual(withToken['Content-Type'], 'application/json', '기존 헤더는 유지');

  for (const s of [{ apiToken: '' }, { apiToken: '   ' }, {}, null, undefined]) {
    const h = buildApiHeaders(s);
    assert.ok(!('Authorization' in h), '토큰 미설정 시 빈 Bearer가 나가면 안 됨 (401 유발)');
    assert.strictEqual(JSON.stringify(h), JSON.stringify({ 'Content-Type': 'application/json' }),
      '기본 설정에서는 이 기능 도입 이전과 완전히 동일한 헤더');
  }

  assert.strictEqual(buildApiHeaders({ apiToken: '  sk-x  ' })['Authorization'], 'Bearer sk-x',
    '붙여넣기로 딸려온 공백은 제거');
});

test('배선: LLM 서버로 나가는 모든 fetch가 buildApiHeaders를 씀', () => {
  const literal = (src.match(/headers: \{ 'Content-Type': 'application\/json' \}/g) || []).length;
  assert.strictEqual(literal, 0, '헤더 리터럴이 남아있으면 그 요청만 인증 없이 나감');
  assert.strictEqual((src.match(/headers: buildApiHeaders\(settings\)/g) || []).length, 2,
    'postChat과 checkServer — 번역·필터·브리프가 전부 postChat을 거친다 (누락 시 그 단계만 401)');
  assert.strictEqual(src.split('await postChat(').length - 1, 4);
  assert.strictEqual((src.match(/(=>|await|return) fetch\(/g) || []).length, 4, 'postChat, 서버 확인, 모델 정보 조회, 사진 받기 말고 다른 요청이 있으면 안 됨');
  assert.ok(extract('modelInfo').includes('headers: buildApiHeaders(config)'));
  assert.ok(!extract('openImageBlob').includes('buildApiHeaders'), '사진 서버에 API 토큰을 보내면 안 됨');
});

test('모델 정보: LM Studio·vLLM·llama.cpp가 각자 알려주는 값을 모두 읽는다', () => {
  const { contextLength, readsImages } = load(['contextLength', 'readsImages']);
  assert.strictEqual(contextLength({ loaded_context_length: 8192 }), 8192);
  assert.strictEqual(contextLength({ max_model_len: 40960 }), 40960);
  assert.strictEqual(contextLength({ meta: { n_ctx: 32768, n_ctx_train: 1048576 } }), 32768, '학습 최대치가 아니라 지금 띄운 크기');
  assert.strictEqual(contextLength({ context_length: 16384, status: { value: 'unloaded' } }), 16384, '아직 올라가지 않은 모델');
  assert.ok(!contextLength({ id: 'm' }) && !contextLength({ meta: null }) && !contextLength(null));
  assert.strictEqual(readsImages({ architecture: { input_modalities: ['text', 'image'] } }), true);
  assert.strictEqual(readsImages({ architecture: { input_modalities: ['text'] } }), false);
  assert.strictEqual(readsImages({ type: 'vlm' }), true);
  assert.strictEqual(readsImages({ type: 'llm' }), false);
  assert.strictEqual(readsImages({ id: 'm', object: 'model' }), null, '모르면 막지 않는다');
});

// ── in-flight 추적 / keepalive 기반 취소 (iOS 이식 1단계) ──────────────
//
// 버려진 요청이 llmSemaphore 슬롯을 최대 10분 쥐면 다른 탭이 통째로 멈춘다.
// 핑이 끊긴 요청을 끊는 게 그 방어선이다.

function fakeController() {
  return { aborted: 0, abort() { this.aborted++; } };
}

function loadInFlight(map) {
  return load(
    ['registerInFlight', 'touchInFlight', 'releaseInFlight', 'sweepStaleInFlight'],
    { inFlight: map || new Map() },
  );
}

test('registerInFlight/touchInFlight: 핑이 lastPingAt을 갱신', () => {
  const map = new Map();
  const { registerInFlight, touchInFlight } = loadInFlight(map);
  registerInFlight('r1', fakeController(), 1000);
  assert.strictEqual(map.get('r1').lastPingAt, 1000);
  assert.strictEqual(touchInFlight('r1', 5000), true, '알려진 요청의 핑은 true');
  assert.strictEqual(map.get('r1').lastPingAt, 5000);
});

test('touchInFlight: 모르는 requestId는 false (재기동으로 잊었거나 이미 끝남)', () => {
  const { touchInFlight } = loadInFlight(new Map());
  assert.strictEqual(touchInFlight('없는id', 1000), false);
});

test('sweepStaleInFlight: 핑이 끊긴 요청만 abort', () => {
  const map = new Map();
  const { registerInFlight, sweepStaleInFlight } = loadInFlight(map);
  const fresh = fakeController();
  const stale = fakeController();
  registerInFlight('fresh', fresh, 90000);
  registerInFlight('stale', stale, 10000);

  const aborted = sweepStaleInFlight(100000, 30000);

  assert.strictEqual(aborted.length, 1, '끊긴 건 1건');
  assert.strictEqual(aborted[0], 'stale');
  assert.strictEqual(stale.aborted, 1, '핑 끊긴 요청은 abort');
  assert.strictEqual(fresh.aborted, 0, '핑 살아있는 요청은 건드리면 안 됨');
  assert.strictEqual(map.has('stale'), false, 'abort한 요청은 맵에서 제거');
  assert.strictEqual(map.has('fresh'), true);
});

test('sweepStaleInFlight: 경계값 — staleMs 초과라야 끊는다', () => {
  const map = new Map();
  const { registerInFlight, sweepStaleInFlight } = loadInFlight(map);
  registerInFlight('exact', fakeController(), 70000);
  assert.strictEqual(sweepStaleInFlight(100000, 30000).length, 0, '정확히 staleMs면 아직 살려둠');
  assert.strictEqual(sweepStaleInFlight(100001, 30000).length, 1, '1ms만 넘겨도 끊음');
});

test('sweepStaleInFlight: abort가 던져도 나머지를 계속 청소', () => {
  const map = new Map();
  const { registerInFlight, sweepStaleInFlight } = loadInFlight(map);
  registerInFlight('boom', { abort() { throw new Error('이미 끝난 요청'); } }, 0);
  const ok = fakeController();
  registerInFlight('ok', ok, 0);

  const aborted = sweepStaleInFlight(100000, 30000);

  assert.strictEqual(aborted.length, 2, '던진 것도 청소 대상에 포함');
  assert.strictEqual(ok.aborted, 1, '앞에서 던져도 뒤가 처리돼야 함');
  assert.strictEqual(map.size, 0, '맵은 비어야 함');
});

test('releaseInFlight: 정상 완료한 요청은 맵에서 빠진다 (누수 방지)', () => {
  const map = new Map();
  const { registerInFlight, releaseInFlight } = loadInFlight(map);
  registerInFlight('r1', fakeController(), 1000);
  releaseInFlight('r1');
  assert.strictEqual(map.size, 0);
});

test('배선: keepalive 메시지 핸들러가 touchInFlight를 부른다', () => {
  assert.ok(src.includes("message.action === 'keepalive'"), 'keepalive 핸들러가 있어야 함');
  assert.ok(src.includes('touchInFlight(message.requestId'),
    '핑이 lastPingAt을 갱신하지 않으면 살아있는 요청이 30초 뒤 끊긴다');
});

test('배선: start-translate가 채널을 즉시 닫는다 (5분 규칙 회피)', () => {
  const start = src.indexOf("if (message.action === 'start-translate')");
  const handler = src.slice(start, src.indexOf('\n    }', start));
  assert.ok(handler.includes('sendResponse({ ok: true })'), '즉시 응답해야 함');
  assert.ok(handler.includes('return false'),
    'return true로 채널을 열어두면 세션 전체가 미해결 이벤트가 되어 5분에 죽는다');
  assert.ok(!handler.includes('await handleStartTranslate'),
    '파이프라인을 await하면 응답이 늦어져 채널을 닫는 의미가 사라진다');
});

test('번역이 도는 동안에만 페이지에 말을 건다', () => {
  const sent = [];
  let tick = null, running = true;
  const { keepAwake } = load(['keepAwake'], { NUDGE_MS: 10000,
    setInterval: (fn) => { tick = fn; return 1; }, clearInterval: () => { tick = null; },
    chrome: { tabs: { sendMessage: (tabId, m) => { sent.push(`${tabId} ${m.action}`); return { catch() {} }; } } } });
  keepAwake(7, () => running);
  tick(); tick();
  running = false;
  tick();
  assert.strictEqual(sent.join(), '7 nudge,7 nudge');
  assert.strictEqual(tick, null, '끝났으면 멈춘다');
  assert.ok(extract('createSession').includes('keepAwake(tabId, () => sessions.get(tabId) === session)'), '수동·자동 번역');
  assert.ok(extract('handleTranslateText').includes('keepAwake(tabId, () => inFlight.has(requestId))'), '선택 번역');
});

test('배선: 핑의 답에 이 탭의 번역이 도는지 싣는다', () => {
  assert.ok(/const busy = !!sender\.tab && sessions\.has\(sender\.tab\.id\);[^\n]*\n\s*sendResponse\(\{ ok: true, known, result, busy \}\)/.test(src));
});

test('배선: in-flight 청소기가 기동 시 시작된다', () => {
  assert.ok(src.includes('startInFlightSweeper()'),
    '청소기를 안 돌리면 버려진 요청이 세마포어 슬롯을 계속 쥔다');
});

// ── contextCache 영속화 (iOS 이식 2단계) ────────────────
//
// persistent:false에서는 세션과 세션 '사이'에 background가 죽는다.
// 이 캐시는 그 사이를 건너야 의미가 있으므로 메모리 Map으로는 성립하지 않는다.

test('sweepContextCache: 닫힌 탭 엔트리만 제거', () => {
  const { sweepContextCache } = load(['sweepContextCache']);
  const cache = {
    10: { url: 'https://a.com', block: 'A' },
    20: { url: 'https://b.com', block: 'B' },
  };
  const next = sweepContextCache(cache, new Set([10]));
  assert.strictEqual(Object.keys(next).length, 1);
  assert.ok(next[10], '열린 탭은 유지');
  assert.ok(!next[20], '닫힌 탭은 제거');
});

test('sweepContextCache: 키가 문자열이어도 숫자 탭 id와 매칭', () => {
  const { sweepContextCache } = load(['sweepContextCache']);
  // storage를 거치면 객체 키가 문자열이 된다 — Number() 변환이 없으면 전부 지워진다
  const next = sweepContextCache({ '10': { url: 'x', block: 'y' } }, new Set([10]));
  assert.ok(next[10] || next['10'], 'storage 왕복 후에도 살아남아야 함');
});

test('배선: contextCache가 메모리 Map이 아니라 storage를 쓴다', () => {
  assert.ok(!src.includes('const contextCache = new Map()'),
    'persistent:false에서 메모리 Map이면 세션 사이에 사라져 글로서리 드리프트가 재발한다');
  assert.ok(src.includes('await readContextCache(tabId)'), '캐시 조회가 storage 경유여야 함');
  assert.ok(src.includes('updateContextCache('), '캐시 쓰기/삭제가 storage 경유여야 함');
});

test('배선: hideProgress가 finally에 있어 모든 종료 경로를 덮는다', () => {
  const count = (src.match(/action: 'hideProgress'/g) || []).length;
  assert.strictEqual(count, 1, 'hideProgress는 finally 한 곳에서만 나가야 함');
  const finallyBlock = src.slice(src.indexOf('  } finally {\n    sessions.delete(tabId);'));
  assert.ok(finallyBlock.slice(0, 700).includes("action: 'hideProgress'"),
    'finally 밖이면 조기 return 시 진행률 바가 남고 content의 세션 핑도 안 멈춘다');
});

// handleStartTranslate를 실제로 돌리는 동기 하니스 — 러너가 동기라 async/await를 벗기고
// 즉시 실행되는 가짜 Promise를 주입한다. duringTranslate는 첫 그룹이 주입된 뒤에 불린다
function runSessionWith(duringTranslate, { state = {}, stored = {}, units = [{ id: 'u1', text: 'Hello' }], notifyPage, saved, fresh, whilePreparing } = {}) {
  const syncPromise = (value) => ({
    then(fn) { return syncPromise(fn(value)); },
    catch() { return this; },
  });
  const box = { state, messages: [], tabMessages: [], written: [], translated: [] };
  const sessions = new Map();
  const waitingStarts = new Map();
  const updateTranslationState = (mutate) => { box.state = mutate({ ...box.state }); };
  const names = ['createSession', 'cancelSession', 'cleanupTab', 'entryStatus', 'reportError', 'restoreEntry', 'leftToTranslate', 'cancelError', 'throwIfCancelled', 'handleStartTranslate'];
  const injected = {
    sessions, waitingStarts,
    updateTranslationState,
    keepAwake: () => {}, updateContextCache: () => {}, updateReports: () => {}, noteSkipped: () => {},
    saveReport: (tabId, session) => { box.report = session.report; },
    AbortController: function () { this.signal = {}; this.abort = () => {}; },
    Promise: Object.assign(function (run) { run(() => {}); }, { resolve: () => syncPromise() }),
    console: { log() {}, error() {} },
    settings: { filterEnabled: false, ...stored },
    loadSettings: () => { if (whilePreparing) whilePreparing(fns, 7); },
    filterUnits: (units) => ({ filtered: units, skipped: [] }),
    llmSemaphore: { setLimit() {} },
    effectiveMaxConcurrent: () => 1,
    reportProgress: () => {},
    classifyExtractedNodes: (u) => (u.length ? 'ok' : 'empty'),
    openSaved: () => (saved ? {} : null), trimSaved: () => {},
    readSaved: () => new Map(saved || []), writeSaved: (store, entries) => { box.written.push(...entries); },
    checkServer: () => { box.checked = true; }, buildContextBlock: () => null,
    detectLanguage: () => 'en',
    dedupeUnits: (units) => ({ reps: units, groups: new Map() }),
    fanOutTranslations: () => {},
    formatDoneText: () => 'done',
    translateItems: (reps, s, lang, session, tabId, silent, ctx, onGroup) => {
      box.translated = reps.map((u) => u.id);
      onGroup([{ id: reps[0].id, translated: '번역' }]);
      duringTranslate(fns, tabId);
      return new Map([[reps[0].id, '번역']]);
    },
    chrome: {
      runtime: { sendMessage: (m) => { box.messages.push(m); } },
      tabs: {
        sendMessage: (tabId, m) => {
          box.tabMessages.push(m.action);
          if (m.action === 'hideProgress') box.unfinished = m.unfinished;
          if (m.action === 'extract-units') return units;
          return { catch: () => (m.action === 'inject-units' ? m.results.map(({ id }) => ({ id, status: 'ok' })) : undefined) };
        },
      },
    },
  };
  const body = names.map(extract).join('\n').replace(/\bawait /g, '').replace(/\basync /g, '')
    + '\nreturn { ' + names.join(', ') + ' };';
  const keys = Object.keys(injected);
  const fns = new Function(...keys, body)(...keys.map((k) => injected[k]));
  fns.handleStartTranslate(7, {}, notifyPage, fresh);
  return { ...box, sessions };
}

function throwAbort() {
  throw Object.assign(new Error('aborted'), { name: 'AbortError' });
}

test('부분 적용 후 페이지 이동/탭 닫힘: 정리된 엔트리를 done으로 되살리지 않는다', () => {
  const r = runSessionWith((fns, tabId) => { fns.cleanupTab(tabId); throwAbort(); });
  assert.strictEqual(r.state[7], undefined, '새 문서에는 번역이 없으므로 done이 남으면 안 됨');
  assert.strictEqual(r.messages[0].action, 'error');
  assert.strictEqual(r.messages[0].undoable, false, '되돌릴 DOM이 이미 사라짐');
  assert.strictEqual(r.sessions.size, 0, '세션 정리');
});

test('마지막 요청이 끝난 뒤 페이지 이동: 정상 완료 경로도 done을 쓰지 않는다', () => {
  const r = runSessionWith((fns, tabId) => { fns.cleanupTab(tabId); });
  assert.strictEqual(r.state[7], undefined, 'abort할 fetch가 없어도 done이 남으면 안 됨');
  assert.ok(!r.messages.some((m) => m.action === 'done'), 'done 메시지도 안 나감');
});

test('부분 적용 후 사용자 취소: done과 undoable은 그대로 유지된다', () => {
  const r = runSessionWith((fns, tabId) => { fns.cancelSession(tabId); throwAbort(); });
  assert.strictEqual(r.state[7].status, 'done');
  assert.strictEqual(r.state[7].segments, 1);
  assert.strictEqual(r.messages[0].undoable, true);
  assert.strictEqual(r.unfinished, true, '번역을 다시 볼 때 이어서 번역하도록');
  assert.strictEqual(runSessionWith(() => {}).unfinished, false);
});

test('마지막 요청이 끝난 뒤 취소해도 완료로 치지 않는다', () => {
  const r = runSessionWith((fns, tabId) => { fns.cancelSession(tabId); });
  assert.ok(!r.messages.some((m) => m.action === 'done'));
  assert.strictEqual(r.unfinished, true);
  assert.ok(!r.tabMessages.includes('auto-arm'), '취소했는데 자동 번역이 켜지면 안 됨');
});

test('앞선 번역이 정리되길 기다리는 사이 취소하면 시작하지 않는다', () => {
  const run = (during) => {
    const sent = [], created = [], running = { cancelled: true, abortController: { abort() {} } };
    const sessions = new Map([[7, running]]);
    const body = extract('handleStartTranslate');
    const head = body.slice(0, body.indexOf('  const session = createSession(tabId);')) + '  created.push(tabId);\n}';
    const fns = new Function('sessions', 'waitingStarts', 'chrome', 'created', 'running', `
      ${extract('cancelSession')}
      ${head.replace(/^async /, '').replace('await running.finished', 'running.wait()')}
      return { cancelSession, handleStartTranslate };`)(sessions, new Map(), { runtime: { sendMessage: (m) => sent.push(m) } }, created, running);
    running.wait = () => { running.wait = () => {}; during(fns); sessions.delete(7); };
    fns.handleStartTranslate(7, {}, true);
    return [created.length, sent.filter((m) => m.cancelled).length].join();
  };
  assert.strictEqual(run(() => {}), '1,0');
  assert.strictEqual(run((fns) => fns.cancelSession(7)), '0,1');
});

test('준비하는 사이 취소하면 진행률을 띄우지 않고 글도 모으지 않는다', () => {
  const r = runSessionWith(() => {}, { whilePreparing: (fns, tabId) => fns.cancelSession(tabId) });
  assert.strictEqual(r.tabMessages.join(), 'hideProgress');
  assert.strictEqual(r.messages[0].cancelled, true);
  assert.strictEqual(r.sessions.size, 0);
});

test('저장된 번역: 같은 글은 모델 없이 채우고, 새 글만 번역해 저장한다', () => {
  const units = [{ id: 'a', text: 'Old' }, { id: 'b', text: 'New' }, { id: 'c', text: 'var x' }];
  const saved = [['Old', '옛글'], ['var x', null]];
  const stored = { filterEnabled: true }; // '필요 없음' 판단(null)은 전처리를 켰을 때만 쓴다
  const some = runSessionWith(() => {}, { units, saved, stored });
  assert.strictEqual(some.translated.join(), 'b');
  assert.strictEqual(JSON.stringify(some.written), '[{"text":"New","translated":"번역"}]');
  assert.strictEqual(some.state[7].saved, 1);
  assert.strictEqual(some.state[7].segments, 2);
  assert.ok(some.tabMessages.includes('saved-applied'));

  const all = runSessionWith(() => {}, { units: [units[0], units[2]], saved, stored });
  assert.strictEqual(all.state[7].status, 'done');
  assert.ok(!all.checked && all.translated.length === 0, '전부 저장돼 있으면 서버가 꺼져 있어도 된다');

  const fresh = runSessionWith(() => {}, { units, saved, fresh: true });
  assert.strictEqual(fresh.translated.join(), 'a,b,c', '새로 번역은 저장된 것을 쓰지 않는다');
  assert.strictEqual(fresh.state[7].saved, 0);
});

test('저장된 번역: 짧은 글은 같은 사이트에서만 쓰고, 오래됐거나 한도를 넘으면 지운다', () => {
  const { savedKey, shouldKeepSaved } = load(['savedKey', 'shouldKeepSaved'], { SAVED_SHORT_CHARS: 40, SAVED_DAYS: 30, DAY_MS: 86400000, SAVED_MAX_BYTES: 50e6 });
  assert.ok(savedKey('Post', 'a.com') !== savedKey('Post', 'b.com'));
  const long = 'A sentence long enough to mean the same thing anywhere.';
  assert.strictEqual(savedKey(long, 'a.com'), savedKey(long, 'b.com'));
  const now = 100 * 86400000;
  assert.strictEqual(shouldKeepSaved(now - 29 * 86400000, 1000, now), true);
  assert.strictEqual(shouldKeepSaved(now - 31 * 86400000, 1000, now), false);
  assert.strictEqual(shouldKeepSaved(now, 51e6, now), false);
});

test('저장된 번역: 끄거나 개인정보 보호 창이면 저장소를 열지 않는다', () => {
  const fn = extract('openSaved');
  assert.ok(fn.indexOf('saveTranslations === false') < fn.indexOf('openSavedDb()'));
  assert.ok(fn.indexOf('if (tab.incognito) return null') < fn.indexOf('openSavedDb()'));
});

test('저장된 번역: 완료 문구에 얼마나 아꼈는지 적는다', () => {
  const { formatDoneText } = load(['formatDoneText']);
  assert.strictEqual(formatDoneText(123, 4, 0, 120), '저장된 번역 120개 · 새 번역 3개 · 4초');
  assert.strictEqual(formatDoneText(120, 1, 0, 120), '저장된 번역 120개 · 1초');
});

// ── 자동 번역 ────────────────────────────────────────────

test('자동 번역: 설정이 켜져 있고 번역이 끝났을 때만, 진행률 정리 뒤에 시작한다', () => {
  const on = { stored: { autoTranslate: true } };
  const done = runSessionWith(() => {}, on);
  assert.strictEqual(done.tabMessages.slice(-2).join(), 'hideProgress,auto-arm',
    'content는 showProgress에서 자동 번역을 끄므로 켜는 신호가 마지막이어야 함');
  assert.ok(!runSessionWith(() => {}).tabMessages.includes('auto-arm'), '설정 기본값(꺼짐)');
  assert.ok(!runSessionWith((f, id) => { f.cancelSession(id); throwAbort(); }, on).tabMessages.includes('auto-arm'), '취소');
  assert.ok(!runSessionWith(() => { throw new Error('x'); }, on).tabMessages.includes('auto-arm'), '실패');
  assert.ok(!runSessionWith((f, id) => { f.cleanupTab(id); }, on).tabMessages.includes('auto-arm'), '페이지 이동');
});

test('번역된 페이지에서 다시 눌렀는데 적용된 게 없으면 앞선 완료 상태와 되돌리기를 유지한다', () => {
  const prev = { status: 'done', segments: 9, elapsedSec: 3 };
  const empty = runSessionWith(() => {}, { state: { 7: prev }, units: [], stored: { autoTranslate: true } });
  assert.strictEqual(empty.state[7], prev);
  assert.strictEqual(empty.messages[0].undoable, true);
  assert.ok(empty.tabMessages.includes('auto-arm'), '남은 글이 없는 페이지도 새 글은 기다려야 함');
  const fresh = runSessionWith(() => {}, { units: [] });
  assert.strictEqual(fresh.state[7], undefined);
  assert.strictEqual(fresh.messages[0].undoable, false);
});

function runAutoTranslate(translate, { cancel = false, saved } = {}) {
  const box = { runtime: [], tab: [], sessions: new Map(), stateWrites: 0 };
  const syncPromise = { then() { return this; }, catch() { return this; } };
  const injected = {
    sessions: box.sessions,
    Promise: function (run) { run(() => { box.finished = true; }); return syncPromise; },
    AbortController: function () { this.signal = {}; this.abort = () => {}; },
    console: { log() {}, error() {} },
    settings: { filterEnabled: false, sourceLang: 'en', translationMode: 'full' },
    loadSettings: () => {},
    llmSemaphore: { setLimit() {} },
    effectiveMaxConcurrent: () => 1,
    readContextCache: () => ({ block: '용어집' }),
    openSaved: () => (saved ? {} : null), readSaved: () => new Map(saved), writeSaved: (store, e) => { box.written = e; },
    updateTranslationState: () => { box.stateWrites++; },
    keepAwake: () => {},
    chrome: {
      runtime: { sendMessage: (m) => box.runtime.push(m) },
      tabs: { sendMessage: (id, m) => {
        box.tab.push(m);
        return Object.assign((m.results || []).map((r) => ({ id: r.id, status: 'ok' })), { catch() {} });
      } },
    },
    translateItems: (reps, s, lang, session, tabId, silent, ctx, onGroup) => {
      box.args = { reps, mode: s.translationMode, silent, ctx };
      if (cancel) { session.cancelled = true; throwAbort(); }
      return translate(reps, onGroup, session, tabId);
    },
  };
  const names = ['createSession', 'dedupeUnits', 'fanOutTranslations', 'reportProgress', 'leftToTranslate', 'handleAutoTranslate'];
  const body = names.map(extract).join('\n').replace(/\bawait /g, '').replace(/\basync /g, '')
    + '\nreturn { reportProgress, handleAutoTranslate };';
  const keys = Object.keys(injected);
  const fns = new Function(...keys, body)(...keys.map((k) => injected[k]));
  box.fns = fns;
  fns.handleAutoTranslate(7, [{ id: 'a', text: 'Reply' }, { id: 'b', text: 'Reply' }]);
  return box;
}

test('자동 번역: 묶음을 번역·적용하고 결과를 알리되 팝업과 완료 상태는 건드리지 않는다', () => {
  let report = null;
  const r = runAutoTranslate((reps, onGroup, session, tabId) => {
    report = () => r.fns.reportProgress(tabId, session, 50, '번역 중');
    onGroup([{ id: 'a', translated: '답글' }]);
    return new Map([['a', '답글']]);
  });
  report();
  assert.strictEqual(r.args.reps.length, 1, '같은 글은 한 번만 요청');
  assert.strictEqual(r.args.ctx, '용어집', '첫 번역의 용어집을 이어 씀');
  assert.strictEqual(r.args.mode, 'batch');
  const inject = r.tab.find((m) => m.action === 'inject-units');
  assert.strictEqual(inject.results.map((x) => x.id).join(), 'a,b', '중복에도 적용');
  const result = r.tab.find((m) => m.action === 'auto-result');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(r.runtime.length, 0, '진행률·완료·에러 메시지 없음');
  assert.strictEqual(r.stateWrites, 0);
  assert.strictEqual(r.sessions.size, 0);
  assert.strictEqual(r.finished, true, '기다리던 수동 번역이 풀려야 함');
});

test('자동 번역: 저장된 번역이 있으면 모델 없이 적용한다', () => {
  const r = runAutoTranslate(null, { saved: [['Reply', '답글']] });
  assert.strictEqual(r.tab.find((m) => m.action === 'inject-units').results.length, 2);
  assert.strictEqual(r.tab.pop().ok, true);
  assert.ok(!r.args);
});

test('자동 번역: 하나도 못 건지면 실패, 취소되면 결과를 보내지 않는다', () => {
  assert.strictEqual(runAutoTranslate(() => new Map()).tab.pop().ok, false);
  assert.strictEqual(runAutoTranslate(() => { throw new Error('x'); }).tab.pop().ok, false);
  const c = runAutoTranslate(null, { cancel: true });
  assert.strictEqual(c.tab.length, 0);
  assert.strictEqual(c.finished, true);
});

test('자동 번역: 답은 왔는데 빠진 글은 서버 실패로 세지 않고 페이지에 알린다', () => {
  const r = runAutoTranslate((reps, onGroup, session) => { session.answered = true; return new Map(); }).tab.pop();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.missed.join(), 'a,b');
});

test('원문을 그대로 돌려준 응답은 빠진 것으로 보고, 짧은 이름은 그대로 받는다', () => {
  const { isEcho } = load(['isEcho', 'stripMarkers', 'countAllLetters', 'countUnicodeRange', 'countLatinLetters']);
  assert.ok(isEcho('This is <b0>a whole</b0> sentence.', 'This is a whole  sentence.'));
  assert.ok(!isEcho('Visual Studio Code', 'Visual Studio Code'));
  assert.ok(!isEcho('This is a whole sentence.', '이것은 완전한 문장입니다.'));
});

test('단축키로 시작한 번역의 실패는 페이지에도 알린다', () => {
  const fail = () => { throw new Error('서버 오류'); };
  assert.ok(runSessionWith(fail, { notifyPage: true }).tabMessages.includes('show-notice'));
  assert.ok(!runSessionWith(fail).tabMessages.includes('show-notice'), '팝업에서 시작하면 팝업에만');
  assert.ok(!runSessionWith(() => {}, { notifyPage: true }).tabMessages.includes('show-notice'), '성공은 화면으로 보인다');
});

test('서버 확인: 닿지 않으면 바로 실패, 늦으면 알리고 계속, 취소는 취소로', () => {
  const run = (fetchError, { timedOut = false, cancelled = false, notifyPage = true } = {}) => {
    const out = { sent: [], error: null };
    const checkServer = new Function('env', `
      const { chrome, fetch, setTimeout } = env;
      const clearTimeout = () => {}, buildApiHeaders = () => ({}), combineSignals = () => null, CONFIG = { SERVER_CHECK_MS: 1 };
      class AbortController { constructor() { this.signal = { aborted: false }; } abort() { this.signal.aborted = true; } }
      ${extract('cancelError')}
      ${extract('throwIfCancelled')}
      ${extract('checkServer').replace(/^async /, '').replace(/await /g, '')}
      return checkServer;`)({
      chrome: { tabs: { sendMessage: (id, m) => { out.sent.push(m.message); return { catch() {} }; } } },
      fetch: () => { if (fetchError) throw fetchError; return { ok: false, status: 404 }; },
      setTimeout: (fn) => { if (timedOut) fn(); },
    });
    try {
      checkServer({ serverUrl: 'http://pc:1/' }, { cancelled, notifyPage, abortController: { signal: null } }, 7);
    } catch (err) { out.error = err; }
    return out;
  };
  assert.strictEqual(run(null).error, null, '404라도 답했으면 살아 있는 서버');
  assert.ok(run(new Error('Load failed')).error.message.includes('http://pc:1'), '어느 주소인지 알려준다');
  const slow = run(new Error('aborted'), { timedOut: true });
  assert.strictEqual(slow.error, null, '추론 중이라 늦는 서버일 수 있다');
  assert.strictEqual(slow.sent.length, 1);
  assert.strictEqual(run(new Error('aborted'), { timedOut: true, notifyPage: false }).sent.length, 0);
  assert.strictEqual(run(new Error('aborted'), { cancelled: true }).error.name, 'AbortError');
});

// ── 그룹 실패 허용 ───────────────────────────────────────

// translateItems를 동기로 실행. respond(texts, 호출순번)이 던지면 그 요청은 실패
function runTranslateItems(count, respond, { silent = false, session = {}, perGroup = 1, onTranslated = null, filter = null } = {}) {
  const box = { calls: 0, error: null, map: null, percents: [], texts: [] };
  const { translateItems } = (() => {
    const injected = {
      Promise: { all: (x) => x },
      console: { log() {}, error() {} },
      reportProgress: (tabId, sess, percent, text) => { box.percents.push(percent); box.texts.push(text); },
      WAITING_TEXT: '대기 중 · 다른 요청',
      filterUnits: (units) => filter(units),
      LOOP_MIN_CHARS: 120,
      effectiveMaxSegmentChars: () => 1,
      effectiveMaxConcurrent: () => 1,
      packUnits: (items) => Array.from({ length: Math.ceil(items.length / perGroup) },
        (_, g) => items.slice(g * perGroup, (g + 1) * perGroup)),
      parseLineTranslations: (raw) => ({ results: raw }),
      callChatCompletions: (texts, lang, s, sess, ctx, onLines, onStage) => respond(texts, box.calls++, onLines, onStage),
    };
    const body = ['shouldStopAfterFailure', 'presentLines', 'isEcho', 'isLooping', 'isLoopedTranslation', 'stripMarkers', 'countAllLetters', 'countUnicodeRange', 'translateItems'].map(extract).join('\n')
      .replace(/\bawait /g, '').replace(/\basync /g, '') + '\nreturn { translateItems };';
    const keys = Object.keys(injected);
    return new Function(...keys, body)(...keys.map((k) => injected[k]));
  })();
  const items = Array.from({ length: count }, (_, i) => ({ id: `u${i}`, text: `t${i}` }));
  try {
    box.map = translateItems(items, { translationMode: 'batch', filterEnabled: !!filter }, 'en', session, 1, silent, null, onTranslated);
  } catch (err) {
    box.error = err;
  }
  return box;
}

const ok = (texts) => texts.map((t) => `번역 ${t}`);

test('번역 단계: 서버를 기다리면 대기 중, 첫 글자 전에는 생각 중, 쓰기 시작하면 번역 중', () => {
  const r = runTranslateItems(2, (texts, n, onLines, onStage) => {
    if (n === 0) onStage('대기 중');
    onStage('생각 중');
    onStage('번역 중');
    return ok(texts);
  });
  assert.strictEqual(r.texts.filter((t, i) => t !== r.texts[i - 1]).join(' / '),
    '생각 중 · 0/2 / 대기 중 · 다른 요청 / 생각 중 · 0/2 / 번역 중 · 0/2 / 번역 중 · 1/2 / 생각 중 · 1/2 / 번역 중 · 1/2 / 번역 중 · 2/2');
});

test('슬롯: 바로 얻으면 조용하고, 다른 요청이 쓰는 중이면 기다린다고 알린다', () => {
  const run = (busy) => {
    let waits = 0;
    const llmSemaphore = { acquire: (cb) => { if (!busy) cb(() => {}); } };
    load(['acquireLlmSlot'], { llmSemaphore }).acquireLlmSlot(() => { waits++; });
    return waits;
  };
  assert.strictEqual(run(false), 0);
  assert.strictEqual(run(true), 1);
});

test('취소: 다른 요청을 기다리던 줄에서 바로 빠지고, 차례가 와도 자리를 차지하지 않는다', () => {
  const run = (abortFirst) => {
    const did = [];
    let onAbort, grant;
    const { acquireLlmSlot } = load(['acquireLlmSlot', 'cancelError'], {
      llmSemaphore: { acquire: (cb) => { grant = () => cb(() => did.push('released')); } },
      Promise: function (run) { run(() => did.push('got'), (err) => did.push(err.name)); },
    });
    acquireLlmSlot(null, { aborted: false, addEventListener: (_, fn) => { onAbort = fn; } });
    if (abortFirst) { onAbort(); grant(); } else { grant(); onAbort(); }
    return did.join();
  };
  assert.strictEqual(run(true), 'AbortError,released');
  assert.strictEqual(run(false), 'got', '이미 얻은 자리는 요청이 스스로 반납한다');
});

test('취소: 다시 시도하려고 쉬는 중이어도 바로 끝난다', () => {
  let ended = 0, onAbort;
  const { pause } = load(['pause'], {
    Promise: function (run) { run(() => { ended++; }); }, setTimeout: () => 1, clearTimeout() {},
  });
  pause(1000, { aborted: false, addEventListener: (_, fn) => { onAbort = fn; } });
  assert.strictEqual(ended, 0);
  onAbort();
  assert.strictEqual(ended, 1);
  pause(1000, { aborted: true });
  assert.strictEqual(ended, 2);
});

test('그룹 실패: 하나가 실패해도 나머지를 번역하고 실패분은 재요청으로 회복', () => {
  const r = runTranslateItems(4, (texts, n) => { if (n === 1) throw new Error('일시 오류'); return ok(texts); });
  assert.strictEqual(r.error, null);
  assert.strictEqual(r.map.size, 4, '재요청 패스가 실패한 그룹을 메워야 함');
  assert.strictEqual(r.calls, 5);
});

test('그룹 실패: 재요청까지 실패하면 그 항목만 원문으로 남는다', () => {
  const r = runTranslateItems(4, (texts) => { if (texts[0] === 't1') throw new Error('영구 오류'); return ok(texts); });
  assert.strictEqual(r.error, null);
  assert.strictEqual(r.map.size, 3);
  assert.ok(!r.map.has('u1'));
});

test('그룹 실패: 연속 실패면 서버가 죽은 것으로 보고 남은 그룹을 시도하지 않는다', () => {
  const r = runTranslateItems(10, (texts, n) => { if (n > 0) throw new Error('서버 죽음'); return ok(texts); });
  assert.strictEqual(r.error.message, '서버 죽음');
  assert.strictEqual(r.calls, 3, '성공 1 + 연속 실패 2에서 중단');
});

test('그룹 실패: 하나도 못 건지면 에러 (단일 그룹 포함)', () => {
  const r = runTranslateItems(1, () => { throw new Error('실패'); });
  assert.strictEqual(r.error.message, '실패');
  assert.strictEqual(r.calls, 1);
});

test('그룹 실패: 회복 패스(silent)의 실패는 세션을 죽이지 않는다', () => {
  const r = runTranslateItems(3, () => { throw new Error('실패'); }, { silent: true });
  assert.strictEqual(r.error, null);
  assert.strictEqual(r.map.size, 0);
});

test('그룹 실패: 사용자 취소는 관용 대상이 아니라 즉시 전파 (silent여도)', () => {
  for (const silent of [false, true]) {
    const session = { cancelled: false };
    const r = runTranslateItems(5, (texts, n) => {
      if (n === 1) { session.cancelled = true; throwAbort(); }
      return ok(texts);
    }, { silent, session });
    assert.strictEqual(r.error.name, 'AbortError');
    assert.strictEqual(r.calls, 2, '취소 뒤에는 새 요청이 없어야 함');
  }
});

test('한 줄씩 적용: 끝난 줄은 바로, 나머지는 응답이 끝나면 한 번씩만 적용한다', () => {
  const seen = [];
  const r = runTranslateItems(3, (texts, n, onLines) => {
    onLines([{ index: 0, text: '하나' }]);
    assert.strictEqual(seen.join(), 'u0=하나', '응답이 끝나기 전에 적용');
    onLines([{ index: 0, text: '반복' }, { index: 9, text: '범위 밖' }, { index: 1, text: '' }]);
    return ['반복', '둘', '셋'];
  }, { perGroup: 3, onTranslated: (list) => { list.forEach((x) => seen.push(`${x.id}=${x.translated}`)); } });
  assert.strictEqual(seen.join(), 'u0=하나,u1=둘,u2=셋');
  assert.strictEqual(r.map.size, 3);
});

test('번역 도중 추가된 글: 같은 번역에서 이어서 처리하고, 전체가 늘어 진행률이 되감긴다', () => {
  const session = {};
  const filter = (units) => ({ filtered: units.filter((u) => u.text !== 'code'), skipped: units.filter((u) => u.text === 'code') });
  const r = runTranslateItems(4, (texts, n) => {
    if (n === 2) session.addItems([{ id: 'n1', text: 'new' }, { id: 'n2', text: 'code' }]);
    return ok(texts);
  }, { session, filter });
  assert.strictEqual(r.error, null);
  assert.ok(r.map.has('n1') && !r.map.has('n2'), '추가분도 전처리를 거친다');
  assert.strictEqual(r.map.size, 5);
  assert.strictEqual(r.calls, 5, '빠진 글을 다시 요청하지 않는다');
  assert.ok(r.percents.some((p, i) => p < r.percents[i - 1]), '되감김');
  assert.strictEqual(r.percents[r.percents.length - 1], 100);
  assert.strictEqual(session.addItems, null, '번역이 끝나면 더 받지 않는다');
});

test('줄 누락: 모델이 가운데 줄을 빠뜨려도 받은 줄은 쓰고 빠진 줄만 다시 요청한다', () => {
  const asked = [];
  const r = runTranslateItems(3, (texts, n) => {
    asked.push(texts.join());
    if (n > 0) return ok(texts);
    const results = [];
    results[0] = '하나';
    results[2] = '셋'; // 1번은 배열의 빈칸 — 예전엔 여기서 번역 전체가 실패했다
    return results;
  }, { perGroup: 3 });
  assert.strictEqual(r.error, null);
  assert.strictEqual(asked.join(' / '), 't0,t1,t2 / t1');
  assert.strictEqual(r.map.size, 3);
});

test('한 줄씩 적용: 중간에 끊기면 받은 줄은 두고 나머지만 다시 요청한다', () => {
  const asked = [];
  const r = runTranslateItems(3, (texts, n, onLines) => {
    asked.push(texts.join());
    if (n === 0) { onLines([{ index: 0, text: '하나' }]); throw new Error('끊김'); }
    return ok(texts);
  }, { perGroup: 3 });
  assert.strictEqual(asked.join(' / '), 't0,t1,t2 / t1,t2');
  assert.strictEqual(r.map.size, 3);
  assert.strictEqual(r.error, null);
});

test('번역 정보: 탭마다 최근 것만 두고, 뺀 글은 마커 없이 남긴다', () => {
  const { newestReports, noteSkipped } = load(['newestReports', 'noteSkipped'], { REPORTS_MAX: 2, stripMarkers: (t) => t.replace(/<[^>]*>/g, '') });
  assert.strictEqual(Object.keys(newestReports({ 1: { at: 5 }, 2: { at: 9 }, 3: { at: 7 } })).join(), '2,3');
  const session = { report: { skipped: [] } };
  noteSkipped(session, [{ text: '<b0>npm</b0>  install' }]);
  assert.strictEqual(session.report.skipped.join(), 'npm install');
  noteSkipped({}, [{ text: 'x' }]); // 선택 번역처럼 기록이 없는 세션
});

test('번역 정보: 취소·실패는 이유를, 번역할 글이 없으면 앞의 기록을 그대로 남긴다', () => {
  assert.ok(runSessionWith((fns, tabId) => { fns.cancelSession(tabId); throwAbort(); }).report.error.includes('취소'));
  assert.strictEqual(runSessionWith(() => { throw new Error('서버 오류'); }).report.error, '서버 오류');
  const done = runSessionWith(() => {}).report;
  assert.ok(!done.error && done.missed >= 0);
  assert.ok(/if \(hasReport && !session\.discarded\) saveReport\(/.test(extract('handleStartTranslate')));
});

test('주고받은 내용: 수동 번역의 요청만 적고, 너무 많으면 앞의 것부터 버린다', () => {
  const { startLog, endLog, trimLog } = load(['startLog', 'endLog', 'trimLog'], { LOG_MAX_CHARS: 10 });
  const body = { model: 'm', reasoning_effort: 'none', stream: true, messages: [{ role: 'system', content: '지시' }, { role: 'user', content: '0: abc' }] };
  const session = { log: { system: '', requests: [], dropped: 0 } };
  const first = startLog(session, { name: '번역', no: 1, total: 2 }, body);
  first.answer = '0: 가나다';
  endLog(first, body, '실패', '시간 초과');
  assert.ok(session.log.system === '지시' && first.sent === '0: abc' && first.error === '시간 초과');
  assert.strictEqual(JSON.stringify(first.values), '{"model":"m","reasoning_effort":"none"}');
  const second = startLog(session, { name: '번역', no: 2, total: 2 }, body);
  assert.ok(session.log.dropped === 1 && session.log.requests[0] === second && second.id !== first.id);
  trimLog(session.log);
  assert.strictEqual(session.log.requests.length, 1, '하나는 길어도 남긴다');
  for (const s of [undefined, {}, { ...session, auto: true }]) startLog(s, { name: '번역' }, body);
  startLog(session, null, body); // 선택 번역
  endLog(null, body, '취소');    // 슬롯을 기다리다 취소
  assert.strictEqual(session.log.requests.length, 1);
});

test('주고받은 내용: 기록이 지워지면 함께 지운다', () => {
  const { lostLog } = load(['lostLog']);
  const before = { 1: { hasLog: true }, 2: { hasLog: false } };
  assert.ok(lostLog(before, { 2: before[2] }));
  assert.ok(!lostLog(before, { 1: before[1] }));
  assert.ok(!lostLog({}, {}));
});

test('문서 분석을 끄면 전에 만들어 둔 분석도 쓰지 않는다', () => {
  assert.ok(extract('handleAutoTranslate').includes('autoSettings.contextEnabled === false ? null : await readContextCache(tabId)'));
  assert.ok(extract('handleTranslateText').includes('previous && settings.contextEnabled !== false ? await readContextCache(tabId)'));
});

test('번역 루프: 같은 말을 되풀이하거나, 다 쓰고도 계속 쓰면 그만 읽는다', () => {
  const { shouldStopReading: f, isLoopedTranslation } = load(['shouldStopReading', 'isLoopedTranslation', 'isLooping'], { LOOP_MIN_CHARS: 120 });
  const two = ['one', 'two'];
  assert.ok(!f('0: 하나\n1: 둘', two), '정상');
  assert.ok(!f('0: 하나\n1: 둘\n', two), '마지막 줄바꿈까지는 정상');
  assert.ok(f('0: 하나\n1: 둘\n다시 정리하면', two), '다 받았다');
  assert.ok(f(`0: ${'가중치 '.repeat(40)}가중`, two), '토막 중간에서 끊겨도');
  assert.ok(f(`0: 하나\n${'번역:\n'.repeat(40)}`, two), '번호 없는 줄');
  assert.ok(!f('0: 하하하하하하하하', two), '짧은 반복은 정상');
  assert.ok(!f(`0: ${'하'.repeat(200)}`, ['ha'.repeat(100), 'two']), '원문부터 반복한다');
  assert.ok(!f(`0: ${'하'.repeat(200)}\n1: 둘`, ['ha'.repeat(100), 'two']), '앞줄의 반복을 다음 줄의 루프로 보지 않는다');
  const some = ['a', 'b', 'c', 'd'];
  assert.ok(!f('0: 가\n1: 나\n0: 가\n1: 나\n', some), '한 번 다시 쓰는 것은 봐준다');
  assert.ok(f('0: 가\n1: 나\n0: 가\n1: 나\n0: 가\n', some), '빠진 줄이 있는 채로 되풀이');
  assert.ok(isLoopedTranslation('two', '가중치 '.repeat(40)) && !isLoopedTranslation('ha'.repeat(100), '하'.repeat(200)) && !isLoopedTranslation('two', '둘'));
});

test('배선: 받는 중에 루프를 보면 연결을 끊고 끝난 줄까지만 돌려준다', () => {
  const fn = extract('readTranslationStream');
  assert.ok(/if \(shouldStopReading\(answer, texts\)\) \{[\s\S]*reader\.cancel\(\)[\s\S]*answer\.lastIndexOf\('\\n'\)/.test(fn));
  assert.ok(/if \(raw\.length - checked < 100\) continue;/.test(fn), '조각마다 검사하면 느리다');
});

test('groupToTranslateNext: 지금 읽는 곳의 그룹부터, 모르면 순서대로', () => {
  const { groupToTranslateNext: f } = load(['groupToTranslateNext']);
  const waiting = [[{ id: 'a' }, { id: 'b' }], [{ id: 'c' }], [{ id: 'd' }]];
  assert.strictEqual(f(waiting, ['끝난것', 'd', 'a']), 2);
  assert.strictEqual(f(waiting, ['b', 'd']), 0);
  assert.strictEqual(f(waiting, []), 0);
});

test('finishedLines: 줄바꿈까지 온 줄만 내주고 생각 과정은 건너뛴다', () => {
  const { finishedLines: f } = load(['finishedLines']);
  const show = (r) => r.lines.map((l) => `${l.index}=${l.text}`).join() + '|' + r.next;
  assert.strictEqual(show(f('0: 안녕', 0)), '|0');
  assert.strictEqual(show(f('0: 안녕\n1: 세', 0)), '0=안녕|6');
  assert.strictEqual(show(f('0: 안녕\n1: 세계\n', 6)), '1=세계|12');
  assert.strictEqual(show(f('0: 안녕\n1: 세계\n', 12)), '|12');
  assert.strictEqual(show(f('<think>0: 초안\n1: 초안\n', 0)), '|0', '생각하는 중');
  assert.strictEqual(show(f('<think>0: 초안\n</think>\n0: 답\n', 0)), '0=답|6');
});

test('shouldStopAfterFailure: 병렬일 땐 동시에 돌던 요청이 한꺼번에 실패해도 한 번은 봐준다', () => {
  const { shouldStopAfterFailure } = load(['shouldStopAfterFailure']);
  assert.strictEqual(shouldStopAfterFailure(false, 4, 4), false);
  assert.strictEqual(shouldStopAfterFailure(false, 5, 4), true);
  assert.strictEqual(shouldStopAfterFailure(true, 1, 4), true);
});

test('formatDoneText: 미번역이 있을 때만 개수를 덧붙이고 재오픈 때도 복원', () => {
  const { formatDoneText, resolveSessionState } = load(['formatDoneText', 'entryStatus', 'resolveSessionState']);
  assert.strictEqual(formatDoneText(10, 5, 0), '번역 완료 · 10개 세그먼트 · 5초');
  assert.strictEqual(formatDoneText(10, 5, undefined), '번역 완료 · 10개 세그먼트 · 5초', '옛 엔트리');
  const restored = resolveSessionState(null, { status: 'done', segments: 10, elapsedSec: 5, missed: 3 });
  assert.strictEqual(restored.text, '번역 완료 · 10개 세그먼트 · 5초 · 3개 미번역');
});

test('사용자 취소 메시지는 cancelled로 표시되어 팝업이 에러와 구분할 수 있다', () => {
  const r = runSessionWith((fns, tabId) => { fns.cancelSession(tabId); throwAbort(); });
  assert.strictEqual(r.messages[0].cancelled, true);
  const failed = runSessionWith(() => { throw new Error('서버 오류'); });
  assert.ok(!failed.messages[0].cancelled, '진짜 실패는 에러로 남아야 함');
});

// ── 선택 번역 ───────────────────────────────────────────

test('선택 번역: 빠진 줄은 원문으로, 한 줄은 번호 없는 답도 받는다', () => {
  const { joinTranslatedLines: f } = load(['joinTranslatedLines', 'parseLineTranslations'], { console: { log() {} } });
  assert.strictEqual(f('0: 하나\n1: 둘', ['one', 'two']), '하나\n둘');
  assert.strictEqual(f('0: 하나', ['one', 'two']), '하나\ntwo');
  assert.strictEqual(f('하나', ['one']), '하나');
  assert.strictEqual(f('엉뚱한 답', ['one', 'two']), '');
  assert.strictEqual(f(null, ['one']), '');
});

test('문단 다시 번역: 앞의 번역을 함께 보내고, 참고할 것이 없으면 null', () => {
  const { textContext } = load(['textContext']);
  assert.strictEqual(textContext('', undefined, ''), null);
  assert.strictEqual(textContext('앞뒤', undefined, ''), 'Passage containing the text: 앞뒤');
  const all = textContext('앞뒤', '어색한 번역', '용어집');
  assert.ok(all.startsWith('용어집\nPassage') && all.includes('어색한 번역') && all.includes('Do not repeat'));
});

test('배선: 선택 번역은 즉시 응답하고, 닫으면 취소되며, 끝나면 정리한다', () => {
  const fn = extract('handleTranslateText');
  assert.ok(/finally \{\s*releaseInFlight\(requestId\)/.test(fn));
  assert.ok(fn.indexOf('registerInFlight(') < fn.indexOf('await '), '첫 핑보다 먼저 등록돼야 한다');
  assert.ok(fn.includes('session.cancelled = true'), '취소와 타임아웃을 구분해야 재시도하지 않는다');
  assert.ok(!fn.includes('sessions.'), '페이지 번역 세션과 섞이면 안 됨');
});

test('배선: 선택 번역 결과는 받았다는 답이 올 때까지 보관한다', () => {
  const fn = extract('handleTranslateText');
  assert.ok(fn.indexOf('textResults.set(') < fn.indexOf('chrome.tabs.sendMessage('), '보내기 전에 보관');
  assert.ok(fn.includes('if (ack && ack.ok) textResults.delete(requestId)'));
  assert.ok(extract('setupMessageListener').includes('sendResponse({ ok: true, known, result, busy })'));
});

test('배선: 짧은 글도 2분은 기다리고, 시간 초과를 알아볼 수 있게 알린다', () => {
  const fn = extract('callChatCompletions');
  assert.ok(fn.includes('Math.min(600000, 120000 + totalChars * 500)'));
  assert.ok(fn.includes('lastError = isTimeout ?'));
});

test('leftToTranslate: 전처리를 끄면 예전의 "번역 필요 없음" 판단을 쓰지 않는다', () => {
  const left = new Function(extract('leftToTranslate') + '\nreturn leftToTranslate;')();
  const units = [{ id: 1, text: 'a' }, { id: 2, text: 'b' }, { id: 3, text: 'c' }];
  const ids = (filterEnabled) => left(units, new Set([1]), new Map([['a', '가'], ['b', null]]), { filterEnabled }).map((u) => u.id).join();
  assert.strictEqual(ids(true), '3');
  assert.strictEqual(ids(false), '2,3');
});

test('배선: 번역을 쓰는 중에는 조각이 올 때마다 제한 시간을 다시 센다', () => {
  const fn = extract('callChatCompletions');
  assert.ok(/writing = true;\s*clearTimeout\(timer\);\s*timer = setTimeout\(\(\) => controller\.abort\(\), idleMs\);/.test(fn));
  assert.ok(extract('readTranslationStream').includes('if (started && !done) onChunk();'), '생각만 하는 동안에는 다시 세지 않는다');
});

test('saveLocal: 저장이 실패하면 잠시 뒤 다시 쓰고, 끝내 안 되면 실패를 알린다', () => {
  const run = (failures) => {
    const log = [];
    const chrome = { runtime: { lastError: null }, storage: { local: { set: (items, cb) => {
      chrome.runtime.lastError = failures-- > 0 ? { message: 'Exceeded storage quota.' } : null;
      log.push('set');
      cb();
    } } } };
    new Function('chrome', 'setTimeout', 'log', `
      const STORAGE_RETRY_MS = [500, 2000], reportStorageUsage = () => log.push('기록');
      ${extract('saveLocal')}
      saveLocal({ a: 1 }, (ok) => log.push(ok));`)(chrome, (fn, ms) => { log.push(ms); fn(); }, log);
    return log.join();
  };
  assert.strictEqual(run(0), 'set,true');
  assert.strictEqual(run(1), 'set,500,set,true');
  assert.strictEqual(run(9), 'set,500,set,2000,set,기록,false');
});

// ── 질문하기 (챗봇) ──────────────────────────────────────

test('질문하기: 세마포어는 질문을 줄 선 번역보다 먼저 보낸다', () => {
  const { createLlmSemaphore } = load(['createLlmSemaphore']);
  const sem = createLlmSemaphore(1);
  const order = [];
  let release;
  sem.acquire((r) => { release = r; });
  sem.acquire((r) => { order.push('번역'); r(); });
  sem.acquire((r) => { order.push('질문'); r(); }, true);
  release();
  assert.strictEqual(order.join(), '질문,번역');
});

test('질문하기: 스트림이 줄 중간에서 끊겨도 이어 붙여 읽는다', () => {
  const { parseStream } = load(['parseStream']);
  const a = parseStream('data: {"n":1}\n\ndata: {"n"');
  assert.strictEqual(JSON.stringify(a.events), '[{"n":1}]');
  const b = parseStream(a.rest + ':2}\r\nevent: x\ndata: [DONE]\n');
  assert.strictEqual(JSON.stringify(b.events), '[{"n":2}]');
  assert.strictEqual(b.rest, '');
});

test('질문하기: 답에 섞인 <think>는 닫히기 전에도 보이지 않는다', () => {
  const { visibleAnswer } = load(['visibleAnswer']);
  assert.strictEqual(visibleAnswer('<think>음'), '');
  assert.strictEqual(visibleAnswer('<think>음</think>\n답'), '답');
  const { answerOf } = load(['answerOf', 'rawAnswerOf', 'visibleAnswer']);
  assert.strictEqual(answerOf({ choices: [{ message: { content: '<think>0: 음</think>\n0: 답' } }] }), '0: 답');
  assert.strictEqual(answerOf({}), '');
  for (const name of ['filterUnits', 'buildContextBlock', 'callChatCompletions']) assert.ok(extract(name).includes('answerOf(data)'), name);
});

test('질문하기: 다이얼로 고른 생각 정도가 설정보다 먼저고, 토큰도 그만큼 더 준다', () => {
  const run = (effort) => {
    const seen = {};
    const deps = {
      settings: { reasoningEffort: 'low' }, loadSettings() {}, effectiveMaxConcurrent: () => 1,
      llmSemaphore: { setLimit() {}, acquire: (cb) => cb(() => {}) }, Promise: function (go) { let got; go((v) => { got = v; }); return got; },
      CHAT_IDLE_MS: 1, CHAT_THINK_TOKENS: { low: 4096, high: 16384 }, clearTimeout() {}, setTimeout() {},
      readChatPage: () => '', modelInfo: () => ({ context: 32000 }), loadChatImages: () => ({}), publishChats() {},
      turnImages: () => [], chrome: {}, console, buildChatRequest: (c, t, p, ctx, tokens) => { seen.tokens = tokens; return { percent: 100 }; },
      streamAnswer: (c, t, config) => { seen.effort = config.reasoningEffort; },
    };
    const body = ['chatThinkTokens', 'answerTurn'].map(extract).join('\n').replace(/\bawait /g, '').replace(/\basync /g, '');
    new Function(...Object.keys(deps), `${body}\nreturn answerTurn;`)(...Object.values(deps))({ tabId: 1 }, { state: 'waiting', effort }, {});
    return `${seen.effort} ${seen.tokens}`;
  };
  assert.strictEqual(run('high'), 'high 16384');
  assert.strictEqual(run('none'), 'none 0');
  assert.strictEqual(run(undefined), 'low 4096', '예전에 저장된 질문');
});

test('streamAnswer: 생각과 답을 따로 모으고, 답이 시작되면 생각은 멈춘다', () => {
  const run = (deltas, effort = 'low', used = effort) => {
    const chunks = deltas.map((delta) => ({ done: false, value: `data: ${JSON.stringify({ choices: [{ delta }] })}\n` })).concat({ done: true });
    let now = 1000, published = 0;
    const sent = [];
    const deps = {
      turnImages: () => [], CHAT_DELTA_MS: 0, CHAT_THINKING_MAX: 20, publishChats: () => { published++; }, NO_VISION: '',
      TextDecoder: function () { this.decode = (v) => v; }, Date: { now: () => (now += 1000) },
      postChat: (url, body) => { body.reasoning_effort = used; return { ok: true, body: { getReader: () => ({ read: () => chunks.shift() }) } }; },
      chrome: { tabs: { sendMessage: (id, m) => { sent.push(m); return { catch() {} }; } } },
    };
    const body = ['streamAnswer', 'samplingParams', 'parseStream', 'visibleAnswer', 'visibleThinking'].map(extract).join('\n').replace(/\bawait /g, '').replace(/\basync /g, '');
    const turn = { notice: '', note: '', answer: '예전 답' };
    new Function(...Object.keys(deps), `${body}\nreturn streamAnswer;`)(...Object.values(deps))({ id: 'c', tabId: 1 }, turn, { serverUrl: 'x', reasoningEffort: effort }, { messages: [] }, {}, () => {});
    return { turn, sent, published };
  };
  const a = run([{ reasoning_content: 'let me ' }, { reasoning_content: 'see' }, { content: '답' }, { content: '입니다' }]);
  assert.strictEqual([a.turn.thinking, a.turn.answer].join('|'), 'let me see|답입니다');
  assert.ok(a.turn.thinkMs > 0 && a.sent[0].thinking === 'let me' && a.sent[0].phase === 'thinking' && a.sent[3].thinkMs === a.sent[2].thinkMs);
  assert.strictEqual(run([{ reasoning: 'hmm' }, { content: '답' }]).turn.thinking, 'hmm', '다른 이름을 쓰는 서버');
  const inline = run([{ content: '<think>hm' }, { content: 'm</think>답' }]).turn;
  assert.strictEqual([inline.thinking, inline.answer].join('|'), 'hmm|답', '본문에 섞어 주는 모델');
  assert.strictEqual(run([{ content: '답' }], 'none').turn.thinking, '');
  assert.strictEqual(run([{ reasoning_content: 'x'.repeat(50) }, { content: '답' }]).turn.thinking.length, 21, '길면 최근 부분만');
  const changed = run([{ content: '답' }], 'medium', 'low');
  assert.ok(/medium 단계를 지원하지 않아 low/.test(changed.turn.notice) && changed.published === 1 && changed.turn.note === '', '답하기 전에 알린다');
});

const chatFns = () => load(['buildChatRequest', 'turnImages', 'nearImageMark', 'fitTokens', 'estimateTokens', 'tokenCost'], { CHAT_PAGE_MAX_TOKENS: 60000, CHAT_REPLY_TOKENS: 4096 });
const chatTurn = (over) => ({ question: 'Q', quote: '', around: '', answer: '', state: 'done', ...over });

test('질문하기: 긴 글은 들어가는 만큼만 보내고 몇 %를 읽었는지 알려준다', () => {
  const { buildChatRequest, estimateTokens } = chatFns();
  const chat = { title: 'T', url: 'u', turns: [chatTurn()] };
  const short = buildChatRequest(chat, chat.turns[0], 'a'.repeat(1000), 10000, 0);
  assert.strictEqual(short.percent, 100);
  const long = buildChatRequest(chat, chat.turns[0], 'a'.repeat(100000), 10000, 0);
  assert.ok(long.percent >= 19 && long.percent <= 20, String(long.percent));
  assert.ok(estimateTokens(long.messages[0].content) + long.maxTokens < 10000, '한도 안');
  assert.ok(long.messages[0].content.includes('beginning only'));
});

test('질문하기: 원문과 번역을 합친 글이 한도를 넘을 때만 원문만 쓴다', () => {
  const ask = (page) => {
    const chatPages = new Map();
    const { createChat } = load(['createChat', 'estimateTokens', 'tokenCost'], { chats: {}, chatPages, chatRun: 'r', CHAT_PAGE_PREFIX: 'p:', saveLocal: () => {} });
    const chat = createChat({ url: 'u', title: 't', ...page }, { id: 1 }, 'u');
    return [chatPages.get(chat.id), chat.paired].join('|');
  };
  const text = 'Hello\n→ 안녕'.repeat(100);
  assert.strictEqual(ask({ text, paired: true }), `${text}|true`, '한도 없음');
  assert.strictEqual(ask({ text, paired: true, original: 'Hello', limit: 100000 }), `${text}|true`);
  assert.strictEqual(ask({ text, paired: true, original: 'Hello', limit: 10 }), 'Hello|false');
  assert.strictEqual(ask({ text, paired: false }), `${text}|false`);
});

test('질문하기: 원문·번역이 함께 있을 때만 읽는 법을 알려 주고, 선택한 글에는 짝을 붙인다', () => {
  const { buildChatRequest } = chatFns();
  const system = (paired) => {
    const chat = { title: 'T', url: 'u', paired, turns: [chatTurn()] };
    return buildChatRequest(chat, chat.turns[0], 'Hello', 10000, 0).messages[0].content;
  };
  assert.ok(system(true).includes('a line starting with "→"'));
  assert.ok(!system(false).includes('→'));
  const chat = { title: 'T', url: 'u', turns: [chatTurn({ quote: '안녕', pair: 'Hello' })] };
  assert.ok(buildChatRequest(chat, chat.turns[0], '', 10000, 0).messages[1].content.includes('Hello'));
});

test('질문하기: 이전 문답을 함께 보내고, 같은 인용은 한 번만 붙인다', () => {
  const { buildChatRequest } = chatFns();
  const chat = { title: 'T', url: 'u', turns: [
    chatTurn({ question: '하나', quote: 'PASSAGE', answer: '답1' }),
    chatTurn({ question: '실패', state: 'error' }),
    chatTurn({ question: '둘', quote: 'PASSAGE' }),
  ] };
  const { messages } = buildChatRequest(chat, chat.turns[2], '', 10000, 0);
  assert.strictEqual(messages.map((m) => m.role).join(), 'system,user,assistant,user', '답이 없는 질문은 뺀다');
  assert.ok(messages[1].content.includes('PASSAGE'));
  assert.strictEqual(messages[3].content, '둘');
  const tight = buildChatRequest({ ...chat, turns: [chatTurn({ answer: 'x'.repeat(9000) }), chatTurn()] }, chat.turns[2], '', 10000, 0);
  assert.strictEqual(tight.messages.length, 2, '너무 긴 이전 답은 보내지 않는다');
});

test('질문하기: 사진 여러 장을 순서대로 보내고, 못 가져온 것은 뺀다', () => {
  const { buildChatRequest } = chatFns();
  const images = ['a', 'b', 'c'].map((n) => ({ image: n, text: `CAP-${n}`, around: `${'x'.repeat(900)}near-${n}[IMAGE]` }));
  const chat = { title: 'T', url: 'u', turns: [chatTurn({ question: '비교해줘', images, answer: '답' }), chatTurn({ question: '더', images })] };
  const { messages } = buildChatRequest(chat, chat.turns[1], '', 32000, 0, { a: 'data:A', c: 'data:C' });
  const [first, second, text] = messages[1].content;
  assert.strictEqual(`${first.image_url.url} ${second.image_url.url}`, 'data:A data:C');
  assert.ok(/these 2 images[\s\S]*Image 1:\n[^\n]*CAP-a[\s\S]*near-a[\s\S]*Image 2:\n[^\n]*CAP-c[\s\S]*비교해줘/.test(text.text));
  assert.ok(text.text.length < 1200, '주변 글은 가까운 것만');
  assert.strictEqual(messages[3].content, '더', '같은 사진들은 다시 보내지 않는다');
});

test('질문하기: 같은 사진은 한 번만 보내고, 다른 사진이면 새로 보낸다', () => {
  const { buildChatRequest } = chatFns();
  const chat = { title: 'T', url: 'u', turns: [
    chatTurn({ question: '하나', image: 'a.png', quote: 'CAPTION', around: 'AROUND', answer: '답1' }),
    chatTurn({ question: '둘', image: 'a.png', quote: 'CAPTION', answer: '답2' }),
    chatTurn({ question: '셋', image: 'b.png' }),
  ] };
  const { messages } = buildChatRequest(chat, chat.turns[2], '', 10000, 0, { 'a.png': 'data:A', 'b.png': 'data:B' });
  assert.strictEqual(messages[1].content[0].image_url.url, 'data:A');
  assert.ok(/CAPTION[\s\S]*AROUND[\s\S]*하나/.test(messages[1].content[1].text));
  assert.strictEqual(messages[3].content, '둘');
  assert.strictEqual(messages[5].content[0].image_url.url, 'data:B');
});

test('질문하기: 다른 탭의 대화는 보이지 않고, 주변 글은 페이지로 보내지 않는다', () => {
  const chats = {
    a: { id: 'a', tabId: 1, updatedAt: 1, turns: [chatTurn({ around: '재료' })] },
    b: { id: 'b', tabId: 1, updatedAt: 2, turns: [] },
    c: { id: 'c', tabId: 2, updatedAt: 3, turns: [] },
  };
  const { tabChats } = load(['tabChats', 'turnImages'], { chats });
  assert.strictEqual(tabChats(1).map((c) => c.id).join(), 'b,a');
  assert.ok(!JSON.stringify(tabChats(1)).includes('재료'));
});

test('질문하기: Safari를 껐다 켜면 같은 주소를 연 탭이 대화를 돌려받는다', () => {
  let saves = 0;
  const stored = {
    old: { id: 'old', tabId: 5, run: 'r1', at: 'https://a/' },
    now: { id: 'now', tabId: 5, run: 'r2', at: 'https://b/' },
  };
  const { releaseOldTabs } = load(['releaseOldTabs']);
  const chats = releaseOldTabs(stored, 'r2');
  assert.strictEqual(chats.old.tabId, null, '옛 탭 번호를 믿으면 번호가 겹친 남의 탭에 붙는다');
  assert.strictEqual(chats.now.tabId, 5);
  const { claimChats } = load(['claimChats'], { chats, chatRun: 'r2', saveChats: () => { saves++; } });
  claimChats(9, 'https://other/');
  assert.strictEqual(chats.old.tabId, null);
  claimChats(9, 'https://a/');
  assert.strictEqual([chats.old.tabId, chats.old.run, chats.now.tabId].join(), '9,r2,5');
  claimChats(9, 'https://a/next');
  assert.strictEqual(chats.old.at, 'https://a/next', '옮겨 간 주소를 따라간다');
  claimChats(9, 'https://a/next');
  assert.strictEqual(saves, 2, '바뀐 게 없으면 쓰지 않는다');
});

test('팝업 열기: 열지 못하면 페이지가 안내하도록 알린다', () => {
  const run = (openPopup) => {
    let got = null;
    load(['openPopup'], { noteEvent: () => {}, Promise: { resolve: (x) => x }, chrome: { browserAction: { openPopup } } }).openPopup((ok) => { got = ok; });
    return got;
  };
  assert.strictEqual(run(() => ({ then: (ok) => ok() })), true);
  assert.strictEqual(run(() => ({ then: (ok, failed) => failed(new Error('x')) })), false);
  assert.strictEqual(run(undefined), false, '이 기능이 없는 Safari');
});

test('질문하기: 페이지 이동은 대화를 지우지 않고, 탭을 닫을 때만 지운다', () => {
  assert.ok(!extract('cleanupTab').includes('Chat'));
  assert.ok(/onRemoved[^\n]*removeTabChats/.test(src));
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
