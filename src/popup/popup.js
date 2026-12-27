/**
 * popup.js — 컨트롤 패널 (실행 표면만 담당)
 *
 * - 번역 버튼 클릭 → background script에 start-translate 메시지 전송
 * - progress / done / error 메시지 수신 (background script에서)
 * - LLM 서버 연결 상태 체크 (serverUrl은 읽기만 — 편집은 options 페이지)
 * - 실행용 설정(sourceLang/translationMode/reasoningEffort)과 사용할 서버·모델 선택만 편집·저장
 * - 원문 ↔ 번역 전환 버튼 영속성 / 진행 중 표시 (get-session-state 질의)
 *
 * 서버·튜닝 설정 9개는 options/options.html로 분리됨 (2026-07-26).
 * background는 세션 시작마다 storage에서 설정을 재로드하므로,
 * 팝업이 start-translate에 실어 보내는 건 위 실행용 2개면 충분하다.
 *
 * NOTE: 디버깅 로그는 background.js로 옮김. popup은 transient하므로
 * persistent console에서 로그를 확인할 수 있어야 함.
 */

// DOM 요소
const $ = (sel) => document.querySelector(sel);

const btnTranslate = $('#btnTranslate');
const btnView = $('#btnView');
const btnViewText = $('#btnViewText');
const btnCancel = $('#btnCancel');
const progressContainer = $('#progressContainer');
const progressFill = $('#progressFill');
const progressText = $('#progressText');
const btnFresh = $('#btnFresh');
const viewRow = $('#viewRow'); // 원문 보기 + 새로 번역 — 번역이 남아 있는 페이지에서만
const statusDot = $('#statusDot');
const statusText = $('#statusText');
const sourceLang = $('#sourceLang');
const translationMode = $('#translationMode');
const reasoningEffort = $('#reasoningEffort');
const serverSelect = $('#serverSelect');
const modelSelect = $('#modelSelect');
const btnSettings = $('#btnSettings');
const autoRow = $('#autoRow');
const autoText = $('#autoText');
const autoDone = $('#autoDone'); // 완료 문구 — 자동 번역 줄이 있으면 한 상자에 넣어 높이를 아낀다
const btnAutoStop = $('#btnAutoStop');
const btnChat = $('#btnChat');
const errorMsg = $('#errorMsg');

let settings = { ...DEFAULT_SETTINGS };
let modelIds = null; // 지금 서버의 모델 목록. null = 아직 모름(확인 중이거나 연결 실패)

// ── 질문하기 ────────────────────────────────────────────

btnChat.addEventListener('click', async () => {
  if (currentTabId === null) currentTabId = await resolveActiveTabId();
  const reply = await Promise.resolve(chrome.tabs.sendMessage(currentTabId, { action: 'open-chat' })).catch(() => null);
  if (reply && reply.ok) window.close();
  else showError('이 페이지에서는 질문할 수 없습니다. 페이지를 새로 고친 뒤 다시 시도해 주세요.');
});

// ── 초기화 ──────────────────────────────────────────────

console.log('[LM Translate Popup] init');
let currentTabId = null;
loadSettings();       // 연결 확인은 설정 로드 후 — 그전엔 serverUrl이 기본값이라 엉뚱한 서버를 찌름
setupStorageSync();
setupFit();
resolveActiveTabId().then((id) => {
  currentTabId = id;
  restoreSessionState();
  restoreAutoState();
  restoreViewState();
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
      viewRow.style.display = 'none';
      btnCancel.style.display = '';
      progressContainer.classList.add('visible');
      progressContainer.classList.remove('done');
      progressFill.style.width = `${state.percent || 0}%`;
      progressText.textContent = state.text ? `${state.percent || 0}% — ${state.text}` : '처리 중';
    } else if (state.status === 'done') {
      // Translate는 숨기지 않음 — 번역 후 동적 추가 콘텐츠의 추가 번역 허용
      viewRow.style.display = '';
      // 완료 문구(세그먼트 수 + 소요시간)는 storage에 남아있어 재오픈해도 복원됨.
      // 옛 문자열 엔트리는 text가 없으므로 진행률 줄을 띄우지 않음
      if (state.text) showDoneProgress(state.text);
    }
  });
}

