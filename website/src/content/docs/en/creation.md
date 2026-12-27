---
title: Creating Character Packages and Mods
description: Start from a character template or theme example, validate it on your local machine first, then share it.
---

## Choose the appropriate content format

If you just want to change your own persona, using [Character Profile](../characters/) is enough. If you want others to get a complete greeting, avatar, and character configuration after installation, create a character package. If you need to change the interface appearance or behavior, create a mod.

## Start from a character template

1. Open [characters/template](https://github.com/chyinan/Kokoro-Engine/tree/main/characters/template), copy the entire folder, and give it a unique English ID.
2. Open `character.json`. Set `id`, `name`, `description`, `persona`, and `greeting`. Use relative paths to reference resources within the package.
3. Check the engine version range, author, and resource licensing. Refer to [Echo Character Package](https://github.com/chyinan/Kokoro-Registry/tree/main/characters/echo) for providing multi-language names, descriptions, and greetings.
4. Install, switch characters, send the first message, and check reinstallation behavior in an independent test archive.

[Character Package Fields and Validation Commands](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/creating-character-packages.md)

## Start from a color theme

Download [Lunar Desk Source Files](https://github.com/chyinan/Kokoro-Registry/tree/main/mods/lunar-desk) as a structural reference. Create your own `mod.json` and color files, modify the ID, name, version, theme variables, and author information. Place the `mod.json` in the ZIP root directory, then check via “Explore → Import Mod ZIP”.

Check text, buttons, and dropdown menus on both light and dark backgrounds. Test enabling, disabling, and restoring the default interface. When sharing a new version, increase the package version number and keep the already published files.

- [Mod Files, Permissions, and Capability Declarations](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/creating-mod-packages.md)
- [Content Directory and Validation](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/content-registry.md)
- [Official Content Repository](https://github.com/chyinan/Kokoro-Registry)
