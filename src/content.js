/**
 * content.js — 핵심 번역 로직
 *
 * - DOM 탐색: script/style/input/pre/code 등 제외, 가시 텍스트만 추출
 * - 텍스트 배치 결합 → background script가 LLM 서버 API 호출
 * - DOM 주입: textNode.textContent 교체, translatedNodes(WeakSet)에 노드 실체 기록
 * - 원문 ↔ 번역 전환: 양쪽 노드를 보관해 LLM 없이 오감
 * - 단축키와 페이지 버튼(터치 기기): 번역/취소, 원문 ↔ 번역
 * - 자동 번역: 번역을 마친 페이지에서 새로 나타난 글을 화면 근처에 올 때 이어서 번역
 * - 메시지 처리: background ↔ 양방향 통신
 *
 * 메시지 흐름:
 *   background ──chrome.tabs.sendMessage──▶ content script
 *   content script ◀──chrome.tabs.sendMessage── background (setProgress/showProgress/hideProgress)
 */

// ── 상수 ─────────────────────────────────────────────────

const CONFIG = {
  MAX_TEXT_LENGTH: 1500,  // 세그먼트당 최대 글자 수
};

// 제외할 태그 목록
const EXCLUDED_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'PRE', 'CODE',
  'TEXTAREA', 'INPUT', 'BUTTON', 'SELECT', 'IFRAME',
]);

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

// ── 상태 ─────────────────────────────────────────────────

// content script가 실제로 소비하는 설정은 maxSegmentChars(getMaxSegmentChars),
// highlightTranslated(tintTranslated), switchEffect(playSwitch), smoothHeight(changeSmoothly), progressStyle(ensureProgressIndicator), autoTranslate(startAuto), shortcut*(onShortcutKey),
// pageButton(renderPageButton)뿐. 나머지 키는 storage에서 그대로 들어와 보관만 됨
let settings = {
  serverUrl: 'http://localhost:1234',
  model: 'qwen3:8b',
  sourceLang: 'auto',
  highlightTranslated: false,
  highlightColor: '#7f77dd',
  highlightStrength: 'light',
  switchEffect: 'wave',
  smoothHeight: true,
  progressStyle: 'bar',
  autoTranslate: true,
  shortcutTranslate: 'Alt+KeyA',
  shortcutToggle: 'Alt+KeyZ',
  shortcutChat: 'Alt+KeyX',
  pageButton: 'auto',
  selectionTranslate: true,
  chatButton: true,
  chatPresets: ['세 줄로 요약해줘', '쉽게 설명해줘', '핵심 용어를 설명해줘'],
  imageButton: true,
  imagePresets: ['이 사진 설명해줘', '사진 속 글자 번역해줘', '이 도표 해석해줘'],
};

let originalMap = new Map();  // id → { node, originalText }

// 번역된 텍스트 노드 실체 기록 — DOM 속성 대신 JS쪽 WeakSet.
// "기록 단위 = 작업 단위(텍스트 노드)" 원칙: 동적으로 추가된 새 노드는 집합에 없으므로
// 자동으로 번역 대상이 됨 (더보기/무한스크롤/채팅 등). 노드가 GC되면 항목도 함께 소멸.
// 프레임워크가 노드를 갈아끼우면 번역도 원문으로 돌아가므로 재번역되는 게 올바른 동작
let translatedNodes = new WeakSet();
let translationId = 0;        // 고유 ID 접두사

let unitMap = new Map();       // unitId → { nodes, markers, text } (블록 단위 번역)
let unitUndoRecords = [];      // 원문 ↔ 번역 전환 기록 — { parent, originalNodes, insertedNodes, snapshots }

// ── 초기화 ───────────────────────────────────────────────

init();

async function init() {
  await loadSettings();
  setupMessageHandler();
  setupSettingsSync();
  setupShortcuts();
  setupPageButton();
  setupSelectionTranslate();
  setupChat();
  setupImageButton();
  renderProgress();
}

// ── 진행률 표시기 ────────────────────────────────────────
//
// 페이지 맨 아래의 가로 막대. settings.progressStyle이 'none'이면 표시하지 않는다.
//
// **표시 여부와 세션 keepalive는 별개 관심사다.** 'none'이어도 showProgress/hideProgress
// 메시지는 그대로 오고 startSessionKeepalive/stopSessionKeepalive는 계속 돈다 —
// 여기서 두 관심사를 섞으면 표시를 끈 사용자만 iOS에서 background가 죽어 번역이 끊긴다.

const PROGRESS_ID = 'lm-translate-progress';

// 표시기의 진실의 원천. 껐다 켜면 요소를 새로 만들므로 진행 상태를 DOM 밖에 들고 있어야 한다
let progressState = { percent: 0, text: '', visible: false };

function clampPercent(percent) {
  const n = Number(percent);
  if (!isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

// 클래스 이름은 전부 lm- 접두사를 붙인다. **여긴 페이지의 전역 CSS 네임스페이스다** —
// `ring`/`bar`/`visible` 같은 흔한 이름을 쓰면 사이트 CSS가 우리 요소를 그대로 때린다
// (실제로 어떤 사이트의 `.ring` 규칙이 SVG에 파란 배경을 칠해 원 위에 파란 사각형이 떴다).
// 컨테이너 id만 네임스페이스하고 자식 클래스를 안 하면 반쪽짜리 방어다
const PROGRESS_MARKUP = '<div class="lm-bar"></div><span class="lm-added"></span>';

// 표시기 요소를 보장한다 ('none'이면 제거하고 null)
function ensureProgressIndicator() {
  let el = document.getElementById(PROGRESS_ID);
  if (settings.progressStyle === 'none') {
    if (el) el.remove();
    return null;
  }
  if (el || !document.body) return el;
  el = document.createElement('div');
  el.id = PROGRESS_ID;
  el.innerHTML = PROGRESS_MARKUP;
  document.body.appendChild(el);
  return el;
}

// progressState → DOM. 설정 변경·진행률 갱신이 전부 이 하나를 거친다
function renderProgress() {
  const el = ensureProgressIndicator();
  if (!el) return;
  el.classList.toggle('lm-visible', progressState.visible);
  el.title = progressState.text || '';
  const percent = clampPercent(progressState.percent);
  // 0%면 막대 길이가 0이라 아무것도 안 보인다 — 첫 번역이 나올 때까지는 짧은 조각이 오간다
  el.classList.toggle('lm-waiting', progressState.visible && percent === 0);
  el.querySelector('.lm-bar').style.width = `${percent}%`;
}

function hideProgressBar() {
  progressState.visible = false;
  renderProgress();
}

function showProgressBar() {
  progressState = { percent: 0, text: '', visible: true };
  renderProgress();
}

function updateProgressBar(percent, text) {
  progressState.visible = true;
  progressState.percent = clampPercent(percent);
  if (text) progressState.text = text;
  renderProgress();
}

// 번역할 글이 늘어 진행률이 되감기는 이유를 '+6' 배지로 알린다. 떠 있는 동안 더 늘면 합쳐 보여준다
let addedCount = 0;
let addedTimer = null;
function showAdded(count) {
  const el = progressState.visible && ensureProgressIndicator();
  if (!el) return;
  const badge = el.querySelector('.lm-added');
  addedCount += count;
  badge.textContent = `+${addedCount}`;
  badge.classList.add('lm-on');
  clearTimeout(addedTimer);
  addedTimer = setTimeout(() => {
    addedCount = 0;
    badge.classList.remove('lm-on');
  }, 2000);
}

// ── 설정 ─────────────────────────────────────────────────

function loadSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['settings', 'chatEffort', 'chatSize'], (data) => {
      settings = normalizeSettings({ ...settings, ...(data.settings || {}) });
      chatEffort = data.chatEffort || '';
      chatSize = data.chatSize || {};
      resolve();
    });
  });
}

// content script는 페이지 수명 내내 살아있으므로 init의 1회 로드만으로는
// 옵션 페이지에서 바꾼 progressStyle이 다음 페이지 로드 전까지 반영되지 않는다.
// maxSegmentChars는 세션 시작 시점에 읽히므로 이 동기화 없이도 신선하지만,
// 표시기는 이미 화면에 있는 DOM이라 즉시 다시 그려야 한다
function setupSettingsSync() {
  if (!chrome.storage || !chrome.storage.onChanged) return;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.chatEffort) chatEffort = changes.chatEffort.newValue || '';
    if (changes.chatSize) {
      chatSize = changes.chatSize.newValue || {};
      if (chatUi) applyChatSize(chatUi.panel);
    }
    if ((changes.chatEffort || changes.settings) && chatUi) chatUi.dial.show(currentChatEffort());
    if (!changes.settings) return;
    const wasAuto = settings.autoTranslate === true;
    const idleSec = settings.pageButtonIdleSec;
    const tintBefore = tintKey();
    settings = normalizeSettings({ ...settings, ...(changes.settings.newValue || {}) });
    renderProgress();
    renderPageButton();
    if (tintKey() !== tintBefore) retintTranslated();
    if (settings.pageButtonIdleSec !== idleSec) wakePageButton(); // 바꾼 시간으로 다시 센다
    renderChatPresets();
    if (settings.imageButton === false) hideImageButton();
    renderAutoProgress();
    if (settings.selectionTranslate === false) closeSelectionTranslate();
    if (settings.autoTranslate !== true) stopAuto('setting');
    else if (!wasAuto && !manualRunning && hasTranslation()) startAuto(); // 이미 번역해 둔 페이지에서 켰다
  });
}

// 옛 키 승계 전용 순수 함수 — lmStudioUrl → serverUrl (2026-07-26 백엔드 중립 리네임).
// background.js/popup.js/options.js에 같은 형태로 중복 존재 (모듈 시스템 없음)
function normalizeSettings(raw) {
  const s = { ...(raw || {}) };
  if (s.serverUrl === undefined && typeof s.lmStudioUrl === 'string') {
    s.serverUrl = s.lmStudioUrl;
  }
  delete s.lmStudioUrl;
  if (s.progressStyle === 'circle') s.progressStyle = 'bar'; // 없앤 도넛 표시
  return s;
}

// ── 블록 단위 추출: 분류/묶음 (순수 로직 — 판정 주입 가능) ──

// 요소 분류: 'skip'(통째로 제외) | 'inline'(묶음 멤버 후보) | 'container'(재귀)
// computeDisplay(el)는 CSS display 문자열 또는 null(판정 불가 → 태그 목록 폴백)
function classifyElement(el, computeDisplay) {
  // SVG 등 외래 네임스페이스 요소는 tagName이 소문자 — 대문자로 정규화해야 태그 Set에 걸림
  const tag = el.tagName.toUpperCase();
  if (EXCLUDED_CONTAINER_TAGS.has(tag)) return 'skip';
  if (el.getAttribute && el.getAttribute('translate') === 'no') return 'skip';
  const display = computeDisplay ? computeDisplay(el) : null;
  if (display === 'none') return 'skip';
  if (display !== null) {
    return display.indexOf('inline') === 0 ? 'inline' : 'container';
  }
  return INLINE_TAGS.has(tag) ? 'inline' : 'container';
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

// 요소 안의 글이 이미 번역됐는지: 'all' | 'some' | 'none'. 번역할 글자가 없는 글(각주 번호 등)은 세지 않는다.
// 감싼 요소는 두고 안쪽 글만 바꾸므로(peelRun) 요소 자신은 번역 기록에 없을 수 있다.
// 요소에 표시를 남기지 않는 이유: 나중에 같은 요소에 추가된 새 글은 번역해야 한다
function translatedPart(el, isTranslated, hasNew = () => false) {
  let done = false;
  let left = false;
  function walk(node) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (isTranslated(c)) {
        if (hasVisibleText(c)) done = true;
        if (hasNew(c)) left = true;
        continue;
      }
      if (c.nodeType === 3) { if (countAllLetters(c.textContent) > 0) left = true; }
      else if (c.nodeType === 1 && hasVisibleText(c)) walk(c);
    }
  }
  walk(el);
  return !done ? 'none' : left ? 'some' : 'all';
}

// 번역해 넣은 요소 안에 사이트가 나중에 글을 더 붙였거나 고쳤는지 ('더 보기'로 펼친 댓글).
// 번역할 때 안쪽 노드까지 모두 기록하므로(markTranslated) 기록에 없는 글이 새 글이다
function hasNewText(el, wasTranslated, isTranslated, isProtected) {
  if (el.nodeType !== 1 || !wasTranslated(el) || isProtected(el)) return false;
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 3) { if (!isTranslated(c) && countAllLetters(c.textContent) > 0) return true; }
    else if (c.nodeType !== 1 || isProtected(c)) continue;
    else if (isTranslated(c) ? hasNewText(c, wasTranslated, isTranslated, isProtected) : hasVisibleText(c)) return true;
  }
  return false;
}

function markTranslated(node) {
  translatedNodes.add(node);
  for (let c = node.firstChild; c; c = c.nextSibling) markTranslated(c);
}

// 트리를 걸으며 연속된 인라인/텍스트 형제를 묶음(run)으로 수집.
// 컨테이너/skip/번역된 노드는 연속을 끊는다. CSS anonymous box 모델과 같은 규칙.
function collectRuns(root, ctx) {
  const runs = [];
  const hasNew = ctx.hasNewText || (() => false);
  let current = [];
  function flush() {
    if (current.length) { runs.push(current); current = []; }
  }
  function visit(container) {
    for (let child = container.firstChild; child; child = child.nextSibling) {
      if (ctx.isTranslated(child)) {
        flush();
        if (hasNew(child)) visit(child);
        continue;
      }
      if (child.nodeType === 3) { current.push({ kind: 'text', node: child }); continue; }
      if (child.nodeType !== 1) continue; // 주석 등
      const cls = ctx.classify(child);
      if (cls === 'skip') { flush(); continue; }
      if (cls === 'inline') {
        if (ctx.isProtected(child)) { current.push({ kind: 'void', el: child }); continue; }
        const part = translatedPart(child, ctx.isTranslated, hasNew);
        if (part === 'all') { flush(); continue; }
        if (part === 'some' || ctx.hasNonInline(child) || ctx.isOversized(child)) { flush(); visit(child); continue; }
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

// ── 블록 단위 직렬화: 마커 태그 문자열 생성 ──────────────

// HTML 렌더링이 인라인 줄바꿈을 스페이스로 취급하므로 표시 결과와 동치 —
// 번호 라인 포맷의 "텍스트 내 줄바꿈" 파싱 깨짐도 함께 해소
function normalizeWhitespace(s) {
  return s.replace(/\s+/g, ' ');
}

// "보이는 텍스트" 존재 여부 — script/style류 서브트리는 textContent에 잡혀도 화면엔 없음.
// void 강등 판정에 textContent를 쓰면 <faceplate-loader><script>…</script></faceplate-loader>의
// JS 코드가 "내용 있음"으로 오판되어 LLM에 통째로 노출됨 (Reddit 회귀)
function hasVisibleText(node) {
  if (node.nodeType === 3) return node.textContent.trim() !== '';
  if (node.nodeType !== 1) return false;
  if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(node.tagName)) return false; // i: SVG 소문자 tagName 대응
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (hasVisibleText(child)) return true;
  }
  return false;
}

// ── 마커 줄이기: 바꿀 필요 없는 껍데기와 아이콘은 제자리에 둔다 ──

function itemNode(item) {
  return item.kind === 'text' ? item.node : item.el;
}

function childItems(el, isProtected) {
  const items = [];
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 3) items.push({ kind: 'text', node: c });
    else if (c.nodeType === 1) items.push({ kind: isProtected(c) ? 'void' : 'pair', el: c });
  }
  return items;
}

// 각주 번호 [1]
function isFootnoteMark(text) {
  return /^\s*\[[^\[\]]+\]\s*$/.test(text) && countAllLetters(text) === 0;
}

// 글자는 없어도 문장의 일부일 수 있는 것 — 수식, 설명이 있는 그림, 코드, 입력칸
function holdsContent(el, isProtected) {
  const tag = el.tagName.toUpperCase();
  if (tag === 'IMG') return !!(el.getAttribute('alt') || '').trim();
  if (tag === 'SVG') return false;
  if (tag === 'MATH' || tag === 'MJX-CONTAINER' || isProtected(el)) return true;
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 1 && holdsContent(c, isProtected)) return true;
  }
  return false;
}

// 문장 양 끝에 있으면 모델에게 보내지 않고 제자리에 두어도 되는 것 — 공백, 아이콘, 각주 번호.
// 숫자는 남긴다. "3 replies"에서 3을 빼면 번역의 어순이 틀어진다
function isEdgeNoise(item, isProtected) {
  if (item.kind === 'text') return item.node.textContent.trim() === '';
  if (hasVisibleText(item.el)) return !isProtected(item.el) && isFootnoteMark(item.el.textContent);
  return !holdsContent(item.el, isProtected);
}

// 양 끝을 덜어 내고, 글이 한 요소에 다 들어 있으면 그 안으로 들어간다.
// host는 남은 items의 부모 (안으로 들어가지 않았으면 처음 받은 값)
function peelRun(items, host, isProtected) {
  let from = 0;
  let to = items.length;
  while (from < to && isEdgeNoise(items[from], isProtected)) from++;
  while (to > from && isEdgeNoise(items[to - 1], isProtected)) to--;
  const rest = items.slice(from, to);
  if (rest.length === 1 && rest[0].kind === 'pair' && hasVisibleText(rest[0].el)) {
    return peelRun(childItems(rest[0].el, isProtected), rest[0].el, isProtected);
  }
  return { host, items: rest };
}

// run을 LLM용 마커 문자열로 직렬화. 번호는 단위 안 등장 순서.
// markers[n] = { kind, el, host, nodes } — 주입 시 번호로 원본 요소를 찾는 신원 정보.
// 겹겹이 싸인 요소는 마커 하나로 보낸다: el은 통째로 옮길 바깥 요소, host는 글이 바뀌는 안쪽 요소
function serializeRun(run, isProtected) {
  const markers = [];
  function serializeElement(el, kind) {
    const n = markers.length;
    // 숫자를 남기면 h2의 0번이 <h20>이 되어 'h의 20번'으로 읽히고, 맞는 번역도 버리게 된다
    const tag = el.tagName.toLowerCase().replace(/[^a-z-]/g, '');
    if (kind === 'void') {
      markers.push({ kind: 'void', el });
      return '<' + tag + n + '/>';
    }
    // 보이는 텍스트 없는 pair(아이콘 <i>, script만 품은 커스텀 요소 등)는 void로 강등
    // — 빈 태그쌍은 모델이 자주 삼키고, script류 내용은 노출하면 안 됨
    if (!hasVisibleText(el)) {
      markers.push({ kind: 'void', el });
      return '<' + tag + n + '/>';
    }
    const { host, items } = peelRun(childItems(el, isProtected), el, isProtected);
    // 번역할 글자가 없으면 통째로 자리만 표시한다 — 각주 번호, 여러 요소로 쪼개진 숫자(가격 등), 코드만 감싼 링크
    const text = el.textContent;
    const noText = items.every((i) => i.kind === 'void' || !hasVisibleText(itemNode(i)));
    if (noText || (countAllLetters(text) === 0 && (items.length > 1 || isFootnoteMark(text)))) {
      markers.push({ kind: 'void', el });
      return '<' + tag + n + '/>';
    }
    markers.push({ kind: 'pair', el, host, nodes: items.map(itemNode) });
    let inner = '';
    for (const item of items) {
      if (item.kind === 'text') inner += normalizeWhitespace(item.node.textContent);
      else inner += serializeElement(item.el, item.kind);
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

// ── 번역 응답 마커 파싱/검증 ─────────────────────────────

// LLM 응답의 마커 문자열을 트리로 파싱. 문법: <tagN>…</tagN> | <tagN/>
// (ASCII만 사용 — Safari 정규식 CJK 클래스 금지 이슈와 무관)
// 짝 안 맞음/교차 중첩이면 null — 검증 실패로 취급돼 DOM을 건드리지 않게 됨
function parseMarkerString(text) {
  // 태그명에 하이픈 허용 — 커스텀 엘리먼트(<shreddit-async-loader> 등)도 마커로 나가므로
  // 여기서 못 읽으면 완벽한 에코도 invalid로 떨어짐 (Reddit 회귀)
  const re = /<(\/?)([a-z][a-z-]*)([0-9]+)(\/?)>/g;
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
  return text.replace(/<\/?[a-z][a-z-]*[0-9]+\/?>/g, '');
}

// ── 블록 단위 주입 / Undo ────────────────────────────────

// 검증 통과한 마커 트리를 실제 노드 나열로 재조립.
// pair는 원본 요소 실체 재사용(리스너/프레임워크 연결 보존). 스냅샷과 자리(places)는 여기서
// 찍지 않음 — injectUnit이 DOM 변형 전에 전체 마커 요소를 한 번에 미리 찍어둠
// (지연 촬영하면 번역이 원래 중첩과 다르게 재배치할 때 appendChild의 자동
// 재부모교체로 인해 아직 안 찍은 조상 스냅샷이 이미 자식을 잃은 상태로 찍혀버림)
function buildNodesFromTree(children, markers, places, makeTextNode) {
  const out = [];
  for (const c of children) {
    if (c.kind === 'text') { out.push(makeTextNode(c.text)); continue; }
    const el = markers[c.num].el;
    out.push(el);
    if (c.kind === 'void') continue;
    const { host, nodes, anchor } = places[c.num];
    const newChildren = buildNodesFromTree(c.children, markers, places, makeTextNode);
    for (const n of nodes) if (n.parentNode === host) host.removeChild(n);
    for (const nc of newChildren) host.insertBefore(nc, anchor);
  }
  return out;
}

// pair 마커에서 갈아 끼울 노드들과 넣을 자리. 그사이 사이트가 안쪽을 새로 그렸으면 전부 바꾼다
function markerPlace({ kind, host, nodes }) {
  if (kind === 'void') return null;
  if (nodes.some((n) => n.parentNode !== host)) {
    return { host, nodes: Array.prototype.slice.call(host.childNodes), anchor: null };
  }
  return { host, nodes, anchor: nodes[nodes.length - 1].nextSibling };
}

// 단위의 노드들이 아직 한자리에 있으면 그대로. 사이트가 감싼 요소 안을 같은 글로
// 새로 그렸으면 새 노드로 바꿔 준다. 사라졌으면 null
function liveNodes(unit) {
  const first = unit.nodes[0];
  if (first && first.isConnected && unit.nodes.every((n) => n.parentNode === first.parentNode)) return unit.nodes;
  if (!unit.host || !unit.host.isConnected) return null;
  const nodes = peelRun(childItems(unit.host, isProtectedInline), unit.host, isProtectedInline).items.map(itemNode);
  return nodes.length > 0 && siblingsText(nodes) === unit.source ? nodes : null;
}

// 단위 하나를 번역 결과로 교체. plain=true면 검증 없이 마커 벗긴 평문 주입.
// 반환: 'ok' | 'invalid'(검증 실패 — DOM 불변) | 'gone'(노드가 DOM에서 사라짐)
function injectUnit(unit, translated, plain) {
  let newTreeChildren;
  if (plain) {
    newTreeChildren = [{ kind: 'text', text: stripMarkers(translated) }];
  } else {
    const tree = parseMarkerString(translated);
    if (!validateAgainstMarkers(tree, unit.markers)) return 'invalid';
    newTreeChildren = tree.children;
  }
  // 모델에게 보낼 때 뗀 양 끝 공백 — 없으면 제자리에 둔 옆 글자와 붙는다
  if (unit.lead) newTreeChildren.unshift({ kind: 'text', text: ' ' });
  if (unit.tail) newTreeChildren.push({ kind: 'text', text: ' ' });
  const nodes = liveNodes(unit);
  if (!nodes) return 'gone';
  const parent = nodes[0].parentNode;
  const anchor = nodes[nodes.length - 1].nextSibling;
  // DOM 변형 전에 재사용될 마커 요소 전부를 한 번에 스냅샷 — 이후 어떤 재부모교체가
  // 일어나도 각 요소의 "진짜 원본 자식" 기록은 이미 확보돼 있어 순서 무관하게 안전.
  // plain 모드는 마커 요소를 재사용하지 않고(벗겨서 평문 텍스트 노드로만 주입) undo도
  // 원본 노드 실체 복귀만으로 충분하므로 스냅샷 자체가 불필요 — 낭비 방지
  const places = plain ? [] : unit.markers.map(markerPlace);
  const snapshots = places.filter(Boolean).map(({ host }) => ({
    el: host,
    children: Array.prototype.slice.call(host.childNodes),
  }));
  const originalNext = nodes.map((n) => n.nextSibling);
  const texts = []; // 코드·그림처럼 그대로 둔 것은 빼고 실제로 번역한 글만
  const inserted = buildNodesFromTree(newTreeChildren, unit.markers, places, (t) => {
    const node = document.createTextNode(t);
    texts.push(node);
    return node;
  });
  for (const n of nodes) if (n.parentNode === parent) parent.removeChild(n);
  for (const n of inserted) parent.insertBefore(n, anchor);
  for (const n of inserted) markTranslated(n);
  // 원문 그대로 돌아온 글에는 '번역한 글 표시'를 칠하지 않는다
  const plainOf = (s) => stripMarkers(s).replace(/\s+/g, ' ').trim();
  const tinted = plainOf(translated) === plainOf(unit.text) ? [] : texts;
  unit.record = { parent, originalNodes: nodes, originalNext, insertedNodes: inserted, snapshots, unit, texts: tinted };
  unitUndoRecords.push(unit.record);
  unit.translated = translated;
  return 'ok';
}

// 이미 번역된 단위를 새 번역으로 바꾼다. 새 번역이 잘못됐으면 앞의 번역을 그대로 둔다('kept')
function replaceUnit(unit, translated) {
  if (!validateAgainstMarkers(parseMarkerString(translated), unit.markers)) return 'kept';
  const old = unit.record;
  const open = paragraphs.find((p) => p.records.includes(old));
  if (open) closeParagraph(open);
  hideUnitRecord(old);
  unitUndoRecords = unitUndoRecords.filter((r) => r !== old);
  for (const n of old.insertedNodes) translatedNodes.delete(n);
  unit.record = null;
  return injectUnit(unit, translated, false);
}

// 지금 화면에 있는 노드 — 번역된 단위는 번역 쪽이다
function shownNodes(unit) {
  return unit.record && !unit.record.translated && unit.record.insertedNodes.length > 0 ? unit.record.insertedNodes : unit.nodes;
}

// 방금 바뀐 글을 서서히 나타나게 한다. Web Animations라 페이지의 style·class를 건드리지 않는다
function fadeInUnit({ parent, insertedNodes }) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  // 글자는 직접 움직일 수 없어 감싼 요소를 쓴다. 다른 글도 든 요소면 바뀐 요소만
  const alone = Array.from(parent.childNodes).every((n) => insertedNodes.includes(n) || !n.textContent.trim());
  const targets = alone ? [parent] : insertedNodes.filter((n) => n.nodeType === 1);
  for (const el of targets) {
    if (el.animate) el.animate([{ opacity: 0.1, offset: 0 }], { duration: 450, easing: 'ease-out' });
  }
}

// ── 원문 ↔ 번역 전환 (단위 하나) ─────────────────────────
// 양쪽 노드 실체를 모두 기록에 들고 있어 LLM 없이 오갈 수 있다

function siblingsText(nodes) {
  return nodes.map((n) => n.textContent).join('\u0000');
}

// 전부 비운 뒤에 채운다 — 원문과 번역의 중첩 순서가 뒤바뀐 경우 하나씩 처리하면
// 아직 자기 조상을 품고 있는 요소를 넣으려다 실패한다
function setChildrenOf(snapshots) {
  for (const s of snapshots) while (s.el.firstChild) s.el.removeChild(s.el.firstChild);
  for (const s of snapshots) for (const c of s.children) s.el.appendChild(c);
}

// 번역 → 원문. 사이트가 번역 노드를 이미 치웠으면 건드리지 않는다
function hideUnitRecord(r) {
  if (r.translated) return; // 이미 원문. 재사용 요소는 양쪽 목록에 다 있어 아래 검사로는 못 거른다
  const alive = r.insertedNodes.filter((n) => n.parentNode === r.parent);
  if (alive.length === 0) return;
  let next = alive[alive.length - 1].nextSibling;
  r.translated = r.snapshots.map((s) => ({ el: s.el, children: Array.prototype.slice.call(s.el.childNodes) }));
  for (const n of alive) r.parent.removeChild(n);
  // 번역한 뒤 사이트가 덧붙인 글은 원문에도 있어야 한다
  setChildrenOf(r.snapshots.map((s, i) => ({
    el: s.el,
    children: s.children.concat(r.translated[i].children.filter((c) => !translatedNodes.has(c) && !s.children.includes(c))),
  })));
  // 뒤에서부터 원래 이웃 앞에 — 글 사이에 낀 주석(사이트 프레임워크의 자리 표시)과의 순서를 지킨다
  for (let i = r.originalNodes.length - 1; i >= 0; i--) {
    const neighbor = r.originalNext[i];
    next = r.parent.insertBefore(r.originalNodes[i], neighbor && neighbor.parentNode === r.parent ? neighbor : next);
  }
  r.originalText = siblingsText(r.originalNodes);
}

// 원문 → 번역. 그사이 사이트가 원문을 바꿨으면 낡은 번역으로 덮지 않고 false
function showUnitRecord(r) {
  if (!r.translated) return true; // 숨긴 적 없음
  const translated = r.translated;
  r.translated = null;
  if (r.originalNodes.some((n) => n.parentNode !== r.parent) || siblingsText(r.originalNodes) !== r.originalText) {
    for (const n of r.insertedNodes) translatedNodes.delete(n); // 다시 번역할 수 있는 글로
    return false;
  }
  const anchor = r.originalNodes[r.originalNodes.length - 1].nextSibling;
  for (const n of r.originalNodes) r.parent.removeChild(n);
  setChildrenOf(translated);
  for (const n of r.insertedNodes) r.parent.insertBefore(n, anchor);
  return true;
}

// ── 블록 단위 추출: 브라우저 통합 ────────────────────────

// background.js의 effectiveMaxSegmentChars와 동일 규칙을 유지해야 함
// (절단 한도 = 패킹 예산 불변식) — 한쪽을 수정하면 반드시 다른 쪽도 함께 수정할 것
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

function isProtectedInline(el) {
  return PROTECTED_INLINE_TAGS.has(el.tagName.toUpperCase());
}

// 인자 없이 부르면 페이지 전체(수동 번역). 자동 번역은 바뀐 블록과 추가 제외 조건을 넘긴다
function extractUnits(root = document.body, options = {}) {
  const maxLen = getMaxSegmentChars();
  const classify = options.classify || ((el) => classifyElement(el, computeDisplayReal));
  const isSeen = options.isSeen || (() => false);
  const ctx = {
    classify,
    isProtected: isProtectedInline,
    hasNonInline: (el) => hasNonInlineContent(el, classify),
    isOversized: (el) => measureItem({ kind: 'pair', el }) > maxLen,
    isTranslated: (node) => translatedNodes.has(node) || isSeen(node),
    hasNewText: (node) => hasNewText(node, (n) => translatedNodes.has(n), ctx.isTranslated, isProtectedInline),
  };
  const units = [];
  const runs = collectRuns(root, ctx);
  for (const run of runs) {
    const prepared = splitOversizedTextItems(run, maxLen, (node, len) => splitDomTextNode(node, len));
    for (const piece of cutRun(prepared, maxLen, measureItem)) {
      const { host, items } = peelRun(piece, null, ctx.isProtected);
      const { text, markers } = serializeRun(items, ctx.isProtected);
      const trimmed = text.trim();
      const plain = stripMarkers(trimmed).trim();
      if (!trimmed || plain === '') continue; // 공백/마커뿐인 조각 제외
      // 글자 없는 조각(•, 숫자뿐)과 이미 한국어인 조각 제외 — 후자는 WeakSet(노드 실체)이 못 잡는
      // 두 경우를 받아냄: 사이트가 노드를 복제해 기번역 텍스트가 새 노드로 재등장 / 처음부터 한국어인 UI 문자열
      if (shouldSkipUnit(plain)) continue;
      const id = `unit_${translationId}_${Math.random().toString(36).slice(2, 8)}`;
      const nodes = items.map(itemNode);
      unitMap.set(id, {
        id,
        nodes,
        markers,
        text: trimmed,
        lead: /^\s/.test(text),
        tail: /\s$/.test(text),
        host, // 감싼 요소 안으로 들어갔을 때만
        source: siblingsText(nodes),
        block: itemNode(piece[0]).parentElement, // 글이 속한 블록 — nodes의 부모는 안쪽 요소일 수 있다
      });
      units.push({ id, text: trimmed });
    }
  }
  translationId++;
  return units;
}

// ── 읽는 순서 ────────────────────────────────────────────

const ASIDE_SELECTOR = 'nav, aside, footer, [role="navigation"], [role="complementary"], [role="contentinfo"]';

// 보이는 본문 → 보이는 메뉴 → 아래 본문 → 위 본문 → 안 보이는 메뉴 → 접혀 있는 글
function readingRank(box, view, isAside) {
  if (!box || (box.width === 0 && box.height === 0)) return 5;
  const visible = box.bottom > 0 && box.top < view.height && box.right > 0 && box.left < view.width;
  if (visible) return isAside ? 1 : 0;
  if (isAside) return 4;
  return box.bottom <= 0 ? 3 : 2;
}

function unitBox(unit) {
  const nodes = shownNodes(unit);
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  if (!first.isConnected || first.parentNode !== last.parentNode) return null;
  const range = document.createRange();
  range.setStartBefore(first);
  range.setEndAfter(last);
  return range.getBoundingClientRect();
}

function inReadingOrder(ids) {
  const view = { width: window.innerWidth, height: window.innerHeight };
  const ranked = ids.map((id, index) => {
    const unit = unitMap.get(id);
    const parent = shownNodes(unit)[0].parentElement;
    return { id, index, rank: readingRank(unitBox(unit), view, !!(parent && parent.closest(ASIDE_SELECTOR))) };
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.index - b.index).map((r) => r.id);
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
      originalMap.set(id, { node, unit, originalText: text, originalFull: node.textContent });
      return;
    }
    if (node.nodeType !== 1) return;
    if (EXCLUDED_CONTAINER_TAGS.has(node.tagName.toUpperCase()) || PROTECTED_INLINE_TAGS.has(node.tagName.toUpperCase())) return;
    for (let c = node.firstChild; c; c = c.nextSibling) visit(c);
  }
  for (const n of unit.nodes) visit(n);
  return segs;
}

// ── 언어 감지 ────────────────────────────────────────────

function detectLanguage(text) {
  // 1. <html lang=""> 체크
  const htmlLang = document.documentElement.getAttribute('lang');
  if (htmlLang && htmlLang !== 'auto') {
    return htmlLang.toLowerCase().split('-')[0];
  }

  // 2. <meta http-equiv="Content-Language"> 체크
  const metaLang = document.querySelector('meta[http-equiv="Content-Language"]');
  if (metaLang) {
    return (metaLang.getAttribute('content') || '').toLowerCase().split('-')[0];
  }

  // 3. 휴리스틱: 텍스트 분석
  if (!text || text.length < 10) return 'en';

  const koRatio = countUnicodeRange(text, 0xAC00, 0xD7A3) / text.length;
  const jaKanaRatio = (countUnicodeRange(text, 0x3040, 0x309F) +
                       countUnicodeRange(text, 0x30A0, 0x30FF)) / text.length;
  const cjkRatio = (countUnicodeRange(text, 0x4E00, 0x9FFF) +
                    countUnicodeRange(text, 0x3400, 0x4DBF)) / text.length;
  const cyrillicRatio = countUnicodeRange(text, 0x0400, 0x04FF) / text.length;
  const latinRatio = countLatinLetters(text) / countAllLetters(text);

  if (koRatio > 0.15) return 'ko';
  if (jaKanaRatio > 0.1) return 'ja';
  if (cjkRatio > 0.2 && jaKanaRatio < 0.05) return 'zh';
  if (cyrillicRatio > 0.1) return 'ru';

  if (latinRatio > 0.5) return 'en';

  return 'en';
}

// 유닛이 이미 타깃 언어(한국어)인지 판정 — 마커 벗긴 평문 기준으로 호출할 것.
// 글자(라틴+한글+가나+한자+키릴) 중 한글 비율 30% 이상이면 한국어로 간주.
// detectLanguage의 10자 미만 가드를 안 두는 이유: 한글은 한국어 전용 문자라 짧아도 신호가 명확하고,
// 오판 비용도 비대칭 (잘못 스킵 = 그 조각 원문 유지, 잘못 통과 = ko→ko 토큰 낭비)
function isAlreadyKorean(text) {
  const letters = countAllLetters(text);
  if (letters === 0) return false;
  const hangul = countUnicodeRange(text, 0xAC00, 0xD7A3);
  return hangul / letters >= 0.3;
}

// 번역 요청에서 제외할 조각인지 — 규칙 3개의 합성:
// 1) 번역할 글자 자체가 없음 (•, 숫자/기호/이모지뿐 — 모델이 에코만 하거나 마커를 깨는 소음원)
// 2) 이미 타깃 언어(한국어)
// 3) 유닛 전체가 비번역 형식 (kiss-translator BUILTIN_SKIP_PATTERNS에서 선별 이식)
//    — 전부 ^...$ 앵커드: 문장 속에 URL 등이 섞인 경우는 절대 매치되지 않음
function shouldSkipUnit(text) {
  if (countAllLetters(text) === 0) return true;
  if (isAlreadyKorean(text)) return true;
  const patterns = [
    /^(?:https?:\/\/|www\.)\S+$/i,                      // URL만 있는 유닛 (링크 텍스트가 URL 그대로)
    /^(?:url\()?data:\S+\)?$/i,                         // data: URI (base64 폰트/이미지)
    /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/, // 이메일
    /^@[\w.-]+$/,                                       // @사용자명
    /^[$\u00A2-\u00A5\u20A0-\u20CF]?\s?-?\d{1,3}(?:[.,]\d{3})*(?:[.,]\d+)?\s?(?:px|%|em|rem|pt|vw|vh|deg|s|ms)?$/, // 숫자(+단위·통화)
    /^\d{1,2}:\d{2}(:\d{2})?$/,                         // 시간 (12:30)
  ];
  return patterns.some((re) => re.test(text));
}

function countUnicodeRange(text, start, end) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= start && code <= end) count++;
  }
  return count;
}

