/**
 * popup.js — 컨트롤 패널
 *
 * - 설정 읽기/저장 (chrome.storage.local)
 * - 번역 버튼 클릭 → LM Studio API 호출 (popup 컨텍스트에서 직접 fetch)
 * - 번역 결과 → content script에 chrome.tabs.sendMessage 전송
 * - progress / status / done / error / undone 메시지 수신
 * - 연결 상태 체크
 */

const DEFAULT_SETTINGS = {
  lmStudioUrl: 'http://localhost:1234',
  model: 'qwen3:8b',
  batchSize: 3,
  sourceLang: 'auto',
  translationMode: 'batch',  // 'batch' | 'full'
  maxTokens: 0,              // 0 = auto-calculate
  apiTimeout: 0,             // 0 = auto-calculate
};

const CONFIG = {
  API_TIMEOUT: 120000, // 120초 (대형 모델 대응)
  API_RETRIES: 1,
  SEPARATOR: '\n---\n',
};

// ── Full mode 라인 기반 파서 ──────────────────────────────
// 입력: "0: 안녕하세요\n1: 세계\n..."
// 누락 인덱스 감지 → 누락된 인덱스 배열 반환

function parseLineTranslations(response, expectedCount) {
  // markdown 코드 블록 감지 → 추출
  let text = response.trim();
  const fenceStart = text.indexOf('```');
  if (fenceStart !== -1) {
    const fenceEnd = text.indexOf('```', fenceStart + 3);
    if (fenceEnd !== -1) {
      text = text.slice(fenceStart + 3, fenceEnd).trim();
    }
  }

  const results = new Array(expectedCount); // undefined로 초기화 = 누락
  const missing = [];

  for (const line of text.split('\n')) {
    const m = line.match(/^(\d+)\s*:\s*(.*)/);
    if (!m) continue; // 인덱스 없는 줄 무시 (설명문 등)
    const idx = parseInt(m[1], 10);
    if (idx >= 0 && idx < expectedCount) {
      results[idx] = m[2].trim();
    }
  }

  // 누락 인덱스 수집
  for (let i = 0; i < expectedCount; i++) {
    if (results[i] === undefined) {
      missing.push(i);
    }
  }

  console.log(`[LM Translate Popup] parseLineTranslations: expected ${expectedCount}, got ${expectedCount - missing.length} translations, missing: [${missing.join(', ')}]`);

  return { results, missing };
}

// DOM 요소
const $ = (sel) => document.querySelector(sel);

const btnTranslate = $('#btnTranslate');
const btnUndo = $('#btnUndo');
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
const batchSize = $('#batchSize');
const maxTokens = $('#maxTokens');
const apiTimeout = $('#apiTimeout');
const btnSave = $('#btnSave');
const errorMsg = $('#errorMsg');

let settings = { ...DEFAULT_SETTINGS };

// ── 초기화 ──────────────────────────────────────────────

console.log('[LM Translate Popup] init');
loadSettings();
checkConnection();

// ── 설정 ────────────────────────────────────────────────

function loadSettings() {
  chrome.storage.local.get('settings', (data) => {
    if (data.settings) {
      settings = { ...DEFAULT_SETTINGS, ...data.settings };
    }
    lmStudioUrl.value = settings.lmStudioUrl;
    model.value = settings.model;
    batchSize.value = settings.batchSize;
    maxTokens.value = settings.maxTokens ?? 0;
    apiTimeout.value = settings.apiTimeout ?? 0;
    sourceLang.value = settings.sourceLang || 'auto';
    translationMode.value = settings.translationMode || 'batch';
    updateBatchSizeState();
  });
}

