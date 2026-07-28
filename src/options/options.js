/**
 * options.js — 설정 전용 페이지 (확장 자신의 탭에서 실행)
 *
 * - 설정 13개 전부를 4개 섹션(번역/서버/번역 품질/성능)의 2열 마스터-디테일로 편집
 * - Save 버튼 없음: change 이벤트마다 부분 갱신(writeSettings)으로 즉시 저장
 * - storage.onChanged로 팝업·다른 옵션 탭과 폼 동기화 (sourceLang/translationMode 중복 노출)
 *
 * 설정 값의 실제 소비는 background.js가 세션 시작 시 storage에서 재로드해서 함 —
 * 이 페이지는 storage에 쓰기만 하고 번역 파이프라인과 직접 통신하지 않는다.
 */

// popup.js / background.js의 DEFAULT_SETTINGS와 키·값이 정확히 일치해야 함
const DEFAULT_SETTINGS = {
  serverUrl: 'http://localhost:1234',
  apiToken: '',
  model: 'qwen3:8b',
  sourceLang: 'auto',
  translationMode: 'batch',
  maxTokens: 0,
  apiTimeout: 0,
  reasoningEffort: 'none',
  maxSegmentChars: 0,
  nodeFallback: true,
  filterEnabled: true,
  contextEnabled: true,
  maxConcurrentRequests: 1,
  progressStyle: 'bar',
};

// 폼 필드 정의 — id는 설정 키와 동일. kind가 값 읽기/쓰기 방식을 결정
const FIELDS = [
  { id: 'sourceLang', kind: 'select' },
  { id: 'translationMode', kind: 'select' },
  { id: 'reasoningEffort', kind: 'select' },
  { id: 'serverUrl', kind: 'text' },
  { id: 'apiToken', kind: 'text' },
  { id: 'model', kind: 'text' },
  { id: 'maxSegmentChars', kind: 'int' },
  { id: 'maxTokens', kind: 'int' },
  { id: 'apiTimeout', kind: 'int' },
  { id: 'maxConcurrentRequests', kind: 'int', min: 1 },
  { id: 'nodeFallback', kind: 'bool' },
  { id: 'filterEnabled', kind: 'bool' },
  { id: 'contextEnabled', kind: 'bool' },
  { id: 'progressStyle', kind: 'select' },
];

const SECTIONS = ['translation', 'server', 'quality', 'performance', 'display'];

const $ = (sel) => document.querySelector(sel);
const saveToast = $('#saveToast');
let toastTimer = null;

// ── 초기화 ──────────────────────────────────────────────

init();

function init() {
  setupNavigation();
  setupFieldListeners();
  setupTokenReveal();
  setupStorageSync();
  loadSettings();
}

// API 토큰 마스킹 토글 — 화면 표시 전용이라 FIELDS에 없고 storage에도 안 쓴다
// (다음에 페이지를 열면 항상 가려진 상태로 돌아옴)
function setupTokenReveal() {
  const toggle = document.getElementById('apiTokenReveal');
  const input = document.getElementById('apiToken');
  if (!toggle || !input) return;
  toggle.addEventListener('change', () => {
    input.type = toggle.checked ? 'text' : 'password';
  });
}

// ── 설정 읽기/쓰기 ──────────────────────────────────────

function loadSettings() {
  chrome.storage.local.get('settings', (data) => {
    applySettingsToForm(normalizeSettings({ ...DEFAULT_SETTINGS, ...(data.settings || {}) }));
  });
}

// 옛 키 승계 전용 순수 함수 — lmStudioUrl → serverUrl (2026-07-26 백엔드 중립 리네임).
// background.js/popup.js/content.js에 같은 형태로 중복 존재 (모듈 시스템 없음)
function normalizeSettings(raw) {
  const s = { ...(raw || {}) };
  if (s.serverUrl === undefined && typeof s.lmStudioUrl === 'string') {
    s.serverUrl = s.lmStudioUrl;
  }
  delete s.lmStudioUrl;
  return s;
}

