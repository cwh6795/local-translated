# 문맥 주입(문서 전역 컨텍스트) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 번역 세션당 1회 조립한 문서 전역 컨텍스트(메타데이터 + LLM 브리프)를 모든 번역 요청의 시스템 프롬프트에 주입해 용어·톤 일관성과 글 종류 오해를 해소한다.

**Architecture:** Safari Web Extension(MV2)의 persistent background page(`background.js`)가 번역 오케스트레이션을 담당한다. `filterUnits` 후에 신규 `buildContextBlock`이 `chrome.tabs.get` 메타데이터 층 + LLM 브리프 층(fail-open)을 조립하고, 그 결과 문자열이 `translateItems → callLMStudioApi`로 스레딩되어 신규 추출 순수 함수 `buildSystemPrompt`가 시스템 프롬프트에 삽입한다. 스펙: `docs/superpowers/specs/2026-07-19-context-injection-design.md`.

**Tech Stack:** Vanilla JS (브라우저 확장), 테스트는 macOS 내장 JavaScriptCore(`osascript -l JavaScript`) — **이 머신에 node 없음**.

## Global Constraints

- **프롬프트 불변식**: 번역 시스템 프롬프트의 포맷 규칙 단락과 `CRITICAL: You MUST return exactly ${N} lines...` 재강조는 **문구·위치(맨 끝) 모두 불변**. 컨텍스트 블록은 스타일·마커 단락 뒤, `Return the translations in the EXACT same format` 단락 앞에만 삽입.
- **off 시 무회귀**: `contextBlock`이 `null`이면 시스템 프롬프트는 현재 코드와 **문자열 완전 일치** (테스트로 박제).
- **fail-open**: 브리프 생성의 타임아웃·HTTP 에러·파싱 불가·800자 초과는 브리프 층 생략(메타데이터만)으로 강등. 단 **사용자 취소는 삼키지 않고 전파** — 판별 조건은 정확히 `err.name === 'AbortError' && session.cancelled`.
- **고정 파라미터**: 글로서리 최대 15개, 브리프 캡 800자(초과 시 절단 아닌 통째 폐기), 샘플 예산 1500자, 브리프 요청 `temperature: 0`·`reasoning_effort: 'none'`·타임아웃 `settings.apiTimeout > 0 ? settings.apiTimeout : 30000`.
- **JSC 하니스 제약**: 테스트가 소스에서 텍스트로 함수를 추출하므로 새 함수는 전부 **최상위 `function` 선언 + 닫는 중괄호가 컬럼 0**이어야 함.
- **테스트 실행**: repo 루트에서 `osascript -l JavaScript test/background-logic.test.js` (전체 확인은 세 파일 모두: `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js && osascript -l JavaScript test/background-logic.test.js`).
- **커밋 컨벤션**: `<Verb>: <영어 요약>` 제목 + 한국어 불릿 본문 + `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`.
- **설정 키**: `contextEnabled` (기본 `true`). `settings.contextEnabled === false`일 때만 기능 전체 무효.

## 파일 구조

| 파일 | 이번 변경 |
|---|---|
| `background.js` | 순수 함수 5개 신규(`stripMarkers`, `buildBriefSample`, `parseBrief`, `composeContextBlock`, `buildSystemPrompt`) + async `buildContextBlock` + `handleStartTranslate`/`translateItems`/`callLMStudioApi` 배선 + 기본 설정 2곳에 `contextEnabled: true` |
| `popup/popup.html`, `popup/popup.js` | `contextEnabled` 체크박스 + 로드/저장 |
| `test/background-logic.test.js` | 신규 테스트 17개 (30 → 47) |
| `CLAUDE.md`, `ARCHITECTURE.md` | 파이프라인·설정 스키마·프롬프트 설계·dedup 노트·테스트 개수 갱신 |

---

### Task 1: 컨텍스트 순수 함수 4개 (stripMarkers / buildBriefSample / parseBrief / composeContextBlock)

**Files:**
- Modify: `background.js` (`fanOutTranslations` 함수 뒤, `// ── 단위 패킹` 섹션 앞에 새 섹션 추가)
- Test: `test/background-logic.test.js`

**Interfaces:**
- Consumes: 없음 (전부 자립 순수 함수. `buildBriefSample`은 같은 Task의 `stripMarkers` 사용)
- Produces:
  - `stripMarkers(text) → string` — 마커 토큰(`<a0>`, `</a0>`, `<code1/>`, `<faceplate-timeago2/>`) 제거. content.js의 동명 함수와 동일 구현(의도적 중복 — `countUnicodeRange` 전례)
  - `buildBriefSample(units) → string` — `units[].text`의 마커 벗긴 평문을 앞에서부터 누적 1500자 도달까지 `\n` 연결. 빈 평문 유닛은 건너뜀. 유닛이 없으면 `''`
  - `parseBrief(rawResponse) → string | null` — Genre/Tone 라인 필수, `- term = 역어` 글로서리 라인 최대 15개로 재조립. 코드펜스 제거. 재조립 결과 800자 초과 또는 Genre/Tone 부재 → `null`
  - `composeContextBlock(meta, brief) → string | null` — `meta = {title, host} | null`, `brief = string | null`. 층이 하나도 없으면 `null`