function countLatinLetters(text) {
  return (text.match(/[a-zA-Z]/g) || []).length;
}

function countAllLetters(text) {
  // ASCII + Latin-1 + Cyrillic + CJK + Hangul → countUnicodeRange로 정확히 계산
  // regex에서 CJK/Hangul 범위를 쓰면 Safari가 Invalid regular expression를 뱉음
  const ascii = (text.match(/[a-zA-Z]/g) || []).length;
  const ko = countUnicodeRange(text, 0xAC00, 0xD7A3) +
             countUnicodeRange(text, 0x1100, 0x11FF) +  // 초성/중성/종성
             countUnicodeRange(text, 0x3130, 0x318F);  // 호환 자모
  const ja = countUnicodeRange(text, 0x3040, 0x309F) +  // 히라가나
             countUnicodeRange(text, 0x30A0, 0x30FF);  // 가타가나
  const zh = countUnicodeRange(text, 0x4E00, 0x9FFF) +
             countUnicodeRange(text, 0x3400, 0x4DBF);  // 확장 A
  const ru = countUnicodeRange(text, 0x0400, 0x04FF);  // 시릴리크
  return ascii + ko + ja + zh + ru;
}

// ── DOM 탐색 / 텍스트 추출 ───────────────────────────────

function extractTextNodes() {
  const nodes = [];
  const walker = document.createTreeWalker(
    document.body,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode: (node) => {
        const parent = node.parentElement;
        if (!parent) {
          console.log(`[LM Translate] REJECT: no parent — "${node.textContent.trim().slice(0, 50)}"`);
          return NodeFilter.FILTER_REJECT;
        }

        // 제외 태그
        if (EXCLUDED_TAGS.has(parent.tagName.toUpperCase())) {
          console.log(`[LM Translate] REJECT: excluded tag <${parent.tagName}> — "${node.textContent.trim().slice(0, 50)}"`);
          return NodeFilter.FILTER_REJECT;
        }

        // 이미 번역된 노드 스킵 (노드 실체 기준 — 새로 추가된 노드는 자동으로 대상에 포함)
        if (isAlreadyTranslated(node)) {
          console.log(`[LM Translate] REJECT: already translated — "${node.textContent.trim().slice(0, 50)}"`);
          return NodeFilter.FILTER_REJECT;
        }

        // translate="no" 속성
        const el = parent.closest('[translate="no"]');
        if (el) {
          console.log(`[LM Translate] REJECT: parent has translate="no" — "${node.textContent.trim().slice(0, 50)}"`);
          return NodeFilter.FILTER_REJECT;
        }

        // 가시성 체크
        const style = window.getComputedStyle(parent);
        if (style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.opacity === '0') {
          console.log(`[LM Translate] REJECT: invisible (display=${style.display}, vis=${style.visibility}, op=${style.opacity}) — "${node.textContent.trim().slice(0, 50)}"`);
          return NodeFilter.FILTER_REJECT;
        }

        // 텍스트가 공백만 아니면 추가
        const text = node.textContent.trim();
        if (text.length > 0) {
          console.log(`[LM Translate] ACCEPT: "${text.slice(0, 60)}"`);
          return NodeFilter.FILTER_ACCEPT;
        }
        console.log(`[LM Translate] REJECT: empty/whitespace only — "${node.textContent.trim().slice(0, 30)}"`);
        return NodeFilter.FILTER_REJECT;
      }
    }
  );

  while (walker.nextNode()) {
    const node = walker.currentNode;
    const text = node.textContent.trim();

    // 너무 긴 텍스트는 잘라서 배치 — 조각들은 같은 노드를 참조하므로
    // 주입 시 injectTranslations가 노드 단위로 모아 한 번에 재조립한다
    if (text.length > CONFIG.MAX_TEXT_LENGTH) {
      const parts = splitLongText(text);
      parts.forEach((part, partIndex) => {
        if (/^\s*$/.test(part)) return; // 공백/줄바꿈 조각은 번역 대상 아님 (재조립 시 원문 유지)
        nodes.push({
          id: `trans_${translationId}_${Math.random().toString(36).slice(2, 8)}`,
          text: part,
          node: node,
          parts: parts,
          partIndex: partIndex,
          originalFull: text,
        });
      });
    } else {
      nodes.push({
        id: `trans_${translationId}_${Math.random().toString(36).slice(2, 8)}`,
        text: text,
        node: node,
      });
    }
  }

  // 원본 저장 (분할 노드는 parts/partIndex/originalFull 포함 — 재조립·Undo용)
  nodes.forEach(({ id, text, node, parts, partIndex, originalFull }) => {
    originalMap.set(id, { node, originalText: text, parts, partIndex, originalFull });
  });

  return nodes;
}

function splitLongText(text, maxLenOverride) {
  const parts = [];
  const maxLen = maxLenOverride || CONFIG.MAX_TEXT_LENGTH;
  const paragraphs = text.split(/(\n+)/);
  let current = '';

  for (const p of paragraphs) {
    if (/^\n+$/.test(p)) {
      if (current) {
        parts.push(current);
        current = '';
      }
      parts.push(p);
    } else if (current.length + p.length <= maxLen) {
      current += p;
    } else {
      if (current) parts.push(current);
      current = p;
      while (current.length > maxLen) {
        const cut = current.lastIndexOf(' ', maxLen);
        if (cut === -1) {
          parts.push(current.slice(0, maxLen));
          current = current.slice(maxLen);
        } else {
          // 공백을 조각 끝에 포함 — parts.join('') === 원문이어야 재조립이 무손실
          parts.push(current.slice(0, cut + 1));
          current = current.slice(cut + 1);
        }
      }
    }
  }
  if (current) parts.push(current);
  return parts;
}

// 번역은 앞뒤 공백을 떼고 요청하므로, 원문에 있던 공백을 되돌려야 옆의 링크·굵은 글씨와 붙지 않는다
function keepEdgeSpaces(original, translated) {
  return original.match(/^\s*/)[0] + translated.trim() + original.match(/\s*$/)[0];
}

// ── DOM 주입 ─────────────────────────────────────────────

function injectTranslations(translations) {
  console.log(`[LM Translate] injectTranslations START: ${translations.length} translations, originalMap has ${originalMap.size} entries`);
  console.log('---');

  let injected = 0, notFound = 0, disconnected = 0;

  // 분할 노드(여러 조각이 같은 노드를 참조)는 조각별로 바로 쓰면 서로 덮어씀 —
  // 노드 단위로 모았다가 아래에서 한 번만 재조립해서 기록
  const pendingSplits = new Map(); // node → { parts, translated: [], firstId }

  translations.forEach(({ id, translation }) => {
    const entry = originalMap.get(id);
    if (!entry) {
      notFound++;
      console.warn(`[LM Translate] NOT FOUND — ${id}`);
      return;
    }

    const { node } = entry;

    // textNode가 아직 DOM에 있는지 확인 (SPA에서 제거될 수 있음)
    if (!node.isConnected) {
      disconnected++;
      console.warn(`[LM Translate] DISCONNECTED — ${id}, type=${node.nodeType}`);
      return;
    }

    if (entry.parts) {
      let pending = pendingSplits.get(node);
      if (!pending) {
        pending = { parts: entry.parts, translated: [], firstId: id };
        pendingSplits.set(node, pending);
      }
      pending.translated[entry.partIndex] = translation;
      return;
    }

    try {
      node.textContent = keepEdgeSpaces(node.textContent, translation);
      translatedNodes.add(node);
      injected++;
    } catch (err) {
      console.error(`[LM Translate] INJECT FAILED — ${id}, nodeType=${node.nodeType}, text="${(node.textContent||'').slice(0,30)}", error=${err.message}`);
    }
  });

  pendingSplits.forEach((pending, node) => {
    try {
      node.textContent = keepEdgeSpaces(node.textContent, reassembleParts(pending.parts, pending.translated));
      translatedNodes.add(node);
      injected++;
    } catch (err) {
      console.error(`[LM Translate] INJECT FAILED (split) — ${pending.firstId}, error=${err.message}`);
    }
  });

  console.log(`[LM Translate] injectTranslations END: ${injected} injected, ${notFound} notFound, ${disconnected} disconnected`);
  console.log('---');
}

// TreeWalker 필터의 재번역 방지 체크 — WeakSet 멤버십 조회
function isAlreadyTranslated(node) {
  return translatedNodes.has(node);
}

// 분할 조각 재조립: 번역이 도착한 조각은 번역으로, 나머지(공백 조각 포함)는 원문 유지.
// 파싱 단계에서 번역이 trim되므로, 원문 조각 끝의 공백(단어/문단 구분자)을 번역 뒤에 복원
function reassembleParts(originalParts, translatedParts) {
  let out = '';
  for (let i = 0; i < originalParts.length; i++) {
    const orig = originalParts[i];
    const t = translatedParts[i];
    if (t === undefined) {
      out += orig;
      continue;
    }
    const trail = orig.match(/\s+$/);
    out += trail ? t + trail[0] : t;
  }
  return out;
}

// ── 원문 ↔ 번역 전환 (페이지 전체) ───────────────────────

let showingOriginal = false;
let manualRunning = false; // 수동 번역 중 (showProgress ~ hideProgress)
let manualRoute = null; // 수동 번역을 시작한 주소 — 번역하는 사이 다른 페이지로 옮길 수 있다
let unfinishedRoute = null; // 취소·실패로 끝난 번역이 있으면 그때의 주소

function hasTranslation() {
  if (unitUndoRecords.some((r) => r.parent.isConnected)) return true;
  for (const { node } of originalMap.values()) {
    if (node.isConnected && translatedNodes.has(node)) return true;
  }
  return false;
}

function viewState() {
  return { hasTranslation: hasTranslation(), showingOriginal };
}

// ── 번역한 글 표시 (settings.highlightTranslated) ──
// 옅은 배경. 페이지의 요소나 스타일을 바꾸지 않도록 CSS Highlight로 칠하고, 밝은 글자 위에는 더 진한 쪽을 쓴다

function tintTranslated(nodes) {
  if (settings.highlightTranslated !== true || showingOriginal || !canUnderline()) return;
  for (const node of nodes) {
    if (!node.isConnected || !node.data.trim()) continue;
    const name = isLightColor(getComputedStyle(node.parentNode).color) ? 'lm-translated-dark' : 'lm-translated';
    if (!CSS.highlights.has(name)) {
      applyTintColor();
      const highlight = new Highlight();
      highlight.priority = -1; // 선택 번역의 밑줄이 위에 온다
      CSS.highlights.set(name, highlight);
    }
    // 살아 있는 Range는 수천 개가 쌓이면 페이지가 바뀔 때마다 느려진다
    CSS.highlights.get(name).add(new StaticRange({ startContainer: node, startOffset: 0, endContainer: node, endOffset: node.length }));
  }
}

// options.js에 같은 함수가 중복 존재 (모듈 시스템 없음)
function highlightTint(color, strength, dark) {
  const [, hex] = /^#([0-9a-f]{6})$/i.exec(color) || ['', '7f77dd'];
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const alpha = { medium: [0.2, 0.28], strong: [0.35, 0.45] }[strength] || [0.1, 0.16];
  return `rgba(${r}, ${g}, ${b}, ${alpha[dark ? 1 : 0]})`;
}

function tintKey() {
  return [settings.highlightTranslated === true, settings.highlightColor, settings.highlightStrength].join();
}

