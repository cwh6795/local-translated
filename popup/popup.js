/**
 * popup.js — 컨트롤 패널 (UI만 담당)
 *
 * - 설정 읽기/저장 (chrome.storage.local)
 * - 번역 버튼 클릭 → background script에 start-translate 메시지 전송
 * - progress / done / error / undone 메시지 수신 (background script에서)
 * - 연결 상태 체크
 * - Undo 버튼 영속성 / 진행 중 표시 (get-session-state 질의)
 *
 * NOTE: 디버깅 로그는 background.js로 옮김. popup은 transient하므로
 * persistent console에서 로그를 확인할 수 있어야 함.
 */

const DEFAULT_SETTINGS = {
  lmStudioUrl: 'http://localhost:1234',
  model: 'qwen3:8b',
  maxSegmentChars: 0,
  nodeFallback: true,
  filterEnabled: true,       // LLM-based pre-filter for non-translatable units
  contextEnabled: true,      // document-wide context block (metadata + LLM brief)
  maxConcurrentRequests: 1,  // 전역 동시 LLM 요청 수 (서버 병렬 설정과 맞출 것)
  sourceLang: 'auto',
  translationMode: 'batch',  // 'batch' | 'full'
  maxTokens: 0,              // 0 = auto-calculate
  apiTimeout: 0,             // 0 = auto-calculate
  reasoningEffort: 'none',   // 'none' | 'low' | 'medium' | 'high'
};

// DOM 요소
const $ = (sel) => document.querySelector(sel);

const btnTranslate = $('#btnTranslate');
const btnUndo = $('#btnUndo');
const btnCancel = $('#btnCancel');
const progressContainer = $('#progressContainer');
const progressFill = $('#progressFill');
const progressText = $('#progressText');
const statusDot = $('#statusDot');
const statusText = $('#statusText');
const sourceLang = $('#sourceLang');
const translationMode = $('#translationMode');
const btnSettings = $('#btnSettings');
const settingsPanel = $('#settingsPanel');
const lmStudioUrl = $('#lmStudioUrl');
const model = $('#model');
const maxSegmentChars = $('#maxSegmentChars');
const nodeFallback = $('#nodeFallback');
const filterEnabled = $('#filterEnabled');
const contextEnabled = $('#contextEnabled');
const maxConcurrentRequests = $('#maxConcurrentRequests');
const maxTokens = $('#maxTokens');
const apiTimeout = $('#apiTimeout');
const reasoningEffort = $('#reasoningEffort');
const btnSave = $('#btnSave');
const errorMsg = $('#errorMsg');

let settings = { ...DEFAULT_SETTINGS };

// ── 초기화 ──────────────────────────────────────────────

console.log('[LM Translate Popup] init');
let currentTabId = null;
loadSettings();
checkConnection();
chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  currentTabId = tabs[0] ? tabs[0].id : null;
  restoreSessionState();
});

// 팝업 오픈 시 background에 단일 질의로 버튼 상태+진행률 복원.
// storage 직접 접근 없음 — translationState는 background 전용 소유
function restoreSessionState() {
  if (currentTabId === null) return;
  chrome.runtime.sendMessage({ action: 'get-session-state', tabId: currentTabId }, (state) => {
    if (!state) return;
    if (state.status === 'inProgress') {
      btnTranslate.style.display = 'none';
      btnUndo.style.display = 'none';
      btnCancel.style.display = '';
      progressContainer.classList.add('visible');
      progressFill.style.width = `${state.percent || 0}%`;
      progressText.textContent = state.text ? `${state.percent || 0}% — ${state.text}` : '번역 중...';
    } else if (state.status === 'done') {
      // Translate는 숨기지 않음 — 번역 후 동적 추가 콘텐츠의 추가 번역 허용
      btnUndo.style.display = '';
      // 완료 문구(세그먼트 수 + 소요시간)는 storage에 남아있어 재오픈해도 복원됨.
      // 옛 문자열 엔트리는 text가 없으므로 진행률 줄을 띄우지 않음
      if (state.text) showDoneProgress(state.text);
    }
  });
}

// ── 설정 ────────────────────────────────────────────────

function loadSettings() {
  chrome.storage.local.get('settings', (data) => {
    if (data.settings) {
      settings = { ...DEFAULT_SETTINGS, ...data.settings };
    }
    lmStudioUrl.value = settings.lmStudioUrl;
    model.value = settings.model;
    maxSegmentChars.value = settings.maxSegmentChars ?? 0;
    nodeFallback.checked = settings.nodeFallback !== false;
    filterEnabled.checked = settings.filterEnabled !== false;
    contextEnabled.checked = settings.contextEnabled !== false;
    maxConcurrentRequests.value = settings.maxConcurrentRequests ?? 1;
    maxTokens.value = settings.maxTokens ?? 0;
    apiTimeout.value = settings.apiTimeout ?? 0;
    sourceLang.value = settings.sourceLang || 'auto';
    translationMode.value = settings.translationMode || 'batch';
    reasoningEffort.value = settings.reasoningEffort || 'none';
  });
}

function saveSettings() {
  settings.lmStudioUrl = lmStudioUrl.value.trim() || DEFAULT_SETTINGS.lmStudioUrl;
  settings.model = model.value.trim() || DEFAULT_SETTINGS.model;
  settings.maxSegmentChars = parseInt(maxSegmentChars.value) || 0;
  settings.nodeFallback = nodeFallback.checked;
  settings.filterEnabled = filterEnabled.checked;
  settings.contextEnabled = contextEnabled.checked;
  settings.maxConcurrentRequests = parseInt(maxConcurrentRequests.value) || 1;
  settings.sourceLang = sourceLang.value;
  settings.translationMode = translationMode.value;
  settings.maxTokens = parseInt(maxTokens.value) || 0;
  settings.apiTimeout = parseInt(apiTimeout.value) || 0;
  settings.reasoningEffort = reasoningEffort.value || 'none';

  chrome.storage.local.set({ settings }, () => {
    if (chrome.runtime.lastError) {
      showStatus('Settings save FAILED');
      return;
    }
    showStatus('Settings saved');
    setTimeout(() => hideStatus(), 2000);
  });
}

