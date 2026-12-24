# 论文、代码来源与同类方案

## 先看比较口径

检索实验问的是「给定问题，能否找到包含证据的会话」。问答实验还需要固定回答模型、上下文预算和评分器。下表按实际解决的问题比较，未在同一套环境运行的产品不参与排名。

| 方案 | 主要处理对象 | 与 dsh-lcm 的关系 |
|---|---|---|
| [dsh-lcm](../README.md) | DSH 会话日志与当前上下文 | 对工具结果做预览和本地小切，按需提交摘要，保留可回读的事件序号。 |
| [DSH Basic](https://github.com/deepseek-ai/deepseek-harness) | 宿主的摘要压缩 | [历史保真实验](../bench/REPORT.md)对照过摘要能保留多少原文字面量。该实验没有比较长期问答准确率。 |
| [Billion Context](https://github.com/zy-xyz/dsh-lcm/blob/4396ecc52ed0aba2402f7d8254f3bb2c4cde11bc/ref/billion-context/dsh.bundle.patch.yml) | DSH 的宿主及预设压缩策略 | 补丁展示了如何关闭宿主自动压缩并在预设加载时介入。仅凭这份补丁无法判断其检索质量。 |
| [LCM-X](https://github.com/electricsheephq/lcm-x) | 分层记忆、检索与恢复 | [功能对照](https://github.com/zy-xyz/dsh-lcm/blob/4396ecc52ed0aba2402f7d8254f3bb2c4cde11bc/docs/research/LCM-X-%E5%8A%9F%E8%83%BD%E6%97%8F%E5%AF%B9%E6%AF%94.md)及[500 题 v3 独立报告](https://github.com/electricsheephq/lcm-x/blob/64f8b186301ed6dbdb3a8f101a95e690da0f41c1/benchmarks/results/longmemeval-v3-500q-fastembed.md)。报告列 FTS R@5/R@10 0.20/0.36，chunk-vector 0.96/0.98。虽为同一数据集，索引、题干处理、候选和嵌入不同，不作为受控排名。 |
| [DSH Live Compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) | 工具结果保留与回读成本 | 复用了成本函数和估算器，写入与恢复仍依赖 DSH 会话日志。 |
| [Claude Code](https://code.claude.com/docs/en/overview) · [Codex](https://github.com/openai/codex) | 编程代理的上下文管理 | 可比较长任务何时交接、交接后能否继续操作。这里只比较使用场景，未对两款客户端运行同题测试。 |
| [Mem0](https://docs.mem0.ai/) | 跨对话记忆的写入和检索 | 检索用户事实与按事件序号还原工具输出，验收方式不同。 |
| [Letta](https://docs.letta.com/) | 有状态代理及其长期记忆 | 对照跨会话状态维护。单次日志回读不能证明跨会话记忆质量。 |

## 实现和实验依据

| 资料 | 本项目如何使用 |
|---|---|
| [Lossless Context Management](https://papers.voltropy.com/LCM) | 借鉴分层压缩与按需展开。这里的可恢复性由追加式日志和事件序号提供，见[架构](ARCHITECTURE.md)。 |
| [Penro Loop](https://arxiv.org/abs/2612.27532) · [原项目](https://github.com/muzhi-xie/penro-loop) | 经 Live Compact 引入成本估算。复用间隔、回读先验与重建成本用于评估缩短工具结果的收益。 |
| [Goal-Directed Search Outperforms Goal-Agnostic Memory Compression](https://arxiv.org/abs/2511.21726) | [调研记录](RESEARCH-INDUSTRY.md)把检索作为摘要之外的恢复路径。 |
| [ACON](https://arxiv.org/abs/2510.00615) | 研究如何利用失败样本改进压缩指引。对应[离线实验](https://github.com/zy-xyz/dsh-lcm/blob/4396ecc52ed0aba2402f7d8254f3bb2c4cde11bc/bench/acon-loop.mjs)，并非运行时自动训练。 |
| [MemGPT](https://arxiv.org/abs/2310.08560) | 了解外部记忆和有限上下文之间的调度，作为相关工作阅读。 |

## 公开评测与数据

- [LongMemEval 论文](https://arxiv.org/abs/2410.10813) · [官方评测](https://github.com/xiaowu0162/LongMemEval) · [固定数据版本](https://huggingface.co/datasets/xiaowu0162/longmemeval/tree/2ec2a557f339b6c0369619b1ed5793734cc87533)。本项目使用 S 分集的 500 个问题，按会话证据评分。`has_answer` 等标注不可进入检索文本。
- [LoCoMo](https://arxiv.org/abs/2402.17753) 关注长对话问答，[RULER](https://arxiv.org/abs/2404.06654) 关注不同长度下的上下文利用能力。本轮未运行这两项，不列成绩。

## 许可证与归属

[dsh-lcm 使用 MIT 许可](../LICENSE)。[dsh-compaction-instant](https://github.com/TsFreddie/dsh-compaction-instant) 提供持久化协议参考。[代码声明](../src/NOTICE)记录了 DSH Live Compact 1.3.0 的[策略](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/main/penro-policy.js)与[估算器](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/main/penro-estimators.js)如何继承 Penro Loop v1.2.0。相关部分保留 [Apache-2.0 许可](../src/LICENSE-PENRO)。
