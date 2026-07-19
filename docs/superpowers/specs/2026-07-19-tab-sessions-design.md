# 탭별 번역 세션 다중화 설계

날짜: 2026-07-19
상태: 승인됨 (섹션별 토론 후 확정)

## 배경과 문제

background의 번역 세션 상태가 확장 전체에 싱글톤 하나뿐이다:

- **전역 `abortController` 1개** — `start-translate`마다 덮어써서, 탭 A 번역 중 탭 B가 시작하면 A의 취소 수단을 잃는다. Cancel이 엉뚱한 탭(마지막 탭)을 죽인다.
- **storage 단일 슬롯 2개** (`translationInProgress`/`translationDone`, 각 `{tabId}` 하나) — 탭 B가 완료되면 탭 A의 done 상태가 덮여서, A의 DOM은 번역돼 있고 undo 기록도 살아있는데 Undo 버튼만 사라진다.
- **popup 메시지(`progress`/`done`/`error`)에 tabId 없음** — 탭 B 팝업에 탭 A의 진행률이 표시된다(크로스토크).
- 취소 판별이 "전역 `abortController === null`이면 사용자 취소"라는 트릭이라, 세션이 둘이면 사용자 취소 vs 타임아웃 구분 자체가 성립하지 않는다.

content.js 상태(unitMap, WeakSet, undo 기록)는 탭마다 주입되므로 이미 탭별 격리 — 문제는 background/storage/popup 라우팅뿐이다.

## 결정: 진짜 동시 다중 세션

여러 탭이 동시에 각자 번역을 진행한다. 취소/진행률/Undo 전부 탭별 독립. (대안이었던 "한 번에 하나 + 거부/자동취소"는 상태 분리 작업량이 동일하면서 기능이 부족해 기각. LM Studio는 요청을 큐잉하므로 서버 부담은 순차와 비슷하다.)

접근법: **세션 객체 중심** — "AbortController는 직렬화가 안 되니 메모리에, UI 상태는 팝업 재오픈에도 보여야 하니 storage에"라는 데이터 성질 기준으로 저장 위치를 나눈다.

## 1. 데이터 구조와 소유권

**background 메모리:**

```js
const sessions = new Map();
// tabId → { abortController, cancelled, progress: { percent, text } }
// Map에 존재한다 = 그 탭에서 번역 진행 중
```

- `start-translate`: `sessions.has(tabId)`면 `'이미 이 탭에서 번역이 진행 중입니다.'` 에러로 거부 (이중 시작 방어). 없으면 세션 생성.
- 완료/실패/취소 시 `sessions.delete(tabId)`.
- `cancel-translate`: 해당 tabId 세션의 `.abort()` + `cancelled = true`. 전역 `abortController` 변수와 null 트릭은 **폐지**.
- `progress`는 최신 진행률 캐시 — 팝업 재오픈 시 즉시 표시용.

**storage:**

```js
translationState = { "<tabId>": "inProgress" | "done" }   // 키 1개, 탭별 엔트리
```

- 시작 → `'inProgress'`, 완료 → `'done'`, 에러/취소/Undo 완료/탭 정리 → 엔트리 삭제.
- 기존 `translationInProgress`/`translationDone` 키 2개는 폐지. background 기동 시 1회 제거(마이그레이션 코드 없음 — 옛 값은 탭 하나 분량이라 버려도 무해).

**소유권 규칙:** `translationState`는 **background만 접근한다.** popup은 쓰지 않는 것은 물론, 읽기도 §2의 `get-session-state` 질의로 대체되어 storage를 직접 만지지 않는다.

- 동시 세션 2개가 같은 storage 객체를 read-modify-write하면 유실 가능 → background 안의 promise 체인 뮤텍스 헬퍼 하나로 쓰기를 직렬화.
- popup이 직접 storage를 지우던 곳(Undo 완료, 에러)은 background 소관으로 이동.
- Undo 정리: content의 `'undone'`은 `chrome.runtime.sendMessage` 브로드캐스트라 background에도 도착 — background가 `sender.tab.id`(위조 불가)로 해당 엔트리를 지운다.

content.js는 무변경.

## 2. 메시지 프로토콜

| 방향 | 메시지 | 변경 |
|---|---|---|
| popup → background | `start-translate` | 무변경 (이미 tabId 있음) |
| popup → background | `cancel-translate` | **`tabId` 추가** |
| popup → background | `get-session-state` (**신설**) | `{tabId}` → 응답 `{status: 'inProgress'\|'done'\|null, percent, text}` |
| background → popup | `progress` | **`tabId`, `percent` 추가** (기존 current/total/segment 유지 — percent는 background가 페이지 바용으로 이미 계산하던 값 재사용, popup 자체 계산 제거) |
| background → popup | `done` / `error` | **`tabId` 추가** |
| content → 브로드캐스트 | `undone` | 페이로드 무변경 — 수신자가 `sender.tab.id`로 판별 |
| background → content | 전부 | 무변경 (`tabs.sendMessage`가 원래 탭 지정) |

**popup 라우팅:**

