# iOS 이식성 스파이크

`docs/ios-portability.md` §5의 **미검증 항목 1·2**만 실기로 확인하는 최소 확장. 본 확장과 코드를 공유하지 않는 **버리는 코드**다. 검증이 끝나면 결과를 `docs/ios-portability.md`에 적고 이 디렉터리는 지워도 된다.

측정 대상은 둘뿐:

1. **LAN 평문 HTTP `fetch`가 되는가** — 안 되면 ATS인지 LNP인지 판별
2. **비영속 background가 실제로 몇 초 사는가**

여기서 ①이 실패하면 이식 자체가 무의미하므로, 본 확장을 옮기는 작업(persistent background 제거 등)은 **이 결과를 보고 나서** 결정한다.

---

## 진행 기록

| 단계 | 상태 | 결과 |
|---|---|---|
| 맥 sanity check (Safari 26 임시 확장) | ✅ 완료 | **PASS** — 타깃은 LAN IP. 즉 서버 바인딩·스파이크 코드 모두 정상 |
| iOS 1차 (Info.plist 키 **없이**) | ✅ 완료 | **PASS** — LAN 평문 HTTP `fetch` 성공. plist 키 **없이** 됐다는 게 핵심: 확장의 네트워크는 호스트 앱의 ATS/LNP 설정과 무관하게 Safari 컨텍스트에서 나간다는 뜻 |
| iOS 2차 (plist 키 추가 후) | ⬛ 불필요 | 1차가 PASS라 생략 |
| 긴 POST 완주 여부 (4-C) | ✅ 완료 | **3건 완주 후 4건째 중단**, 3회 재현. 요청당 8~10초 |
| background 수명 실측 | ✅ 완료 | **25~30초** (iOS 18.7). 활동 중에도 죽음, 자동 부활 없음 |

| content 루프 검증 (4-D) | ✅ 완료 | **깨우기 성립.** 60초 공백 4회차 전부 `bootId` 상이, 기상 비용 38~163ms |
| keepalive (4-E) | ✅ 완료 | **가설 성립.** OFF 30초 사망 / ON 59초 완주(핑 5회, 부팅 1개) |

**🏁 측정 종료 — 구조적 블로커 전부 해소.** 원시 데이터와 해석은 `docs/ios-portability.md` §0, 설계 방향은 같은 문서 §2. 이 디렉터리는 이제 지워도 된다(`git rm -r spike`).

§0~4-C의 원시 데이터와 해석은 `docs/ios-portability.md` §0에 옮겨 적었다.

## 4-D단계 — content script 주도 루프 (재설계안의 핵심 가정)

4-C에서 나온 결론은 "background는 25~30초마다 죽고 자동 부활하지 않는다"였다. 제안된 해법은 **루프와 상태를 content script로 옮기고 background를 fetch 대행 워커로 강등**하는 것인데(`docs/ios-portability.md` §2), 이게 성립하려면 검증돼야 할 가정이 하나 있다:

> **content script의 `runtime.sendMessage`가 죽은 background를 매번 깨우는가?**

여기서 막히면 설계안이 통째로 무의미하므로 문서를 쓰기 전에 이걸 먼저 잰다.

**실행**: 일반 웹페이지 탭(확장 페이지나 빈 탭 말고)에서 팝업 → 반복 횟수 `10` → **content 루프 실행** → **팝업 닫고 탭은 그대로 둔다.**

