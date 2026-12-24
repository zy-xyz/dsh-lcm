# dsh-lcm 项目协作指南

适用于本仓库。开始前用 `git status --short` 确认已有改动，按任务阅读[架构与模块归属](docs/ARCHITECTURE.md)和相关测试。旧实验与交接记录只用于追溯，当前行为以源代码和可复现结果为准。

## 架构与调用方向

```text
DSH 加载 cordis.patch.yml
  └─ gate/index.js + src/preset-selection.js → 预设原有压缩器或 LCM
LCM 引擎 src/index.js
  ├─ 工具输出 → ingress / local-cut ← Penro 估算与回读反馈
  ├─ 压力、手动、定时或主动请求 → 片段规划 → 准备正文 → 校验与提交
  └─ 会话追加日志 → 回读、搜索、时间线、面板数据
client.js ↔ /lcm-insight/* ↔ src/insight.js
  ├─ app / session / logs → 读取观测数据
  └─ config → src/live.js → 更新支持热配置的选项
```

`src/index.js` 负责协调，各领域模块不反向导入引擎入口。客户端不直接访问会话、文件或 Redis。预设选择在预设重新加载时生效。缓存、索引和面板不能替代原始日志。

## 按功能找代码

先从下表定位入口，再按问题检查调用方和对应测试。测试列给出代表性用例，完整分层见[架构文档](docs/ARCHITECTURE.md)。

| 功能 | 先看这些文件 | 关注点 | 相关测试 |
|---|---|---|---|
| 插件注册与预设启用 | [cordis.patch.yml](cordis.patch.yml) · [gate/index.js](gate/index.js) · [preset-selection.js](src/preset-selection.js) | 预设加载时选择压缩器，检查 `presetUsesLcm` 和门禁注入。 | [gate](test/gate.test.js) · [patch-contract](test/patch-contract.test.js) |
| 引擎与会话归属 | [index.js](src/index.js) · [compaction-owner.js](src/compaction-owner.js) | 宿主生命周期、调度、预设重载后谁能提交。 | [multi-engine-ownership](test/multi-engine-ownership.test.js) · [compaction-owner](test/compaction-owner.test.js) |
| 阈值与模型策略 | [config.js](src/config.js) · [pressure-notice.js](src/pressure-notice.js) | 按窗口和模型路由算阈值、生成压力提示。 | [model-context-thresholds](test/model-context-thresholds.test.js) · [pressure-guidance](test/pressure-guidance.test.js) |
| 自动、手动与定时压缩 | [index.js](src/index.js) · [manual-budget.js](src/manual-budget.js) · [nightly.js](src/nightly.js) | 区分后台准备、手动预算和定时任务。 | [async-auto-compact](test/async-auto-compact.test.js) · [manual-compact](test/manual-compact.test.js) · [nightly](test/nightly.test.js) |
| 主动压缩与阶段硬切 | [proactive-tool.js](src/proactive-tool.js) · [proactive.js](src/proactive.js) · [emphasis.js](src/emphasis.js) | `lcm_compact` 参数、候选、任务去重、取消、交接与重点提示。提交还要查引擎和事务层。 | [proactive-compact](test/proactive-compact.test.js) · [handoff](test/handoff.test.js) |
| 后台准备与并发 | [prep.js](src/prep.js) · [prepared-store.js](src/prepared-store.js) | 叶摘要缓存键、后台任务、已准备正文的存取。 | [leaf-prep](test/leaf-prep.test.js) · [atomic-background-batch](test/atomic-background-batch.test.js) |
| 摘要与检查点封装 | [summarize.js](src/summarize.js) · [compiler.js](src/compiler.js) | 模型选择、摘要提示词、原文指针和检查点格式。 | [anchors](test/anchors.test.js) · [shrink-retry](test/shrink-retry.test.js) |
| 安全提交与恢复 | [region.js](src/region.js) · [journal.js](src/journal.js) · [events.js](src/events.js) | 校验片段、追加替换事件、重放压缩事务。 | [region](test/region.test.js) · [journal-replay](test/journal-replay.test.js) · [flush-failclosed](test/flush-failclosed.test.js) |
| 工具结果预览与小切 | [ingress.js](src/ingress.js) · [local-cut.js](src/local-cut.js) | 入站预览和可见内容替换由 `ingress` 负责，`local-cut` 只选候选。 | [ingress](test/ingress.test.js) · [local-cut](test/local-cut.test.js) |
| Penro 成本与反馈 | [penro-cost.js](src/penro-cost.js) · [penro-estimators.js](src/penro-estimators.js) · [penro-feedback.js](src/penro-feedback.js) | 固定成本、复用间隔、回读概率、会话级更新。 | [penro-feedback](test/penro-feedback.test.js) · [penro-panel](test/penro-panel.test.js) |
| 模型工具与用户命令 | [tool.js](src/tool.js) · [command.js](src/command.js) · [tool-compat.js](src/tool-compat.js) | 区分模型用的检索、回读、时间线工具和用户斜杠命令。 | [tool-compat](test/tool-compat.test.js) · [embed-command](test/embed-command.test.js) |
| 逐字回读与检索 | [recall.js](src/recall.js) · [search.js](src/search.js) | `recallSession` 处理序号和预算，`searchSession` 与 `searchSessionHybrid` 负责检索和重排。 | [pointer-recall](test/pointer-recall.test.js) · [search-rank](test/search-rank.test.js) |
| 按天回顾和事实抽取 | [rollup.js](src/rollup.js) · [assertion.js](src/assertion.js) | 从日志生成时间线和可选的结构化断言。 | [rollup](test/rollup.test.js) · [assertion](test/assertion.test.js) |
| 嵌入与向量索引 | [vectors.js](src/vectors.js) · [vector-store.js](src/vector-store.js) | 嵌入、候选窗口、向量存取和降级。 | [vector-search-matrix](test/vector-search-matrix.test.js) · [vector-backend-matrix](test/vector-backend-matrix.test.js) |
| Redis 存储与缓存 | [redis-vector-store.js](src/redis-vector-store.js) · [redis-vector-cache.js](src/redis-vector-cache.js) · [redis-lifecycle.js](src/redis-lifecycle.js) · [vector-store-migration.js](src/vector-store-migration.js) | 区分向量主库、读缓存、连接管理和迁移。 | [redis-vector-backend](test/redis-vector-backend.test.js) · [redis-vector-cache](test/redis-vector-cache.test.js) |
| 面板与配置 | [client.js](client.js) · [insight.js](src/insight.js) · [live.js](src/live.js) | 客户端显示树、成本和设置。后端提供观测数据，配置请求交给 `applyLive`。 | [insight](test/insight.test.js) · [live-config](test/live-config.test.js) · [sidebar-config](test/sidebar-config.test.js) |
| 日志与故障定位 | [diagnostics.js](src/diagnostics.js) · [log-store.js](src/log-store.js) · [redact.js](src/redact.js) · [debug.js](src/debug.js) | 事件关联、日志存取、敏感字段清理与调试。 | [logs-route](test/logs-route.test.js) · [log-store-redaction](test/log-store-redaction.test.js) |

