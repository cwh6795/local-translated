/**
 * options.js — 설정 전용 페이지 (확장 자신의 탭에서 실행)
 *
 * - 설정 전부를 5개 섹션(번역/서버/번역 품질/성능/표시)의 2열 마스터-디테일로 편집. '번역 정보'는 보기 전용
 * - 서버 여러 개 등록·전환, /v1/models로 모델 목록 조회·연결 테스트
 * - Save 버튼 없음: change 이벤트마다 부분 갱신(writeSettings)으로 즉시 저장
 * - storage.onChanged로 팝업·다른 옵션 탭과 폼 동기화 (sourceLang/translationMode 중복 노출)
 *
 * 설정 값의 실제 소비는 background.js가 세션 시작 시 storage에서 재로드해서 함 —
 * 이 페이지는 storage에 쓰기만 하고 번역 파이프라인과 직접 통신하지 않는다.
 */

// 폼 필드 정의 — id는 설정 키와 동일. kind가 값 읽기/쓰기 방식을 결정
const FIELDS = [
  { id: 'sourceLang', kind: 'select' },
  { id: 'translationMode', kind: 'select' },
  { id: 'reasoningEffort', kind: 'select' },
  { id: 'thinkingBudget', kind: 'optional', whole: true },
  { id: 'serverUrl', kind: 'url' },
  { id: 'apiToken', kind: 'text' },
  { id: 'model', kind: 'text' },
  { id: 'maxSegmentChars', kind: 'int', auto: true },
  { id: 'maxTokens', kind: 'int', auto: true },
  { id: 'apiTimeout', kind: 'int', auto: true },
  { id: 'maxConcurrentRequests', kind: 'int', min: 1 },
  { id: 'temperature', kind: 'optional', max: 2 },
  { id: 'topP', kind: 'optional', max: 1 },
  { id: 'topK', kind: 'optional', whole: true },
  { id: 'saveTranslations', kind: 'bool' },
  { id: 'autoTranslate', kind: 'bool' },
  { id: 'selectionTranslate', kind: 'bool' },
  { id: 'shortcutTranslate', kind: 'shortcut' },
  { id: 'shortcutToggle', kind: 'shortcut' },
  { id: 'shortcutChat', kind: 'shortcut' },
  { id: 'nodeFallback', kind: 'bool' },
  { id: 'filterEnabled', kind: 'bool' },
  { id: 'contextEnabled', kind: 'bool' },
  { id: 'briefSampleChars', kind: 'int', auto: true },
  { id: 'glossaryTerms', kind: 'int', auto: true },
  { id: 'highlightTranslated', kind: 'bool' },
  { id: 'highlightColor', kind: 'select' },
  { id: 'highlightStrength', kind: 'select' },
  { id: 'switchEffect', kind: 'select' },
  { id: 'smoothHeight', kind: 'bool' },
  { id: 'progressStyle', kind: 'select' },
  { id: 'pageButton', kind: 'select' },
  { id: 'pageButtonIdleSec', kind: 'int' },
  { id: 'chatButton', kind: 'bool' },
  { id: 'chatPresets', kind: 'lines' },
  { id: 'chatBothMaxTokens', kind: 'int', auto: true },
  { id: 'imageButton', kind: 'bool' },
  { id: 'imagePresets', kind: 'lines' },
];

// 서버마다 따로 갖는 값 — 저장 시 등록 목록의 해당 서버에도 함께 쓴다
const SERVER_FIELDS = ['serverUrl', 'apiToken', 'model'];

// '기본값으로 복원'이 건드리지 않는 값. 다시 입력하기 번거로운 접속 정보라 유지한다
const RESET_KEEP = ['serverUrl', 'apiToken', 'model', 'servers', 'activeServerId'];

const SECTIONS = ['translation', 'server', 'quality', 'performance', 'display', 'report'];

const $ = (sel) => document.querySelector(sel);
const saveToast = $('#saveToast');
let toastTimer = null;
let current = { ...DEFAULT_SETTINGS }; // 마지막으로 읽거나 저장한 설정

// 모델 목록 상태 (refreshModels/renderModelPicker)
const MANUAL_MODEL = '__manual__';
let modelIds = null;      // null = 목록을 못 읽음 → 직접 입력만 보여준다
let modelManual = false;  // 목록이 있어도 '직접 입력'을 고른 상태
let autoPicked = null;    // {id, model} — 자동 선택한 모델. 주소를 바꾸면 비워서 새 서버 목록에서 다시 고른다
const REPORT_ROWS = 3; // 긴 목록은 이만큼만 보이고 나머지는 눌러서 펼친다
const LOG_PREVIEW_CHARS = 400; // 주고받은 글은 앞부분만 보이고 나머지는 눌러서 펼친다
let shownReport = null;   // 번역 정보에 보여주는 기록 (setupReport)
let shownLog = null;      // 그 페이지에서 모델과 주고받은 글
const scrollAt = {};      // 주소 → 안으로 들어가기 전에 보던 자리
let modelsSeq = 0;        // 서버를 빠르게 바꿀 때 앞 서버의 늦은 응답을 버리기 위함

// ── 초기화 ──────────────────────────────────────────────

init();

function init() {
  setupNavigation();
  setupFieldListeners();
  setupHighlightSample();
  setupShortcutFields();
  setupTokenReveal();
  setupServerControls();
  setupServerTransfer();
  setupResetButton();
  setupSavedTranslations();
  setupDisclosures();
  setupInfo();
  setupStorageSync();
  setupReport();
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
    current = settingsFrom(data.settings);
    applySettingsToForm(current);
    renderSummaries();
    renderServers();
    refreshModels();
  });
}

function onSettingsWritten(merged, err) {
  if (!err) syncFromSettings(merged);
}

// ── 폼 ↔ 설정 ───────────────────────────────────────────

// 입력 요소에서 저장할 값을 읽는다 (팝업의 기존 정규화 규칙 유지 —
// 클램프는 소비 시점의 effectiveMaxConcurrent/effectiveMaxSegmentChars가 담당)
function readFieldValue(field, el) {
  if (field.kind === 'bool') return el.checked;
  if (field.kind === 'lines') return readLines(el.value); // 전부 지우면 빈 목록 — 기본값으로 되돌리지 않는다
  if (field.kind === 'int') return parseInt(el.value, 10) || (field.min || 0);
  if (field.kind === 'optional') return readOptionalNumber(field, el.value);
  if (field.kind === 'url') return normalizeServerUrl(el.value) || DEFAULT_SETTINGS[field.id];
  if (field.kind === 'text') return el.value.trim() || DEFAULT_SETTINGS[field.id];
  return el.value || DEFAULT_SETTINGS[field.id];
}

