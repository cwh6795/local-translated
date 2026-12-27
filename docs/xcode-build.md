# Xcode 프로젝트 — 생성·빌드·설치

macOS/iOS Safari에 설치 가능한 앱으로 포장하는 절차. **Xcode 프로젝트는 생성물이며 저장소에 두지 않는다** — 아래 명령 하나로 언제든 재생성된다. 진실의 원천은 이 repo의 `src/`다.

## 재생성

repo 루트에서:

```sh
xcrun safari-web-extension-converter src \
  --app-name "Local Translate" \
  --bundle-identifier com.wony.localtranslate \
  --project-location ../lt-xcode-all \
  --no-open --no-prompt
```

플랫폼 플래그를 **주지 않으면 iOS·macOS 타깃이 한 프로젝트에** 만들어진다(총 4개: 앱 × 2, 확장 × 2). 재생성 시 **잃는 것은 Xcode에서 지정한 Team(서명 설정)뿐**이며, 호스트 앱 Swift 코드는 이 프로젝트에서 손댄 적이 없다.

## 위치 제약 (중요)

변환기는 웹 자산을 **복사하지 않고 원본 경로로 참조**한다:

```
lt-xcode-all/Local Translate/Local Translate.xcodeproj
  └─ path = ../../../local-translated/src/background.js
```

- **두 디렉터리가 같은 부모 아래 형제여야 한다.** repo를 옮기거나 이름을 바꾸면 빌드가 깨진다
- 대신 `src/`를 고치면 **Run만 해도 반영**된다. 별도 동기화 단계가 없다
- **이미 빌드된 앱은 독립적이다** — 빌드 시점에 번들로 복사되므로, 설치된 앱은 repo 없이도 동작한다. repo가 필요한 건 빌드할 때뿐

## 빌드·설치

Xcode에서 열고 **4개 타깃 각각**에 Signing & Capabilities → Team 지정.

**macOS**: 스킴 `Local Translate (macOS)` + destination `My Mac` → Run
1. 앱이 실행되면 Safari → 설정 → 확장 프로그램에서 **Local Translate** 켜기
2. 목록에 안 보이면 **Team 지정 여부부터** 확인할 것. Team이 비면 `adhoc` 서명이 되어, 빌드·실행·macOS 등록까지 정상이어도 Safari 목록에 안 나온다(프로젝트를 재생성하면 Team이 빠진다). Team 지정 → Clean Build Folder(⇧⌘K) → Run → Safari 재시작으로 해결(2026-12-24 확인). Team 없이 쓰려면 Safari → 개발자 메뉴 → "서명되지 않은 확장 프로그램 허용"이 필요하고 Safari 재시작마다 다시 켜야 한다
3. 계속 쓰려면 `.app`을 `/Applications`로 옮길 것 — DerivedData는 정리되면 사라진다

**iOS**: 스킴 `Local Translate (iOS)` + destination에 **연결된 실제 기기** 선택 → Run
1. 아이폰: 설정 → 개인정보 보호 및 보안 → 개발자 모드(최초 1회, 재부팅)
2. 설정 → 일반 → VPN 및 기기 관리 → 개발자 앱 신뢰
3. 설정 → 앱 → Safari → 확장 프로그램 → **Local Translate** 켜기 + **웹사이트 접근 "허용"**
4. 무료 Apple ID면 프로비저닝이 **7일 만료** → 매주 재설치

> ⚠️ 재설치하면 iOS가 확장 권한을 초기화할 수 있다. 권한이 없으면 `chrome.tabs.query`가 빈 결과를 주고 팝업에 "활성 탭을 찾을 수 없습니다"가 뜬다. 증상이 보이면 **3번 권한부터** 확인할 것.

**아이폰에서는 서버 주소를 반드시 바꿔야 한다** — 기본값 `http://localhost:1234`는 아이폰에 서버가 없으므로 성립하지 않는다. 팝업 → 설정 → 맥의 LAN IP(`http://192.168.x.x:1234`).

