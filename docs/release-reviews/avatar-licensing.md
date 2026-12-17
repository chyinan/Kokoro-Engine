# Kokoro 的角色与 SDK 商业发行授权核查

核对日期为 2026 年 12 月 16 日。以下按独立发行、最近年度商业活动总销售额低于 1,000 万日元、Windows Steam 买断、玩家自带 API Key 或使用本地模型评估。范围为角色、渲染组件和对应的发行渠道。依据依次为官方日文协议、官方授权页与 FAQ、项目实物。其他产品案例只用于说明可争取的方案。

**首选保留 Hiyori、VRM 导入及精修版 AvatarSample_A。** 先把两版放在同一封咨询里交给 Live2D，确认产品分类和历史分发，再让 pixiv 核实付费应用内嵌这一具体用法。现阶段最影响发行成本的是 Live2D 对整款应用扩展能力的认定。

| 对象 | 现有依据 | 送审前还要解决 |
| --- | --- | --- |
| Steam 的 Cubism SDK | 小规模主体发行普通应用通常可免发行协议和费用。AI 聊天界面原则上可用。 | 固定 Hiyori 后仍能载入 VRM、角色和 Mod。确认可扩展应用分类、两版的授权单位和中间件并用。 |
| Hiyori Momose | 属 Live2D 原创角色。满足规模、用途及个别条件时，允许商用。 | 确认成品内的运行文件分发、可配置人格、AI 生成内容和宣传边界。保持角色设计和版权信息。 |
| 精修版 AvatarSample_A | 官方明确列出商用、应用内角色、改造及销售改作的例子。 | 确认买断软件中随附完整改作数据的情况。模型数据不另行计价或提供导出。 |
| 社区版和公开源代码 | 社区版可自由追加 Live2D 模型。历史提交还单独提供了 Core 和样本运行文件。 | 按可扩展应用准备咨询，核实免费版条件、历史版本、源仓独立文件及 Hiyori 在自由对话中的使用。 |

## 1. 先确定 Live2D 发行类别