// ::highlight()는 요소의 스타일로 색을 줄 수 없어 스타일시트를 붙인다. <style>과 달리 페이지의 CSP에 막히지 않는다
let tintSheet = null;
function applyTintColor() {
  const rule = (name, dark) => `::highlight(${name}) { background-color: ${highlightTint(settings.highlightColor, settings.highlightStrength, dark)}; }`;
  try {
    if (!tintSheet) tintSheet = new CSSStyleSheet();
    tintSheet.replaceSync(rule('lm-translated', false) + rule('lm-translated-dark', true));
    if (!Array.from(document.adoptedStyleSheets).includes(tintSheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, tintSheet];
  } catch (err) {
    console.warn(`[LM Translate] 배경색을 바꾸지 못해 기본색으로 보여줍니다: ${err.message}`);
  }
}

function isLightColor(color) {
  const [r, g, b] = (color.match(/^rgba?\(([^)]*)/) || ['', ''])[1].split(/[ ,/]+/).map(Number);
  return r * 0.299 + g * 0.587 + b * 0.114 > 140;
}

function retintTranslated() {
  if (!canUnderline()) return;
  CSS.highlights.delete('lm-translated');
  CSS.highlights.delete('lm-translated-dark');
  if (settings.highlightTranslated !== true || showingOriginal) return;
  for (const r of unitUndoRecords) tintTranslated(r.texts);
  tintTranslated(Array.from(originalMap.values())
    .filter(({ node, originalFull }) => translatedNodes.has(node) && node.data !== originalFull)
    .map(({ node }) => node));
}

// 원문 ↔ 번역 화면을 바꾸는 유일한 길 — 효과·높이·스크롤·배경색이 모두 여기 있다.
// showOriginal/showTranslation을 직접 부르면 그 길에서만 효과가 빠진다 (테스트가 막는다).
// 효과를 넣으면 화면은 한 박자 뒤에 바뀐다 — 바뀐 뒤의 상태가 필요하면 done이나 afterSwitch에서 읽을 것
let switching = null; // 바뀌길 기다리는 중 {original, done}

function switchView(original, done) {
  if (switching) switching.original = original; // 아직 안 바뀌었으면 갈 곳만 고친다
  if (switching || showingOriginal === original) { afterSwitch(done || (() => {})); return; }
  const going = { original, done: done ? [done] : [] };
  switching = going;
  playSwitch(() => {
    switching = null;
    if (showingOriginal !== going.original && (showingOriginal || hasTranslation())) {
      changeSmoothly(unitUndoRecords.map((r) => r.unit), () => {
        if (going.original) showOriginal();
        else showTranslation();
      }, keepScrollPosition);
      retintTranslated();
      // 끊긴 번역을 잇거나, 껐던 자동 번역을 켠다. 수동 번역이 시작되면서 돌아온 것이면 그 번역이 다 맡는다
      if (!showingOriginal && !manualRunning && !continueManual()) resumeAuto();
      renderPageButton();
    }
    going.done.forEach((run) => run());
  });
}

function afterSwitch(run) {
  if (switching) switching.done.push(run);
  else run();
}

function toggleView(done) {
  if (manualRunning || !hasTranslation()) { if (done) done(); return; }
  switchView(!(switching ? switching.original : showingOriginal), done);
}

// ── 문단 하나만 원문 보기 ────────────────────────────────
//
// 번역된 문단을 ⌥+클릭하면(터치 기기는 글을 선택하고 '문단 원문') 그 문단만 원문으로 바꾼다. 원문을 보는 동안에만
// 문단 끝에 '번역으로 · 다시 번역'이 붙는다. 기록은 페이지 전체의 원문 ↔ 번역 전환과 같은 것을 쓴다.
// 원문 노드를 translatedNodes에 넣어 두지 않으면(marks) 자동 번역이 새로 나타난 글로 보고 번역한다.

let paragraphs = []; // 원문으로 보는 문단 { block, records, marks, bar, job, error }

function setupParagraphs() {
  window.addEventListener('click', (e) => {
    if (!e.isTrusted || !e.altKey || e.button !== 0 || !e.target.closest) return;
    if (isOwnSelectionUi(e.target) || isTypingTarget(e.target)) return;
    if (e.target.closest('a, button, input, textarea, select, label, summary')) return; // 링크의 ⌥+클릭은 Safari의 내려받기
    if (pressStart && Math.hypot(e.clientX - pressStart.x, e.clientY - pressStart.y) >= 10) return; // 끌어서 선택함
    const open = paragraphs.find((p) => p.block.contains(e.target));
    const block = open ? null : translatedBlockAt(e.target, e);
    if (!open && !block) return;
    e.preventDefault();
    e.stopPropagation();
    if (open) switchParagraph(open);
    else openParagraph(block);
  }, true);
}

// 누른 글이 속한 번역된 문단. 실제로 그 문단의 글 위여야 한다 — 큰 상자의 빈 곳을 누른 것일 수 있다
function translatedBlockAt(node, point) {
  if (showingOriginal) return null;
  const shown = unitUndoRecords.filter((r) => !r.translated && r.insertedNodes.some((n) => n.isConnected));
  for (let el = node; el; el = el.parentElement) {
    const mine = shown.filter((r) => r.unit.block === el);
    if (mine.length > 0) return mine.some((r) => isInRecord(r, point)) ? el : null;
  }
  return null;
}

function isInRecord(record, { clientX, clientY }) {
  const box = recordBox(record);
  return clientX >= box.left && clientX <= box.right && clientY >= box.top && clientY <= box.bottom;
}

function recordBox({ insertedNodes }) {
  const nodes = insertedNodes.filter((n) => n.isConnected);
  const range = document.createRange();
  range.setStartBefore(nodes[0]);
  range.setEndAfter(nodes[nodes.length - 1]);
  return range.getBoundingClientRect();
}

// 선택이 걸친 번역된 문단들
function translatedBlocksIn(range) {
  if (showingOriginal) return [];
  const blocks = new Set();
  for (const r of unitUndoRecords) {
    if (!r.translated && r.insertedNodes.some((n) => n.isConnected && isNodeSelected(range, n))) blocks.add(r.unit.block);
  }
  return Array.from(blocks);
}

// 끝이 다음 문단의 첫머리에 닿기만 한 것은 선택한 것이 아니다
function isNodeSelected(range, node) {
  if (!range.intersectsNode(node)) return false;
  const { startContainer, startOffset, endContainer, endOffset } = range;
  if (endOffset === 0 && node.contains(endContainer) && !node.contains(startContainer)) return false;
  return !(startContainer.nodeType === 3 && startOffset === startContainer.length
    && node.contains(startContainer) && !node.contains(endContainer));
}

function openSelectedParagraphs(blocks) {
  removeSelectionButton();
  window.getSelection().removeAllRanges();
  blocks.forEach(openParagraph);
}

// 글을 선택한 동안 '문단 원문'을 누르면 어디까지 바뀌는지 보여준다. 페이지의 요소는 건드리지 않고 위에 얹는다
function showParagraphScopes(blocks) {
  const old = Array.from(document.querySelectorAll('.lm-paragraph-scope:not(.lm-leaving)'));
  blocks.forEach((block) => {
    const boxes = unitUndoRecords.filter((r) => r.unit.block === block && !r.translated && r.insertedNodes.some((n) => n.isConnected)).map(recordBox);
    if (boxes.length === 0) return;
    const [left, top] = [Math.min(...boxes.map((b) => b.left)), Math.min(...boxes.map((b) => b.top))];
    const el = old.shift() || makeSelectionUi('div', 'lm-paragraph-scope');
    if (!el.isConnected) document.body.appendChild(el);
    el.style.width = `${Math.max(...boxes.map((b) => b.right)) - left + 12}px`;
    el.style.height = `${Math.max(...boxes.map((b) => b.bottom)) - top + 6}px`;
    moveTo(el, left - 8, top - 3);
  });
  old.forEach(fadeOut);
}

function openParagraph(block) {
  const records = unitUndoRecords.filter((r) => r.unit.block === block && !r.translated && r.insertedNodes.some((n) => n.isConnected));
  if (records.length === 0) return;
  const p = { block, records, marks: [], bar: null, job: null, error: '' };
  withoutObserving(() => changeSmoothly(records.map((r) => r.unit), () => {
    for (let i = records.length - 1; i >= 0; i--) hideUnitRecord(records[i]);
    for (const r of records) r.originalNodes.forEach((n) => markOriginal(n, p.marks));
    paragraphs.push(p);
    renderParagraphBar(p);
    for (const r of records) fadeInUnit({ parent: r.parent, insertedNodes: r.originalNodes });
  }));
  paintParagraphs();
  retintTranslated();
}

function markOriginal(node, marks) {
  if (!translatedNodes.has(node)) { translatedNodes.add(node); marks.push(node); }
  for (let c = node.firstChild; c; c = c.nextSibling) markOriginal(c, marks);
}

// 사용자가 번역으로 되돌림
function switchParagraph(p) {
  withoutObserving(() => changeSmoothly(p.records.map((r) => r.unit), () => {
    closeParagraph(p);
    for (const r of p.records) fadeInUnit(r);
  }));
  retintTranslated();
}

// show가 false면 표시만 걷는다 — 페이지 전체를 원문으로 보거나 다른 페이지로 갈 때
function closeParagraph(p, show = true) {
  cancelParagraph(p);
  paragraphs = paragraphs.filter((x) => x !== p);
  for (const n of p.marks) translatedNodes.delete(n);
  p.bar.remove();
  if (show) showRecords(p.records);
  paintParagraphs();
}

function cancelParagraph(p) {
  const { job } = p;
  p.job = null;
  if (!job) return;
  stopJobPing(job);
  if (job.state === 'waiting') sendToBackground({ action: 'cancel-text', requestId: job.id });
}

function paintParagraphs() {
  if (!canUnderline()) return;
  const texts = paragraphs.flatMap((p) => p.marks).filter((n) => n.nodeType === 3 && n.isConnected && n.data.trim());
  if (texts.length === 0) { CSS.highlights.delete('lm-original'); return; }
  CSS.highlights.set('lm-original', new Highlight(...texts.map((n) => new StaticRange({
    startContainer: n, startOffset: 0, endContainer: n, endOffset: n.length,
  }))));
}

function renderParagraphBar(p) {
  if (!p.bar) {
    p.bar = makeSelectionUi('span', 'lm-paragraph-bar');
    p.bar.addEventListener('click', (e) => e.preventDefault(), true); // 문단이 링크 안에 있어도 이동하지 않게
    const { display, webkitLineClamp } = getComputedStyle(p.block);
    // 나란히 놓는 상자나 줄 수를 제한한 글 안에 넣으면 배치가 틀어지거나 잘린다
    if (/flex|grid|-webkit-box/.test(display) || (webkitLineClamp && webkitLineClamp !== 'none')) p.block.after(p.bar);
    else p.block.append(p.bar);
  }
  const waiting = !!p.job;
  p.bar.textContent = '';
  const pill = makeSelectionUi('span', 'lm-paragraph-pill');
  p.bar.append(pill);
  const actions = waiting
    ? [['이 문단만 번역 중. 누르면 취소', 'again', () => { cancelParagraph(p); withoutObserving(() => renderParagraphBar(p)); }]]
    : [['번역으로', 'translate', () => switchParagraph(p)], ['이 문단만 다시 번역', 'again', () => retranslateParagraph(p)]];
  for (const [name, icon, run] of actions) {
    const button = makeSelectionUi('button', `lm-paragraph-button${waiting ? ' lm-busy' : ''}`, run);
    button.title = name;
    button.setAttribute('aria-label', name);
    button.append(svgIcon(icon === 'again' ? AGAIN_ICON : PAGE_ICONS[icon]));
    if (waiting) {
      const ring = svgIcon(PAGE_ICONS.ring);
      ring.setAttribute('class', 'lm-ring');
      ring.firstChild.setAttribute('pathLength', '100');
      button.append(ring);
    }
    pill.append(button);
  }
  if (p.error && !waiting) {
    const label = makeSelectionUi('span', 'lm-paragraph-note');
    label.setAttribute('role', 'status');
    label.textContent = p.error;
    p.bar.append(label);
  }
}

function retranslateParagraph(p) {
  const units = p.records.map((r) => r.unit);
  p.error = '';
  p.job = {
    id: newRequestId(), paragraph: p, state: 'waiting', retries: 0,
    text: units.map((u) => u.text).join('\n'),
    previous: units.map((u) => stripMarkers(u.translated)).join('\n'),
    context: passageAround(p.block, p.records[0].originalText.split('\u0000').join('')),
  };
  startTextJob(p.job);
  withoutObserving(() => renderParagraphBar(p));
}

// 원문에 없는 서식 표시를 모델이 끼워 넣기도 한다 (Qwen4가 <k0>를 넣음)
function dropStrayMarkers(translated, source) {
  return translated.replace(/<\/?[a-z][a-z-]*\d+\/?>/g, (tag) => (source.includes(tag) ? tag : ''));
}

function finishParagraph(p, text, error) {
  p.job = null;
  const lines = (text || '').split('\n');
  // 서식 표시가 틀렸거나 원문 그대로인 줄은 쓰지 않는다
  const fresh = p.records.map(({ unit }, i) => ({ unit, translated: dropStrayMarkers(lines[i] || '', unit.text) })).filter(({ unit, translated }) => translated
    && translated !== unit.text && validateAgainstMarkers(parseMarkerString(translated), unit.markers));
  if (fresh.length === 0) {
    p.error = error || '다시 번역하지 못했습니다';
    withoutObserving(() => renderParagraphBar(p));
    return;
  }
  const same = fresh.every(({ unit, translated }) => translated === unit.translated);
  const applied = [];
  withoutObserving(() => changeSmoothly(p.records.map((r) => r.unit), () => {
    closeParagraph(p);
    for (const { unit, translated } of fresh) {
      // 원문을 보는 동안 사이트가 바꿨으면 기록이 사라졌다. 낡은 번역으로 덮지 않는다
      if (!unitUndoRecords.includes(unit.record) || replaceUnit(unit, translated) !== 'ok') continue;
      rememberTranslation(unit.text, translated);
      applied.push({ text: unit.text, translated });
      fadeInUnit(unit.record);
    }
  }));
  retintTranslated();
  if (applied.length > 0) sendToBackground({ action: 'save-translation', items: applied });
  if (same) showPageNotice('다시 번역했지만 같은 번역이 나왔습니다.');
}

// ── 바뀔 때의 움직임 (settings.switchEffect, settings.smoothHeight) ──

const SWITCH_MS = 280;
const SWEEP_MS = 520;

function prefersStill() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// 원문 ↔ 번역. 브라우저가 바뀌기 전 화면을 찍어 두고 겹쳐서 지우므로(View Transitions) 페이지의 요소를 건드리지 않는다
function playSwitch(change) {
  const effect = settings.switchEffect;
  if (effect === 'none' || document.hidden || prefersStill() || !document.startViewTransition) { change(); return; }
  let changed = false;
  const once = () => { if (!changed) { changed = true; change(); } };
  const transition = document.startViewTransition(once);
  // 화면을 그리지 않는 동안에는 시작되지 않는다. 효과 없이 바꾼다 — 바뀐 뒤에 찍히면 같은 글이 두 번 겹친다
  setTimeout(() => { if (!changed) { transition.skipTransition(); once(); } }, 1000);
  const played = [];
  const cleanUp = () => played.forEach((a) => a.cancel()); // 남겨 두면 다음 전환이나 사이트의 전환에도 적용된다
  transition.finished.then(cleanUp, cleanUp);
  transition.updateCallbackDone.catch(() => {});
  transition.ready.then(() => {
    const root = document.documentElement;
    for (const side of ['old', 'new']) {
      played.push(root.animate(switchFrames(effect, side), {
        pseudoElement: `::view-transition-${side}(root)`,
        duration: effect === 'wave' ? SWEEP_MS : SWITCH_MS, easing: 'ease-in-out', fill: 'both',
      }));
    }
  }).catch(() => {}); // 사이트의 화면 전환과 겹치면 효과 없이 바뀐다
}

// 'plus-lighter'로 겹치면 두 장의 진하기 합이 늘 1이라, 바뀌지 않은 부분은 깜빡이지 않는다
function switchFrames(effect, side) {
  const same = { mixBlendMode: 'plus-lighter' };
  if (effect !== 'wave') {
    const from = side === 'old' ? 1 : 0;
    return [{ ...same, opacity: from }, { ...same, opacity: 1 - from }];
  }
  const colors = side === 'old' ? 'transparent 40%, #000 60%' : '#000 40%, transparent 60%';
  Object.assign(same, { opacity: 1, maskImage: `linear-gradient(${colors})`, maskSize: '100% 250%', maskRepeat: 'no-repeat' });
  return [{ ...same, maskPosition: '0 100%' }, { ...same, maskPosition: '0 0%' }];
}

// 글의 줄 수가 달라져도 아래 내용이 갑자기 밀리지 않게, 화면에 보이는 블록의 높이를 서서히 바꾼다.
// 화면 위쪽으로 걸친 블록은 바로 바꾼다 — 그래야 읽던 곳을 붙잡는 keepScrollPosition과 어긋나지 않는다
const heightAnimations = new WeakMap(); // 블록 → 움직이는 중인 효과

function changeSmoothly(units, change, hold = (run) => run()) {
  const blocks = settings.smoothHeight === false || prefersStill() ? [] : smoothBlocks(units);
  const before = blocks.map((el) => el.getBoundingClientRect().height);
  hold(() => {
    for (const el of blocks) if (heightAnimations.has(el)) heightAnimations.get(el).cancel();
    change();
    const after = blocks.map((el) => el.getBoundingClientRect().height);
    blocks.forEach((el, i) => {
      if (Math.abs(before[i] - after[i]) < 1) return;
      // overflow는 세로만 — 가로까지 자르면 목록의 점이 사라진다
      const frame = (height) => ({ height: `${height}px`, boxSizing: 'border-box', overflowY: 'clip' });
      heightAnimations.set(el, el.animate([frame(before[i]), frame(after[i])], { duration: SWITCH_MS, easing: 'ease' }));
    });
  });
}

// 번역을 화면에 넣을 때 — 읽던 곳을 붙잡고, 높이를 서서히 바꾸고, 우리가 바꾼 것을 사이트의 새 글로 보지 않게 한다
function changeUnits(units, change) {
  // 화면 위쪽 글의 길이가 바뀌어도 읽던 곳이 밀리지 않게 한다. 스크롤하는 중에 위치를 고치면 스크롤이 끊긴다
  const above = units.some((unit) => {
    const box = unitBox(unit);
    return box && box.bottom <= 0;
  });
  const hold = above && Date.now() - lastUserScrollAt > 200 ? keepScrollPosition : (run) => run();
  changeSmoothly(showingOriginal ? [] : units, () => withoutObserving(change), hold);
}

// 받은 번역을 화면에 넣는 유일한 길 — 모델이 준 것도, 저장해 둔 것도. items = [{ id, unit, translated, plain }]
// injectUnit을 직접 부르면 그 길에서만 효과가 빠진다 (테스트가 막는다)
function applyTranslations(items) {
  let statuses = [];
  changeUnits(items.map(({ unit }) => unit).filter(Boolean), () => {
    statuses = items.map(({ id, unit, translated, plain }) => {
      if (!unit) return { id, status: 'gone' };
      // 자동 번역: 요청을 보낸 뒤 사이트가 내용을 바꿨으면 낡은 번역으로 덮지 않는다
      if (auto && !unit.record && unit.raw !== undefined && unitRawText(unit) !== unit.raw) {
        discardStaleUnit(id, unit);
        return { id, status: 'gone' };
      }
      const status = unit.record && !plain ? replaceUnit(unit, translated) : injectUnit(unit, translated, !!plain);
      if (status === 'ok') {
        if (!plain) rememberTranslation(unit.text, translated);
        // 원문을 보는 중에 도착한 자동 번역 — 적용해 두되 화면은 원문으로 유지
        const record = unitUndoRecords[unitUndoRecords.length - 1];
        if (showingOriginal) hideUnitRecord(record);
        else { fadeInUnit(record); tintTranslated(record.texts); }
      }
      return { id, status };
    });
  });
  return statuses;
}

// 서식 복구를 거친 글 (노드별 폴백)
function applyNodeTranslations(translations) {
  const units = new Set();
  for (const { id } of translations) {
    const { unit, node } = originalMap.get(id) || {};
    if (unit && node.isConnected) units.add(unit);
  }
  changeUnits(Array.from(units), () => {
    injectTranslations(translations);
    if (showingOriginal) hideNodeTranslations();
    else for (const { nodes } of units) if (nodes[0].parentNode) fadeInUnit({ parent: nodes[0].parentNode, insertedNodes: nodes });
  });
  retintTranslated();
}

function smoothBlocks(units) {
  const blocks = new Set();
  for (const { block } of units) {
    if (!block || blocks.has(block) || !block.isConnected || !block.animate) continue;
    const { top, height } = block.getBoundingClientRect();
    if (top >= 0 && top < window.innerHeight && height > 0 && isSmoothBlock(block)) blocks.add(block);
  }
  return Array.from(blocks);
}

// 글만 든 평범한 블록. 표의 칸, 줄 수를 제한한 글, 다른 블록을 품은 상자는 높이를 움직이면 배치가 흐트러진다
function isSmoothBlock(el) {
  if (!['block', 'list-item', 'flow-root'].includes(getComputedStyle(el).display)) return false;
  return Array.from(el.children).every((c) => /lm-paragraph-bar/.test(c.className) || /^(inline|none|contents)/.test(getComputedStyle(c).display));
}

// 취소·실패로 끝난 번역을 이어서 한다. 그런 번역이 없으면 false
function continueManual() {
  const left = countLeftover();
  if (left > 0) startManual();
  else if (left === 0) startAuto(); // 취소하면서 꺼진 자동 번역만 다시 켠다
  return left !== null;
}

// 취소·실패로 끝난 번역이 이 페이지에 남긴 글의 수. 그런 번역이 없었으면 null
function countLeftover() {
  const route = unfinishedRoute;
  if (!route) return null;
  unfinishedRoute = null;
  if (isRouteChange(route, { key: pageKey(), historyLength: history.length, sinceClick: Infinity })) return null;
  const units = withoutObserving(() => extractUnits());
  units.forEach(({ id }) => unitMap.delete(id)); // 세어 보기만 했다. 번역을 시작하면 다시 추출한다
  return units.length;
}

// 원문을 보는 동안 사이트가 바꾼 글은 기록을 버리고 새 글로 본다
function showRecords(records) {
  const stale = records.filter((r) => !showUnitRecord(r));
  if (stale.length === 0) return;
  unitUndoRecords = unitUndoRecords.filter((r) => !stale.includes(r));
  for (const r of stale) {
    if (auto) r.originalNodes.forEach((n) => auto.seen.delete(n));
    if (r.parent.isConnected) scheduleAutoScan(r.parent);
  }
}

function showOriginal() {
  if (showingOriginal) return;
  showingOriginal = true;
  withoutObserving(() => {
    paragraphs.slice().forEach((p) => closeParagraph(p, false));
    for (let i = unitUndoRecords.length - 1; i >= 0; i--) hideUnitRecord(unitUndoRecords[i]);
    hideNodeTranslations();
  });
}

function showTranslation() {
  if (!showingOriginal) return;
  showingOriginal = false;
  withoutObserving(() => {
    showRecords(unitUndoRecords);
    showNodeTranslations();
  });
  if (auto && auto.roots.size > 0) scheduleAutoScan(document.body); // 원문을 보는 동안 미룬 것
  scheduleAutoFlush();
}

// 노드별 폴백 경로로 번역된 텍스트 노드. 같은 노드가 여러 번 등록됐으면 마지막 것이 유효하다
function hideNodeTranslations() {
  const done = new Set();
  for (const entry of Array.from(originalMap.values()).reverse()) {
    const { node } = entry;
    if (done.has(node) || !node.isConnected || !translatedNodes.has(node)) continue;
    done.add(node);
    if (entry.translated !== undefined) continue; // 이미 원문을 보이는 중
    entry.translated = node.textContent;
    // 분할 노드는 조각(originalText)이 아니라 원문 전체(originalFull)를 복원
    node.textContent = originalOf(entry);
  }
}

function showNodeTranslations() {
  originalMap.forEach((entry) => {
    if (entry.translated === undefined) return;
    const { node, translated } = entry;
    entry.translated = undefined;
    if (node.isConnected && node.textContent === originalOf(entry)) node.textContent = translated;
    else translatedNodes.delete(node); // 사이트가 새 내용을 썼다
  });
}

function originalOf(entry) {
  return entry.originalFull !== undefined ? entry.originalFull : entry.originalText;
}

// 원문과 번역은 길이가 달라 그냥 바꾸면 보던 곳이 밀려난다 (Safari엔 자동 보정이 없음)
function keepScrollPosition(change) {
  const el = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 3);
  const before = el ? el.getBoundingClientRect().top : 0;
  change();
  if (!el || !el.isConnected) return;
  const moved = el.getBoundingClientRect().top - before;
  if (moved !== 0) window.scrollBy({ top: moved, behavior: 'instant' });
  lastScrollY = window.scrollY; // 이 보정을 사용자의 스크롤로 보고 버튼을 숨기지 않도록
}

// ── 단축키 ───────────────────────────────────────────────
// 설정값은 'Alt+KeyA' 꼴. 글자가 아니라 키 위치(event.code)라 한글 입력 상태에서도 같다.
// options.js에 같은 함수가 중복 존재 (모듈 시스템 없음)
function shortcutFromEvent(e) {
  return (e.ctrlKey ? 'Ctrl+' : '') + (e.altKey ? 'Alt+' : '')
    + (e.shiftKey ? 'Shift+' : '') + (e.metaKey ? 'Meta+' : '') + e.code;
}

function isTypingTarget(el) {
  if (!el || !el.tagName) return false;
  return !!el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName);
}

function setupShortcuts() {
  window.addEventListener('keydown', onShortcutKey, true);
}

function onShortcutKey(event) {
  // isTrusted: 페이지 스크립트가 만든 가짜 키 입력으로 번역이 시작되면 안 된다
  if (!event.isTrusted || event.repeat || isTypingTarget(event.composedPath()[0]) || isChatHost(event.target)) return;
  const pressed = shortcutFromEvent(event);
  if (pressed === settings.shortcutTranslate) {
    if (isAutoBusy()) cancelAuto();
    else if (manualRunning || pageButtonPending !== null) cancelManual();
    else if (showingOriginal && hasTranslation()) switchView(false); // 이미 번역이 있다. 남은 글이 있으면 이어진다
    else startManual();
  } else if (pressed === settings.shortcutToggle) {
    toggleView();
  } else if (pressed === settings.shortcutChat) {
    if (selectionTarget) askAboutSelection(selectionTarget);
    else openChat('ask');
  } else {
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
}

// ── 페이지 버튼 (터치 기기) ──────────────────────────────
// 단축키가 없는 iPhone·iPad에서 팝업을 열지 않고 번역·취소·원문 전환을 하는 버튼

const PAGE_BUTTON_ID = 'lm-translate-button';
const FADE_OUT_MS = 250; // content.css의 .lm-leaving과 같게

// 페이지에 띄운 우리 요소. 사라지는 중인 것은 없는 것으로 친다 — 그사이 다시 띄우면 새로 만든다
function pageUi(id) {
  return document.querySelector(`#${id}:not(.lm-leaving)`);
}

// 페이지에 띄운 것은 바로 지우지 않고 서서히 없앤다
function fadeOut(el) {
  if (!el || el.classList.contains('lm-leaving')) return;
  withoutObserving(() => el.classList.add('lm-leaving'));
  setTimeout(() => withoutObserving(() => el.remove()), FADE_OUT_MS);
}
let tapWakeTimer = null;
let movedAt = 0; // 페이지를 옮긴 시각. 그 뒤로 사용자가 만지면 0
let shownView = null; // 지금 화면의 주소 — 새로 열지 않고 화면만 바꾸는 사이트에서 옮긴 것을 알아챈다
let moveTimer = null;
let noticeMove = null; // 누른 뒤 5초 동안, 화면이 바뀌었는지 보는 함수
let lateButtonTimer = null;
let pressedAt = null; // 손가락이 닿은 자리
let pageButtonHidden = false; // 아래로 스크롤하는 동안, 그리고 한동안 가만히 있으면 숨김. 질문 버튼도 함께 숨는다
let pageButtonIdleTimer = null;
let lastScrollY = 0;
let lastUserScrollAt = 0;
let lastTapAt = 0;
let pageButtonPending = null; // 눌렀지만 아직 응답이 없는 동안의 타이머 — 쉬던 background가 깨어나는 데 몇 초 걸린다

function shouldShowPageButton(mode, isKoreanPage, translated) {
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  return translated || !isKoreanPage;
}

// 페이지에 적힌 lang은 메뉴의 언어일 때가 많다(메뉴만 한국어인 해외 사이트, lang="en"을 그대로 둔 한국 사이트).
// 그래서 문장이 될 만큼 긴 글을 세어 본다
let koreanPage = { at: 0, value: false };
function isKoreanPage() {
  if (Date.now() - koreanPage.at > 3000) { // 스크롤할 때마다 불린다
    koreanPage = { at: Date.now(), value: looksKorean(longTexts(document.body), document.documentElement.lang, document.title) };
  }
  return koreanPage.value;
}

function looksKorean(texts, lang, title) {
  const korean = texts.filter(isAlreadyKorean).length;
  const foreign = texts.length - korean;
  if (korean !== foreign) return korean > foreign;
  return lang ? /^ko\b/i.test(lang) : isAlreadyKorean(title);
}

function longTexts(root) {
  const texts = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let seen = 0; seen < 4000 && texts.length < 60 && walker.nextNode(); seen++) {
    const node = walker.currentNode;
    if (node.nodeValue.length < 30 || !node.parentElement) continue;
    if (node.parentElement.closest('script, style, noscript, template, svg, pre, code, textarea')) continue;
    if (countAllLetters(node.nodeValue) >= 20) texts.push(node.nodeValue);
  }
  return texts;
}

function pageButtonLabel(running, translated, original, pending, autoBusy) {
  if (pending) return running ? '취소 중' : '시작 중';
  if (running) return '취소';
  if (autoBusy) return '자동 번역 끄기';
  return translated && !original ? '원문' : '번역';
}

// 누르면 할 일: 번역(文A) 또는 원문으로 되돌리기
const AGAIN_ICON = 'M20 11A8.1 8.1 0 0 0 4.5 9M4 5v4h4M4 13a8.1 8.1 0 0 0 15.5 2M20 19v-4h-4'; // 팝업의 '새로 번역'과 같은 그림
const PAGE_ICONS = {
  translate: 'M5 8l6 6M4 14l6-6 2-3M2 5h12M7 2h1M22 22l-5-10-5 10M14 18h6',
  original: 'M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  ring: 'M12 2.18a9.82 9.82 0 0 1 0 19.64a9.82 9.82 0 0 1 0-19.64',
};

// 그림을 다 넣어 두고 data-icon과 lm-busy로 보일 것만 고른다 — 갈아끼우면 바뀌는 움직임을 줄 수 없다
function pageButtonArt() {
  return Object.keys(PAGE_ICONS).map((name) => {
    const svg = svgIcon(PAGE_ICONS[name]);
    svg.setAttribute('class', `lm-${name}`);
    svg.firstChild.setAttribute('pathLength', '100');
    return svg;
  });
}

// 그림은 그대로인데 돌기 시작하거나 멈출 때(번역 시작, 적용 전에 취소) 살짝 비틀어 눌린 느낌을 준다
function twistPageButton(el, direction) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (const icon of el.querySelectorAll('.lm-translate, .lm-original')) {
    if (!icon.animate) return;
    icon.animate([
      { rotate: '0deg', scale: '1' },
      { rotate: `${16 * direction}deg`, scale: '0.9', offset: 0.35, easing: 'cubic-bezier(.3, 1.5, .6, 1)' },
      { rotate: `${-4 * direction}deg`, scale: '1.03', offset: 0.72 },
      { rotate: '0deg', scale: '1' },
    ], { duration: 380, easing: 'ease-out' });
  }
}

let autoBusySince = 0; // 버튼이 자동 번역 때문에 돌기 시작한 시각. 0 = 안 도는 중

function renderPageButton() {
  const translated = hasTranslation();
  const autoBusy = isAutoBusy();
  autoBusySince = autoBusy ? autoBusySince || Date.now() : 0;
  const show = shouldShowPageButton(settings.pageButton, isKoreanPage(), translated);
  withoutObserving(() => {
    let el = pageUi(PAGE_BUTTON_ID);
    if (!show) {
      fadeOut(el);
      return;
    }
    if (!el) {
      el = document.createElement('button');
      el.id = PAGE_BUTTON_ID;
      el.type = 'button';
      el.setAttribute('translate', 'no');
      el.addEventListener('click', onPageButtonTap);
      el.addEventListener('touchend', onPageButtonTouchEnd, { passive: false });
      el.append(...pageButtonArt());
      document.body.appendChild(el);
    }
    const label = pageButtonLabel(manualRunning, translated, showingOriginal, pageButtonPending !== null, autoBusy);
    const shortcut = translated && !manualRunning && !autoBusy ? settings.shortcutToggle : settings.shortcutTranslate;
    const icon = label === '원문' ? 'original' : 'translate'; // 번역 중에는 번역 그림에 테두리가 돌고, 누르면 취소된다
    const busy = manualRunning || autoBusy || pageButtonPending !== null;
    if (el.dataset.icon === icon && el.classList.contains('lm-busy') !== busy) twistPageButton(el, busy ? 1 : -1);
    el.dataset.icon = icon;
    el.setAttribute('aria-label', label);
    el.title = shortcut ? `${label} (${shortcutText(shortcut)})` : label;
    el.classList.toggle('lm-busy', busy);
    el.classList.toggle('lm-hidden', pageButtonHidden || chatOpen); // 질문 창 위에 겹치지 않게
  });
  renderChatLauncher();
}

function onPageButtonTap(event) {
  event.stopPropagation();
  const now = Date.now();
  if (!event.isTrusted || now - lastTapAt < 600) return; // 두 번 톡 쳐서 시작하자마자 취소되는 것 방지
  lastTapAt = now;
  // 원문을 보려고 화살표를 누르는 순간 돌기 시작할 수 있다 — 바뀐 뒤 1초까지는 원문 보기로 본다
  if (isAutoBusy() && now - autoBusySince >= 1000) cancelAuto();
  else if (manualRunning || pageButtonPending !== null) cancelManual(); // 아직 준비 중이어도 취소된다
  else if (hasTranslation()) toggleView();
  else startManual();
}

// 취소 안내의 '이어서 번역'
function onContinueTap() {
  fadeOut(pageUi('lm-translate-notice'));
  if (manualRunning || pageButtonPending !== null) return; // 그사이 다른 방법으로 시작했다
  if (showingOriginal) switchView(false); // 번역으로 돌아가면서 이어진다
  else continueManual();
}

function startManual() {
  fadeOut(pageUi('lm-translate-notice')); // 앞선 취소 안내
  waitForStart(ANSWER_LIMIT_MS * 3); // 답이 오면 짧게 다시 잰다(requestToggle)
  renderPageButton();
  requestToggle();
}

// iOS는 두 번 톡 치면 페이지를 확대하고, 그 판정을 기다리느라 click도 늦게 준다(touch-action으로 안 막힘).
// 손을 떼는 순간 직접 처리하고 기본 동작을 막으면 click은 오지 않는다
function onPageButtonTouchEnd(event) {
  if (!event.cancelable) return; // 버튼 위에서 시작한 스크롤
  event.preventDefault();
  const touch = event.changedTouches[0];
  const box = event.currentTarget.getBoundingClientRect();
  if (touch.clientX < box.left || touch.clientX > box.right || touch.clientY < box.top || touch.clientY > box.bottom) return;
  onPageButtonTap(event);
}

// 확장을 새로 설치하면 이미 열려 있던 페이지의 버튼은 화면에 남지만 background와 연결이 끊긴다.
// 이때 메시지는 예외·빈 응답·무응답 중 무엇으로든 끝날 수 있다
let toggleRequest = 0; // 기다리는 사이 취소하거나 다시 누르면 앞의 요청은 더 보내지 않는다
function requestToggle(cancel) {
  const request = ++toggleRequest;
  sendUntilAnswered({ action: 'toggle-translate', cancel: !!cancel }, (reply) => {
    if (reply && reply.ok) {
      if (pageButtonPending !== null) waitForStart(10000);
      return;
    }
    settlePageButton();
    reportNoAnswer('확장 프로그램이 응답하지 않습니다. 페이지를 새로 고쳐 주세요.');
  }, () => request === toggleRequest);
}

function waitForStart(ms) {
  clearTimeout(pageButtonPending);
  pageButtonPending = setTimeout(settlePageButton, ms);
}

// 누르는 즉시 멈춘 모습을 보여준다. background가 요청을 끊고 정리하는 것은 기다리지 않는다
function cancelManual() {
  endManual(false, true);
  showPageNotice('번역이 취소되었습니다.', false, { label: '이어서 번역', run: onContinueTap });
  requestToggle(true);
}

function endManual(keepAuto, unfinished) {
  manualRunning = false;
  if (unfinished && !unfinishedRoute) unfinishedRoute = manualRoute || { key: pageKey(), historyLength: history.length };
  manualRoute = null;
  if (!keepAuto) stopAuto('restart'); // 취소·실패한 번역 — 도중에 켜 둔 자동 번역도 끈다
  withoutObserving(hideProgressBar);
  settlePageButton(); // 막대를 내린 뒤에 — 먼저 그리면 자동 번역 중으로 보고 버튼이 계속 돈다
  stopSessionKeepalive();
}

function settlePageButton() {
  clearTimeout(pageButtonPending);
  pageButtonPending = null;
  renderPageButton();
}

// 버튼을 보여주고, 한동안 가만히 있으면 다시 숨긴다
function pageButtonIdleSec() {
  return settings.pageButtonIdleSec === undefined ? 3 : settings.pageButtonIdleSec;
}

function wakePageButton() {
  clearTimeout(pageButtonIdleTimer);
  const idleSec = pageButtonIdleSec();
  if (idleSec > 0) pageButtonIdleTimer = setTimeout(() => {
    if (pageButtonPending !== null || isPointingAtButtons()) { wakePageButton(); return; }
    pageButtonHidden = true;
    renderPageButton();
  }, idleSec * 1000);
  if (!pageButtonHidden) return;
  pageButtonHidden = false;
  renderPageButton();
}

function isPointingAtButtons() {
  if (isTouchDevice()) return false; // iOS는 누른 뒤에도 :hover가 남는다
  return [pageUi(PAGE_BUTTON_ID), chatUi && chatUi.launcher].some((el) => el && el.matches(':hover'));
}

function onPageTouched(event) {
  if (event.type === 'pointerdown') pressedAt = { x: event.clientX, y: event.clientY };
  // 트랙패드로 밀어서 옮긴 직후에는 남은 관성이 wheel로 온다
  if (event.type !== 'wheel' || Date.now() - movedAt > 1000) movedAt = 0;
}

// 숨은 버튼을 다시 부르기 — 마우스는 구석으로 가져갈 때, 터치는 톡 칠 때(스크롤은 pointerup 대신 pointercancel이 온다)
function onPagePointer(event) {
  if (event.pointerType !== 'mouse') {
    // 바로 띄우면 이어서 오는 click이 방금 나타난 버튼에 떨어질 수 있다
    // 밀어서 뒤로 가는 손짓도 pointerup으로 끝난다
    // 링크를 누르면 옮겨 간 페이지에 버튼이 있으므로 떠나는 페이지에서는 부르지 않는다
    if (event.type === 'pointerup' && !isLinkPress(event) && pressedAt && Math.hypot(event.clientX - pressedAt.x, event.clientY - pressedAt.y) < 10) {
      clearTimeout(tapWakeTimer);
      tapWakeTimer = setTimeout(wakePageButton, 300);
    }
  } else if (event.clientX > window.innerWidth - 160 && event.clientY > window.innerHeight - 200) wakePageButton();
}

