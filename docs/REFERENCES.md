# 论文、代码来源与同类方案

## 先看比较口径

本项目只对照用户指定的五项：dsh-lcm、Naive RAG + Rerank、LCM-X / 原版 LCM、DSH Live Compact、Billion Context。各项目自测成绩保留各自数据集和评分口径，不混成同条件排行榜。

| 方案 | 主要处理对象 | 证据 |
|---|---|---|
| [dsh-lcm](../README.md) | DSH 会话日志与当前上下文 | 本仓库的完整 QA、向量、Hybrid 和 Rerank 结果。 |
| Naive RAG + Rerank | 固定切块、向量召回和交叉编码器重排 | 本仓库的 500 题逐题结果。 |
| [Billion Context](https://github.com/ranxianglei/billion-context) | 大上下文代理记忆与压缩 | [LongMemEval-S 79.20%](https://github.com/ranxianglei/billion-context/blob/HEAD/benchmarks/third-party-1500/README.md)：项目公布的独立第三方 1500 项评测之一（LME 500项）；同表 raw `full` 为83.20%，embedding-rerank 为62.60%。本仓库另有 [DSH bundle 集成补丁](https://github.com/zy-xyz/dsh-lcm/blob/4396ecc52ed0aba2402f7d8254f3bb2c4cde11bc/ref/billion-context/dsh.bundle.patch.yml)。 |
| [LCM-X / 原版 LCM](https://github.com/electricsheephq/lcm-x) | 分层记忆、检索与恢复 | 公开 OmniMemEval LongMemEval LLM judge `87.00%`（[结果表](https://github.com/electricsheephq/lcm-x/blob/8d1ff33904abccbcdef9363cf8ae82fc97574b26/docs/user_memory/results.md#result-summary)，[证据发布](https://github.com/electricsheephq/OmniMemEval/releases/tag/lcmx-v0.28.0-results-20261018)）；另有[500题 v3 retrieval 报告](https://github.com/electricsheephq/lcm-x/blob/64f8b186301ed6dbdb3a8f101a95e690da0f41c1/benchmarks/results/longmemeval-v3-500q-fastembed.md)。 |
| [DSH Live Compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) | 工具结果保留、回读和成本估算 | [1.1.17 自测](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/main/docs/benchmark-dsh-1.1.17.md)：WebUniverse 固定20题/391评分项，整题满分14/20、rubric 382/391、平均奖励0.97613；与 LongMemEval 不是同一基准。 |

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