- [ ] **Step 1: 실패하는 테스트 11개 작성**

`test/background-logic.test.js`의 마지막 `test(...)` 블록 뒤(러너 실행부 앞)에 추가:

```js
// ── 문맥 주입: 순수 함수 ─────────────────────────────────

test('stripMarkers(bg): pair/void/하이픈 마커 제거, 평문 유지', () => {
  const { stripMarkers } = load(['stripMarkers']);
  assert.strictEqual(stripMarkers('<a0>Hello</a0> <code1/> world'), 'Hello  world');
  assert.strictEqual(stripMarkers('<faceplate-timeago0><time1>1 month ago</time1></faceplate-timeago0>'), '1 month ago');
  assert.strictEqual(stripMarkers('plain text < 5 > 3'), 'plain text < 5 > 3');
});

test('buildBriefSample: 마커 벗긴 평문을 개행 연결', () => {
  const { stripMarkers, buildBriefSample } = load(['stripMarkers', 'buildBriefSample']);
  const units = [
    { id: 'u1', text: '<a0>Docker</a0> is a container platform.' },
    { id: 'u2', text: 'It ships images.' },
  ];
  assert.strictEqual(buildBriefSample(units), 'Docker is a container platform.\nIt ships images.');
});

test('buildBriefSample: 1500자 도달 시 중단, 빈 평문 유닛 건너뜀', () => {
  const { stripMarkers, buildBriefSample } = load(['stripMarkers', 'buildBriefSample']);
  const big = 'x'.repeat(800);
  const units = [
    { id: 'u1', text: big },
    { id: 'u2', text: '<code0/>' },      // 마커 벗기면 빈 문자열 — 건너뜀
    { id: 'u3', text: big },              // 여기서 누적 1600 ≥ 1500 — 포함 후 중단
    { id: 'u4', text: 'MUST NOT APPEAR' },
  ];
  const sample = buildBriefSample(units);
  assert.strictEqual(sample, big + '\n' + big);
  assert.ok(!sample.includes('MUST NOT APPEAR'));
  assert.strictEqual(buildBriefSample([]), '');
});

test('parseBrief: 정상 Genre/Tone/Glossary 파싱', () => {
  const { parseBrief } = load(['parseBrief']);
  const raw = 'Genre: technical documentation\nTone: 격식체 문어체\nGlossary:\n- container = 컨테이너\n- image = 이미지';
  assert.strictEqual(parseBrief(raw),
    'Genre: technical documentation\nTone: 격식체 문어체\nGlossary:\n- container = 컨테이너\n- image = 이미지');
});

test('parseBrief: 코드펜스 감싼 응답도 파싱 (parseLineTranslations와 동일 요구)', () => {
  const { parseBrief } = load(['parseBrief']);
  const raw = '```\nGenre: news article\nTone: 문어체\n```';
  assert.strictEqual(parseBrief(raw), 'Genre: news article\nTone: 문어체');
});

test('parseBrief: Genre 또는 Tone 없으면 null (fail-open 강등)', () => {
  const { parseBrief } = load(['parseBrief']);
  assert.strictEqual(parseBrief('Tone: 문어체\nGlossary:\n- a = 가'), null);
  assert.strictEqual(parseBrief('Genre: blog'), null);
  assert.strictEqual(parseBrief('I cannot determine the genre, sorry.'), null);
  assert.strictEqual(parseBrief(''), null);
  assert.strictEqual(parseBrief(null), null);
});

test('parseBrief: 글로서리 15개 초과분 절단', () => {
  const { parseBrief } = load(['parseBrief']);
  const gloss = Array.from({ length: 20 }, (_, i) => `- term${i} = 역어${i}`).join('\n');
  const brief = parseBrief(`Genre: docs\nTone: 문어체\nGlossary:\n${gloss}`);
  assert.ok(brief.includes('- term14 = 역어14'), '15번째(인덱스 14)까지는 유지');
  assert.ok(!brief.includes('- term15 = 역어15'), '16번째부터 절단');
});

test('parseBrief: 재조립 결과 800자 초과면 통째 폐기(null)', () => {
  const { parseBrief } = load(['parseBrief']);
  const raw = `Genre: ${'g'.repeat(500)}\nTone: ${'t'.repeat(400)}`;
  assert.strictEqual(parseBrief(raw), null);
});

test('composeContextBlock: 메타+브리프 2층 조립', () => {
  const { composeContextBlock } = load(['composeContextBlock']);
  const block = composeContextBlock(
    { title: 'Docker Docs', host: 'docs.docker.com' },
    'Genre: docs\nTone: 문어체');
  assert.strictEqual(block,
    '[Document info]\nTitle: Docker Docs\nSite: docs.docker.com\n\n[Translation brief]\nGenre: docs\nTone: 문어체');
});

test('composeContextBlock: 브리프 실패 시 메타만 (우아한 강등)', () => {
  const { composeContextBlock } = load(['composeContextBlock']);
  assert.strictEqual(composeContextBlock({ title: 'T', host: '' }, null), '[Document info]\nTitle: T');
  assert.strictEqual(composeContextBlock({ title: '', host: 'a.com' }, null), '[Document info]\nSite: a.com');
});

test('composeContextBlock: 층이 하나도 없으면 null', () => {
  const { composeContextBlock } = load(['composeContextBlock']);
  assert.strictEqual(composeContextBlock(null, null), null);
  assert.strictEqual(composeContextBlock({ title: '', host: '' }, null), null);
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: FAIL — `background.js에 function stripMarkers이(가) 없음 (미구현?)` 류의 메시지로 신규 11개 실패, 기존 30개 통과.

- [ ] **Step 3: 구현**

`background.js`의 `fanOutTranslations` 닫는 중괄호 뒤, `// ── 단위 패킹` 섹션 주석 앞에 추가:

```js
// ── 문맥 주입: 순수 함수 (JSC 테스트 가능) ───────────────
// 문서 전역 컨텍스트 블록(메타데이터 + LLM 브리프)의 파싱/조립.
// 스펙: docs/superpowers/specs/2026-07-19-context-injection-design.md

// content.js의 동명 함수와 동일 구현 (countUnicodeRange와 같은 의도적 중복 —
// 공유 모듈로 리팩터링 시 함께 정리)
function stripMarkers(text) {
  return text.replace(/<\/?[a-z][a-z-]*[0-9]+\/?>/g, '');
}

// 브리프 생성용 샘플: 유닛 평문(마커 제거)을 앞에서부터 누적 1500자 도달까지 수집
function buildBriefSample(units) {
  const parts = [];
  let size = 0;
  for (const u of units) {
    const plain = stripMarkers(u.text).trim();
    if (!plain) continue;
    parts.push(plain);
    size += plain.length;
    if (size >= 1500) break;
  }
  return parts.join('\n');
}

// 브리프 응답 파싱: Genre/Tone 라인 필수, "- term = 역어" 글로서리 최대 15개로 재조립.
// 검증 실패·재조립 800자 초과는 null — 호출부가 메타데이터 층만으로 강등 (fail-open)
function parseBrief(rawResponse) {
  if (!rawResponse) return null;
  let text = rawResponse.trim();
  const fence = text.match(/^```[a-z]*\n([\s\S]*?)\n?```$/);
  if (fence) text = fence[1].trim();
  const lines = text.split('\n').map((l) => l.trim());
  const genre = lines.find((l) => /^Genre\s*:/i.test(l));
  const tone = lines.find((l) => /^Tone\s*:/i.test(l));
  if (!genre || !tone) return null;
  const glossary = lines.filter((l) => /^-\s+.+=.+$/.test(l)).slice(0, 15);
  const parts = [genre, tone];
  if (glossary.length > 0) parts.push('Glossary:', ...glossary);
  const brief = parts.join('\n');
  if (brief.length > 800) return null;
  return brief;
}

// 컨텍스트 블록 조립: 메타데이터 층 + 브리프 층. 층이 하나도 없으면 null —
// null이면 시스템 프롬프트는 기존과 바이트 단위로 동일해야 함 (off 시 무회귀)
function composeContextBlock(meta, brief) {
  const layers = [];
  if (meta && (meta.title || meta.host)) {
    const lines = ['[Document info]'];
    if (meta.title) lines.push(`Title: ${meta.title}`);
    if (meta.host) lines.push(`Site: ${meta.host}`);
    layers.push(lines.join('\n'));
  }
  if (brief) layers.push('[Translation brief]\n' + brief);
  if (layers.length === 0) return null;
  return layers.join('\n\n');
}
```

- [ ] **Step 4: 통과 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: PASS — 41 passed, 0 failed.

- [ ] **Step 5: 커밋**