// 아래로 읽어 내려가면 숨기고 위로 올리면 보인다. 범위를 자르는 건 iOS의 고무줄 스크롤 때문
function onPageScroll() {
  if (noticeMove && noticeMove()) return; // 새 화면을 그리며 맨 위로 옮긴 것을 위로 스크롤한 것으로 보지 않는다
  const max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  const y = Math.max(0, Math.min(window.scrollY, max));
  const moved = y - lastScrollY;
  if (Math.abs(moved) < 8 && y > 0) return;
  lastScrollY = y;
  lastUserScrollAt = Date.now();
  // 옮긴 뒤 만지기 전의 스크롤은 Safari나 사이트가 보던 자리로 되돌리는 것이다
  const hidden = movedAt ? pageButtonHidden : moved > 0 && y > 0;
  if (!hidden && !movedAt) wakePageButton();
  if (hidden && !movedAt) clearTimeout(tapWakeTimer); // 나타나기를 기다리는 사이에 읽어 내려간다
  const missing = !pageUi(PAGE_BUTTON_ID); // 사이트가 body를 갈아끼운 경우
  if (hidden === pageButtonHidden && !missing) return;
  pageButtonHidden = hidden;
  renderPageButton();
}

function setupPageButton() {
  window.addEventListener('scroll', onPageScroll, { passive: true });
  for (const type of ['pointermove', 'pointerup']) window.addEventListener(type, onPagePointer, { capture: true, passive: true });
  for (const type of ['pointerdown', 'wheel', 'keydown']) window.addEventListener(type, onPageTouched, { capture: true, passive: true });
  // 떠난 페이지는 멈춘 채 남아 뒤로 가면 그대로 보이므로 미리 보이게 해 둔다
  window.addEventListener('pagehide', showButtonsNow);
  window.addEventListener('pageshow', (e) => { if (e.persisted) onPageMoved(); });
  window.addEventListener('popstate', onPopState);
  window.addEventListener('click', watchPageMove, { capture: true, passive: true });
  onPageMoved();
}

// 새 페이지든 뒤로 가기든, 옮기면 버튼이 움직임 없이 바로 있다.
// 그 뒤로는 사용자가 스크롤하거나 톡 칠 때(또는 가만히 있을 때)만 바뀐다
function onPageMoved() {
  movedAt = Date.now();
  lastScrollY = window.scrollY;
  shownView = { key: pageKey(), historyLength: history.length };
  clearInterval(moveTimer);
  noticeMove = null;
  showButtonsNow();
  wakePageButton();
  // 글을 나중에 채우는 사이트. 이미 보여준 버튼을 또 부르면 숨자마자 다시 나온다
  clearTimeout(lateButtonTimer);
  lateButtonTimer = setTimeout(() => {
    const had = !!pageUi(PAGE_BUTTON_ID);
    renderPageButton();
    if (!had && pageUi(PAGE_BUTTON_ID)) wakePageButton();
  }, 3500);
}

function showButtonsNow() {
  clearTimeout(tapWakeTimer);
  clearTimeout(pageButtonIdleTimer);
  pageButtonHidden = false;
  renderPageButton();
  for (const el of [pageUi(PAGE_BUTTON_ID), chatUi && chatUi.launcher].filter(Boolean)) {
    el.style.transition = 'none';
    el.getBoundingClientRect(); // 움직임 없이 보이는 모습을 지금 확정한다
    el.style.transition = '';
  }
}

// 화면만 바꾸는 사이트가 앞으로 갈 때는 알려 주는 이벤트가 없다. 누른 뒤 5초 동안 주소를 본다
function watchPageMove(event) {
  if (!event.isTrusted) return;
  const sinceClick = isLinkPress(event) ? 0 : Infinity; // 뒤로 갔다가 다시 앞으로 가면 방문 기록 수가 그대로다
  shownView = { key: pageKey(), historyLength: history.length };
  noticeMove = () => {
    const moved = isRouteChange(shownView, { key: pageKey(), historyLength: history.length, sinceClick });
    if (moved) onPageMoved();
    return moved;
  };
  let left = 20;
  clearInterval(moveTimer);
  moveTimer = setInterval(() => {
    if (noticeMove() || --left > 0) return;
    clearInterval(moveTimer);
    noticeMove = null;
  }, 250);
}

function isLinkPress(event) {
  return event.composedPath().some((el) => el.tagName === 'A' && !!el.href);
}

// 단축키·페이지 버튼으로 시작·취소한 번역의 안내 — 팝업이 닫혀 있어 보여줄 곳이 페이지뿐이다
let noticeTimer = null;
function showPageNotice(text, failed, action) { // action = { label, run } — 안내 옆의 버튼
  withoutObserving(() => {
    let el = pageUi('lm-translate-notice');
    if (!el) {
      el = document.createElement('div');
      el.id = 'lm-translate-notice';
      el.setAttribute('translate', 'no');
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.toggle('lm-failed', !!failed);
    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = action.label;
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        if (event.isTrusted) action.run();
      });
      el.append(button);
    }
  });
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => fadeOut(pageUi('lm-translate-notice')), failed ? 12000 : action ? 8000 : 4000);
}

// ── 선택 번역 ────────────────────────────────────────────
//
// 글을 선택하고 버튼을 누르면 그 자리에 밑줄과 '번역 중' 표시만 남는다. 기다리지 않고 계속 읽다가
// 다 되면 말풍선(화면에 보일 때)이나 알림(지나쳤을 때)으로 확인한다. 여러 개를 동시에 맡길 수 있다.
// 페이지 원문은 건드리지 않는다 — 밑줄도 DOM이 아니라 CSS Highlight로 그린다.

const SELECTION_BUTTON_ID = 'lm-selection-button';
const ASK_BUTTON_ID = 'lm-ask-button';
const BUBBLE_ID = 'lm-translate-bubble';
const JOB_TOAST_ID = 'lm-selection-toast';
const SELECTION_DELAY_MS = 350; // 드래그하는 동안 버튼이 따라다니지 않도록
const SELECTION_MAX_CHARS = 3000;
const SELECTION_CONTEXT_CHARS = 500;
const SELECTION_MAX_RETRIES = 3;
let selectionTimer = null;
let selectionTarget = null; // 버튼이 가리키는 { text, context, range, box }
// 맡긴 번역 { id, text, context, range, box, state: 'waiting'|'done'|'error', result, seen, retries, keepalive, chip }
let selectionJobs = [];
let selectionPage = '';     // 번역을 맡긴 페이지의 주소
let openJob = null;         // 말풍선에 보이는 것
let bubbleOffset = null;    // 말풍선과 글 사이의 거리 — 글이 움직이면 따라간다
let pressStart = null;
let refreshQueued = false;

function setupSelectionTranslate() {
  setupParagraphs();
  document.addEventListener('selectionchange', () => {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(updateSelectionButton, SELECTION_DELAY_MS);
  });
  window.addEventListener('pointerdown', (e) => { pressStart = { x: e.clientX, y: e.clientY }; }, true);
  window.addEventListener('pointerup', onPagePress, true);
  window.addEventListener('keydown', (e) => { // 말풍선만 닫는다. 맡긴 번역은 계속된다
    if (e.key === 'Escape') { removeSelectionButton(); closeBubble(); }
  }, true);
  // 글이 움직이면 표시도 따라간다 (안쪽 스크롤 영역, 뒤늦게 뜨는 이미지 등)
  window.addEventListener('scroll', queueJobRefresh, true);
  window.addEventListener('resize', queueJobRefresh);
  if (typeof ResizeObserver === 'function' && document.body) new ResizeObserver(queueJobRefresh).observe(document.body);
  // 가려진 탭은 타이머가 느려져 background가 요청을 잊을 수 있다. 돌아오면 바로 확인한다
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) textJobs().forEach((job) => { if (job.ping) job.ping(); });
  });
}

// 바깥을 누르면 말풍선을 닫고, 번역해 둔 밑줄을 누르면 다시 연다. 누른 채 움직이면(스크롤) 무시한다
function onPagePress(e) {
  if (!pressStart || isOwnSelectionUi(e.target)) return;
  if (Math.hypot(e.clientX - pressStart.x, e.clientY - pressStart.y) >= 10) return;
  const wasOpen = openJob;
  closeBubble();
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  if (e.target && e.target.closest && e.target.closest('a, button, input, textarea, select, label')) return;
  const job = selectionJobs.find((j) => j.state !== 'waiting' && isPointInRects(e.clientX, e.clientY, rangeRects(j.range)));
  if (job && job !== wasOpen) openBubble(job);
}

function isPointInRects(x, y, rects) {
  return rects.some((r) => x >= r.left && x <= r.right && y >= r.top - 3 && y <= r.bottom + 5);
}

function rangeRects(range) {
  if (!range || range.collapsed) return [];
  return Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
}

// 문서 기준 좌표. 글이 사라졌으면 null
function rangeBox(range) {
  const rects = rangeRects(range);
  if (rects.length === 0) return null;
  const first = rects[0];
  const last = rects[rects.length - 1];
  return {
    left: Math.min(first.left, last.left) + window.scrollX, right: last.right + window.scrollX,
    top: first.top + window.scrollY, bottom: last.bottom + window.scrollY,
  };
}

function isOwnSelectionUi(node) {
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  return !!(el && el.closest && el.closest(`.lm-selection-ui, #${CHAT_HOST_ID}`));
}

// 번역할 게 없으면 빈 문자열
function selectionText(raw) {
  const text = raw.split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  return countAllLetters(text) === 0 || isAlreadyKorean(text) ? '' : text;
}

// 짧게 선택한 말은 그것만으로 뜻을 알 수 없어 앞뒤 글을 함께 보낸다
function selectionContext(text, around) {
  const whole = around.replace(/\s+/g, ' ').trim();
  if (text.length > 200 || whole.length <= text.length) return '';
  const at = Math.max(0, whole.indexOf(text));
  const start = Math.max(0, Math.min(at - (SELECTION_CONTEXT_CHARS - text.length) / 2, whole.length - SELECTION_CONTEXT_CHARS));
  return whole.slice(start, start + SELECTION_CONTEXT_CHARS);
}

function updateSelectionButton() {
  const sel = window.getSelection();
  if (settings.selectionTranslate === false || !sel || sel.isCollapsed || sel.rangeCount === 0) return removeSelectionButton();
  if (isOwnSelectionUi(sel.anchorNode)) return; // 말풍선 글을 복사하려고 선택한 것
  const range = sel.getRangeAt(0).cloneRange();
  const holder = range.commonAncestorContainer;
  const el = holder.nodeType === 1 ? holder : holder.parentElement;
  // 터치 기기에는 ⌥+클릭이 없어, 번역된 글을 선택하면 '문단 원문' 버튼을 낸다
  const paragraphs = isTouchDevice() ? translatedBlocksIn(range) : [];
  const text = paragraphs.length > 0 ? sel.toString().trim() : selectionText(sel.toString());
  if (!text || isTypingTarget(document.activeElement) || (el && el.isContentEditable)) return removeSelectionButton();
  const box = rangeBox(range);
  if (!box) return removeSelectionButton();
  selectionTarget = { text, context: el ? selectionContext(text, el.textContent.slice(0, 20000)) : '', range, box, el, paragraphs };
  showSelectionButton();
}

// iOS는 선택한 글 위아래에 자기 메뉴(복사하기…)를 띄워 그 근처 버튼을 덮는다.
// 터치 기기에서는 버튼을 화면 오른쪽 아래에 고정한다(content.css)
function isTouchDevice() {
  return window.matchMedia('(pointer: coarse)').matches;
}

// 페이지에 얹는 우리 요소. 누르는 순간 페이지의 선택이 풀리지 않게 하고, 터치는 touchend로 바로 받는다
// (touchstart를 막으면 click이 오지 않는다)
function makeSelectionUi(tag, className, onPress) {
  const el = document.createElement(tag);
  el.className = `lm-selection-ui ${className}`;
  el.setAttribute('translate', 'no');
  if (!onPress) return el;
  el.type = 'button';
  for (const type of ['mousedown', 'touchstart']) el.addEventListener(type, (e) => e.preventDefault(), { passive: false });
  const press = (e) => {
    e.stopPropagation();
    if (e.isTrusted) onPress();
  };
  el.addEventListener('click', press);
  el.addEventListener('touchend', press);
  return el;
}

function showSelectionButton() {
  const touch = isTouchDevice();
  withoutObserving(() => {
    let el = pageUi(SELECTION_BUTTON_ID);
    if (!el) {
      el = makeSelectionUi('button', '', () => {
        if (!selectionTarget) return;
        if (selectionTarget.paragraphs.length > 0) openSelectedParagraphs(selectionTarget.paragraphs);
        else translateSelection(selectionTarget);
      });
      el.id = SELECTION_BUTTON_ID;
      document.body.appendChild(el);
    }
    el.textContent = selectionTarget.paragraphs.length > 0 ? '문단 원문' : touch ? '선택 번역' : '번역';
    let ask = pageUi(ASK_BUTTON_ID);
    if (!ask) {
      ask = makeSelectionUi('button', '', () => { if (selectionTarget) askAboutSelection(selectionTarget); });
      ask.id = ASK_BUTTON_ID;
      ask.textContent = touch ? '선택한 글 질문' : '질문하기';
      document.body.appendChild(ask);
    }
    showParagraphScopes(selectionTarget.paragraphs);
    if (touch) return; // 화면 오른쪽 아래에 고정 (content.css)
    // 둘을 나란히 — 오른쪽 끝에서 질문하기가 잘리지 않게 그만큼 왼쪽에서 시작한다
    const room = document.documentElement.clientWidth - ask.offsetWidth - el.offsetWidth - 16;
    placeNear(el, selectionTarget.box, Math.min(selectionTarget.box.right, window.scrollX + room));
    const at = el.getBoundingClientRect();
    moveTo(ask, at.right + 6, at.top);
  });
}

// 선택 아래에 두되, 자리가 없으면 위로
function placeNear(el, box, wantLeft) {
  const at = el.getBoundingClientRect();
  const { left, top } = placeBox({
    top: box.top - window.scrollY, bottom: box.bottom - window.scrollY, left: wantLeft - window.scrollX,
  }, at, { width: document.documentElement.clientWidth, height: window.innerHeight }, 8);
  moveTo(el, left, top);
}

// 화면 좌표로 옮긴다. 페이지가 body를 어떻게 배치했든 맞도록 지금 위치와의 차이만큼 움직인다
function moveTo(el, left, top) {
  if (!el.style.left) { el.style.left = '0px'; el.style.top = '0px'; }
  const at = el.getBoundingClientRect();
  if (Math.abs(left - at.left) < 0.5 && Math.abs(top - at.top) < 0.5) return;
  el.style.left = `${parseFloat(el.style.left) + left - at.left}px`;
  el.style.top = `${parseFloat(el.style.top) + top - at.top}px`;
}

function placeBox(box, size, view, gap) {
  const left = Math.max(12, Math.min(box.left, view.width - size.width - 12));
  const below = box.bottom + gap;
  const above = box.top - gap - size.height;
  if (below + size.height <= view.height - 12) return { left, top: below };
  if (above >= 12) return { left, top: above };
  // 화면보다 길게 선택했으면 보이는 곳 안쪽에
  return { left, top: Math.max(12, view.height - size.height - 12) };
}

function translateSelection(target) {
  removeSelectionButton();
  closeBubble();
  window.getSelection().removeAllRanges(); // 밑줄이 대신한다. iOS 메뉴도 함께 닫힌다
  const same = selectionJobs.find((j) => j.text === target.text && isSameRange(j.range, target.range));
  if (same && same.state === 'waiting') return;
  if (same && same.state === 'done') { openBubble(same); return; }
  if (same) removeJob(same); // 실패했던 글은 다시 시도

  const job = { ...target, id: newRequestId(), state: 'waiting', result: '', seen: false, retries: 0 };
  selectionJobs.push(job);
  selectionPage = pageKey();
  if (job.text.length > SELECTION_MAX_CHARS) {
    finishSelectionRequest(job.id, null, `선택한 글이 너무 깁니다. ${SELECTION_MAX_CHARS.toLocaleString()}자까지 번역할 수 있습니다.`);
    return;
  }
  startTextJob(job);
  renderJobs();
}

// 맡긴 글 — 선택 번역과 문단 다시 번역이 같은 길로 요청하고 결과를 받는다
function textJobs() {
  return selectionJobs.concat(paragraphs.map((p) => p.job).filter(Boolean));
}

function startTextJob(job) {
  const request = () => sendUntilAnswered({
    action: 'translate-text', requestId: job.id, text: job.text, context: job.context, previous: job.previous,
  }, (r) => {
    if (r) return;
    finishSelectionRequest(job.id, null, '확장 프로그램이 응답하지 않습니다. 페이지를 새로 고쳐 주세요.');
    reportNoAnswer('확장 프로그램이 응답하지 않았습니다.');
  }, () => job.state === 'waiting' && textJobs().includes(job));
  job.ping = () => sendToBackground({ action: 'keepalive', requestId: job.id }).then((r) => onSelectionPing(job.id, r, request));
  job.keepalive = createKeepalive(job.id, {
    send: () => job.ping(),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h),
    intervalMs: KEEPALIVE_INTERVAL_MS,
  });
  job.keepalive.start();
  request();
}

function isSameRange(a, b) {
  return a.startContainer === b.startContainer && a.startOffset === b.startOffset
    && a.endContainer === b.endContainer && a.endOffset === b.endOffset;
}

function sendToBackground(message) {
  if (message.action.startsWith('chat-')) message.at = location.href; // Safari를 껐다 켠 뒤 대화를 이 탭에 되돌려 주기 위해
  const contact = { action: message.action, at: Date.now(), result: '기다리는 중' };
  contacts.push(contact);
  if (contacts.length > 20) contacts.shift();
  const note = (result) => { contact.result = result; contact.ms = Date.now() - contact.at; };
  try {
    return Promise.resolve(chrome.runtime.sendMessage(message)).then(
      (reply) => { note(reply ? '답함' : '빈 답'); return reply; },
      (err) => { note(`오류: ${err && err.message}`); });
  } catch (err) {
    note(`보내지 못함: ${err.message}`);
    return Promise.resolve(undefined); // 확장이 업데이트되어 연결이 끊긴 페이지
  }
}

// ── 확장이 답하지 않은 원인 ──
// 아이폰에서는 콘솔을 볼 수 없어, 무슨 일이 있었는지를 글로 복사해 개발자에게 전달할 수 있게 한다.
// 페이지 주소와 글은 넣지 않는다

const contacts = []; // 최근에 보낸 메시지 { action, at, ms, result }
const pageLoadedAt = Date.now();
let lastShownAt = 0; // 화면을 껐다 켜거나 탭으로 돌아온 때
let diagnosis = '';
document.addEventListener('visibilitychange', () => { if (!document.hidden) lastShownAt = Date.now(); });

function clockText(at) {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

function pageDiagnosis(now) {
  const lines = contacts.map((c) => `${clockText(c.at)} ${c.action} → ${c.result}${c.ms === undefined ? '' : ` (${(c.ms / 1000).toFixed(1)}초)`}`);
  let connected = false;
  try { connected = !!chrome.runtime.id; } catch (err) { /* 끊김 */ }
  return [
    `[Local Translate 원인] ${clockText(now)}`,
    navigator.userAgent,
    `페이지 연 때 ${clockText(pageLoadedAt)}, 마지막으로 돌아온 때 ${lastShownAt ? clockText(lastShownAt) : '없음'}, 확장 연결 ${connected ? '있음' : '없음'}`,
    '페이지가 보낸 것:', ...lines,
  ].join('\n');
}

// 버튼을 누르기 전에 미리 만들어 둔다 — 누른 뒤에 기다리면 Safari가 복사를 막는다
function prepareDiagnosis() {
  const page = pageDiagnosis(Date.now());
  diagnosis = `${page}\n확장의 기록: 읽지 못함`;
  try {
    chrome.storage.local.get('diagnosis', (data) => {
      const events = (data && data.diagnosis) || [];
      diagnosis = [page, '확장의 기록:', ...events.map((e) => `${clockText(e.at)} ${e.text}`)].join('\n');
    });
  } catch (err) { /* 연결이 끊긴 페이지 */ }
}

function copyText(text) {
  const byHand = () => {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
    withoutObserving(() => document.body.append(area));
    area.select();
    const ok = document.execCommand('copy');
    withoutObserving(() => area.remove());
    return ok;
  };
  if (!navigator.clipboard) return Promise.resolve(byHand()); // http 페이지
  return navigator.clipboard.writeText(text).then(() => true, byHand);
}

function copyDiagnosis() {
  copyText(diagnosis).then((ok) => showPageNotice(ok ? '원인을 복사했습니다.' : '복사하지 못했습니다.', !ok));
}

function reportNoAnswer(text) {
  prepareDiagnosis();
  showPageNotice(text, true, { label: '원인 복사', run: copyDiagnosis });
}

// 아이폰을 잠갔다 돌아오면 background가 멈춘 채로 남아 있을 수 있다. Safari는 30초쯤 뒤에야 그것을 끝내면서
// 빈 답을 주고, 그다음 메시지에서 새로 켠다(iOS 27.3 시뮬레이터 실측). 그래서 빈 답이면 다시 보낸다.
// 같은 메시지가 두 번 갈 수 있으므로 background가 두 번 받아도 괜찮은 것만 이것으로 보낼 것
const ANSWER_LIMIT_MS = 45000;
const ANSWER_RETRY_MS = [700, 1500, 3000, 5000, 5000]; // 빈 답이 잇달아 와도 켜질 시간을 준다
function sendUntilAnswered(message, done, isWanted = () => true, tried = 0) {
  let settled = false;
  const finish = (reply, isLast) => {
    if (settled || !isWanted()) return;
    settled = true;
    clearTimeout(timer);
    if (reply || isLast || tried >= ANSWER_RETRY_MS.length) done(reply);
    else setTimeout(() => { if (isWanted()) sendUntilAnswered(message, done, isWanted, tried + 1); }, ANSWER_RETRY_MS[tried]);
  };
  const timer = setTimeout(() => finish(undefined, true), ANSWER_LIMIT_MS);
  sendToBackground(message).then((reply) => finish(reply, false));
}

// 핑의 답: 전달되지 못한 결과가 있으면 받고, background가 요청을 잊었으면(종료 후 재기동) 다시 보낸다
function onSelectionPing(id, reply, request) {
  const job = textJobs().find((j) => j.id === id);
  if (!reply || !job || job.state !== 'waiting') return;
  if (reply.result) finishSelectionRequest(id, reply.result.text, reply.result.error);
  else if (reply.known === false && job.retries < SELECTION_MAX_RETRIES) {
    job.retries += 1;
    request();
  } else if (reply.known === false) {
    finishSelectionRequest(id, null, '번역 도중 Safari가 확장 프로그램을 멈췄습니다. 다시 시도해 주세요.');
  }
}

function finishSelectionRequest(id, text, error) {
  const job = textJobs().find((j) => j.id === id);
  if (!job || job.state !== 'waiting') return; // 이미 취소했거나 두 번 온 답
  stopJobPing(job);
  job.state = error ? 'error' : 'done';
  job.result = error || text;
  if (job.paragraph) { finishParagraph(job.paragraph, text, error); return; }
  // 보고 있던 글이면 바로 펼친다. 다른 말풍선을 읽거나 글을 선택하는 중이거나 지나친 글이면 알림으로
  if (!openJob && !selectionTarget && !document.hidden && isJobInView(job)) openBubble(job);
  else renderJobs();
}

function stopJobPing(job) {
  if (job.keepalive) job.keepalive.stop();
  job.keepalive = null;
  job.ping = null;
}

function isJobInView(job) {
  const box = rangeBox(job.range);
  return !!box && box.bottom - window.scrollY > 0 && box.top - window.scrollY < window.innerHeight;
}

function removeJob(job) {
  if (job.state === 'waiting') sendToBackground({ action: 'cancel-text', requestId: job.id });
  stopJobPing(job);
  selectionJobs = selectionJobs.filter((j) => j !== job);
  if (openJob === job) closeBubble();
  renderJobs();
}

// ── 표시: 밑줄 · 글 끝의 작은 표시 · 말풍선 · 알림 ──

function renderJobs() {
  withoutObserving(() => {
    paintUnderlines();
    for (const chip of document.querySelectorAll('.lm-selection-chip')) {
      if (!selectionJobs.some((j) => j.chip === chip)) fadeOut(chip);
    }
    selectionJobs.forEach(renderChip);
    renderToast();
  });
}

function canUnderline() {
  return typeof Highlight === 'function' && typeof CSS !== 'undefined' && !!CSS.highlights;
}

function paintUnderlines() {
  if (!canUnderline()) return;
  const ranges = selectionJobs.filter((j) => j.state !== 'error').map((j) => j.range);
  if (ranges.length > 0) CSS.highlights.set('lm-selection', new Highlight(...ranges));
  else CSS.highlights.delete('lm-selection');
}

// 기다리는 동안은 '번역 중 ×'. 끝나면 밑줄을 누르면 되므로 없애되, 밑줄을 누를 수 없는 글에는 '번역'을 남긴다
function renderChip(job) {
  const mode = job.state === 'waiting' ? 'waiting' : (needsChip(job) ? 'done' : '');
  if (job.chip && job.chipMode !== mode) {
    if (mode) job.chip.remove(); // 같은 자리에 새 표시가 바로 들어온다
    else fadeOut(job.chip);
    job.chip = null;
  }
  job.chipMode = mode;
  if (!mode) return;
  if (!job.chip) {
    job.chip = mode === 'waiting'
      ? makeSelectionUi('button', 'lm-selection-chip', () => removeJob(job))
      : makeSelectionUi('button', 'lm-selection-chip', () => (openJob === job ? closeBubble() : openBubble(job)));
    job.chip.textContent = mode === 'waiting' ? '번역 중… ×' : '번역';
    if (mode === 'waiting') job.chip.setAttribute('aria-label', '번역 취소');
    document.body.appendChild(job.chip);
  }
  placeChip(job);
}

function needsChip(job) {
  if (job.state === 'error') return false;
  const node = job.range.commonAncestorContainer;
  const el = node.nodeType === 1 ? node : node.parentElement;
  return !canUnderline() || !!(el && el.closest('a, button, label'));
}

function placeChip(job) {
  const width = job.chip.getBoundingClientRect().width;
  const left = Math.max(4, Math.min(job.box.right - window.scrollX, document.documentElement.clientWidth - width - 4));
  moveTo(job.chip, left, job.box.bottom - window.scrollY);
}

function queueJobRefresh() {
  if (refreshQueued || (selectionJobs.length === 0 && !(selectionTarget && selectionTarget.paragraphs.length > 0))) return;
  refreshQueued = true;
  requestAnimationFrame(() => {
    refreshQueued = false;
    withoutObserving(refreshJobPositions);
  });
}

function refreshJobPositions() {
  if (selectionTarget) showParagraphScopes(selectionTarget.paragraphs);
  for (const job of selectionJobs) {
    job.box = rangeBox(job.range) || job.box; // 글이 사라졌으면 마지막 자리에 둔다
    if (job.chip) placeChip(job);
  }
  const el = pageUi(BUBBLE_ID);
  if (el && openJob && bubbleOffset) {
    moveTo(el, openJob.box.left - window.scrollX + bubbleOffset.x, openJob.box.top - window.scrollY + bubbleOffset.y);
  }
}

function openBubble(job) {
  closeBubble();
  openJob = job;
  job.seen = true;
  job.box = rangeBox(job.range) || job.box;
  withoutObserving(() => {
    const el = makeSelectionUi('div', job.state === 'error' ? 'lm-error' : '');
    el.id = BUBBLE_ID;
    el.setAttribute('role', 'status');
    el.textContent = job.result;
    if (job.state === 'done') {
      const ask = makeSelectionUi('button', 'lm-bubble-ask', () => askAboutSelection(job));
      ask.textContent = '질문하기';
      el.appendChild(ask);
    }
    document.body.appendChild(el);
    placeNear(el, job.box, job.box.left);
    const at = el.getBoundingClientRect();
    bubbleOffset = { x: at.left - (job.box.left - window.scrollX), y: at.top - (job.box.top - window.scrollY) };
  });
  renderJobs();
}

function closeBubble() {
  const job = openJob;
  openJob = null;
  bubbleOffset = null;
  fadeOut(pageUi(BUBBLE_ID));
  // 다시 볼 게 없는 것은 잊는다: 실패했거나, 페이지가 그 글을 바꿔 밑줄이 사라진 것
  if (job && selectionJobs.includes(job) && (job.state === 'error' || job.range.collapsed)) removeJob(job);
}

function unseenJobs() {
  return selectionJobs.filter((j) => j.state !== 'waiting' && !j.seen);
}

function toastText(jobs) {
  const failed = jobs.filter((j) => j.state === 'error').length;
  if (jobs.length === 1) return failed ? '번역 실패 · 보기' : '번역 완료 · 보기';
  return failed ? `번역 ${jobs.length}개 · 실패 ${failed} · 보기` : `번역 ${jobs.length}개 완료 · 보기`;
}

function renderToast() {
  const jobs = unseenJobs();
  let el = pageUi(JOB_TOAST_ID);
  if (jobs.length === 0) { fadeOut(el); return; }
  if (!el) {
    el = makeSelectionUi('div', '');
    el.id = JOB_TOAST_ID;
    el.setAttribute('role', 'status');
    const close = makeSelectionUi('button', 'lm-toast-close', () => {
      unseenJobs().forEach((j) => { j.seen = true; });
      renderJobs();
    });
    close.textContent = '×';
    close.setAttribute('aria-label', '알림 닫기');
    el.append(makeSelectionUi('button', 'lm-toast-open', () => showJob(unseenJobs()[0])), close);
    document.body.appendChild(el);
  }
  el.classList.toggle('lm-failed', jobs.some((j) => j.state === 'error'));
  const label = toastText(jobs);
  if (el.firstChild.textContent !== label) el.firstChild.textContent = label;
}

// 그 글로 돌아가 말풍선을 연다
function showJob(job) {
  if (!job) return;
  if (!isJobInView(job)) {
    const node = job.range.startContainer;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (el && el.isConnected) el.scrollIntoView({ block: 'center', behavior: 'instant' }); // 안쪽 스크롤 영역까지
    const box = rangeBox(job.range);
    if (box && !isJobInView(job)) window.scrollTo({ top: box.top - window.innerHeight / 2, behavior: 'instant' });
  }
  if (!rangeBox(job.range)) { // 페이지가 그 글을 바꿨다 — 지금 화면에 보여준다
    job.box = { left: window.scrollX + 12, right: window.scrollX + 12, top: window.scrollY + window.innerHeight / 3, bottom: window.scrollY + window.innerHeight / 3 };
  }
  openBubble(job);
}

function removeSelectionButton() {
  selectionTarget = null;
  [SELECTION_BUTTON_ID, ASK_BUTTON_ID].forEach((id) => fadeOut(pageUi(id)));
  document.querySelectorAll('.lm-paragraph-scope').forEach(fadeOut);
}

// 페이지 이동·설정 끔 — 맡긴 번역까지 모두 그만둔다
function closeSelectionTranslate() {
  removeSelectionButton();
  closeBubble();
  selectionJobs.slice().forEach(removeJob);
}

// ── 질문하기 (챗봇) ──────────────────────────────────────
//
// 대화와 답은 background가 탭 단위로 갖고 있다. 여기는 보여주고 묻기만 하므로
// 다른 페이지로 옮겨도 새 페이지의 content script가 같은 대화를 이어서 보여준다.
// 화면은 닫힌 Shadow DOM 안에 둔다 — 사이트의 CSS와 섞이지 않고, 다른 사이트에서 나눈 대화를
// 지금 페이지의 스크립트가 읽지 못한다.

const CHAT_HOST_ID = 'lm-chat';
const CHAT_PAGE_MAX_CHARS = 300000;
const CHAT_SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME', 'NAV', 'ASIDE', 'FOOTER', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT',
]);
let chatUi = null;        // 만들어 둔 화면 요소들
let chatList = [];        // background가 준 이 탭의 대화. 최근 것이 앞
let chatOpen = false;
let chatView = 'talk';    // 'talk' | 'list'
let chatCurrent = null;   // 보고 있는 대화 id. null이면 지금 페이지에 대한 새 대화
let chatSize = {};         // 마우스로 바꾼 창 크기 {width, height}(storage의 chatSize). 없는 값은 기본 크기
let chatEffort = '';      // 다이얼로 마지막에 고른 값(질문 전용, storage의 chatEffort). 비면 설정의 Reasoning을 따른다
let chatQuote = null;     // 질문에 붙일 것: 선택한 글 { text, around } 또는 사진 { images: [{ el, src, image, text, around }] }
let chatDrawn = '';       // 마지막으로 그린 내용 — 같으면 다시 그리지 않아 선택과 스크롤이 유지된다
let chatDeleteArmed = null; // 확인을 기다리는 타이머
let chatSending = false;
const chatThinkOpen = new Set(); // 생각 내용을 펼쳐 둔 질문. 생각이 끝나도 저절로 접지 않는다
let chatScrollY = 0;

