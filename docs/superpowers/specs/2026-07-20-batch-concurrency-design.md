# 배치 동시 처리(전역 요청 예산) 설계

날짜: 2026-07-20
상태: 승인됨 (섹션별 토론 후 확정)

## 배경과 문제

batch 모드의 그룹 요청(`translateItems#requestGroups`)과 필터 그룹 요청(`filterUnits`)이 순차 for 루프다. LM Studio가 병렬 추론(parallel requests)을 지원하는 환경 — 그리고 향후 vLLM/Ollama — 에서는 동시 요청으로 벽시계 시간을 줄일 수 있는데, 클라이언트가 한 번에 하나씩만 보내서 이득을 못 얻는다.

전제 확인: 서버가 순차 큐잉만 하면 동시 발사는 이득이 거의 없다(왕복 지연 제거뿐). 사용자 환경은 LM Studio 병렬 설정 사용 + 미래 백엔드 교체 예정 — **지금 체감 + 미래 배선 둘 다**가 목적이므로 옵션화한다.

## 결정 요약

| 결정 | 선택 |
|---|---|
| 구현 형태 | **전역 세마포어** — 모든 LM Studio fetch를 감싸고, 루프는 전 그룹 동시 발사 (안 A. 루프별 워커 풀·전역 큐 대안은 기각 — 전역 예산 불가/기계장치 과다) |
| 예산 스코프 | **전역** — 탭(세션) 수와 무관하게 서버로 나가는 동시 요청 총합이 N |
| 예산 적용 범위 | **전부 공유** — 번역 그룹 + 필터 그룹 + 브리프 요청 모두 같은 세마포어 |
| 병렬화 대상 | 번역 그룹(메인 + 누락 재요청 패스) + 필터 그룹. 브리프는 단건이라 해당 없음 |
| 설정 | `maxConcurrentRequests: 1` (기본 1 = 기존 순차 동작과 사실상 동일, opt-in) |
| 에러 의미론 | **(a) 현재 유지** — 그룹 확정 실패 시 미발사 중단·진행분 완주 후 폐기·첫 에러 rethrow로 세션 실패. "실패 그룹을 누락으로 강등해 재시도 패스로 회복"하는 관대한 대안(b)은 순차 모드 의미론까지 바꾸므로 범위 밖 후속 검토 |

## 1. 전역 세마포어와 설정

**설정**: `maxConcurrentRequests: 1`. 클램프는 `effectiveMaxConcurrent(settings)` 순수 함수 — 0 이하/미설정 → 1, 상한 16. popup 설정 폼에 number input(힌트: "LM Studio 서버의 병렬 처리 설정과 맞출 것").

**세마포어 모듈** (`background.js` 최상위):

```js
function createLlmSemaphore(initialLimit) { ... }
const llmSemaphore = createLlmSemaphore(1);
```

- **콜백 기반 동기 코어**: `acquire(cb)`는 슬롯 확보 시점에 `cb(release)`를 **동기 호출**. 호출부는 `await new Promise((res) => llmSemaphore.acquire(res))` 형태로 사용. 내부는 타이머·마이크로태스크 없는 순수 동기 상태 전이 — JSC 하니스의 동기 러너로 그대로 테스트 가능 (프로미스 코어였다면 async 러너 개조가 필요한데 osascript JXA의 이벤트 루프 보장이 불확실)
- **FIFO 대기열**: 먼저 acquire한 쪽이 먼저 슬롯을 받음. N=1이면 발사 순서가 보존되어 기존 순차 동작과 동등
- **`setLimit(n)`**: 상향 시 대기자 즉시 깨움, 하향 시 새 배정만 축소(이미 잡힌 슬롯은 자연 반납). 세션 시작 시(`handleStartTranslate`) `llmSemaphore.setLimit(effectiveMaxConcurrent(mergedSettings))` 호출 — 설정은 전역 storage라 마지막 시작 세션의 값이 곧 현재 설정값
- **release 중복 호출 방어**: 같은 release가 두 번 불려도 inUse가 이중 감소하지 않음

**슬롯 적용 지점 (정확히 3곳)**: `callLMStudioApi`의 retry 루프 안 fetch, `filterUnits`의 그룹 fetch, `buildContextBlock`의 브리프 fetch. fetch 한 번 = 슬롯 한 번, 반납은 **무조건 finally**.

## 2. 루프 병렬화와 진행률

**`translateItems#requestGroups`** — 순차 for → 전 그룹 동시 발사:

```
그룹마다 async 태스크 → 전 태스크 완주 대기
태스크: aborted 확인 → acquire → aborted 재확인 → fetch → 파싱·수집 → release(finally) → 진행률 보고
```