function saveSettings() {
  settings.lmStudioUrl = lmStudioUrl.value.trim() || DEFAULT_SETTINGS.lmStudioUrl;
  settings.model = model.value.trim() || DEFAULT_SETTINGS.model;
  settings.batchSize = Math.max(1, Math.min(10, parseInt(batchSize.value) || 3));
  settings.sourceLang = sourceLang.value;
  settings.translationMode = translationMode.value;
  settings.maxTokens = parseInt(maxTokens.value) || 0;
  settings.apiTimeout = parseInt(apiTimeout.value) || 0;

  console.log('[LM Translate Popup] saveSettings:', JSON.stringify(settings));

  chrome.storage.local.set({ settings }, () => {
    if (chrome.runtime.lastError) {
      console.error('[LM Translate Popup] saveSettings FAILED:', chrome.runtime.lastError.message);
      showStatus('Settings save FAILED');
      return;
    }

    chrome.storage.local.get('settings', (data) => {
      if (data.settings) {
        console.log('[LM Translate Popup] saveSettings verified:', JSON.stringify(data.settings));
      } else {
        console.error('[LM Translate Popup] saveSettings verified: read back empty');
      }
    });

    showStatus('Settings saved');
    setTimeout(() => hideStatus(), 2000);
  });
}

// ── 연결 상태 체크 (popup에서 직접 fetch) ────────────────

