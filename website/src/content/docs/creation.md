---
title: 制作角色包与模组
description: 从角色模板或主题示例开始，在本机验证后再分享。
---

## 选择合适的内容格式

只想给自己换人设，用[角色档案](../characters/)就够了。希望别人安装后获得完整的开场白、头像和角色配置时，制作角色包。需要改变界面外观或行为时，制作模组。

## 从一个角色模板开始

1. 打开 [characters/template](https://github.com/chyinan/Kokoro-Engine/tree/main/characters/template)，复制整个文件夹，另外起一个独特的英文 ID。
2. 打开 `character.json`。设置 `id`、`name`、`description`、`persona` 和 `greeting`。用相对路径引用包内资源。
3. 核对引擎版本范围、作者和资源授权。参考 [Echo 角色包](https://github.com/chyinan/Kokoro-Registry/tree/main/characters/echo) 提供多语言名称、简介和开场白。
4. 在独立测试档案中安装、切换角色、发送首条消息，并检查重装行为。

[角色包字段与验证命令](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/creating-character-packages.md)

## 从配色主题开始

下载 [月海书桌源文件](https://github.com/chyinan/Kokoro-Registry/tree/main/mods/lunar-desk) 作为结构参考。创建自己的 `mod.json` 和配色文件，修改 ID、名称、版本、主题变量和作者信息。把 `mod.json` 放在 ZIP 根目录，再通过「探索 → 导入模组 ZIP」检查。

在浅色、深色背景下分别检查文字、按钮和下拉菜单。测试启用、停用与恢复默认界面。分享新版本时提升包版本号，保留已经发布的文件。

- [模组文件、权限和能力声明](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/creating-mod-packages.md)
- [内容目录与校验](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/content-registry.md)
- [官方内容仓库](https://github.com/chyinan/Kokoro-Registry)