// ── 연결 상태 체크 (popup에서 직접 fetch) ────────────────

async function checkConnection() {
  setStatus('checking', 'LM Studio 확인 중...');

  const timeout = setTimeout(() => {
    setStatus('disconnected', 'LM Studio 연결 실패');
  }, 10000);

  try {
    const url = settings.lmStudioUrl.replace(/\/$/, '');
    const apiUrl = `${url}/v1/models`;

    const response = await fetch(apiUrl, { method: 'GET' });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    await response.json();

    clearTimeout(timeout);
    setStatus('connected', `LM Studio 연결됨 (${settings.lmStudioUrl})`);

  } catch (err) {
    clearTimeout(timeout);
    setStatus('disconnected', 'LM Studio 연결 실패');
  }
}

function setStatus(type, text) {
  statusDot.className = 'status-dot';
  if (type === 'connected') statusDot.classList.add('connected');
  else if (type === 'disconnected') statusDot.classList.add('disconnected');
  statusText.textContent = text;
}

function showStatus(text) {
  setStatus('connected', text);
}

function hideStatus() {
  checkConnection();
}

// ── 번역 버튼 클릭 → background script에 요청 ────────────

btnTranslate.addEventListener('click', () => {
  if (btnTranslate.disabled) return;

  settings.sourceLang = sourceLang.value;

  btnTranslate.style.display = 'none';
  btnUndo.style.display = 'none';
  btnCancel.style.display = '';
  progressContainer.classList.add('visible');
  progressFill.style.width = '0%';
  progressText.textContent = '0%';
  hideError();

  if (currentTabId === null) {
    resetToIdle();
    showError('활성 탭을 찾을 수 없습니다.');
    return;
  }
  chrome.runtime.sendMessage({
    action: 'start-translate',
    tabId: currentTabId,
    settings: { ...settings },
  });
});

// ── 메시지 수신 (background script → popup) ──────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // 자기 탭 것만 반영 — background 메시지는 message.tabId, content의 undone은 sender.tab.id로 판별
  if (['progress', 'done', 'error'].includes(message.action) && message.tabId !== currentTabId) {
    return false;
  }
  if (message.action === 'undone' && sender.tab && sender.tab.id !== currentTabId) {
    return false;
  }

  switch (message.action) {
    case 'progress':
      updateProgress(message.percent, message.segment);
      break;

    case 'status':
      if (message.connected) {
        setStatus('connected', `LM Studio 연결됨 (${message.url})`);
      } else {
        setStatus('disconnected', 'LM Studio 연결 끊김');
      }
      break;

    case 'done':
      resetToIdle();
      btnUndo.style.display = '';
      // 진행률 줄을 숨기지 않고 완료 문구로 바꿔 남김 — 상태 표시줄은 LM Studio 연결 상태 전용으로 유지.
      // Undo/재번역/페이지 이동 전까지 유지되고, 팝업을 닫았다 열어도 restoreSessionState가 복원
      showDoneProgress(message.text);
      break;

    case 'error':
      resetToIdle();
      btnUndo.style.display = 'none';
      progressContainer.classList.remove('visible');
      showError(message.message);
      break;

    case 'undone':
      resetToIdle();
      btnUndo.style.display = 'none';
      progressContainer.classList.remove('visible');
      showStatus('원문으로 복원됨');
      setTimeout(() => hideStatus(), 3000);
      break;

    default:
      break;
  }

  return false;
});

// ── UI 헬퍼 ─────────────────────────────────────────────

function resetToIdle() {
  btnTranslate.style.display = '';
  btnTranslate.disabled = false;
  btnTranslate.textContent = 'Translate to Korean';
  btnCancel.style.display = 'none';
}

function updateProgress(percent, segment) {
  const pct = percent || 0;
  progressFill.style.width = `${pct}%`;
  progressText.textContent = `${pct}% — ${segment || ''}`;
}

// 완료 상태의 진행률 줄 — 바는 100%로 채운 채 문구만 완료 내용으로 교체
function showDoneProgress(text) {
  progressContainer.classList.add('visible');
  progressFill.style.width = '100%';
  progressText.textContent = `100% — ${text}`;
}

function showError(msg) {
  errorMsg.textContent = msg;
  errorMsg.classList.add('visible');
}

function hideError() {
  errorMsg.classList.remove('visible');
}

// ── 이벤트 리스너 ───────────────────────────────────────

btnCancel.addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'cancel-translate', tabId: currentTabId });
});

btnUndo.addEventListener('click', () => {
  if (btnUndo.disabled) return;
  btnUndo.disabled = true;
  if (currentTabId !== null) {
    chrome.tabs.sendMessage(currentTabId, { action: 'undo' });
  }
});

btnSettings.addEventListener('click', () => {
  settingsPanel.classList.toggle('open');
});

btnSave.addEventListener('click', saveSettings);

sourceLang.addEventListener('change', () => {
  settings.sourceLang = sourceLang.value;
  chrome.storage.local.set({ settings });
});

translationMode.addEventListener('change', () => {
  settings.translationMode = translationMode.value;
  chrome.storage.local.set({ settings });
});
