# dsh-lcm 当前交接

[文档导航](README.md) · [项目协作指南](../AGENTS.md) · [模块边界](ARCHITECTURE.md) · [论文与来源](REFERENCES.md)

## 当前基线

README 对照范围已按用户要求收窄为：Naive RAG + Rerank、dsh-lcm QA、LCM-X / 原版 LCM、DSH Live Compact、Billion Context。主页不再展示内部部署地址、主机/容器名，也不把整句字面检索失败当作能力成绩。

## 已验证

- LongMemEval_S 500题检索闭环 QA 已完成：生产 searchSessionHybrid 命中证据组装上下文后由 group/free 回答和 Judge，C500 CORRECT 345/500（0.690），C470 345/470（0.734），0最终失败；原始 full-haystack 控制结果不是 dsh-lcm 能力成绩，不用于主页宣传。Naive RAG+Rerank 为246/500（0.492）。
- 向量/Hybrid/Rerank 的 C470 Recall@10 均为 0.849；详细逐题结果见 `bench/results/longmemeval-lmgate768-500.*`。
- [预览与回读回放](../bench/preview-replay.mjs)共 36 例，12 个结果被预览，原文按 seq 回读 36/36 逐字一致。
- `lcm_compact action="handoff"` 支持主模型直接提供 `summary`，并保留后台生成路径；重复请求、过期片段和重启恢复已有回归覆盖。
- 手动 `/compact` 的原子批改在 current-turn（agent/pre-step）边界提交：整叶摘要备齐后一次原子追加，不再等 idle；`atomic-background-batch.test.js` 37/37 通过。
- 定向回归 46/46 通过，全量测试 1097 项：1064 通过、33 跳过、0 失败。
- DSH 0.4 兼容：DSH peer ranges 用 `>=0.4.0-0 <0.5.0-0 || >=0.4.1-0 <0.5.0-0`（0.4.0 及 0.4.1 的预发布分别需要各自的 `[major, minor, patch]` 元组，0.4.x 稳定版由前段覆盖）；`@deepseek-ai/cordis` 增加 `>=4.3.1-alpha.1 <4.4.0-0`，`@deepseek-ai/schemastery` 增加 `>=3.21.1-alpha.1 <3.22.0-0`（覆盖 4.3.1-alpha.3 / 3.21.1-alpha.3）。按 0.4.0-rc.1 → 0.4.1-alpha.1 → 0.4.1-alpha.2 核对升级指南：移除 `preset-cordis` 的 inject 覆盖（0.4.1 已移除内置创造模式，Loader 会警告并跳过缺失行；旧版本未 latch 的预设由 gate sweep 兜底）；去掉 `ctx.get(name, strict)` 的 `strict` 第二参（`src/insight.js`、`gate/index.js`）；gate 改用 `Context.services` symbol host，旧 Cordis 回退到已弃用的 `ctx.reflect` 别名；dsh-lcm 不写 `fiber.inject`，也不使用其他受影响 API。0.4.1-alpha.1 / alpha.2 夹具下全量 1042 pass / 37 已知失败 / 33 skipped，失败集与 0.4.0-rc.1 夹具基线一致。
- 阈值公式对齐 0.4.0-alpha.1 的 `compaction-pressure-trigger`：`thresholdTokens = floor(min(contextWindow × thresholdRatio, contextWindow − headroomTokens))`，请求输出上限 `reservedCompletionTokens` 不再从压力阈值扣（只用于 `retainRatio` 的 messageBudget）。272,000 窗口 / 128,000 `maxTokens` 的路由阈值从 78,464 回到 206,464，无需改 `maxTokens` 或 provider 配置。
- 主动压缩（`lcm_compact`）只对明确记录为 `engine_disposed` 的中断在下一安全边界自动重试一次。原片段或路由、配置已变化时标记 `stale`。正文按任务和片段保存在 `lcm-jobs/prepared/proactive`，验证通过直接复用，缺失时后台重新准备并排队提交。直接交接不会改调摘要模型。配置变更中断、未知中断及 `timed_out`、`failed`、`cancelled`、`stale` 均不自动重试。

## 当前文档

- [中文主页](../README.md) 与 [英文版](../README.en.md)：仅展示有完整证据的结果。
- [文档导航](README.md)：按工作问题定位手册、基准与研究。
- [参考来源](REFERENCES.md)：仅保留指定对照对象和论文/实现来源。
- [项目指引](../AGENTS.md)：架构、实现路径、测试以及文档维护条件。
- [上一份交接原文](archive/HANDOFF-2026-12-14.md)：历史快照，不代表当前状态。

## 后续

发布 README 修订需要单独提交、推送和部署；本交接不把外部竞品成绩当成同条件排名。
