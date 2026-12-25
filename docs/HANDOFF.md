# dsh-lcm 当前交接

[文档导航](README.md) · [项目协作指南](../AGENTS.md) · [模块边界](ARCHITECTURE.md) · [论文与来源](REFERENCES.md)

## 当前基线

README 对照范围已按用户要求收窄为：Naive RAG + Rerank、dsh-lcm QA、LCM-X / 原版 LCM、DSH Live Compact、Billion Context。主页不再展示内部部署地址、主机/容器名，也不把整句字面检索失败当作能力成绩。

## 已验证

- LongMemEval_S 500 题完整评测已完成：dsh-lcm full-haystack QA 的 LLM judge CORRECT 为 244/462 rated（0.5281）和 244/500 全量（0.488）；Naive RAG+Rerank 为 246/500（0.492）。
- 向量/Hybrid/Rerank 的 C470 Recall@10 均为 0.849；详细逐题结果见 `bench/results/longmemeval-lmgate768-500.*`。
- [预览与回读回放](../bench/preview-replay.mjs)共 36 例，12 个结果被预览，原文按 seq 回读 36/36 逐字一致。
- `lcm_compact action="handoff"` 支持主模型直接提供 `summary`，并保留后台生成路径；重复请求、过期片段和重启恢复已有回归覆盖。
- 定向回归 46/46 通过，全量测试 1097 项：1064 通过、33 跳过、0 失败。

## 当前文档

- [中文主页](../README.md) 与 [英文版](../README.en.md)：仅展示有完整证据的结果。
- [文档导航](README.md)：按工作问题定位手册、基准与研究。
- [参考来源](REFERENCES.md)：仅保留指定对照对象和论文/实现来源。
- [项目指引](../AGENTS.md)：架构、实现路径、测试以及文档维护条件。
- [上一份交接原文](archive/HANDOFF-2026-12-14.md)：历史快照，不代表当前状态。

## 后续

发布 README 修订需要单独提交、推送和部署；本交接不把外部竞品成绩当成同条件排名。