// 비우면 ''(서버 기본값). 0은 정한 값이므로 빈 값과 구분한다
function readOptionalNumber(field, text) {
  const value = parseFloat(text);
  if (!(value >= 0)) return '';
  const capped = Math.min(value, field.max || Infinity);
  return field.whole ? Math.round(capped) : capped;
}

// 한 줄에 하나씩. 빈 줄과 같은 줄은 버린다
function readLines(text) {
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  return lines.filter((line, i) => lines.indexOf(line) === i);
}

function writeFieldValue(field, el, value) {
  if (field.kind === 'lines') {
    el.value = (Array.isArray(value) ? value : DEFAULT_SETTINGS[field.id]).join('\n');
    return;
  }
  if (field.kind === 'bool') {
    el.checked = value !== false;
    return;
  }
  if (field.auto && !value) { // 0 = 자동 — 비워 두고 안내 글자를 보여준다
    el.value = '';
    return;
  }
  if (field.kind === 'shortcut') {
    el.value = formatShortcut(value);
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
  renderHighlightSample();
}

// 고르는 동안에도 바로 보여준다
function setupHighlightSample() {
  for (const id of ['highlightColor', 'highlightStrength']) $(`#${id}`).addEventListener('input', renderHighlightSample);
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', renderHighlightSample);
}

function renderHighlightSample() {
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  $('#highlightSample').style.backgroundColor = highlightTint($('#highlightColor').value, $('#highlightStrength').value, dark);
}

function setupFieldListeners() {
  for (const field of FIELDS) {
    const el = document.getElementById(field.id);
    if (!el || field.kind === 'shortcut') continue; // setupShortcutFields 소관
    // 텍스트/숫자도 input이 아니라 change(blur·Enter)에 저장 — 키 입력마다 쓰지 않기 위함
    el.addEventListener('change', () => {
      const value = readFieldValue(field, el);
      if (field.kind === 'url' || field.kind === 'optional') el.value = value; // 보정 결과를 바로 보여준다
      if (SERVER_FIELDS.indexOf(field.id) >= 0) {
        const id = activeServer(current).id; // 저장이 밀리는 사이 서버를 바꿔도 원래 서버에 기록
        const changes = { [field.id]: value };
        if (field.id === 'serverUrl' && autoPicked && autoPicked.id === id && autoPicked.model === current.model) {
          changes.model = '';
        }
        writeSettings((s) => updateServerPatch(s, id, changes), (err) => showSaved(err));
        return;
      }
      writeSettings({ [field.id]: value }, (err) => showSaved(err));
    });
  }
}

// ── 단축키 입력 ─────────────────────────────────────────

// 누른 키를 어떻게 처리할지: {save} | {error} | {blur} | null(무시 — 조합키만 누른 상태, Tab 이동)
function readShortcutKey(e, others) {
  const plain = !e.ctrlKey && !e.altKey && !e.metaKey;
  if (!e.code || e.code === 'Tab' || /^(Control|Alt|Shift|Meta)(Left|Right)$/.test(e.code)) return null;
  if (plain && e.code === 'Escape') return { blur: true };
  if (plain && (e.code === 'Backspace' || e.code === 'Delete')) return { save: '' };
  if (plain && !/^F\d+$/.test(e.code)) return { error: '⌥, ⌃, ⌘ 중 하나와 함께 누르세요' };
  const value = shortcutFromEvent(e);
  if (others.indexOf(value) >= 0) return { error: '다른 동작에 이미 쓰고 있습니다' };
  return { save: value };
}

function setupShortcutFields() {
  const ids = FIELDS.filter((f) => f.kind === 'shortcut').map((f) => f.id);
  for (const id of ids) {
    const el = document.getElementById(id);
    el.addEventListener('keydown', (e) => {
      const result = readShortcutKey(e, ids.filter((x) => x !== id).map((x) => current[x]));
      if (!result) return;
      e.preventDefault();
      if (result.blur) { el.blur(); return; }
      if (result.error) { showSaved(null, result.error); return; }
      el.value = formatShortcut(result.save);
      writeSettings({ [id]: result.save }, (err) => showSaved(err));
    });
  }
}

// 다른 컨텍스트(팝업·다른 옵션 탭)의 변경을 폼에 반영.
// 자기가 쓴 변경도 되돌아오므로 편집 중 필드는 제외한다
function setupStorageSync() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    syncFromSettings(settingsFrom(changes.settings.newValue));
  });
}

// 저장 직후와 onChanged 양쪽에서 불린다 (Safari에서 onChanged가 안 와도 화면이 맞도록).
// 접속 정보가 실제로 바뀐 첫 호출에서만 모델 목록을 다시 읽는다
function syncFromSettings(next) {
  const connChanged = next.serverUrl !== current.serverUrl || next.apiToken !== current.apiToken ||
    activeServer(next).id !== activeServer(current).id;
  current = next;
  applySettingsToForm(next, true);
  renderSummaries();
  renderServers();
  if (connChanged) refreshModels();
  else renderModelPicker();
}

// ── 등록 서버 목록 ────────────────────────────────────────

// model을 비워두면 목록을 처음 읽었을 때 자동으로 채운다 (refreshModels)
function addServerPatch(s, id) {
  const added = { id, name: '', serverUrl: DEFAULT_SETTINGS.serverUrl, apiToken: '', model: '' };
  const servers = [...serverList(s), added];
  return { servers, ...selectServerPatch({ ...s, servers }, id) };
}

// 마지막 한 개는 지우지 않는다
function removeServerPatch(s, id) {
  const servers = serverList(s).filter((x) => x.id !== id);
  if (servers.length === 0) return {};
  const next = { ...s, servers };
  return { servers, ...selectServerPatch(next, activeServer(next).id) };
}

// '192.168.0.5:1234', 'http://host:1234/v1/' 처럼 흔한 입력을 요청 가능한 형태로
function normalizeServerUrl(value) {
  let url = (value || '').trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  return url.replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
}

function renderServers() {
  const select = document.getElementById('serverSelect');
  const active = activeServer(current);
  const list = serverList(current);
  select.textContent = '';
  for (const server of list) appendOption(select, server.id, serverLabel(server));
  select.value = active.id;
  document.getElementById('serverRemove').disabled = list.length < 2;
  const name = document.getElementById('serverName');
  if (name !== document.activeElement) name.value = active.name || '';
  document.getElementById('exportCount').textContent = `등록한 서버 ${list.length}개`;
}

