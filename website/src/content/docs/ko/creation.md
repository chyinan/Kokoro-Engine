---
title: 캐릭터 패키지 및 모드 제작
description: 캐릭터 템플릿 또는 테마 예시에서 시작하세요. 로컬에서 검증한 후 공유하세요.
---

## 적절한 콘텐츠 형식 선택

자신만의 캐릭터 설정을 바꾸고 싶다면 [캐릭터 프로필](../characters/)만 사용하면 됩니다. 다른 사람들이 설치 후 완전한 인사말, 프로필 사진 및 캐릭터 설정을 받고 싶다면 캐릭터 패키지를 제작하세요. 인터페이스의 외관이나 동작을 변경해야 한다면 모드을 제작하세요.

## 캐릭터 템플릿에서 시작하세요

1. 열린 [characters/template](https://github.com/chyinan/Kokoro-Engine/tree/main/characters/template)에서 전체 폴더를 복사하고, 독특한 영문 ID로 다른 이름을 지어주세요.
2. 열린 `character.json` 파일에서 `id`, `name`, `description`, `persona` 및 `greeting`을 설정하세요. 패키지 내 자원을 상대 경로로 참조하세요.
3. 엔진 버전 범위, 저자 및 자원 라이선스를 확인하세요. [에코 캐릭터 패키지](https://github.com/chyinan/Kokoro-Registry/tree/main/characters/echo)를 참고하여 다국어 이름, 설명 및 인사말을 제공하세요.
4. 독립적인 테스트 파일에서 설치, 캐릭터 전환, 첫 메시지 전송 및 재설치 동작을 확인하세요.

[캐릭터 패키지 필드 및 검증 명령](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/creating-character-packages.md)

## 색상 테마에서 시작하세요

구조 참고로 [월해 책상 소스 파일](https://github.com/chyinan/Kokoro-Registry/tree/main/mods/lunar-desk)을 다운로드하세요. 자신의 `mod.json` 및 색상 파일을 생성하고, ID, 이름, 버전, 테마 변수 및 저자 정보를 수정하세요. `mod.json` 파일을 ZIP 루트 디렉터리에 넣고, 「탐색 → ZIP 모드 import」로 확인하세요.

라이트 모드, 다크 모드에서 각각 텍스트, 버튼 및 드롭다운 메뉴를 확인하세요. 활성화, 비활성화 및 기본 인터페이스 복원을 테스트하세요. 새 버전을 공유할 때 패키지 버전을 증가시키고, 이미 발행한 파일은 유지하세요.

- [모드 파일, 권한 및 기능 선언](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/creating-mod-packages.md)
- [콘텐츠 디렉터리 및 검증](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/content-registry.md)
- [공식 콘텐츠 저장소](https://github.com/chyinan/Kokoro-Registry)
