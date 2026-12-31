# 从源码构建 Kokoro Engine

## 环境要求

- [Node.js](https://nodejs.org/)（v20.19+ 或 v22.12+）
- [Rust](https://www.rust-lang.org/tools/install)（stable）

## 安装与运行

```bash
git clone https://github.com/chyinan/kokoro-engine.git
cd kokoro-engine
npm install
npm run tauri dev
```

Tauri 启动入口会在当前 PATH 找不到 Cargo 时，自动查找 `CARGO_HOME/bin` 和用户目录下的 `.cargo/bin`，供本次启动及其子进程使用。安装 Rust 后，即使终端或 IDE 仍继承旧 PATH，也可直接运行上述命令。

## 准备 Live2D Core

首次启动或打包桌面端前，请从 [Cubism SDK for Web](https://www.live2d.com/en/sdk/download/web/) 阅读并接受适用协议，使用随 SDK 提供的 Core 5.1.0。将 `Core/live2dcubismcore.min.js` 放到 Git 已忽略的 `public/live2dcubismcore.min.js`，或将环境变量 `KOKORO_CUBISM_CORE` 指向该文件再运行 `npm run prepare:core`。开发启动和桌面打包会自动校验文件。现有检出更新前请在仓库外保留已授权的原件，Git 更新可能清掉原先跟踪的文件。

三平台发行工作流优先使用仓库 Actions Secrets `KOKORO_CUBISM_CORE_BR_1` 和 `KOKORO_CUBISM_CORE_BR_2`。将校验通过的官方文件用 Brotli 压缩，整体编码成 Base64 后等分为两段，按顺序保存。更新时同时更换两段和校验值。也可清空两段，改用仓库 Actions Secret `KOKORO_CUBISM_CORE_URL`，指向有权限使用的私有 HTTPS 直链，要求无需重定向。配置后将 Actions Variable `KOKORO_CORE_READY` 设为 `true` 恢复 main 分支自动打包。手动和标签发行也会校验原件。公开源码测试无需下载 Core。请勿上传单独的 Core 或包含该文件的前端 dist。

## 最终用户许可

两版启动时在创建窗口及服务之前显示 [共同协议](../src-tauri/resources/EULA.txt)。确定后在当前系统用户的 Kokoro 数据目录保存协议摘要、时间与版本。取消或关闭退出，原数据保留。相同协议跨版本共用记录，正文变更会重新询问。安装资源中的 `EULA.txt` 可随时查阅。Steam 发行前需在 App Admin → Installation → EULA 中同步经审核的最终文本，并确认分销商条款。

Linux 的 DEB/RPM 发行包会在应用资源目录中提供 `runtime/libonnxruntime.so`，不需要用户另行安装 ONNX Runtime 才能加载本地记忆模型。开发环境仍支持从可执行文件或工作目录旁加载，也允许用 `ORT_DYLIB_PATH` 显式指定兼容的运行库。缺少或不兼容的运行库会在下载、初始化记忆模型之前报告，而不是要求用户反复下载模型。Linux 包同时附带官方 [ONNX Runtime 1.23.0](https://github.com/microsoft/onnxruntime/releases/tag/v1.23.0) 的原样 LICENSE 与 ThirdPartyNotices.txt；更新运行库时同步更新此目录的许可文件。

## 构建发行版

```bash
# 社区版
npm run tauri build

# Steam 渠道测试包（Windows x64）
npm run build:steam
```

两个渠道共用代码、数据库迁移和 `.kokoro` 备份格式。切换渠道前请退出正在使用同一份数据的程序。两版均可导入 VRM。Steam 版的 Live2D 仅使用随包的 Hiyori，导入旧备份时跳过破限提示词配置。切回社区版后可继续使用原有 Live2D 选择和提示词。

macOS 社区版将与目标架构对应的 ONNX Runtime 1.23.0 库放入 `Kokoro Engine.app/Contents/Frameworks/libonnxruntime.dylib` 并签名，附带官方许可与第三方声明。发行工作流通过固定的官方归档校验值准备运行库，验证 APP 和 DMG 中的库（架构、代码签名和原生 API 加载），无须用户单独安装。开发构建仍可从工作目录或可执行文件旁加载，显式的 `ORT_DYLIB_PATH` 优先。切换本地构建架构或版本时，请先移除旧的生成文件 `src-tauri/libonnxruntime.dylib`；更新版本时同步更新 [.github/scripts/prepare-macos-ort.sh](../.github/scripts/prepare-macos-ort.sh) 中的校验值与许可文件。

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

图片审核使用 [OpenNSFW 的 ONNX 转换版](https://github.com/gawryco/opennsfw-onnx/tree/1cbe63c555cb147fb04668e2568517c9bd2379e2)。首次构建 Steam 版时会下载并校验模型，离线构建可把 `KOKORO_MODERATION_MODEL` 指向同一份 `open-nsfw.onnx`，校验值见 [build.rs](../src-tauri/build.rs)。请使用静态 PNG、JPEG、WebP、BMP 或 GIF。外部聊天适配器需内联图片数据。图片无法审核时，该次请求会被拦截。

文字和图片审核都可能误判或漏判，图片分数也无法可靠判断年龄。上架前请用实际服务商和目标语言复测，并在 [Steam 内容调查](https://partner.steamgames.com/doc/gettingstarted/contentsurvey) 中说明实时生成内容的防护措施。自带 API Key、素材许可和提审准备见 [Steam 发行核对表](release-reviews/steam-readiness.md)。

[Nix / Flakes](nix.md) · [开发环境存储管理](developer-storage-guide.md)