function appendOption(select, value, label) {
  const option = document.createElement('option');
  option.value = value;
  option.textContent = label;
  select.appendChild(option);
}

function setupServerControls() {
  const select = document.getElementById('serverSelect');
  select.addEventListener('change', () => {
    const id = select.value;
    writeSettings((s) => selectServerPatch(s, id), (err) => showSaved(err));
  });

  const name = document.getElementById('serverName');
  name.addEventListener('change', () => {
    const id = activeServer(current).id;
    const value = name.value.trim();
    writeSettings((s) => updateServerPatch(s, id, { name: value }), (err) => showSaved(err));
  });

  document.getElementById('serverAdd').addEventListener('click', () => {
    const id = `s${Date.now().toString(36)}`;
    writeSettings((s) => addServerPatch(s, id), (err) => {
      showSaved(err);
      if (!err) name.focus();
    });
  });

  confirmOnSecondClick(document.getElementById('serverRemove'), '한 번 더 누르면 삭제', () => {
    const id = activeServer(current).id;
    writeSettings((s) => removeServerPatch(s, id), (err) => showSaved(err));
  });

  document.getElementById('connTest').addEventListener('click', () => refreshModels());

  const picker = document.getElementById('modelPicker');
  picker.addEventListener('change', () => {
    if (picker.value === MANUAL_MODEL) {
      modelManual = true;
      renderModelPicker();
      document.getElementById('model').focus();
      return;
    }
    modelManual = false;
    const id = activeServer(current).id;
    const model = picker.value;
    writeSettings((s) => updateServerPatch(s, id, { model }), (err) => showSaved(err));
  });
}

// ── 서버 내보내기 / 가져오기 ────────────────────────────

// 토큰은 고른 경우에만 담는다
function exportServersText(servers, withToken) {
  return JSON.stringify({
    app: 'local-translate',
    version: 1,
    servers: servers.map((x) => ({
      name: x.name || '',
      serverUrl: x.serverUrl,
      model: x.model || '',
      ...(withToken && x.apiToken ? { apiToken: x.apiToken } : {}),
    })),
  }, null, 2);
}

// 하나라도 잘못됐으면 전부 받지 않는다. 메신저로 옮기며 앞뒤에 붙은 글은 무시한다
function parseServersText(text) {
  const body = String(text || '');
  let data = null;
  try {
    data = JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1));
  } catch {
    return { error: '서버 목록이 아니거나 일부가 빠졌습니다' };
  }
  if (data.app !== 'local-translate' || !Array.isArray(data.servers) || data.servers.length === 0) {
    return { error: '서버 목록이 아닙니다' };
  }
  if (data.version !== 1) return { error: '더 새로운 버전에서 내보낸 목록입니다' };
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const servers = data.servers.map((x) => ({
    name: str(x && x.name),
    serverUrl: normalizeServerUrl(str(x && x.serverUrl)),
    apiToken: str(x && x.apiToken),
    model: str(x && x.model),
  }));
  if (!servers.every((x) => isServerUrl(x.serverUrl))) return { error: '주소가 잘못된 서버가 있습니다' };
  return { servers };
}

function isServerUrl(url) {
  try {
    return /^https?:$/.test(new URL(url).protocol);
  } catch {
    return false;
  }
}

// 다른 기기로 옮기면 뜻이 달라지는 주소
function isLoopbackUrl(url) {
  try {
    return /^(localhost|.+\.localhost|127\.[\d.]+|0\.0\.0\.0|\[::1\])$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

// 주소가 같으면 바꾸고 없으면 추가한다. 비어 있는 값(빠진 토큰 등)으로는 덮지 않는다.
// 한 주소에 모델만 다른 서버를 여럿 등록할 수 있어, 이름까지 같은 것을 먼저 짝짓는다.
// 고르지 않은 것도 짝은 지어 둔다 — 빼고 짝지으면 화면에 보여준 것과 결과가 달라진다
function planImport(existing, incoming, makeId, isPicked = () => true) {
  const servers = existing.map((x) => ({ ...x }));
  const taken = new Set();
  const match = incoming.map(() => null);
  const pair = (same) => incoming.forEach((x, i) => {
    if (match[i]) return;
    const found = servers.find((y) => !taken.has(y.id) && normalizeServerUrl(y.serverUrl) === x.serverUrl && same(x, y));
    if (!found) return;
    taken.add(found.id);
    match[i] = found;
  });
  pair((x, y) => x.name === (y.name || ''));
  pair(() => true);

  const rows = incoming.map((x, i) => {
    if (!match[i]) {
      if (isPicked(i)) servers.push({ id: makeId(i), ...x });
      return { kind: 'add', changed: [] };
    }
    const changed = ['name', 'model', 'apiToken'].filter((key) => x[key] && x[key] !== match[i][key]);
    if (isPicked(i)) for (const key of changed) match[i][key] = x[key];
    return { kind: changed.length > 0 ? 'update' : 'same', changed };
  });
  return { servers, rows };
}

// 지금 고른 서버는 그대로 두되, 그 서버의 모델·토큰이 바뀌었으면 최상위 값에도 반영
function importPatch(s, servers) {
  const next = { ...s, servers };
  return { servers, ...selectServerPatch(next, activeServer(s).id) };
}

function importKindText(row) {
  if (row.kind === 'add') return '새로 추가';
  if (row.kind === 'same') return '이미 있음';
  const names = { name: '이름', model: '모델', apiToken: '토큰' };
  return `${row.changed.map((key) => names[key]).join('·')} 바뀜`;
}

function setupServerTransfer() {
  const $id = (id) => document.getElementById(id);
  $id('exportOpen').addEventListener('click', openExportDialog);
  const source = $id('importSource');
  $id('importOpen').addEventListener('click', () => {
    $id('importTextBox').hidden = true;
    $id('importText').value = '';
    source.showModal();
    source.focus();
  });

  const receive = (text) => {
    const result = parseServersText(text);
    if (result.error) {
      closeDialog(source); // 창이 떠 있으면 알림이 그 뒤에 가려진다
      showToast(result.error, true);
      return;
    }
    if (!source.open || source.classList.contains('closing')) return; // 읽는 동안 닫았다
    source.close();
    openImportDialog(result.servers);
  };
  // 클립보드를 읽지 못하면 직접 붙여넣는 칸을 보여준다
  $id('importPaste').addEventListener('click', async () => {
    let text = null;
    try {
      text = await navigator.clipboard.readText();
    } catch (err) {
      console.log('[Translate] 클립보드를 읽지 못함:', err);
    }
    if (text !== null) {
      receive(text);
      return;
    }
    $id('importTextBox').hidden = false;
    $id('importText').focus();
  });
  $id('importText').addEventListener('paste', () => setTimeout(() => receive($id('importText').value), 0));

  const picker = $id('importFileInput');
  $id('importFile').addEventListener('click', () => picker.click());
  picker.addEventListener('change', async () => {
    const file = picker.files[0];
    if (!file) return;
    let text = '';
    try {
      if (file.size < 1e6) text = await file.text();
    } catch (err) {
      console.log('[Translate] 파일을 읽지 못함:', err);
    }
    picker.value = ''; // 같은 파일을 다시 골라도 change가 오게
    receive(text);
  });

  for (const dialog of document.querySelectorAll('.transfer-dialog')) {
    const close = () => closeDialog(dialog);
    dialog.addEventListener('cancel', (e) => {
      if (e.target !== dialog) return; // 파일 고르기를 취소해도 온다
      e.preventDefault();
      close();
    });
    dialog.querySelector('.transfer-close').addEventListener('click', close);
    // 주소를 고치다 바로 누르면 iOS가 키보드를 내리며 창을 옮겨 누른 것이 사라진다 → 포커스를 그대로 둔다
    dialog.querySelector('.transfer-actions').addEventListener('mousedown', (e) => e.preventDefault());
    window.addEventListener('hashchange', close);
  }
}

// 터치 기기는 공유 창(파일에 저장·AirDrop), 나머지는 내려받기
function saveTextFile(name, text) {
  const file = new File([text], name, { type: 'application/json' });
  if (window.matchMedia('(pointer: coarse)').matches && navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file] }).catch((err) => {
      if (err.name !== 'AbortError') showToast('파일을 내보내지 못했습니다. 복사를 써 주세요', true);
    });
    return;
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text || '';
  return el;
}

