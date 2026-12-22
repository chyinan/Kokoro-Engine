<div align="center">
  <a href="README.md">简体中文</a> | <a href="README_ZH-TW.md">繁體中文</a> | <a href="README_EN.md">English</a> | <a href="README_JA.md">日本語</a> | <a href="README_KO.md">한국어</a> | <a href="README_RU.md">Русский</a>
</div>

<br/>

<p align="center">
  <img src="pictures/Poster_Girl.png" alt="Kokoro Engine banner" width="100%" />
</p>

<h1 align="center">Kokoro Engine</h1>
<p align="center"><strong>在桌面上运行有形象、有声音、有长期记忆的 AI 角色。</strong></p>
<p align="center">选择或导入角色，连接自己的模型服务，然后开始一段会延续下去的对话。</p>

<p align="center">
  <a href="https://t.me/+U39dgiUspCo2NDNh"><img src="https://img.shields.io/badge/Telegram-Community-26A5E4?logo=telegram&logoColor=white" alt="Telegram community" /></a>
  <img src="https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white" alt="Tauri v2" />
  <img src="https://img.shields.io/badge/React-19-20232A?logo=react&logoColor=61DAFB" alt="React 19" />
  <img src="https://img.shields.io/badge/Rust-Stable-000000?logo=rust&logoColor=white" alt="Rust" />
  <img src="https://img.shields.io/badge/License-MIT-2EA44F" alt="MIT License" />
</p>
<p align="center">
  <a href="https://github.com/chyinan/Kokoro-Engine/releases"><strong>下载安装</strong></a> ·
  <a href="docs/quick-start.md">10 分钟快速开始</a> ·
  <a href="docs/troubleshooting.md">故障排查</a> ·
  <a href="#-技术架构">架构</a> ·
  <a href="#-参与贡献">贡献</a>
</p>



---

## 你可以用 Kokoro 做什么

- 让桌面角色根据当前屏幕内容作出反应。
- 导入 SillyTavern 角色卡，用不同人格延续各自的对话与记忆。
- 连接本地或云端 LLM，并按需开启语音、视觉、MCP、MOD 和 Bot 能力。

> 当前版本内置 Kokoro（Live2D）和 Tsumugi（紬，VRM）两位角色，并已提供主界面角色选择、首次回复引导，以及设置中的角色管理与导入功能。设计背景见[角色生态设计](docs/design-plans/2026-07-12-user-activation-character-ecosystem.md)。

##  Kokoro Engine 的独到之处

Kokoro Engine 不是“聊天壳子 + 桌宠皮肤”。它是一个完整的桌面角色运行时：

- **All-in-one**：集成 Live2D、VRM、LLM、TTS 和 STT。
- **Built for extensibility**：高自由度 MOD 系统 + MCP 协议，天然面向扩展。
- **Local-first**：本地存储记忆、离线优先、数据链路可控。
- **Developer-friendly & Zero-waste**：告别 Rust/Tauri 项目常见的 `target` 目录数十 GB 暴涨与磁盘写满痛点，内置全链路自动闭环存储看门狗（KSS），支持分支切换孤儿消解、测试产物时效收敛与低空间紧急熔断，保障日常开发极速轻快。

## 一览

| 维度 | 内容 |
|---|---|
| 面向用户 | 虚拟角色创作者、开发者、普通用户 |
| 交互能力 | 文本、语音、图片、视觉输入、多模态对话 |
| 扩展方式 | MOD（HTML/CSS/JS + QuickJS）、MCP Servers |
| 技术栈 | React + TypeScript + Rust + Tauri v2 + SQLite |
| 语言支持 | 简体中文 / 繁體中文 / English / 日本語 / 한국어 / Русский |

## 📸 UI截图

<div align="center">
  <img src="pictures/Homepage.png" alt="Homepage" width="800" />
  <p><em>主界面</em></p>
  <img src="pictures/Settings.png" alt="Settings" width="800" />
  <p><em>设置界面</em></p>
</div>

## 🚀 快速开始

### 路径一：下载发布版（推荐）