```bash
git add background.js test/background-logic.test.js
git commit -m "Add: context-injection pure helpers (sample/brief parse/block compose)

background:
- stripMarkers: content.js 동일 구현 복제 (샘플 평문화용, 의도적 중복)
- buildBriefSample: 유닛 평문 누적 1500자 샘플
- parseBrief: Genre/Tone/글로서리(최대 15) 재조립, 800자 초과·형식 불일치는 null
- composeContextBlock: 메타데이터+브리프 2층 조립, 전층 부재 시 null

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 2: buildSystemPrompt 추출 + contextBlock 스레딩 (callLMStudioApi / translateItems)

**Files:**
- Modify: `background.js` — `callLMStudioApi`(현재 619행 부근)의 인라인 시스템 프롬프트를 순수 함수로 추출, `translateItems`(569행 부근) 시그니처 확장
- Test: `test/background-logic.test.js`

**Interfaces:**
- Consumes: 없음 (`buildSystemPrompt`는 자립 순수 함수)
- Produces:
  - `buildSystemPrompt(sourceLangLabel, contextBlock, count) → string` — `contextBlock`이 falsy면 기존 프롬프트와 문자열 완전 일치
  - `translateItems(items, settings, effectiveLang, session, tabId, silent, contextBlock)` — 마지막 파라미터 추가 (Task 3의 호출부가 이 시그니처에 의존)
  - `callLMStudioApi(texts, sourceLang, settings, session, contextBlock)` — 마지막 파라미터 추가

- [ ] **Step 1: 실패하는 테스트 4개 작성**

`test/background-logic.test.js`에 추가:

```js
test('buildSystemPrompt: contextBlock=null이면 기존 프롬프트와 완전 일치 (off 시 무회귀 박제)', () => {
  const { buildSystemPrompt } = load(['buildSystemPrompt']);
  const expected = `You are a professional translator. Translate the following numbered text strings to Korean (from en).

Translate naturally, the way a native Korean speaker would write it — not a literal word-for-word conversion. Strings may contain numbered tags like <a0>…</a0> or <b1>…</b1>, and self-closing placeholders like <code2/> or <img3/>. Keep every tag pair in your translation, wrapped around the words that correspond to its original content. Keep self-closing placeholders where they naturally belong in the translated sentence. Never add, drop, or renumber tags.

Return the translations in the EXACT same format: one line per input string, with the same index and colon prefix. If a string cannot be translated, repeat the original text.

Format:
0: <translation of input 0>
1: <translation of input 1>
2: <translation of input 2>

Example:
0: 안녕하세요
1: 세계
2: 안녕하세요

CRITICAL: You MUST return exactly 3 lines, indexed 0 through 2, with no gaps. Before answering, recount your lines against the input count. Even if a translation feels awkward or repetitive, NEVER omit, merge, or skip a line.`;
  assert.strictEqual(buildSystemPrompt(' (from en)', null, 3), expected);
});

test('buildSystemPrompt: 컨텍스트는 스타일 단락 뒤·포맷 규칙 앞, CRITICAL은 맨 끝 유지', () => {
  const { buildSystemPrompt } = load(['buildSystemPrompt']);
  const p = buildSystemPrompt('(auto-detect)', '[Document info]\nTitle: T', 5);
  const iStyle = p.indexOf('Never add, drop, or renumber tags.');
  const iCtx = p.indexOf('Context about the document (REFERENCE ONLY — never translate or output this section):');
  const iBlock = p.indexOf('[Document info]\nTitle: T');
  const iGloss = p.indexOf('Use the glossary renderings consistently whenever these terms appear.');
  const iFormat = p.indexOf('Return the translations in the EXACT same format');
  assert.ok(iStyle !== -1 && iCtx !== -1 && iBlock !== -1 && iGloss !== -1 && iFormat !== -1, '모든 섹션 존재');
  assert.ok(iStyle < iCtx && iCtx < iBlock && iBlock < iGloss && iGloss < iFormat, '섹션 순서: 스타일 → 컨텍스트 → 포맷 규칙');
  assert.ok(p.endsWith('NEVER omit, merge, or skip a line.'), 'CRITICAL 재강조가 맨 끝 (recency 절충 구조 유지)');
  assert.ok(p.includes('CRITICAL: You MUST return exactly 5 lines, indexed 0 through 4'));
});

test('배선: callLMStudioApi가 contextBlock을 받아 buildSystemPrompt로 조립', () => {
  assert.ok(src.includes('function callLMStudioApi(texts, sourceLang, settings, session, contextBlock)'),
    'callLMStudioApi 시그니처에 contextBlock');
  assert.ok(src.includes('buildSystemPrompt(sourceLangLabel, contextBlock, texts.length)'),
    '시스템 프롬프트가 buildSystemPrompt 호출로 조립');
});