// 서버 한 줄. onPick이 없으면 고를 수 없는 줄이다. 처음에는 고른 상태
function transferRow(server, kindText, onPick) {
  const li = document.createElement('li');
  const row = makeEl(onPick ? 'label' : 'div', 'transfer-row');
  const name = makeEl('span', 'name', server.name || formatServerHost(server.serverUrl));
  if (server.name) name.append(makeEl('span', 'desc', formatServerHost(server.serverUrl)));
  const kind = makeEl('span', 'transfer-kind', kindText);
  const pick = makeEl('input', 'pick');
  if (onPick) {
    pick.type = 'checkbox';
    pick.checked = true;
    pick.addEventListener('change', () => {
      li.classList.toggle('off', !pick.checked);
      onPick();
    });
    row.append(pick);
    onQuickTap(row, () => pick.click());
  }
  row.append(name, kind);
  li.append(row);
  return { li, pick, name, kind };
}

// 여러 줄을 빨리 이어 누르면 iOS가 두 번 톡 치기로 보고 마지막 것만 click으로 보낸다
// (touch-action으로는 안 막힘) → 터치는 직접 처리한다. 밀어서 스크롤한 것은 누른 것이 아니다
function onQuickTap(el, onTap) {
  let start = null;
  el.addEventListener('touchstart', (e) => {
    start = e.touches.length === 1 ? e.touches[0] : null;
  }, { passive: true });
  el.addEventListener('touchend', (e) => {
    const end = e.changedTouches[0];
    if (!start || !e.cancelable || Math.hypot(end.clientX - start.clientX, end.clientY - start.clientY) > 10) return;
    e.preventDefault();
    onTap();
  });
}

function openExportDialog() {
  const $id = (id) => document.getElementById(id);
  const servers = serverList(current);
  const rows = servers.map((server) => transferRow(server, '', () => render()));
  const picked = () => servers.filter((_, i) => rows[i].pick.checked);
  const render = () => {
    const list = picked();
    // 숨기면 창이 줄어 줄이 밀리고 이어서 누른 것이 엉뚱한 서버에 닿는다 → 흐리게만 한다
    const hasToken = list.some((x) => x.apiToken);
    $id('exportToken').disabled = !hasToken;
    $id('exportTokenRow').classList.toggle('off', !hasToken);
    $id('exportFile').disabled = list.length === 0;
    $id('exportCopy').disabled = list.length === 0;
    $id('exportPicked').textContent = list.length > 0 ? `서버 ${list.length}개를` : '내보낼 서버를 고르세요';
  };
  $id('exportList').replaceChildren(...rows.map((x) => x.li));
  $id('exportToken').checked = false;
  $id('exportTokenRow').hidden = !servers.some((x) => x.apiToken);
  render();

  const dialog = $id('exportDialog');
  const text = () => exportServersText(picked(), $id('exportToken').checked);
  $id('exportCopy').onclick = () => {
    navigator.clipboard.writeText(text()).then(
      () => showToast('복사했습니다. 다른 기기에서 붙여넣으세요 ✓'),
      () => showToast('복사하지 못했습니다', true),
    );
    closeDialog(dialog);
  };
  $id('exportFile').onclick = () => {
    saveTextFile('local-translate-servers.json', text());
    closeDialog(dialog);
  };
  dialog.showModal();
  dialog.focus();
}