## 文件归属

- 移植代码时核对[归属声明](src/NOTICE)与[上游许可](src/LICENSE-PENRO)。
- 测试放 `test/`，可复现基准放 `bench/`，探索性脚本放 `bench/experiments/`，研究与归档资料分别放 `docs/research/`、`docs/archive/`。保留根目录的包入口、客户端和市场清单路径。

## 压缩和恢复必须保持的行为

1. 会话日志只追加。预览、小切和摘要改变可见内容，保留原始事件及其来源序号。测试应能通过 `lcm_search` 定位、`lcm_expand` 回读被折叠的原文。
2. 按会话可见顺序选择片段。旧检查点的序号可能大于后续消息，不能用数字区间代替实际序号列表。
3. 后台准备与提交分开。提交前核对会话归属、目标片段及其内容，允许无关的尾部追加。片段已改变、任务取消或正文缺失时，禁止用旧结果覆盖新内容。批量提交沿用现有事务协议。
4. 改动硬切时覆盖重复请求、取消、重启、过期片段和安全边界。主模型提供正文的路径应验证零额外摘要请求，未提供正文时保留原有生成流程。
5. 日志、任务元数据与测试产物避免记录私有会话正文和凭据。检索和回读遵守输出预算，只有成功回读的序号才进入反馈。

## 验证与交付

从仓库根目录运行与改动相关的检查。定向测试沿用仓库的临时主目录配置，例如硬切改动可运行

```bash
node --import ./test/setup-temp-home.mjs --test test/handoff.test.js test/proactive-compact.test.js
```

- 源码改动运行 `npm run check` 和 `npm test`。分别报告通过、失败、跳过数量，检查关键用例是否实际执行。
- 提交前检查 `git diff --check`、`git diff --cached --check` 和未跟踪文件。入口、文档或分发清单变化时运行 `npm pack --dry-run --ignore-scripts --json`，核对包内文件和相对链接。
- [中文主页](README.md)与[英文版](README.en.md)同步更新，保留[原中文入口](README.zh-CN.md)。架构图按实际调用关系绘制，注明可选服务和降级条件。
- 更新基准时记录代码版本、数据版本与指纹、样本数、候选范围、预算、评分方式和复现命令。答案和证据标注只参与评分。报告区分检索、问答、逐字恢复及成本估算，分列本次实测、历史结果和第三方报告。见[评测方法](bench/METHODOLOGY.md)。
- 发布、部署和重启按本次用户授权的范围执行。报告实际验证过的提交、运行环境与未完成项。

## 文档维护与交接

接手时先读[当前交接](docs/HANDOFF.md)，用工作树和最近提交核实状态。[文档导航](docs/README.md)按用途列出手册、证据与历史快照。

- 新功能或模块迁移时同步维护本文件的功能表、代表性测试及[架构说明](docs/ARCHITECTURE.md)。验证命令变化时实际运行更新后的命令。
- 重要实现、验证结论、风险、委派结果或下一步变化时，在同一批改动中更新[当前交接](docs/HANDOFF.md)。写明基线和验证范围，将已完成项从待办移出。
- 新增研究或复用代码时更新[论文与产品参考](docs/REFERENCES.md)，记录一手来源、对应实现与许可。评测方法见[基准说明](bench/METHODOLOGY.md)。
- 阶段结束后保留精简的最新交接，旧快照按日期放入 `docs/archive/`。更新[文档索引](docs/README.md)与受影响链接，历史授权不沿用。

## 并行协作

分派前划清文件范围和验收条件。先查宿主允许的模型，再显式指定路由。简单查验选 `group/free`，常规实现选 DeepSeek，复杂设计与审查选当前主会话模型。路由不可用时说明差异。各代理避免同时写同一文件，整合方复核最终差异并运行相关测试。
