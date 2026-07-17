# Safari Extension - Local Translate (Korean) — Architecture

## 1. 파일 구조

```
manifest.json          # Extension manifest (v2 or v3)
popup/
  popup.html           # 툴바 팝업 UI
  popup.js             # 팝업 로직 (메시징, 상태 관리)
  popup.css            # 팝업 스타일
content.js             # 콘텐츠 스크립트 — DOM 조작, 텍스트 추출/주입
content.css            # 콘텐츠 스크립트용 스타일 (로딩 인디케이터 등)
background.js          # (선택) 서비스 워커 — 연결 상태 체크 등
```

**빌드 도구 없음** — 바닐라 HTML/JS/CSS. Safari Extension은 빌드 스테이지를 요구하지 않으므로 그대로 `.html`, `.js`를 Safari에 로드 가능.

---

## 2. 아키텍처 개요

```
┌─────────────────────────────────────────────────────────┐
│                     Safari Browser                       │
│                                                         │
│  ┌──────────────┐    ┌──────────────────────────────┐   │
│  │   Popup      │    │      Content Script          │   │
│  │              │msg  │                              │   │
│  │  • Translate │────▶│  • DOM traversal           │   │
│  │    Button    │◀────│  • Text extraction         │   │
│  │  • Progress  │msg  │  • Translation injection   │   │
│  │  • Settings  │────▶│  • Undo                    │   │
│  │  • Status    │◀────│                              │   │
│  └──────────────┘    └──────────────────────────────┘   │
│         │                         │                      │
│         │  chrome.storage.local   │                      │
│         └─────────────────────────┘                      │
│                                                         │
│  ┌──────────────────────────────────────────┐           │
│  │         LM Studio (localhost:1234)        │           │
│  │     POST /v1/chat/completions            │           │
│  └──────────────────────────────────────────┘           │
└─────────────────────────────────────────────────────────┘
```

**핵심 원칙:**
- **Content script가 모두 함** — DOM 조작, 텍스트 추출/주입, undo, progress 표시
- **Popup은 컨트롤 패널** — 버튼 클릭, 설정, 진행률/상태 피드백
- **Content ↔ Popup 통신** — `chrome.runtime.sendMessage()` (양방향)
- **Content ↔ LM Studio 통신** — `fetch()` 직접 호출 (CORS: localhost는 허용)
- **Popup ↔ Storage** — `chrome.storage.local` 직접 읽기/쓰기
- **Content ↔ Storage** — 설정 읽기 위해 `chrome.storage.local` 읽기

---

## 3. 메시지 프로토콜

### Popup → Content

| action | payload | 설명 |
|--------|---------|------|
| `translate` | `{ settings }` | 번역 시작 — 현재 페이지 텍스트 추출·번역·주입 |
| `undo` | `{}` | 마지막 번역 되돌리기 |
| `check-status` | `{}` | LM Studio 연결 상태 확인 요청 |

### Content → Popup

| action | payload | 설명 |
|--------|---------|------|
| `progress` | `{ current, total, segment }` | 번역 진행률 (배치 단위) |
| `status` | `{ connected: bool, url: string }` | LM Studio 연결 상태 |
| `done` | `{ segments: number }` | 번역 완료 |
| `error` | `{ message: string }` | 에러 발생 |
| `undone` | `{}` | 되돌리기 완료 |

### Content ↔ Storage

| operation | key | value |
|-----------|-----|-------|
| read/write | `settings` | `{ lmStudioUrl, model, batchSize, sourceLang }` |
| read/write | `originalText` | `{ map: Map<selector, originalText> }` |

---

## 4. 번역 파이프라인 (Content Script)

```
DOM Traversal
    │
    ▼
┌─────────────────────┐
│  요소 필터링         │  script, style, noscript, pre, code,
│                     │  textarea, input, button, [translate="no"],
│                     │  .already-translated 제외
└──────────┬──────────┘
           │
           ▼
┌─────────────────────┐
│  텍스트 추출         │  textNode.textContent 저장
│                     │  원본을 originalText Map에 저장
│                     │  (CSS selector 기반 복구용)
└──────────┬──────────┘
           │
           ▼
┌─────────────────────┐
│  텍스트 결합         │  연속 textNode를 배치 단위로 결합
│                     │  최대 N개 segment (배치 크기)
└──────────┬──────────┘
           │
           ▼
┌─────────────────────┐
│  언어 감지           │  휴리스틱: 유니코드 범위,
│                     │  n-gram 빈도, 첫 단어들
└──────────┬──────────┘
           │
           ▼
┌─────────────────────┐
│  LM Studio 호출       │  POST /v1/chat/completions
│  (반복, 배치 단위)    │  system: "Korean translator"
│                     │  user: 원문 텍스트
│                     │  progress 메시지 → Popup
└──────────┬──────────┘
           │
           ▼
┌─────────────────────┐
│  DOM 주입            │  textNode.textContent = 번역문
│                     │  data-translated="true" 플래그 설정
│                     │  undo를 위한 원본 저장
└──────────┬──────────┘
           │
           ▼
       완료
```

---

## 5. DOM 주입 전략

### 접근법: 직접 textNode 교체 + 플래그

```
<p> Hello, <span>world</span>! </p>
```

```
1. textNode "Hello, " → 교체 + data-translated="true" 설정
2. textNode "world" (span 내) → 교체
3. textNode "! " → 교체
```

**장점:**
- HTML 구조를 유지 (태그 중첩 보존)
- CSS 클래스/스타일 유지
- undo 시 원본 textNode로 복원 가능

**undo 구현:**
- 각 번역된 textNode에 `data-original` attribute에 원본 저장
- undo 시 `node.textContent = node.dataset.original`, `delete node.dataset.original`