function openImportDialog(incoming) {
  const $id = (id) => document.getElementById(id);
  const stamp = Date.now().toString(36);
  const makeId = (i) => `s${stamp}-${i}`;
  const plan = () => planImport(serverList(current), incoming, makeId).rows;
  const first = plan();
  const isSame = (i) => first[i].kind === 'same';
  const hints = [];
  const rows = incoming.map((server, i) => {
    const row = transferRow(server, importKindText(first[i]), isSame(i) ? null : () => render());
    if (!isSame(i) && isLoopbackUrl(server.serverUrl)) {
      hints[i] = addAddressFix(row, server, () => render());
    }
    return row;
  });
  const isPicked = (i) => rows[i].pick.checked;

  const items = (same) => rows.filter((_, i) => isSame(i) === same).map((x) => x.li);
  const allSame = items(false).length === 0;
  $id('importList').replaceChildren(...items(false));
  $id('importList').hidden = allSame;
  $id('importSame').replaceChildren(...items(true));
  $id('importSame').hidden = items(true).length === 0;
  $id('importTitle').textContent = allSame ? '모두 이미 있는 서버입니다' : '가져올 서버';

  const apply = $id('importApply');
  apply.parentElement.hidden = allSame;
  const render = () => {
    const now = plan();
    let count = 0;
    let valid = true;
    incoming.forEach((server, i) => {
      if (isSame(i)) return;
      const ok = isServerUrl(server.serverUrl);
      rows[i].kind.textContent = ok ? importKindText(now[i]) : '';
      if (hints[i]) {
        hints[i].classList.toggle('bad', !ok);
        hints[i].textContent = ok ? '다른 기기의 서버라면 그 기기의 주소로 바꾸세요.' : '주소를 확인해 주세요.';
        // 고치는 동안 창 높이가 출렁이지 않게 자리는 남겨 둔다
        hints[i].style.visibility = ok && !isLoopbackUrl(server.serverUrl) ? 'hidden' : '';
      }
      if (!isPicked(i)) return;
      valid = valid && ok;
      if (now[i].kind !== 'same') count++;
    });
    apply.disabled = !valid || count === 0;
    apply.textContent = count > 0 ? `${count}개 가져오기` : '가져오기';
  };
  render();

  apply.onclick = () => {
    let done = [];
    writeSettings((s) => {
      const result = planImport(serverList(s), incoming, makeId, isPicked);
      done = result.rows.filter((_, i) => isPicked(i));
      return importPatch(s, result.servers);
    }, (err) => {
      if (err) {
        showSaved(err);
        return;
      }
      const count = (kind) => done.filter((x) => x.kind === kind).length;
      const parts = [];
      if (count('add')) parts.push(`${count('add')}개 추가`);
      if (count('update')) parts.push(`${count('update')}개 변경`);
      showToast(parts.length > 0 ? `서버 ${parts.join(', ')} ✓` : '이미 모두 있는 서버입니다');
    });
    closeDialog($id('importDialog'));
  };
  $id('importDialog').showModal();
  $id('importDialog').focus();
}

// localhost는 기기마다 뜻이 다르다 → 알리고, 원하면 그 자리에서 고친다. 입력칸 아래의 안내를 돌려준다
function addAddressFix(row, server, onChange) {
  const box = makeEl('div', 'transfer-fix');
  const warn = makeEl('p', 'desc', '이 기기에서는 연결되지 않을 수 있습니다 · ');
  const open = makeEl('button', '', '주소 고치기');
  open.type = 'button';
  warn.append(open);
  const input = makeEl('input', 'transfer-address');
  Object.assign(input, { type: 'text', inputMode: 'url', value: server.serverUrl, spellcheck: false, autocapitalize: 'off', hidden: true });
  input.setAttribute('aria-label', '서버 주소');
  const hint = makeEl('p', 'desc');
  hint.hidden = true;
  open.addEventListener('click', () => {
    warn.hidden = true;
    input.hidden = false;
    hint.hidden = false;
    const address = row.name.querySelector('.desc');
    if (address) address.hidden = true; // 입력칸과 같은 내용
    if (!row.pick.checked) row.pick.click(); // 고치려는 서버면 가져오려는 것이다
    input.focus();
  });
  input.addEventListener('input', () => {
    server.serverUrl = normalizeServerUrl(input.value);
    onChange();
  });
  box.append(warn, input, hint);
  row.li.append(box);
  return hint;
}

// ── 모델 목록 / 연결 테스트 ─────────────────────────────

// 새 서버의 첫 모델 자동 선택 — 임베딩 모델은 번역에 못 쓰므로 뒤로
function pickDefaultModel(ids) {
  return ids.find((id) => !/embed/i.test(id)) || ids[0] || '';
}

async function refreshModels() {
  const seq = ++modelsSeq;
  const server = activeServer(current);
  modelIds = null;
  modelManual = false;
  renderModelPicker();
  setConnResult('checking', '확인 중…');

  const { ids, ms, failure } = await fetchModels(current);
  if (seq !== modelsSeq) return;

  if (ids === null) {
    setConnResult('failed', failure);
    return;
  }
  modelIds = ids;
  setConnResult('ok', `연결됨 · 모델 ${ids.length}개 · ${ms}ms`);
  renderModelPicker();
  if (!current.model && ids.length > 0) {
    autoPicked = { id: server.id, model: pickDefaultModel(ids) };
    writeSettings((s) => updateServerPatch(s, server.id, { model: autoPicked.model }));
  }
}

function setConnResult(state, text) {
  const el = document.getElementById('connResult');
  el.className = `conn-result ${state}`;
  el.textContent = text;
}

// 목록이 있으면 드롭다운, 없거나 '직접 입력'이면 텍스트 입력
function renderModelPicker() {
  const picker = document.getElementById('modelPicker');
  const input = document.getElementById('model');
  const hasList = !!modelIds && modelIds.length > 0;
  picker.hidden = !hasList;
  input.hidden = hasList && !modelManual;
  if (!hasList) return;

  picker.textContent = '';
  if (current.model && modelIds.indexOf(current.model) < 0) {
    appendOption(picker, current.model, `${current.model} (서버 목록에 없음)`);
  }
  for (const id of modelIds) appendOption(picker, id, id);
  appendOption(picker, MANUAL_MODEL, '직접 입력…');
  picker.value = modelManual ? MANUAL_MODEL : current.model;
}

// ── 기본값으로 복원 ─────────────────────────────────────

function resetPatch(defaults, keep) {
  const patch = { ...defaults };
  for (const key of keep) delete patch[key];
  return patch;
}

// 저장된 번역은 background가 갖고 있다
function setupSavedTranslations() {
  const button = document.getElementById('clearSaved');
  const count = document.getElementById('savedCount');
  const ask = (action) => chrome.runtime.sendMessage({ action }, (reply) => {
    const n = reply ? reply.count : 0;
    count.textContent = n > 0 ? `${n.toLocaleString()}개` : '없음';
    button.disabled = n === 0;
    if (action === 'saved-clear') showSaved(reply ? null : { message: '지우지 못했습니다' }, '저장된 번역을 지웠습니다 ✓');
  });
  confirmOnSecondClick(button, '한 번 더 누르면 지움', () => ask('saved-clear'));
  ask('saved-count');
}

function setupResetButton() {
  confirmOnSecondClick(document.getElementById('resetDefaults'), '한 번 더 누르면 복원', () => {
    chrome.storage.local.remove(['chatEffort', 'chatSize']); // 질문 창의 effort와 크기도 처음으로
    writeSettings(resetPatch(DEFAULT_SETTINGS, RESET_KEEP), (err) => showSaved(err, '기본값으로 복원됨 ✓'));
  });
}

