# Tiny Aligner 商业授权核对记录

2026 年 12 月 17 日按 Kokoro 社区版和买断制 Steam 版核对。核查版本为 [krmanik/tiny-aligner 的固定提交](https://github.com/krmanik/tiny-aligner/tree/1f07ad6d186c70baac4fae26c605cc84660d65f7)。

**当前建议让用户主动从上游下载，保留本地离线导入。** 将权重和合并词典放进付费程序、免费安装包、Steam 仓库或自建镜像，都涉及向用户提供文件副本。当前核查到的材料不足以确认这些授权。应用只提供独立的 Rust 推断实现和可选下载入口，下载行为本身也不会扩大用户获得的使用权。

| 资产 | 官方材料和处理依据 |
| --- | --- |
| 实现代码 | [README 的许可段落](https://github.com/krmanik/tiny-aligner/blob/1f07ad6d186c70baac4fae26c605cc84660d65f7/README.md#license)把 MIT 标在 Code 项。若将上游代码或其实质部分随产品交付，应保留适用的版权和 [MIT 许可全文](https://opensource.org/license/mit)。 |
| 声学模型 | [作者提交产物时的记录](https://github.com/krmanik/tiny-aligner/commit/8caea195575a7d8e9a62a4b35ea20d06b82387b3)说明了 ONNX 导出方式。仓库缺少明确覆盖训练权重的授权文本。模型可下载、代码可商用，两者均不足以证明付费软件可再分发权重。 |
| 训练数据 | [AISHELL-1](https://www.openslr.org/33/) 标注 Apache 2.0，[LibriSpeech](https://www.openslr.org/12/) 标注 CC BY 4.0。需按实际使用及交付内容判断各项义务，不能直接推导权重或合并词典的许可。 |
| 双语词典 | 作者说明合并了 AISHELL 与 CMUdict。README 称 CMUdict 属公有领域，但[该提交使用的原词典](https://github.com/krmanik/tiny-aligner/blob/1f07ad6d186c70baac4fae26c605cc84660d65f7/data/lexicons/cmudict-0.7b#L11-L35)和 [CMU 官方许可](https://github.com/cmusphinx/cmudict/blob/master/LICENSE)要求再分发时保留版权、条件及免责声明。日后若取得合并产物授权，还应核对中文词典的来源、署名和修改记录。 |

## 发行决策

- 当前两版在 App 内显示来源和下载大小。只有用户点击后才发起请求，直接取固定版本的两个文件，分别检查长度和 SHA-256。下载请求不附带对话、音频或密钥。GitHub 会看到常规网络请求信息。
- [Steam 审核指南](https://partner.steamgames.com/doc/store/review_process)要求启动必需的内容通过 Steam 交付。保持该增强组件可选，未安装、下载失败或离线时依然能启动、聊天并使用原有口型。商店页应注明可选下载、联网要求及适用语音服务。此安排仍须接受平台审核。
- 直接内置前，请[项目维护者](https://github.com/krmanik/tiny-aligner/issues)书面确认该版本的模型与合并词典是否允许商业集成、向最终用户再分发、镜像托管、修改及量化，并列明第三方许可和署名要求。若取得肯定答复，保留原文和版本，补齐相关许可文件再调整打包清单。若权利人对商业产品中调用该模型本身有限制，需在发行前取得授权或改用许可明确的替代品。
