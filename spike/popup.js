// 팝업은 표시용. 결과는 storage에서 직접 읽는다 —
// background에 메시지를 보내면 깨어나므로 수명 측정이 오염된다.
// 유일하게 메시지를 보내는 건 '프로브 실행' 버튼뿐.

const BOOTS_KEY = 'spikeBoots';
const PROBES_KEY = 'spikeProbes';
const LONG_KEY = 'spikeLongPosts';
const LOOP_KEY = 'spikeLoop';
const KEEP_KEY = 'spikeKeep';
const CONFIG_KEY = 'spikeConfig';

const $target = document.getElementById('target');
const $repeat = document.getElementById('repeat');
const $verdict = document.getElementById('verdict');
const $probes = document.getElementById('probes');
const $long = document.getElementById('long');
const $loop = document.getElementById('loop');
const $loopRepeat = document.getElementById('loopRepeat');
const $loopGap = document.getElementById('loopGap');
const $keep = document.getElementById('keep');
const $keepTokens = document.getElementById('keepTokens');
const $boots = document.getElementById('boots');

function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtDur(ms) {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}초`;
  return `${Math.floor(s / 60)}분 ${s % 60}초`;
}

function renderVerdict(record) {
  if (!record) {
    $verdict.className = '';
    $verdict.innerHTML = '<div class="empty">아직 프로브 결과 없음</div>';
    return;
  }
  $verdict.className = `verdict v-${record.verdict}`;
  $verdict.innerHTML = `
    <div class="tag">${record.verdict}</div>
    <div class="detail"></div>
  `;
  $verdict.querySelector('.detail').textContent = record.detail;
}

function renderProbes(records) {
  if (!records.length) {
    $probes.innerHTML = '<div class="empty">없음</div>';
    return;
  }
  const latest = records[records.length - 1];
  const rows = latest.probes.map((p) => `
    <tr>
      <td>${p.name}</td>
      <td class="${p.ok ? 'ok' : 'bad'}">${p.ok ? `OK ${p.status}` : 'FAIL'}</td>
      <td>${fmtDur(p.ms)}</td>
    </tr>
    ${p.ok ? '' : `<tr><td colspan="3" class="mono">${p.errName}: ${p.errMessage}</td></tr>`}
  `).join('');
  $probes.innerHTML = `
    <table>
      <tr><th>프로브</th><th>결과</th><th>소요</th></tr>
      ${rows}
    </table>
    <div class="empty">${fmtTime(latest.at)} 실행 · 총 ${records.length}회 기록</div>
  `;
}

// 고아 판정. 두 증거 중 하나면 사망이다:
//   ① 그 요청을 시작한 부팅의 하트비트가 멎었다 (틱 간격 5초 → 15초면 확실)
//   ② 그 요청 이후에 새 부팅이 찍혔다
// ①이 주 증거다. 팝업은 background를 깨우지 않도록 만들었으므로 ②만 보면
// '아무도 안 깨운 채 죽어있는' 요청이 영원히 '진행 중'으로 보인다.
const STALE_MS = 15000;

function longStatus(record, boots, now) {
  if (record.phase === 'done') return { label: `OK ${record.status}`, cls: 'ok' };
  if (record.phase === 'failed') return { label: 'FAIL', cls: 'bad' };
  const at = now || Date.now();
  const owner = boots.filter((b) => b.bootId === record.bootId)[0];
  const heartbeatStopped = owner && (at - owner.lastTick) > STALE_MS;
  const rebooted = boots.some((b) => b.bootAt > record.at);
  return (heartbeatStopped || rebooted)
    ? { label: '중단됨 (background 사망)', cls: 'bad' }
    : { label: '진행 중', cls: '' };
}

function renderLong(records, boots) {
  if (!records.length) {
    $long.innerHTML = '<div class="empty">없음</div>';
    return;
  }
  const now = Date.now();
  const rows = records.slice().reverse().slice(0, 12).map((r) => {
    const st = longStatus(r, boots, now);
    const detail = r.phase === 'failed'
      ? `<tr><td colspan="4" class="mono">${r.errName}: ${r.errMessage}</td></tr>`
      : '';
    return `<tr>
      <td>${fmtTime(r.at)}</td>
      <td>${r.seq || '-'}</td>
      <td class="${st.cls}">${st.label}</td>
      <td>${r.ms != null ? fmtDur(r.ms) : '-'}</td>
    </tr>${detail}`;
  }).join('');

  const done = records.filter((r) => r.phase === 'done');
  const killed = records.filter((r) => longStatus(r, boots, now).label.startsWith('중단'));
  const times = done.map((r) => r.ms);
  const summary = done.length
    ? `완주 ${done.length}건 · 최단 ${fmtDur(Math.min(...times))} · 최장 ${fmtDur(Math.max(...times))}`
    : '완주 0건';
  const verdict = killed.length
    ? `<div class="bad">⚠ 요청 도중 background 사망 ${killed.length}건 — 세션을 그보다 잘게 쪼개야 함</div>`
    : (done.length ? '<div class="ok">✓ 도중 사망 없음</div>' : '');
  const model = records[records.length - 1].model;

  $long.innerHTML = `
    <table>
      <tr><th>시각</th><th>순번</th><th>결과</th><th>소요</th></tr>
      ${rows}
    </table>
    ${verdict}
    <div class="empty">${summary}</div>
    <div class="empty mono">model: ${model || '(자동탐지 실패)'}</div>
  `;
}

// keepalive 실험 판정. 여기서도 'PASS-UNTESTED'와 같은 함정을 막아야 한다 —
// 요청이 유휴 수명(25~30초)보다 짧게 끝나버리면 아무것도 시험되지 않은 것이다.
const KEEP_MIN_MS = 35000;

function keepVerdict(record) {
  if (!record) return null;
  if (record.phase === 'started') return { code: 'RUNNING', text: '진행 중…', cls: '' };
  if (record.phase === 'no-response' || record.phase === 'error') {
    return { code: 'DIED', text: '요청 도중 background 사망 (응답 없음)', cls: 'bad' };
  }
  if (record.phase === 'failed') {
    return { code: 'FAILED', text: `서버 실패 (${record.status || record.errName || '?'})`, cls: 'bad' };
  }
  const ms = record.totalMs || 0;
  if (ms < KEEP_MIN_MS) {
    return {
      code: 'TOO-SHORT',
      text: `완주했지만 ${Math.round(ms / 1000)}초로 너무 짧다 — 유휴 수명(25~30초)을 못 넘겨 시험이 안 됨. max_tokens를 올려 다시`,
      cls: 'bad',
    };
  }
  const boots = (record.bootIds || []).length;
  if (boots <= 1) {
    return {
      code: 'ALIVE',
      text: `${Math.round(ms / 1000)}초짜리 요청이 완주 · background 부팅 1개 — 죽지 않았다`,
      cls: 'ok',
    };
  }
  return {
    code: 'MULTI-BOOT',
    text: `완주했으나 부팅이 ${boots}개 관측됨 — 도중에 죽었다 살아난 것`,
    cls: 'bad',
  };
}

// 활성 탭 탐색. iOS Safari에서 currentWindow 필터가 비는 경우가 보고되므로
// 조건을 단계적으로 완화하며 찾는다. 첫 시도만 하고 포기하면
// content script가 멀쩡히 있어도 '없음'으로 오진한다.
async function resolveActiveTab() {
  const queries = [
    { active: true, currentWindow: true },
    { active: true, lastFocusedWindow: true },
    { active: true },
    {},
  ];
  for (let i = 0; i < queries.length; i += 1) {
    try {
      const tabs = await chrome.tabs.query(queries[i]);
      if (tabs && tabs.length) return { tab: tabs[0], via: JSON.stringify(queries[i]) };
    } catch (err) {
      // 다음 조건으로
    }
  }
  return { tab: null, via: null };
}

// 어느 층에서 끊기는지 사람이 읽을 수 있게 되돌려준다.
// 층: ① 탭을 못 찾음 ② 탭은 있는데 content script 무응답 ③ 정상
async function diagnose() {
  const { tab, via } = await resolveActiveTab();
  if (!tab) {
    return {
      level: 'tab',
      message: '활성 탭을 못 찾음 — chrome.tabs.query가 전부 빈 결과',
    };
  }
  let ping = null;
  let sendErr = null;
  try {
    // Safari는 content script 없는 탭에도 reject 대신 undefined로 resolve한다
    // (CLAUDE.md "Safari 특유의 이슈"). 그래서 예외가 아니라 응답 유무로 판별.
    ping = await chrome.tabs.sendMessage(tab.id, { action: 'loop-ping' });
  } catch (err) {
    sendErr = (err && err.message) || String(err);
  }
  if (!ping) {
    return {
      level: 'content',
      tabId: tab.id, via, url: tab.url || '(url 권한 없음)', sendErr,
      message: 'content script 무응답 — 확장 재설치 후 그 탭을 새로고침했는지, '
        + '그리고 iOS 설정에서 이 사이트 접근이 "허용"인지 확인',
    };
  }
  return {
    level: 'ok',
    tabId: tab.id, via, url: ping.href, looping: ping.looping,
    message: ping.looping ? 'content script 정상 · 루프 진행 중' : 'content script 정상 · 대기 중',
  };
}

function renderDiag(d) {
  const cls = d.level === 'ok' ? 'ok' : 'bad';
  const lines = [
    `<div class="${cls}">${d.message}</div>`,
    d.url ? `<div class="empty mono">url: ${d.url}</div>` : '',
    d.via ? `<div class="empty mono">query: ${d.via} · tabId: ${d.tabId}</div>` : '',
    d.sendErr ? `<div class="empty mono">sendMessage err: ${d.sendErr}</div>` : '',
  ];
  document.getElementById('diagOut').innerHTML = lines.join('');
}

// 루프 판정. 핵심 숫자는 '서로 다른 bgBootId 개수' —
// 루프가 도는 동안 background가 몇 번 죽고 다시 태어났는지의 직접 증거다.
// 그 값이 2 이상인데 전 회차가 완주했다면, 제안 구조가 성립한다는 뜻.
function summarizeLoop(records) {
  if (!records.length) return null;
  const runId = records[records.length - 1].runId;
  const run = records.filter((r) => r.runId === runId);
  const total = Number(String(run[0].seq || '/0').split('/')[1]) || run.length;

  const done = run.filter((r) => r.phase === 'done');
  const wakeFailed = run.filter((r) => r.phase === 'no-response' || r.phase === 'error');
  const fetchFailed = run.filter((r) => r.phase === 'failed');
  const bootIds = [];
  run.forEach((r) => {
    if (r.bgBootId && bootIds.indexOf(r.bgBootId) === -1) bootIds.push(r.bgBootId);
  });
  const overheads = done.map((r) => r.overheadMs).filter((n) => typeof n === 'number');
  const avgOverhead = overheads.length
    ? Math.round(overheads.reduce((a, b) => a + b, 0) / overheads.length)
    : null;

  // 부팅이 1개뿐이면 background가 한 번도 안 죽은 것 —
  // '죽은 background를 깨울 수 있는가'라는 원래 질문은 시험조차 안 됐다.
  // 이걸 PASS로 부르면 검증되지 않은 걸 검증된 것으로 오독하게 된다.
  let verdict;
  if (wakeFailed.length) verdict = 'WAKE-FAIL';
  else if (done.length === total) verdict = bootIds.length >= 2 ? 'PASS' : 'PASS-UNTESTED';
  else if (done.length < total && run.length === total) verdict = 'PARTIAL';
  else verdict = 'RUNNING';

  return {
    verdict, total, doneCount: done.length,
    wakeFailedCount: wakeFailed.length,
    fetchFailedCount: fetchFailed.length,
    bootCount: bootIds.length,
    avgOverhead, run,
  };
}

function renderKeep(records) {
  if (!records.length) {
    $keep.innerHTML = '<div class="empty">없음</div>';
    return;
  }
  const rows = records.slice().reverse().slice(0, 6).map((r) => {
    const v = keepVerdict(r);
    return `<tr>
      <td>${fmtTime(r.at)}</td>
      <td>${r.keepalive ? 'ON' : 'OFF'}</td>
      <td class="${v.cls}">${v.code}</td>
      <td>${r.totalMs != null ? fmtDur(r.totalMs) : '-'}</td>
      <td>${r.pings || 0}</td>
      <td class="mono">${(r.bootIds || []).length}</td>
    </tr>`;
  }).join('');

  const latest = records[records.length - 1];
  const v = keepVerdict(latest);
  // 두 조건을 나란히 놓아야 결론이 선다: OFF에서 죽고 ON에서 살아야 인과가 확정된다.
  const off = records.filter((r) => !r.keepalive).slice(-1)[0];
  const on = records.filter((r) => r.keepalive).slice(-1)[0];
  const offV = keepVerdict(off);
  const onV = keepVerdict(on);
  let conclusion = '<div class="empty">두 조건(끔/켬)을 모두 돌려야 결론이 난다</div>';
  if (offV && onV) {
    if (offV.code === 'DIED' && onV.code === 'ALIVE') {
      conclusion = '<div class="ok">✓ 가설 성립 — keepalive 없으면 죽고, 있으면 산다. 긴 요청도 버틸 수 있다</div>';
    } else if (offV.code === 'ALIVE' && onV.code === 'ALIVE') {
      conclusion = '<div class="empty">둘 다 살아남음 — 요청이 유휴 수명 안에 끝났거나 fetch 자체가 타이머를 리셋한다. max_tokens를 더 올려 재시도</div>';
    } else if (onV.code === 'DIED') {
      conclusion = '<div class="bad">⚠ keepalive를 켜도 죽는다 — 핑으로는 못 살린다. 요청을 25초 안으로 쪼개는 제약이 확정</div>';
    }
  }

  $keep.innerHTML = `
    <table>
      <tr><th>시각</th><th>keep</th><th>판정</th><th>소요</th><th>핑</th><th>부팅</th></tr>
      ${rows}
    </table>
    <div class="${v.cls}">${v.text}</div>
    ${conclusion}
  `;
}

function renderLoop(records) {
  const s = summarizeLoop(records);
  if (!s) {
    $loop.innerHTML = '<div class="empty">없음</div>';
    return;
  }
  const rows = s.run.slice().reverse().slice(0, 12).map((r) => {
    const cls = r.phase === 'done' ? 'ok' : (r.phase === 'started' ? '' : 'bad');
    const label = r.phase === 'done' ? `OK ${r.status}`
      : r.phase === 'started' ? '진행 중'
      : r.phase === 'no-response' ? '응답 없음 (깨우기 실패)'
      : r.phase === 'failed' ? 'FAIL' : '에러';
    return `<tr>
      <td>${r.seq}</td>
      <td class="${cls}">${label}</td>
      <td>${r.fetchMs != null ? fmtDur(r.fetchMs) : '-'}</td>
      <td>${r.overheadMs != null ? `+${r.overheadMs}ms` : '-'}</td>
      <td class="mono">${r.bgBootId ? String(r.bgBootId).slice(-5) : '-'}</td>
    </tr>`;
  }).join('');

  const banner = {
    PASS: `<div class="ok">✓ ${s.total}회 전부 완주 · background가 ${s.bootCount - 1}번 죽었다 살아났는데도 루프가 이어졌다 — 가정 검증됨</div>`,
    'PASS-UNTESTED': `<div class="bad">△ ${s.total}회 전부 완주했지만 <b>background가 한 번도 안 죽었다</b>(부팅 1개). `
      + '메시지가 유휴 타이머를 계속 리셋한 것 — 좋은 소식이지만, "죽은 background를 깨울 수 있는가"는 시험조차 안 됐다. '
      + '공백을 60초로 주고 다시 돌릴 것</div>',
    'WAKE-FAIL': `<div class="bad">⚠ 깨우기 실패 ${s.wakeFailedCount}건 — content script가 background를 못 깨웠다. 제안 구조 성립 안 함</div>`,
    PARTIAL: `<div class="bad">⚠ ${s.doneCount}/${s.total}만 완주 (fetch 실패 ${s.fetchFailedCount}건)</div>`,
    RUNNING: '<div class="empty">진행 중…</div>',
  }[s.verdict];

  $loop.innerHTML = `
    <table>
      <tr><th>순번</th><th>결과</th><th>fetch</th><th>오버헤드</th><th>bootId</th></tr>
      ${rows}
    </table>
    ${banner}
    <div class="empty">서로 다른 background 부팅 ${s.bootCount}개 · 평균 깨우기 오버헤드 ${s.avgOverhead != null ? s.avgOverhead + 'ms' : '-'}</div>
  `;
}

function renderBoots(boots) {
  if (!boots.length) {
    $boots.innerHTML = '<div class="empty">없음</div>';
    return;
  }
  // 마지막 부팅은 아직 살아있을 수 있으므로 '진행 중'으로 표시.
  const rows = boots.slice().reverse().slice(0, 12).map((b, i) => {
    const lived = b.lastTick - b.bootAt;
    const isLast = i === 0;
    return `<tr>
      <td>${fmtTime(b.bootAt)}</td>
      <td>${fmtDur(lived)}${isLast ? ' <span class="empty">(진행 중일 수 있음)</span>' : ''}</td>
      <td>${b.ticks}</td>
    </tr>`;
  }).join('');
  const dead = boots.slice(0, -1);
  const ua = boots[boots.length - 1].ua || '(기록 없음)';
  const summary = dead.length
    ? `죽은 부팅 ${dead.length}회 · 최단 ${fmtDur(Math.min(...dead.map((b) => b.lastTick - b.bootAt)))} · 최장 ${fmtDur(Math.max(...dead.map((b) => b.lastTick - b.bootAt)))}`
    : '아직 죽은 부팅 없음 (팝업을 닫고 한참 뒤 다시 열어볼 것)';
  $boots.innerHTML = `
    <table>
      <tr><th>기동 시각</th><th>생존</th><th>틱</th></tr>
      ${rows}
    </table>
    <div class="empty">${summary}</div>
    <div class="empty mono">${ua}</div>
  `;
}

async function refresh() {
  const got = await chrome.storage.local.get([BOOTS_KEY, PROBES_KEY, LONG_KEY, LOOP_KEY, KEEP_KEY, CONFIG_KEY]);
  const boots = Array.isArray(got[BOOTS_KEY]) ? got[BOOTS_KEY] : [];
  const probes = Array.isArray(got[PROBES_KEY]) ? got[PROBES_KEY] : [];
  const longs = Array.isArray(got[LONG_KEY]) ? got[LONG_KEY] : [];
  const loops = Array.isArray(got[LOOP_KEY]) ? got[LOOP_KEY] : [];
  const keeps = Array.isArray(got[KEEP_KEY]) ? got[KEEP_KEY] : [];
  const config = got[CONFIG_KEY] || {};
  if (config.targetUrl && !$target.value) $target.value = config.targetUrl;
  renderVerdict(probes[probes.length - 1]);
  renderProbes(probes);
  renderKeep(keeps);
  renderLoop(loops);
  renderLong(longs, boots);
  renderBoots(boots);
}

document.getElementById('run').addEventListener('click', async () => {
  const targetUrl = $target.value.trim();
  if (!targetUrl) { $target.focus(); return; }
  await chrome.storage.local.set({ [CONFIG_KEY]: { targetUrl } });
  const btn = document.getElementById('run');
  btn.disabled = true;
  btn.textContent = '실행 중…';
  try {
    await chrome.runtime.sendMessage({ action: 'run-probes', targetUrl });
  } catch (err) {
    // background가 응답 못 해도 결과는 storage에 남을 수 있으니 무시하고 새로고침
  }
  btn.disabled = false;
  btn.textContent = '프로브 실행';
  await refresh();
});

document.getElementById('runLong').addEventListener('click', async () => {
  const targetUrl = $target.value.trim();
  if (!targetUrl) { $target.focus(); return; }
  await chrome.storage.local.set({ [CONFIG_KEY]: { targetUrl } });
  try {
    // background는 즉시 응답하고 시리즈를 계속 돈다. 팝업을 닫아도 이어진다.
    await chrome.runtime.sendMessage({
      action: 'run-long-post',
      targetUrl,
      repeat: $repeat.value,
    });
  } catch (err) {
    // 무시 — 결과는 storage로 확인한다
  }
  await refresh();
});

document.getElementById('runLoop').addEventListener('click', async () => {
  const targetUrl = $target.value.trim();
  if (!targetUrl) { $target.focus(); return; }
  await chrome.storage.local.set({ [CONFIG_KEY]: { targetUrl } });
  const btn = document.getElementById('runLoop');

  // 먼저 진단해서 어느 층에서 끊기는지 확정한 뒤에 보낸다.
  // 실패 사유를 버튼 문구로 스쳐 지나가게 두면 원인을 못 좁힌다.
  const d = await diagnose();
  renderDiag(d);
  if (d.level !== 'ok') {
    btn.textContent = '진단 결과 확인';
    setTimeout(() => { btn.textContent = 'content 루프 실행'; }, 2500);
    return;
  }

  try {
    const res = await chrome.tabs.sendMessage(d.tabId, {
      action: 'start-loop',
      targetUrl,
      repeat: $loopRepeat.value,
      gapSec: $loopGap.value,
    });
    btn.textContent = res ? '시작됨 — 팝업 닫기' : '시작 실패 (무응답)';
  } catch (err) {
    btn.textContent = '실패: ' + ((err && err.message) || err);
  }
  setTimeout(() => { btn.textContent = 'content 루프 실행'; }, 2500);
  await refresh();
});

async function startKeepTest(keepalive, btn) {
  const targetUrl = $target.value.trim();
  if (!targetUrl) { $target.focus(); return; }
  await chrome.storage.local.set({ [CONFIG_KEY]: { targetUrl } });
  const label = btn.textContent;
  const d = await diagnose();
  renderDiag(d);
  if (d.level !== 'ok') {
    btn.textContent = '진단 결과 확인';
    setTimeout(() => { btn.textContent = label; }, 2500);
    return;
  }
  try {
    const res = await chrome.tabs.sendMessage(d.tabId, {
      action: 'start-keepalive',
      targetUrl,
      maxTokens: $keepTokens.value,
      keepalive,
    });
    btn.textContent = res ? '시작됨 — 팝업 닫기' : '시작 실패 (무응답)';
  } catch (err) {
    btn.textContent = '실패: ' + ((err && err.message) || err);
  }
  setTimeout(() => { btn.textContent = label; }, 2500);
  await refresh();
}

document.getElementById('runKeepOff').addEventListener('click', (e) => startKeepTest(false, e.currentTarget));
document.getElementById('runKeepOn').addEventListener('click', (e) => startKeepTest(true, e.currentTarget));

document.getElementById('diag').addEventListener('click', async () => {
  renderDiag(await diagnose());
});

document.getElementById('refresh').addEventListener('click', refresh);

refresh();
