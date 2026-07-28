/**
 * content.js — 핵심 번역 로직
 *
 * - DOM 탐색: script/style/input/pre/code 등 제외, 가시 텍스트만 추출
 * - 텍스트 배치 결합 → background script가 LLM 서버 API 호출
 * - DOM 주입: textNode.textContent 교체, translatedNodes(WeakSet)에 노드 실체 기록
 * - Undo: 원문 복원 + WeakSet에서 제거 (재번역 대상 복귀)
 * - MutationObserver: SPA/무한스크롤 대응
 * - 메시지 처리: background ↔ 양방향 통신
 *
 * 메시지 흐름:
 *   background ──chrome.tabs.sendMessage──▶ content script
 *   content script ◀──chrome.tabs.sendMessage── background (setProgress/showProgress/hideProgress)
 */

// ── 상수 ─────────────────────────────────────────────────

const CONFIG = {
  OBSERVER_DEBOUNCE: 500, // MutationObserver 디바운스 (ms)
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

// content script가 실제로 소비하는 설정은 maxSegmentChars(getMaxSegmentChars)와
// progressStyle(resolveProgressStyle) 둘뿐. 나머지 키는 storage에서 그대로 들어와 보관만 됨
let settings = {
  serverUrl: 'http://localhost:1234',
  model: 'qwen3:8b',
  sourceLang: 'auto',
  progressStyle: 'bar',
};

let originalMap = new Map();  // id → { node, originalText }

// 번역된 텍스트 노드 실체 기록 — DOM 속성 대신 JS쪽 WeakSet.
// "기록 단위 = 작업 단위(텍스트 노드)" 원칙: 동적으로 추가된 새 노드는 집합에 없으므로
// 자동으로 번역 대상이 됨 (더보기/무한스크롤/채팅 등). 노드가 GC되면 항목도 함께 소멸.
// 프레임워크가 노드를 갈아끼우면 번역도 원문으로 돌아가므로 재번역되는 게 올바른 동작
let translatedNodes = new WeakSet();
let translationId = 0;        // 고유 ID 접두사
let observer = null;          // MutationObserver
let debounceTimer = null;     // 디바운스 타이머

let unitMap = new Map();       // unitId → { nodes, markers, text } (블록 단위 번역)
let unitUndoRecords = [];      // 주입 역연산 기록 — { parent, originalNodes, insertedNodes, snapshots }

// ── 초기화 ───────────────────────────────────────────────

init();

async function init() {
  await loadSettings();
  setupMessageHandler();
  setupSettingsSync();
  observeMutations();
  renderProgress();
}

// ── 진행률 표시기 ────────────────────────────────────────
//
// 표시 스타일은 settings.progressStyle로 고른다:
//   'bar'    — 페이지 하단 가로 막대 (기본, 옛 동작 그대로)
//   'circle' — 우하단 도넛형 원 (가운데 구멍 + 퍼센트 숫자)
//   'none'   — 표시 안 함
//
// **표시 여부와 세션 keepalive는 별개 관심사다.** 'none'이어도 showProgress/hideProgress
// 메시지는 그대로 오고 startSessionKeepalive/stopSessionKeepalive는 계속 돈다 —
// 여기서 두 관심사를 섞으면 표시를 끈 사용자만 iOS에서 background가 죽어 번역이 끊긴다.

const PROGRESS_ID = 'lm-translate-progress';
const PROGRESS_STYLES = ['bar', 'circle', 'none'];
const PROGRESS_RING_CIRCUMFERENCE = 125.664; // 2π×20 — content.css의 r=20과 함께 바뀌어야 함

// 표시기의 진실의 원천. 스타일 변경 시 DOM을 통째로 갈아끼우므로
// (막대 ↔ 원은 구조가 다름) 진행 상태를 DOM 밖에 들고 있어야 재조립할 수 있다
let progressState = { percent: 0, text: '', visible: false };

function resolveProgressStyle(raw) {
  return PROGRESS_STYLES.indexOf(raw) >= 0 ? raw : 'bar';
}

// SVG 도넛의 채움 길이 — stroke-dasharray를 둘레로 고정하고 offset을 줄여 채운다
function progressDashOffset(percent) {
  return PROGRESS_RING_CIRCUMFERENCE * (1 - clampPercent(percent) / 100);
}

function clampPercent(percent) {
  const n = Number(percent);
  if (!isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

// 클래스 이름은 전부 lm- 접두사를 붙인다. **여긴 페이지의 전역 CSS 네임스페이스다** —
// `ring`/`bar`/`visible` 같은 흔한 이름을 쓰면 사이트 CSS가 우리 요소를 그대로 때린다
// (실제로 어떤 사이트의 `.ring` 규칙이 SVG에 파란 배경을 칠해 원 위에 파란 사각형이 떴다).
// 컨테이너 id만 네임스페이스하고 자식 클래스를 안 하면 반쪽짜리 방어다
function progressMarkup(style) {
  if (style === 'circle') {
    return '<svg class="lm-ring" viewBox="0 0 48 48" aria-hidden="true">'
      + '<circle class="lm-ring-track" cx="24" cy="24" r="20"></circle>'
      + '<circle class="lm-ring-fill" cx="24" cy="24" r="20"></circle>'
      + '</svg><span class="lm-ring-label">0%</span>';
  }
  return '<div class="lm-bar"></div>';
}

// 현재 스타일에 맞는 표시기 요소를 보장한다 ('none'이면 제거하고 null).
// 스타일이 바뀌었으면 기존 요소를 버리고 새로 만든다 — 구조가 달라 재사용 불가
function ensureProgressIndicator() {
  const style = resolveProgressStyle(settings.progressStyle);
  let el = document.getElementById(PROGRESS_ID);
  if (style === 'none') {
    if (el) el.remove();
    return null;
  }
  if (el && el.dataset.progressStyle === style) return el;
  if (el) el.remove();
  if (!document.body) return null;
  el = document.createElement('div');
  el.id = PROGRESS_ID;
  el.dataset.progressStyle = style;
  el.className = `lm-style-${style}`;
  el.innerHTML = progressMarkup(style);
  document.body.appendChild(el);
  return el;
}

// progressState → DOM. 스타일 전환·설정 변경·진행률 갱신이 전부 이 하나를 거친다
function renderProgress() {
  const el = ensureProgressIndicator();
  if (!el) return;
  el.classList.toggle('lm-visible', progressState.visible);
  el.title = progressState.text || '';
  const percent = clampPercent(progressState.percent);
  const bar = el.querySelector('.lm-bar');
  if (bar) bar.style.width = `${percent}%`;
  const fill = el.querySelector('.lm-ring-fill');
  if (fill) {
    fill.style.strokeDasharray = String(PROGRESS_RING_CIRCUMFERENCE);
    fill.style.strokeDashoffset = String(progressDashOffset(percent));
  }
  const label = el.querySelector('.lm-ring-label');
  if (label) label.textContent = `${Math.round(percent)}%`;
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

// ── 설정 ─────────────────────────────────────────────────

function loadSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get('settings', (data) => {
      settings = normalizeSettings({ ...settings, ...(data.settings || {}) });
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
    if (area !== 'local' || !changes.settings) return;
    settings = normalizeSettings({ ...settings, ...(changes.settings.newValue || {}) });
    renderProgress();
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

// pair 후보 요소의 텍스트가 전부 번역 기록에 있으면 경계 취급 —
// 노드별 폴백이 텍스트 노드만 WeakSet에 기록하므로, 요소 단위로 스킵 판정을 보완.
// 요소 자체에 플래그를 찍지 않는 이유: 나중에 같은 요소에 동적 추가된 새 텍스트가
// 부당하게 스킵되면 안 됨 — 이 판정은 "현재 내용물 전부 번역됨"일 때만 참
function isFullyTranslatedElement(el, isTranslated) {
  let sawText = false;
  let allTranslated = true;
  function walk(node) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (!allTranslated) return;
      if (c.nodeType === 3) {
        if (c.textContent.trim() === '') continue;
        sawText = true;
        if (!isTranslated(c)) allTranslated = false;
      } else if (c.nodeType === 1) {
        walk(c);
      }
    }
  }
  walk(el);
  return sawText && allTranslated;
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
        if (isFullyTranslatedElement(child, ctx.isTranslated)) { flush(); continue; }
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
    // 보이는 텍스트 없는 pair(아이콘 <i>, script만 품은 커스텀 요소 등)는 void로 강등
    // — 빈 태그쌍은 모델이 자주 삼키고, script류 내용은 노출하면 안 됨
    if (!hasVisibleText(el)) {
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
// pair는 원본 요소 실체 재사용(리스너/프레임워크 연결 보존). 스냅샷은 여기서
// 찍지 않음 — injectUnit이 DOM 변형 전에 전체 마커 요소를 한 번에 미리 찍어둠
// (지연 촬영하면 번역이 원래 중첩과 다르게 재배치할 때 appendChild의 자동
// 재부모교체로 인해 아직 안 찍은 조상 스냅샷이 이미 자식을 잃은 상태로 찍혀버림)
function buildNodesFromTree(children, markers, makeTextNode) {
  const out = [];
  for (const c of children) {
    if (c.kind === 'text') { out.push(makeTextNode(c.text)); continue; }
    const el = markers[c.num].el;
    if (c.kind === 'void') { out.push(el); continue; }
    const newChildren = buildNodesFromTree(c.children, markers, makeTextNode);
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
  // DOM 변형 전에 재사용될 마커 요소 전부를 한 번에 스냅샷 — 이후 어떤 재부모교체가
  // 일어나도 각 요소의 "진짜 원본 자식" 기록은 이미 확보돼 있어 순서 무관하게 안전.
  // plain 모드는 마커 요소를 재사용하지 않고(벗겨서 평문 텍스트 노드로만 주입) undo도
  // unit.nodes 원본 실체 복귀만으로 충분하므로 스냅샷 자체가 불필요 — 낭비 방지
  const snapshots = plain ? [] : unit.markers.map((m) => ({
    el: m.el,
    children: Array.prototype.slice.call(m.el.childNodes),
  }));
  const inserted = buildNodesFromTree(newTreeChildren, unit.markers, (t) => document.createTextNode(t));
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

function extractUnits() {
  const maxLen = getMaxSegmentChars();
  const classify = (el) => classifyElement(el, computeDisplayReal);
  const ctx = {
    classify,
    isProtected: (el) => PROTECTED_INLINE_TAGS.has(el.tagName.toUpperCase()),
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
      const plain = stripMarkers(trimmed).trim();
      if (!trimmed || plain === '') continue; // 공백/마커뿐인 조각 제외
      // 글자 없는 조각(•, 숫자뿐)과 이미 한국어인 조각 제외 — 후자는 WeakSet(노드 실체)이 못 잡는
      // 두 경우를 받아냄: 사이트가 노드를 복제해 기번역 텍스트가 새 노드로 재등장 / 처음부터 한국어인 UI 문자열
      if (shouldSkipUnit(plain)) continue;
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
      node.textContent = translation;
      translatedNodes.add(node);
      injected++;
    } catch (err) {
      console.error(`[LM Translate] INJECT FAILED — ${id}, nodeType=${node.nodeType}, text="${(node.textContent||'').slice(0,30)}", error=${err.message}`);
    }
  });

  pendingSplits.forEach((pending, node) => {
    try {
      node.textContent = reassembleParts(pending.parts, pending.translated);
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

// ── Undo ─────────────────────────────────────────────────

function undoTranslation() {
  let count = 0;

  originalMap.forEach((entry, id) => {
    const { node, originalText, originalFull } = entry;

    if (node && node.isConnected) {
      // 분할 노드는 조각(originalText)이 아니라 원문 전체(originalFull)를 복원
      // (같은 노드에 조각 수만큼 반복 기록되지만 같은 값이라 무해)
      node.textContent = originalFull !== undefined ? originalFull : originalText;
    }

    translatedNodes.delete(node); // 재번역 대상으로 복귀 (분할 노드는 중복 호출되지만 무해)
    count++;
  });

  originalMap.clear();
  count += undoUnitTranslations(); // 블록 단위 번역도 복원
  chrome.storage.local.remove(['originalMap']);

  sendMessageToPopup({ action: 'undone' });
}

// ── MutationObserver (SPA / 무한스크롤 대응) ─────────────

function observeMutations() {
  if (observer) return;

  observer = new MutationObserver((mutations) => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      // 새로운 텍스트 노드가 추가되었을 수 있음
      // (번역은 수동으로 트리거되므로 observer는 상태 유지용)
    }, CONFIG.OBSERVER_DEBOUNCE);
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  // SPA 라우트 변경 감지 — 레거시 경로뿐 아니라 블록 단위 경로 상태도 함께 비워야
  // 라우트 전환 후 이전 페이지의 unit/undo 기록이 새 페이지에 잘못 적용되지 않음
  window.addEventListener('popstate', () => {
    originalMap.clear();
    unitMap.clear();
    unitUndoRecords = [];
    chrome.storage.local.remove('originalMap');
  });
}

// ── 메시지 처리 (popup ↔ content script) ─────────────────

function setupMessageHandler() {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    console.log(`[LM Translate] onMessage received:`, JSON.stringify(message));
    console.log(`[LM Translate] sender:`, sender ? JSON.stringify(sender) : 'null');

    switch (message.action) {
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
        injectTranslations(message.translations);
        hideProgressBar();
        sendResponse({ ok: true });
        return false;

      case 'setProgress':
        // background가 배치 진행률을 보냄 → 페이지 progress bar 업데이트
        updateProgressBar(message.percent, message.text);
        sendResponse({ ok: true });
        return false;

      case 'showProgress':
        showProgressBar();
        startSessionKeepalive(); // 세션 시작 — background를 세션 내내 살려둔다
        sendResponse({ ok: true });
        return false;

      case 'hideProgress':
        hideProgressBar();
        stopSessionKeepalive(); // background가 finally에서 반드시 보내므로 모든 종료 경로가 여기로 온다
        sendResponse({ ok: true });
        return false;

      case 'undo':
        console.log('[LM Translate] undo requested');
        undoTranslation();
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

// ── 헬퍼 ─────────────────────────────────────────────────

function sendMessageToPopup(message) {
  try {
    console.log(`[LM Translate] sendMessageToPopup:`, JSON.stringify(message));
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        console.error(`[LM Translate] sendMessageToPopup error:`, chrome.runtime.lastError.message);
      } else {
        console.log(`[LM Translate] sendMessageToPopup response:`, JSON.stringify(response));
      }
    });
  } catch (err) {
    console.error(`[LM Translate] sendMessageToPopup FAILED:`, err.message);
  }
}
