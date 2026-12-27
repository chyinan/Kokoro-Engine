---
title: 소스코드 빌드 및 개발
description: 일반 설치, 프론트엔드 개발 및 Tauri 데스크탑 디버깅을 구분하여 해당 프로젝트 문서를 찾으세요.
---

목표가 캐릭터와 대화하는 것이면 [설치 패키지 다운로드](../start/)를 통해 전체 컴파일 과정을 생략할 수 있습니다. 다음 단계는 코드를 수정하려는 사람에게 적합합니다.

## 환경 준비

데스크탑 애플리케이션은 Node.js, Rust 및 Tauri를 사용합니다. [Tauri 시스템 의존성](https://v2.tauri.app/start/prerequisites/)을 설치한 후 [데스크탑 빌드 안내](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/desktop-build.md)를 참고하여 사용 승인을 받은 Cubism Core을 준비하세요. 단지 프론트엔드 단위 테스트만 실행할 경우 먼저 자원 실행을 건너뛸 수 있습니다.

```shell
git clone https://github.com/chyinan/Kokoro-Engine.git
cd Kokoro-Engine
npm ci
npm test
```

## 목표에 따라 명령 선택

| 목표 | 저장소 루트 디렉토리에서 실행 |
| --- | --- |
| 프론트엔드 디버깅 | `npm run dev` |
| 완전한 데스크탑 애플리케이션 실행 | `npm run tauri dev` |
| 프론트엔드 프로덕션 빌드 검증 | `npm run build` |
| 데스크탑 IPC 확인 | `npm run check:ipc` |
| Rust 라이브러리 테스트 실행 | `cargo test --manifest-path src-tauri/Cargo.toml --lib` |

브라우저 미리보기만 열어도 네이티브 창, 마이크로폰 및 네이티브 저장소 등과 같은 기능을 완전히 검증할 수 없습니다. 캐릭터 데이터를 디버깅하기 전에 먼저 백업하고, 독립적인 테스트 파일을 사용하세요.

## 모듈별로 계속 읽기

- [전체 아키텍처](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/architecture.md) · [IPC 타입 바인딩](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/ipc-bindings.md)
- [음성 합성 확장](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/extending-tts.md) · [Live2D 동작](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/live2d-semantic-cue-architecture.md)
- [AstrBot](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/integrations/astrbot.md) · [Nix](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/nix.md)
- [기여 가이드](https://github.com/chyinan/Kokoro-Engine/blob/main/.github/CONTRIBUTING.md) · [릴리스 프로세스](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/releasing.md)
