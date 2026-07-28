/**
 * popup.js — 컨트롤 패널 (실행 표면만 담당)
 *
 * - 번역 버튼 클릭 → background script에 start-translate 메시지 전송
 * - progress / done / error / undone 메시지 수신 (background script에서)
 * - LLM 서버 연결 상태 체크 (serverUrl은 읽기만 — 편집은 options 페이지)
 * - 실행용 설정 2개(sourceLang/translationMode)만 편집·저장
 * - Undo 버튼 영속성 / 진행 중 표시 (get-session-state 질의)
 *
 * 서버·튜닝 설정 9개는 options/options.html로 분리됨 (2026-07-26).
 * background는 세션 시작마다 storage에서 설정을 재로드하므로,
 * 팝업이 start-translate에 실어 보내는 건 위 실행용 2개면 충분하다.
 *
 * NOTE: 디버깅 로그는 background.js로 옮김. popup은 transient하므로
 * persistent console에서 로그를 확인할 수 있어야 함.
 */

// options.js / background.js의 DEFAULT_SETTINGS와 키·값이 정확히 일치해야 함
const DEFAULT_SETTINGS = {
  serverUrl: 'http://localhost:1234',
  apiToken: '',              // 비어있으면 Authorization 헤더를 안 보냄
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
  progressStyle: 'bar',      // 'bar' | 'circle' | 'none' — 페이지 진행률 표시기 (content script가 소비)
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
const errorMsg = $('#errorMsg');

let settings = { ...DEFAULT_SETTINGS };

// ── 초기화 ──────────────────────────────────────────────

console.log('[LM Translate Popup] init');
let currentTabId = null;
loadSettings();       // 연결 확인은 설정 로드 후 — 그전엔 serverUrl이 기본값이라 엉뚱한 서버를 찌름
setupStorageSync();
resolveActiveTabId().then((id) => {
  currentTabId = id;
  restoreSessionState();
});

// 활성 탭 탐색. **iOS Safari에서 currentWindow 필터가 빈 결과를 주는 경우가 있어**
// 조건을 단계적으로 완화하며 찾는다. 첫 질의만 하고 포기하면 멀쩡한 탭을 두고도
// '활성 탭을 찾을 수 없습니다'가 뜨고, currentTabId가 null로 굳어 팝업을 다시 열기
// 전까지 회복되지 않는다 (조회가 init에서 1회뿐이었음).
function queryTabs(criteria) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.query(criteria, (tabs) => resolve(tabs || []));
    } catch (err) {
      resolve([]);
    }
  });
}

async function resolveActiveTabId() {
  const criteria = [
    { active: true, currentWindow: true },
    { active: true, lastFocusedWindow: true },
    { active: true },
    {},
  ];
  for (const c of criteria) {
    const tabs = await queryTabs(c);
    if (tabs.length && tabs[0].id != null) return tabs[0].id;
  }
  return null;
}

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
    settings = normalizeSettings({ ...DEFAULT_SETTINGS, ...(data.settings || {}) });
    applySettingsToForm(settings);
    checkConnection();
  });
}

// 옛 키 승계 전용 순수 함수 — lmStudioUrl → serverUrl (2026-07-26 백엔드 중립 리네임).
// background.js/options.js/content.js에 같은 형태로 중복 존재 (모듈 시스템 없음)
function normalizeSettings(raw) {
  const s = { ...(raw || {}) };
  if (s.serverUrl === undefined && typeof s.lmStudioUrl === 'string') {
    s.serverUrl = s.lmStudioUrl;
  }
  delete s.lmStudioUrl;
  return s;
}

// 연결 확인 요청도 번역 요청과 같은 인증을 써야 한다 — 토큰이 필요한 서버에서
// /v1/models가 401로 떨어지면 서버가 멀쩡한데도 '연결 실패'로 보이기 때문.
// background.js에 같은 함수가 중복 존재 (모듈 시스템 없음)
function buildApiHeaders(settings) {
  const headers = { 'Content-Type': 'application/json' };
  const token = (settings && settings.apiToken || '').trim();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

// 팝업이 편집하는 건 실행용 2개뿐 — 나머지는 options 페이지 소관이라 폼이 없다
function applySettingsToForm(s) {
  sourceLang.value = s.sourceLang || 'auto';
  translationMode.value = s.translationMode || 'batch';
}

// 부분 갱신 — options 페이지도 같은 storage 키를 쓰므로 팝업이 들고 있는 스냅샷을
// 통째로 저장하면 그 사이 저장된 다른 페이지의 변경이 소실된다 (읽은 뒤 patch만 얹음)
let settingsWriteChain = Promise.resolve();
function writeSettings(patch, done) {
  settingsWriteChain = settingsWriteChain.then(() => new Promise((resolve) => {
    chrome.storage.local.get('settings', (data) => {
      const merged = normalizeSettings({ ...DEFAULT_SETTINGS, ...(data.settings || {}), ...patch });
      chrome.storage.local.set({ settings: merged }, () => {
        settings = merged;
        if (done) done(chrome.runtime.lastError);
        resolve();
      });
    });
  }));
  return settingsWriteChain;
}

// options 페이지·다른 창의 변경을 반영. sourceLang/translationMode는 양쪽에 노출되므로
// 동기화하지 않으면 두 화면에 서로 다른 값이 동시에 보인다.
// serverUrl·apiToken이 바뀌면 상태 표시줄이 옛 접속 정보 기준으로 남으므로 연결도 다시 확인
// (토큰만 고쳐도 401 → 200이 될 수 있어 URL과 같은 취급)
function setupStorageSync() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    const next = normalizeSettings({ ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) });
    const connChanged = next.serverUrl !== settings.serverUrl || next.apiToken !== settings.apiToken;
    settings = next;
    applySettingsToForm(next);
    if (connChanged) checkConnection();
  });
}