// 되돌릴 수 없는 버튼 — 4초 안에 한 번 더 눌러야 실행
function confirmOnSecondClick(button, confirmText, action) {
  const original = button.textContent;
  let timer = null;
  const disarm = () => {
    clearTimeout(timer);
    timer = null;
    button.textContent = original;
    button.classList.remove('armed');
  };
  button.addEventListener('click', () => {
    if (timer !== null) {
      disarm();
      action();
      return;
    }
    button.textContent = confirmText;
    button.classList.add('armed');
    timer = setTimeout(disarm, 4000);
  });
}

// ── 접어 둔 것 펼치기 / 목록에 보여줄 요약 ──────────────

function setupDisclosures() {
  for (const btn of document.querySelectorAll('.edit-lines')) {
    const target = document.getElementById(btn.getAttribute('aria-controls'));
    btn.addEventListener('click', () => {
      target.hidden = !target.hidden;
      btn.setAttribute('aria-expanded', String(!target.hidden));
      btn.textContent = target.hidden ? '편집' : '닫기';
      if (!target.hidden) target.querySelector('textarea').focus();
    });
  }
}

// ⓘ를 누르면 좁은 화면은 아래에서 올라오는 창, 넓은 화면은 누른 자리의 말풍선으로 설명을 보여준다
function setupInfo() {
  const dialog = document.getElementById('infoDialog');
  let opener = null;
  const close = () => closeDialog(dialog);
  dialog.addEventListener('close', () => {
    if (opener) opener.setAttribute('aria-expanded', 'false');
  });
  dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  dialog.addEventListener('click', (e) => { if (e.target === dialog) close(); }); // 바깥(backdrop)
  document.getElementById('infoClose').addEventListener('click', close);
  // 말풍선은 자리가 어긋나므로 닫는다. 아래 창은 그대로 둔다 — iOS는 키보드가 내려갈 때도 resize가 온다
  window.addEventListener('resize', () => { if (dialog.style.left) close(); });
  window.addEventListener('hashchange', close);

  for (const btn of document.querySelectorAll('.info')) {
    btn.addEventListener('click', () => {
      opener = btn;
      document.getElementById('infoTitle').textContent = btn.previousElementSibling.textContent;
      const items = document.getElementById(btn.dataset.info).cloneNode(true).childNodes;
      document.getElementById('infoBody').replaceChildren(...items);
      dialog.style.cssText = '';
      btn.setAttribute('aria-expanded', 'true');
      dialog.showModal();
      dialog.focus(); // 그냥 두면 Safari가 '완료'에 테두리를 그린다
      if (!isNarrow()) placeInfo(dialog, btn.getBoundingClientRect());
    });
  }
}

// 좁은 화면에서는 아래로 내려간 뒤에 닫는다
function closeDialog(dialog) {
  if (!dialog.open || dialog.classList.contains('closing')) return;
  dialog.classList.add('closing');
  setTimeout(() => {
    dialog.close();
    dialog.classList.remove('closing'); // close 이벤트는 늦게 올 수 있어, 바로 다시 열면 남아 있다
  }, isNarrow() ? 200 : 0);
}

function isNarrow() {
  return window.matchMedia('(max-width: 680px)').matches; // options.css의 좁은 화면과 같은 값
}

// 버튼 바로 아래, 자리가 없으면 위
function placeInfo(dialog, at) {
  const below = at.bottom + 8;
  const fits = below + dialog.offsetHeight + 12 <= window.innerHeight;
  dialog.style.margin = '0';
  dialog.style.left = `${Math.max(12, Math.min(at.left - 24, window.innerWidth - dialog.offsetWidth - 12))}px`;
  dialog.style.top = `${fits ? below : Math.max(12, at.top - 8 - dialog.offsetHeight)}px`;
}

function renderSummaries() {
  for (const id of ['chatPresets', 'imagePresets']) {
    const n = (current[id] || []).length;
    document.getElementById(`${id}Count`).textContent = n > 0 ? `${n}개` : '없음';
  }
  const lang = document.getElementById('sourceLang');
  document.getElementById('navLang').textContent = lang.selectedIndex >= 0 ? lang.options[lang.selectedIndex].text : '';
  const server = activeServer(current);
  document.getElementById('navServer').textContent = server.name || formatServerHost(server.serverUrl);
}

// ── 섹션 전환 ───────────────────────────────────────────

// 패널은 전부 DOM에 두고 hidden만 토글 — 재로드·재요청 없음.
// 화면 위치는 주소의 해시(#server 등)가 정한다. 해시가 없으면 좁은 화면은 메뉴 목록, 넓은 화면은
// 첫 섹션이다. 그래서 Safari의 뒤로 가기(밀기)로도 목록에 돌아온다
function setupNavigation() {
  const layout = document.getElementById('layout');
  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.addEventListener('click', () => {
      const fromParent = isHome(location.hash);
      location.hash = btn.dataset.section;
      history.replaceState({ fromParent }, '');
      showRoute('forward');
      if (fromParent) window.scrollTo(0, 0);
    });
  }
  document.getElementById('navBack').addEventListener('click', () => {
    layout.dataset.move = 'backward';
    if (history.state && history.state.fromParent) {
      history.back();
      return;
    }
    // 바로 열린 화면(options.html#server)이라 돌아갈 기록이 없다
    history.replaceState(null, '', location.pathname + location.search + parentHash(location.hash));
    showRoute('backward');
  });
  window.addEventListener('hashchange', () => {
    if (layout.dataset.move) showRoute(layout.dataset.move);
    else if (layout.dataset.shown !== location.hash) showRoute('');
  });
  showRoute('');
}