test('배선: translateItems가 contextBlock을 받아 callLMStudioApi에 전달', () => {
  assert.ok(src.includes('function translateItems(items, settings, effectiveLang, session, tabId, silent, contextBlock)'),
    'translateItems 시그니처에 contextBlock');
  assert.ok(src.includes('callLMStudioApi(group.map((u) => u.text), effectiveLang, settings, session, contextBlock)'),
    '그룹 요청에 contextBlock 전달');
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: FAIL — 신규 4개 실패 (`buildSystemPrompt 없음`, 배선 문자열 부재), 기존 41개 통과.

- [ ] **Step 3: 구현**

(a) `background.js`의 `composeContextBlock` 뒤에 추가:

```js
// 번역 시스템 프롬프트 조립. contextBlock=null이면 추출 전 인라인 프롬프트와 문자열이
// 완전히 같아야 함 (off 시 무회귀 — 테스트로 박제). 포맷 규칙 단락과 CRITICAL 재강조는
// recency 절충 구조라 문구·위치 불변 (CLAUDE.md "시스템 프롬프트 설계" 참고) —
// 컨텍스트 블록은 그 앞에만 삽입. 이 위치는 KV 캐시로도 최적 (세션 중 가변값은 count뿐)
function buildSystemPrompt(sourceLangLabel, contextBlock, count) {
  const contextSection = contextBlock
    ? `Context about the document (REFERENCE ONLY — never translate or output this section):
${contextBlock}
Use the glossary renderings consistently whenever these terms appear.

`
    : '';
  return `You are a professional translator. Translate the following numbered text strings to Korean${sourceLangLabel}.

Translate naturally, the way a native Korean speaker would write it — not a literal word-for-word conversion. Strings may contain numbered tags like <a0>…</a0> or <b1>…</b1>, and self-closing placeholders like <code2/> or <img3/>. Keep every tag pair in your translation, wrapped around the words that correspond to its original content. Keep self-closing placeholders where they naturally belong in the translated sentence. Never add, drop, or renumber tags.

${contextSection}Return the translations in the EXACT same format: one line per input string, with the same index and colon prefix. If a string cannot be translated, repeat the original text.

Format:
0: <translation of input 0>
1: <translation of input 1>
2: <translation of input 2>

Example:
0: 안녕하세요
1: 세계
2: 안녕하세요

CRITICAL: You MUST return exactly ${count} lines, indexed 0 through ${count - 1}, with no gaps. Before answering, recount your lines against the input count. Even if a translation feels awkward or repetitive, NEVER omit, merge, or skip a line.`;
}
```

(b) `callLMStudioApi` 시그니처를 `async function callLMStudioApi(texts, sourceLang, settings, session, contextBlock) {`로 변경하고, `body.messages`의 system 메시지를 다음으로 교체 (기존 인라인 템플릿 리터럴 전체 삭제):

```js
      {
        role: 'system',
        content: buildSystemPrompt(sourceLangLabel, contextBlock, texts.length),
      },
```

(c) `translateItems` 시그니처를 `async function translateItems(items, settings, effectiveLang, session, tabId, silent, contextBlock) {`로 변경하고, 내부 `requestGroups`의 호출을 다음으로 교체:

```js
      const rawResponse = await callLMStudioApi(group.map((u) => u.text), effectiveLang, settings, session, contextBlock);
```

주의: 이 Task에서는 `handleStartTranslate`의 `translateItems` 호출부(2곳)는 건드리지 않는다 — `contextBlock` 인자가 없으면 `undefined`로 전달되어 `buildSystemPrompt`의 falsy 분기로 기존 프롬프트가 그대로 나온다 (Task 3에서 배선).

- [ ] **Step 4: 통과 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: PASS — 45 passed, 0 failed.

- [ ] **Step 5: 커밋**

```bash
git add background.js test/background-logic.test.js
git commit -m "Refactor: extract buildSystemPrompt; thread contextBlock through translation path

background:
- buildSystemPrompt 순수 함수 추출 — contextBlock=null이면 기존 프롬프트와 완전 일치(테스트 박제)
- 컨텍스트 섹션은 스타일 단락 뒤·포맷 규칙 앞 삽입, CRITICAL 맨 끝 불변 (recency+KV 캐시)
- callLMStudioApi/translateItems 시그니처에 contextBlock 추가 (호출부 배선은 다음 커밋)

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 3: buildContextBlock 오케스트레이터 + handleStartTranslate 배선 + contextEnabled 기본값

**Files:**
- Modify: `background.js` — `buildSystemPrompt` 뒤에 async `buildContextBlock` 추가, `handleStartTranslate` 배선, 기본 설정 리터럴 2곳(파일 상단 `let settings = {...}`와 `loadSettings()` 내부)에 `contextEnabled: true` 추가
- Test: `test/background-logic.test.js`

**Interfaces:**
- Consumes: Task 1의 `buildBriefSample`/`parseBrief`/`composeContextBlock`, Task 2의 `translateItems(..., silent, contextBlock)` 시그니처, 기존 `combineSignals(signals)`
- Produces: `buildContextBlock(units, settings, session, tabId) → Promise<string | null>` — `settings.contextEnabled === false`면 즉시 `null`

- [ ] **Step 1: 실패하는 테스트 2개 작성**

`test/background-logic.test.js`에 추가:

```js
test('배선: handleStartTranslate가 필터 뒤에 buildContextBlock 호출, 메인·폴백 translateItems에 전달', () => {
  assert.ok(src.includes('const contextBlock = await buildContextBlock(translateUnits, mergedSettings, session, tabId)'),
    '필터 통과 유닛으로 buildContextBlock 호출');
  const iCtx = src.indexOf('await buildContextBlock(translateUnits');
  const iDetect = src.indexOf('const detectedLang = detectLanguage(');
  assert.ok(iCtx !== -1 && iDetect !== -1 && iCtx < iDetect, '컨텍스트 조립은 언어 감지 앞');
  assert.ok(src.includes('translateItems(reps, mergedSettings, effectiveLang, session, tabId, false, contextBlock)'),
    '메인 패스에 contextBlock 전달');
  assert.ok(src.includes('translateItems(allSegs, segSettings, effectiveLang, session, tabId, true, contextBlock)'),
    '폴백 회복 라운드에도 같은 contextBlock 전달');
});

test('배선: buildContextBlock — off 가드, 세션 신호 결합, 취소 전파(fail-open 예외)', () => {
  const fnStart = src.indexOf('async function buildContextBlock(units, settings, session, tabId)');
  assert.ok(fnStart !== -1, 'buildContextBlock 시그니처');
  const fn = src.slice(fnStart, src.indexOf('\n}', fnStart));
  assert.ok(fn.includes('settings.contextEnabled === false'), 'contextEnabled off 가드');
  assert.ok(fn.includes('session.abortController.signal'), '사용자 취소 신호 결합');
  assert.ok(fn.includes("err.name === 'AbortError' && session.cancelled"), '사용자 취소는 fail-open 대상이 아님 — 전파');
  assert.ok(fn.includes('문서 분석 중…'), '브리프 생성 중 페이지 바 표시');
});
```

- [ ] **Step 2: 실패 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: FAIL — 신규 2개 실패, 기존 45개 통과.

- [ ] **Step 3: 구현**

(a) `background.js` 파일 상단 `let settings = {...}` 리터럴과 `loadSettings()` 내부 기본값 리터럴 **양쪽**의 `filterEnabled: true,` 다음 줄에 추가:

```js
  contextEnabled: true,
```

(`loadSettings` 쪽은 들여쓰기 깊이가 다르니 주변에 맞출 것.)

(b) `buildSystemPrompt` 함수 뒤에 추가:

```js
// ── 문맥 주입: 컨텍스트 블록 오케스트레이터 ──────────────
// 세션당 1회: 메타데이터 층(chrome.tabs.get, 실패 시 층 생략) + 브리프 층(LLM 1왕복,
// filterUnits와 동형 fail-open). 반환 null이면 프롬프트 무변경. 사용자 취소는 전파.

async function buildContextBlock(units, settings, session, tabId) {
  if (settings.contextEnabled === false) return null;

  let meta = null;
  try {
    const tab = await chrome.tabs.get(tabId);
    let host = '';
    try { host = new URL(tab.url).hostname; } catch (e) { /* about: 등 파싱 불가 — host 생략 */ }
    meta = { title: tab.title || '', host };
  } catch (err) {
    console.warn(`[LM Translate Background] buildContextBlock: tabs.get failed — ${err.message}`);
  }

  let brief = null;
  const sample = buildBriefSample(units);
  if (sample) {
    chrome.tabs.sendMessage(tabId, { action: 'setProgress', percent: 0, text: '문서 분석 중…' }).catch(() => {});

    const prompt = `You are a translation planning assistant. Based on the document sample below, produce a translation brief for translating this document to Korean.

Document title: ${meta && meta.title ? meta.title : '(unknown)'}

Sample:
${sample}

Respond in EXACTLY this format, with no other text:
Genre: <document genre, e.g. technical documentation, news article, forum thread>
Tone: <recommended Korean register, e.g. 격식체 문어체 or 자연스러운 구어체>
Glossary:
- <source term> = <Korean rendering>

List up to 15 key terms in the Glossary that must be translated consistently across the document. If there are none, omit the Glossary section.`;

    const url = settings.lmStudioUrl.replace(/\/$/, '');
    const body = {
      model: settings.model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 1024,
      temperature: 0,
      reasoning_effort: 'none',
    };

    const controller = new AbortController();
    const timeout = settings.apiTimeout > 0 ? settings.apiTimeout : 30000; // 브리프도 필터와 동일 규칙
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const fetchSignal = session
        ? combineSignals([controller.signal, session.abortController.signal])
        : controller.signal;

      console.log(`[LM Translate Background] ── BRIEF REQUEST JSON ──`);
      console.log(JSON.stringify(body, null, 2));

      const response = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: fetchSignal,
      });

      if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(`HTTP ${response.status}: ${errorBody.slice(0, 200)}`);
      }

      const data = await response.json();
      const rawResponse = data.choices?.[0]?.message?.content || '';
      console.log(`[LM Translate Background] ── BRIEF RESPONSE TEXT ──`);
      console.log(rawResponse);

      brief = parseBrief(rawResponse);
      if (!brief) console.warn('[LM Translate Background] buildContextBlock: brief unparsable — metadata only');
    } catch (err) {
      // 사용자 취소는 fail-open 대상이 아님 — 남은 파이프라인까지 즉시 중단되도록 전파
      if (err.name === 'AbortError' && session.cancelled) throw err;
      console.warn(`[LM Translate Background] buildContextBlock: brief request FAILED: ${err.message} — metadata only`);
    } finally {
      clearTimeout(timer);
    }
  }

  return composeContextBlock(meta, brief);
}
```

(c) `handleStartTranslate`에서 필터 블록(`if (translateUnits.length === 0) {...}` 종료) 뒤, `// 3. 언어 감지` 주석 앞에 삽입:

