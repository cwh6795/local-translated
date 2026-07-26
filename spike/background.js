// iOS 이식성 스파이크 — background
//
// 두 가지만 측정한다:
//   ① LAN 평문 HTTP fetch가 되는가, 안 되면 ATS인가 LNP인가
//   ② 비영속 background가 실제로 몇 초 살아있는가
//
// 결과는 전부 chrome.storage.local에 쓴다. console.log에 의존하면 안 된다 —
// background가 죽는 순간이 곧 측정 대상이라, 죽고 나면 콘솔은 사라진다.

const BOOTS_KEY = 'spikeBoots';
const PROBES_KEY = 'spikeProbes';
const LONG_KEY = 'spikeLongPosts';
const CONFIG_KEY = 'spikeConfig';

const HEARTBEAT_MS = 5000;
const PROBE_TIMEOUT_MS = 8000;
const LONG_TIMEOUT_MS = 120000;
const MAX_BOOTS = 30;
const MAX_PROBES = 20;
const MAX_LONG = 40;

// 대조군 URL. 판정표는 README 참고.
const PUBLIC_HTTP = 'http://neverssl.com/';
const PUBLIC_HTTPS = 'https://example.com/';

const bootId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const bootAt = Date.now();

// ── storage 직렬화 (본 프로젝트의 updateTranslationState와 같은 패턴) ──────────
let writeChain = Promise.resolve();
function updateStorage(key, mutate) {
  writeChain = writeChain.then(async () => {
    const got = await chrome.storage.local.get(key);
    const next = mutate(got[key]);
    await chrome.storage.local.set({ [key]: next });
  }).catch(() => {});
  return writeChain;
}

// ── ① background 수명 측정 ───────────────────────────────────────────────
// 부팅마다 엔트리를 하나 만들고, 5초마다 lastTick을 갱신한다.
// 수명 = lastTick - bootAt. 새 bootId가 나타났다는 건 그 전 부팅이 죽었다는 뜻.

function recordBoot() {
  return updateStorage(BOOTS_KEY, (prev) => {
    const boots = Array.isArray(prev) ? prev : [];
    // userAgent를 같이 남긴다 — 나중에 "어느 iOS에서 잰 값인가"가 사라지면
    // docs/ios-portability.md의 2024년 보고들과 같은 운명이 된다.
    boots.push({ bootId, bootAt, lastTick: bootAt, ticks: 0, ua: navigator.userAgent });
    return boots.slice(-MAX_BOOTS);
  });
}

let tickCount = 0;
function heartbeat() {
  tickCount += 1;
  const now = Date.now();
  updateStorage(BOOTS_KEY, (prev) => {
    const boots = Array.isArray(prev) ? prev : [];
    const entry = boots.find((b) => b.bootId === bootId);
    if (entry) {
      entry.lastTick = now;
      entry.ticks = tickCount;
    }
    return boots;
  });
}

// ── ② 네트워크 프로브 ────────────────────────────────────────────────────

async function runProbe(name, url) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    return {
      name, url, ok: true,
      status: res.status,
      ms: Date.now() - started,
    };
  } catch (err) {
    return {
      name, url, ok: false,
      errName: (err && err.name) || 'Unknown',
      errMessage: String((err && err.message) || err),
      ms: Date.now() - started,
    };
  } finally {
    clearTimeout(timer);
  }
}

// 판정. 에러 문구에 기대지 않고 세 프로브의 성공/실패 조합으로 가른다 —
// Safari의 fetch 실패는 대개 'TypeError: Load failed'로 뭉개져서 문구로는 구분 불가.
function classify(target, publicHttp, publicHttps) {
  if (target.ok) {
    return { verdict: 'PASS', detail: 'LAN 평문 HTTP fetch 성공 — 최대 블로커 통과' };
  }
  if (!publicHttps.ok) {
    return { verdict: 'UNKNOWN', detail: '대조군(공개 HTTPS)도 실패 — 네트워크/권한 자체 문제. 확장 권한과 와이파이부터 확인' };
  }
  if (!publicHttp.ok) {
    return { verdict: 'ATS', detail: '평문 HTTP가 공개 호스트에서도 차단 — App Transport Security. 호스트 앱 plist의 NSAppTransportSecurity가 확장에 상속되는지가 다음 질문' };
  }
  return { verdict: 'LNP', detail: '공개 평문 HTTP는 되는데 로컬 네트워크만 차단 — Local Network Protection. NSLocalNetworkUsageDescription + 권한 프롬프트가 다음 질문' };
}

