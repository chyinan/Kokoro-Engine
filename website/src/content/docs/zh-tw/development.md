---
title: 原始碼構建與開發
description: 區分普通安裝、前端開發和 Tauri 桌面除錯，找到對應的工程文件。
---

如果目標是和角色聊天，直接[下載安裝包](../start/)可以省去整個編譯過程。以下步驟適合準備改程式碼的人。

## 準備環境

桌面應用使用 Node.js、Rust 和 Tauri。安裝 [Tauri 系統依賴](https://v2.tauri.app/start/prerequisites/)，再按[桌面構建說明](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/desktop-build.md)準備獲准使用的 Cubism Core。只跑前端單元測試時可以先跳過執行資源。

```shell
git clone https://github.com/chyinan/Kokoro-Engine.git
cd Kokoro-Engine
npm ci
npm test
```

## 根據目標選擇命令

| 目標 | 在倉庫根目錄執行 |
| --- | --- |
| 除錯前端 | `npm run dev` |
| 啟動完整桌面應用 | `npm run tauri dev` |
| 驗證前端生產構建 | `npm run build` |
| 檢查桌面 IPC | `npm run check:ipc` |
| 執行 Rust 庫測試 | `cargo test --manifest-path src-tauri/Cargo.toml --lib` |

只開啟瀏覽器預覽不能完整驗證原生視窗、麥克風和本機儲存等能力。除錯角色資料前請先備份，使用獨立測試檔案。

## 按模組繼續閱讀

- [整體架構](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/architecture.md) · [IPC 型別繫結](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/ipc-bindings.md)
- [語音合成擴充套件](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/extending-tts.md) · [Live2D 動作](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/live2d-semantic-cue-architecture.md)
- [AstrBot](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/integrations/astrbot.md) · [Nix](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/nix.md)
- [貢獻指南](https://github.com/chyinan/Kokoro-Engine/blob/main/.github/CONTRIBUTING.md) · [釋出流程](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/releasing.md)
