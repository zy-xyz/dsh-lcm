# 论文、代码来源与同类方案

## 先看比较口径

本项目只对照四类指定对象：dsh-lcm、Naive RAG + Rerank、LCM-X / 原版 LCM、DSH Live Compact、Billion Context。未有可核实 LongMemEval 数字的方案不填入成绩表；实现来源和能力描述不等于评测成绩。

| 方案 | 主要处理对象 | 证据 |
|---|---|---|
| [dsh-lcm](../README.md) | DSH 会话日志与当前上下文 | 本仓库的完整 QA、向量、Hybrid 和 Rerank 结果。 |
| Naive RAG + Rerank | 固定切块、向量召回和交叉编码器重排 | 本仓库的 500 题逐题结果。 |
| [Billion Context](https://github.com/zy-xyz/dsh-lcm/blob/4396ecc52ed0aba2402f7d8254f3bb2c4cde11bc/ref/billion-context/dsh.bundle.patch.yml) | DSH 宿主及预设压缩策略 | 补丁和集成参考；不把补丁当作检索或 QA 成绩。 |
| [LCM-X / 原版 LCM](https://github.com/electricsheephq/lcm-x) | 分层记忆、检索与恢复 | [500题 v3 报告](https://github.com/electricsheephq/lcm-x/blob/64f8b186301ed6dbdb3a8f101a95e690da0f41c1/benchmarks/results/longmemeval-v3-500q-fastembed.md)及其公开 LongMemEval QA 结果。 |
| [DSH Live Compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) | 工具结果保留、回读和成本估算 | 代码和归属来源；没有在本页填入未经核实的 LongMemEval 数字。 |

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