前往 [Releases 页面](https://github.com/chyinan/Kokoro-Engine/releases) 下载对应平台安装包后直接运行。

### 路径二：从源码构建

#### 环境要求

- [Node.js](https://nodejs.org/)（v20.19+ 或 v22.12+）
- [Rust](https://www.rust-lang.org/tools/install)（stable）

#### 安装与运行

```bash
git clone https://github.com/chyinan/kokoro-engine.git
cd kokoro-engine
npm install
npm run tauri dev
```

Tauri 启动入口会在当前 PATH 找不到 Cargo 时，自动查找 `CARGO_HOME/bin` 和用户目录下的 `.cargo/bin`，供本次启动及其子进程使用。安装 Rust 后，即使终端或 IDE 仍继承旧 PATH，也可直接运行上述命令。

> 💡 **开发者友好说明（100% 全自动化存储闭环看门狗）**：
> 频繁调试与测试 Rust/Tauri 项目常导致 `target` 目录突破数十 GB 甚至写满磁盘。Kokoro Engine 内置了**全生命周期闭环存储看门狗（Kokoro Storage Sentinel, KSS）**：`npm install` 自动配置安全 Hooks，分支切换自动写入标记，后续运行内置 npm 开发命令或手动 prune 时定向消解孤儿代际，启动 `npm run tauri dev` 或 `npm run dev` 自动控水在 12GB 警戒线内（带编译器锁安全避让），测试产物自动按 30 分钟窗口收敛，驱动器剩余空间 < 5GB 自动紧急熔断。**每次启动开发前自动静默检查与修剪，日常开发无需任何手动清理命令**。
> 开发者亦可随时运行 `npm run storage:doctor` 进行透明体检，详见 [开发者存储占用全生命周期闭环管理与极速编译指南](docs/developer-storage-guide.md)。

#### 准备 Live2D Core

首次启动或打包桌面端前，请从 [Cubism SDK for Web](https://www.live2d.com/en/sdk/download/web/) 阅读并接受适用协议，使用随 SDK 提供的 Core 5.1.0。将 `Core/live2dcubismcore.min.js` 放到 Git 已忽略的 `public/live2dcubismcore.min.js`，或将环境变量 `KOKORO_CUBISM_CORE` 指向该文件再运行 `npm run prepare:core`。开发启动和桌面打包会自动校验文件。现有检出更新前请在仓库外保留已授权的原件，Git 更新可能清掉原先跟踪的文件。

三平台发行工作流优先使用仓库 Actions Secrets `KOKORO_CUBISM_CORE_BR_1` 和 `KOKORO_CUBISM_CORE_BR_2`。将校验通过的官方文件用 Brotli 压缩，整体编码成 Base64 后等分为两段，按顺序保存。更新时同时更换两段和校验值。也可清空两段，改用仓库 Actions Secret `KOKORO_CUBISM_CORE_URL`，指向有权限使用的私有 HTTPS 直链，要求无需重定向。配置后将 Actions Variable `KOKORO_CORE_READY` 设为 `true` 恢复 main 分支自动打包。手动和标签发行也会校验原件。公开源码测试无需下载 Core。请勿上传单独的 Core 或包含该文件的前端 dist。

#### 最终用户许可

两版启动时在创建窗口及服务之前显示 [共同协议](src-tauri/resources/EULA.txt)。确定后在当前系统用户的 Kokoro 数据目录保存协议摘要、时间与版本。取消或关闭退出，原数据保留。相同协议跨版本共用记录，正文变更会重新询问。安装资源中的 `EULA.txt` 可随时查阅。Steam 发行前需在 App Admin → Installation → EULA 中同步经审核的最终文本，并确认分销商条款。

#### 构建发行版

```bash
# 社区版
npm run tauri build

# Steam 渠道测试包（Windows x64）
npm run build:steam
```

两个渠道共用代码、数据库迁移和 `.kokoro` 备份格式。切换渠道前请退出正在使用同一份数据的程序。两版均可导入 VRM。Steam 版的 Live2D 仅使用随包的 Hiyori，导入旧备份时跳过破限提示词配置。切回社区版后可继续使用原有 Live2D 选择和提示词。

Steam 构建命令同时启用 Cargo 的 `steam` 特性、Tauri 资源配置和前端 Steam 模式。默认输出为 `src-tauri/target/steam-windows/`，测试时请使用整个目录。也可手动运行 Windows 工作流并勾选 `build_steam` 获取测试包。发布到 Steam 和接入 Steamworks 服务另行处理。

Steam 版把 Hiyori 运行文件内嵌到程序中，仅主窗口和桌宠通过模型协议读取。社区版沿用原模型目录。Steam 模组独立存入 `steam-mods`，仅支持无需权限的声明式主题和布局。社区版的脚本、模组目录和已保存的角色设置保留原样。

在执行 `npm run build:steam` 前设置以下环境变量，或在 GitHub Actions 仓库变量中配置手动 Steam 构建。默认全部保留。变量只对 Steam 构建生效。

| 变量值 | 打包效果 |
| --- | --- |
| `KOKORO_STEAM_NO_HIYORI=1` | 去掉 Hiyori 数据，使用 VRM 展示。Core 仍随包。 |
| `KOKORO_STEAM_NO_LIVE2D=1` | 同时去掉 Hiyori、Cubism Core 和 Live2D 查看器。 |
| `KOKORO_STEAM_NO_DEFAULT_VRM=1` | 去掉内置 VRM，保留用户导入。两种内置形象都移除时需自行选择 VRM。 |

设置 → 高级 → 隐私与反馈可调整自动采集选项，点保存后生效。第三方模型输出问题请联系相应服务商，本地模型可停用或更换。疑似违法内容可通过 Steam 反馈。Kokoro 的审核误判可自愿通过公开议题反馈。打开链接时应用不会附加会话、图片或密钥。

Steam 版在本机检查聊天输入、模型回复、工具调用、语音合成文本和新记忆。每轮流式回复收齐并通过检查后才显示。旧备份依然可以导入和浏览，组装上下文时沿用快速规则筛选历史记录。社区版保留逐段显示。审核本身在本机完成，聊天、绘图等服务商仍会收到相应请求。

Steam 版的语义审核使用 [Content Safety Guard Small](https://huggingface.co/Horizon-Labs/content-safety-guard-small/tree/1d4b2132d47a9f8f05b59310ef825403a44f5a43)。首次构建会下载并校验约 303 MB 的模型和分词器。离线构建可将 `KOKORO_TEXT_MODERATION_DIR` 指向同时含有 `model_quantized.onnx` 和 `tokenizer.json` 的目录。分发时请保留 `steam-windows/moderation/` 和 `licenses/`。文本组件无法加载时，需审核的内容会暂停处理。可用 Steam 文件完整性验证恢复缺失文件，开发版可重新构建。

图片审核使用 [OpenNSFW 的 ONNX 转换版](https://github.com/gawryco/opennsfw-onnx/tree/1cbe63c555cb147fb04668e2568517c9bd2379e2)。首次构建 Steam 版时会下载并校验模型，离线构建可把 `KOKORO_MODERATION_MODEL` 指向同一份 `open-nsfw.onnx`，校验值见 [build.rs](src-tauri/build.rs)。请使用静态 PNG、JPEG、WebP、BMP 或 GIF。外部聊天适配器需内联图片数据。图片无法审核时，该次请求会被拦截。

文字和图片审核都可能误判或漏判，图片分数也无法可靠判断年龄。上架前请用实际服务商和目标语言复测，并在 [Steam 内容调查](https://partner.steamgames.com/doc/gettingstarted/contentsurvey) 中说明实时生成内容的防护措施。自带 API Key、素材许可和提审准备见 [Steam 发行核对表](docs/release-reviews/steam-readiness.md)。

### 路径三：Nix / Flakes（仅 Linux）

```bash
nix develop
npm install
npm run tauri dev
```

更多 Nix 用法见 [docs/nix.md](docs/nix.md)。

## ✨ 核心能力

### 交互引擎

- Live2D 与 VRM 渲染、视线追踪、动作触发、桌面浮窗
- 模型热切换、帧率自定义

#### 使用 VRM 角色

在「设置 → 模型 → VRM」点击保存，即可启用内置的 **AvatarSample_A · Kokoro**。社区版和 Steam 版都可以离线使用它。也可以点击「导入 VRM」选用自己的模型。主界面和桌宠会同步使用当前角色的选择，切回 Live2D 时可继续使用原有配置。

- 「VRM 画质」由主界面和桌宠共享，保存后立即生效。标准档默认启用卡通明暗、轮廓光和眼睛高光，主界面的环境光会随可读取的背景图片渐变。节能档降低分辨率并限制在 24 FPS 以内。高质量档开启实时投影和超采样，适合显卡性能充足的设备。
- 支持包含内嵌资源的 VRM 0.x 和 1.0 文件，单文件上限 256 MiB。渲染需要 WebGL 2。表情、口型和视线效果取决于模型的骨骼与表情绑定。
- 内置模型随程序提供，始终只读。导入相同文件时会复用现有条目。自定义模型保存在本地模型库，删除前需先让引用它的角色切换到其他模型并保存。外部原文件保持原样。
- 旧版备份可直接导入。已有角色保留原有模型选择。新备份随角色保存模型标识，内置模型随应用可用，自定义模型文件请单独保管。换电脑后重新导入同一份 `.vrm` 即可恢复关联。自定义模型暂缺时先显示内置 VRM，记忆和对话仍可用。

### 多维架构

- 支持 Ollama 、llama.cpp 与 OpenAI 、Anthropic 兼容协议API接口
- `Codex Runtime — Experimental`：可选的本机运行时桥接，通过 `codex app-server --listen stdio://` 复用用户现有的 Codex 认证、模型与 provider 配置；Kokoro 不读取或存储 Codex 凭据，也不修改 Codex 配置。详见 [Codex Runtime 文档](docs/codex-runtime.md)。
- 支持多模态输入、上下文回溯、长期记忆与情感状态

### 音频交互

- TTS（文本转语音）：GPT-SoVITS、VITS、OmniVoice、OpenAI、Azure、ElevenLabs、Edge TTS、HeadTTS、Browser TTS
- STT（语音转文本）：Whisper / faster-whisper / whisper.cpp / SenseVoice
- 支持 VAD 自动停录与唤醒词链路

#### VRM 口型同步

两版的主界面和桌宠使用相同的播放时钟。普通音频自动使用随包的 [HeadAudio](https://github.com/met4citizen/HeadAudio) 英语模型在本机估计口型，效果受语种和音色影响。音频工作线程不可用时回退到音量和频谱估计，浏览器系统朗读沿用朗读事件。分析只使用播放中的音频，无需麦克风。

要使用服务端提供的逐音素时间戳，请另行启动 [HeadTTS REST 服务](https://github.com/met4citizen/HeadTTS#restful-api)，在“设置 → 语音合成”添加 HeadTTS，填写服务根地址（默认 `http://127.0.0.1:8882`），保存并选为当前提供商。先用英语音色 `af_bella` 试听英文短句。服务需支持 POST `/v1/hello` 和 `/v1/synthesize`，返回 WAV 及等长的 `visemes`、`vtimes`、`vdurations`（毫秒）。遵循服务端的单次长度和语言限制。应用只向选定的合成服务发送待朗读内容，时间表随音频缓存，切换语音或中断播放时重置。

#### 中文强制对齐（实验性）

社区版和 Steam 版的 GPT-SoVITS、Local VITS 可对完整的中文 WAV 做本地强制对齐。程序使用实际朗读原文和音频估算声母、韵母边界，再将结果交给主界面或桌宠的 VRM 播放器。原始音频样本保持不变。仅分析本次合成，程序不会把语音或原文传给额外的对齐服务。

打开“设置 → 语音合成 → 中文口型对齐”，点击“一键安装”。应用从 [Tiny Aligner 上游](https://github.com/krmanik/tiny-aligner/tree/1f07ad6d186c70baac4fae26c605cc84660d65f7/browser/public)下载约 14.3 MB，校验通过后，新合成的语音即可使用。已有安装会自动识别。文件损坏时可点“修复安装”，旧目录会保存在同级的 `.tiny-aligner-backup-*` 中。网络受限时，可在源码目录用 `npm run install:alignment -- "模型目录"` 离线导入上述版本的 `model.onnx` 和 `lexicon.json`，随后重启应用。

两版共用应用数据目录中的 `models/tiny-aligner`。退出后移走该子目录即可停用。组件独立于记忆备份，发行包不包含权重或词典。详见 [Tiny Aligner 商业授权核对记录](docs/release-reviews/tiny-aligner.md)。

模型每 20 毫秒输出一帧，复合韵母的口型过渡由程序估算。多音字、数字、方言、背景音乐或合成器改写文本会影响效果。当前处理含汉字、时长 0.1 至 20 秒且不超过 12 MiB 的单句 WAV。缺少词条、匹配质量偏低、加载超时或格式不支持时沿用原来的实时口型。首次合成会在等待语音服务时预加载，若第一句提前返回，后续新句仍可使用对齐。

### 可拓展性

- MOD 框架：HTML/CSS/JS 超高自由度 UI 主题替换 + QuickJS 脚本沙箱
- MCP 支持：连接 MCP Server 并调用外部工具
- [官方内容仓库](https://github.com/chyinan/Kokoro-Registry) 提供角色、主题与功能扩展，可按需下载。
- 支持 SillyTavern 角色卡导入功能（酒馆）

### 远程连接

- 内置 QQ、Telegram、Discord、LINE、Webhook 五种 Bot 服务
- AstrBot 集成：通过带认证的通用 Webhook 将 AstrBot 消息接入 Kokoro，支持按角色与会话处理文本、图片和音频，并返回文本或媒体响应。详见 [AstrBot 集成文档](integrations/astrbot-kokoro/README.md)。
- 将各平台支持的消息类型桥接到 AI 管线

## 🏗️ 技术架构

```mermaid
flowchart LR
  subgraph FE["Frontend (React + TypeScript)"]
    FE_UI["UI Layout Engine"]
    FE_REG["Component Registry"]
    FE_THEME["Theme & MOD UI"]
    FE_BRIDGE["kokoro-bridge.ts"]
    FE_UI --> FE_REG
    FE_REG --> FE_THEME
    FE_THEME --> FE_BRIDGE
  end

  subgraph IPC["Tauri Typed IPC"]
    IPC_INVOKE["invoke / events"]
  end

  subgraph BE["Backend (Rust / Tauri v2)"]
    BE_CMD["Commands Layer"]
    BE_ORCH["AI Orchestrator"]
    BE_MULTI["LLM / TTS / STT / Vision / ImageGen / MCP"]
    BE_MOD["MOD Runtime (QuickJS)"]
    BE_BOT["Bot Bridges (QQ / Telegram / Discord / LINE / Webhook)"]
    BE_CMD --> BE_ORCH
    BE_ORCH --> BE_MULTI
    BE_MOD --> BE_CMD
    BE_BOT --> BE_CMD
  end

  subgraph DATA["Data & Runtime Config"]
    DB[("SQLite: memories / summaries / conversations / characters")]
    CFG["Config Files: llm/tts/stt/vision/imagegen/mcp/bot"]
  end

  subgraph EXT["External Services"]
    EXT_LLM["OpenAI-Compatible / Anthropic / Ollama / llama.cpp / Codex Runtime"]
    EXT_TTS["TTS Providers"]
    EXT_MCP["MCP Servers"]
    EXT_BOT["QQ / Telegram / Discord / LINE / Webhook"]
  end

  FE_BRIDGE <--> IPC_INVOKE
  IPC_INVOKE <--> BE_CMD

  BE_MULTI <--> EXT_LLM
  BE_MULTI <--> EXT_TTS
  BE_MULTI <--> EXT_MCP
  BE_BOT <--> EXT_BOT

  BE_ORCH <--> DB
  BE_CMD <--> CFG
```

- 前端：声明式布局、组件注册、主题系统、MOD UI 注入
- 后端：命令模块 + 多模态编排（LLM/TTS/STT/Vision/ImageGen/MCP）
- 数据层：以 SQLite 为底座构建本地优先记忆层，统一持久化角色、会话、摘要与长期记忆，并通过 `embedding + FTS5 BM25 + RRF` 混合检索提供稳定长期上下文；梦境整理结合规则筛选、LLM 复核与定时/手动任务，对重复、冲突和可合并记忆进行持续治理。

详细设计见 [docs/architecture.md](docs/architecture.md)。

## 🗺️ 路线图

### 现在

- 跨平台稳定性与兼容性验证（Windows / Linux / macOS）
- 在线服务链路深度测试
- 记忆系统与多模态体验持续优化

### 下一步

- 角色市场 / 工坊
- 移动端支持探索（iOS / Android）
- 开发者扩展生态增强

## 🤝 参与贡献

欢迎通过以下方式参与：

1. **Pull Requests**：修复问题或新增功能。
2. **Issues**：提交问题与改进建议。
3. **Discussions**：分享想法与实践。
4. **Design contributions**：欢迎提供 Logo / 视觉资产。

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

**AvatarSample_A · Kokoro** 基于 VRoid Project（pixiv Inc.）的 [AvatarSample_A](https://hub.vroid.com/en/characters/2843975675147313744/models/5644550979324015604) 精修。该模型及其中的原始素材单独适用 [VRoid 样本模型使用条件](https://vroid.pixiv.help/hc/ja/articles/4402394424089-AvatarSample-A-Z)，不属于项目的 MIT 授权，也不是 CC0 素材。改作范围与分发注意事项见[模型说明](src-tauri/resources/vrm/NOTICE.md)。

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