function isHome(hash) {
  return SECTIONS.indexOf((hash || '').replace(/^#/, '').split('/')[0]) < 0;
}

// '#report/log/3' → '#report/log' → '#report' → ''
function parentHash(hash) {
  return hash.indexOf('/') < 0 ? '' : hash.slice(0, hash.lastIndexOf('/'));
}

// 섹션 안에서 한 단계 더 들어간다
function openInside(hash) {
  scrollAt[location.hash] = window.scrollY;
  location.hash = hash;
  history.replaceState({ fromParent: true }, '');
  showRoute('forward');
  window.scrollTo(0, 0);
}

// move: 'forward' | 'backward' | '' — 좁은 화면에서 어느 쪽으로 미끄러질지
function showRoute(move) {
  const layout = document.getElementById('layout');
  layout.dataset.move = '';
  layout.dataset.shown = location.hash;
  layout.classList.toggle('home', isHome(location.hash));
  layout.classList.toggle('forward', move === 'forward');
  layout.classList.toggle('backward', move === 'backward');
  layout.classList.toggle('inside', !isHome(location.hash) && parentHash(location.hash) !== '');
  showSection(sectionFromHash(location.hash));
  if (move !== 'forward' && location.hash in scrollAt) window.scrollTo(0, scrollAt[location.hash]);
}

function sectionFromHash(hash) {
  const name = (hash || '').replace(/^#/, '').split('/')[0];
  return SECTIONS.indexOf(name) >= 0 ? name : SECTIONS[0];
}

function showSection(name) {
  for (const section of SECTIONS) {
    const panel = document.getElementById(`panel-${section}`);
    if (panel) panel.hidden = section !== name;
  }
  for (const btn of document.querySelectorAll('.nav-item')) {
    const active = btn.dataset.section === name;
    btn.classList.toggle('active', active);
    if (active) document.getElementById('pageTitle').textContent = btn.querySelector('.nav-name').textContent;
  }
  document.getElementById('navBackName').textContent = '설정';
  document.getElementById('reportCopy').hidden = true;
  if (name === 'report') drawReport();
}

// ── 번역 정보 ───────────────────────────────────────────
// background의 saveReport가 storage.session에 남긴 것을 보여주기만 한다

function copyReport(text) {
  navigator.clipboard.writeText(text).then(
    () => showSaved(null, '복사됨 ✓'),
    () => showToast('복사하지 못했습니다', true));
}

function setupReport() {
  document.getElementById('reportCopy').addEventListener('click', () => {
    copyReport(reportText(shownReport));
  });
  const store = chrome.storage.session;
  if (!store) { renderReport(null); return; }
  const load = () => store.get(['pageReports', 'pageLog'], (data) => {
    const tab = new URLSearchParams(location.search).get('tab');
    const report = pickReport((data && data.pageReports) || {}, tab);
    renderReport(report, logOf(report, data && data.pageLog));
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && (changes.pageReports || changes.pageLog)) load();
  });
  load();
}

// 설정을 열기 전에 보던 탭의 것. 없으면 마지막으로 번역한 페이지
function pickReport(reports, tab) {
  if (tab && reports[tab]) return { ...reports[tab], other: false };
  const latest = Object.values(reports).sort((a, b) => b.at - a.at)[0];
  return latest ? { ...latest, other: !!tab } : null;
}

// 주고받은 글은 마지막으로 번역한 페이지 것 하나뿐이다
function logOf(report, log) {
  return report && log && log.at === report.at ? log : null;
}

function parseBriefText(text) {
  const line = (name) => ((text || '').match(new RegExp(`^${name}:\\s*(.+)$`, 'm')) || [])[1] || '';
  const terms = (text || '').split('\n').map((l) => l.match(/^-\s*(.+?)\s*=\s*(.+)$/)).filter(Boolean).map((m) => [m[1], m[2]]);
  return { genre: line('Genre'), tone: line('Tone'), terms };
}

function formatDuration(ms) {
  if (ms < 1000) return '1초 미만';
  const sec = Math.round(ms / 1000);
  return sec < 60 ? `${sec}초` : `${Math.floor(sec / 60)}분 ${sec % 60}초`;
}

// 화면과 복사가 함께 쓴다. rows의 한 줄은 [이름, 값, 나쁜 소식인가]
function reportSections(r) {
  const { genre, tone, terms } = parseBriefText(r.brief);
  const noBrief = { off: "'문서 분석'이 꺼져 있습니다", none: '저장된 번역만 써서 분석하지 않았습니다' }[r.briefState]
    || (r.briefError ? `실패 — ${r.briefError}` : '분석을 마치지 못했습니다');
  const time = (ms, instead) => (typeof ms === 'number' ? formatDuration(ms) : instead);
  const problems = [
    ['다시 요청', `${r.retried}개`],
    ['루프 끊음', `${r.loops}번`],
  ];
  if (typeof r.missed === 'number') problems.push(['미번역', `${r.missed}개`, r.missed > 0]);
  if (r.error) problems.push([r.error, '', true]);
  return [
    { title: '문서 분석', rows: genre || tone ? [['글 종류', genre], ['말투', tone]] : [[noBrief, '']] },
    { title: '용어집', count: terms.length, rows: terms, long: true, empty: '없음' },
    { title: '번역에서 뺀 글', count: r.skippedCount, rows: r.skipped.map((text) => [text, '']), long: true, plain: true,
      empty: r.filterOn ? '없음' : "'번역할 글 고르기'가 꺼져 있습니다" },
    { title: '걸린 시간', rows: [
      ['총 시간', formatDuration(r.totalMs)],
      ['번역할 글 고르기', time(r.filterMs, r.filterOn ? '하지 않음' : '꺼짐')],
      ['문서 분석', time(r.briefMs, { off: '꺼짐', cached: '앞서 만든 것 사용' }[r.briefState] || '하지 않음')],
      ['번역', time(r.translateMs, '하지 않음')],
    ] },
    { title: '문제', rows: problems },
  ];
}

function reportText(r) {
  const parts = reportSections(r).map((s) => {
    const rows = s.rows.length > 0 ? s.rows : [[s.empty, '']];
    return `[${s.title}${s.count ? ` ${s.count}개` : ''}]\n${rows.map(([name, value]) => (value ? `${name}: ${value}` : name)).join('\n')}`;
  });
  return [`${r.title}\n${r.host}\n모델: ${r.model}`, ...parts].join('\n\n');
}

function renderReport(report, log) {
  shownReport = report;
  shownLog = log || null;
  if (sectionFromHash(location.hash) === 'report') drawReport();
}

// 주소에 따라 번역 정보, 요청 목록(#report/log), 요청 하나(#report/log/<id>)를 그린다
function drawReport() {
  const report = shownReport;
  const [, inside, id] = location.hash.split('/');
  document.getElementById('reportCopy').hidden = !report || !!inside;
  const box = document.getElementById('reportBody');
  const page = document.getElementById('reportPage');
  box.textContent = '';
  if (!report) {
    page.textContent = '페이지를 번역하면 여기에 결과가 나옵니다. Safari를 끄면 지워집니다.';
    return;
  }
  page.textContent = [report.title, report.host].filter(Boolean).join(' · ')
    + (report.other ? '\n보던 페이지에는 기록이 없어 마지막으로 번역한 페이지를 보여줍니다.' : '');
  if (inside) {
    document.getElementById('navBackName').textContent = id ? '목록' : '번역 정보';
    if (id) page.textContent = '';
    drawLog(box, id);
    return;
  }
  for (const section of reportSections(report)) box.append(...reportSection(section));
  box.append(reportHead('주고받은 내용'), logGroup(shownLog && report.requestCount > 0
    ? [logLink('모델에 보낸 요청', `${report.requestCount}번`, 'report/log')]
    : [logNote(report.requestCount === 0 ? '저장된 번역만 써서 보낸 요청이 없습니다' : '마지막으로 번역한 페이지의 것만 남습니다')]));
}

function drawLog(box, id) {
  const title = document.getElementById('pageTitle');
  title.textContent = '주고받은 내용';
  if (!shownLog) { box.append(logGroup([logNote('남아 있는 내용이 없습니다')])); return; }
  const { system, requests, dropped } = shownLog;
  if (!id) {
    if (system) box.append(reportHead('공통 지시문'), logGroup([logLink('모든 번역 요청에 붙는 글', charCount(system), 'report/log/system')]));
    const rows = requests.map((r) => logLink(requestName(r, requests), requestResult(r), `report/log/${r.id}`, !!r.problem));
    if (dropped > 0) rows.unshift(logNote(`내용이 많아 앞의 요청 ${dropped}번은 지웠습니다`));
    box.append(reportHead('요청', `${dropped + requests.length}번`), logGroup(rows));
    return;
  }
  if (id === 'system') {
    title.textContent = '공통 지시문';
    box.append(...logText('보낸 글', system), logNote('마지막 문단의 줄 수만 요청마다 다릅니다.', 'note'));
    return;
  }
  const request = requests.find((r) => r.id === id);
  if (!request) { box.append(logGroup([logNote('이 요청은 더 남아 있지 않습니다')])); return; }
  title.textContent = requestName(request, requests);
  box.append(...reportSection({ title: '요청 값', rows: requestRows(request) }),
    ...logText('보낸 글', request.sent), ...logText('받은 답', request.answer));
}

// 번역하는 동안 글이 추가되면 전체가 늘어나므로 가장 큰 것을 쓴다
function requestName(r, requests) {
  if (!r.no) return r.name;
  return `${r.name} ${r.no}/${Math.max(...requests.filter((x) => x.name === r.name && x.no).map((x) => x.total))}`;
}

function requestResult(r) {
  return [r.problem, typeof r.ms === 'number' ? formatDuration(r.ms) : ''].filter(Boolean).join(' · ');
}

function requestRows(r) {
  const v = r.values || {};
  const rows = [['모델', v.model], ['effort', v.reasoning_effort || '보내지 않음'], ['생각 토큰 한도', v.thinking_budget_tokens], ['max_tokens', v.max_tokens],
    ['temperature', v.temperature], ['top_p', v.top_p], ['top_k', v.top_k]]
    .filter(([, value]) => value !== undefined).map(([name, value]) => [name, String(value)]);
  if (typeof r.ms === 'number') rows.push(['걸린 시간', formatDuration(r.ms)]);
  if (r.problem) rows.push(['문제', r.error || r.problem, true]);
  return rows;
}

function charCount(text) {
  return `${text.length.toLocaleString('en-US')}자`;
}

function reportHead(title, count) {
  const head = makeEl('h3', 'report-title', title);
  if (count) head.append(makeEl('span', '', count));
  return head;
}

function logGroup(rows) {
  const group = makeEl('div', 'group');
  group.append(...rows);
  return group;
}

function logNote(text, className = 'row report-row report-text dim') {
  return makeEl('p', className, text);
}

function logLink(name, value, hash, bad) {
  const row = makeEl('button', 'row row-link report-row');
  row.type = 'button';
  row.classList.toggle('bad', !!bad);
  const chevron = document.querySelector('.nav-item .chevron').cloneNode(true);
  row.append(makeEl('span', '', name), makeEl('span', 'report-value', value), chevron);
  row.addEventListener('click', () => openInside(hash));
  return row;
}

function logText(title, text) {
  const head = reportHead(title);
  if (!text) return [head, logGroup([logNote('없음')])];
  const copy = makeEl('button', 'log-copy', '복사');
  copy.type = 'button';
  copy.addEventListener('click', () => copyReport(text));
  head.append(copy);
  const body = makeEl('p', 'log-text', text);
  const group = logGroup([body]);
  if (text.length > LOG_PREVIEW_CHARS) {
    const more = makeEl('button', 'row report-more');
    more.type = 'button';
    const show = (open) => {
      body.textContent = open ? text : `${text.slice(0, LOG_PREVIEW_CHARS)}…`;
      more.textContent = open ? '접기' : `전체 보기 · ${charCount(text)}`;
      more.setAttribute('aria-expanded', String(open));
    };
    more.addEventListener('click', () => show(more.getAttribute('aria-expanded') !== 'true'));
    show(false);
    group.append(more);
  }
  return [head, group];
}

function reportSection({ title, count, rows, long, plain, empty }) {
  const head = reportHead(title, count ? `${count}개` : '');
  const group = makeEl('div', 'group');
  const items = (rows.length > 0 ? rows : [[empty, '']]).map(([name, value, bad]) => {
    const row = makeEl('div', 'row report-row');
    row.append(makeEl('span', value ? 'report-name' : `report-text${(plain && rows.length > 0) || bad ? '' : ' dim'}`, name));
    if (value) row.append(makeEl('span', 'report-value', value));
    row.classList.toggle('bad', !!bad);
    group.append(row);
    return row;
  });
  if (long && items.length > REPORT_ROWS) {
    const more = makeEl('button', 'row report-more');
    more.type = 'button';
    const show = (open) => {
      items.forEach((row, i) => { row.hidden = !open && i >= REPORT_ROWS; });
      more.textContent = open ? '접기' : `${items.length - REPORT_ROWS}개 더 보기`;
      more.setAttribute('aria-expanded', String(open));
    };
    more.addEventListener('click', () => show(more.getAttribute('aria-expanded') !== 'true'));
    show(false);
    group.append(more);
  }
  return [head, group];
}

// ── 저장 알림 ───────────────────────────────────────────

function showSaved(err, text) {
  showToast(err ? '저장 실패' : (text || '저장됨 ✓'), !!err);
}

function showToast(text, failed) {
  saveToast.textContent = text;
  saveToast.classList.toggle('failed', !!failed);
  saveToast.classList.add('visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => saveToast.classList.remove('visible'), failed ? 4000 : 2000);
}