async function checkConnection() {
  console.log('[LM Translate Popup] checkConnection called');
  setStatus('checking', 'LM Studio 확인 중...');

  const timeout = setTimeout(() => {
    console.error('[LM Translate Popup] checkConnection TIMEOUT');
    setStatus('disconnected', 'LM Studio 연결 실패');
  }, 10000);

  try {
    const url = settings.lmStudioUrl.replace(/\/$/, '');
    const apiUrl = `${url}/v1/models`;
    console.log('[LM Translate Popup] checkConnection fetch GET', apiUrl);

    const response = await fetch(apiUrl, { method: 'GET' });
    console.log('[LM Translate Popup] checkConnection response status:', response.status, 'ok:', response.ok);

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const data = await response.json();
    console.log('══════════════════════════════════════════════════');
    console.log('[LM Translate Popup] 🟢 ← GET /v1/models 응답');
    console.log('[LM Translate Popup] ── 응답 본문 전체 ──');
    console.log(JSON.stringify(data, null, 2));
    console.log('[LM Translate Popup] ─────────────────────');

    clearTimeout(timeout);
    setStatus('connected', `LM Studio 연결됨 (${settings.lmStudioUrl})`);

  } catch (err) {
    console.error('[LM Translate Popup] checkConnection FAILED:', err.name, err.message);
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

// ── LM Studio API 호출 (popup 컨텍스트에서 직접 fetch) ──

async function callLmStudioApi(texts, sourceLang, settings, format = 'separator') {
  const url = settings.lmStudioUrl.replace(/\/$/, '');
  const apiUrl = `${url}/v1/chat/completions`;

  const sourceLangLabel =
    sourceLang === 'auto' ? '(auto-detect)' : ` (from ${sourceLang})`;

  const isJson = format === 'json';
  const isLine = format === 'line';

  // reasoning 모델 대응: reasoning 토큰(2-5x) + 번역 토큰 여유 + 대기 시간
  const totalChars = texts.reduce((sum, t) => sum + t.length, 0);
  const autoMaxTokens = Math.max(2048, 1024 + Math.ceil(totalChars * 20)); // 약 5x
  const autoTimeout = Math.min(600000, 20000 + totalChars * 500); // 최대 10분

  // 사용자 설정: 0 또는 음수 → 자동, 양수 → 사용자 값 우선
  const maxTokens = settings.maxTokens > 0 ? settings.maxTokens : autoMaxTokens;
  const timeout = settings.apiTimeout > 0 ? settings.apiTimeout : autoTimeout;

  const body = {
    model: settings.model,
    messages: [
      {
        role: 'system',
        content: isJson
          ? `You are a professional translator. Translate the following array of text strings to Korean${sourceLangLabel}. Preserve HTML tags inside strings. Return ONLY a JSON array of translated strings — no explanations, no markdown, no code fences. Example: ["안녕하세요", "세계여보세요"]`
          : isLine
          ? `You are a professional translator. Translate the following numbered text strings to Korean${sourceLangLabel}. Preserve HTML tags inside strings. Return the translations in the EXACT same format: one line per input string, with the same index and colon prefix. If a string cannot be translated, repeat the original text. Do NOT skip any index numbers.

Format:
0: <translation of input 0>
1: <translation of input 1>
2: <translation of input 2>

Example:
0: 안녕하세요
1: 세계
2: 안녕하세요

Return exactly the same number of lines as input strings. Do NOT skip any index.`
          : `You are a professional translator. Translate the following text to Korean${sourceLangLabel}. Preserve HTML tags and formatting exactly. Output ONLY the translated text — do not add any explanations, notes, or prefixes. If the text contains HTML tags like <b>, <i>, <a>, preserve them in the translation.`,
      },
      {
        role: 'user',
        content: isJson ? JSON.stringify(texts) :
                 isLine ? texts.map((t, i) => `${i}: ${t}`).join('\n') :
                 texts.join(CONFIG.SEPARATOR),
      },
    ],
    temperature: 0.3,
    max_tokens: maxTokens,
  };

  console.log('══════════════════════════════════════════════════');
  console.log('[LM Translate Popup] 🔵 → LM Studio API 요청');
  console.log(`[LM Translate Popup] URL: ${apiUrl}`);
  console.log(`[LM Translate Popup] 모델: ${settings.model}`);
  console.log(`[LM Translate Popup] 텍스트 수: ${texts.length}개, 언어: ${sourceLang}`);
  console.log(`[LM Translate Popup] 총 문자 수: ${totalChars}, max_tokens: ${maxTokens}, timeout: ${timeout}ms`);
  console.log(`[LM Translate Popup] 전체 요청 크기: ${JSON.stringify(body).length} bytes`);
  console.log('[LM Translate Popup] ── 요청 본문 ──');
  console.log(JSON.stringify(body, null, 2));
  console.log('[LM Translate Popup] ─────────────────────');

  let lastError;

  for (let attempt = 0; attempt <= CONFIG.API_RETRIES; attempt++) {
    if (attempt > 0) {
      console.log(`[LM Translate Popup] retry attempt ${attempt}`);
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);

      console.log(`[LM Translate Popup] attempt ${attempt} fetch POST ${apiUrl}`);
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timer);

      console.log('══════════════════════════════════════════════════');
      console.log('[LM Translate Popup] 🟢 ← LM Studio API 응답');
      console.log(`[LM Translate Popup] 상태: ${response.status} (${response.ok ? 'OK' : 'FAIL'})`);

      if (!response.ok) {
        const errorBody = await response.text();
        console.log(`[LM Translate Popup] 에러 응답 크기: ${errorBody.length} bytes`);
        console.log('[LM Translate Popup] ── 에러 응답 본문 ──');
        console.log(errorBody);
        console.log('[LM Translate Popup] ─────────────────────');
        throw new Error(`HTTP ${response.status}: ${response.statusText} (에러 본문: ${errorBody.slice(0, 200)})`);
      }

      const data = await response.json();
      const responseBodyStr = JSON.stringify(data);
      console.log(`[LM Translate Popup] 응답 크기: ${responseBodyStr.length} bytes`);
      console.log('[LM Translate Popup] ── 응답 본문 전체 ──');
      console.log(responseBodyStr);
      console.log('[LM Translate Popup] ─────────────────────');

      if (data.choices && data.choices[0] && data.choices[0].message) {
        const content = data.choices[0].message.content;
        console.log('[LM Translate Popup] ── 번역 결과 ──');
        console.log(content);
        console.log('[LM Translate Popup] ─────────────────────');
        return content;
      }

      throw new Error('예상과 다른 API 응답 형식 — choices[0].message 없음');

    } catch (err) {
      const isAbort = err.name === 'AbortError';
      const isCORS = err.message.includes('CORS') || err.message.includes('NetworkError') ||
                     err.message.includes('Load failed') || err.message.includes('blocked');
      const hint = isAbort ? ' (타임아웃 — LM Studio 응답이 너무 느림)' :
                   isCORS ? ' (CORS — LM Studio 설정에서 "Allow all origins" 체크)' : '';
      console.error(`[LM Translate Popup] attempt ${attempt} FAILED:${hint}`, err.name, err.message);
      lastError = err;
      if (attempt < CONFIG.API_RETRIES) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }

  throw lastError;
}

function parseTranslations(response, expectedCount) {
  const parts = response.split(CONFIG.SEPARATOR);
  return parts.map((p, i) => {
    let text = p.trim();
    if ((text.startsWith('"') && text.endsWith('"')) ||
        (text.startsWith('\'') && text.endsWith('\''))) {
      text = text.slice(1, -1);
    }
    return text;
  });
}

function parseJsonTranslations(response, expectedCount) {
  // markdown 코드 블록 감지 → 추출
  let jsonStr = response.trim();
  const fenceStart = jsonStr.indexOf('```');
  if (fenceStart !== -1) {
    const fenceEnd = jsonStr.indexOf('```', fenceStart + 3);
    if (fenceEnd !== -1) {
      jsonStr = jsonStr.slice(fenceStart + 3, fenceEnd).trim();
    }
  }

  console.log(`[LM Translate Popup] parseJsonTranslations: expected ${expectedCount}, got JSON string length ${jsonStr.length}`);
  console.log(`[LM Translate Popup] parseJsonTranslations raw JSON:`);
  console.log(jsonStr);

  try {
    const arr = JSON.parse(jsonStr);
    console.log(`[LM Translate Popup] parseJsonTranslations: JSON OK — ${arr.length} items`);
    if (!Array.isArray(arr)) {
      console.warn('[LM Translate Popup] parseJsonTranslations: not an array, falling back to separator');
      return parseTranslations(response, expectedCount);
    }
    const result = arr.map((s) => (typeof s === 'string' ? s : String(s)));

    // ── 개수 불일치 체크 ──
    if (result.length !== expectedCount) {
      console.error(`[LM Translate Popup] parseJsonTranslations: COUNT MISMATCH — expected ${expectedCount}, got ${result.length}`);
      throw new Error(`Count mismatch: expected ${expectedCount}, got ${result.length}`);
    }

    console.log(`[LM Translate Popup] parseJsonTranslations result:`, JSON.stringify(result.slice(0, 3)));
    return result;
  } catch (err) {
    if (err.message && err.message.includes('Count mismatch')) {
      throw err; // Full mode fallback용
    }
    console.warn(`[LM Translate Popup] parseJsonTranslations: JSON parse failed (${err.message}), falling back to separator`);
    return parseTranslations(response, expectedCount);
  }
}

// ── 번역 ────────────────────────────────────────────────

btnTranslate.addEventListener('click', async () => {
  if (btnTranslate.disabled) return;

  settings.sourceLang = sourceLang.value;

  btnTranslate.disabled = true;
  btnTranslate.textContent = 'Translating...';
  btnUndo.style.display = 'none';
  progressContainer.classList.add('visible');
  progressFill.style.width = '0%';
  progressText.textContent = '0%';
  hideError();

  chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
    console.log('══════════════════════════════════════════════════');
    console.log('[LM Translate Popup] ⬇️ 번역 버튼 클릭 — 파이프라인 시작');
    console.log(`[LM Translate Popup] tabId: ${tabs[0]?.id}, url: ${tabs[0]?.url}`);
    console.log('══════════════════════════════════════════════════');

    if (!tabs[0]) {
      btnTranslate.disabled = false;
      btnTranslate.textContent = 'Translate to Korean';
      progressContainer.classList.remove('visible');
      showError('활성 탭을 찾을 수 없습니다.');
      return;
    }

    try {
      // 1. content script에 텍스트 추출 요청
      console.log('[LM Translate Popup] → content script에 extract-nodes 요청');
      const nodes = await chrome.tabs.sendMessage(tabs[0].id, { action: 'extract-nodes' });
      console.log(`[LM Translate Popup] ← content script 응답: ${nodes?.length || 0}개 노드`);

      if (!nodes || nodes.length === 0) {
        btnTranslate.disabled = false;
        btnTranslate.textContent = 'Translate to Korean';
        progressContainer.classList.remove('visible');
        showError('번역할 텍스트가 없습니다.');
        return;
      }

      // 2. 언어 감지
      const detectedLang = detectLanguage(nodes[0].text);
      const effectiveLang = settings.sourceLang === 'auto' ? detectedLang : settings.sourceLang;
      console.log(`[LM Translate Popup] detected lang: ${detectedLang}, using: ${effectiveLang}, mode: ${settings.translationMode}`);

      // 3. 번역 모드별 분기
      const allTranslations = [];

      if (settings.translationMode === 'full') {
        // ── Full 모드: 전체 텍스트를 라인 기반으로 한 번에 요청 (문맥 유지) ──
        console.log(`[LM Translate Popup] Full mode (line): all ${nodes.length} texts in one request`);
        progressText.textContent = 'Full mode — 번역 중...';

        const allTexts = nodes.map((n) => n.text);
        const rawResponse = await callLmStudioApi(allTexts, effectiveLang, settings, 'line');
        console.log('[LM Translate Popup] Full mode RAW LLM RESPONSE:', rawResponse);
        const { results, missing } = parseLineTranslations(rawResponse, nodes.length);

        if (missing.length > 0) {
          console.warn(`[LM Translate Popup] Full mode: ${missing.length} missing translations [${missing.join(', ')}] — falling back to batch mode`);
          progressText.textContent = 'Full mode 누락 감지 → Batch mode로 전환';
          settings.translationMode = 'batch';
          // allTranslations 비우고 nodes를 그대로 사용해서 아래 배치 로직이 실행되도록
        } else {
          // 누락 없음 — 그대로 진행
          console.log(`[LM Translate Popup] Full mode: all ${nodes.length} translations OK`);

          nodes.forEach((node, i) => {
            allTranslations.push({
              id: node.id,
              translation: results[i] || node.text,
            });
          });

          progressFill.style.width = '100%';
          progressText.textContent = '100% — 전체 번역 완료';
        }
        // else: settings.translationMode === 'batch'로 변경됨 → 아래 else 블록 실행

      } else {
        // ── Batch 모드: 배치 단위로 분할 (빠르지만 배치 간 문맥 끊김) ──
        const batches = [];
        for (let i = 0; i < nodes.length; i += settings.batchSize) {
          batches.push(nodes.slice(i, i + settings.batchSize));
        }

        console.log(`[LM Translate Popup] Batch mode: ${batches.length} batches (size=${settings.batchSize})`);

        for (let i = 0; i < batches.length; i++) {
          const batch = batches[i];
          const batchTexts = batch.map((n) => n.text);

          console.log(`[LM Translate Popup] translating batch ${i+1}/${batches.length}: ${batchTexts.length} texts`);

          const translations = await callLmStudioApi(batchTexts, effectiveLang, settings);
          const parsed = parseTranslations(translations, batch.length);

          console.log(`[LM Translate Popup] batch ${i+1} result:`, translations);

          batch.forEach((node, j) => {
            allTranslations.push({
              id: node.id,
              translation: parsed[j] || node.text,
            });
          });

          // 진행률 보고
          const completed = Math.min((i + 1) * settings.batchSize, nodes.length);
          const pct = Math.round((completed / nodes.length) * 100);
          progressFill.style.width = `${pct}%`;
          progressText.textContent = `${pct}% — ${i+1}/${batches.length} 배치 완료`;

          chrome.tabs.sendMessage(tabs[0].id, {
            action: 'progress',
            current: completed,
            total: nodes.length,
            segment: `${i+1}/${batches.length} 배치 완료`,
          });
        }
      }

      // 5. 번역 결과 주입
      console.log('══════════════════════════════════════════════════');
      console.log(`[LM Translate Popup] → content script에 inject-translations 전송 (${allTranslations.length}개)`);
      chrome.tabs.sendMessage(tabs[0].id, {
        action: 'inject-translations',
        translations: allTranslations,
      });

      // 6. 완료 보고
      console.log('══════════════════════════════════════════════════');
      console.log('[LM Translate Popup] ✅ 번역 파이프라인 완료');
      console.log('══════════════════════════════════════════════════');
      progressContainer.classList.remove('visible');
      btnTranslate.textContent = 'Translate to Korean';
      btnUndo.style.display = '';
      showStatus(`번역 완료 (${nodes.length}개 세그먼트)`);
      setTimeout(() => hideStatus(), 3000);

    } catch (err) {
      const isAbort = err.name === 'AbortError';
      const hint = isAbort ?
        ' (LM Studio 응답이 120초 초과 — 모델이 크거나 RAM이 부족할 수 있음)' : '';
      console.log('══════════════════════════════════════════════════');
      console.error('[LM Translate Popup] ❌ 번역 파이프라인 실패:', err.name, err.message + hint);
      console.log('══════════════════════════════════════════════════');
      btnTranslate.disabled = false;
      btnTranslate.textContent = 'Translate to Korean';
      progressContainer.classList.remove('visible');
      showError(`번역 실패: ${err.message}${hint}`);
    }
  });
});