[SDK 发行页](https://www.live2d.com/sdk/license/)把安装在 PC 上运行的聊天程序归入本地安装的应用来考量。Kokoro 通过 Tauri/WebView 使用 Web SDK，交付物是安装在 Windows 上的桌面软件。官方 AI 栏先要求判断是否属于可扩展应用。其后的买断链接指向[不含 PC 的 E 方案](https://www.live2d.com/sdk/license/purchase_plan02/)，[F 方案](https://www.live2d.com/sdk/license/purchase_plan01/)又以主机和 PC 游戏为对象。让 Live2D 按非游戏桌面软件和实际营收模式选定计划。

- [专有协议 v2.1](https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_jp.html) §1.5 的日文定义包括通过追加或组合文件、数据使用或生成不特定数量的模型或数据，也包括一个标题内包含或访问其他作品的情形。§1.6 对公开、分享、宣传等出版行为的覆盖很广。§§2.1–2.2 对可扩展应用要求事先申请、批准和特别合同。日文解释优先。
- [规模 FAQ](https://help.live2d.com/sdk/sdk_007/)按发行主体最近会计年度的整体商业销售额计算，无会计年度时取过去一年。实质受控时要考虑控制企业的规模。达到 1,000 万日元就应重审主体资格和 Hiyori 使用权。专有协议 §2.2 对年内超过门槛规定了通知期限，最迟为随后第二个月月底，合同可能追溯到超线月份。
- [发行 FAQ](https://help.live2d.com/sdk/sdk_001/)按发行作品及营收模式判断。Steam 版固定 Hiyori 有利于争取普通应用分类。共享代码、配置、角色与 Mod，支持任意 VRM 和自定义角色配置，均应如实说明。普通人设是否被视为独立作品、两个渠道能否分别认定，公开协议没有逐项定论。
- 社区版支持直接追加 Live2D 模型，应按 A 类高风险情形准备。完全免费通常难以满足收益模式要求，官方保留另订条件的可能。[向 Live2D 咨询](https://www.live2d.jp/contact/)时一并说明已有分发。需要签约时，官方发行页要求最迟在发行前一个月完成签约，建议在商店宣传和对外测试前先问清。

### 买断成本

[A 类公开费率](https://www.live2d.com/sdk/license/expandable/)对一般用户和小规模经营者列出的初始费、年费均为零，分成为每份 300 日元与内容销售额的 20% 取高者。平台手续费和税费扣除前计算，按季度报告。公开费率包含专用标识与案例展示等前提，实际条件由审批和合同确定。

| 假设全季每份成交价一致 | 折算每份分成 | 占成交价 |
| --- | ---: | ---: |
| ¥800 | ¥300 | 37.5% |
| ¥1,500 | ¥300 | 20% |
| ¥2,500 | ¥500 | 20% |

单位为日元。先按每季总销量与总销售额向官方核实比较方式，尤其是多币种、折扣、退款和捆绑销售。低价区的成本可能高于单纯按 20% 估算的结果。普通应用小规模豁免成立时，表中 A 类分成不适用。

### Cubism 与 VRM 并用

专有协议 §6.8、[Open Software 协议 v1.4](https://www.live2d.com/eula/live2d-open-software-license-agreement_jp.html) §5.7 和[素材协议 v1.6](https://www.live2d.com/eula/live2d-free-material-license-agreement_jp.html) §4.1.7 均涉及竞争或潜在竞争中间件。Kokoro 由 Cubism 处理 Live2D，three-vrm 处理 VRM，每个舞台选择一条渲染路径，保留各自格式。[官方 Animaze 案例](https://www.live2d.com/en/showcase/title/animaze/)同时列有 Live2D、3D 和 VRM 导入。这个案例支持申请并存，具体合同只对相应产品生效。

## 2. Hiyori 要单独核实角色使用权

[桃瀬ひより官方页](https://www.live2d.com/learn/sample/momose-hiyori/)列出应用和头像用途，也列出用于嵌入的 runtime 文件。素材协议 §§1.22–1.24、2.1.3.1 允许合资格的一般用户和小规模经营者商用。主体升级后，§2.1.3.2 的默认用途主要为内部或监修，另有特定短期宣传的事前书面批准机制。长期买断产品需要重新取得适用依据。付清 SDK 费用本身不能扩展角色授权。

1. **角色设计与署名。** [个别条款](https://www.live2d.com/learn/sample/model-terms/)禁止改变 Hiyori 的设计。保留原画、发色、服装、比例、模型名与权利信息。聊天昵称、人格和语音与原模型身份分开说明。对其他角色规定的姓名或设定限制应按各自条款理解。随样本提供的音频另受 §2.1.3 限制。当前 Steam 包仅含模型运行数据和声明。
2. **用户能看到什么。** [AI FAQ](https://help.live2d.com/other/other_33/)原则上允许在条款范围内制作 AI 头像和聊天界面。Hiyori 官方页注意事项第 3 条看重观众是否会把色情、暴力、猎奇等表达归于角色。素材协议 §4.1.7 还涉及侮辱、歧视、鼓吹犯罪、政治或宗教主张等。应测试自定义人格、旧记录回放、桌宠气泡、朗读、Mod、图片背景、用户自带服务和 VRM 加载失败后的回退。现有审核只能降低风险，社区版尤其要确认自由对话条件。
3. **作品与素材副本。** 素材协议 §§1.9–1.10、2.1.3、4.1.1 区分作品中的配布和原件副本的再配布。[官方早期答复](https://forum.live2d.com/discussion/659/サンプルモデルの桃瀬-ひよりについて)明确拒绝把样本作为 FaceRig 创意工坊项目发布。当前 Steam 版在编译时将 Hiyori 运行数据内嵌为只读资源，主界面和桌宠通过模型协议加载。安装目录中同名文件不会替换模型。应向 Live2D 确认该交付形式。未查到强制加密要求，封装方式本身也无法替代许可。
4. **商店。** 在应用介绍和 Steam 商品介绍有足够空间的位置按[官方长版](https://www.live2d.com/en/learn/sample/model-terms/)标注，短版用于空间受限的场合。工程的长版在 [en.json 的 settings.about.sample_notice](../../src/ui/locales/en.json)。建议用实机截图，保留角色身份，商标及主视觉另请确认。避免将 Hiyori 当作自有品牌形象、改画角色或暗示官方推荐。

## 3. 精修版 AvatarSample_A

[VRoid Project 模型页](https://hub.vroid.com/en/characters/2843975675147313744/models/5644550979324015604)允许个人与企业商用、改造、再分发和用作头像，免署名，并明确指向样本专门条件。[角色权限说明](https://vroid.pixiv.help/hc/en-us/articles/360013153714)涵盖人格和宣传用途。语音、音乐或他人的身份仍须有各自权利依据。

- [日文 A–Z 条件](https://vroid.pixiv.help/hc/ja/articles/4402394424089-AvatarSample-A-Z)明确列举应用角色、制作图像视频、制作并销售原创改作。禁止标为 CC0、用于角色创建服务及虚构官方背书。关于收费再分发样本文件或其中素材，日文有“无正当理由”的限定，[英文版](https://vroid.pixiv.help/hc/en-us/articles/4402394424089-VRoidPreset-A-Z)表述更严。两版都没有给出改多少才算原创，或随付费应用内嵌即可自动豁免的标准。
- 当前 [Kokoro 改作说明](../../src-tauri/resources/vrm/NOTICE.md)记录了脸部、头发、服装网格和材质的修改与新增配饰。模型保留作者、来源、条款链接和 `Other`。运行时是只读默认角色，成品中含完整 VRM 字节。保留源模型取得途径、原始版本与实际改作记录，并请 pixiv 确认随应用提供、宣传和公开源码中的免费副本。避免以模型文件、可复用贴图或付费模型 DLC 作为销售对象。
- [Studio 指南第 2、3 项](https://vroid.com/studio/guidelines)区分素材特约和制作工具。现有昵称、人设、语音、选择现成头像、表情与口型属于角色播放和配置场景。有意基于样本网格变形、组合贴图、生成或导出新模型时，应先另行申请。

## 4. 发行包、开源仓库和终端许可

| 检查对象 | 核对结果与行动 |
| --- | --- |
| Cubism Core | [Web 可再分发清单](https://github.com/Live2D/CubismWebSamples/blob/develop/Core/RedistributableFiles.txt)列有 `live2dcubismcore.min.js`。按专有协议 §§5.1–5.3、6.2、6.8，核实对应版本、重要集成功能、原样保留、标识、分发者与终端用户同等保护条款。保留原 SDK 包的清单和取得记录。 |
| Framework 与封装 | [pixi-live2d-display 0.4.0](https://github.com/guansss/pixi-live2d-display/tree/v0.4.0) 外层为 MIT，其中的 [Cubism Web Framework](https://github.com/guansss/CubismWebFramework/blob/1f9cdfd140e87ba0ae68a356bb5ec339a0e65f99/LICENSE.md) 受 Open 协议 §§2.2–2.3、5.6–5.7 约束。向官方确认普通小规模豁免在两套协议下的适用方式。Kokoro 的 MIT 范围限自有代码。 |
| 公开源码 | [官方 Web 手册](https://docs.live2d.com/en/cubism-sdk-manual/cubism-sdk-for-web/)说明其 GitHub 仓库排除 Core。[官方论坛的库分发答复](https://creatorsforum.live2d.com/t/topic/1942)亦要求该场景排除 Core。Core 已调整为构建时从本地或私有来源取得，历史提交仍包含原件。项目 Git 仍跟踪 Hiyori/Haru 运行文件和改作 VRM。优先请权利方确认历史与当前分发，规划开发者从[官方渠道](https://www.live2d.com/en/sdk/download/web/)自行接受协议并取得运行库、构建时注入受控资源。单独移除当前文件仍会留下历史。 |
| 最终用户与平台 | 两版启动时已要求用户同意[应用许可](../../src-tauri/resources/EULA.txt)，拒绝会退出。协议摘要和接受时间仅存本机，正文变更后需重新同意。另需确认 Steam 分销协议及终端同意覆盖专有协议 §5.2.2。请法务拟定与自有 MIT 权利分开的保护条款。按 [Steam 审核流程](https://partner.steamgames.com/doc/store/review_process)在 App Admin → Installation → EULA 配置协议，确认接受时点并在干净账号上实测。社区版也要有对应安排。 |

本次核对的 [Steam 资源清单](../../scripts/package-steam-windows.mjs)包含 Hiyori 的 17 个运行文件和一份说明，另含[组件归属说明](../../src-tauri/resources/licenses/avatars/NOTICE.md)、库许可及 VRM 说明。Steam 目录未见 Haru 模型、单独的 VRM、建模工程或随包 Mod。Web SDK 随前端嵌入，Steam 版使用独立的 steam-mods 目录，仅允许无需权限、脚本或网页组件的主题与布局。社区版另含 Haru，需纳入同一次询问。

### 构建与来源核验

| 核对对象 | 2026 年 12 月 16 日核验结果 |
| --- | --- |
| Hiyori PRO | [官方样本页](https://www.live2d.com/en/learn/sample/momose-hiyori/)的[英文下载包](https://cubism.live2d.com/sample-data/bin/hiyori/hiyori_en.zip)中，`hiyori_pro/runtime/` 下的 1 个模型、2 张贴图、4 个配置、10 个动作与仓库及 Steam 测试包逐字节一致。此次下载包的 SHA-256 为 `1e4254d561f2a151562aa67036d78e17e4ffee08869b8ce10ab6052a05e2b3a4`。 |
| Cubism Core | 两版可执行文件内的 Web 资源解压后与核对时本机的 `live2dcubismcore.min.js` 一致，SHA-256 为 `913e10e881aa7abec8e65bbb8c2540db3fe9acf987c7537befa521f8a7f51009`。对外发版前另核对当初取得的 SDK 原包、可再分发清单及适用协议。 |
| AvatarSample_A · Kokoro | 两版可执行文件均内嵌完整的 16,369,976 字节改作，SHA-256 为 `2e4376ea9caf18e86ee3bc630669bcc7b63c8b7211b00eb965d54c5b6aeeb040`。实际显示需要将模型数据提供给渲染器。无单独文件和导出按钮，仍应向权利人说明完整字节随付费产品交付。 |

本次校验用于识别实际交付的素材。许可范围以权利人的条款和答复为准。商店用图、用户上传内容、语音模型及角色以外的全产品开源依赖需另行核对。

## 5. 建议的决策顺序

1. **先问 Live2D。** 提交两个渠道的能力对照、实际界面、目录和商业模式，询问可扩展性、VRM 并用、Hiyori、源仓、分发者与用户条款。若被认定为 A 类且成本可接受，走[正式申请](https://www.live2d.jp/application-publication-license/)保留功能。若成本过高，先让对方指出触发分类的具体能力，再考虑只限 Steam 的调整。
2. **同时问 pixiv。** 通过 [VRoid Studio 官方咨询入口](https://vroid.com/studio/guidelines)确认改作与成品收费交付。个别模型权利未落实时，可只换为有完整商业授权的原创默认 VRM，保留 VRM 导入和渲染。
3. **按问题范围选备选方案。** 仅 Hiyori 授权有障碍时，优先换成已取得发行权的 Live2D 角色。若 SDK 整体授权未落实，Steam 才考虑仅交付 VRM。该方案需一并排除 Core、Framework、Hiyori 和隐式回退路径，排查包内文件与内嵌资源。
4. **保留用户数据。** 两版继续共用备份结构和角色 ID。若某版暂时缺少模型，只改变展示时的临时回退，保留原模型选择、角色实例、对话和记忆。验证跨版本导入、重导、编辑后重导、重启、切回社区版及两个窗口。手动备份可能带入用户角色资源，恢复数据和允许展示要分开处理。核对[角色激活](../../src-tauri/src/characters/activation.rs)、[内置模型协议](../../src-tauri/src/commands/live2d_protocol.rs)、[VRM 加载失败的回退](../../src/features/avatar/AvatarStage.tsx)与[备份导出](../../src-tauri/src/commands/backup/export.rs)。

本文件是发行准备记录。取得书面答复后，请记录许可主体、产品版本、平台、销售区域、宣传范围、有效期、分成和续审条件。对外发布以适用协议及权利方答复为准。
