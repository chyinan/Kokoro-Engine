---
title: キャラクターパッケージとMODの作成
description: キャラクターテンプレートやテーマの例から始め、ローカルで検証した後で共有してください。
---

## 適切なコンテンツ形式を選択してください

自分自身のキャラクター設定を変更したいだけであれば、[キャラクターファイル](../characters/)だけで十分です。他人がインストール後に完全なオープニングセリフ、アイコン、キャラクターコンフィギュレーションを取得したい場合は、キャラクターパッケージを作成してください。インターフェースの外観や挙動を変更したい場合は、MODを作成してください。

## キャラクターテンプレートから始める

1. [characters/template](https://github.com/chyinan/Kokoro-Engine/tree/main/characters/template) を開き、フォルダ全体をコピーし、独自の英語IDを設定してください。
2. `character.json` を開き、 `id`、`name`、`description`、`persona` と `greeting` を設定してください。パッケージ内のリソースへの相対パスを参照してください。
3. エンジンのバージョン範囲、著者、リソースのライセンスを確認してください。[Echo キャラクターパッケージ](https://github.com/chyinan/Kokoro-Registry/tree/main/characters/echo) を参考に、多言語の名前、説明、オープニングセリフを提供してください。
4. 独立したテストフォルダでインストール、キャラクターの切り替え、最初のメッセージの送信を行い、再インストール時の挙動を確認してください。

[キャラクターパッケージのフィールドと検証コマンド](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/creating-character-packages.md)

## カラーテーマから始める

[月海書桌ソースファイル](https://github.com/chyinan/Kokoro-Registry/tree/main/mods/lunar-desk) をダウンロードし、構造の参考にしてください。独自の `mod.json` とカラーファイルを作成し、ID、名前、バージョン、テーマ変数、著者情報を編集してください。 `mod.json` をZIPのルートディレクトリに配置し、「探索 → MOD ZIPのインポート」で確認してください。

白背景と黒背景の両方でテキスト、ボタン、ドロップダウンメニューを確認してください。MODの有効化、無効化、デフォルトインターフェースへの復元をテストしてください。新バージョンを共有する際は、パッケージのバージョン番号を上げ、すでに公開したファイルを保持してください。

- [MODファイル、権限と能力宣言](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/creating-mod-packages.md)
- [コンテンツディレクトリと検証](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/content-registry.md)
- [公式コンテンツリポジトリ](https://github.com/chyinan/Kokoro-Registry)