> **⚠️ 새 파일을 만들었으면 Xcode 프로젝트에 등록부터 하라.** converter는 웹 자산을 `spike/` **원본 경로로 참조**하게 등록한다(`path = ../../../claude_lmstudio_35b/spike/popup.js`). 그래서 *기존 파일 수정*은 자동 반영되지만 **변환 이후 새로 만든 파일은 등록 자체가 없어** 번들에 안 들어간다. manifest만 최신이라 "선언은 있는데 파일이 없는" 상태가 되고, 증상은 `content script 무응답`으로 나타난다 — 새로고침으로는 절대 안 고쳐진다.
>
> 확인: `ls "<DerivedData>/Build/Products/Debug-iphoneos/LT Spike Extension.appex"` 에 그 파일이 있는지.
> 등록: Xcode → File → Add Files… → **"Copy items if needed" 체크 해제**(원본 참조 유지) → target `LT Spike Extension` 체크.
>
> **"일반 웹페이지 탭에서 열 것"이 뜬다면** — content script는 페이지가 *로드될 때* 주입된다. 확장을 재설치한 뒤 이미 열려 있던 탭에는 안 들어가 있으므로 **그 탭을 새로고침**해야 한다. 그래도 안 되면 **진단** 버튼을 눌러 어느 층에서 끊기는지 볼 것:
>
> | 진단 결과 | 원인 |
> |---|---|
> | `활성 탭을 못 찾음` | `chrome.tabs.query`가 빈 결과 — 팝업이 탭 컨텍스트를 못 잡음 |
> | `content script 무응답` | 주입 안 됨. ① 탭 새로고침 ② iOS 설정 → 앱 → Safari → 확장 → LT Spike에서 **해당 사이트 접근이 "허용"**인지 확인 (이전 단계의 프로브는 전부 background에서 돌아 사이트 권한이 필요 없었으므로, 여기서 처음 문제가 드러날 수 있다) |
> | `content script 정상` | 정상. 그대로 루프 실행 | 약 90초 — background 수명의 3배가 넘는 시간이라, 구조가 성립한다면 도중에 반드시 몇 번 죽었다 살아나야 한다.

**판정** — 핵심 숫자는 표의 `bootId` 열이다. background가 응답마다 자기 부팅 ID를 실어 보내므로, 이 값이 도중에 바뀌면 그 사이 죽고 다시 태어났다는 직접 증거다.

| 결과 | 의미 |
|---|---|
| **PASS** (부팅 2개 이상) | **가정 성립.** 죽어도 다음 메시지가 깨우고 루프가 이어진다 → 재설계 착수 가능 |
| **PASS-UNTESTED** (부팅 1개) | 전부 완주했지만 background가 안 죽었다. 메시지가 유휴 타이머를 계속 리셋한 것 — 좋은 소식이나 **깨우기는 시험조차 안 됨**. 공백을 60초로 주고 재시도 |
| **WAKE-FAIL** | content script가 background를 못 깨웠다. **설계안 폐기**, 다른 방향 필요 |
| PARTIAL | 깨우기는 되는데 fetch가 실패. 서버/타임아웃 쪽을 볼 것 |

**1차 결과 (2026-07-26): `PASS-UNTESTED`.** 30/30 완주, 오버헤드 평균 6ms, 부팅 1개로 4분 5초 생존. 해석은 `docs/ios-portability.md` §0. → 공백 60초로 3차 측정 필요.

### 반복 사이 공백

가운데 입력칸이 **반복 사이 공백(초)**이다. `0`이면 연속(1차 측정 조건). 유휴 수명(25~30초)을 넘는 값을 주면 background가 확실히 죽으므로, 다음 메시지가 되살리는지가 `bootId` 열의 변화로 직접 보인다.

권장: **반복 `5` · 공백 `60`** (약 5분 40초). `bootId`가 회차마다 바뀌면 깨우기가 되는 것이고, 그때의 `오버헤드` 열이 곧 **기상 비용**이다 — 1차의 1~3ms와 비교하면 죽은 상태에서 깨우는 데 얼마가 더 드는지 나온다.

`오버헤드` 열은 왕복 시간에서 background가 보고한 fetch 시간을 뺀 값 = **깨우기 + 메시징 비용**이다. 이게 그룹당 수백 ms를 넘으면 재설계의 실질 비용이 되므로 같이 기록할 것.

**맥 기준선이 LAN IP로 PASS**라는 게 중요하다 — 아이폰에서 실패하면 서버 문제일 가능성이 제거되어 원인이 iOS 한쪽으로 좁혀진다.

---

## 판정 원리

`docs/ios-portability.md`엔 "에러 메시지로 ATS/LNP를 구분"이라고 적혀 있으나, Safari의 `fetch` 실패는 대개 `TypeError: Load failed`로 뭉개져 문구만으로는 못 가른다. 그래서 **프로브 3개의 성공/실패 조합**으로 판정한다.

