---
title: 源码构建与开发
description: 区分普通安装、前端开发和 Tauri 桌面调试，找到对应的工程文档。
---

如果目标是和角色聊天，直接[下载安装包](../start/)可以省去整个编译过程。以下步骤适合准备改代码的人。

## 准备环境

桌面应用使用 Node.js、Rust 和 Tauri。安装 [Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)，再按[桌面构建说明](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/desktop-build.md)准备获准使用的 Cubism Core。只跑前端单元测试时可以先跳过运行资源。

```shell
git clone https://github.com/chyinan/Kokoro-Engine.git
cd Kokoro-Engine
npm ci
npm test
```

## 根据目标选择命令

| 目标 | 在仓库根目录执行 |
| --- | --- |
| 调试前端 | `npm run dev` |
| 启动完整桌面应用 | `npm run tauri dev` |
| 验证前端生产构建 | `npm run build` |
| 检查桌面 IPC | `npm run check:ipc` |
| 运行 Rust 库测试 | `cargo test --manifest-path src-tauri/Cargo.toml --lib` |

只打开浏览器预览不能完整验证原生窗口、麦克风和本机存储等能力。调试角色数据前请先备份，使用独立测试档案。

## 按模块继续阅读

- [整体架构](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/architecture.md) · [IPC 类型绑定](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/ipc-bindings.md)
- [语音合成扩展](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/extending-tts.md) · [Live2D 动作](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/live2d-semantic-cue-architecture.md)
- [AstrBot](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/integrations/astrbot.md) · [Nix](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/nix.md)
- [贡献指南](https://github.com/chyinan/Kokoro-Engine/blob/main/.github/CONTRIBUTING.md) · [发布流程](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/releasing.md)