// ── 연결 상태 체크 (popup에서 직접 fetch) ────────────────

async function checkConnection() {
  setStatus('checking', 'LLM 서버 확인 중...');

  const timeout = setTimeout(() => {
    setStatus('disconnected', '연결 실패 — LLM 서버에 닿지 않음');
  }, 10000);

  try {
    const url = settings.serverUrl.replace(/\/$/, '');
    const apiUrl = `${url}/v1/models`;

    const response = await fetch(apiUrl, { method: 'GET', headers: buildApiHeaders(settings) });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    await response.json();

    clearTimeout(timeout);
    setStatus('connected', `연결됨 (${formatServerHost(settings.serverUrl)})`);

  } catch (err) {
    clearTimeout(timeout);
    setStatus('disconnected', '연결 실패 — LLM 서버에 닿지 않음');
  }
}

// 상태 표시줄엔 제품명 대신 실제 호스트를 보여준다 — 백엔드가 무엇이든 문구가 틀리지 않고,
// 여러 서버를 오갈 때 지금 어디에 붙었는지가 바로 보임. 파싱 실패 시 원문 그대로
function formatServerHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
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

btnTranslate.addEventListener('click', async () => {
  if (btnTranslate.disabled) return;

  settings.sourceLang = sourceLang.value;

  btnTranslate.style.display = 'none';
  btnUndo.style.display = 'none';
  btnCancel.style.display = '';
  progressContainer.classList.add('visible');
  progressFill.style.width = '0%';
  progressText.textContent = '0%';
  hideError();

  // init 시점 조회가 실패했어도 여기서 한 번 더 시도한다 —
  // 팝업 오픈 직후엔 탭 조회가 비었다가 나중에 되는 경우가 있다(iOS)
  if (currentTabId === null) {
    currentTabId = await resolveActiveTabId();
  }
  if (currentTabId === null) {
    resetToIdle();
    showError('활성 탭을 찾을 수 없습니다. 일반 웹페이지(http/https) 탭에서 열었는지, '
      + '확장의 웹사이트 접근 권한이 "허용"인지 확인해 주세요.');
    return;
  }
  chrome.runtime.sendMessage({
    action: 'start-translate',
    tabId: currentTabId,
    settings: { sourceLang: settings.sourceLang, translationMode: settings.translationMode },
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
        setStatus('connected', `연결됨 (${formatServerHost(message.url)})`);
      } else {
        setStatus('disconnected', 'LLM 서버 연결 끊김');
      }
      break;

    case 'done':
      resetToIdle();
      btnUndo.style.display = '';
      // 진행률 줄을 숨기지 않고 완료 문구로 바꿔 남김 — 상태 표시줄은 LLM 서버 연결 상태 전용으로 유지.
      // Undo/재번역/페이지 이동 전까지 유지되고, 팝업을 닫았다 열어도 restoreSessionState가 복원
      showDoneProgress(message.text);
      break;

    case 'error':
      resetToIdle();
      // undoable = 취소·실패 전에 일부라도 페이지에 적용됨 — Undo를 살려둬야 되돌릴 수 있다
      btnUndo.style.display = message.undoable ? '' : 'none';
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
  btnTranslate.textContent = '한국어로 번역';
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

// 옵션 페이지는 확장 자신의 탭으로 연다 — Safari에서 runtime.openOptionsPage()는
// 동작이 불확실해 tabs.create + getURL이 확실한 경로 (options_ui 선언은 Safari
// 확장 관리 UI의 진입점 용도로 매니페스트에 따로 두었음)
btnSettings.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') });
  window.close();
});

sourceLang.addEventListener('change', () => {
  writeSettings({ sourceLang: sourceLang.value });
});

translationMode.addEventListener('change', () => {
  writeSettings({ translationMode: translationMode.value });
});
