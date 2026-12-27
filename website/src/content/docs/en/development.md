---
title: Source Code Build and Development
description: Distinguish between regular installation, frontend development, and Tauri desktop debugging, and find the corresponding project documentation.
---

If the goal is to chat with the character, directly [download the installer package](../start/) can skip the entire compilation process. The following steps are suitable for those preparing to modify the code.

## Prepare the Environment

Desktop applications use Node.js, Rust, and Tauri. Install [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/), then follow the [desktop build instructions](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/desktop-build.md) to prepare for using Cubism Core. You can skip running resources when only running frontend unit tests.

```shell
git clone https://github.com/chyinan/Kokoro-Engine.git
cd Kokoro-Engine
npm ci
npm test
```

## Choose the Command Based on the Target

| Target | Execute at the root of the repository |
| --- | --- |
| Debug Frontend | `npm run dev` |
| Start the Full Desktop Application | `npm run tauri dev` |
| Verify Frontend Production Build | `npm run build` |
| Check Desktop IPC | `npm run check:ipc` |
| Run Rust Library Tests | `cargo test --manifest-path src-tauri/Cargo.toml --lib` |

Opening only a browser preview cannot fully verify native window, microphone, and native storage capabilities. Please back up before debugging character data, and use an independent test file.

## Continue Reading by Module

- [Overall Architecture](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/architecture.md) · [IPC Type Bindings](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/ipc-bindings.md)
- [Voice Synthesis Extension](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/extending-tts.md) · [Live2D Actions](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/live2d-semantic-cue-architecture.md)
- [AstrBot](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/integrations/astrbot.md) · [Nix](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/nix.md)
- [Contribution Guide](https://github.com/chyinan/Kokoro-Engine/blob/main/.github/CONTRIBUTING.md) · [Release Process](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/releasing.md)