**이미 번역된 요소 스킵:**
- `data-translated="true"` 노드는 스킵
- 두 번째 번역 시 원문으로 복원 후 다시 번역 (또는 무시)

---

## 6. 언어 감지 (휴리스틱)

```javascript
function detectLanguage(text) {
  // 1. 한글 문자 (ACP) → ko
  // 2. 일본어 (히라가나/가타나한/한자) → ja
  // 3. 중국어 (한자 범위) → zh
  // 4. 키릴 → ru 또는 기타
  // 5. 라틴 문자 + 특정 n-gram → en, de, fr, es 등
  // 6. 기본값: en (가장 흔함)
}
```

**popup에서 수동 선택 가능** — 감지 결과 보여주고 사용자가 재선택 가능.

---

## 7. LM Studio API 호출

### 가정

LM Studio는 OpenAI 호환 API를 제공한다:

```
POST {lmStudioUrl}/v1/chat/completions
Content-Type: application/json

{
  "model": "{model}",
  "messages": [
    {
      "role": "system",
      "content": "You are a professional translator. Translate the following text to Korean. Preserve HTML tags and formatting. Output ONLY the translated text, nothing else."
    },
    {
      "role": "user",
      "content": "{textSegment}"
    }
  ],
  "temperature": 0.3,
  "max_tokens": 1024
}
```

### Content Script에서 직접 호출

- `localhost`/`127.0.0.1` 요청은 브라우저가 CORS 허용
- `chrome.storage.local`에서 URL 읽어서 호출
- 에러 시 (타임아웃, 404, 500) → Popup에 `error` 메시지 전송

### 배치 처리

- `settings.batchSize` (기본값: 5)개의 textSegment를 한 번에 전송
- 각 배치 완료마다 `progress` 메시지 전송
- 모든 배치 완료 후 `done` 메시지 전송

---

## 8. Popup UI 레이아웃

```
┌──────────────────────────┐
│  🌐 Local Translate       │
├──────────────────────────┤
│  [Translate to Korean]    │  ← 메인 버튼 (크기 80%)
│                           │
│  Progress: ████░░ 60%     │  ← 진행률 바 (번역 중 표시)
│                           │
│  🤖 LM Studio: ● 연결됨    │  ← 상태 (초록/빨강)
│                           │
│  ─────────────────────    │
│  Source: [English ▼]      │  ← 언어 선택 (번역 중 활성화)
│  ⚙ Settings               │  ← 설정 버튼
└──────────────────────────┘
```

**상태별 UI:**
- **대기:** 버튼 활성화, progress 숨김, 상태 표시
- **번역 중:** 버튼 비활성화, progress 표시, 상태 표시
- **에러:** 버튼 활성화, 에러 메시지 표시, 상태 표시
- **연결 끊김:** 상태 빨간색, 버튼 클릭 시 "LM Studio가 연결되지 않았습니다" 안내

---

## 9. 설정 (chrome.storage.local)

```json
{
  "lmStudioUrl": "http://localhost:1234",
  "model": "qwen3:8b",
  "batchSize": 5,
  "sourceLang": "auto"
}
```

- **lmStudioUrl:** LM Studio 서버 주소
- **model:** 사용할 모델 이름
- **batchSize:** 한 번에 보낼 세그먼트 수 (1-20 권장)
- **sourceLang:** `"auto"` 또는 `"en"`, `"ja"`, `"zh"`, `"de"`, `"fr"`, `"es"` 등

---

## 10. Safari Extension 유효성

### Manifest 버전

Safari는 Manifest V2를 기본 지원하며, MV3도 Safari 15.4+에서 지원.

**권장: MV2** — 가장 넓은 호환성.

```json
{
  "manifest_version": 2,
  "name": "Local Translate - Korean",
  "version": "1.0.0",
  "description": "Translate web pages to Korean using local LM Studio",
  "permissions": [
    "activeTab",
    "storage"
  ],
  "browser_action": {
    "default_popup": "popup/popup.html"
  },
  "content_scripts": [{
    "matches": ["<all_urls>"],
    "js": ["content.js"],
    "css": ["content.css"],
    "run_at": "document_idle"
  }]
}
```

### Safari 특이사항

- `chrome.storage` → Safari는 `chrome.storage` 네임스페이스로 지원
- `browser_action` (Safari 용어) — popup 연결
- CSP: Safari extension은 별도 CSP 설정 불필요 (내부 정책 따름)
- `.safariextension` 대신 `.zip`으로 패키징 (Safari 15+)
- 개발: Safari Development Extension에서 디렉렉트 로드

---

## 11. 고려사항 및 트레이드오프

| 결정 | 이유 | 대안 |
|------|------|------|
| 바닐라 JS | 빌드 도구 불필요, Safari 호환성 좋음 | React/Vue — 필요 이상으로 복잡 |
| Content script가 번역 로직 전담 | DOM 접근 필요, Popup은 컨트롤만 | Background script로 분리 — 메시지 오버헤드 증가 |
| `data-original`로 undo | 단순, 구조 보존 | Shadow DOM —过重 |
| 배치 단위 프로그레시브 | UX 좋음 (실시간 피드백) | 전체 후 한 번 — 사용자 대기 시간 김 |
| LM Studio 직접 호출 (content script에서) | 단순 아키텍처 | Background script를 mediator로 — CORS 설정 필요할 수 있음 |
| MV2 | Safari 호환성 | MV3 — Safari 15.4+만 지원 |

---

## 12. 다음 단계

1. `manifest.json` 생성
2. `popup/popup.html`, `popup/popup.js`, `popup/popup.css` 생성
3. `content.js` — DOM traversal, 텍스트 추출, LM Studio 호출, DOM 주입
4. `content.css` — 로딩 인디케이터 스타일
5. Safari에서 테스트 및 디버깅