```js
    // 2.5 문서 전역 컨텍스트 블록 조립 (문맥 주입 — off/실패 시 null이면 프롬프트 무변경)
    const contextBlock = await buildContextBlock(translateUnits, mergedSettings, session, tabId);
    if (contextBlock) {
      console.log(`[LM Translate Background] Context block (${contextBlock.length} chars):\n${contextBlock}`);
    }
```

(d) `handleStartTranslate`의 `translateItems` 호출 2곳 교체:

```js
    const translations = await translateItems(reps, mergedSettings, effectiveLang, session, tabId, false, contextBlock);
```

```js
          const segTranslations = await translateItems(allSegs, segSettings, effectiveLang, session, tabId, true, contextBlock);
```

- [ ] **Step 4: 통과 확인**

Run: `osascript -l JavaScript test/background-logic.test.js`
Expected: PASS — 47 passed, 0 failed.

- [ ] **Step 5: 전체 스위트 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js && osascript -l JavaScript test/background-logic.test.js`
Expected: 45 + 14 + 47 = 106 passed, 0 failed.

- [ ] **Step 6: 커밋**

```bash
git add background.js test/background-logic.test.js
git commit -m "Add: buildContextBlock orchestrator wired into translation pipeline

background:
- buildContextBlock: tabs.get 메타데이터 + LLM 브리프(temp 0, reasoning none, 30초 규칙) 조립
- fail-open: 브리프 실패는 메타데이터만으로 강등, 사용자 취소는 전파
- handleStartTranslate: 필터 뒤·언어 감지 앞 조립, 메인·폴백 translateItems에 전달
- 기본 설정 contextEnabled: true (리터럴 2곳)

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 4: popup 설정 UI + 문서 갱신

