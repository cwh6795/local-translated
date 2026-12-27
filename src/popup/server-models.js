/**
 * server-models.js — 서버에 모델 목록을 물어 연결을 확인한다.
 * 팝업과 설정 화면이 <script>로 함께 읽는다. 따로 두면 같은 문제를 서로 다르게 알려주게 된다.
 * buildApiHeaders는 각 화면의 것을 쓴다.
 * src/ 바로 아래로 옮기지 말 것 — Xcode 프로젝트를 다시 만들기 전까지 번들에서 빠진다(docs/xcode-build.md).
 */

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