**iOS 시뮬레이터**: 서명 없이 되고, 맥의 `localhost` 서버에 그대로 붙는다. 스킴 `Local Translate (iOS)` + destination에 시뮬레이터 선택 → Run. 이후 Safari 페이지 메뉴의 확장 프로그램 관리에서 켜고 웹사이트 접근을 허용한다. 기본 모델이 서버에 없으면 설정에서 모델부터 고를 것. 메모리 한도와 실제 네트워크(LAN IP)는 시뮬레이터로 확인되지 않는다.

## 함정 (실제로 겪은 것들)

**1. 프로젝트 재생성 후에는 DerivedData를 지울 것**

프로젝트 경로가 같으면 DerivedData가 재사용되는데, Xcode의 리소스 복사 단계는 *더 이상 프로젝트에 없는* 파일을 지우지 않는다. 옛 파일이 번들에 그대로 남는다.

```sh
rm -rf ~/Library/Developer/Xcode/DerivedData/Local_Translate-*
```

검증은 번들 안을 직접 볼 것:

```sh
ls ~/Library/Developer/Xcode/DerivedData/Local_Translate-*/Build/Products/Debug/"Local Translate.app"/Contents/PlugIns/*.appex/Contents/Resources/
```

`src/`의 8개 항목만 보여야 한다.

**2. `--ios-only` / `--macos-only`를 쓰면 번들 ID가 어긋난다**

그 플래그를 주면 `--bundle-identifier`가 **확장 타깃에만** 적용되고 앱 타깃 ID는 `--app-name`에서 파생된다(공백 → 하이픈). 결과:

```
확장: com.wony.localtranslate.Extension
앱  : com.wony.Local-Translate          ← 접두사가 안 맞음
→ Embedded binary's bundle identifier is not prefixed with the parent app's bundle identifier.
```

플랫폼 플래그 **없이** 통합 생성하면 이 문제가 없다. 굳이 단일 플랫폼으로 만들어야 한다면 앱 타깃의 `PRODUCT_BUNDLE_IDENTIFIER`를 직접 맞출 것.

**3. 새 확장 파일은 반드시 `src/` 아래에 만들 것**

변환기가 `src/`만 보므로 루트에 만들면 번들에 안 들어간다. manifest는 선언만 하고 파일은 없는 상태가 되며, 증상은 **content script 무응답**으로 나타난다(에러가 아니라 조용한 실패).

`popup/`·`options/`·`icons/`는 폴더째 등록되어 안에 만든 파일이 Run만으로 들어간다. **`src/` 바로 아래의 새 파일은 하나씩 등록되므로** 프로젝트를 다시 만들어야 들어간다. 그래서 되도록 폴더 안에 만든다.

**4. 앱 아이콘은 프로젝트를 재생성해야 바뀐다**

변환기가 `manifest.json`의 `icons`(최대 512px)로 앱 아이콘 세트를 **생성 시점에** 만든다. `src/icons/`를 바꾸고 Run만 하면 툴바 아이콘만 바뀌고 앱 아이콘은 옛것이 남는다.

iOS용 1024px은 변환기가 그림을 줄여 흰 바탕에 얹으므로 홈 화면에서 흰 여백이 보인다. 프로젝트를 만든 직후 꽉 찬 버전으로 덮어쓸 것:

```sh
cp design/icons/ios-app-icon-1024.png "../lt-xcode-all/Local Translate/Shared (App)/Assets.xcassets/AppIcon.appiconset/universal-icon-1024@1x.png"
```

**5. `unable to find utility "safari-web-extension-converter"`**

`xcode-select`가 Command Line Tools를 가리키는 상태다. 명령 앞에 `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`를 붙이면 된다.

## 관련 문서

- 실측 근거와 iOS 제약: `docs/ios-portability.md`
- 저장소 배치와 `src/` 분리 근거: `CLAUDE.md` "저장소 배치"