- **첫 실패 시 발사 중단**: 루프 스코프 `aborted` 플래그 + 첫 에러 기록. 미발사(슬롯 미확보) 태스크는 acquire 직후 플래그를 보고 슬롯 반납 후 조용히 종료. 전 태스크 완주 후 기록된 첫 에러를 rethrow — 진행 중 요청이 세마포어를 영구 점유하는 누수가 구조적으로 불가능
- **진행률은 완료 순서 기준**: `done += group.length` 누적, `percent = done/items.length`(단조 증가), 텍스트 `${완료 그룹 수}/${groups.length} 요청 완료`. `session.progress` 기록·메시지 형식 무변경
- **누락 재요청 패스**: 메인 전체 완주 후 실행(현행 유지), 재패킹 그룹도 같은 병렬 메커니즘
- **full 모드**: 그룹 1개 → 자연 no-op, 분기 불필요

**`filterUnits`** — 같은 동시 발사 구조, 단 `aborted` 플래그 **없음**: 그룹 실패는 fail-open(전원 YES)이라 태스크가 자기 에러를 자기가 삼킴. 사용자 취소 rethrow는 현행 유지 — 취소 시 전 태스크가 각자 AbortError를 맞고 첫 rethrow가 전파. 진행 표시 `번역 전 전처리 중… (g/G)`도 완료 순서 카운트로.

**순서 무관성**: `filterUnits`의 `allDecisions` 병합은 그룹 배열 인덱스(`g`) 기반이라 완료 순서와 무관 — 태스크에 `g`를 캡처해 넘기면 병합 로직 무변경. `translateItems` 수집도 `translations.set(u.id, ...)`라 순서 무관.

## 3. 에러·취소 경로

| 상황 | 동작 |
|---|---|
| 그룹 확정 실패 (retry 소진) | `aborted` → 미발사 조용히 종료, 진행분 완주 후 폐기 → 첫 에러 rethrow → 세션 에러 (오늘과 동일 결과) |
| 사용자 취소 | `session.abortController.abort()` → 진행 중 fetch 즉시 AbortError, 슬롯 대기 태스크는 슬롯 확보 후 fetch가 시작 전에 abort(결합 신호가 이미 aborted). 판별 조건 `err.name === 'AbortError' && session.cancelled` 무변경 |
| 탭 닫힘/이동 | 취소와 동일 (`cleanupTab` → `cancelSession`) |
| 세션 A 실패/취소 중 세션 B 진행 | A의 슬롯이 finally로 반납 → B 대기자가 정상 승계, 굶주림 없음 |

**불변식**: 슬롯 반납은 무조건 finally — 성공/HTTP 에러/AbortError/파싱 예외 전부. 깨지면 한도가 영구 감소하는 조용한 누수 (N=1 기본값에선 확장 전체 정지).

**타임아웃 상호작용**: 슬롯 대기 시간이 타임아웃에 포함되면 안 됨 — 타임아웃 타이머(`setTimeout(() => controller.abort(), timeout)`) 시작을 **슬롯 확보 후**로 순서 조정. 안 그러면 N=1에서 뒤쪽 그룹이 자기 차례 전에 타임아웃 오판.

## 4. 테스트 전략

**JSC 하니스 (자동)**:

1. `createLlmSemaphore` 동기 상태 전이: 한도 2에 acquire 3회 → 2개 즉시·1개 대기 / release → FIFO 승계 / `setLimit` 상향 → 대기자 깨움, 하향 → 새 배정만 축소 / release 중복 호출 방어
2. `effectiveMaxConcurrent`: 미설정·0·음수 → 1, 16 초과 → 16
3. 문자열 배선: acquire가 3개 fetch 지점에 존재 + release가 finally에 존재, 전 그룹 동시 발사 + aborted 플래그(translateItems만), 타이머 시작이 acquire 뒤, `handleStartTranslate`의 `setLimit`, 설정 리터럴 2곳 + popup 4곳의 `maxConcurrentRequests`

**수동 E2E (Safari + LM Studio 병렬 설정 on)**:

1. `maxConcurrentRequests: 4` + 긴 페이지 batch → 서버 로그에서 동시 4 요청 확인 + 체감 속도
2. 기본값 1 무회귀 — 설정 안 건드리면 오늘과 동일한 순차 처리
3. 병렬 진행 중 Cancel → 즉시 전체 중단
4. **탭 2개 동시 번역(병렬 4)** → 서버 동시 요청 총합 ≤ 4 (전역 예산 핵심 검증, LM Studio 개발자 로그 타임스탬프로 확인), 두 탭 모두 정상 완료
5. 진행률 바가 병렬 완료 순서에서도 단조 증가

## 범위 밖 / 후속

- **관대한 에러 회복(b)**: 실패 그룹을 누락으로 강등해 재시도 패스로 회복 — 순차/병렬 공통의 독립 개선으로 별도 검토
- 세마포어 공정성 고도화(세션 간 라운드로빈): 큰 세션이 대기열을 선점하는 문제 — 서버 큐에서도 동일하게 발생하는 일이라 현재는 FIFO로 충분
