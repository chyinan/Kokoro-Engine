<div align="center">
  <a href="README.md">简体中文</a> | <a href="README_ZH-TW.md">繁體中文</a> | <a href="README_EN.md">English</a> | <a href="README_JA.md">日本語</a> | <a href="README_KO.md">한국어</a> | <a href="README_RU.md">Русский</a>
</div>

<br/>

<p align="center">
  <img src="pictures/Poster_Girl.png" alt="Kokoro Engine banner" width="100%" />
</p>

<h1 align="center">Kokoro Engine</h1>
<p align="center"><strong>在桌面上运行有形象、有声音、有长期记忆的 AI 角色。</strong></p>

<p align="center">
  <a href="https://t.me/+U39dgiUspCo2NDNh"><img src="https://img.shields.io/badge/Telegram-Community-26A5E4?logo=telegram&logoColor=white" alt="Telegram community" /></a>
  <img src="https://img.shields.io/badge/License-MIT-2EA44F" alt="MIT License" />
</p>
<p align="center">
  <a href="https://github.com/chyinan/Kokoro-Engine/releases"><strong>下载安装</strong></a> ·
  <a href="https://chyinan.github.io/Kokoro-Engine/">图文使用手册</a> ·
  <a href="docs/troubleshooting.md">故障排查</a> ·
  <a href="docs/architecture.md">架构</a> ·
  <a href="#-参与贡献">贡献</a>
</p>

---

## 你可以用 Kokoro 做什么

- 选择 **Kokoro**（Live2D）或 **Tsumugi**（VRM），也可以导入自己的角色卡。每个角色都有独立的对话和记忆。
- 用文字或语音聊天，分享图片，或让桌宠陪你工作。
- 在「设置 → 工具与扩展 → 探索」下载角色、主题和模组，试试共同日记或专注钟。

## 🚀 快速开始

首次启动选「快速体验」，无需 API 密钥即可试聊。想自由对话时，在「设置 → 模型与 API」连接本地模型或云端服务。

## 📸 UI截图

<div align="center">
  <img src="pictures/Homepage.png" alt="Homepage" width="800" />
  <p><em>主界面</em></p>
  <img src="pictures/Settings.png" alt="角色形象设置" width="800" />
  <p><em>角色形象设置</em></p>
</div>

## 🤝 参与贡献

[源码构建](docs/desktop-build.md) · [VRM 与口型同步](docs/vrm.md) · [模组制作](docs/creating-mod-packages.md) · [参与贡献](.github/CONTRIBUTING.md)

## 💬 社区

👉 [**Kokoro Engine 官方讨论群（Telegram）**](https://t.me/+U39dgiUspCo2NDNh)

👉 [**Kokoro Engine 官方讨论群（QQ）**](https://qm.qq.com/q/V8ljISeAUM)

## ❤️ 赞助

👉 [**查看赞助方式 / Sponsor**](SPONSOR.md)


## 🎉 特别鸣谢

感谢所有为 Kokoro Engine 做出贡献的贡献者。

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


## 📄 许可协议

本项目核心代码遵循 **MIT License**。

### 内置 VRM 模型

**Tsumugi** 基于 VRoid Project（pixiv Inc.）的 [AvatarSample_A](https://hub.vroid.com/en/characters/2843975675147313744/models/5644550979324015604) 精修。该模型及其中的原始素材单独适用 [VRoid 样本模型使用条件](https://vroid.pixiv.help/hc/ja/articles/4402394424089-AvatarSample-A-Z)，不属于项目的 MIT 授权，也不是 CC0 素材。改作范围与分发注意事项见[模型说明](src-tauri/resources/vrm/NOTICE.md)。

### ⚠️ Live2D Cubism SDK 声明

本项目使用 **Live2D Cubism SDK**，相关部分归 Live2D Inc. 所有。使用本项目（包括编译、分发、修改）时，请遵守 Live2D 许可协议：

- [Live2D Proprietary Software License Agreement](https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_en.html)
- [Live2D Open Software License Agreement](https://www.live2d.com/eula/live2d-open-software-license-agreement_en.html)

发行前请按 [SDK 发行许可](https://www.live2d.com/en/sdk/license/) 核对应用类别和发行主体。支持导入任意模型、组合素材或提供多项作品入口的应用需要重点核对[可扩展应用条款](https://www.live2d.com/en/sdk/license/expandable/)。一旦归入该类，个人和小规模企业也需要事先获批并签订专门的发行协议。两个渠道应分别核对。

### ⚠️ 内置 Live2D 样本模型声明

本项目内置的默认模型 **Hiyori Momose - PRO** 来自 Live2D 官方样本数据。该样本模型的使用受 Live2D Free Material License Agreement 与样本数据条款约束：

- [Live2D Sample Data](https://www.live2d.com/en/learn/sample/)
- [Live2D Sample Model Terms](https://www.live2d.com/en/learn/sample/model-terms/)
- [Live2D Free Material License Agreement](https://www.live2d.com/eula/live2d-free-material-license-agreement_en.html)

版权信息：Illustration: Kani Biimu / Modeling: Live2D。请勿修改 Hiyori Momose 的角色设计。非一般用户或小规模企业用户使用时，请自行确认是否需要 Live2D Inc. 的额外许可。

---

**Kokoro Engine** is an open-source project.
Live2D is a registered trademark of Live2D Inc.

## Star History

<a href="https://www.star-history.com/?type=date&repos=chyinan%2FKokoro-Engine">
 <img alt="Star History Chart" src="pictures/StarHistory.png" width="100%" />
</a>
