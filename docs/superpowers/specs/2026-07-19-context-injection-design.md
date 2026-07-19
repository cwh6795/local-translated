# 문맥 주입(문서 전역 컨텍스트) 설계

날짜: 2026-07-19
상태: 승인됨 (섹션별 토론 후 확정)

## 배경과 문제

batch 모드에서 `packUnits()`가 만든 그룹은 시스템 프롬프트 + 번호 라인만 들고 독립 요청된다. 모델은 그룹 경계 밖을 전혀 모르므로:

- **용어·톤 비일관**: 같은 단어가 그룹마다 다르게 번역되고(예: container → 컨테이너/용기 혼용), 존댓말/문어체가 그룹마다 흔들린다
- **글 종류 오해**: 기술 문서를 소설투로, 뉴스를 구어체로 옮기는 등 문서 성격을 모른 채 번역한다

둘 다 "그룹마다 다른 문맥"이 아니라 "이 문서가 무엇인지"를 모든 그룹에 동일하게 알려주면 해결되는 문제다.

## 결정: 문서 전역 컨텍스트 (2층 구조)

검토한 재료 4가지 중 **문서 전역 컨텍스트**를 채택. 이웃 원문 슬라이딩 윈도우(문단 흐름용), 앞 그룹 번역 결과 참조, 누적 요약은 채택하지 않음 — 목표 문제 2가지에 불필요하고, 뒤 2개는 순차 의존 체인을 만들어 향후 배치 동시 처리와 상호 배타이기 때문.

전역 컨텍스트의 구조적 이점 2가지:

1. **배치 동시 처리와 호환** — 세션 시작 시 1회 확정되어 모든 그룹에 동일 주입, 의존 체인 없음
2. **dedup 규칙 유지** — 모든 유닛에 동일한 문맥이므로 "같은 원문 = 같은 문맥 = 같은 번역"이 여전히 성립. CLAUDE.md의 "문맥 주입 시 dedup 범위 재검토" 항목은 이 선택으로 통과 (그룹별 상이 문맥을 골랐다면 깨졌음)

## 1. 컨텍스트 블록의 구성과 생성

**컨텍스트 블록** = 세션당 1회 조립되는 문자열, 2층:

```
[Document info]                    ← 항상 (비용 0, chrome.tabs.get)
Title: Understanding Docker Containers
Site: docs.docker.com

[Translation brief]                ← 브리프 생성 성공 시에만
Genre: technical documentation
Tone: 격식체 (해요체가 아닌 문어체)
Glossary:
- container = 컨테이너
- image = 이미지
```

- **메타데이터 층**: `chrome.tabs.get(tabId)` → `tab.title` + URL hostname. content.js 무변경. 실패 시 이 층 생략
- **브리프 층** (`buildContextBrief`, `filterUnits`와 동형 구조):
  - 입력: 제목 + 필터 통과 유닛(`filterEnabled: false`면 추출 유닛 전체) 앞쪽 ~1500자 샘플 (마커는 background판 `stripMarkers`로 벗겨 평문화)
  - 요청: `temperature: 0`, `reasoning_effort: 'none'`, 타임아웃은 filter와 동일 규칙 (`apiTimeout` 설정값 또는 30초)
  - 출력: Genre/Tone/Glossary 고정 라인 포맷, 글로서리 최대 15개
  - **fail-open**: 타임아웃·파싱 불가·800자 초과(잘라내지 않고 통째 폐기) → 브리프 층 생략, 메타데이터 층만 주입 (안 1 수준으로 우아한 강등). 단 사용자 취소(`AbortError` + `session.cancelled`)는 삼키지 않고 전파
- 생성 시점: `filterUnits` **후** (필터가 걸러낸 쓰레기가 샘플에 안 섞이도록), `detectLanguage`/`translateItems` **전**
- 세션당 1회 — 동적 콘텐츠 재번역은 새 세션이므로 그때 새로 생성

**알려진 트레이드오프**: 글로서리는 모델이 스스로 뽑는다. 역어를 이상하게 정하면 그 오역이 전체에 일관 적용되는 양날의 검 — "일관된 오역이 비일관된 혼용보다 낫다"로 판단하고 수용.

## 2. 주입 위치와 프롬프트 형식

컨텍스트 블록은 **시스템 프롬프트에만** 넣는다. user 메시지는 순수 번호 라인 유지 (참고 정보와 입력 텍스트 혼동 방지 — 컨텍스트까지 번역하거나 라인 수를 깨는 사고의 최대 리스크 지점).

시스템 프롬프트 내 위치 — 스타일·마커 단락 뒤, 포맷 규칙 단락 **앞**:

```
You are a professional translator. ...      (무변경)
Translate naturally, ... 마커 보존 단락       (무변경)
Context about the document (REFERENCE ONLY — never translate or output this section):
<컨텍스트 블록>
Use the glossary renderings consistently whenever these terms appear.
Return the translations in the EXACT same format: ...  (무변경)
CRITICAL: You MUST return exactly ${N} lines, ...       (무변경, 맨 끝 유지)
```

