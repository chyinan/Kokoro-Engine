# Kokoro Engine 的 Steam 发行核对表

2026 年 12 月 16 日核对。优先保留本地推理与用户自带 API Key 两种选择。正式送审前，先确认软件分类、第三方服务使用方式和内置角色的发行权。

## 用户自带 API Key

两款已发售的桌面伴侣提供了参考。[AikoMate](https://store.steampowered.com/app/4426320/AikoMate/) 允许用户自行选择本地模型或云服务，语言模型和语音可以分别配置。[LiveMate](https://store.steampowered.com/app/4703580/LiveMate/) 是付费软件，也允许用户自带云服务密钥。两款产品都提供本地选项。商店页展示的是它们各自的方案，具体审核条件由 Valve 确认。

| 情况 | Kokoro 的处理建议 |
| --- | --- |
| 用户已有模型或云服务账号 | 保留自带密钥和本地连接。清楚列出哪些功能需要网络、第三方账号、额外费用、外部运行时或模型下载。按实际情况填写第三方账号、AI 服务和系统需求。 |
| 开发者向玩家供应按量收费的 AI 服务 | 按 [Valve 的实时 AI 服务说明](https://partner.steamgames.com/doc/gettingstarted/contentsurvey) 管理玩家访问和收款。可计入售价或采用 Steam 支持的收费方式。应用内购买走 [Steam 钱包](https://partner.steamgames.com/doc/features/microtransactions)。 |
| 当前产品提交审核 | 向 [Steamworks 支持](https://help.steampowered.com/en/wizard/HelpWithPublishing?issueid=902) 说明 Kokoro 由玩家自行选择端点和密钥，开发者是否代收费用，以及无密钥时可用的功能。请其确认申报方式和适合的[非游戏软件类别](https://partner.steamgames.com/doc/gettingstarted/onboarding)。 |

## 内容调查和测试入口

- [ ] 按[内容调查](https://partner.steamgames.com/doc/gettingstarted/contentsurvey)核实所有随包素材，包含未展示的成人内容。按实际制作过程申报用户会接触的预生成 AI 资源，例如图像、声音、剧情和翻译。单纯用 AI 辅助编程与直接分发生成的内容分开判断。
- [ ] 披露实时聊天、翻译、图片、语音、视觉描述及后台记忆生成。Valve 目前拒绝实时生成仅限成人的色情内容。另按[准入规则](https://partner.steamgames.com/doc/gettingstarted/onboarding)检查真人露骨图像、儿童剥削、仇恨言论、诽谤、侵权及销售地区的违法内容。
- [ ] 用实际拟发布的 Windows 目录在干净机器上从 Steam 启动。核对 WebView2、ONNX Runtime、两套审核模型和角色资源。按[审核流程](https://partner.steamgames.com/doc/store/review_process)为审核人员准备可用的测试方式，说明本地推理所需配置，涉及外部账号的功能提供临时测试访问。只在 Steamworks 审核备注中交付测试凭据。
- [ ] 首次启用远程语音、摄像头和屏幕分析时核对用户授权与数据去向。列明服务商可能收到的文本、画面和音频，说明如何关闭、删除和导出。检查第三方 Mod 与工具独立处理数据的情况。
- [ ] 验证玩家发现漏判后可以反馈。[Steam 浮层](https://partner.steamgames.com/doc/features/overlay)在 Software 类型中默认关闭。“隐私与反馈”提供 Steam 支持和 Kokoro 公开议题的独立链接。链接不附带对话。需在正式 Steam 客户端核实平台可用的举报入口。

## 当前实现可支持的说明

Steam 版先用本地文字规则筛查，再用[多语言分类器](https://huggingface.co/Horizon-Labs/content-safety-guard-small)检查请求及模型输出。回复审核会带入本次提问的末尾作为上下文，长文本分段重叠检查。每轮流式回复通过检查后才显示，工具执行前检查参数。语音合成前检查文字，图片提示词与返回的静态图片分别审核。检查所需模型缺失或校验失败时，受影响的请求会被拦截。

旧备份按原格式导入。已有记录可以浏览，参与上下文时使用快速规则筛选。新增记忆、修改、合并建议和会话摘要另做语义审核。审核模型在本机运行，用户选择的远程服务仍会收到相应请求。

需要单独验证的范围包括跨多轮暗示、多语言误判、二次元图片与年龄判断、用户导入模型的贴图、第三方界面和合成后的音频。使用真实供应商进行回归，记录误拦与漏拦。若开放创意工坊分享，按[审核流程](https://partner.steamgames.com/doc/store/review_process)补充公开内容的管理方式。

## 内置角色与 SDK

买断制的保留方案、按销量计费示例、两版差异及书面确认事项见[角色与 SDK 商业发行授权核查](avatar-licensing.md)。

- [ ] **Hiyori 和 Cubism Core**。Steam 版固定 Hiyori，保留其原始设计。核对[样本条款](https://www.live2d.com/en/learn/sample/model-terms/)对应用及商店说明的完整版权文字要求，以及[专有协议第 5 条](https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_en.html)对再分发和用户同意的要求。将两版的模型导入、VRM、角色包与 Mod 能力分别列给 Live2D，确认是否属于[可扩展应用](https://www.live2d.com/en/sdk/license/expandable/)，适用时应在发行前完成审批与签约。
- [ ] **内置 VRM**。保留 [AvatarSample_A 的来源和改作说明](../../src-tauri/resources/vrm/NOTICE.md)。[pixiv 的样本条款](https://vroid.pixiv.help/hc/en-us/articles/4402394424089-VRoidPreset-A-Z)允许商用和改作，另有限制有偿再分发样本文件、素材及制作角色创建服务的条款。付费捆绑前向权利方确认当前改作和封装方式，或换成发行权明确的原创角色。
- [ ] **商店宣传**。确认模型、音乐、字体及截图均有宣传使用权。商店描述只列可用功能，使用实际运行截图，按[图像素材规范](https://partner.steamgames.com/doc/store/assets/rules)准备适龄的胶囊图。