function setupChat() {
  // 새로고침 없이 주소가 바뀌는 사이트도 있으므로, 탭을 떠날 때 지금 주소를 알려 둔다
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && chatList.length > 0) sendToBackground({ action: 'chat-ping' });
  });
  const refresh = () => sendToBackground({ action: 'chat-list' }).then((r) => { if (r) applyChats(r.chats); });
  // 대화가 하나도 없으면 묻지 않는다 — 모든 페이지가 background를 깨우지 않도록
  if (chrome.extension && chrome.extension.inIncognitoContext) refresh(); // 저장하지 않으므로 물어봐야 안다
  else {
    chrome.storage.local.get('chats', (data) => {
      if (data && data.chats && Object.keys(data.chats).length > 0) refresh();
    });
  }
  window.addEventListener('pageshow', (e) => { if (e.persisted) refresh(); }); // 뒤로 가기로 되살아난 페이지
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (chatLauncherCalled) callChatLauncher();
    if (chatList.length > 0) refresh(); // 멈춘 background가 있으면 질문을 쓰는 동안 미리 깨어나게 한다
  });
  // 답을 기다리는 동안 background가 잠들지 않게 하고, 놓친 소식도 여기서 받는다
  setInterval(() => { if (isChatBusy(chatList)) refresh(); }, KEEPALIVE_INTERVAL_MS);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fitChatToKeyboard);
    window.visualViewport.addEventListener('scroll', fitChatToKeyboard);
  }
}

function isChatHost(node) {
  return !!node && node.id === CHAT_HOST_ID;
}

function isChatBusy(list) {
  return list.some((c) => c.turns.some((t) => t.state === 'waiting'));
}

function chatPageUrl() {
  return location.href.split('#')[0];
}

function applyChats(list) {
  chatList = list || [];
  if (chatCurrent && !chatList.some((c) => c.id === chatCurrent)) chatCurrent = null;
  markChatSeen();
  renderChat();
}

function applyChatDelta({ chatId, turnId, answer, phase, thinking, thinkMs }) {
  const chat = chatList.find((c) => c.id === chatId);
  const turn = chat && chat.turns.find((t) => t.id === turnId);
  if (!turn || turn.state !== 'waiting') return;
  Object.assign(turn, { answer, phase, thinking: thinking || '', thinkMs: thinkMs || 0 });
  if (chatLauncherLabel(chatList, settings.chatButton !== false) !== lastLauncherLabel) renderChatLauncher();
  if (chatOpen && chatCurrent === chatId) renderAnswer(turn);
}

function markChatSeen() {
  const chat = chatOpen && !document.hidden && chatList.find((c) => c.id === chatCurrent);
  if (!chat || !chat.turns.some((t) => t.state !== 'waiting' && !t.seen)) return;
  chat.turns.forEach((t) => { if (t.state !== 'waiting') t.seen = true; });
  sendToBackground({ action: 'chat-seen', chatId: chat.id });
}

// mode 'ask': 지금 페이지에 묻는다 / 'resume': 진행 중이거나 최근의 대화를 본다
function openChat(mode, quote) {
  if (stopPicking) stopPicking();
  closeBubble();
  removeSelectionButton();
  chatOpen = true;
  chatView = 'talk';
  chatQuote = quote || (attachedImages().length > 0 ? chatQuote : null); // 붙여 둔 사진은 창을 내려도 남는다
  chatCurrent = pickChat(chatList, mode, chatPageUrl());
  chatDrawn = '';
  markChatSeen();
  renderChat();
  renderPageButton();
  // 긴 답도 처음부터 읽도록 마지막 질문을 맨 위에
  const last = chatUi.body.lastElementChild;
  if (last) chatUi.body.scrollTop += last.getBoundingClientRect().top - chatUi.body.getBoundingClientRect().top - 14;
  fitChatToKeyboard(); // 지난번에 키보드가 있던 자리가 남아 있을 수 있다
  focusChatInput();
}

// 터치 기기는 입력칸을 직접 눌러야 키보드가 올라온다 — 미리 둔 질문을 누를 수도 있고,
// 창과 키보드가 함께 올라오면 창이 중간에 한 번 더 튄다
function focusChatInput() {
  if (!isTouchDevice()) chatUi.input.focus({ preventScroll: true });
}

function pickChat(list, mode, url) {
  const unread = (c) => c.turns.some((t) => t.state === 'waiting' || !t.seen);
  const here = list.find((c) => c.url === url);
  const chosen = mode === 'ask' ? here : (list.find(unread) || here || list[0]);
  return chosen ? chosen.id : null;
}

function closeChat() {
  chatOpen = false;
  clearTimeout(chatDeleteArmed);
  chatDeleteArmed = null;
  if (chatUi) chatUi.input.blur(); // 창이 내려가는 동안 키보드가 남지 않게
  wakePageButton(); // 창이 어디로 갔는지 알 수 있게 버튼을 잠시 보여준다
  renderPageButton();
  renderChat();
}

function askAboutSelection(target) {
  const quote = { text: target.text.slice(0, SELECTION_MAX_CHARS), around: passageAround(target.el, target.text) };
  window.getSelection().removeAllRanges();
  openChat('ask', quote);
}

// 선택한 글의 앞뒤. 한 문단으로 부족하면 바깥 요소까지 넓힌다
function passageAround(el, text) {
  let holder = el;
  while (holder && holder.parentElement && holder !== document.body && holder.textContent.length < text.length + 800) holder = holder.parentElement;
  if (!holder) return '';
  const whole = readableText(holder);
  const at = whole.replace(/\s/g, ' ').indexOf(text.replace(/\s/g, ' ').slice(0, 40));
  return at < 0 ? whole.slice(0, 1800) : whole.slice(Math.max(0, at - 900), at + text.length + 900);
}

// 읽을 글만 모은다: 메뉴·꼬리말·버튼과 보이지 않는 것은 뺀다
function readableText(root, image) {
  const out = [];
  const visit = (node) => {
    if (node === image) { out.push(IMAGE_MARK); return; }
    if (node.nodeType === 3) { out.push(node.nodeValue.replace(/\s+/g, ' ')); return; }
    if (node.nodeType !== 1 || CHAT_SKIP_TAGS.has(node.tagName.toUpperCase())) return;
    if (/^lm-/.test(node.id) || /lm-paragraph-bar/.test(node.className) || node.getAttribute('aria-hidden') === 'true') return;
    if (/^(navigation|banner|contentinfo|complementary|search)$/.test(node.getAttribute('role') || '')) return;
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return;
    const block = !/^(inline|contents)/.test(style.display) || node.tagName === 'BR';
    if (block) out.push('\n');
    if (node.tagName === 'PRE') out.push(node.textContent);
    else node.childNodes.forEach(visit);
    if (block) out.push('\n');
  };
  visit(root);
  return out.join('').replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ── 사진에 질문하기 ──

const IMAGE_BUTTON_ID = 'lm-image-button';
const IMAGE_BUTTON_IDLE_MS = 2000;
const IMAGE_BUTTON_SIZE = 36; // content.css와 같게
const IMAGE_PICK_ID = 'lm-image-pick';
const IMAGE_MARKS_ID = 'lm-image-marks';
const IMAGE_MARK = '[IMAGE]';
const IMAGE_MAX = 5; // 한 질문에 붙이는 사진 수
let hoveredImage = null;
let imageButtonIdleTimer = null;
let stopPicking = null; // 사진을 고르는 중이면 그만두는 함수

function setupImageButton() {
  document.addEventListener('mouseover', (e) => {
    if (isTouchDevice() || settings.imageButton === false || stopPicking) return;
    if (e.target.id === IMAGE_BUTTON_ID) return;
    const img = isChatHost(e.target) ? null : pageImageAt(e.target, e.clientX, e.clientY);
    if (img === hoveredImage) return;
    if (img && !(chatOpen && isAttached(img))) showImageButton(img); else hideImageButton();
  }, { passive: true });
  document.addEventListener('mousemove', wakeImageButton, { capture: true, passive: true });
  document.addEventListener('scroll', hideImageButton, { capture: true, passive: true });
}

// 마우스를 멈추고 사진을 보는 동안에는 비켜 준다 (버튼을 가리키는 중에는 CSS가 보이게 둔다)
function wakeImageButton() {
  const el = hoveredImage && pageUi(IMAGE_BUTTON_ID);
  if (!el) return;
  clearTimeout(imageButtonIdleTimer);
  el.classList.remove('lm-idle');
  imageButtonIdleTimer = setTimeout(() => el.classList.add('lm-idle'), IMAGE_BUTTON_IDLE_MS);
}

// 사진 위에 투명한 요소를 덮어 두는 사이트가 많아 바로 아래까지 본다
function pageImageAt(target, x, y, anySize) {
  const img = [target, ...document.elementsFromPoint(x, y).slice(0, 4)].find((el) => el && el.tagName === 'IMG');
  return img && isAskableImage(img, anySize) ? img : null;
}

// 아이콘과 아직 안 불러온 사진은 뺀다
function isAskableImage(img, anySize) {
  const box = img.getBoundingClientRect();
  return (anySize || (box.width >= 120 && box.height >= 80)) && img.naturalWidth > 1 && /^(https?|data|blob):/.test(img.currentSrc || img.src);
}

function showImageButton(img) {
  hideImageButton();
  hoveredImage = img;
  const box = img.getBoundingClientRect();
  withoutObserving(() => {
    const el = makeSelectionUi('button', '', () => askAboutImage(img));
    el.id = IMAGE_BUTTON_ID;
    el.append(chatIcon());
    const canvas = document.createElement('canvas');
    el.setAttribute('aria-label', '이 사진에 질문하기');
    document.body.appendChild(el);
    // 사진이 화면 밖으로 나가 있어도 보이는 부분의 오른쪽 위에
    const left = Math.min(box.right, document.documentElement.clientWidth) - IMAGE_BUTTON_SIZE - 8;
    const top = Math.max(box.top, 0) + 8;
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    try {
      paintGlass(canvas, img, left, top, IMAGE_BUTTON_SIZE);
      el.prepend(canvas);
      el.classList.add('lm-glass');
    } catch (err) { /* 그릴 수 없는 사진 — CSS의 흐린 유리로 남는다 */ }
  });
  wakeImageButton();
}

// Safari는 backdrop-filter로 배경을 휘게 하지 못한다(url()을 받고도 무시 — Safari 27 확인).
// 버튼 뒤는 늘 사진이므로 그 부분을 캔버스에 옮겨 그리며 가장자리를 렌즈처럼 휜다.
// 픽셀을 읽지 않으므로 다른 서버의 사진이어도 된다
function paintGlass(canvas, img, left, top, size) {
  const ratio = Math.max(2, window.devicePixelRatio || 1);
  const n = Math.round(size * ratio);
  const c = n / 2;
  const flat = document.createElement('canvas');
  flat.width = flat.height = canvas.width = canvas.height = n;
  const at = paintedImageBox(img);
  flat.getContext('2d').drawImage(img, (at.x - left) * ratio, (at.y - top) * ratio, at.width * ratio, at.height * ratio);

  const g = canvas.getContext('2d');
  // 바깥 원부터 안쪽으로 겹쳐 그린다. 원마다 확대율이 달라 배경이 휘어 보인다
  for (let r = c; r > 0; r--) {
    const zoom = 1 / glassBend(r / c);
    g.save();
    g.beginPath();
    g.arc(c, c, r, 0, Math.PI * 2);
    g.clip();
    g.setTransform(zoom, 0, 0, zoom, c - c * zoom, c - c * zoom);
    g.drawImage(flat, 0, 0);
    g.restore();
  }
  g.beginPath();
  g.arc(c, c, c, 0, Math.PI * 2);
  g.fillStyle = 'rgba(18, 18, 26, 0.34)'; // 밝은 사진에서도 흰 아이콘이 보이게
  g.fill();
  const shine = g.createLinearGradient(0, 0, n, n);
  [[0, 0.95], [0.35, 0.2], [0.65, 0.12], [1, 0.7]].forEach(([stop, alpha]) => shine.addColorStop(stop, `rgba(255, 255, 255, ${alpha})`));
  g.beginPath();
  g.arc(c, c, c - ratio * 0.6, 0, Math.PI * 2);
  g.lineWidth = ratio * 1.2;
  g.strokeStyle = shine;
  g.stroke();
}

// 중심에서의 거리(0~1)마다 배경을 얼마나 안쪽에서 가져올지. 가운데는 그대로, 가장자리는 되비친다
function glassBend(distance) {
  const edge = Math.max(0, (distance - 0.45) / 0.55);
  return 1 - 0.5 * edge * edge;
}

// 사진이 화면에 실제로 그려지는 자리 — object-fit이 있으면 요소의 자리와 다르다
function paintedImageBox(img) {
  const box = img.getBoundingClientRect();
  const style = getComputedStyle(img);
  const px = (name) => parseFloat(style[name]) || 0;
  const x = box.left + px('borderLeftWidth') + px('paddingLeft');
  const y = box.top + px('borderTopWidth') + px('paddingTop');
  const w = box.right - px('borderRightWidth') - px('paddingRight') - x;
  const h = box.bottom - px('borderBottomWidth') - px('paddingBottom') - y;
  if (!style.objectFit || style.objectFit === 'fill') return { x, y, width: w, height: h };
  const contain = Math.min(w / img.naturalWidth, h / img.naturalHeight);
  const scale = {
    cover: Math.max(w / img.naturalWidth, h / img.naturalHeight), contain, none: 1, 'scale-down': Math.min(1, contain),
  }[style.objectFit];
  const width = img.naturalWidth * scale;
  const height = img.naturalHeight * scale;
  const [ox, oy] = (style.objectPosition || '50% 50%').split(' ');
  const offset = (value, room) => (/%$/.test(value) ? (room * parseFloat(value)) / 100 : parseFloat(value) || 0);
  return { x: x + offset(ox, w - width), y: y + offset(oy, h - height), width, height };
}

function hideImageButton() {
  hoveredImage = null;
  fadeOut(pageUi(IMAGE_BUTTON_ID));
}

function attachedImages() {
  return (chatQuote && chatQuote.images) || [];
}

function isAttached(img) {
  return attachedImages().some((i) => i.src === imageSource(img));
}

function imageSource(img) {
  return img.currentSrc || img.src;
}

// 고른 사진이 지금 화면에 보이는가. 슬라이드는 사진을 잘라 숨기거나 같은 요소에 다른 사진을 넣는다
function isImageShowing({ el, src }, box) {
  if (!el.isConnected || imageSource(el) !== src) return false;
  const middle = (from, to, max) => (Math.max(from, 0) + Math.min(to, max)) / 2;
  return document.elementsFromPoint(middle(box.left, box.right, window.innerWidth), middle(box.top, box.bottom, window.innerHeight)).includes(el);
}

function detachImage(item) {
  const images = attachedImages().filter((i) => i !== item);
  chatQuote = images.length > 0 ? { images } : null;
}

// 앞서 붙인 사진이 있으면 그 뒤에 더한다. 못 붙이면 그 이유
function attachImage(img) {
  const image = imageAddress(img);
  if (!image) return '이 사진은 가져올 수 없어요';
  if (isAttached(img)) return '';
  if (attachedImages().length >= IMAGE_MAX) return `사진은 ${IMAGE_MAX}장까지 붙일 수 있어요`;
  const caption = img.closest('figure') && img.closest('figure').querySelector('figcaption');
  const text = ((caption && caption.textContent) || img.alt || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  chatQuote = { images: [...attachedImages(), { el: img, src: imageSource(img), image, text, around: textAroundImage(img) }] };
  return '';
}

function askAboutImage(img) {
  hideImageButton();
  const problem = attachImage(img);
  if (problem) showPageNotice(problem);
  if (!problem || attachedImages().length > 0) openChat('ask', chatQuote);
}

// blob: 주소는 이 페이지에서만 열리므로 여기서 바꿔 둔다
function imageAddress(img) {
  const src = img.currentSrc || img.src;
  if (!src.startsWith('blob:')) return src;
  const scale = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  try {
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.88);
  } catch (err) {
    return '';
  }
}

function textAroundImage(img) {
  let holder = img.parentElement;
  while (holder && holder.parentElement && holder !== document.body && holder.textContent.length < 1600) holder = holder.parentElement;
  const whole = holder ? readableText(holder, img) : '';
  const at = whole.indexOf(IMAGE_MARK);
  return at < 0 ? '' : whole.slice(Math.max(0, at - 900), at + 900);
}

// 터치 기기에는 마우스가 없고 길게 누르기는 iOS 메뉴가 쓴다 → 창을 잠시 내리고 누르는 사진을 받는다.
// 여러 장을 고를 수 있고, 고른 사진을 다시 누르면 빠진다. '잠시 멈춤'은 사진 위에 놓인 페이지의 버튼
// (슬라이드 넘기기 등)을 누르기 위한 것 — 멈춘 동안에는 누른 것이 페이지로 그대로 간다
function startImagePick() {
  closeChat();
  let start = null;
  let paused = false;
  const marks = chatEl('div', 'lm-selection-ui');
  marks.id = IMAGE_MARKS_ID;
  const drawMarks = () => withoutObserving(() => marks.replaceChildren(...attachedImages().map((item, i) => {
    const mark = chatEl('span', '', String(i + 1));
    const box = item.el.getBoundingClientRect();
    if (!isImageShowing(item, box)) mark.style.display = 'none';
    for (const side of ['left', 'top', 'width', 'height']) mark.style[side] = `${box[side]}px`;
    return mark;
  })));
  const say = (problem) => {
    const n = attachedImages().length;
    withoutObserving(() => { bar.textContent = `${problem || (paused ? '잠시 멈췄어요' : n > 0 ? `${n}장 골랐어요` : '질문할 사진을 누르세요 (여러 장 가능)')} · ${n > 0 ? '완료' : '취소'}`; });
    drawMarks();
  };
  const pick = (e, x, y) => {
    if (paused || !e.isTrusted || isOwnSelectionUi(e.target)) return;
    e.preventDefault(); // 사진에 걸린 링크로 넘어가지 않게
    e.stopPropagation();
    const img = pageImageAt(e.target, x, y, true); // 직접 골랐으니 작아도 받는다
    if (!img) { say('여기에는 고를 수 있는 사진이 없어요'); return; }
    const chosen = attachedImages().find((i) => i.src === imageSource(img));
    if (chosen) detachImage(chosen);
    say(chosen ? '' : attachImage(img));
  };
  const onStart = (e) => { const t = e.touches[0]; start = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null; };
  const onEnd = (e) => {
    const t = e.changedTouches[0];
    if (start && Math.hypot(t.clientX - start.x, t.clientY - start.y) < 10) pick(e, t.clientX, t.clientY); // 스크롤은 그대로 둔다
  };
  const onClick = (e) => pick(e, e.clientX, e.clientY);
  const onKey = (e) => { if (e.key === 'Escape') finish(); };
  const finish = () => openChat('ask'); // openChat이 stopPicking을 부른다. 고른 사진은 chatQuote에 있다
  const bar = makeSelectionUi('button', 'lm-pick-done', finish);
  const pause = makeSelectionUi('button', 'lm-pick-pause', () => {
    paused = !paused;
    withoutObserving(() => {
      pause.textContent = paused ? '이어서 고르기' : '잠시 멈춤';
      panel.classList.toggle('lm-paused', paused);
    });
    say('');
  });
  pause.textContent = '잠시 멈춤';
  const panel = chatEl('div', 'lm-selection-ui');
  panel.id = IMAGE_PICK_ID;
  panel.append(pause, bar);
  const watch = setInterval(drawMarks, 300); // 슬라이드가 넘어가면 표시도 따라가게
  stopPicking = () => {
    stopPicking = null;
    clearInterval(watch);
    document.removeEventListener('touchstart', onStart, true);
    document.removeEventListener('touchend', onEnd, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('scroll', drawMarks, true);
    window.removeEventListener('resize', drawMarks);
    fadeOut(panel);
    fadeOut(marks);
  };
  document.addEventListener('touchstart', onStart, { capture: true, passive: true });
  document.addEventListener('touchend', onEnd, { capture: true, passive: false });
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('scroll', drawMarks, { capture: true, passive: true });
  window.addEventListener('resize', drawMarks);
  withoutObserving(() => document.body.append(marks, panel));
  say('');
}

function chatPageText() {
  const mains = document.querySelectorAll('main, [role="main"]');
  const articles = document.querySelectorAll('article');
  const root = mains.length === 1 ? mains[0] : (articles.length === 1 ? articles[0] : document.body);
  let text = readableText(root);
  if (text.length < 200 && root !== document.body) text = readableText(document.body);
  if (text.length < 200) text = document.body.innerText.trim(); // 전부 걸러졌다 — 있는 그대로
  return text.slice(0, CHAT_PAGE_MAX_CHARS);
}

// preset: 미리 만들어 둔 질문. 없으면 입력한 글을 보낸다
function sendQuestion(preset) {
  const question = preset || chatUi.input.value.trim();
  if (!question || chatSending) return;
  chatSending = true;
  const sent = chatQuote;
  const message = { action: 'chat-ask', askId: newRequestId(), chatId: chatCurrent, question, quote: (chatQuote && chatQuote.text) || '', around: (chatQuote && chatQuote.around) || '', images: attachedImages().map(({ image, text, around }) => ({ image, text, around })), effort: currentChatEffort() };
  if (!chatCurrent) message.page = { url: chatPageUrl(), title: document.title.trim() || location.hostname, text: chatPageText() };
  const slow = setTimeout(() => {
    chatUi.hint.className = 'hint wait';
    chatUi.hint.textContent = '확장 프로그램을 깨우는 중입니다. 켜지면 바로 보냅니다.';
  }, 1500);
  sendUntilAnswered(message, (r) => {
    clearTimeout(slow);
    chatUi.hint.className = 'hint';
    chatUi.hint.textContent = '';
    chatSending = false;
    if (!r) { showChatNoAnswer(); return; }
    if (!preset) chatUi.input.value = '';
    growChatInput();
    if (isTouchDevice()) chatUi.input.blur(); // 키보드를 내려 답이 보이게
    if (chatQuote === sent) chatQuote = null; // 보낸 글·사진은 대화에 남아 있어 이어서 물을 수 있다
    chatCurrent = r.chatId;
    chatView = 'talk';
    applyChats(r.chats);
    chatUi.body.scrollTop = chatUi.body.scrollHeight;
  });
}

function showChatNoAnswer() {
  prepareDiagnosis();
  const copy = chatEl('button', 'copy', '원인 복사');
  copy.type = 'button';
  copy.addEventListener('click', () => copyText(diagnosis).then((ok) => { copy.textContent = ok ? '복사했습니다' : '복사하지 못했습니다'; }));
  chatUi.hint.replaceChildren('확장 프로그램이 응답하지 않습니다. 페이지를 새로 고쳐 주세요. ', copy);
}

// ── 화면 ──

function chatLauncherLabel(list, offerNew) {
  if (isChatBusy(list)) {
    return list.some((c) => c.turns.some((t) => t.state === 'waiting' && t.phase === 'writing')) ? '답변 중…' : '생각 중…';
  }
  const unread = list.find((c) => c.turns.some((t) => !t.seen)); // 버튼을 누르면 열리는 대화(pickChat)
  if (unread) return unread.turns.filter((t) => !t.seen).pop().state === 'error' ? '답변 실패' : '답변 완료';
  if (list.length > 0) return '대화';
  return offerNew ? '질문' : '';
}

function phaseText(turn) {
  if (turn.phase === 'reading') return turn.images.length > 0 ? '사진을 보는 중…' : '글을 읽는 중…';
  if (turn.phase === 'thinking') return turn.thinking ? '' : '생각 중…'; // 생각 내용이 오면 답 위의 줄이 대신 알린다
  return turn.phase === 'writing' ? '' : '차례를 기다리는 중…';
}

// 답의 마크다운을 블록 목록으로 나눈다. 화면에 필요한 만큼만 읽는 작은 해석기이고,
// 아직 써지는 중인 글(닫히지 않은 코드 블록, 반만 온 표)도 그대로 받는다
function markdownBlocks(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let indents = []; // 목록의 들여쓰기 단계
  let last = null; // 다음 줄을 이어 붙일 문단이나 목록 항목
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      if (last && last.type === 'text') last = null;
      continue;
    }
    const fence = line.match(/^(\s*)(`{3,}|~{3,})[^`]*$/);
    if (fence) {
      const code = [];
      const isEnd = (l) => l.trim().startsWith(fence[2]) && !l.trim().replace(/[`~]/g, '');
      while (++i < lines.length && !isEnd(lines[i])) code.push(lines[i].startsWith(fence[1]) ? lines[i].slice(fence[1].length) : lines[i]);
      blocks.push({ type: 'code', text: code.join('\n') });
      last = null;
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/);
    const rule = /^\s*(?:-(?:\s*-){2,}|\*(?:\s*\*){2,}|_(?:\s*_){2,})\s*$/.test(line);
    const quote = /^\s*>/.test(line);
    const table = line.includes('|') && (lines[i + 1] || '').includes('|') && /^[\s|:-]*-[\s|:-]*$/.test(lines[i + 1]);
    const item = line.match(/^(\s*)([-*+•]|\d{1,3}[.)])\s+(.*)$/);
    if (heading || rule || quote || table) {
      indents = [];
      last = null;
      if (heading) blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] });
      else if (rule) blocks.push({ type: 'rule' });
      else if (quote) {
        const inner = [];
        for (; i < lines.length && /^\s*>/.test(lines[i]); i++) inner.push(lines[i].replace(/^\s*>\s?/, ''));
        i--;
        blocks.push({ type: 'quote', blocks: markdownBlocks(inner.join('\n')) });
      } else {
        const rows = [tableCells(line)];
        for (i += 2; i < lines.length && lines[i].includes('|'); i++) rows.push(tableCells(lines[i]));
        i--;
        blocks.push({ type: 'table', rows });
      }
    } else if (item) {
      const indent = item[1].replace(/\t/g, '    ').length;
      indents = indents.filter((n) => n < indent).concat(indent);
      last = { type: 'item', depth: indents.length - 1, mark: /\d/.test(item[2]) ? item[2] : '•', text: item[3] };
      blocks.push(last);
    } else if (last && (last.type === 'text' || /^\s/.test(line) || lines[i - 1].trim())) {
      last.text += '\n' + line.trim();
    } else {
      indents = [];
      last = { type: 'text', text: line.trim() };
      blocks.push(last);
    }
  }
  return blocks;
}

// 써지는 중인 마지막 줄의 굵은 글씨는 닫는 기호가 오기 전이라 **가 그대로 보인다 — 미리 닫는다
function closeBold(text) {
  const open = text.replace(/\*+$/, '');
  const line = open.slice(open.lastIndexOf('\n') + 1);
  return line.split('**').length % 2 ? open : `${open.trimEnd()}**`;
}

function tableCells(line) {
  const cells = line.trim().replace(/^\|/, '').replace(/\\\|/g, '\u0000').replace(/\|$/, '').split('|');
  return cells.map((cell) => cell.replace(/\u0000/g, '|').trim());
}

// 줄 안의 서식. 주소는 누를 수 없는 글로만 보여주고 사진은 불러오지 않는다 —
// 페이지에 숨은 지시가 답에 주소를 끼워 넣어 내용을 빼돌리는 길을 막는다
function markdownInline(text, style = '') {
  const parts = [];
  const add = (t, s) => {
    const prev = parts[parts.length - 1];
    if (prev && prev.style === s) prev.text += t;
    else if (t) parts.push({ text: t, style: s });
  };
  const pattern = /\\([\\`*_~|#[\]])|`([^`\n]+)`|\*\*(?!\s)((?:[^*]|\*(?!\*)|\*(?=\*\*(?!\*)))+?)\*\*(?!\*)|~~(?!\s)([^~]+)~~|\*(?![\s*])([^*\n]*[^*\s])\*|!?\[([^\]\n]*)\]\((https?:[^\s)]+)[^)\n]*\)|<br\s*\/?>/gi;
  let at = 0;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    add(text.slice(at, m.index), style);
    at = pattern.lastIndex;
    const nest = (t, name) => markdownInline(t, `${style} ${name}`.trim()).forEach((p) => add(p.text, p.style));
    if (m[1]) add(m[1], style);
    else if (m[2]) add(m[2], `${style} code`.trim());
    else if (m[3]) nest(m[3], 'bold');
    else if (m[4]) nest(m[4], 'strike');
    else if (m[5]) {
      // 2*3*4 같은 곱셈은 기울임이 아니다
      if (/\w/.test(text[m.index - 1] || '') || /\w/.test(text[at] || '')) add(m[0], style);
      else nest(m[5], 'italic');
    } else if (m[7]) add(m[6] && m[6] !== m[7] ? `${m[6]} (${m[7]})` : m[7], style);
    else add('\n', style);
  }
  add(text.slice(at), style);
  return parts;
}

function answerInline(el, text) {
  el.append(...markdownInline(text).map((p) => (p.style ? chatEl('span', p.style, p.text) : document.createTextNode(p.text))));
  return el;
}

function answerBlock(block) {
  if (block.type === 'code') {
    const pre = chatEl('pre', '');
    pre.append(chatEl('code', '', block.text));
    return pre;
  }
  if (block.type === 'rule') return chatEl('hr', '');
  if (block.type === 'heading') return answerInline(chatEl(block.level <= 2 ? 'h3' : 'h4', ''), block.text);
  if (block.type === 'quote') {
    const quote = chatEl('blockquote', '');
    quote.append(...block.blocks.map(answerBlock));
    return quote;
  }
  if (block.type === 'table') {
    const scroller = chatEl('div', 'table');
    const table = chatEl('table', '');
    block.rows.forEach((cells, i) => {
      const row = chatEl('tr', '');
      row.append(...cells.map((cell) => answerInline(chatEl(i ? 'td' : 'th', ''), cell)));
      table.append(row);
    });
    scroller.append(table);
    return scroller;
  }
  const el = chatEl('div', block.type === 'item' ? 'li' : 'p');
  if (block.type === 'item') {
    el.style.setProperty('--depth', Math.min(block.depth, 4));
    el.append(chatEl('span', 'mark', block.mark), ' ');
  }
  return answerInline(el, block.text);
}

function chatEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function chatButton(className, text, onPress) {
  const el = chatEl('button', className, text);
  el.type = 'button';
  el.addEventListener('click', (e) => { if (e.isTrusted) onPress(); });
  return el;
}

const PHOTO_ICON = 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM21 15l-5-5L5 21M10 8.5a1.5 1.5 0 1 1-3 0a1.5 1.5 0 0 1 3 0';

function buildChatUi() {
  const host = document.createElement('div');
  host.id = CHAT_HOST_ID;
  host.setAttribute('translate', 'no');
  const root = host.attachShadow({ mode: 'closed' });
  // adoptedStyleSheets는 페이지의 CSP(style-src)에 막히지 않는다
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CHAT_CSS);
    root.adoptedStyleSheets = [sheet];
  } catch (err) {
    root.appendChild(chatEl('style', '', CHAT_CSS));
  }
  // 입력이 사이트의 단축키(j, k, / 등)로 새지 않게 한다
  for (const type of ['keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'paste', 'copy', 'click', 'mousedown', 'pointerdown', 'touchstart']) {
    host.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
  }

  const ui = { host };
  ui.launcher = chatButton('launcher', '', () => openChat(chatList.length > 0 ? 'resume' : 'ask'));
  // 두 번 톡 치기로 페이지가 확대되지 않도록 터치는 touchend에서 받는다 (페이지 버튼과 같은 이유)
  ui.launcher.addEventListener('touchend', (e) => {
    e.preventDefault();
    if (e.isTrusted) openChat(chatList.length > 0 ? 'resume' : 'ask');
  });

  ui.panel = chatEl('div', 'panel');
  ui.panel.hidden = true;
  ui.panel.setAttribute('role', 'dialog');
  ui.panel.setAttribute('aria-label', '질문하기');
  const head = chatEl('div', 'head');
  ui.listButton = chatButton('text', '목록', () => { chatView = chatView === 'list' ? 'talk' : 'list'; renderChat(); });
  ui.title = chatEl('div', 'title');
  ui.remove = chatButton('text', '지우기', () => {
    clearTimeout(chatDeleteArmed);
    if (!chatDeleteArmed) {
      chatDeleteArmed = setTimeout(() => { chatDeleteArmed = null; renderChat(); }, 4000);
      renderChat();
      return;
    }
    chatDeleteArmed = null;
    sendToBackground({ action: 'chat-delete', chatId: chatCurrent }).then((r) => { if (r) applyChats(r.chats); });
  });
  const close = chatButton('text', '내리기', closeChat);
  head.append(ui.listButton, ui.title, ui.remove, close);
  setupChatDrag(head, ui.panel);

  ui.body = chatEl('div', 'body');
  ui.quote = chatEl('div', 'quote-bar');
  ui.quoteText = chatEl('div', 'quote-text');
  const dropQuote = chatButton('text', '×', () => { chatQuote = null; renderChat(); });
  dropQuote.setAttribute('aria-label', '인용 빼고 페이지 전체에 질문');
  ui.dropQuote = dropQuote;
  ui.quoteImages = chatEl('div', 'quote-images');
  ui.quote.append(ui.quoteImages, ui.quoteText, dropQuote);
  ui.elsewhere = chatButton('elsewhere', '이 페이지에 질문하기', () => { chatCurrent = null; renderChat(); focusChatInput(); });
  const form = chatEl('div', 'form');
  ui.input = chatEl('textarea');
  ui.input.rows = 1;
  ui.input.setAttribute('aria-label', '질문');
  ui.input.addEventListener('input', () => { growChatInput(); renderChatPresets(); });
  // iOS는 입력칸을 보이게 하려고 페이지를 스크롤한다 — 키보드가 내려가면 읽던 자리로 되돌린다
  ui.input.addEventListener('focus', () => { chatScrollY = window.scrollY; });
  ui.input.addEventListener('blur', () => {
    if (isTouchDevice()) setTimeout(() => window.scrollTo({ top: chatScrollY, behavior: 'instant' }), 50);
  });
  ui.input.addEventListener('keydown', (e) => {
    // 한글 조합 중의 Enter는 글자를 확정하는 키다
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229 || isTouchDevice()) return;
    e.preventDefault();
    if (e.isTrusted) sendQuestion();
  });
  ui.send = chatButton('send', '보내기', () => sendQuestion());
  ui.dial = buildEffortDial();
  ui.photo = chatButton('photo', '', startImagePick);
  ui.photo.title = '사진 고르기';
  ui.photo.setAttribute('aria-label', '사진 고르기');
  ui.photo.append(svgIcon(PHOTO_ICON));
  form.append(ui.dial.el, ui.photo, ui.input, ui.send);
  ui.hint = chatEl('div', 'hint');
  ui.presets = chatEl('div', 'presets');
  ui.panel.append(head, ui.body, ui.elsewhere, ui.quote, ui.presets, form, ui.hint);
  ui.panel.append(...['top', 'left', 'corner'].map((side) => chatGrip(side, ui.panel)));
  applyChatSize(ui.panel);
  ui.panel.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.isComposing) closeChat(); });
  ui.launcher.append(launcherIcon());
  root.append(ui.launcher, ui.panel);
  ui.answers = new Map(); // turnId → 답을 그린 요소
  return ui;
}

