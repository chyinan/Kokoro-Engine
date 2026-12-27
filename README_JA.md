<div align="center">
  <a href="README.md">简体中文</a> | <a href="README_ZH-TW.md">繁體中文</a> | <a href="README_EN.md">English</a> | <a href="README_JA.md">日本語</a> | <a href="README_KO.md">한국어</a> | <a href="README_RU.md">Русский</a>
</div>

<br/>

<p align="center">
  <img src="pictures/Poster_Girl.png" alt="Kokoro Engine banner" width="100%" />
</p>

<h1 align="center">Kokoro Engine</h1>
<p align="center"><strong>姿、声、長期記憶を持つ AI キャラクターをデスクトップで動かします。</strong></p>

<p align="center">
  <a href="https://t.me/+U39dgiUspCo2NDNh"><img src="https://img.shields.io/badge/Telegram-Community-26A5E4?logo=telegram&logoColor=white" alt="Telegram community" /></a>
  <img src="https://img.shields.io/badge/License-MIT-2EA44F" alt="MIT License" />
</p>

<p align="center">
  <a href="https://github.com/chyinan/Kokoro-Engine/releases"><strong>リリースをダウンロード</strong></a> ·
  <a href="https://chyinan.github.io/Kokoro-Engine/ja/">使い方ガイド</a> ·
  <a href="docs/troubleshooting.md">トラブルシューティング</a> ·
  <a href="docs/architecture.md">アーキテクチャ</a> ·
  <a href="#-コントリビューション">コントリビューション</a>
</p>

---

## Kokoro でできること

- **Kokoro**（Live2D）と **Tsumugi**（VRM）から選ぶか、好きなキャラクターカードを読み込めます。会話と記憶はキャラクターごとに保存されます。
- 文字や音声で話したり、画像を共有したり、作業中にデスクトップで一緒に過ごしたりできます。
- 設定の「探索」からキャラクターやテーマ、交換日記や集中タイマーなどの MOD を追加できます。

## 🚀 クイックスタート

初回起動時のデモは API キーなしで試せます。自由に会話するには、設定からローカルモデルまたはクラウドサービスに接続してください。

## 📸 UIスクリーンショット

<div align="center">
  <img src="pictures/Homepage.png" alt="Homepage" width="800" />
  <p><em>メイン画面</em></p>
  <img src="pictures/Settings.png" alt="キャラクターの外見設定" width="800" />
  <p><em>キャラクターの外見設定</em></p>
</div>

## 🤝 コントリビューション

[ソースからビルド](docs/desktop-build.md) · [VRM とリップシンク](docs/vrm.md) · [MOD の作成](docs/creating-mod-packages.md) · [コントリビューション](.github/CONTRIBUTING.md)

## 💬 コミュニティ

👉 [**Kokoro Engine 公式 Telegram グループ**](https://t.me/+U39dgiUspCo2NDNh)

👉 [**Kokoro Engine 公式 QQ グループ：810398532**](https://qm.qq.com/q/V8ljISeAUM)

## ❤️ スポンサー

👉 [**スポンサー方法 / Sponsor**](SPONSOR.md)

## 🎉 特別な謝意

Kokoro Engine への貢献に感謝します。

<table align="center">
  <tr>
    <td align="center">
      <a href="https://github.com/aegbirou">
        <img src="https://github.com/aegbirou.png?size=120" alt="@aegbirou" width="88" height="88" />
      </a>
      <br />
      <sub>@aegbirou</sub>
    </td>
    <td align="center">
      <a href="https://github.com/Initsnow">
        <img src="https://avatars.githubusercontent.com/u/79002121?s=96&v=4" alt="@Initsnow" width="88" height="88" />
      </a>
      <br />
      <sub>@Initsnow</sub>
    </td>
    <td align="center">
      <a href="https://github.com/huwany1">
        <img src="https://avatars.githubusercontent.com/u/154432693?v=4" alt="@huwany1" width="88" height="88" />
      </a>
      <br />
      <sub>@huwany1</sub>
    </td>
    <td align="center">
      <a href="https://github.com/classical-coderrr">
        <img src="https://avatars.githubusercontent.com/u/153351622?v=4" alt="@classical-coderrr" width="88" height="88" />
      </a>
      <br />
      <sub>@classical-coderrr</sub>
    </td>
    <td align="center">
      <a href="https://github.com/xilingjie">
        <img src="https://avatars.githubusercontent.com/u/215126570?v=4" alt="@xilingjie" width="88" height="88" />
      </a>
      <br />
      <sub>@xilingjie</sub>
    </td>
  </tr>
</table>


## 📄 ライセンス

**Tsumugi** (VRM) · [AvatarSample_A — VRoid Project, pixiv Inc.](src-tauri/resources/vrm/NOTICE.md) · [モデルの利用条件](https://vroid.pixiv.help/hc/ja/articles/4402394424089-AvatarSample-A-Z)

コアコードは **MIT License** で公開されています。

### ⚠️ Live2D Cubism SDK に関する注意

本プロジェクトは **Live2D Cubism SDK** を使用しており、関連部分は Live2D Inc. に帰属します。コンパイル、配布、改変時は以下のライセンスを遵守してください。

- [Live2D Proprietary Software License Agreement](https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_en.html)
- [Live2D Open Software License Agreement](https://www.live2d.com/eula/live2d-open-software-license-agreement_en.html)

> 年間売上高が 1,000 万円を超える中・大規模企業は、Live2D Inc. との別途商用ライセンス契約が必要になる場合があります。

### ⚠️ 同梱 Live2D サンプルモデルに関する注意

同梱の標準モデル **Hiyori Momose - PRO** は Live2D 公式サンプルデータです。このサンプルモデルの利用は Live2D Free Material License Agreement およびサンプルデータ利用条件に従います。

- [Live2D Sample Data](https://www.live2d.com/en/learn/sample/)
- [Live2D Sample Model Terms](https://www.live2d.com/en/learn/sample/model-terms/)

クレジット: Illustration: Kani Biimu / Modeling: Live2D。Hiyori Momose のキャラクターデザインを改変しないでください。一般ユーザーまたは小規模事業者以外の利用者は、Live2D Inc. の追加許可が必要か確認してください。

---

**Kokoro Engine** is an open-source project.
Live2D is a registered trademark of Live2D Inc.

## Star History

<a href="https://www.star-history.com/?type=date&repos=chyinan%2FKokoro-Engine">
 <img alt="Star History Chart" src="pictures/StarHistory.png" width="100%" />
</a>