async function runAllProbes(targetUrl) {
  const [target, publicHttp, publicHttps] = await Promise.all([
    runProbe('target(LAN http)', targetUrl),
    runProbe('control(public http)', PUBLIC_HTTP),
    runProbe('control(public https)', PUBLIC_HTTPS),
  ]);
  const { verdict, detail } = classify(target, publicHttp, publicHttps);
  const record = {
    at: Date.now(),
    bootId,
    targetUrl,
    verdict,
    detail,
    probes: [target, publicHttp, publicHttps],
  };
  await updateStorage(PROBES_KEY, (prev) => {
    const probes = Array.isArray(prev) ? prev : [];
    probes.push(record);
    return probes.slice(-MAX_PROBES);
  });
  return record;
}

// ── ③ 긴 POST 프로브 ─────────────────────────────────────────────────────
//
// GET /v1/models가 되는 것과, 본 확장이 실제로 던지는 POST /v1/chat/completions가
// 완주하는 것은 다른 명제다. 후자는 수 초~수십 초 걸리고, 그 사이 background가
// 죽으면 요청도 같이 증발한다.
//
// 핵심 설계: 요청 '시작'을 먼저 storage에 적고 완료 시 갱신한다.
// background가 도중에 죽으면 완료 기록을 쓸 주체가 없으므로,
// phase가 'started'로 남은 고아 레코드 + 그 뒤의 새 부팅 = 중단의 증거.

function newId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function baseFromTarget(targetUrl) {
  return String(targetUrl).replace(/\/v1\/.*$/, '').replace(/\/+$/, '');
}

async function discoverModel(base) {
  try {
    const res = await fetch(`${base}/v1/models`, { cache: 'no-store' });
    const json = await res.json();
    const first = json && json.data && json.data[0];
    return (first && first.id) || null;
  } catch (err) {
    return null;
  }
}

// 본 확장의 요청 형태를 흉내낸다 — 번호 매긴 라인 포맷 + 정확히 N줄 재강조.
function buildLongBody(model) {
  const lines = [
    'The quick brown fox jumps over the lazy dog near the riverbank.',
    'Local inference servers let you keep your data on your own machine.',
    'Safari web extensions run in a different security context than the page.',
    'Mixed content policy blocks plaintext requests from secure pages.',
    'A persistent background page is not available on iOS Safari.',
    'Measuring how long the background stays alive is the whole point here.',
    'Translation quality depends heavily on how much context the model sees.',
    'Breaking sentences into fragments makes the output read like a machine.',
    'The glossary should stay consistent across every request in a session.',
    'If the request never finishes, the whole session is wasted.',
  ];
  const numbered = lines.map((t, i) => `${i}: ${t}`).join('\n');
  return {
    model,
    messages: [
      {
        role: 'system',
        content: '너는 번역기다. 입력의 각 줄을 한국어로 자연스럽게 번역해라.\n'
          + '출력은 "인덱스: 번역" 형식의 줄만 쓰고 다른 말은 쓰지 마라.\n'
          + `CRITICAL: 정확히 ${lines.length}줄을 출력해라.`,
      },
      { role: 'user', content: numbered },
    ],
    temperature: 0.3,
    max_tokens: 1024,
    stream: false,
  };
}

function putLongRecord(record) {
  return updateStorage(LONG_KEY, (prev) => {
    const list = Array.isArray(prev) ? prev : [];
    const idx = list.findIndex((r) => r.id === record.id);
    if (idx >= 0) list[idx] = record;
    else list.push(record);
    return list.slice(-MAX_LONG);
  });
}

async function runLongPostSeries(targetUrl, repeat) {
  const base = baseFromTarget(targetUrl);
  const model = await discoverModel(base);
  const times = Math.max(1, Math.min(20, Number(repeat) || 1));

  for (let i = 0; i < times; i += 1) {
    const record = {
      id: newId(),
      at: Date.now(),
      seq: `${i + 1}/${times}`,
      bootId,
      base,
      model,
      phase: 'started',
      ticksAtStart: tickCount,
    };
    // 시작을 먼저 커밋. 이 await 이후에 죽으면 고아로 남는다.
    await putLongRecord(record);

    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LONG_TIMEOUT_MS);
    try {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildLongBody(model)),
        cache: 'no-store',
        signal: controller.signal,
      });
      const text = await res.text();
      record.phase = 'done';
      record.ok = res.ok;
      record.status = res.status;
      record.chars = text.length;
    } catch (err) {
      record.phase = 'failed';
      record.ok = false;
      record.errName = (err && err.name) || 'Unknown';
      record.errMessage = String((err && err.message) || err);
    } finally {
      clearTimeout(timer);
    }
    record.ms = Date.now() - started;
    record.ticksAtEnd = tickCount;
    record.bootIdAtEnd = bootId;
    await putLongRecord(record);
  }
}

// ── ④ stateless 워커 (content script 주도 루프용) ────────────────────────
//
// 제안 구조의 background 역할: 상태를 안 갖고 요청 1건만 처리한다.
// 응답에 자기 bootId를 실어 보내는 게 핵심 — content script가 받은
// bootId가 도중에 바뀌면 그 사이 background가 죽고 다시 태어났다는 직접 증거다.

