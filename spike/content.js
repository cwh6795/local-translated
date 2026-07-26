// iOS 이식성 스파이크 — content script
//
// 검증 가정: "content script는 안 죽는다. 그러니 루프와 상태를 여기 두고,
// background는 fetch 1건만 처리하는 stateless 워커로 쓰면 된다."
//
// background가 25~30초마다 죽어도 다음 sendMessage가 그를 깨우고,
// 루프는 수명의 몇 배가 되는 시간 동안 끝까지 도는가? 그게 전부다.

const LOOP_KEY = 'spikeLoop';
const MAX_LOOP = 60;

let looping = false;

let writeChain = Promise.resolve();
function updateStorage(key, mutate) {
  writeChain = writeChain.then(async () => {
    const got = await chrome.storage.local.get(key);
    await chrome.storage.local.set({ [key]: mutate(got[key]) });
  }).catch(() => {});
  return writeChain;
}

function putLoopRecord(record) {
  return updateStorage(LOOP_KEY, (prev) => {
    const list = Array.isArray(prev) ? prev : [];
    const idx = list.findIndex((r) => r.id === record.id);
    if (idx >= 0) list[idx] = record;
    else list.push(record);
    return list.slice(-MAX_LOOP);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runLoop(targetUrl, repeat, gapSec) {
  if (looping) return;
  looping = true;
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const times = Math.max(1, Math.min(40, Number(repeat) || 10));
  // 반복 사이 의도적 공백. 이 값이 background 유휴 수명(실측 25~30초)을 넘으면
  // background는 확실히 죽고, 다음 sendMessage가 되살리는지를 시험하게 된다.
  const gapMs = Math.max(0, Math.min(300, Number(gapSec) || 0)) * 1000;

  // 모델은 루프 시작 시 한 번만 알아내서 content script가 들고 있는다.
  // 이렇게 해야 background가 완전히 stateless가 된다 — 제안 구조와 같은 형태.
  let model = null;
  try {
    const res = await chrome.runtime.sendMessage({ action: 'worker-model', targetUrl });
    model = (res && res.model) || null;
  } catch (err) {
    model = null;
  }

  for (let i = 0; i < times; i += 1) {
    if (i > 0 && gapMs) await sleep(gapMs);
    const record = {
      id: `${runId}-${i}`,
      runId,
      at: Date.now(),
      seq: `${i + 1}/${times}`,
      gapSec: gapMs / 1000,
      phase: 'started',
    };
    await putLoopRecord(record);

    const t0 = Date.now();
    try {
      const res = await chrome.runtime.sendMessage({
        action: 'worker-fetch', targetUrl, model,
      });
      const total = Date.now() - t0;
      if (!res) {
        // Safari는 응답 없는 경우 reject 대신 undefined로 resolve한다
        // (CLAUDE.md "Safari 특유의 이슈" 참고) — 깨우기 실패로 간주.
        record.phase = 'no-response';
        record.totalMs = total;
      } else {
        record.phase = res.ok ? 'done' : 'failed';
        record.status = res.status;
        record.errName = res.errName;
        record.errMessage = res.errMessage;
        record.totalMs = total;
        record.fetchMs = res.ms;
        record.overheadMs = res.ms != null ? total - res.ms : null;
        record.bgBootId = res.bootId;   // ← 몇 번 다시 태어났는지의 직접 증거
      }
    } catch (err) {
      record.phase = 'error';
      record.totalMs = Date.now() - t0;
      record.errName = (err && err.name) || 'Unknown';
      record.errMessage = String((err && err.message) || err);
    }
    await putLoopRecord(record);
  }
  looping = false;
}

// ── keepalive 실험 ───────────────────────────────────────────────────────
// 긴 요청 1건을 던져놓고, 그동안 10초마다 별도 핑을 쏜다.
// 핑 응답에 실려오는 bootId가 내내 같으면 background가 안 죽은 것 = 가설 성립.

const KEEP_KEY = 'spikeKeep';
const PING_INTERVAL_MS = 10000;

function putKeepRecord(record) {
  return updateStorage(KEEP_KEY, (prev) => {
    const list = Array.isArray(prev) ? prev : [];
    const idx = list.findIndex((r) => r.id === record.id);
    if (idx >= 0) list[idx] = record;
    else list.push(record);
    return list.slice(-20);
  });
}

async function runKeepaliveTest(targetUrl, maxTokens, keepalive) {
  if (looping) return;
  looping = true;

  let model = null;
  try {
    const res = await chrome.runtime.sendMessage({ action: 'worker-model', targetUrl });
    model = (res && res.model) || null;
  } catch (err) {
    model = null;
  }

  const record = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    at: Date.now(),
    keepalive: !!keepalive,
    maxTokens: Number(maxTokens) || 2000,
    phase: 'started',
    pings: 0,
    bootIds: [],
  };
  await putKeepRecord(record);

  let timer = null;
  if (keepalive) {
    timer = setInterval(() => {
      chrome.runtime.sendMessage({ action: 'keepalive' }).then((r) => {
        record.pings += 1;
        if (r && r.bootId && record.bootIds.indexOf(r.bootId) === -1) record.bootIds.push(r.bootId);
      }).catch(() => {});
    }, PING_INTERVAL_MS);
  }

  const t0 = Date.now();
  try {
    const res = await chrome.runtime.sendMessage({
      action: 'worker-fetch-long', targetUrl, model, maxTokens: record.maxTokens,
    });
    record.totalMs = Date.now() - t0;
    if (!res) {
      // 응답 자체가 안 옴 = 요청 도중 background 사망
      record.phase = 'no-response';
    } else {
      record.phase = res.ok ? 'done' : 'failed';
      record.status = res.status;
      record.fetchMs = res.ms;
      record.chars = res.chars;
      record.errName = res.errName;
      record.errMessage = res.errMessage;
      if (res.bootId && record.bootIds.indexOf(res.bootId) === -1) record.bootIds.push(res.bootId);
    }
  } catch (err) {
    record.phase = 'error';
    record.totalMs = Date.now() - t0;
    record.errName = (err && err.name) || 'Unknown';
    record.errMessage = String((err && err.message) || err);
  } finally {
    if (timer) clearInterval(timer);
  }
  await putKeepRecord(record);
  looping = false;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.action === 'start-keepalive') {
    runKeepaliveTest(message.targetUrl, message.maxTokens, message.keepalive);
    sendResponse({ ok: true, accepted: true });
    return true;
  }
  if (message && message.action === 'start-loop') {
    runLoop(message.targetUrl, message.repeat, message.gapSec);
    sendResponse({ ok: true, accepted: true, href: location.href });
    return true;
  }
  if (message && message.action === 'loop-ping') {
    sendResponse({ ok: true, looping, href: location.href });
    return true;
  }
  return false;
});