// 자동 번역 상태는 content script가 갖고 있다. 주입되지 않은 탭이면 응답이 없다
function restoreAutoState() {
  if (currentTabId === null) return;
  chrome.tabs.sendMessage(currentTabId, { action: 'get-auto-state' }, (state) => {
    if (chrome.runtime.lastError || !state) return;
    renderAutoState(state);
  });
}

// 지금 원문을 보는 중인지는 content script가 안다
function restoreViewState() {
  if (currentTabId === null) return;
  chrome.tabs.sendMessage(currentTabId, { action: 'get-view-state' }, (state) => {
    if (chrome.runtime.lastError || !state) return;
    renderView(state.showingOriginal);
  });
}

function renderView(showingOriginal) {
  btnViewText.textContent = showingOriginal ? '번역 보기' : '원문 보기';
  btnView.classList.toggle('showing-original', !!showingOriginal);
}

let autoActive = false;
// 켜져 있을 때와, 다시 켤 수 있을 때, 서버 문제로 꺼졌을 때 보여준다
function renderAutoState(state) {
  const failed = !state.active && state.reason === 'server';
  autoActive = state.active;
  autoRow.hidden = !state.active && !failed && !state.canResume;
  btnAutoStop.hidden = !state.active && !state.canResume;
  btnAutoStop.textContent = state.active ? '끄기' : '다시 켜기';
  autoText.textContent = failed
    ? '서버 응답이 계속 실패해 자동 번역을 껐습니다'
    : state.active ? '새로 나타나는 글을 자동 번역 중' : '이 페이지의 자동 번역을 껐습니다';
  placeDoneText();
}

// 완료 문구와 자동 번역 안내가 함께 있으면 한 상자에
function placeDoneText() {
  const done = progressContainer.classList.contains('done');
  const together = done && !autoRow.hidden;
  autoDone.hidden = !together;
  autoDone.textContent = together ? progressText.textContent : '';
  if (done) progressContainer.classList.toggle('visible', !together);
}

// ── 설정 ────────────────────────────────────────────────

function loadSettings() {
  chrome.storage.local.get('settings', (data) => {
    settings = settingsFrom(data.settings);
    applySettingsToForm(settings);
    checkConnection();
  });
}

// 팝업이 편집하는 건 실행용 2개와 서버·모델 선택뿐 — 나머지는 options 페이지 소관이라 폼이 없다
function applySettingsToForm(s) {
  sourceLang.value = s.sourceLang || 'auto';
  translationMode.value = s.translationMode || 'batch';
  reasoningEffort.value = s.reasoningEffort || 'none';
  renderServerSelect(s);
  renderModelSelect();
}

// 서버가 하나여도 숨기지 않는다 — 팝업이 열린 뒤 줄이 끼어들면 Safari가 늘어난 높이를 못 따라가 아래가 잘린다
function renderServerSelect(s) {
  const list = serverList(s);
  serverSelect.textContent = '';
  for (const server of list) {
    const option = document.createElement('option');
    option.value = server.id;
    option.textContent = serverLabel(server);
    serverSelect.appendChild(option);
  }
  serverSelect.value = activeServer(s).id;
}

// 목록을 못 받았으면 저장된 모델만 보여주고 잠근다
function renderModelSelect() {
  const { options, disabled } = modelChoices(modelIds, settings.model);
  modelSelect.textContent = '';
  for (const { value, label } of options) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    modelSelect.appendChild(option);
  }
  modelSelect.value = settings.model || '';
  modelSelect.disabled = disabled;
}

function modelChoices(ids, model) {
  const known = ids || [];
  const options = known.map((id) => ({ value: id, label: id }));
  if (!model) options.unshift({ value: '', label: '모델을 선택하세요' });
  else if (known.indexOf(model) < 0) {
    options.unshift({ value: model, label: ids ? `${model} (서버 목록에 없음)` : model });
  }
  return { options, disabled: known.length === 0 };
}

// 저장에 실패해도 고른 값으로 이번 번역은 한다
function onSettingsWritten(merged) {
  settings = merged;
}

// options 페이지·다른 창의 변경을 반영. sourceLang/translationMode는 양쪽에 노출되므로
// 동기화하지 않으면 두 화면에 서로 다른 값이 동시에 보인다.
// serverUrl·apiToken이 바뀌면 상태 표시줄이 옛 접속 정보 기준으로 남으므로 연결도 다시 확인
// (토큰만 고쳐도 401 → 200이 될 수 있어 URL과 같은 취급)
function setupStorageSync() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    const next = settingsFrom(changes.settings.newValue);
    const connChanged = next.serverUrl !== settings.serverUrl || next.apiToken !== settings.apiToken;
    settings = next;
    applySettingsToForm(next);
    if (connChanged) checkConnection();
  });
}

