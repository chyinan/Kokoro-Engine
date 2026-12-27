---
title: 製作角色包與模組
description: 從角色模板或主題示例開始，在本機驗證後再分享。
---

## 選擇合適的內容格式

只想給自己換人設，用[角色檔案](../characters/)就夠了。希望別人安裝後獲得完整的開場白、頭像和角色配置時，製作角色包。需要改變介面外觀或行為時，製作模組。

## 從一個角色模板開始

1. 開啟 [characters/template](https://github.com/chyinan/Kokoro-Engine/tree/main/characters/template)，複製整個資料夾，另外起一個獨特的英文 ID。
2. 開啟 `character.json`。設定 `id`、`name`、`description`、`persona` 和 `greeting`。用相對路徑引用包內資源。
3. 核對引擎版本範圍、作者和資源授權。參考 [Echo 角色包](https://github.com/chyinan/Kokoro-Registry/tree/main/characters/echo) 提供多語言名稱、簡介和開場白。
4. 在獨立測試檔案中安裝、切換角色、傳送首條訊息，並檢查重灌行為。

[角色包欄位與驗證命令](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/creating-character-packages.md)

## 從配色主題開始

下載 [月海書桌原始檔](https://github.com/chyinan/Kokoro-Registry/tree/main/mods/lunar-desk) 作為結構參考。建立自己的 `mod.json` 和配色檔案，修改 ID、名稱、版本、主題變數和作者資訊。把 `mod.json` 放在 ZIP 根目錄，再透過「探索 → 匯入模組 ZIP」檢查。

在淺色、深色背景下分別檢查文字、按鈕和下拉選單。測試啟用、停用與恢復預設介面。分享新版本時提升包版本號，保留已經發布的檔案。

- [模組檔案、權限和能力宣告](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/creating-mod-packages.md)
- [內容目錄與校驗](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/content-registry.md)
- [官方內容倉庫](https://github.com/chyinan/Kokoro-Registry)
