# dsh-lcm 架构与职责边界

本文件描述当前代码布局，作为新模块归属和依赖方向的约定。压缩算法及不变量见 [DESIGN.md](./DESIGN.md)；DSH 接口兼容门禁在 `gate/`。

## 运行时边界

```text
DSH 宿主
  ├─ 插件与运行时编排：src/index.js
  ├─ 前端客户端：client.js  ←→  /lcm-insight HTTP 观测与配置接口
  └─ 兼容门禁：gate/
              │
              └─ 纯前端不导入服务端模块或 Node API
```

- `client.js` 是 DSH 声明的客户端入口。它只负责字典、视图、交互和呈现服务端返回的数据；不直接读 Session、文件、Redis 或宿主服务。客户端增加功能时通过已有 HTTP 路由取数据，不在前端复制后端算法。
- `src/index.js` 是插件 composition root：声明配置、提供 `CompactionEngine`、确认 agent/session 所属关系、挂载生命周期和命令、协调后台任务。复杂逻辑放到按职责命名的模块，避免新增业务算法继续堆进这个文件。
- `src/insight.js` 提供 `/lcm-insight/app`、`/lcm-insight/session` 和 `/lcm-insight/logs` 对应的观测路由。`/lcm-insight/config` 将配置变更交给 `src/live.js` 的 `applyLive`。会话压缩和提交仍由引擎协调。
- `gate/index.js` 拦截预设加载时的 `internal/config`，结合 `src/preset-selection.js` 选择预设使用的压缩器。运行时功能不要反向依赖门禁模块。

## 后端模块归属

| 职责 | 当前模块 | 边界 |
| --- | --- | --- |
| 会话压缩事务与引擎编排 | `src/index.js`, `src/region.js` | `index.js` 接宿主并调度；`region.js` 负责规划、校验与安全边界提交。追加日志为事实来源。 |
| 压缩输入与生成 | `src/prep.js`, `src/summarize.js`, `src/compiler.js`, `src/prepared-store.js` | 预处理、模型调用、编译及已准备结果存储；不注册 UI。 |
| 主动压缩与 economics | `src/proactive.js`, `src/penro-cost.js`, `src/penro-estimators.js`, `src/penro-feedback.js` | 候选、确定性成本、在线反馈；反馈按 Session 对象隔离，不存消息正文或秘密。reload 后的 engine-disposal interruption 有一次自动重试与 prepared body 复用。 |
| 输入归档与本地替换 | `src/ingress.js`, `src/local-cut.js` | `ingress.js` 在安全边界筛选并执行 append-only 预览替换；`local-cut.js` 只计算决策/要点，不直接写 Session。 |
| 历史恢复与检索 | `src/recall.js`, `src/search.js`, `src/tool.js` | 从原 Session 日志恢复或查找；输出受预算约束，只有实际成功的 seq 才算回读反馈。 |
| 观测、诊断与旁路状态 | `src/insight.js`, `src/diagnostics.js`, `src/log-store.js`, `src/debug.js`, `src/assertion.js`, `src/rollup.js` | 读取/投影事件、记录诊断、维护独立 sidecar；不成为压缩历史的第二真相源。 |
| 配置与 DSH 生命周期 | `src/config.js`, `src/live.js`, `src/preset-selection.js`, `src/pressure-notice.js`, `src/manual-budget.js`, `src/nightly.js`, `src/command.js` | 各自负责配置语义、热更新、预设、通知、预算、计划任务和命令。 |
| 向量检索基础设施 | `src/vectors.js`, `src/vector-store.js`, `src/redis-vector-*.js`, `src/redis-lifecycle.js`, `src/vector-store-migration.js` | embedding、存储、缓存、生命周期和迁移；通过明确接口被检索层调用。 |
| 宿主兼容与横切工具 | `src/events.js`, `src/session-compat.js`, `src/tool-compat.js`, `src/diagnostics.js`, `src/emphasis.js`, `src/redact.js` | 统一 Session/event/tool 形状，或提供小型横切原语。确认有多个实际调用点再抽共享模块。 |

同一文件名出现在两个职责组时，以主要调用方和公开契约为准；本表不授权为了分类而搬动稳定模块。

## 仓库根目录

根目录只保留包和宿主约定的入口/元数据：`AGENTS.md`、`package.json`、`README*`、`CHANGELOG.md`、`LICENSE`、`SECURITY.md`、`.gitignore`、插件配置样例与补丁、`client.js`，以及 marketplace 读取的 `awesome-entry.yml`。

- `src/`、`gate/`、`test/` 分别放运行时模块、兼容门禁和自动化测试。
- `docs/` 放维护文档；过期交接快照进入 `docs/archive/`，研究材料进入 `docs/research/`，证据材料放在 `docs/`。
- `bench/` 放基准、数据、报告和历史实验脚本；单次/历史脚本收在 `bench/experiments/`，保持 `src/` 不被 benchmark 依赖反向污染。
- `scripts/` 只放项目维护、验证和集成操作入口，不放模型实验脚本。
- 不新增散落在根目录的临时脚本、实验报告或会话交接快照。若 DSH、npm 或 marketplace 要求文件留在根目录，以工具契约为准并在此记录原因。

## 依赖规则

1. 依赖方向从客户端/宿主入口指向领域模块，再指向基础设施；底层模块不反向导入 `src/index.js`。
2. 领域模块接收 Session、meter、feedback 等显式依赖；不自行寻找全局 Session、读取配置文件或注册宿主事件，除非它本身就是清晰标注的入口/基础设施边界。
3. Session append-only 日志及 compaction 事务协议是权威状态；缓存、Redis 索引、统计和面板里的历史视图均为派生数据。不能以摘要或 sidecar 替代原始事件。
4. 前端字段来自服务端稳定的 JSON 响应；金额/Token 估算必须说明价格场景和估算属性，不把估算伪装为实账。
5. `package.json#exports` 是包公开接口清单。新内部模块默认不增加子路径导出；需要导出时必须有宿主外部消费者和兼容测试作为证据。

## 测试与改动

- 测试保留在 `test/` 根目录，命名 `*.test.js` 以匹配 Node 测试发现；按行为/模块命名，不因目录视觉整齐重排现有测试。
- `npm run check` 覆盖所有 `src/**/*.js`、`gate/**/*.js` 和 `client.js`；`npm test` 覆盖自动发现的测试。兼容改动另跑对应 DSH fixture/门禁。
- 新逻辑先在拥有它的模块实现并测试，再由 `src/index.js` 做最薄的接线；HTTP 展示测试只验证显示契约，后端测试验证数据和行为。
- 只有模块已形成多个独立职责、稳定内聚边界且移动不会破坏包路径时，才新增子目录。单纯文件数量多不是搬迁理由。

## 新模块清单

新增文件应先能回答：
- 谁拥有它，哪个现有模块调用它？
- 它是纯逻辑、运行时适配、持久化还是只读展示？
- 哪个测试证明它的边界行为？
- 它新增了哪个包入口或依赖方向，是否真的需要？
