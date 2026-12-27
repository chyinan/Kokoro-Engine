---
title: ソースコードの構築と開発
description: 通常のインストール、フロントエンド開発、および Tauri デスクトップデバッグを区別し、対応するプロジェクトドキュメントを見つけます。
---

キャラクターとチャットする目的であれば、直接[インストールパッケージをダウンロード](../start/)して、全体的なコンパイルプロセスを省略できます。以下の手順はコードを変更する準備をしている人に適しています。

## 環境の準備

デスクトップアプリケーションは Node.js、Rust および Tauri を使用しています。[Tauri システム依存](https://v2.tauri.app/start/prerequisites/)をインストールし、[デスクトップ構築ガイド](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/desktop-build.md)に従って Cubism Core の使用許可を準備してください。フロントエンドの単位テストだけを実行する場合は、まずリソースの実行をスキップしてください。

```shell
git clone https://github.com/chyinan/Kokoro-Engine.git
cd Kokoro-Engine
npm ci
npm test
```

## 目標に応じたコマンドを選択

| 目標 | リポジトリのルートディレクトリで実行 |
| --- | --- |
| フロントエンドのデバッグ | `npm run dev` |
| 完全なデスクトップアプリケーションを起動 | `npm run tauri dev` |
| フロントエンドのプロダクション構築を検証 | `npm run build` |
| デスクトップ IPC を確認 | `npm run check:ipc` |
| Rust ライブラリテストを実行 | `cargo test --manifest-path src-tauri/Cargo.toml --lib` |

ブラウザプレビューのみを開くと、ネイティブウィンドウ、マイク、ネイティブストレージなどの機能を完全に検証することはできません。キャラクターデータのデバッグを行う前に、バックアップを取ってください。独立したテストファイルを使用してください。

## MODごとに続きます

- [全体構造](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/architecture.md) · [IPC タイプバインディング](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/ipc-bindings.md)
- [音声合成拡張](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/extending-tts.md) · [Live2D アクション](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/live2d-semantic-cue-architecture.md)
- [AstrBot](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/integrations/astrbot.md) · [Nix](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/nix.md)
- [貢献ガイド](https://github.com/chyinan/Kokoro-Engine/blob/main/.github/CONTRIBUTING.md) · [リリースプロセス](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/releasing.md)
