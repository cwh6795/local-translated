# Local Translate - Korean (Safari Extension) — Requirements

## 목표
Safari Web Extension. 웹페이지의 텍스트를 로컬에서 돌아가는 LM Studio LLM을 이용해 한국어로 번역한다. 서버/클라우드 API 없이 완전히 로컬에서 동작.

## 기능 요구사항
- 툴바 팝업에서 "Translate to Korean" 버튼 클릭 시 현재 탭의 페이지 텍스트를 추출해 번역, 페이지에 주입
- 원문 언어 자동 감지(휴리스틱) 또는 수동 선택
- "Undo Translation"으로 원문 복원 가능
- 번역 진행률(배치 단위) 표시
- 설정 패널: LM Studio URL, 모델 이름, 배치당 세그먼트 수 — `chrome.storage.local`에 저장
- LM Studio 연결 상태를 팝업에 표시(연결됨/끊김)
- 페이지 내 스크립트/스타일/입력요소/코드블록 등은 번역 대상에서 제외

