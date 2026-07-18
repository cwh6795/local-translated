/**
 * popup.js — 컨트롤 패널 (UI만 담당)
 *
 * - 설정 읽기/저장 (chrome.storage.local)
 * - 번역 버튼 클릭 → background script에 start-translate 메시지 전송
 * - progress / done / error / undone 메시지 수신 (background script에서)
 * - 연결 상태 체크
 * - Undo 버튼 영속성 (translationDone 체크) / 진행 중 표시 (translationInProgress 체크)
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
const maxTokens = $('#maxTokens');
const apiTimeout = $('#apiTimeout');
const reasoningEffort = $('#reasoningEffort');
const btnSave = $('#btnSave');
const errorMsg = $('#errorMsg');

let settings = { ...DEFAULT_SETTINGS };

// ── 초기화 ──────────────────────────────────────────────

console.log('[LM Translate Popup] init');
loadSettings();
checkConnection();
checkUndoState();
checkTranslationProgress();

function checkUndoState() {
  // 완료된 번역이 있으면 Undo 버튼 표시.
  // Translate는 숨기지 않음 — 번역 후 동적으로 추가된 콘텐츠(더보기/무한스크롤)를
  // 추가 번역할 수 있어야 함. 이미 번역된 노드는 content.js의 translatedNodes(WeakSet)가 걸러줌
  chrome.storage.local.get('translationDone', (data) => {
    if (data.translationDone) {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0] && tabs[0].id === data.translationDone.tabId) {
          btnUndo.style.display = '';
        }
      });
    }
  });
}

function checkTranslationProgress() {
  // 진행 중인 번역이 있으면 팝업에 진행 중 표시
  chrome.storage.local.get('translationInProgress', (data) => {
    if (data.translationInProgress) {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0] && tabs[0].id === data.translationInProgress.tabId) {
          btnTranslate.style.display = 'none';
          btnUndo.style.display = 'none';
          btnCancel.style.display = '';
          progressContainer.classList.add('visible');
          progressFill.style.width = '0%';
          progressText.textContent = '번역 중...';
        }
      });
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

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (!tabs[0]) {
      resetToIdle();
      showError('활성 탭을 찾을 수 없습니다.');
      return;
    }

    chrome.runtime.sendMessage({
      action: 'start-translate',
      tabId: tabs[0].id,
      settings: { ...settings },
    });
  });
});

// ── 메시지 수신 (background script → popup) ──────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.action) {
    case 'progress':
      updateProgress(message.current, message.total, message.segment);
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
      progressContainer.classList.remove('visible');
      // translationDone은 background가 이미 storage에 설정함
      chrome.storage.local.remove('translationInProgress');
      showStatus(`번역 완료 (${message.segments}개 세그먼트)`);
      setTimeout(() => hideStatus(), 3000);
      break;

    case 'error':
      resetToIdle();
      btnUndo.style.display = 'none';
      progressContainer.classList.remove('visible');
      chrome.storage.local.remove('translationInProgress');
      chrome.storage.local.remove('translationDone');
      showError(message.message);
      break;

    case 'undone':
      resetToIdle();
      btnUndo.style.display = 'none';
      progressContainer.classList.remove('visible');
      chrome.storage.local.remove('translationDone');
      chrome.storage.local.remove('translationInProgress');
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

function updateProgress(current, total, segment) {
  const pct = total > 0 ? Math.round((current / total) * 100) : 0;
  progressFill.style.width = `${pct}%`;
  progressText.textContent = `${pct}% — ${segment || ''}`;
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
  chrome.runtime.sendMessage({ action: 'cancel-translate' });
});

btnUndo.addEventListener('click', () => {
  if (btnUndo.disabled) return;
  btnUndo.disabled = true;

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs[0]) {
      chrome.tabs.sendMessage(tabs[0].id, { action: 'undo' });
    }
  });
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
