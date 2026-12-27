/**
 * settings-pages.js — 팝업과 설정 화면만 함께 쓰는 것: 설정 저장, 등록 서버 목록, 연결 확인.
 * shared.js 다음에, 각 화면의 스크립트보다 먼저 읽는다.
 */

// ── 설정 저장 ────────────────────────────────────────────

// 두 화면이 같은 키에 쓰므로 들고 있던 값을 통째로 저장하지 않고, 최신 값을 읽어 patch만 얹는다.
// 함수 patch는 저장 직전의 값으로 계산한다(servers 배열을 낡은 값으로 덮지 않기 위함).
// 저장한 뒤 각 화면의 onSettingsWritten을 부른다
let settingsWriteChain = Promise.resolve();
function writeSettings(patch, done) {
  settingsWriteChain = settingsWriteChain.then(() => new Promise((resolve) => {
    chrome.storage.local.get('settings', (data) => {
      const latest = settingsFrom(data.settings);
      const merged = { ...latest, ...(typeof patch === 'function' ? patch(latest) : patch) };
      chrome.storage.local.set({ settings: merged }, () => {
        const err = chrome.runtime.lastError;
        onSettingsWritten(merged, err);
        if (done) done(err);
        resolve();
      });
    });
  }));
  return settingsWriteChain;
}

// ── 등록 서버 목록 ───────────────────────────────────────
// 실제로 쓰이는 값은 항상 최상위 serverUrl/apiToken/model이고, servers는 그 값들의 보관함이다.
// 서버 전환 = 보관함의 값을 최상위로 복사. 덕분에 background는 목록의 존재를 몰라도 된다.

// 목록이 비어 있으면(도입 이전 설정) 최상위 값을 1번 서버로 취급
function serverList(s) {
  if (Array.isArray(s.servers) && s.servers.length > 0) return s.servers;
  return [{ id: 'default', name: '', serverUrl: s.serverUrl, apiToken: s.apiToken, model: s.model }];
}

function activeServer(s) {
  const list = serverList(s);
  return list.find((x) => x.id === s.activeServerId) || list[0];
}

function selectServerPatch(s, id) {
  const target = serverList(s).find((x) => x.id === id);
  if (!target) return {};
  return {
    activeServerId: id,
    serverUrl: target.serverUrl,
    apiToken: target.apiToken,
    model: target.model,
  };
}

// 해당 서버의 값을 바꾼다. 지금 쓰는 서버라면 최상위 값에도 반영
function updateServerPatch(s, id, changes) {
  const servers = serverList(s).map((x) => (x.id === id ? { ...x, ...changes } : x));
  const next = { ...s, servers, activeServerId: activeServer(s).id };
  return { servers, ...selectServerPatch(next, next.activeServerId) };
}

function serverLabel(server) {
  const host = formatServerHost(server.serverUrl);
  return server.name ? `${server.name} (${host})` : host;
}

// 파싱 실패 시 원문 그대로
function formatServerHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// ── 연결 확인 ────────────────────────────────────────────

const MODELS_TIMEOUT_MS = 10000;

// 성공 { ids, ms }, 실패 { ids: null, short, failure } — short는 팝업의 한 줄, failure는 설정 화면의 자세한 설명
async function fetchModels(settings) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODELS_TIMEOUT_MS);
  const startedAt = Date.now();
  try {
    const response = await fetch(`${settings.serverUrl.replace(/\/$/, '')}/v1/models`, {
      headers: buildApiHeaders(settings),
      signal: controller.signal,
    });
    if (!response.ok) return { ids: null, ...describeHttpError(response.status) };
    return { ids: parseModelIds(await response.json()), ms: Date.now() - startedAt };
  } catch (err) {
    return { ids: null, ...describeFetchError(err) };
  } finally {
    clearTimeout(timer);
  }
}

function describeHttpError(status) {
  if (status === 401 || status === 403) {
    return { short: '인증 실패 — API 토큰을 확인하세요', failure: `인증 실패 (HTTP ${status}) — API 토큰을 확인하세요` };
  }
  if (status === 404) {
    return { short: '연결 실패 — 서버 주소를 확인하세요', failure: '서버는 응답하지만 /v1/models가 없습니다 (HTTP 404) — 주소를 확인하세요' };
  }
  return { short: `서버 오류 (HTTP ${status})`, failure: `서버 오류 (HTTP ${status})` };
}

function describeFetchError(err) {
  if (err.name === 'AbortError') {
    return { short: '연결 실패 — 10초 안에 응답 없음', failure: '10초 안에 응답이 없습니다 — 주소와 네트워크를 확인하세요' };
  }
  return {
    short: '연결 실패 — LLM 서버에 닿지 않음',
    failure: '연결할 수 없습니다 — 서버가 켜져 있는지, 주소와 CORS 허용 설정을 확인하세요',
  };
}

function parseModelIds(data) {
  const list = data && Array.isArray(data.data) ? data.data : [];
  return list.map((m) => m && m.id).filter((id) => typeof id === 'string' && id !== '');
}
