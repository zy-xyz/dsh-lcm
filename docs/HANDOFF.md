# dsh-lcm 当前交接

[文档导航](README.md) · [项目协作指南](../AGENTS.md) · [模块边界](ARCHITECTURE.md) · [论文与来源](REFERENCES.md)

## 当前基线

`master` 基线 `4396ecc`。本轮改动尚未提交；没有发布、部署或重启。接手先检查 `git status --short`。

## 已验证

- LongMemEval_S 500 题完整评测已完成：LMGate vector/hybrid/rerank 的 C470 Recall@10 均为 0.849；dsh-lcm full-haystack QA 的 LLM judge CORRECT 为 244/462 rated（0.5281）和 244/500 全量（0.488）；Naive RAG+Rerank 为 246/500（0.492）。逐题结果见 `bench/results/longmemeval-lmgate768-500.*`、`bench/results/free-qa-full-20261225.*`、`bench/results/naive-rag-rerank-20261225.*`。
- [预览与回读回放](../bench/preview-replay.mjs)共 36 例，12 个结果被预览，原文按 seq 回读 36/36 逐字一致。
- `lcm_compact action="handoff"` 可选由主模型直接提供 `summary`；不提供则走后台摘要生成。固定片段和内容指纹在提交前复核，允许尾部追加，拒绝过期替换。重载时无正文的任务标 interrupted。
- 定向回归 46/46 通过，全量测试 1097 项：1064 通过、33 跳过、0 失败。`npm run check` 与 `git diff --check` 通过。包预检已包含中英文首页、参考文档、基准脚本和逐题结果。
- Free QA smoke 已完成：8 题精确 7/8、归一 8/8、LLM judge 8/8；35 题精确 31/35、归一 33/35、LLM judge 33/35。
- FNOS `hindsight-rerank-shim:18099` 已确认在线优先电脑、失败 Cloudflare fallback；shim 全量 Embedding/Hybrid/Rerank 重试任务仍在运行。
- 全量 shim 评测连续四轮未到 50 题进度，原因是电脑端点不可用时 shim 的在线优先路径按 120 秒超时后才 fallback；已停止无进展任务。当前没有向量/Hybrid/Rerank 全量成绩，不能把 Free QA smoke 或 LCM-X 外部成绩当作替代。

## 当前文档

- [中文主页](../README.md) 与 [英文版](../README.en.md)：流程图、全量检索表和合成回读结果。
- [文档导航](README.md)：按工作问题定位手册、基准与研究。
- [参考来源](REFERENCES.md)：论文、产品差异、代码来源与许可。
- [项目指引](../AGENTS.md)：架构、实现路径、测试以及文档维护条件。
- [上一份交接原文](archive/HANDOFF-2026-12-14.md)：历史快照，不代表当前状态。

## 待处理

1. 独立审查修复后的硬切幂等重试边界；相同 `request_id` 的无效重复正文应返回原任务，不得取代或重新验证它。
2. 再次校验包内容、相对链接和报告指标，然后决定是否结束当前目标。
3. 未经单独明确请求，不提交、不推送、不部署。

重要验证完成、风险变化或阶段结束时同步更新本文件及文档索引；旧阶段只在 `docs/archive/` 保留精简历史。