| 타깃 (LAN http) | 대조군 (공개 http) | 대조군 (공개 https) | 판정 | 의미 |
|---|---|---|---|---|
| OK | — | — | **PASS** | 최대 블로커 통과 |
| FAIL | FAIL | OK | **ATS** | 평문 HTTP 전면 차단 |
| FAIL | OK | OK | **LNP** | 로컬 네트워크만 차단 |
| FAIL | — | FAIL | **UNKNOWN** | 확장 권한/네트워크 자체 문제 |

---

## ⚠️ 먼저: 서버 바인딩부터 확인 (안 하면 오판한다)

LM Studio가 `127.0.0.1`에만 바인딩돼 있으면 LAN IP로 못 붙는데, 이 스파이크는 그걸 **LNP로 오판한다.** 아이폰을 꺼내기 전에 맥에서 먼저:

```sh
ipconfig getifaddr en0                       # 맥의 LAN IP 확인 (유선이면 en1 등)
curl -s http://<LAN_IP>:1234/v1/models | head -c 200   # LAN IP로 응답 오는지
```

여기서 실패하면 iOS 문제가 아니다. LM Studio 서버 설정에서 로컬 네트워크 서빙(0.0.0.0 바인딩)을 켤 것.

---

## 0단계 — Xcode 설치

이 맥엔 지금 Command Line Tools만 있다 (`xcode-select -p` → `/Library/Developer/CommandLineTools`). iPhone은 macOS와 달리 "임시 확장 프로그램 추가"가 없어 **앱 번들이 강제**되므로 Xcode가 필요하다.

App Store에서 Xcode 설치(10GB+) 후:

```sh
sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
xcrun safari-web-extension-converter --help    # 플래그는 여기서 확인
```

## 1단계 — 맥에서 먼저 sanity check (Xcode 없이)

아이폰으로 가기 전에 스파이크 자체가 멀쩡한지 맥에서 본다. Safari → 설정 → 개발자 → **임시 확장 프로그램 추가…** → 이 `spike/` 폴더 선택.

툴바 아이콘 → 타깃 URL 입력(`http://<LAN_IP>:1234/v1/models`) → **프로브 실행**. 맥에선 **PASS**가 나와야 정상이다. 안 나오면 스파이크 코드나 서버 문제지 iOS 문제가 아니다.

> Safari를 종료하면 임시 확장은 자동 언로드된다. 개발용이라 그렇다.

## 2단계 — iOS 프로젝트 생성

```sh
xcrun safari-web-extension-converter spike \
  --app-name "LT Spike" \
  --bundle-identifier com.wony.ltspike \
  --project-location ../lt-spike-xcode
```

`--ios-only` 같은 플래그로 타깃을 좁힐 수 있으나, 설치된 Xcode 버전의 `--help`로 실제 플래그명을 확인할 것 (여기선 미검증).

> **1차 실행은 Info.plist를 손대지 않는다.** `NSLocalNetworkUsageDescription` / `NSAppTransportSecurity`를 처음부터 넣으면, 실패했을 때 "plist가 확장에 상속이 안 된 것"인지 "상속은 됐는데 그래도 차단된 것"인지 구분할 수 없다. 통제 변인을 하나씩만 움직인다 (4-B단계 참고).

## 3단계 — 아이폰에 설치 (무료 Apple ID)

**순서가 중요하다.** 무료 팀은 developer.apple.com 포털에서 기기 ID를 수동 등록할 수 없고, **물리적으로 연결된 기기만** 팀에 등록된다. 그리고 개발자 모드 토글은 연결 *전에는 설정 앱에 나타나지 않는다*.

1. **케이블로 아이폰 연결** (데이터 케이블. 충전 전용은 안 잡힘) → 아이폰 잠금 해제 → **이 컴퓨터를 신뢰** → 암호 입력
2. 잡혔는지 확인: `xcrun devicectl list devices` 또는 Xcode → Window → Devices and Simulators (⇧⌘2)
3. Xcode → 프로젝트 → Signing & Capabilities → Team에 본인 Apple ID 추가, "Automatically manage signing" 체크
4. Xcode 상단 destination을 **실제 아이폰 이름**으로 선택 — `Any iOS Device`로 두면 아래 에러가 난다
5. **Run** → 개발자 모드 필요 안내가 뜬다
6. 아이폰: 설정 → 개인정보 보호 및 보안 → **개발자 모드**(이제 보인다) 켜기 → 재부팅 → 잠금 해제
7. 다시 **Run**
8. 아이폰: 설정 → 일반 → VPN 및 기기 관리 → 개발자 앱 **신뢰**
9. 아이폰: 설정 → 앱 → Safari → 확장 프로그램 → LT Spike **켜기**, 웹사이트 접근 **허용**