// ── 연결 상태 체크 (popup에서 직접 fetch) ────────────────

let connectionSeq = 0; // 서버를 빠르게 바꿀 때 앞 서버의 늦은 응답이 뒤 결과를 덮지 않도록

async function checkConnection() {
  const seq = ++connectionSeq;
  setStatus('checking', 'LLM 서버 확인 중...');
  modelIds = null; // 앞 서버의 모델을 고르지 못하도록
  renderModelSelect();

  const result = await fetchModels(settings);
  if (seq !== connectionSeq) return;
  if (result.ids === null) {
    setStatus('disconnected', result.short);
    return;
  }
  setStatus('connected', `연결됨 (${formatServerHost(settings.serverUrl.replace(/\/$/, ''))})`);
  modelIds = result.ids;
  renderModelSelect();
}

function setStatus(type, text) {
  statusDot.className = 'status-dot';
  if (type === 'connected') statusDot.classList.add('connected');
  else if (type === 'disconnected') statusDot.classList.add('disconnected');
  statusText.textContent = text;
}

// ── 번역 버튼 클릭 → background script에 요청 ────────────

btnTranslate.addEventListener('click', () => startTranslate(false));
btnFresh.addEventListener('click', () => startTranslate(true)); // 저장된 번역을 쓰지 않고 처음부터

async function startTranslate(fresh) {
  if (btnTranslate.disabled) return;

  settings.sourceLang = sourceLang.value;

  showRunning();
  progressFill.style.width = '0%';
  progressText.textContent = '0%';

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
    fresh,
  });
}

// ── 메시지 수신 (background script → popup) ──────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // 자기 탭 것만 반영 — background 메시지는 message.tabId, content의 auto-state는 sender.tab.id로 판별
  if (['progress', 'done', 'error'].includes(message.action) && message.tabId !== currentTabId) {
    return false;
  }
  if (message.action === 'auto-state' && sender.tab && sender.tab.id !== currentTabId) {
    return false;
  }

  switch (message.action) {
    case 'progress':
      if (btnCancel.style.display === 'none') showRunning(); // 페이지에서 시작했다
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
      viewRow.style.display = '';
      // 막대만 내리고 완료 문구를 남김 — 상태 표시줄은 LLM 서버 연결 상태 전용으로 유지.
      // 재번역/페이지 이동 전까지 유지되고, 팝업을 닫았다 열어도 restoreSessionState가 복원
      showDoneProgress(message.text);
      break;

    case 'error':
      resetToIdle();
      // undoable = 취소·실패 전에 일부라도 페이지에 적용됨 — Undo를 살려둬야 되돌릴 수 있다
      viewRow.style.display = message.undoable ? '' : 'none';
      progressContainer.classList.remove('visible', 'done');
      placeDoneText();
      if (message.cancelled) showNotice(message.message); // 사용자가 시킨 일이므로 에러가 아님
      else showError(message.message);
      break;

    case 'auto-state':
      renderAutoState(message);
      break;

    default:
      break;
  }

  return false;
});

// ── 창 높이에 맞추기 ────────────────────────────────────
//
// Safari는 팝업을 연 뒤 늘어난 내용에 맞춰 창을 키워 주지 않는다(iPhone은 늘 화면 절반).
// 그래서 창을 키우는 대신, 줄이 생기면 덜 급한 줄을 접어 스크롤 없이 다 보이게 한다.
// 접힌 설정은 '설정'에서 바꿀 수 있고, 창이 커지면(iPhone에서 위로 밀기) 다시 나온다.

const FIT_STEPS = ['tight', 'fold-run', 'fold-effort'];

function setupFit() {
  // 막 열린 순간의 창 크기는 믿을 수 없어, 번역 전 내용의 높이는 언제나 들어간다고 본다
  const idleHeight = document.body.offsetHeight;
  const fit = () => {
    fitPopup(Math.max(idleHeight, window.innerHeight));
    changes.takeRecords(); // 접고 펴면서 생긴 변화로 다시 돌지 않게
  };
  const changes = new MutationObserver(fit);
  changes.observe(document.body, {
    subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style', 'hidden', 'class'],
  });
  window.addEventListener('resize', fit);
}