// ── 생각 정도 다이얼 ──
//
// 번역은 빠르게, 질문은 깊게 쓰고 싶을 때를 위한 것. 누른 채 위로 밀면 펼쳐진 목록에서 골라진다.
// 화면 맨 아래에 있어 아래로는 끌 자리가 없으므로 목록은 위로 펼친다. 톡 치면 한 칸씩, 휠과 화살표 키로도 바뀐다

const CHAT_EFFORTS = [['none', 'off'], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max']];
const DIAL_STEP = 22; // 목록 한 줄의 높이(px) — CSS의 .level과 같게
const DIAL_FINGER = 24; // 고르는 줄이 손가락에 가리지 않게 이만큼 위를 가리킨다

function currentChatEffort() {
  return chatEffort || settings.reasoningEffort || 'none';
}

// 목록의 아래 끝에서 몇 번째 줄인지. 목록보다 아래(아직 다이얼 위)면 -1
function dialLevelAt(y, bottom, count) {
  if (y > bottom + 6) return -1;
  return Math.max(0, Math.min(count - 1, Math.floor((bottom - y) / DIAL_STEP)));
}

function buildEffortDial() {
  const el = chatEl('div', 'dial');
  el.tabIndex = 0;
  el.title = '질문에만 쓰는 effort(생각하는 정도) — 누른 채 위로 밀어서 고르기';
  for (const [name, value] of [['role', 'slider'], ['aria-label', '생각 정도'], ['aria-valuemin', 0], ['aria-valuemax', CHAT_EFFORTS.length - 1]]) el.setAttribute(name, value);
  const current = chatEl('span', 'dial-value');
  const list = chatEl('div', 'levels');
  const rows = CHAT_EFFORTS.map(([, label]) => chatEl('span', 'level', label));
  list.append(...rows.slice().reverse()); // 깊은 단계가 위
  el.append(chatEl('span', 'dial-name', 'effort'), current, list);

  let level = 0;
  let drag = null;
  let wheel = 0;
  let foldTimer = null;
  const mark = (at) => {
    current.textContent = CHAT_EFFORTS[at][1];
    rows.forEach((row, i) => row.classList.toggle('on', i === at));
  };
  const show = (value) => {
    if (drag) return;
    level = Math.max(0, CHAT_EFFORTS.findIndex(([v]) => v === value));
    mark(level);
    el.setAttribute('aria-valuenow', level);
    el.setAttribute('aria-valuetext', CHAT_EFFORTS[level][1]);
  };
  const unfold = () => { clearTimeout(foldTimer); el.classList.add('open'); };
  const fold = () => { clearTimeout(foldTimer); el.classList.remove('open'); };
  const pick = (next) => {
    chatEffort = CHAT_EFFORTS[next][0];
    chrome.storage.local.set({ chatEffort }); // settings와 따로 둔다 — 설정 화면의 저장과 겹치지 않게
    show(chatEffort);
  };
  // 휠·화살표 키는 손을 뗀 때를 알 수 없으므로 잠시 펼쳐 두었다가 접는다
  const nudge = (by) => {
    pick(Math.max(0, Math.min(CHAT_EFFORTS.length - 1, level + by)));
    unfold();
    foldTimer = setTimeout(fold, 600);
  };

  el.addEventListener('mousedown', (e) => e.preventDefault()); // 쓰던 입력칸의 커서를 뺏지 않는다
  el.addEventListener('pointerdown', (e) => {
    if (!e.isTrusted || !e.isPrimary || e.button !== 0) return;
    drag = { y: e.clientY, at: level, moved: false };
    el.setPointerCapture(e.pointerId);
    unfold();
  });
  const rowAt = (y) => dialLevelAt(y, list.getBoundingClientRect().bottom - 4, rows.length); // 4: 목록의 안쪽 여백
  el.addEventListener('pointermove', (e) => {
    if (!drag || (!drag.moved && Math.abs(e.clientY - drag.y) < 4)) return;
    drag.moved = true;
    const at = rowAt(e.clientY - (e.pointerType === 'mouse' ? 0 : DIAL_FINGER));
    drag.at = at < 0 ? level : at;
    mark(drag.at);
  });
  const end = (e) => {
    if (!drag) return;
    const { moved, at, y } = drag;
    drag = null;
    fold();
    if (e.type !== 'pointerup') { mark(level); return; }
    const tapped = rowAt(y); // 펼쳐진 목록의 줄을 바로 눌렀으면 그것, 다이얼을 눌렀으면 다음 단계
    pick(moved ? at : tapped >= 0 ? tapped : (level + 1) % rows.length);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('wheel', (e) => {
    e.preventDefault();
    wheel += e.deltaY;
    if (Math.abs(wheel) < DIAL_STEP) return;
    nudge(-Math.sign(wheel));
    wheel = 0;
  }, { passive: false });
  el.addEventListener('keydown', (e) => {
    const by = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
    if (!by || !e.isTrusted) return;
    e.preventDefault();
    nudge(by);
  });
  return { el, show };
}

function growChatInput() {
  const el = chatUi.input;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight + 2, 120)}px`;
}

// 'Alt+KeyX' → '⌥X' (options.js#formatShortcut과 같은 표기)
function shortcutText(value) {
  const symbols = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
  return value.split('+').map((part) => symbols[part] || part.replace(/^(Key|Digit)/, '')).join('');
}

function svgIcon(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

function chatIcon() {
  return svgIcon('M6.5 4h11A3.5 3.5 0 0 1 21 7.5v6a3.5 3.5 0 0 1-3.5 3.5H12l-4.5 3.8V17h-1A3.5 3.5 0 0 1 3 13.5v-6A3.5 3.5 0 0 1 6.5 4z');
}

// 질문 버튼의 말풍선. 안쪽 그림은 다 넣어 두고 버튼의 클래스(thinking·writing·ready·unanswered)로 하나만 보인다 —
// 다시 그릴 때마다 갈아끼우면 움직임이 처음부터 다시 시작한다
function launcherIcon() {
  const svg = chatIcon();
  for (const [name, ...shapes] of [
    ['dot', 'M8 10.5h.01', 'M12 10.5h.01', 'M16 10.5h.01'],
    ['line', 'M7.5 8.8h9', 'M7.5 12.3h5.5'],
    ['check', 'M8.3 10.7l2.6 2.6 4.8-5'],
    ['bang', 'M12 7.2v4', 'M12 14h.01'],
  ]) {
    const group = document.createElementNS(svg.namespaceURI, 'g');
    for (const d of shapes) {
      const path = document.createElementNS(svg.namespaceURI, 'path');
      path.setAttribute('class', name);
      path.setAttribute('d', d);
      path.setAttribute('pathLength', '1');
      group.append(path);
    }
    svg.append(group);
  }
  return svg;
}

// 닫을 때는 내려가는 애니메이션이 끝난 뒤에 숨긴다. 열 때는 hidden이 풀리면 CSS가 알아서 돈다
const CHAT_CLOSE_MS = 200; // .panel.closing의 시간과 같게
function showChatPanel() {
  const { panel } = chatUi;
  const reset = () => {
    panel.classList.remove('closing', 'still', 'tall'); // 다시 열 때는 늘 작은 크기로
    for (const name of ['transform', 'transition', 'height', '--away']) panel.style.removeProperty(name); // 끌어내린 자리
  };
  if (chatOpen) {
    if (panel.hidden || panel.classList.contains('closing')) reset();
    panel.hidden = false;
    return;
  }
  if (panel.hidden || panel.classList.contains('closing')) return;
  // 키보드가 떠 있으면 제자리에서 흐려진다 — 키보드와 창이 따로 내려가면 어색하다
  panel.classList.toggle('still', parseInt(panel.style.getPropertyValue('--covered'), 10) > 0);
  panel.classList.add('closing');
  setTimeout(() => {
    if (chatOpen) return;
    reset();
    panel.hidden = true;
    renderChatLauncher();
  }, CHAT_CLOSE_MS);
}

// ── 마우스로 창 크기 바꾸기 ──
// 창이 오른쪽 아래에 붙어 있어 위·왼쪽 변과 그 모서리만 잡는다. 터치 기기는 setupChatDrag가 맡는다

function applyChatSize(panel) {
  for (const side of ['width', 'height']) {
    if (chatSize[side]) panel.style.setProperty(`--${side}`, `${chatSize[side]}px`);
    else panel.style.removeProperty(`--${side}`);
  }
}

// 끈 변의 값만 바꾼다 — 브라우저 창이 작아 줄어든 다른 쪽 길이를 저장하지 않도록
function resizedChat(size, side, from, dx, dy, room) {
  const clamp = (n, min, max) => Math.round(Math.max(min, Math.min(max, n)));
  const next = { ...size };
  if (side !== 'top') next.width = clamp(from.width - dx, 320, room.width - 32);
  if (side !== 'left') next.height = clamp(from.height - dy, 360, room.height - 32);
  return next;
}

function chatGrip(side, panel) {
  const grip = chatEl('div', `grip ${side}`);
  let drag = null;
  grip.addEventListener('mousedown', (e) => e.preventDefault()); // 끄는 동안 글이 선택되거나 입력칸이 포커스를 잃지 않게
  grip.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    grip.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, width: panel.offsetWidth, height: panel.offsetHeight, moved: false };
  });
  grip.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const [dx, dy] = [e.clientX - drag.x, e.clientY - drag.y];
    if (!drag.moved && Math.hypot(dx, dy) < 3) return; // 두 번 누르기의 떨림
    drag.moved = true;
    const stick = isChatAtBottom();
    chatSize = resizedChat(chatSize, side, drag, dx, dy, { width: window.innerWidth, height: window.innerHeight });
    applyChatSize(panel);
    growChatInput();
    if (stick) chatUi.body.scrollTop = chatUi.body.scrollHeight;
  });
  const end = () => {
    if (drag && drag.moved) chrome.storage.local.set({ chatSize });
    drag = null;
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('dblclick', () => {
    chatSize = {};
    applyChatSize(panel);
    growChatInput();
    chrome.storage.local.remove('chatSize');
  });
  return grip;
}

// 손을 뗐을 때 창이 갈 곳. 튕기면 그 방향의 다음 크기로, 아니면 가까운 크기로
function chatDragEnd({ height, start, low, high, down, speed }) {
  const flick = Math.abs(speed) > 0.5 && Math.abs(down) > 24 ? Math.sign(speed) : 0;
  const bigger = high - low > 24;
  if (low - height > 110 || (flick > 0 && (start <= low + 24 || height < low))) return 'close';
  if (!bigger || flick > 0) return 'low';
  return flick < 0 || height > (low + high) / 2 ? 'tall' : 'low';
}

// 창 윗부분을 잡고 위로 끌면 커지고, 아래로 끌면 작아지다가 내려간다. 조금만 끌면 제자리로 돌아온다
function setupChatDrag(head, panel) {
  let drag = null;
  let dragged = false;
  let settling = null;
  // 두 크기는 CSS가 정한다. 키보드가 떠 있으면 둘이 같아서 커지지 않는다
  const heights = () => {
    const tall = panel.classList.contains('tall');
    const measure = (on) => { panel.classList.toggle('tall', on); return panel.offsetHeight; };
    const result = { start: panel.offsetHeight };
    panel.style.removeProperty('height');
    result.low = measure(false);
    result.high = measure(true);
    panel.classList.toggle('tall', tall);
    return result;
  };
  head.addEventListener('pointerdown', (e) => {
    dragged = false;
    drag = isTouchDevice() && e.isPrimary && e.button === 0 ? { x: e.clientX, y: e.clientY, down: 0, at: e.timeStamp, speed: 0 } : null;
  });
  const move = (e) => {
    if (!drag) return;
    const down = e.clientY - drag.y;
    if (dragged && down === drag.down) return;
    if (!dragged) {
      if (Math.hypot(e.clientX - drag.x, down) < 8) return;
      if (Math.abs(down) < Math.abs(e.clientX - drag.x)) { drag = null; return; } // 옆으로 움직였다
      dragged = true;
      clearTimeout(settling);
      head.setPointerCapture(e.pointerId);
      panel.style.transition = 'none';
      Object.assign(drag, heights());
    }
    drag.speed = (down - drag.down) / Math.max(1, e.timeStamp - drag.at);
    drag.at = e.timeStamp;
    drag.down = down;
    const height = drag.start - down;
    drag.shift = Math.max(0, drag.low - height); // 작은 크기보다 더 내린 만큼
    panel.style.height = `${Math.max(drag.low, Math.min(drag.high, height))}px`;
    panel.style.transform = `translateY(${drag.shift}px)`;
  };
  head.addEventListener('pointermove', move);
  const end = (e) => {
    if (e.type === 'pointerup') move(e); // 기기가 바쁘면 중간 움직임이 빠진다 — 손을 뗀 자리까지 본다
    if (!drag) return;
    const { down, speed, at, start, low, high, shift } = drag;
    drag = null;
    if (!dragged) return;
    const to = chatDragEnd({ height: start - down, start, low, high, down, speed: e.type === 'pointerup' && e.timeStamp - at < 80 ? speed : 0 });
    if (e.type === 'pointerup' && chatOpen && to === 'close') {
      // 끌어내린 자리에서 이어서 내려간다. 키보드가 떠 있으면 그 자리에서 흐려진다 (showChatPanel)
      const covered = parseInt(panel.style.getPropertyValue('--covered'), 10) > 0;
      panel.style.setProperty('--away', covered ? `translateY(${shift}px)` : 'translateY(100%)');
      closeChat();
      return;
    }
    panel.classList.toggle('tall', to === 'tall');
    panel.style.transition = 'transform .2s ease, height .2s ease';
    panel.style.transform = 'none';
    panel.style.height = `${to === 'tall' ? high : low}px`;
    settling = setTimeout(() => { // 화면을 돌리거나 키보드가 뜨면 CSS의 크기를 따르도록
      if (!panel.classList.contains('closing')) for (const name of ['height', 'transition']) panel.style.removeProperty(name);
    }, 220);
  };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
  // 버튼 위에서 끌기 시작했으면 손을 뗄 때 눌리지 않게
  head.addEventListener('click', (e) => {
    if (!dragged || e.detail === 0) return; // detail 0은 키보드로 누른 것
    e.stopPropagation();
    e.preventDefault();
  }, true);
}

// 답이 시작되거나 끝나면 숨어 있던 질문 버튼만 불러냈다가 다른 버튼과 같은 시간 뒤에 숨긴다.
// 읽으며 내려가는 중에도 알아채도록 그동안은 스크롤해도 숨기지 않는다
let chatLauncherCalled = false;
let chatLauncherTimer = null;
let lastLauncherLabel = '';
function callChatLauncher() {
  clearTimeout(chatLauncherTimer);
  chatLauncherCalled = true;
  if (document.hidden) return; // 다른 탭을 보는 중 — 돌아오면 다시 부른다
  chatLauncherTimer = setTimeout(() => {
    if (isPointingAtButtons()) { callChatLauncher(); return; }
    chatLauncherCalled = false;
    renderChatLauncher();
  }, (pageButtonIdleSec() || 3) * 1000);
}

function renderChatLauncher() {
  const hasPageButton = !!pageUi(PAGE_BUTTON_ID);
  const label = chatLauncherLabel(chatList, settings.chatButton !== false);
  const started = label === '답변 중…' && lastLauncherLabel === '생각 중…';
  const finished = (label === '답변 완료' || label === '답변 실패') && lastLauncherLabel !== label;
  if ((started || finished) && !chatOpen) callChatLauncher();
  lastLauncherLabel = label;
  withoutObserving(() => {
    if (!label && !chatOpen && (!chatUi || chatUi.panel.hidden)) { if (chatUi) chatUi.host.remove(); return; }
    if (!chatUi) chatUi = buildChatUi();
    if (!chatUi.host.isConnected) document.body.appendChild(chatUi.host);
    const name = label === '질문' ? '이 페이지에 질문하기' : label;
    chatUi.launcher.setAttribute('aria-label', name);
    chatUi.launcher.title = settings.shortcutChat ? `${name} (${shortcutText(settings.shortcutChat)})` : name;
    chatUi.launcher.hidden = chatOpen || !label;
    chatUi.launcher.classList.toggle('thinking', label === '생각 중…');
    chatUi.launcher.classList.toggle('writing', label === '답변 중…');
    chatUi.launcher.classList.toggle('raised', hasPageButton); // 번역 버튼 위로
    chatUi.launcher.classList.toggle('ready', label === '답변 완료');
    chatUi.launcher.classList.toggle('unanswered', label === '답변 실패');
    chatUi.launcher.classList.toggle('away', pageButtonHidden && !chatLauncherCalled);
    showChatPanel();
  });
}

function renderChat() {
  renderChatLauncher();
  if (!chatUi || !chatOpen) return;
  const chat = chatList.find((c) => c.id === chatCurrent) || null;
  const elsewhere = !!chat && chat.url !== chatPageUrl();
  const listing = chatView === 'list';
  chatUi.title.textContent = listing ? '이 탭의 대화' : (chat ? chat.title : document.title.trim() || location.hostname);
  chatUi.listButton.hidden = chatList.length === 0 || (chatList.length === 1 && chat && !listing);
  chatUi.listButton.textContent = listing ? '돌아가기' : '목록';
  chatUi.remove.hidden = !chat || listing;
  chatUi.remove.textContent = chatDeleteArmed ? '정말 지우기' : '지우기';
  chatUi.elsewhere.hidden = !elsewhere || listing || !!chatQuote;
  chatUi.quote.hidden = !chatQuote || listing;
  const image = attachedImages().length > 0;
  chatUi.quoteText.textContent = (!image && chatQuote && chatQuote.text) || '';
  chatUi.quoteText.hidden = chatUi.dropQuote.hidden = image;
  renderAttachedImages();
  chatUi.input.placeholder = image ? '사진에 질문하기' : chatQuote ? '선택한 글에 질문하기' : (elsewhere ? '이전 페이지에 이어 묻기' : '이 페이지에 질문하기');
  chatUi.hint.textContent = '';
  chatUi.dial.show(currentChatEffort());
  renderChatPresets();
  fitChatToKeyboard();

  // 써지는 중인 답은 renderAnswer가 따로 갱신하므로 비교에서 뺀다
  const drawn = JSON.stringify([listing, chatCurrent, (listing ? chatList : [chat]).map((c) => c && c.turns.map((t) => [t.id, t.state, t.note, t.notice]))]);
  if (drawn === chatDrawn) {
    if (chat && !listing) chat.turns.forEach(renderAnswer);
    return;
  }
  chatDrawn = drawn;
  const stick = isChatAtBottom();
  chatUi.answers.clear();
  chatUi.body.replaceChildren(...(listing ? chatList.map(chatListItem) : (chat ? chat.turns.map(chatTurn) : [chatEl('div', 'empty', image ? '사진과 그 주변 글을 보고 답합니다.' : chatQuote
    ? '선택한 글과 그 앞뒤를 읽고 답합니다.' : '이 페이지의 글을 읽고 답합니다. 보내고 나면 창을 내리거나 다른 페이지로 가도 됩니다.')])));
  if (chat && !listing) chat.turns.forEach(renderAnswer);
  if (stick) chatUi.body.scrollTop = chatUi.body.scrollHeight;
}

// 붙인 사진들. 누르면 빠지고, 끝의 +로 더 고른다
function renderAttachedImages() {
  const images = attachedImages();
  chatUi.quoteImages.hidden = images.length === 0;
  const drawn = images.map((i) => i.image).join('\n');
  if (chatUi.quoteImages.dataset.drawn === drawn) return;
  chatUi.quoteImages.dataset.drawn = drawn;
  const thumbs = images.map((item, i) => {
    const button = chatButton('thumb', '', () => { detachImage(item); renderChat(); });
    button.setAttribute('aria-label', `${i + 1}번째 사진 빼기`);
    const img = chatEl('img');
    img.alt = item.text;
    img.src = item.image;
    button.append(img, chatEl('span', 'thumb-x', '×'));
    return button;
  });
  if (images.length < IMAGE_MAX) {
    const more = chatButton('thumb more', '+', startImagePick);
    more.setAttribute('aria-label', '사진 더 고르기');
    thumbs.push(more);
  }
  chatUi.quoteImages.replaceChildren(...thumbs);
}

function chatPresetList(value) {
  return Array.isArray(value) ? value.filter((q) => typeof q === 'string' && q.trim() !== '') : [];
}

// 직접 쓰는 중이거나 답을 기다리는 중에는 숨긴다. 이전 페이지의 대화를 보는 중에도 숨긴다 —
// '요약해줘'가 지금 페이지가 아니라 이전 페이지에 대한 질문이 되기 때문
function renderChatPresets() {
  if (!chatUi || !chatOpen) return;
  const chat = chatList.find((c) => c.id === chatCurrent);
  const elsewhere = !!chat && chat.url !== chatPageUrl();
  const list = chatPresetList(attachedImages().length > 0 ? settings.imagePresets : settings.chatPresets);
  // 페이지에 사진이 있는지는 따지지 않는다 — 스크롤해야 불러오는 사진이 있다
  chatUi.photo.hidden = !!chatQuote || settings.imageButton === false; // 사진을 붙인 뒤에는 붙인 사진 옆의 +로 더한다
  const waiting = !!chat && !chatQuote && chat.turns.some((t) => t.state === 'waiting');
  chatUi.presets.hidden = waiting || list.length === 0 || chatView === 'list' || elsewhere || chatUi.input.value !== '';
  const drawn = JSON.stringify(list);
  if (chatUi.presets.dataset.drawn === drawn) return; // 누르는 도중에 버튼이 바뀌지 않게
  chatUi.presets.dataset.drawn = drawn;
  chatUi.presets.replaceChildren(...list.map((q) => chatButton('preset', q, () => sendQuestion(q))));
}

function isChatAtBottom() {
  const { scrollTop, scrollHeight, clientHeight } = chatUi.body;
  return scrollHeight - scrollTop - clientHeight < 40;
}

function chatListItem(chat) {
  const last = chat.turns[chat.turns.length - 1];
  const item = chatButton('item', '', () => { chatCurrent = chat.id; chatView = 'talk'; markChatSeen(); renderChat(); });
  item.append(chatEl('div', 'item-title', chat.title), chatEl('div', 'item-last', `${last.state === 'waiting' ? '답변 중 · ' : ''}${last.question}`));
  return item;
}

function chatTurn(turn) {
  const el = chatEl('div', 'turn');
  const question = chatEl('div', 'question');
  if (turn.images.length > 0) {
    const images = chatEl('div', turn.images.length > 1 ? 'question-images many' : 'question-images');
    for (const { image, text } of turn.images) {
      const img = chatEl('img', 'question-image');
      img.alt = text;
      img.addEventListener('error', () => img.remove()); // 옮겨 간 페이지의 CSP가 막을 수 있다
      img.src = image;
      images.append(img);
    }
    question.append(images);
  } else if (turn.quote) question.append(chatEl('div', 'question-quote', turn.quote));
  question.append(chatEl('div', '', turn.question));
  const think = chatButton('think', '', () => {
    if (!chatThinkOpen.delete(turn.id)) chatThinkOpen.add(turn.id);
    const now = chatList.flatMap((c) => c.turns).find((t) => t.id === turn.id);
    if (!now) return;
    const stick = now.state === 'waiting' && isChatAtBottom();
    renderThinking(now);
    if (stick) chatUi.body.scrollTop = chatUi.body.scrollHeight; // 맨 아래를 보고 있었으면 써지는 글을 계속 따라간다
  });
  think.append(chatEl('span', 'think-state'), chatEl('span', 'think-toggle'));
  const thinking = chatEl('div', 'thinking-text');
  const answer = chatEl('div', 'answer');
  const foot = chatEl('div', 'foot');
  el.append(question, think, thinking);
  if (turn.notice) el.append(chatEl('div', 'notice', turn.notice));
  el.append(answer, foot);
  const act = (action) => () => sendUntilAnswered({ action, chatId: chatCurrent, turnId: turn.id, effort: currentChatEffort() }, (r) => { if (r) applyChats(r.chats); });
  if (turn.state === 'waiting') foot.append(chatEl('span', 'phase'), chatButton('text', '중지', act('chat-stop')));
  else {
    const note = turn.state === 'error' ? `답하지 못했어요. ${turn.note}` : (turn.state === 'stopped' ? '중지했어요.' : turn.note);
    if (note) foot.append(chatEl('span', turn.state === 'error' ? 'failed' : '', note));
    if (turn.state !== 'done') foot.append(chatButton('text', '다시 묻기', act('chat-retry')));
  }
  chatUi.answers.set(turn.id, { answer, think, thinking, phase: foot.querySelector('.phase'), shown: null, blocks: [] });
  return el;
}

function thinkingLabel(turn) {
  if (turn.answer) return `생각 완료됨${turn.thinkMs >= 1000 ? ` · ${Math.round(turn.thinkMs / 1000)}초` : ''}`;
  return turn.state === 'waiting' ? '생각 중…' : '생각하다 멈췄어요';
}

function renderThinking(turn) {
  const { think, thinking } = chatUi.answers.get(turn.id);
  const open = chatThinkOpen.has(turn.id);
  think.hidden = !turn.thinking;
  thinking.hidden = !turn.thinking || !open;
  if (!turn.thinking) return;
  const [state, toggle] = think.children;
  state.textContent = thinkingLabel(turn);
  toggle.textContent = open ? '숨기기' : turn.answer ? '펼치기' : '보기';
  think.classList.toggle('busy', !turn.answer && turn.state === 'waiting');
  think.setAttribute('aria-expanded', String(open));
  if (open && thinking.textContent !== turn.thinking) thinking.textContent = turn.thinking;
}

function renderAnswer(turn) {
  const view = chatUi.answers.get(turn.id);
  if (!view) return;
  if (view.phase) view.phase.textContent = phaseText(turn);
  const stick = isChatAtBottom();
  renderThinking(turn);
  if (view.shown === turn.answer) {
    if (stick && turn.state === 'waiting') chatUi.body.scrollTop = chatUi.body.scrollHeight;
    return;
  }
  view.shown = turn.answer;
  // 써지는 동안 앞의 블록은 그대로 둔다 — 다시 그리면 표를 옆으로 밀어 둔 자리와 선택한 글이 풀린다
  const blocks = markdownBlocks(turn.state === 'waiting' ? closeBold(turn.answer) : turn.answer);
  const keys = blocks.map((b) => JSON.stringify(b));
  let same = 0;
  while (same < keys.length && keys[same] === view.blocks[same]) same++;
  while (view.answer.childNodes.length > same) view.answer.lastChild.remove();
  view.answer.append(...blocks.slice(same).map(answerBlock));
  view.blocks = keys;
  if (stick) chatUi.body.scrollTop = chatUi.body.scrollHeight;
}

// iOS 키보드는 화면을 줄이지 않고 덮는다 — 가린 만큼 창을 올린다
function fitChatToKeyboard() {
  if (!chatUi || !chatOpen || !window.visualViewport) return;
  const view = window.visualViewport;
  const covered = view.scale > 1.01 ? 0 : Math.max(0, Math.round(window.innerHeight - view.height - view.offsetTop));
  chatUi.panel.style.setProperty('--covered', `${covered}px`);
  chatUi.panel.style.setProperty('--room', `${Math.round(view.height)}px`);
}

const CHAT_CSS = `
:host { all: initial; }
@media print { :host { display: none; } }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
button, textarea { font: inherit; color: inherit; margin: 0; -webkit-tap-highlight-color: transparent; touch-action: manipulation; }
button { border: 0; background: none; cursor: pointer; }
.launcher, .panel {
  position: fixed; z-index: 2147483646; color-scheme: light dark;
  font: 400 14px/1.55 -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif;
}
.launcher {
  right: 16px; bottom: calc(16px + env(safe-area-inset-bottom, 0px));
  width: 44px; height: 44px; padding: 11px; border-radius: 50%; background: #1c1c22; color: #fff; opacity: .8;
  box-shadow: 0 2px 12px rgba(0,0,0,.28); transition: transform .35s ease, opacity .35s ease, bottom .35s ease, background .3s ease;
}
.launcher:hover, .launcher:focus-visible, .launcher.thinking, .launcher.writing, .launcher.ready, .launcher.unanswered { opacity: 1; }
.launcher svg { display: block; width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round; pointer-events: none; }
.launcher g { opacity: 0; transform: scale(.6); transform-origin: 12px 10.5px; transition: opacity .22s ease, transform .28s ease-out; }
.thinking g:has(.dot), .writing g:has(.line), .ready g:has(.check), .unanswered g:has(.bang) { opacity: 1; transform: none; }
.dot { stroke-width: 2.6; animation: dot 1.2s infinite paused; }
.dot:nth-of-type(2) { animation-delay: .18s; }
.dot:nth-of-type(3) { animation-delay: .36s; }
.line { stroke-dasharray: 1; animation: write 1.8s infinite paused; }
.line:nth-of-type(2) { animation-name: write-second; }
.thinking .dot, .writing .line { animation-play-state: running; }
.check, .bang { stroke-width: 2.2; stroke-dasharray: 1; stroke-dashoffset: 1; transition: stroke-dashoffset 0s .22s; } /* 다 흐려진 뒤에 지운다 */
.ready .check, .unanswered .bang { stroke-dashoffset: 0; transition: stroke-dashoffset .35s ease-out .12s; }
.bang:nth-of-type(2) { stroke-width: 2.6; stroke-dasharray: none; }
.away .dot, .away .line { animation-play-state: paused; }
@keyframes dot { 0%, 60%, 100% { opacity: .3; } 30% { opacity: 1; } }
@keyframes write { 0% { stroke-dashoffset: 1; } 35%, 100% { stroke-dashoffset: 0; } }
@keyframes write-second { 0%, 35% { stroke-dashoffset: 1; } 65%, 100% { stroke-dashoffset: 0; } }
.launcher.raised { bottom: calc(72px + env(safe-area-inset-bottom, 0px)); }
.launcher.ready { background: #4338ca; }
.launcher.unanswered { background: #a81c1c; }
.launcher.away:not(:focus-visible) { transform: translateX(28px); opacity: 0; pointer-events: none; }
.panel {
  --bg: #fff; --fg: #1c1c22; --soft: #f1f1f6; --line: #dcdce4; --dim: #666675; --accent: #4338ca; --bad: #b3261e;
  --bar: #f1f1f6; --chip: #e9e7fb; --chip-on: #dad6f7;
  visibility: visible; /* content.css가 선택 버튼과 겹칠 때 #lm-chat을 숨겨도 창은 남는다 */
  right: 16px; bottom: 16px; width: var(--width, 400px); max-width: calc(100vw - 32px); height: min(var(--height, 600px), calc(100vh - 32px));
  display: flex; flex-direction: column; overflow: hidden; border: 1px solid var(--line); border-radius: 14px;
  background: var(--bg); color: var(--fg); box-shadow: 0 8px 40px rgba(0,0,0,.28);
  --away: translateY(14px) scale(.98); --fade: 0; animation: panel-in .24s cubic-bezier(.2,.8,.2,1);
}
.panel.tall { height: calc(100vh - 32px); }
.panel.closing { animation: panel-out .2s ease-in forwards; pointer-events: none; }
@keyframes panel-in { from { opacity: var(--fade); transform: var(--away); } }
@keyframes panel-out { to { opacity: var(--fade); transform: var(--away); } }
.head { position: relative; display: flex; align-items: center; gap: 4px; padding: 8px; background: var(--bar); border-bottom: 1px solid var(--line); user-select: none; -webkit-user-select: none; }
.head, .head * { touch-action: none; } /* 끌어내리는 동안 페이지가 스크롤되지 않게 */
.title { flex: 1; min-width: 0; padding: 0 6px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.text { flex: none; padding: 5px 8px; border-radius: 7px; color: var(--dim); font-size: 13px; white-space: nowrap; }
.text:hover { background: var(--soft); }
.head .text:hover { background: var(--line); }
.body { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 14px; }
.empty { color: var(--dim); }
.turn { max-width: 700px; margin: 0 auto; } /* 창을 넓혀도 줄이 너무 길어지지 않게 */
.turn + .turn { margin-top: 20px; }
.question {
  width: fit-content; max-width: 88%; margin-left: auto; padding: 8px 12px; border-radius: 12px;
  background: var(--soft); white-space: pre-wrap; overflow-wrap: anywhere;
}
.question-quote, .quote-text {
  color: var(--dim); font-size: 13px; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
}
.question-quote { margin-bottom: 4px; }
.think { display: flex; align-items: center; gap: 10px; width: 100%; margin-top: 8px; padding: 6px 0; color: var(--dim); font-size: 13px; text-align: left; }
.think-state { flex: 1; min-width: 0; }
.think-toggle { flex: none; color: var(--accent); }
.busy .think-state { animation: busy 1.4s ease-in-out infinite; }
@keyframes busy { 50% { opacity: .45; } }
.thinking-text {
  margin: 2px 0 8px; padding-left: 11px; border-left: 2px solid var(--line); color: var(--dim); font-size: 13px; line-height: 1.5;
  white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; -webkit-user-select: text;
}
.notice { margin-top: 4px; color: var(--dim); font-size: 13px; }
.answer { margin-top: 10px; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; -webkit-user-select: text; }
.answer:empty { display: none; }
.answer > *, blockquote > * { margin: 10px 0 0; }
.answer > :first-child, blockquote > :first-child { margin-top: 0; }
.answer h3, .answer h4 { font-size: 1.15em; font-weight: 700; line-height: 1.4; }
.answer h4 { font-size: 1em; }
.answer > * + h3, .answer > * + h4 { margin-top: 18px; }
.answer h3 + *, .answer h4 + * { margin-top: 6px; }
.answer .li { padding-left: calc(1.5em + var(--depth, 0) * 1.3em); text-indent: -1.5em; }
.answer .li + .li { margin-top: 5px; }
.mark { display: inline-block; min-width: 1.15em; text-indent: 0; color: var(--dim); }
.bold { font-weight: 700; }
.italic { font-style: italic; }
.strike { text-decoration: line-through; }
.answer .code, pre { font-family: ui-monospace, Menlo, monospace; font-size: .88em; background: var(--soft); }
.answer .code { padding: 1px 5px; border-radius: 5px; }
pre { padding: 10px 12px; border-radius: 9px; overflow-x: auto; white-space: pre; overflow-wrap: normal; }
pre code { font: inherit; }
blockquote { padding-left: 11px; border-left: 3px solid var(--line); color: var(--dim); }
.answer hr { height: 1px; margin: 16px 0 6px; border: 0; background: var(--line); }
.table { overflow-x: auto; }
table { border-collapse: collapse; font-size: .93em; line-height: 1.45; }
th, td { min-width: 5em; max-width: 16em; padding: 6px 9px; border: 1px solid var(--line); text-align: left; vertical-align: top; }
th { background: var(--soft); font-weight: 600; }
.foot { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin-top: 6px; color: var(--dim); font-size: 13px; }
.foot .text { color: var(--accent); }
.foot .text:first-child, .phase:empty + .text { margin-left: -8px; } /* 글자를 답과 같은 줄에 맞춘다 */
.phase:empty { display: none; }
.failed { color: var(--bad); overflow-wrap: anywhere; }
.item { display: block; width: 100%; padding: 10px; border-radius: 10px; text-align: left; }
.item:hover { background: var(--soft); }
.item-title { font-weight: 600; }
.item-title, .item-last { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.item-last { color: var(--dim); font-size: 13px; }
.elsewhere { margin: 0 14px 8px; padding: 7px 10px; border-radius: 8px; background: var(--soft); color: var(--accent); font-size: 13px; font-weight: 600; }
.quote-bar { display: flex; align-items: flex-start; gap: 4px; margin: 0 14px 8px; padding: 7px 4px 7px 10px; border-radius: 8px; background: var(--soft); }
.quote-text { flex: 1; min-width: 0; }
.quote-images { display: flex; flex-wrap: wrap; gap: 7px; }
.thumb { position: relative; flex: none; width: 52px; height: 44px; padding: 0; border-radius: 7px; }
.thumb img { display: block; width: 100%; height: 100%; border-radius: 7px; object-fit: cover; pointer-events: none; }
.thumb-x { position: absolute; top: -4px; right: -4px; width: 17px; height: 17px; border-radius: 50%; background: #1c1c22; color: #fff; font-size: 13px; line-height: 16px; box-shadow: 0 0 0 1px rgba(255,255,255,.7); }
.thumb.more { border: 1px dashed var(--dim); color: var(--dim); font-size: 20px; line-height: 1; }
.question-images.many { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 5px; margin: 2px 0 6px; }
.many .question-image { width: 72px; height: 60px; margin: 0; object-fit: cover; }
.question-image { display: block; max-width: 100%; max-height: 120px; margin: 2px 0 6px auto; border-radius: 7px; }
.presets { flex: none; display: flex; flex-wrap: wrap; gap: 6px; max-height: 92px; overflow-y: auto; margin: 0 14px 8px; }
.preset {
  max-width: 100%; padding: 6px 12px; border-radius: 15px; background: var(--chip); color: var(--fg);
  font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.preset:hover { background: var(--chip-on); }
.form { display: flex; align-items: flex-end; gap: 8px; padding: 0 14px; }
textarea {
  flex: 1; min-width: 0; height: 38px; max-height: 120px; padding: 8px 11px; resize: none; border: 1px solid var(--line);
  border-radius: 10px; background: var(--bg); line-height: 20px; outline-offset: -1px;
}
textarea::placeholder { white-space: nowrap; }
textarea:focus { outline: 2px solid var(--accent); }
.dial {
  position: relative; flex: none; width: 56px; height: 38px; cursor: pointer; touch-action: none;
  user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; border: 1px solid var(--line); border-radius: 10px;
}
.dial:focus-visible { outline: 2px solid var(--accent); }
.dial-name, .dial-value { display: block; text-align: center; }
.dial-name { padding-top: 4px; color: var(--dim); font-size: 10px; line-height: 12px; }
.dial-value { font-size: 12.5px; font-weight: 600; line-height: 17px; }
.levels {
  position: absolute; z-index: 1; left: -1px; bottom: calc(100% + 6px); width: 72px; padding: 3px; border: 1px solid var(--line); border-radius: 11px;
  background: var(--bg); box-shadow: 0 4px 18px rgba(0,0,0,.25); visibility: hidden; opacity: 0; transform: translateY(6px);
  transition: opacity .14s ease, transform .14s ease, visibility .14s;
}
.open .levels { visibility: visible; opacity: 1; transform: none; }
.level { display: block; height: 22px; border-radius: 8px; color: var(--dim); font-size: 13px; line-height: 22px; text-align: center; }
.level.on { background: #4338ca; color: #fff; font-weight: 600; }
.photo { flex: none; width: 38px; height: 38px; padding: 8px; border: 1px solid var(--line); border-radius: 10px; }
.photo svg { display: block; width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
.send { flex: none; height: 38px; padding: 0 14px; border-radius: 10px; background: #4338ca; color: #fff; font-weight: 600; }
.hint { min-height: 12px; padding: 2px 14px; color: var(--bad); font-size: 13px; }
.hint.wait { color: var(--dim); }
.hint .copy { padding: 4px; color: inherit; font-weight: 600; text-decoration: underline; }
/* 창의 변과 모서리. 잡고 끌면 크기가 바뀐다 */
.grip { position: absolute; z-index: 2; touch-action: none; }
.grip.top { top: 0; left: 0; right: 0; height: 6px; cursor: ns-resize; }
.grip.left { top: 0; bottom: 0; left: 0; width: 6px; cursor: ew-resize; }
.grip.corner { top: 0; left: 0; width: 16px; height: 16px; cursor: nwse-resize; }
@media (prefers-color-scheme: dark) {
  .panel { --bg: #1c1c22; --fg: #ececf1; --soft: #2c2c35; --line: #3b3b46; --dim: #a5a5b3; --accent: #a7a0ff; --bad: #ffb4ab; --bar: #2a2a33; --chip: #353252; --chip-on: #433f68; }
}
@media (pointer: coarse) {
  .grip { display: none; }
  .text { padding: 11px 10px; font-size: 15px; }
  .head { padding-top: 14px; }
  .head::before { content: ''; position: absolute; top: 6px; left: 50%; width: 36px; height: 4px; margin-left: -18px; border-radius: 2px; background: var(--dim); opacity: .5; }
  .answer, .question { font-size: 16px; }
  .presets { flex-wrap: nowrap; overflow: auto hidden; margin: 0; padding: 0 12px 8px; scrollbar-width: none; } /* 한 줄. 옆으로 밀어서 본다 */
  .presets::-webkit-scrollbar { display: none; }
  .preset { flex: none; padding: 5px 11px; }
  textarea { font-size: 16px; } /* 16px보다 작으면 iOS가 화면을 확대한다 */
  .think { padding: 9px 0; font-size: 14px; }
  .form { gap: 6px; padding: 0 12px; }
  .send { padding: 0 11px; font-size: 15px; }
}
@media (pointer: coarse) and (max-width: 600px) {
  .panel {
    left: 0; right: 0; bottom: var(--covered, 0px); width: auto; max-width: none;
    height: min(75vh, calc(var(--room, 100vh) - 12px)); border-width: 1px 0 0; border-radius: 16px 16px 0 0;
    padding-bottom: calc(env(safe-area-inset-bottom, 0px) + 4px);
    --away: translateY(100%); --fade: 1; animation-duration: .28s;
  }
  .panel.tall { height: min(92vh, calc(var(--room, 100vh) - 12px)); }
  .panel.closing { animation-duration: .2s; }
  .panel.still { --away: none; --fade: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .panel, .panel.closing { --away: none; --fade: 0; animation-duration: .12s; }
  .levels { transition: none; }
  .dot, .line, .busy .think-state { animation: none; }
  .launcher.away:not(:focus-visible) { transform: none; }
  .launcher g { transform: none; transition: opacity .22s ease; }
  .ready .check, .unanswered .bang { transition: none; }
}
`;

// ── SPA 라우트 변경 ──────────────────────────────────────

// 레거시 경로뿐 아니라 블록 단위 경로 상태도 함께 비워야
// 라우트 전환 후 이전 페이지의 unit/undo 기록이 새 페이지에 잘못 적용되지 않음
function forgetPage() {
  stopAuto('navigation');
  autoStopReason = 'navigation'; // 그 전에 꺼 두었더라도 다시 켜지 않는다
  originalMap.clear();
  unitMap.clear();
  withoutObserving(() => paragraphs.slice().forEach((p) => closeParagraph(p, false)));
  unitUndoRecords = [];
  showingOriginal = false;
  if (selectionPage !== pageKey()) closeSelectionTranslate();
  chrome.storage.local.remove('originalMap');
}

// 목차 링크를 눌러 같은 페이지 안에서 움직여도(#) 이 이벤트가 온다. 이때 기록을 버리면 원문으로 돌아갈 수 없다
function onPopState() {
  if (pageKey() === shownView.key) return;
  forgetPage();
  onPageMoved();
}

// ── 자동 번역 (새로 나타난 글) ───────────────────────────
//
// 사용자가 번역을 한 번 끝낸 페이지에서만 켜진다(background의 auto-arm). 흐름:
//   DOM 변화 → 바뀐 블록만 추출 → 화면 근처에 올 때까지 대기(IntersectionObserver)
//   → 묶어서 background에 auto-translate → inject-units로 적용 → auto-result
// 켜짐/꺼짐의 진실의 원천은 여기(content script)다 — 문서가 사라지면 상태도 함께 사라지므로
// 전체 페이지 이동은 따로 처리할 필요가 없다.

const AUTO = {
  DEBOUNCE_MS: 500,
  MAX_WAIT_MS: 3000,          // 변화가 끊이지 않는 페이지에서도 이 간격으로는 훑는다
  SETTLE_MS: 1500,            // 마지막 변화 후 이만큼 조용해야 번역 — 스트리밍 중인 글 보호
  SETTLE_MAX_MS: 10000,       // 그래도 이만큼 기다렸으면 번역 — 쉬지 않고 글이 붙는 피드
  RETRY_MS: 3000,
  IDLE_MS: 600000,            // 10분간 조작이 없으면 일시 정지
  RESULT_TIMEOUT_MS: 660000,  // auto-result 유실 대비 (LLM 타임아웃 상한 10분보다 길게)
  NAV_CLICK_MS: 2000,
  MAX_UNITS: 30,
  MAX_CHARS: 6000,            // 한 번에 조금씩 — 스크롤하면 새로 보이는 글을 먼저 처리하기 위함
  MAX_ROOTS: 50,
  MAX_PER_SPOT: 5,            // 같은 자리의 글이 계속 '교체'될 때(시세·경과 시간) 쓰는 요청 상한
  MAX_FAILURES: 2,
  MAX_RETRIES: 1,             // 응답에서 빠진 글을 다시 보내는 횟수 (요청 안에서도 한 번 재시도한다)
  HIDDEN_CHECK_MS: 1000,
  HIDDEN_PER_CHECK: 300,
  CACHE_SIZE: 2000,
  UNDO_PRUNE_AT: 2000,
};

let auto = null;            // 켜져 있을 때만 객체. 꺼지면 null
let autoStopReason = null;  // 마지막으로 꺼진 이유 — 팝업 표시용
let autoStopRoute = null;   // 꺼질 때의 주소 — 다른 페이지로 간 뒤에는 다시 켜지 않는다
const translationCache = new Map(); // 원문(마커 포함) → 번역. 같은 글이 다시 그려지면 LLM 없이 적용

function rememberTranslation(text, translated) {
  if (translationCache.get(text) === translated) return;
  if (translationCache.size >= AUTO.CACHE_SIZE) {
    translationCache.delete(translationCache.keys().next().value); // 가장 오래된 것
  }
  translationCache.set(text, translated);
}

// '같은 페이지인가'는 어디서든 이 값으로 비교한다
function pageKey() {
  const page = location.origin + location.pathname + location.search; // 해시(#)는 같은 페이지 안의 이동
  return /^#!?\//.test(location.hash) ? page + location.hash : page; // '#/글/3'처럼 해시로 화면을 바꾸는 사이트
}

// 주소가 바뀌었을 때 "다른 페이지로 갔다"인지. 스크롤에 맞춰 주소만 고쳐 쓰는 사이트
// (replaceState — Discourse, 이어보기형 뉴스)는 같은 페이지로 봐야 자동 번역이 안 끊긴다
function isRouteChange(prev, now) {
  if (prev.key === now.key) return false;
  return prev.historyLength !== now.historyLength || now.sinceClick < AUTO.NAV_CLICK_MS;
}

// 자동 번역이 지금 요청을 보내도 되는가 (끄는 게 아니라 쉬는 조건)
function isAutoPaused(hidden, sinceActivity) {
  return hidden || sinceActivity > AUTO.IDLE_MS;
}

// 가까운 것부터 개수·글자 한도까지. 한도를 넘는 단독 글도 하나는 담는다
function pickAutoBatch(candidates, maxUnits, maxChars) {
  const picked = [];
  let chars = 0;
  for (const c of candidates.slice().sort((a, b) => a.distance - b.distance)) {
    if (picked.length >= maxUnits) break;
    if (picked.length > 0 && chars + c.length > maxChars) break;
    picked.push(c.id);
    chars += c.length;
  }
  return picked;
}

// 변화가 일어난 요소에서 문장이 온전한 블록까지 올라간다 (<p> 안 <b>만 바뀌어도 <p> 기준).
// 조상 중 제외 대상이 있으면 null
function autoScanRoot(el, classify) {
  let root = null;
  for (let cur = el; cur; cur = cur.parentElement) {
    const cls = classify(cur);
    if (cls === 'skip') return null;
    if (root === null && cls === 'container') root = cur;
  }
  return root;
}

// 다른 root 안에 든 root 제거 — 같은 글을 두 번 추출하지 않기 위함
function outermostRoots(roots) {
  return roots.filter((r) => !roots.some((other) => other !== r && other.contains(r)));
}

function unitRawText(unit) {
  return siblingsText(unit.nodes);
}

// 자동 번역은 편집 영역을 건드리지 않는다 — 사용자가 쓰고 있는 글이 번역되면 안 된다
function classifyForAuto(el) {
  if (el.isContentEditable || el.id === PROGRESS_ID) return 'skip';
  const cls = classifyElement(el, computeDisplayReal);
  if (cls === 'skip' && auto && isHiddenText(el)) auto.hidden.add(el);
  return cls;
}

// 제외 대상이 아니라 지금 안 보일 뿐인 글 — 태그만 보고 판정하면 제외되지 않는다
function isHiddenText(el) {
  return classifyElement(el, null) !== 'skip' && hasVisibleText(el);
}

// 숨어 있어 건너뛴 글이 보이게 됐는지. 서서히 나타나거나 스타일만 바뀌어 펼쳐지는 글은
// 노드가 추가되지 않아 MutationObserver로는 알 수 없다
function checkHidden() {
  if (!auto || document.hidden || showingOriginal) return;
  for (const el of Array.from(auto.hidden).slice(0, AUTO.HIDDEN_PER_CHECK)) {
    auto.hidden.delete(el);
    if (!el.isConnected) continue;
    if (classifyElement(el, computeDisplayReal) === 'skip') auto.hidden.add(el); // 맨 뒤로 — 많으면 돌아가며 본다
    else scheduleAutoScan(el);
  }
}

function startAuto() {
  stopAuto(null);
  if (settings.autoTranslate !== true || !document.body) return;
  auto = {
    seen: new WeakSet(),      // 이미 추출했거나 처리한 노드
    touchedAt: new WeakMap(), // 노드 → 마지막 변화 시각
    churnTargets: new WeakSet(), // 사이트가 글을 지우거나 고친 요소
    churned: new WeakSet(),   // 위 요소가 속한 블록 — 글이 '추가'만 되는 피드는 여기 안 들어간다
    spotCount: new WeakMap(), // 블록 → 교체된 글을 번역한 횟수
    waiting: new Map(),       // 요소 → 화면 근처에 오길 기다리는 unit id들
    queue: new Set(),         // 화면 근처에 온 unit id
    pendingSince: new WeakMap(), // 블록 → 번역을 기다리기 시작한 시각
    roots: new Set(),
    hidden: new Set(),        // 숨어 있어 건너뛴 요소
    hiddenTimer: setInterval(checkHidden, AUTO.HIDDEN_CHECK_MS),
    retries: new Map(),       // 원문 → 번역이 빠져 다시 보낸 횟수
    inFlight: null,           // { ids, done, timer }
    joining: false,           // 수동 번역에 끼워 넣기를 요청하고 답을 기다리는 중
    finished: 0,              // 표시기가 떠 있는 동안 끝낸 글 수
    shownTotal: 0,            // 표시기에 마지막으로 반영한 전체 글 수
    failures: 0,
    scanTimer: null,
    scanDeadline: 0,
    flushTimer: null,
    route: { key: pageKey(), historyLength: history.length },
    lastClickAt: 0,
    lastActivityAt: Date.now(),
  };
  // 방금 끝난 번역이 다룬 글은 다시 보내지 않는다 (필터가 제외한 것, 번역에 실패한 것 포함)
  unitMap.forEach((unit) => unit.nodes.forEach((n) => auto.seen.add(n)));

  auto.visibility = new IntersectionObserver(onAutoVisible, { rootMargin: '100% 0px' }); // 위아래 한 화면씩 여유
  auto.mutations = new MutationObserver(onAutoMutations);
  auto.mutations.observe(document.body, { childList: true, subtree: true, characterData: true });
  document.addEventListener('visibilitychange', scheduleAutoFlush);
  for (const type of AUTO_ACTIVITY_EVENTS) {
    window.addEventListener(type, onAutoActivity, { capture: true, passive: true });
  }
  autoStopReason = null;
  scheduleAutoScan(document.body); // 번역이 도는 동안 추가된 글
  reportAutoState();
}

const AUTO_ACTIVITY_EVENTS = ['scroll', 'wheel', 'pointermove', 'touchstart', 'keydown', 'click'];

function stopAuto(reason) {
  if (!auto) return;
  const a = auto;
  auto = null;
  autoStopReason = reason;
  autoStopRoute = a.route;
  // 아직 안 보낸 글을 남겨 두면 다시 켤 때 이미 다룬 글로 보고 건너뛴다
  [...a.queue, ...Array.from(a.waiting.values()).flat()].forEach((id) => unitMap.delete(id));
  renderAutoProgress();
  a.mutations.disconnect();
  a.visibility.disconnect();
  clearInterval(a.hiddenTimer);
  clearTimeout(a.scanTimer);
  clearTimeout(a.flushTimer);
  document.removeEventListener('visibilitychange', scheduleAutoFlush);
  for (const type of AUTO_ACTIVITY_EVENTS) {
    window.removeEventListener(type, onAutoActivity, { capture: true });
  }
  if (a.inFlight) {
    clearTimeout(a.inFlight.timer);
    a.inFlight.ids.forEach((id) => unitMap.delete(id)); // 늦게 온 번역이 적용되지 않도록
    stopSessionKeepalive();
    try { chrome.runtime.sendMessage({ action: 'auto-cancel' }); } catch (err) { /* background 부재 */ }
  }
  renderPageButton();
  reportAutoState();
}

// 페이지 버튼이 자동 번역 때문에 도는 중인가. 하단 막대와 함께 켜지고 꺼져서 묶음 사이에 깜빡이지 않는다
function isAutoBusy() {
  return !!auto && !manualRunning && !showingOriginal && progressState.visible;
}

// 사용자가 끔 — 이 묶음만 취소하면 다음 글에서 곧바로 다시 돈다
function cancelAuto() {
  stopAuto('user');
  showPageNotice('자동 번역이 취소되었습니다.', false, { label: '다시 켜기', run: resumeAuto });
}

// 사용자가 껐거나 서버 문제로 꺼진 자동 번역만, 같은 페이지에서 다시 켤 수 있다
function canResumeAuto() {
  return !auto && !manualRunning && settings.autoTranslate === true && hasTranslation()
    && (autoStopReason === 'user' || autoStopReason === 'server')
    && !isRouteChange(autoStopRoute, { key: pageKey(), historyLength: history.length, sinceClick: Infinity });
}

function resumeAuto() {
  if (!canResumeAuto()) return;
  if (showingOriginal) { switchView(false); return; } // 번역으로 돌아가면서 켜진다
  startAuto();
  fadeOut(pageUi('lm-translate-notice'));
}

function autoState() {
  return { action: 'auto-state', active: !!auto && !manualRunning, reason: autoStopReason, canResume: canResumeAuto() };
}

function reportAutoState() {
  try { chrome.runtime.sendMessage(autoState()); } catch (err) { /* 팝업이 닫혀 있음 */ }
}

function onAutoActivity(event) {
  if (!auto) return;
  const now = Date.now();
  const wasIdle = now - auto.lastActivityAt > AUTO.IDLE_MS;
  auto.lastActivityAt = now;
  // 키보드는 Enter만 — 스페이스·화살표로 스크롤할 때 주소를 바꾸는 사이트를 페이지 이동으로 보면 안 된다
  if (event.type === 'click' || event.key === 'Enter') auto.lastClickAt = now;
  // 접힌 글 펼치기는 노드 추가 없이 스타일만 바뀌는 경우가 많아 클릭 뒤엔 전체를 훑는다
  if (event.type === 'click') scheduleAutoScan(document.body);
  if (wasIdle) scheduleAutoFlush();
}

function onAutoMutations(mutations) {
  if (!auto) return;
  const now = Date.now();
  if (stopIfRouteChanged(now)) return;
  for (const m of mutations) {
    const el = m.type === 'characterData' ? m.target.parentElement : m.target;
    if (!el) continue;
    auto.touchedAt.set(m.target, now);
    auto.touchedAt.set(el, now);
    if (m.type === 'characterData') { // 사이트가 새 내용을 썼으니 다시 후보 (우리가 쓴 건 여기 안 온다)
      auto.seen.delete(m.target);
      translatedNodes.delete(m.target);
    }
    if (m.type === 'characterData' || m.removedNodes.length > 0) auto.churnTargets.add(el);
    scheduleAutoScan(el);
  }
}

// 우리가 하는 DOM 변경(주입, 긴 텍스트 분할)을 감시자가 '사이트의 변화'로 보지 않게 한다.
// 그 전에 쌓인 사이트 쪽 변화는 버리지 않고 먼저 처리한다
function withoutObserving(change) {
  if (auto) onAutoMutations(auto.mutations.takeRecords());
  const result = change();
  if (auto) auto.mutations.takeRecords();
  return result;
}

function stopIfRouteChanged(now) {
  const current = {
    key: pageKey(),
    historyLength: history.length,
    sinceClick: now - auto.lastClickAt,
  };
  if (isRouteChange(auto.route, current)) {
    stopAuto('navigation');
    return true;
  }
  auto.route = current;
  return false;
}

function scheduleAutoScan(root) {
  if (!auto) return;
  auto.roots.add(root);
  const now = Date.now();
  if (auto.scanTimer === null) auto.scanDeadline = now + AUTO.MAX_WAIT_MS;
  clearTimeout(auto.scanTimer);
  auto.scanTimer = setTimeout(runAutoScan, Math.max(0, Math.min(AUTO.DEBOUNCE_MS, auto.scanDeadline - now)));
}

function runAutoScan() {
  if (!auto) return;
  auto.scanTimer = null;
  if (showingOriginal) return; // 원문을 새 글로 보면 안 된다. roots는 남겨 두고 showTranslation이 다시 부른다
  if (stopIfRouteChanged(Date.now())) return;

  let roots = new Set();
  for (const el of auto.roots) {
    if (!el.isConnected) continue;
    const root = autoScanRoot(el, classifyForAuto);
    if (!root) continue;
    roots.add(root);
    if (auto.churnTargets.has(el)) {
      auto.churnTargets.delete(el);
      auto.churned.add(root);
    }
  }
  auto.roots.clear();
  roots = roots.size > AUTO.MAX_ROOTS ? [document.body] : outermostRoots(Array.from(roots));

  dropPendingIn(roots);
  const isSeen = (node) => auto.seen.has(node);
  const units = withoutObserving(() => Array.from(roots)
    .flatMap((root) => extractUnits(root, { classify: classifyForAuto, isSeen })));
  for (const { id } of units) {
    const unit = unitMap.get(id);
    unit.raw = unitRawText(unit);
    unit.nodes.forEach((n) => auto.seen.add(n));
    waitUntilVisible(id, unit);
  }
  dropRemovedWaiting();
}

// 아직 안 보낸 글이 있던 블록에 글이 더 붙었으면 버리고 합쳐서 다시 추출한다 —
// 조각조각 붙는 문장이 토막으로 번역되지 않도록
function dropPendingIn(roots) {
  const blocks = new Set(roots);
  for (const root of blocks) {
    (auto.waiting.get(root) || []).forEach(forgetUnit);
    auto.waiting.delete(root);
  }
  for (const id of Array.from(auto.queue)) {
    const unit = unitMap.get(id);
    if (!unit || !blocks.has(unit.spot)) continue;
    auto.queue.delete(id);
    forgetUnit(id);
  }
}

// 화면에 오기 전에 사이트가 치운 요소 — 붙잡고 있으면 메모리가 계속 는다
function dropRemovedWaiting() {
  for (const [el, ids] of Array.from(auto.waiting)) {
    if (el.isConnected) continue;
    auto.visibility.unobserve(el);
    auto.waiting.delete(el);
    ids.forEach(forgetUnit);
  }
}

// 번역하지 않고 버린다. 노드가 다시 붙으면(가상 스크롤) 새로 추출되도록 seen에서도 뺀다
function forgetUnit(id) {
  const unit = unitMap.get(id);
  if (!unit) return;
  unitMap.delete(id);
  for (const n of unit.nodes) auto.seen.delete(n);
}

function waitUntilVisible(id, unit) {
  let el = unit.block;
  // display:contents 등 상자가 없는 요소는 관찰해도 신호가 안 온다
  while (el && el.getClientRects().length === 0) el = el.parentElement;
  if (!el) { unitMap.delete(id); return; }
  unit.spot = el;
  if (!auto.waiting.has(el)) auto.waiting.set(el, []);
  auto.waiting.get(el).push(id);
  auto.visibility.unobserve(el); // 이미 관찰 중이던 요소도 새 글에 대해 신호를 다시 받도록
  auto.visibility.observe(el);
}

function onAutoVisible(entries) {
  if (!auto) return;
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    auto.visibility.unobserve(entry.target);
    for (const id of auto.waiting.get(entry.target) || []) auto.queue.add(id);
    auto.waiting.delete(entry.target);
    if (!auto.pendingSince.has(entry.target)) auto.pendingSince.set(entry.target, Date.now());
  }
  if (auto.inFlight && progressState.visible) renderAutoProgress(); // 늘어난 만큼 되감는다
  scheduleAutoFlush();
}

function scheduleAutoFlush(delay) {
  if (!auto) return;
  clearTimeout(auto.flushTimer);
  auto.flushTimer = setTimeout(flushAuto, typeof delay === 'number' ? delay : 100); // 이벤트 객체로도 불린다
}

// 내용이 바뀐 글은 버리고 그 자리를 다시 훑는다
function discardStaleUnit(id, unit) {
  forgetUnit(id);
  if (unit.spot && unit.spot.isConnected) scheduleAutoScan(unit.spot);
}

// 단위의 글이나, 그 글을 블록까지 감싼 요소 중 가장 늦게 바뀐 시각
function lastTouchedAt(unit, touchedAt) {
  let latest = Math.max(...unit.nodes.map((n) => touchedAt.get(n) || 0));
  for (let el = unit.nodes[0].parentElement; el; el = el.parentElement) {
    latest = Math.max(latest, touchedAt.get(el) || 0);
    if (el === unit.block) break;
  }
  return latest;
}

function flushAuto() {
  if (!auto || auto.inFlight || auto.joining || showingOriginal) return;
  const now = Date.now();
  if (isAutoPaused(document.hidden, now - auto.lastActivityAt)) return; // 돌아오면 이벤트가 다시 부른다

  const candidates = [];
  const known = []; // 앞서 번역한 글이 다시 그려진 것
  let settleIn = Infinity; // 가장 먼저 잠잠해질 글까지 남은 시간
  for (const id of Array.from(auto.queue)) {
    const unit = unitMap.get(id);
    if (!unit || !unit.nodes.every((n) => n.isConnected)) {
      auto.queue.delete(id);
      forgetUnit(id);
      continue;
    }
    if (unitRawText(unit) !== unit.raw) {
      auto.queue.delete(id);
      discardStaleUnit(id, unit);
      continue;
    }
    const touched = lastTouchedAt(unit, auto.touchedAt);
    const readyAt = Math.min(touched + AUTO.SETTLE_MS,
      (auto.pendingSince.get(unit.spot) || now) + AUTO.SETTLE_MAX_MS);
    if (readyAt > now) { settleIn = Math.min(settleIn, readyAt - now); continue; }

    const cached = translationCache.get(unit.text);
    if (cached !== undefined) {
      auto.queue.delete(id);
      known.push({ id, unit, translated: cached });
      continue;
    }
    if (auto.churned.has(unit.spot) && (auto.spotCount.get(unit.spot) || 0) >= AUTO.MAX_PER_SPOT) {
      auto.queue.delete(id);
      unitMap.delete(id);
      continue;
    }
    const rect = unit.spot.getBoundingClientRect();
    const distance = rect.bottom < 0 ? -rect.bottom : Math.max(0, rect.top - window.innerHeight);
    if (distance > window.innerHeight * 2) { // 기다리는 사이 지나쳐 갔다 — 다시 가까워지면
      auto.queue.delete(id);
      waitUntilVisible(id, unit);
      continue;
    }
    candidates.push({ id, length: unit.text.length, distance });
  }

  if (known.length > 0) {
    applyTranslations(known);
    known.forEach(({ id }) => unitMap.delete(id));
    if (!auto) return; // 밀린 변화를 처리하다 페이지 이동이 드러남
  }

  const ids = pickAutoBatch(candidates, AUTO.MAX_UNITS, AUTO.MAX_CHARS);
  if (ids.length > 0) (manualRunning ? joinManualTranslation : sendAutoBatch)(ids);
  else if (settleIn !== Infinity) scheduleAutoFlush(settleIn);
}

// 글이 교체된 자리면 요청 횟수를 센다
function countSpots(a, spots) {
  spots.forEach((el) => {
    if (a.churned.delete(el)) a.spotCount.set(el, (a.spotCount.get(el) || 0) + 1);
  });
}

// 수동 번역 도중에 나타난 글은 그 번역에 끼워 넣는다. 적용·재시도·진행률은 그 번역이 맡는다
function joinManualTranslation(ids) {
  const a = auto;
  const spots = new Set(ids.map((id) => unitMap.get(id).spot));
  const units = ids.map((id) => ({ id, text: unitMap.get(id).text }));
  ids.forEach((id) => a.queue.delete(id));
  a.joining = true;
  chrome.runtime.sendMessage({ action: 'auto-translate', join: true, units }, (response) => {
    const accepted = !chrome.runtime.lastError && response && response.accepted;
    if (auto !== a) return;
    a.joining = false;
    if (!accepted) { // 아직 번역 단계가 아니거나 막 끝났다
      ids.forEach((id) => { if (unitMap.has(id)) a.queue.add(id); });
      scheduleAutoFlush(AUTO.RETRY_MS);
      return;
    }
    spots.forEach((el) => a.pendingSince.delete(el));
    countSpots(a, spots);
    withoutObserving(() => showAdded(ids.length));
    scheduleAutoFlush();
  });
}

function sendAutoBatch(ids) {
  const a = auto;
  const spots = new Set(ids.map((id) => unitMap.get(id).spot));
  const batch = { ids, done: new Set(), timer: setTimeout(() => finishAutoBatch(batch, { ok: false }), AUTO.RESULT_TIMEOUT_MS) };
  a.inFlight = batch;
  ids.forEach((id) => a.queue.delete(id));
  renderAutoProgress(); // 대기열에서 뺀 뒤에 — 먼저 그리면 같은 글을 두 번 센다
  spots.forEach((el) => a.pendingSince.delete(el));
  startSessionKeepalive();
  const units = ids.map((id) => ({ id, text: unitMap.get(id).text }));
  chrome.runtime.sendMessage({ action: 'auto-translate', units }, (response) => {
    if (auto !== a || a.inFlight !== batch) return;
    if (!chrome.runtime.lastError && response && response.accepted) {
      countSpots(a, spots);
      return;
    }
    // 수동 번역이 도는 중 — 큐에 되돌리고 나중에
    clearTimeout(batch.timer);
    a.inFlight = null;
    renderAutoProgress();
    stopSessionKeepalive();
    ids.forEach((id) => a.queue.add(id));
    scheduleAutoFlush(AUTO.RETRY_MS);
  });
}

// 자동 번역도 수동 번역과 같은 진행률 표시기를 쓴다.
// 금방 끝나면 띄우지 않고, 묶음이 이어지는 동안에는 깜빡이지 않게 늦게 내린다.
// 전체는 표시기가 뜬 뒤 끝낸 글 + 지금 묶음 + 화면 근처에서 기다리는 글이다
let autoProgressTimer = null;
function renderAutoProgress() {
  clearTimeout(autoProgressTimer);
  if (manualRunning) return; // 수동 번역이 표시기를 쓰는 중
  const a = auto;
  const batch = a && a.inFlight;
  if (!batch) {
    const end = () => {
      if (manualRunning) return;
      if (a) a.finished = a.shownTotal = 0;
      if (!progressState.visible) return;
      withoutObserving(hideProgressBar);
      renderPageButton();
    };
    if (!progressState.visible) end();
    else autoProgressTimer = setTimeout(end, a && a.queue.size > 0 ? 3500 : 900);
    return;
  }
  const show = () => withoutObserving(() => {
    const appearing = !progressState.visible;
    const total = a.finished + batch.ids.length + a.queue.size;
    const added = progressState.visible ? total - a.shownTotal : 0;
    a.shownTotal = total;
    updateProgressBar(((a.finished + batch.done.size) / total) * 100, '새 글 번역 중');
    if (added > 0) showAdded(added);
    if (appearing) renderPageButton();
  });
  if (progressState.visible) show();
  else autoProgressTimer = setTimeout(show, 500);
}

function finishAutoBatch(batch, result) {
  if (!auto || !batch || auto.inFlight !== batch) return;
  clearTimeout(batch.timer);
  if (result.ok) batch.ids.forEach((id) => batch.done.add(id)); // 번역할 필요가 없어 빠진 글까지 — 100%로 끝난다
  if (progressState.visible) renderAutoProgress();
  if (result.ok) auto.finished += batch.ids.length;
  auto.inFlight = null;
  renderAutoProgress();
  stopSessionKeepalive();
  if (result.ok) {
    auto.failures = 0;
    retryMissed(result.missed || []);
    batch.ids.forEach((id) => unitMap.delete(id));
    pruneUndoRecords();
    scheduleAutoFlush();
    return;
  }
  auto.failures++;
  if (auto.failures >= AUTO.MAX_FAILURES) {
    stopAuto('server');
    showPageNotice('서버 응답이 계속 실패해 자동 번역을 껐습니다', true, { label: '다시 켜기', run: resumeAuto });
    return;
  }
  batch.ids.forEach((id) => { if (unitMap.has(id)) auto.queue.add(id); });
  scheduleAutoFlush(AUTO.RETRY_MS);
}

// 모델이 빠뜨린 글 — 새 글처럼 다시 찾아 다음 묶음에 넣는다
function retryMissed(ids) {
  for (const id of ids) {
    const unit = unitMap.get(id);
    if (!unit) continue;
    const tries = auto.retries.get(unit.text) || 0;
    if (tries >= AUTO.MAX_RETRIES || !unit.block || !unit.block.isConnected) continue;
    auto.retries.set(unit.text, tries + 1);
    forgetUnit(id);
    scheduleAutoScan(unit.block);
  }
}

// 무한 스크롤에서 사이트가 버린 노드를 되돌리기 기록이 계속 붙잡고 있지 않도록
function pruneUndoRecords() {
  if (unitUndoRecords.length < AUTO.UNDO_PRUNE_AT) return;
  unitUndoRecords = unitUndoRecords.filter((r) => (r.translated ? r.originalNodes : r.insertedNodes).some((n) => n.isConnected));
}

// ── 메시지 처리 (popup ↔ content script) ─────────────────

function setupMessageHandler() {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    console.log(`[LM Translate] onMessage received:`, JSON.stringify(message));
    console.log(`[LM Translate] sender:`, sender ? JSON.stringify(sender) : 'null');

    switch (message.action) {
      case 'text-translated':
        finishSelectionRequest(message.requestId, message.text, message.error);
        sendResponse({ ok: true }); // 받았다는 답이 없으면 background가 보관했다가 다음 핑에 실어 보낸다
        return false;

      case 'chat-state':
        applyChats(message.chats);
        return false;

      case 'chat-delta':
        applyChatDelta(message);
        return false;

      case 'chat-nudge':
        sendToBackground({ action: 'chat-ping' });
        return false;

      case 'open-chat':
        openChat('ask');
        sendResponse({ ok: true });
        return false;

      case 'extract-units':
        afterSwitch(() => {
          console.log('[LM Translate] extract-units requested');
          withoutObserving(() => paragraphs.slice().forEach((p) => closeParagraph(p)));
          const units = extractUnits();
          if (message.fresh) { // 이미 번역한 글도 다시 보낸다. 화면은 새 번역이 올 때까지 그대로 둔다
            for (const { unit, insertedNodes } of unitUndoRecords) {
              if (!unit || !insertedNodes.some((n) => n.isConnected)) continue;
              unitMap.set(unit.id, unit); // 자동 번역은 끝난 단위를 잊는다
              units.push({ id: unit.id, text: unit.text, known: true });
            }
          }
          startAuto(); // 번역하는 동안 나타나는 글도 끼워 넣는다 (설정이 켜져 있을 때만)
          console.log(`[LM Translate] extracted ${units.length} units`);
          const byId = new Map(units.map((u) => [u.id, u]));
          sendResponse(inReadingOrder(Array.from(byId.keys())).map((id) => byId.get(id)));
        });
        return true;

      case 'saved-applied':
        showPageNotice(message.left > 0 ? `저장된 번역을 쓰고 ${message.left}개만 새로 번역했어요` : '저장된 번역을 적용했어요');
        return false;

      case 'reading-order':
        sendResponse(inReadingOrder(Array.from(unitMap.keys())));
        return false;

      case 'inject-units': {
        const items = message.results.map(({ id, translated, plain }) => ({ id, unit: unitMap.get(id), translated, plain }));
        const statuses = applyTranslations(items);
        if (auto && auto.inFlight) {
          message.results.forEach(({ id }) => auto.inFlight.done.add(id));
          if (progressState.visible) renderAutoProgress();
        }
        console.log(`[LM Translate] inject-units: ${JSON.stringify(statuses.map((s) => s.status))}`);
        // 표시기를 여기서 내리지 말 것 — 부분 적용으로 이 메시지가 세션 중 여러 번 오므로
        // 첫 그룹이 적용되는 순간 진행률이 사라진다. 표시기는 hideProgress가 확실히 내린다
        sendResponse(statuses);
        return false;
      }

      case 'extract-fallback-nodes': {
        const segs = extractFallbackNodes(message.unitId);
        console.log(`[LM Translate] extract-fallback-nodes(${message.unitId}): ${segs.length} segments`);
        sendResponse(segs);
        return false;
      }

      case 'extract-nodes':
        // popup이 텍스트 노드 목록 요청
        console.log('[LM Translate] extract-nodes requested');
        const nodes = extractTextNodes();
        console.log(`[LM Translate] extracted ${nodes.length} text nodes`);
        // background에는 id/text만 필요 — DOM 노드 참조 등은 직렬화에서 제외
        sendResponse(nodes.map(({ id, text }) => ({ id, text })));
        return false;

      case 'inject-translations':
        // background가 번역 결과를 보냄 → DOM에 주입
        console.log(`[LM Translate] inject-translations: ${message.translations.length} translations`);
        applyNodeTranslations(message.translations);
        sendResponse({ ok: true });
        return false;

      case 'setProgress':
        // background가 배치 진행률을 보냄 → 페이지 progress bar 업데이트
        if (manualRunning) withoutObserving(() => updateProgressBar(message.percent, message.text)); // 취소한 뒤 늦게 온 것은 버린다
        sendResponse({ ok: true });
        return false;

      case 'showProgress':
        stopAuto('restart'); // 수동 번역이 페이지 전체를 다룬다. 끝나면 auto-arm으로 다시 켜진다
        manualRunning = true;
        switchView(false); // 원문을 보던 중이면 — 이미 번역한 글을 또 추출하지 않도록 (extract-units가 기다린다)
        unfinishedRoute = null;
        manualRoute = { key: pageKey(), historyLength: history.length };
        settlePageButton();
        showProgressBar();
        startSessionKeepalive(); // 세션 시작 — background를 세션 내내 살려둔다
        sendResponse({ ok: true });
        return false;

      case 'hideProgress': // background가 finally에서 반드시 보내므로 모든 종료 경로가 여기로 온다
        endManual(message.keepAuto, message.unfinished);
        sendResponse({ ok: true });
        return false;

      case 'auto-arm': // 수동 번역이 끝남
        if (auto) { // 번역 도중에 이미 켜 두었다
          reportAutoState();
          scheduleAutoFlush();
        } else startAuto();
        if (auto) retryMissed(message.missed || []);
        sendResponse({ ok: true });
        return false;

      case 'auto-result':
        if (auto) finishAutoBatch(auto.inFlight, message);
        sendResponse({ ok: true });
        return false;

      case 'auto-stop': // 팝업의 '끄기'
        stopAuto('user');
        sendResponse(autoState());
        return false;

      case 'auto-resume': // 팝업의 '다시 켜기'
        resumeAuto();
        sendResponse(autoState());
        return false;

      case 'get-auto-state':
        sendResponse(autoState());
        return false;

      case 'get-view-state':
        sendResponse(viewState());
        return false;

      case 'toggle-view':
        toggleView(() => sendResponse(viewState()));
        return true;

      case 'show-notice':
        showPageNotice(message.message, message.failed);
        sendResponse({ ok: true });
        return false;

      default:
        sendResponse({ error: 'Unknown action' });
        return false;
    }
  });
}

// ── LLM 요청 keepalive (iOS 이식 1단계) ──────────────────
//
// iOS의 비영속 background는 유휴 25~30초에 죽는데, **진행 중인 fetch는 유휴
// 타이머를 리셋하지 않는다** (실측: fetch 도중 30초에 사망). 반면 content script가
// 보내는 메시지는 리셋한다. 그래서 LLM 요청이 도는 동안 10초마다 핑을 쏴서
// background를 살려둔다. 실측 근거는 docs/ios-portability.md §0,
// 설계는 docs/superpowers/specs/2026-07-26-ios-content-script-orchestration.md §4.
//
// 핑에 requestId를 실어 보내는 이유: background가 '핑이 끊긴 요청'을 스스로
// abort할 수 있게 하기 위함. 명시적 취소·탭 닫힘·페이지 이동·content script 사망이
// 전부 '핑이 안 온다' 하나로 수렴한다 (같은 스펙 §7-②).
//
// 아래 createKeepalive가 콜백 동기 코어인 이유는 llmSemaphore와 같다 —
// 이 프로젝트의 테스트 하니스(JavaScriptCore 동기 러너)는 프로미스·타이머를
// 못 돌리므로, 타이머 수명 관리를 주입 가능한 동기 코어로 분리해야 검증된다.

const KEEPALIVE_INTERVAL_MS = 10000; // background 유휴 수명(실측 25~30초)의 절반 이하

let llmRequestSeq = 0;
function newRequestId() {
  llmRequestSeq += 1;
  return `req_${Date.now()}_${llmRequestSeq}_${Math.random().toString(36).slice(2, 6)}`;
}

function createKeepalive(requestId, deps) {
  const send = deps.send;
  const setTimer = deps.setInterval;
  const clearTimer = deps.clearInterval;
  const intervalMs = deps.intervalMs;
  let handle = null;

  return {
    start() {
      if (handle !== null) return; // 중복 시작 방어
      handle = setTimer(() => send({ action: 'keepalive', requestId }), intervalMs);
    },
    // 중복 정지 방어는 llmSemaphore release의 released 플래그와 같은 성격 —
    // 정지 누락이 핑 누수(영원히 도는 타이머)를, 이중 정지가 남의 핸들 해제를 부른다
    stop() {
      if (handle === null) return;
      clearTimer(handle);
      handle = null;
    },
    isRunning() { return handle !== null; },
  };
}

// ── 세션 지속 keepalive (iOS 이식 2단계) ─────────────────
//
// 오케스트레이션이 아직 background에 있으므로, 세션이 도는 내내 background가
// 살아있어야 한다. showProgress~hideProgress 구간에 핑을 유지한다 —
// background가 hideProgress를 finally에서 보내므로 완료·에러·취소·조기 return이
// 전부 정지 신호로 이어진다.
//
// 안전장치로 최대 지속시간을 둔다. hideProgress가 어떤 이유로든 유실되면
// (탭이 죽어 메시지가 안 옴 등) 핑이 영원히 도는 것을 막는다.
const SESSION_KEEPALIVE_MAX_MS = 1800000; // 30분 — 가장 느린 모델의 큰 페이지도 덮는 상한

let sessionKeepalive = null;
let sessionKeepaliveDeadline = 0;

function startSessionKeepalive() {
  sessionKeepaliveDeadline = Date.now() + SESSION_KEEPALIVE_MAX_MS;
  if (sessionKeepalive) return; // 중복 시작 방어 (재번역 등)
  sessionKeepalive = createKeepalive('session', {
    send: (msg) => { try { chrome.runtime.sendMessage(msg); } catch (err) { /* 무시 */ } },
    setInterval: (fn, ms) => setInterval(() => {
      if (Date.now() > sessionKeepaliveDeadline) { stopSessionKeepalive(); return; }
      fn();
    }, ms),
    clearInterval: (h) => clearInterval(h),
    intervalMs: KEEPALIVE_INTERVAL_MS,
  });
  sessionKeepalive.start();
}

function stopSessionKeepalive() {
  if (!sessionKeepalive) return;
  sessionKeepalive.stop();
  sessionKeepalive = null;
}

// LLM 요청 1건을 background에 위임하고, 도는 동안 keepalive를 유지한다.
// **stop()은 반드시 finally에서** — 이 불변식이 깨지면 핑이 영원히 남는다.
async function callLlm(kind, payload, settings) {
  const requestId = newRequestId();
  const keepalive = createKeepalive(requestId, {
    send: (msg) => { try { chrome.runtime.sendMessage(msg); } catch (err) { /* background 부재는 무시 */ } },
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h),
    intervalMs: KEEPALIVE_INTERVAL_MS,
  });
  keepalive.start();
  try {
    return await chrome.runtime.sendMessage({
      action: 'llm-request', requestId, kind, payload, settings,
    });
  } finally {
    keepalive.stop();
  }
}