규칙 3가지:

1. **포맷 규칙 단락과 `CRITICAL: 정확히 N줄` 재강조는 문구·위치 불변** — recency 절충 구조 보존. 이 위치는 KV 캐시로도 최적: 세션 중 가변값은 맨 끝 `${N}` 하나뿐이라 "고정 prefix + 가변 꼬리" 구조가 유지됨
2. 블록 첫 줄에 **REFERENCE ONLY — never translate or output** 명시 — 글로서리 라인이 출력에 새는 사고 방지
3. 컨텍스트 없으면(off 또는 전층 실패) 블록 통째 생략 → **현재 프롬프트와 바이트 단위 동일** (off 시 회귀 0)

**회귀 테스트 의무**: 시스템 프롬프트 증가 변경이므로 CLAUDE.md 경고대로 **작은/약한 모델 + full mode + 항목 많은 페이지**로 인덱스 누락 회귀 테스트 필수. 재발 시 글로서리 개수 축소로 조정.

브리프 생성 요청 자체는 전용 프롬프트 사용 (라인 포맷 제약 없음).

## 3. 파이프라인 배선과 설정

**설정**: `contextEnabled: true` 추가 (기본 on, `filterEnabled`와 동형). popup 설정 폼에 체크박스. off면 브리프 왕복·메타데이터 층·프롬프트 변경 전부 없음.

**`handleStartTranslate` 흐름**:

```
extract-units → filterUnits → [신규] buildContextBlock → detectLanguage → translateItems
```

- `buildContextBlock(filteredUnits, settings, session, tabId)` → 컨텍스트 블록 문자열 또는 `null`
- 브리프 생성 중 페이지 하단 바: `"문서 분석 중…"` (percent 0 고정 — 필터 표시와 같은 패턴)

**시그니처 스레딩** (tab-sessions의 session 스레딩과 같은 방식):

- `translateItems(items, settings, effectiveLang, session, tabId, silent, contextBlock)`
- `callLMStudioApi(texts, sourceLang, settings, session, contextBlock)`
- **폴백 회복 라운드(파이프라인 §8)의 `translateItems` 재호출에도 같은 contextBlock 전달** — 노드 세그먼트야말로 문맥 부재로 저하되는 경로라 더 도움됨

**기타**:

- background.js에 `stripMarkers` 소형 복제 (`countUnicodeRange` 중복과 같은 성격 — 공유 모듈 후보에 합류)
- 브리프 요청도 `session.abortController` 신호 사용, 취소 시 즉시 전파
- 컨텍스트 블록은 `handleStartTranslate` 지역 변수 (session 객체·storage 저장 불필요)

## 4. 테스트 전략

**JSC 하니스 (자동)** — 순수 함수 추출:

1. `parseBrief(rawResponse)`: 정상 파싱 / 글로서리 15개 초과 절단 / 800자 초과 → null / Genre·Tone 없는 잡답 → null / 코드펜스 제거
2. `composeContextBlock(meta, brief)`: 2층 조합 / 메타만(강등) / 둘 다 없음 → null / REFERENCE ONLY 헤더 포함
3. `buildSystemPrompt(sourceLangLabel, contextBlock, count)` (**신규 추출** — `callLMStudioApi` 인라인 템플릿을 순수 함수로): **`contextBlock=null`이면 현재 프롬프트와 문자열 완전 일치** (off 시 무회귀를 코드로 박제), 컨텍스트 있을 때도 CRITICAL 라인이 맨 끝
4. background판 `stripMarkers`: content판과 동일 케이스
5. 문자열 수준 배선: 시그니처에 contextBlock 존재, 폴백 라운드 전달, 브리프 요청의 session 신호, 취소 rethrow

(3의 프롬프트 추출은 무관 리팩터링이 아니라 "off 시 무회귀" 자동 증명의 최소 수단으로 범위에 포함)

**수동 E2E (Safari)**:

1. 실제 기술 문서에서 그룹 경계 넘는 용어 일관성 확인 (기능 존재 이유 검증)
2. 작은/약한 모델 + full mode + test-page.html — 인덱스 누락 회귀 (§2 의무)
3. 체크박스 off → 현재와 동일 동작 (콘솔 REQUEST JSON 덤프로 비교)
4. 번역 중 취소 — 브리프 생성 단계 취소도 즉시 중단

## 범위 밖 / 후속

- **이웃 원문 슬라이딩 윈도우** (문단 흐름·대명사 해석): 이번 목표 문제에 불필요, 필요해지면 별도 설계 (동시 처리와 호환되는 유일한 그룹별 문맥 재료)
- **배치 동시 처리**: 독립 기능. 전역 컨텍스트는 의존 체인을 만들지 않으므로 충돌 없음
- 글로서리 사용자 편집 UI (모델이 정한 역어를 사용자가 고치는 기능): YAGNI, 필요성 확인 후