function fitPopup(room) {
  const classes = document.body.classList;
  const show = (count) => FIT_STEPS.forEach((step, i) => classes.toggle(step, i < count));
  let count = 0;
  show(0);
  while (count < FIT_STEPS.length && document.body.offsetHeight > room) show(++count);
}

// ── UI 헬퍼 ─────────────────────────────────────────────

function showRunning() {
  btnTranslate.style.display = 'none';
  viewRow.style.display = 'none';
  btnCancel.style.display = '';
  progressContainer.classList.add('visible');
  progressContainer.classList.remove('done');
  placeDoneText();
  hideError();
}

function resetToIdle() {
  btnTranslate.style.display = '';
  btnTranslate.disabled = false;
  btnCancel.style.display = 'none';
  btnCancel.disabled = false;
  renderView(false); // 번역을 시작하면 content가 번역 화면으로 되돌린다
}

function updateProgress(percent, segment) {
  const pct = percent || 0;
  progressFill.style.width = `${pct}%`;
  progressText.textContent = `${pct}% — ${segment || ''}`;
}

// 끝나면 막대는 내리고 문구만 남긴다 — iPhone의 절반 높이 창에 설정까지 들어오게
function showDoneProgress(text) {
  progressContainer.classList.add('visible', 'done');
  progressText.textContent = text;
  placeDoneText();
}

function showError(msg) {
  errorMsg.textContent = msg;
  errorMsg.classList.remove('notice');
  errorMsg.classList.add('visible');
}

function showNotice(msg) {
  errorMsg.textContent = msg;
  errorMsg.classList.add('notice', 'visible');
}

function hideError() {
  errorMsg.classList.remove('visible');
}

// ── 이벤트 리스너 ───────────────────────────────────────

btnCancel.addEventListener('click', () => {
  if (btnCancel.disabled) return;
  btnCancel.disabled = true;
  chrome.runtime.sendMessage({ action: 'cancel-translate', tabId: currentTabId });
});

btnView.addEventListener('click', () => {
  if (currentTabId === null) return;
  chrome.tabs.sendMessage(currentTabId, { action: 'toggle-view' }, (state) => {
    if (!chrome.runtime.lastError && state) renderView(state.showingOriginal);
  });
});

btnAutoStop.addEventListener('click', () => {
  if (currentTabId === null) return;
  chrome.tabs.sendMessage(currentTabId, { action: autoActive ? 'auto-stop' : 'auto-resume' }, (state) => {
    if (chrome.runtime.lastError || !state) return;
    renderAutoState(state);
    restoreViewState(); // 원문을 보던 중 다시 켜면 번역으로 돌아온다
  });
});

// 옵션 페이지는 확장 자신의 탭으로 연다 — Safari에서 runtime.openOptionsPage()는
// 동작이 불확실해 tabs.create + getURL이 확실한 경로 (options_ui 선언은 Safari
// 확장 관리 UI의 진입점 용도로 매니페스트에 따로 두었음)
btnSettings.addEventListener('click', () => {
  // 설정 › 번역 정보가 보던 페이지의 것을 보여주도록 탭 번호를 함께 넘긴다
  const from = currentTabId === null ? '' : `?tab=${currentTabId}`;
  chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') + from });
  window.close();
});

sourceLang.addEventListener('change', () => {
  writeSettings({ sourceLang: sourceLang.value });
});

reasoningEffort.addEventListener('change', () => {
  writeSettings({ reasoningEffort: reasoningEffort.value });
});

translationMode.addEventListener('change', () => {
  writeSettings({ translationMode: translationMode.value });
});

serverSelect.addEventListener('change', () => {
  const id = serverSelect.value;
  writeSettings((s) => selectServerPatch(s, id), () => checkConnection());
});

// 포커스 테두리는 키보드로 움직일 때만 보인다 (popup.css의 .by-keyboard)
document.addEventListener('keydown', (e) => {
  if (e.key === 'Tab' || e.key.startsWith('Arrow')) document.body.classList.add('by-keyboard');
}, true);

// 서버 목록에도 함께 저장해야 서버를 바꿨다 돌아와도 유지된다
modelSelect.addEventListener('change', () => {
  const id = serverSelect.value;
  const model = modelSelect.value;
  writeSettings((s) => updateServerPatch(s, id, { model }));
});