- 팝업 오픈 시 `chrome.tabs.query`로 `currentTabId` 1회 확보 (버튼마다 query하던 것 통일).
- `onMessage` 첫 줄 필터: `progress`/`done`/`error`는 `message.tabId !== currentTabId`면 무시, `undone`은 `sender.tab.id !== currentTabId`면 무시.
- 버튼 상태 복원: storage 직접 읽기 대신 `get-session-state` 질의 하나로 통일 — `'inProgress'`면 Cancel(+진행률 즉시 표시), `'done'`이면 Undo(+Translate), null이면 기본. background가 sessions(메모리)와 translationState(storage)를 합쳐 응답하므로 "storage엔 inProgress인데 세션이 죽은" 유령 상태도 여기서 걸러진다.

페이지 하단 progress bar는 무변경.

## 3. 수명주기

| 순간 | 처리 |
|---|---|
| 탭 닫힘 | `chrome.tabs.onRemoved`: 세션 abort + delete, state 엔트리 삭제 |
| 페이지 이동/새로고침 | `chrome.tabs.onUpdated`에서 `changeInfo.status === 'loading'`이면 탭 닫힘과 동일 처리. (기존 버그도 함께 수정: done 상태로 페이지 이동하면 새 페이지에서 Undo 버튼이 헛되이 뜨던 것) |
| background 재기동 | 기동 sweep 1회: `chrome.tabs.query({})`로 열린 탭 대조 → (a) 닫힌 tabId 엔트리 삭제, (b) `'inProgress'`인데 세션 없음(유령) 삭제, (c) `'done'`은 유지(DOM 번역이 살아있을 수 있음). 폐지된 옛 키 2개도 이때 제거 |

## 4. 에러/취소 처리

**세션 스레딩:** `signal` 파라미터를 `session` 파라미터로 교체 —
`filterUnits(units, settings, session, tabId)`, `translateItems(items, settings, effectiveLang, session, tabId, silent)`, `callLMStudioApi(..., session, ...)`.
signal은 `session.abortController.signal`, 취소 판별은 `session.cancelled`.

취소 판별 교체 지점 3곳: `handleStartTranslate` catch의 `isUserCancel`, `filterUnits` catch의 취소 rethrow(fail-open 예외), `callLMStudioApi` retry 루프의 즉시 탈출. 모두 `err.name === 'AbortError' && session.cancelled`.

**종료 경로별 정리 (모두 해당 세션만):**

| 경로 | sessions | translationState | 메시지 |
|---|---|---|---|
| 정상 완료 | delete | `'done'` | `done` + tabId |
| 에러 | delete | 엔트리 삭제 | `error` + tabId |
| 사용자 취소 | delete | 엔트리 삭제 | `error`('번역이 취소되었습니다.') + tabId |
| 탭 닫힘/이동 | abort + delete | 엔트리 삭제 | 없음 |

- `cancel-translate`가 세션 없는 tabId로 오면 no-op (idempotent).
- 공유 가변 전역이 사라지므로 한 세션의 실패가 다른 세션에 영향을 줄 경로가 없다.
- 취소 완료가 빨간 에러 박스로 뜨는 기존 알려진 이슈는 범위 밖 (유지).

## 5. 테스트 전략

**JSC 하니스 (자동):**

1. 기동 sweep을 순수 함수로: `sweepTranslationState(state, openTabIds, sessionTabIds) → 정리된 state`. 케이스: 닫힌 탭 삭제 / 유령 inProgress 삭제 / 세션 없어도 done 유지 / 빈 state.
2. `get-session-state` 응답 조립을 순수 함수로: `resolveSessionState(hasSession, storageValue, progress) → {status, percent, text}`. 세션 있음 우선, 유령이면 null 규칙.
3. 문자열 수준 배선: `sessions.delete` 사용, progress 메시지에 tabId/percent, `session.cancelled` 존재 + 옛 트릭 `abortController === null` **부재**(negative), `tabs.onRemoved`/`tabs.onUpdated` 등록.
4. 기존 테스트 갱신: `translateItems` 시그니처 문자열(signal → session), `filterUnits` 취소 rethrow 문자열.

**수동 E2E (Safari, 탭 2개):**

1. 탭 A(긴 페이지) 시작 → 탭 B도 시작 → 둘 다 각자 진행률로 완료
2. A 진행 중 B 팝업 열기 → A 진행률이 B에 안 뜸
3. 동시 진행 중 B Cancel → B만 취소, A 계속
4. A 완료 후 B 완료 → A 팝업에 Undo 유지, A Undo → A만 복원
5. 번역 중 팝업 재오픈 → 진행률 즉시 복원
6. 번역 중 탭 닫기 → 에러 없이 정리, 다른 탭 무영향
7. done 상태에서 페이지 이동 → Undo 버튼 사라짐

popup.js는 하니스가 없어 라우팅 필터(한 줄)는 수동 E2E로 커버.

## 범위 밖 / 후속

- **배치 동시 처리** (탭 내 병렬 요청): 독립 기능. 접점은 세션 signal 공유(자연 합류)와 전역 요청 예산(후속 결정) — 세션 구조 위에 얹는다.
- **문맥 주입** (앞뒤 요약): 동시 처리와 상호 배타 또는 원문 기반 절충 필요. dedup 범위 재검토와 함께 별도 설계.
- 취소 메시지의 에러 스타일 표시 개선 (기존 알려진 이슈).