> **`Your team has no devices from which to generate a provisioning profile.`**
> 기기가 연결·신뢰되지 않았거나, destination이 `Any iOS Device`일 때 뜬다. 에러가 안내하는 developer.apple.com 링크는 **무료 계정엔 해당 없음** — 포털 접근 권한이 없다. 1·4번을 확인할 것.
>
> 무선 디버깅은 최초 등록에 못 쓴다. 케이블로 한 번 등록해야 Wi-Fi 옵션이 생긴다.

> **무료 계정은 프로비저닝이 7일 만에 만료된다.** 만료되면 앱이 안 열리고 재설치(3-3부터)가 필요하다. 측정을 일주일 안에 끝내거나, 유료 계정($99/년)으로 올리면 1년.

## 4단계 — 측정

**① 네트워크**: Safari 툴바 → LT Spike → 타깃 URL 입력 → 프로브 실행 → 판정 확인.
LNP가 뜨면 아이폰에 로컬 네트워크 권한 프롬프트가 떴었는지, 설정 → 앱 → LT Spike에 "로컬 네트워크" 토글이 있는지 함께 확인할 것 (호스트 앱 Info.plist의 `NSLocalNetworkUsageDescription`이 확장에 상속되는지가 핵심 질문이다).

**② background 수명**: 팝업을 **닫고** 시간을 둔 뒤 다시 열어 "background 수명" 표를 본다. 새 기동 엔트리가 생겼다면 이전 부팅은 죽은 것이고, 그 `생존` 값이 실측 수명이다. 30초/1분/5분/30분 간격으로 몇 번 반복할 것.

> **주의**: 팝업을 여는 것만으로도 background가 깨어난다. 그래서 팝업은 storage를 직접 읽고, background에 메시지를 보내는 건 '프로브 실행' 버튼뿐이다.
>
> **측정 편향**: 5초마다 storage에 쓰는 하트비트 자체가 유휴 타이머를 늦출 수 있다. 여기서 나오는 수명은 **"활동 중인 background의 수명"**이고, 진짜 유휴 상태보다 길게 나올 가능성이 있다 — 즉 이 값은 낙관적 상한으로 읽어야 한다.

## 4-B단계 — plist 2차 측정 (1차가 PASS가 아닐 때만)

1차 판정이 ATS 또는 LNP였을 때만 한다. Xcode에서 **호스트 앱 타깃**의 Info.plist에 판정에 맞는 키를 넣고 다시 설치해 같은 프로브를 돌린다.

- LNP 판정 → `NSLocalNetworkUsageDescription` (문자열, 사용자에게 보일 설명)
- ATS 판정 → `NSAppTransportSecurity` → `NSAllowsLocalNetworking` 또는 해당 호스트 예외

읽어야 할 것은 판정이 **바뀌는지**다:

| 2차 결과 | 결론 |
|---|---|
| PASS로 바뀜 | 호스트 앱 plist가 확장에 **상속된다**. 본 확장 이식 시 같은 키를 넣으면 됨 |
| 그대로 실패 | **상속 안 됨.** 확장은 Safari 프로세스라 호스트 앱 설정이 안 닿는다는 뜻 — 우회를 새로 찾아야 하고, 이식 자체의 재검토 지점 |

플래그를 넣은 타깃/안 넣은 타깃을 번갈아 설치하므로, 무료 계정의 7일 만료 안에 두 번을 다 끝내는 게 좋다.

## 4-C단계 — 긴 POST (본 확장 이식 여부를 가르는 측정)

`GET /v1/models`가 뚫린 것과 `POST /v1/chat/completions`가 완주하는 것은 다른 명제다. 후자는 수 초~수십 초가 걸리고, **그 사이 background가 죽으면 요청도 같이 증발한다.**