// ── 언어 감지 (popup에서 추출된 텍스트로) ────────────────

function detectLanguage(text) {
  if (!text || text.length < 10) return 'en';

  const koRatio = countUnicodeRange(text, 0xAC00, 0xD7A3) / text.length;
  const jaKanaRatio = (countUnicodeRange(text, 0x3040, 0x309F) +
                       countUnicodeRange(text, 0x30A0, 0x30FF)) / text.length;
  const cjkRatio = (countUnicodeRange(text, 0x4E00, 0x9FFF) +
                    countUnicodeRange(text, 0x3400, 0x4DBF)) / text.length;
  const cyrillicRatio = countUnicodeRange(text, 0x0400, 0x04FF) / text.length;
  const latinRatio = countLatinLetters(text) / countAllLetters(text);

  if (koRatio > 0.15) return 'ko';
  if (jaKanaRatio > 0.1) return 'ja';
  if (cjkRatio > 0.2 && jaKanaRatio < 0.05) return 'zh';
  if (cyrillicRatio > 0.1) return 'ru';
  if (latinRatio > 0.5) return 'en';

  return 'en';
}

function countUnicodeRange(text, start, end) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= start && code <= end) count++;
  }
  return count;
}

function countLatinLetters(text) {
  return (text.match(/[a-zA-Z]/g) || []).length;
}

function countAllLetters(text) {
  return (text.match(/[a-zA-ZÀ-ſЀ-ӿ぀-ヿ一-鿿가-힣]/g) || []).length;
}

// ── 메시지 수신 (content script → popup) ────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log(`[LM Translate Popup] onMessage:`, JSON.stringify(message));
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
      btnTranslate.disabled = false;
      btnTranslate.textContent = 'Translate to Korean';
      btnUndo.style.display = '';
      progressContainer.classList.remove('visible');
      showStatus(`번역 완료 (${message.segments}개 세그먼트)`);
      setTimeout(() => hideStatus(), 3000);
      break;

    case 'error':
      btnTranslate.disabled = false;
      btnTranslate.textContent = 'Translate to Korean';
      btnUndo.style.display = 'none';
      progressContainer.classList.remove('visible');
      showError(message.message);
      break;

    case 'undone':
      btnTranslate.disabled = false;
      btnTranslate.textContent = 'Translate to Korean';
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
  updateBatchSizeState();
});

function updateBatchSizeState() {
  const disabled = settings.translationMode === 'full';
  batchSize.disabled = disabled;
  batchSize.parentElement.style.opacity = disabled ? '0.4' : '1';
}
