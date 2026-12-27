---
title: Сборка исходного кода и разработка
description: "Различайте обычную установку, разработку фронтенда и отладку Tauri для настольного приложения, чтобы найти соответствующую документацию по проекту."
---

Если цель — поговорить с персонажем, можно просто [скачать установочный пакет](../start/), чтобы избежать всей процедуры компиляции. Ниже приведены шаги, подходящие для тех, кто готов изменить код.

## Подготовка окружения

Настольное приложение использует Node.js, Rust и Tauri. Установите [зависимости Tauri](https://v2.tauri.app/start/prerequisites/), а затем следуйте [инструкции по сборке для настольного приложения](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/desktop-build.md) для получения разрешенного Cubism Core. Если вы хотите запустить только тесты фронтенда, можно временно пропустить выполнение ресурсов.

```shell
git clone https://github.com/chyinan/Kokoro-Engine.git
cd Kokoro-Engine
npm ci
npm test
```

## Выбор команды в зависимости от цели

| Цель | Выполните команду в корне репозитория |
| --- | --- |
| Отладка фронтенда | `npm run dev` |
| Запуск полного настольного приложения | `npm run tauri dev` |
| Проверка производственной сборки фронтенда | `npm run build` |
| Проверка IPC для настольного приложения | `npm run check:ipc` |
| Запуск тестов библиотеки Rust | `cargo test --manifest-path src-tauri/Cargo.toml --lib` |

Запуск только просмотра в браузере не позволяет полноценно проверить возможности оригинального окна, микрофона и локального хранилища и т.д. Перед отладкой данных персонажа обязательно сделайте резервную копию, используйте отдельный тестовый файл.

## Продолжайте читать по модулям

- [Общая архитектура](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/architecture.md) · [Привязка типов IPC](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/ipc-bindings.md)
- [Расширение синтеза речи](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/extending-tts.md) · [Действия Live2D](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/live2d-semantic-cue-architecture.md)
- [AstrBot](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/integrations/astrbot.md) · [Nix](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/nix.md)
- [Руководство по внесению вклада](https://github.com/chyinan/Kokoro-Engine/blob/main/.github/CONTRIBUTING.md) · [Процесс выпуска](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/releasing.md)