팝업의 **긴 POST 실행(연속)** 버튼. 반복 횟수(기본 3)만큼 실제 형태의 번역 요청을 순차로 던진다. 모델명은 `/v1/models`에서 자동 탐지한다.

> **실행 후 반드시 팝업을 닫을 것.** 팝업이 열려 있으면 background가 계속 깨어 있어 측정이 낙관적으로 편향된다. 실제 번역 세션은 팝업이 닫힌 상태로 도는 게 정상이다. 시리즈는 팝업과 무관하게 이어지고, 나중에 팝업을 다시 열면 결과가 쌓여 있다.

판정 원리 — 요청 **시작**을 먼저 storage에 커밋하고 완료 시 갱신한다. background가 도중에 죽으면 완료 기록을 쓸 주체가 없으므로:

| 레코드 상태 | 의미 |
|---|---|
| `done` | 완주 |
| `failed` | 요청은 살아있었고 서버/타임아웃 실패 |
| `started`로 남음 + **그 뒤에 새 부팅 기록** | **요청 도중 background 사망** ← 찾는 것 |
| `started`로 남음 + 새 부팅 없음 | 아직 진행 중 |

결과 해석:

- **도중 사망 0건** → 세션을 배치 단위로 쪼개는 방향으로 이식 가능. 완주 시간의 최장값이 배치 크기 상한의 기준
- **도중 사망 발생** → 죽기까지 걸린 시간이 곧 배치 크기 상한. 그보다 잘게 쪼개고 결과를 즉시 커밋하는 설계가 필수

## 4-E단계 — keepalive (긴 단일 요청을 버틸 수 있는가)

4-D에서 "죽어도 깨운다"는 확인됐지만, **단일 요청이 유휴 수명을 넘기면 그 요청 자체가 증발한다.** in-flight fetch는 타이머를 리셋하지 않기 때문(`docs/ios-portability.md` §0). 로컬 LLM은 한 응답에 수 분이 걸릴 수 있으므로 이게 마지막 관문이다.

가설: 메시지 수신은 타이머를 리셋하므로(2차 측정), **긴 요청이 도는 동안 10초마다 별도 핑을 쏘면 살아남는다.**

**실행 — 반드시 두 조건을 다 돌려야 결론이 난다:**

1. `max_tokens` 입력(기본 2000) 확인 — 요청이 **35초 이상** 걸려야 시험이 성립한다. 짧게 끝나면 `TOO-SHORT`로 떨어지니 값을 올려 다시
2. **긴 요청 (keepalive 끔)** → 팝업 닫기 → 결과 확인. **`DIED`가 나와야 기준선이 잡힌다**
3. **긴 요청 (keepalive 켬)** → 팝업 닫기 → 결과 확인

| 끔 | 켬 | 결론 |
|---|---|---|
| `DIED` | `ALIVE` | **가설 성립.** 긴 요청도 버틴다 — 요청 길이 제약이 사라진다 |
| `DIED` | `DIED` | **핑으로 못 살린다.** 요청을 25초 안으로 쪼개는 제약 확정 (full 모드 금지 등) |
| `ALIVE` | `ALIVE` | 요청이 유휴 수명 안에 끝났거나 fetch가 타이머를 리셋한다 — `max_tokens`를 더 올려 재시도 |

`핑` 열은 보낸 핑 수, `부팅` 열은 그동안 관측된 서로 다른 bootId 수다. **켬 조건에서 부팅이 1개면 한 번도 안 죽은 것** = 성공.

## 5단계 — 결과 기록

`docs/ios-portability.md` §5의 항목 1·2를 실측값으로 교체하고, 판정에 따라:

- **PASS** → 4단계(persistent background 제거) 설계 착수. 측정된 수명이 세션 쪼개기 단위의 입력값이 된다
- **LNP** → 호스트 앱 plist / 권한 프롬프트 쪽을 더 파볼 여지 있음
- **ATS** → 평문 HTTP가 원천 차단이면 맥 서버에 TLS를 태우는(자체 서명 인증서 + 아이폰에 신뢰 설치) 훨씬 큰 우회가 필요 — 이식 재검토 지점