// 부분 갱신 — 팝업도 같은 storage 키를 쓰므로 전체 객체를 통째로 덮어쓰면 안 된다
// (읽은 뒤 patch만 얹어 저장). 같은 페이지 내 연속 저장은 promise 체인으로 직렬화
let settingsWriteChain = Promise.resolve();
function writeSettings(patch, done) {
  settingsWriteChain = settingsWriteChain.then(() => new Promise((resolve) => {
    chrome.storage.local.get('settings', (data) => {
      const merged = normalizeSettings({ ...DEFAULT_SETTINGS, ...(data.settings || {}), ...patch });
      chrome.storage.local.set({ settings: merged }, () => {
        if (done) done(chrome.runtime.lastError);
        resolve();
      });
    });
  }));
  return settingsWriteChain;
}

// ── 폼 ↔ 설정 ───────────────────────────────────────────

// 입력 요소에서 저장할 값을 읽는다 (팝업의 기존 정규화 규칙 유지 —
// 클램프는 소비 시점의 effectiveMaxConcurrent/effectiveMaxSegmentChars가 담당)
function readFieldValue(field, el) {
  if (field.kind === 'bool') return el.checked;
  if (field.kind === 'int') return parseInt(el.value, 10) || (field.min || 0);
  if (field.kind === 'text') return el.value.trim() || DEFAULT_SETTINGS[field.id];
  return el.value || DEFAULT_SETTINGS[field.id];
}

function writeFieldValue(field, el, value) {
  if (field.kind === 'bool') {
    el.checked = value !== false;
    return;
  }
  el.value = value === undefined || value === null ? DEFAULT_SETTINGS[field.id] : value;
}

// skipActive: 편집 중인 입력은 건너뛴다 — onChanged로 되돌아온 자기 변경이
// 커서를 리셋하거나 입력 중인 텍스트를 덮어쓰는 것을 막기 위함
function applySettingsToForm(s, skipActive) {
  for (const field of FIELDS) {
    const el = document.getElementById(field.id);
    if (!el) continue;
    if (skipActive && el === document.activeElement) continue;
    writeFieldValue(field, el, s[field.id]);
  }
}

function setupFieldListeners() {
  for (const field of FIELDS) {
    const el = document.getElementById(field.id);
    if (!el) continue;
    // 텍스트/숫자도 input이 아니라 change(blur·Enter)에 저장 — 키 입력마다 쓰지 않기 위함
    el.addEventListener('change', () => {
      writeSettings({ [field.id]: readFieldValue(field, el) }, (err) => showSaved(err));
    });
  }
}

// 다른 컨텍스트(팝업·다른 옵션 탭)의 변경을 폼에 반영.
// 자기가 쓴 변경도 되돌아오므로 편집 중 필드는 제외한다
function setupStorageSync() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    applySettingsToForm(normalizeSettings({ ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) }), true);
  });
}

// ── 섹션 전환 ───────────────────────────────────────────

// 패널은 전부 DOM에 두고 hidden만 토글 — 재로드·재요청 없음.
// 해시 라우팅(#server 등)을 지원해 특정 섹션으로 바로 열 수 있게 함
function setupNavigation() {
  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.addEventListener('click', () => {
      location.hash = btn.dataset.section;
      showSection(btn.dataset.section);
    });
  }
  window.addEventListener('hashchange', () => showSection(sectionFromHash(location.hash)));
  showSection(sectionFromHash(location.hash));
}

function sectionFromHash(hash) {
  const name = (hash || '').replace(/^#/, '');
  return SECTIONS.indexOf(name) >= 0 ? name : SECTIONS[0];
}

function showSection(name) {
  for (const section of SECTIONS) {
    const panel = document.getElementById(`panel-${section}`);
    if (panel) panel.hidden = section !== name;
  }
  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.classList.toggle('active', btn.dataset.section === name);
  }
}

// ── 저장 알림 ───────────────────────────────────────────

function showSaved(err) {
  saveToast.textContent = err ? '저장 실패' : '저장됨 ✓';
  saveToast.classList.toggle('failed', !!err);
  saveToast.classList.add('visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => saveToast.classList.remove('visible'), 2000);
}
