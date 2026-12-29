/**
 * shared.js — 페이지(content)·background·팝업·설정 화면이 모두 쓰는 것.
 * 네 곳 모두 자기 스크립트보다 먼저 읽는다(manifest.json, 각 html). 같은 함수를 다시 만들지 말고 여기에 둔다.
 * src/ 바로 아래로 옮기지 말 것 — Xcode 프로젝트를 다시 만들기 전까지 번들에서 빠진다(docs/xcode-build.md).
 */

// ── 설정 ─────────────────────────────────────────────────

const DEFAULT_SETTINGS = {
  serverUrl: 'http://localhost:1234',
  apiToken: '',              // 비어 있으면 Authorization 헤더를 보내지 않는다
  model: 'qwen3:8b',
  servers: [],               // 등록 서버 [{id, name, serverUrl, apiToken, model}] — settings-pages.js의 serverList() 참고
  activeServerId: '',
  sourceLang: 'auto',
  translationMode: 'batch',  // 'batch' | 'full'
  reasoningEffort: 'none',   // 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  thinkingBudget: '',        // 생각에 쓸 수 있는 토큰. 빈 값 = 보내지 않음, 0 = 정말 0을 보낸다
  maxTokens: 0,              // 0 = 자동. apiTimeout, maxSegmentChars도 같다
  apiTimeout: 0,
  maxSegmentChars: 0,
  maxConcurrentRequests: 1,
  temperature: '',           // 빈 값 = 보내지 않음(서버 기본값). topP, topK도 같다
  topP: '',
  topK: '',
  nodeFallback: true,        // 표시가 어긋난 글을 노드별로 다시 번역해 서식을 지킨다
  filterEnabled: false,      // 번역할 글인지 모델에 먼저 묻는다
  contextEnabled: true,      // 문서 분석 결과를 모든 요청에 함께 보낸다
  briefSampleChars: 0,       // 문서 분석에 보낼 글자 수. 0 = 1500
  glossaryTerms: 0,          // 문서 분석이 뽑는 용어 수. 0 = 15
  saveTranslations: true,    // 번역을 저장해 두고 같은 글에 다시 쓴다
  autoTranslate: true,       // 번역한 페이지에 새로 나타난 글을 이어서 번역
  highlightTranslated: false, // 번역한 글에 옅은 배경
  highlightColor: '#7f77dd',
  highlightStrength: 'light', // 'light' | 'medium' | 'strong'
  switchEffect: 'wave',      // 'wave' | 'fade' | 'none' — 원문 ↔ 번역 전환
  smoothHeight: true,        // 글 길이가 달라질 때 높이를 서서히
  progressStyle: 'bar',      // 'bar' | 'none' — 페이지 아래의 진행 막대
  shortcutTranslate: 'Alt+KeyA', // 번역/취소. 빈 문자열이면 끔
  shortcutToggle: 'Alt+KeyZ',    // 원문 ↔ 번역
  shortcutChat: 'Alt+KeyX',      // 질문하기
  pageButton: 'auto',        // 'auto'(외국어 페이지에만) | 'on' | 'off'
  pageButtonIdleSec: 3,      // 가만히 있으면 버튼을 숨기기까지의 초. 0 = 숨기지 않음
  selectionTranslate: true,  // 글을 선택하면 번역 버튼
  chatButton: true,          // 페이지 구석의 질문 버튼
  chatPresets: ['세 줄로 요약해줘', '쉽게 설명해줘', '핵심 용어를 설명해줘'], // 질문 창에 미리 두는 질문
  chatBothMaxTokens: 0,      // 원문과 번역을 합쳐 이 토큰 수를 넘으면 질문에 원문만 보낸다. 0 = 늘 함께
  imageButton: true,         // 사진에 질문하기
  imagePresets: ['이 사진 설명해줘', '사진 속 글자 번역해줘', '이 도표 해석해줘'], // 사진에 미리 두는 질문
};

// 저장된 설정을 읽을 때는 반드시 이것을 거친다 — 없는 값은 기본값, 옛 값은 지금 형태로
function settingsFrom(stored) {
  return { ...DEFAULT_SETTINGS, ...normalizeSettings(stored) };
}

// 기본값과 합치기 전에 불러야 한다. 합친 뒤에는 serverUrl이 늘 있어 옛 주소를 물려받지 못한다
function normalizeSettings(raw) {
  const s = { ...(raw || {}) };
  if (s.serverUrl === undefined && typeof s.lmStudioUrl === 'string') {
    s.serverUrl = s.lmStudioUrl;
  }
  delete s.lmStudioUrl;
  if (s.progressStyle === 'circle') s.progressStyle = 'bar'; // 없앤 도넛 표시
  return s;
}

// 토큰이 비면 Authorization을 붙이지 않는다 — 빈 Bearer를 401로 거절하는 서버가 있다
function buildApiHeaders(settings) {
  const headers = { 'Content-Type': 'application/json' };
  const token = (settings && settings.apiToken || '').trim();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

// '같은 페이지인가'는 어디서든 이 값으로 비교한다
function pageKeyOf(url) {
  const [page, hash = ''] = url.split(/#(.*)/s); // 해시(#)는 같은 페이지 안의 이동
  return /^!?\//.test(hash) ? `${page}#${hash}` : page; // '#/글/3'처럼 해시로 화면을 바꾸는 사이트
}

// ── 단축키 · 배경색 ──────────────────────────────────────

// 'Alt+KeyA' 꼴. 글자가 아니라 키 위치(event.code)라 한글 입력 상태에서도 같다
function shortcutFromEvent(e) {
  return (e.ctrlKey ? 'Ctrl+' : '') + (e.altKey ? 'Alt+' : '')
    + (e.shiftKey ? 'Shift+' : '') + (e.metaKey ? 'Meta+' : '') + e.code;
}

// 'Alt+KeyX' → '⌥X'
function formatShortcut(value) {
  if (!value) return '';
  const symbols = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
  return value.split('+').map((part) => symbols[part] || part.replace(/^(Key|Digit)/, '')).join('');
}

function highlightTint(color, strength, dark) {
  const [, hex] = /^#([0-9a-f]{6})$/i.exec(color) || ['', '7f77dd'];
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const alpha = { medium: [0.2, 0.28], strong: [0.35, 0.45] }[strength] || [0.1, 0.16];
  return `rgba(${r}, ${g}, ${b}, ${alpha[dark ? 1 : 0]})`;
}

// ── 글 ───────────────────────────────────────────────────

// 마커(<a0>, <code1/>)를 뺀 글
function stripMarkers(text) {
  return text.replace(/<\/?[a-z][a-z-]*[0-9]+\/?>/g, '');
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