**Files:**
- Modify: `popup/popup.html:77-83` (filterEnabled 그룹 뒤), `popup/popup.js` (DEFAULT_SETTINGS·DOM 참조·load·save), `CLAUDE.md`, `ARCHITECTURE.md`, `background.js`(주석 1곳)
- Test: 없음 (popup은 JSC 하니스 밖 — 수동 E2E로 커버. 문서는 테스트 대상 아님)

**Interfaces:**
- Consumes: Task 3의 `contextEnabled` 설정 키 (기본 `true`)
- Produces: 없음 (말단 Task)

- [ ] **Step 1: popup.html 체크박스 추가**

`filterEnabled`의 `.setting-group` div 바로 뒤에:

```html
    <div class="setting-group">
      <label for="contextEnabled">
        <input type="checkbox" id="contextEnabled" checked>
        문맥 주입 (문서 전역 컨텍스트)
      </label>
      <span class="setting-hint">시작 시 장르·톤·용어 글로서리 브리프를 1회 생성해 모든 요청에 주입</span>
    </div>
```

- [ ] **Step 2: popup.js 배선 (4곳)**

(a) `DEFAULT_SETTINGS`의 `filterEnabled: true,` 줄 뒤:

```js
  contextEnabled: true,      // document-wide context block (metadata + LLM brief)
```

(b) DOM 참조부 `const filterEnabled = $('#filterEnabled');` 뒤:

```js
const contextEnabled = $('#contextEnabled');
```

(c) `loadSettings()`의 `filterEnabled.checked = ...` 줄 뒤:

```js
    contextEnabled.checked = settings.contextEnabled !== false;
```

(d) `saveSettings()`의 `settings.filterEnabled = ...` 줄 뒤:

```js
  settings.contextEnabled = contextEnabled.checked;
```

- [ ] **Step 3: background.js의 dedup 주석 갱신**

`dedupeUnits` 위의 NOTE 주석(`// NOTE: 나중에 문맥 주입(앞뒤 요약) 기능이 들어오면 dedup 범위를 재검토할 것 —` 및 다음 줄)을 다음으로 교체:

```js
// NOTE: 문맥 주입은 문서 전역 컨텍스트로 도입됨(2026-07-19) — 모든 유닛에 동일한 문맥이
// 주입되므로 "같은 원문 = 같은 번역"이 유지되어 dedup 규칙 무변경. 그룹별로 다른 문맥
// (슬라이딩 윈도우 등)을 추가하는 날 재검토할 것
```

- [ ] **Step 4: CLAUDE.md / ARCHITECTURE.md 갱신**

두 문서 모두 같은 내용으로 (각 문서의 기존 서술 스타일에 맞춰):

1. **번역 파이프라인**: §2(filterUnits)와 §3(detectLanguage) 사이에 신규 단계 추가 — `background.js#buildContextBlock()`: 문서 전역 컨텍스트 2층(메타데이터 `chrome.tabs.get` + LLM 브리프 Genre/Tone/글로서리 최대 15개) 조립, `filterUnits`와 동형 fail-open(브리프 실패 → 메타데이터만, 취소는 전파), 브리프 캡 800자·샘플 1500자, 페이지 바 "문서 분석 중…" 표시, 결과는 모든 그룹의 시스템 프롬프트에 동일 주입(`buildSystemPrompt`)
2. **시스템 프롬프트 설계 섹션**: 컨텍스트 섹션이 스타일 단락 뒤·포맷 규칙 앞에 삽입되며 CRITICAL 재강조는 여전히 맨 끝(recency + KV 캐시 최적 — 세션 중 가변값은 `${N}`뿐), `contextBlock=null`이면 기존 프롬프트와 완전 일치가 테스트로 박제되어 있음을 기록
3. **설정 스키마**: `contextEnabled: true` 항목 추가 (설명: 문맥 주입 — 문서 전역 컨텍스트를 모든 요청에 주입, fail-open)
4. **dedup 서술**: "문맥 주입 기능을 도입할 때 dedup 범위 재검토 필수" 문구를 "전역 컨텍스트 방식으로 도입되어 dedup 규칙 유지 — 그룹별 상이 문맥(슬라이딩 윈도우 등) 도입 시 재검토"로 갱신
5. **테스트 개수**: `background-logic.test.js` 30 → 47, 총 89 → 106

- [ ] **Step 5: 전체 스위트 확인**

Run: `osascript -l JavaScript test/unit-logic.test.js && osascript -l JavaScript test/content-logic.test.js && osascript -l JavaScript test/background-logic.test.js`
Expected: 45 + 14 + 47 = 106 passed, 0 failed.

- [ ] **Step 6: 커밋**

```bash
git add popup/popup.html popup/popup.js background.js CLAUDE.md ARCHITECTURE.md
git commit -m "Add: contextEnabled toggle in popup; document context-injection pipeline

popup:
- 문맥 주입 체크박스 (기본 on), DEFAULT_SETTINGS/load/save 배선

docs:
- CLAUDE.md/ARCHITECTURE.md: 파이프라인 §2.5, 프롬프트 설계, 설정 스키마, dedup 노트, 테스트 106개
- background.js dedup NOTE: 전역 컨텍스트 도입으로 dedup 규칙 유지 확정

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

## 수동 E2E 체크리스트 (전체 Task 완료 후, Safari)

준비: `python3 -m http.server 8765` → `http://localhost:8765/test-page.html` (**file://로 열면 content script 미주입 — 번역 불가**). Safari 개발자 메뉴에서 확장 리로드.

1. **용어 일관성** (기능 존재 이유): 실제 기술 문서 페이지 번역 → background 콘솔에서 `Context block` 로그와 글로서리 확인 → 그룹 경계 넘어 같은 용어가 같은 역어로 번역되는지
2. **인덱스 누락 회귀** (Global Constraints의 프롬프트 불변식 검증): 작은/약한 모델 + full mode + test-page.html → `parseLineTranslations` 누락 경고가 이전 대비 늘지 않는지
3. **off 무회귀**: 체크박스 off → 저장 → 번역 → 콘솔 `REQUEST JSON`의 system 프롬프트에 `Context about the document` 부재 확인
4. **취소**: 번역 시작 직후("문서 분석 중…" 표시 중) Cancel → 즉시 "번역이 취소되었습니다." 확인

## Self-Review 기록

- 스펙 §1~§4 전 요구사항이 Task 1~4에 매핑됨 (샘플/파싱/조립 → T1, 프롬프트 위치/무회귀 박제 → T2, 배선/취소/진행 표시/설정 기본값 → T3, UI/문서 → T4, 수동 E2E → 체크리스트)
- Task 2에서 `translateItems` 호출부를 안 바꾸는 중간 상태는 `contextBlock=undefined` → falsy 분기로 안전 (각 커밋이 독립적으로 green)
- 시그니처·문자열이 Task 간 일치함을 확인: `buildContextBlock(units, settings, session, tabId)`, `translateItems(..., silent, contextBlock)`, `callLMStudioApi(..., session, contextBlock)`