async function workerFetch(targetUrl, model) {
  const base = baseFromTarget(targetUrl);
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LONG_TIMEOUT_MS);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildLongBody(model)),
      cache: 'no-store',
      signal: controller.signal,
    });
    const text = await res.text();
    return {
      ok: res.ok, status: res.status, ms: Date.now() - started,
      chars: text.length, bootId,
    };
  } catch (err) {
    return {
      ok: false, ms: Date.now() - started, bootId,
      errName: (err && err.name) || 'Unknown',
      errMessage: String((err && err.message) || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ── ⑤ keepalive 실험용: 긴 생성 요청 ─────────────────────────────────────
//
// 실측된 사실: in-flight fetch는 유휴 타이머를 리셋하지 않는다(긴 POST 4번째가
// fetch 도중 사망). 반면 content script의 메시지는 리셋한다(30회 루프 4분 5초 생존).
// 그러면 긴 요청이 도는 동안 별도 핑을 쏘면 살아남는가? 그걸 재는 게 이 경로다.

const KEEP_TIMEOUT_MS = 300000; // 5분 — 로컬 LLM 최악 케이스를 담을 수 있게

function buildLongGenBody(model, maxTokens) {
  return {
    model,
    messages: [
      { role: 'system', content: '너는 목록 생성기다. 요청한 개수만큼 빠짐없이 출력해라. 설명이나 서론은 쓰지 마라.' },
      { role: 'user', content: '1부터 200까지, 각 줄에 "숫자: 한국어표기" 형식으로 써라.' },
    ],
    temperature: 0.3,
    max_tokens: Math.max(256, Number(maxTokens) || 2000),
    stream: false,
  };
}

async function workerFetchLong(targetUrl, model, maxTokens) {
  const base = baseFromTarget(targetUrl);
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), KEEP_TIMEOUT_MS);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildLongGenBody(model, maxTokens)),
      cache: 'no-store',
      signal: controller.signal,
    });
    const text = await res.text();
    return {
      ok: res.ok, status: res.status, ms: Date.now() - started,
      chars: text.length, bootId,
    };
  } catch (err) {
    return {
      ok: false, ms: Date.now() - started, bootId,
      errName: (err && err.name) || 'Unknown',
      errMessage: String((err && err.message) || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ── 메시지 ───────────────────────────────────────────────────────────────
// 팝업은 결과를 storage에서 직접 읽는다. 여기로 메시지를 보내면 background가
// 깨어나므로(= 수명 측정이 오염됨), 팝업이 메시지를 보내는 건 '테스트 실행' 때뿐.

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.action === 'run-probes') {
    runAllProbes(message.targetUrl)
      .then((record) => sendResponse({ ok: true, record }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  if (message && message.action === 'run-long-post') {
    // 즉시 응답하고 백그라운드에서 계속 돈다 — 팝업을 닫아도 시리즈가 이어져야
    // 실제 번역 세션(팝업 닫힌 상태)과 같은 조건에서 측정된다.
    runLongPostSeries(message.targetUrl, message.repeat).catch(() => {});
    sendResponse({ ok: true, accepted: true });
    return true;
  }
  if (message && message.action === 'worker-model') {
    discoverModel(baseFromTarget(message.targetUrl))
      .then((model) => sendResponse({ ok: true, model, bootId }))
      .catch(() => sendResponse({ ok: false, model: null, bootId }));
    return true;
  }
  if (message && message.action === 'worker-fetch') {
    workerFetch(message.targetUrl, message.model)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ ok: false, bootId, errName: 'Unknown', errMessage: String(err) }));
    return true;
  }
  if (message && message.action === 'worker-fetch-long') {
    workerFetchLong(message.targetUrl, message.model, message.maxTokens)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ ok: false, bootId, errName: 'Unknown', errMessage: String(err) }));
    return true;
  }
  if (message && message.action === 'keepalive') {
    // 즉시 응답. 이 메시지 수신 자체가 유휴 타이머를 리셋하는지가 실험 대상이다.
    sendResponse({ ok: true, bootId, aliveMs: Date.now() - bootAt });
    return true;
  }
  if (message && message.action === 'ping') {
    sendResponse({ ok: true, bootId, bootAt, aliveMs: Date.now() - bootAt });
    return true;
  }
  return false;
});

// ── 기동 ─────────────────────────────────────────────────────────────────

recordBoot();
setInterval(heartbeat, HEARTBEAT_MS);

// 부팅 직후 1회 자동 프로브. 저장된 타깃 URL이 있을 때만.
chrome.storage.local.get(CONFIG_KEY).then((got) => {
  const targetUrl = got && got[CONFIG_KEY] && got[CONFIG_KEY].targetUrl;
  if (targetUrl) runAllProbes(targetUrl);
}).catch(() => {});
