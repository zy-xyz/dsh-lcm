# Redis 双模式架构与上线验收契约

状态：架构冻结建议；本文基于 2026-12-14 [交接快照](archive/HANDOFF-2026-12-14.md) 与当前工作树静态核对。它不是生产迁移授权，也不证明真实 Redis 运行验收已通过。范围仅为向量索引；DSH append-only 会话日志仍是事实源。

## 当前新轮门禁映射（t20 文档修订）

本会话用户已明确授权新增一轮、仅一次 RC2 隔离 profile runtime 验收（来源：t20 指派及 AgentTeams 当前门禁记录）。这是将来执行的授权，不是已执行/已通过证据，不扩展为生产访问、部署或迁移授权。

- t6 attempt 1、t13 attempt 1、t18 attempt 1 均保持 **failed / needs_revision**，不得因新授权、t17 PASS 或后续修复改写历史 verdict。
- t19 的异常退出 prefix 清理修复、t20 的文档及事故证据补全和 t17 修复复审材料，交由新的独立 review **t21**（deps: t19、t20、t17）；**t21 明确 PASS 后才解锁 t7**。本文件不是独立 review PASS。
- t7 仅执行新授权的一次 RC2 隔离真实验收；失败（含依赖、环境、cleanup）即本轮 release blocked，不重试、不另起 profile。成功也不自动授权生产配置切换、向量迁移或服务重启。
- t13 已确认的四次旧 RC1 意外 profile 启动不是 t7。逐项映射、原始日志/hash、保留摘录及证据缺口见 `docs/REDIS-INTEGRATION-EVIDENCE.md` 的事故章节；现有资料**不能证明历史上绝无 OS 网络访问或生产写入**。实际随机 profile suffix 与未归档扫描原始记录不可恢复，不推测补齐。

以下第 0 节及 A1–A8 保留 t1 基线历史审查，不作当前 gate 状态；发生冲突时以本节及后续独立 review 记录为准。

## 0. P0：先恢复 DSH RC2 兼容，再推进 Redis

本节为 captain 转达的最新用户优先级：当前 web DSH 已为 `0.3.0-rc.2`，先修复兼容声明及真实 API 差异、完成本地隔离自动测试，再进入 Redis 实现/集成；最终真实 profile 验收仍只允许一次，必须新建隔离 profile。不能因为 peer range 放宽就断言插件恢复工作。当前 t1 是文档任务，不实施 t9 兼容修复，不启动任何 DSH profile。兼容元数据修复后仍须重新安装并用 list_bundles/list_plugins 证明 rows 已挂载；只有真实 API/生命周期测试通过才可将 P0 降级。

证据：运行环境 `DSH_PROFILE=web`、`DSH_INSTALL_DIR=/home/agent/.hermes-web-ui/coding-agent/npm/lib/node_modules/@deepseek-ai/dsh`，该目录 `package.json:1–4` 为 `@deepseek-ai/dsh@0.3.0-rc.2`；工作树 `package.json:87–92` 的六组 peer 均仍是下列原值：

`>=0.2.2-0 <0.3.0-0 || >=0.2.3-0 <0.3.0-0 || >=0.2.4-0 <0.3.0-0 || >=0.2.5-0 <0.3.0-0 || 0.3.0-rc.1`

| peer package | 已读声明行 | 安装解析版本 | RC2 是否被当前声明接纳 | API 初核（同一安装源码/exports） |
|---|---|---|---|---|
| `@deepseek-ai/dsh-compaction` | 87 | 0.3.0-rc.2 (`node_modules/@deepseek-ai/dsh-compaction/package.json:4`) | 否；只显式列 RC1 | exports 有 root/types/checkpoint/src；root 源仍有 `CompactionEngine`、`ManualCompactionError`、`compactIfNeeded/compactNow`。尚需按 dsh-lcm 实际使用点核生命周期语义 |
| `@deepseek-ai/dsh-llm` | 88 | 0.3.0-rc.2 (`.../dsh-llm/package.json:4`) | 否 | exports 有 root、types、message、assistant-stream、typert、remote、src；需逐个对照 `createUserMessage`、LlmError、BlockAssembler、failure snapshot 的调用 |
| `@deepseek-ai/dsh-session` | 89 | 0.3.0-rc.2 (`.../dsh-session/package.json:4`) | 否 | exports 有 root/types/src；root 为 definitions/types，服务由 session-store 提供；`session/event` 明确 array append 全批 post-commit publish，`session/flush` 为 awaited durability event。核对 `session-compat.js` fallback 子路径 `./surface` 是否允许（exports 无 `./surface`，需验证条件分支可达） |
| `@deepseek-ai/dsh-token-meter` | 90 | 0.3.0-rc.2 (`.../dsh-token-meter/package.json:4`) | 否 | exports 有 root/client/estimate/src；核对 dsh-lcm context/token API 实际 imports（本源码 grep 未发现直接包 import） |
| `@deepseek-ai/dsh-tools` | 91 | 0.3.0-rc.2 (`.../dsh-tools/package.json:4`) | 否 | exports 有 root/src/locale/pipeline；`src/tool.js`、`src/proactive-tool.js` 使用 `defineTool`，须与 RC2 root export 对照并运行 import/注册测试 |
| `@deepseek-ai/dsh-util-values` | 92 | 0.3.0-rc.2 (`.../dsh-util-values/package.json:4`) | 否 | exports 有 root/src；root 用于 `assertNever`、`deepFreeze`，需验证命名导出和语义，随后自动回归 |

兼容 gate 必须对上述六项逐个记录“目标安装包实际版本、原 range、新 range、RC1/RC2 semver 判定、产品 import/export 可达性、对应本地自动测试命令/exit code”。用户指定新 range 的精确字串由 captain/t9 提供并按原值核验；t1 不臆造宽范围，也不借 version exemption 跳过兼容校验。声明不接纳 RC2 已可静态确定；生产 profile 是否实际跳过该 bundle 尚无本任务 runtime 证据，不能写成已证实的启动根因。

已读安装版 upgrade-guide index：`v0.3.0-rc.1` 仅列 CUA bundle retired，`v0.3.0-rc.2` 仅列 CUA native cleanup，二者主题不属于向量/压缩接口；**没有相关 guide 不等于六包 API 已兼容**。t9 应从上述实际安装锚点定位包源/README/类型导出，核对产品真实 imports 和相关测试；不得改安装目录/profile 下的 registry 副本。声明/API/自动回归通过后才继续 Redis，最终一次独立 profile 的 RC2 runtime 验收同时负责验证产品真实挂载。

现场证据（2026-12-14 21:05+）：Plugin Manager `list_bundles` 对 profile `dsh-lcm` 返回 `installed=true`、`enabled=true`、`error.code=incompatible-version`、`runtimeVersion=0.3.0-rc.2`，六个依赖范围均仅列到 rc.1，且 `rows=[]`；所以当前没有已挂载 LCM rows 可热重载。虽 `@deepseek-ai/dsh-hmr@0.3.0-rc.2` 与 `include:hmr` active，仍不能把 HMR 存在当作本插件可热加载证据。最终部署 reinstall 属独立授权与 captain 集成操作：先修兼容 metadata 并重新安装，再检查实际 `application`；若返回 `application=restart-required`/`restartReason=unmanaged-plugin`，立即停下报告服务影响与 nextStep，由用户明确同意本次重启后才做；本轮不得擅自 restart，也不把磁盘安装成功等同运行态已生效。

## 1. 现状与冻结决定

`src/vector-store.js` 是本地 SQLite 向量仓库（向量、profile、metadata、state），`src/vectors.js` 负责向量配置、embedding、ranking、缓存 facade；`src/redis-vector-cache.js` 是 Redis read-through cache；`src/redis-vector-store.js` 是 Redis 主仓库；`src/vector-store-migration.js` 导出 SQLite→Redis 迁移与 Redis→SQLite 快照恢复 API。`package.json` 中 `redis` 已列为 `optionalDependencies`。当前配置解析已经拒绝 `vectorStoreBackend=redis` 与 `vectorReadCache=redis` 同时打开（`src/vectors.js`），默认主仓库为 SQLite，缓存 off，向量层 off。

冻结为两个互斥 Redis 可选模式，不能叠加：

| 模式 | 主事实仓库 | Redis 用途 | Redis 不可用时 |
|---|---|---|---|
| 默认 SQLite | SQLite | 关闭 | 不适用；业务保持 SQLite |
| SQLite + Redis 旁路缓存 | SQLite | 有界、有 TTL 的 read-through 缓存 | 立即旁路 SQLite；缓存写失败忽略，查询结果不受影响 |
| Redis 向量主后端 | Redis | 唯一主仓库 | fail-closed：读写均报后端错误；不得悄然写入 SQLite 或触发重嵌入 |

任一运行实例只能选择一种 Redis 角色：配置校验必须拒绝 `vectorStoreBackend=redis && vectorReadCache=redis`，且错误在连接/写入前发生。SQLite 默认不依赖 Redis；`redis` 包只允许作为 optional dependency，静态导入也不得使 SQLite 模式在缺包环境无法启动。Redis URL 的环境变量只传变量名配置，真实凭据仅由进程环境/secret 注入，日志不得输出 URL 或密码。

### 当前实现缺口（后续实现路径，不冒充已满足契约）

核对基线 `74310993345afcb0ff90dc45af6929ea56e26636`；起始状态仅 HANDOFF 已修改和未跟踪 core，本任务不动两者。以下为静态发现，后续实现必须闭环；不能因为本文写出契约而计为已实现：

| 编号 | 证据 | 最小路径级修复 / 关闭判据 |
|---|---|---|
| A1 | `src/vector-store-migration.js:26–75` forward 只有 cursor，无不可变 plan/持久快照；verify 仅比较 identity、vector bytes 与 stats；metadata 及完整 profile/源版本不校验 | forward 引入与 reverse 对称的 planId、源 version/digest、目标 ownership marker；只读一致 snapshot；metadata/profile 全量校验；不允许 cursor 跨快照复用 |
| A2 | `src/vectors.js:1043–1049` cache miss 直接 readVector，没有向 Redis put，只有 set 路径 put | SQLite 回源时读取 token+向量并稳定校验，安全回填 Redis；热读命中证据须来自预存 SQLite，而不是重新 embed/set 后才出现 |
| A3 | `src/vectors.js:1329–1331` 无条件吞 `cache.setMany()` 异常 | 仅 SQLite/cache 的可丢弃缓存写可 best-effort；Redis 主仓库写失败须向调用者传播 `VectorBackendError`，search 可 lexical notice，禁止伪成功 |
| A4 | `src/redis-vector-store.js:42–58` 只配置 socket connectTimeout，command、PING/CONFIG/INFO/quit 无总 deadline；`src/vectors.js:1018` 先 await storePromise 再 quit | 每个主仓库操作明确 deadline；连接初始化中途失败也在 finally 关闭 owned client；close 不重复、不让 quit 失败掩盖原始错；失败后允许重新连接 |
| A5 | `src/redis-vector-store.js:21` existing profile 被 stable fields 覆写而非兼容性拒绝；`:28` 无 EVAL 时 vector/index 与计数/version 分段提交；`:24` 坏宽度当 miss | 必需原子 backend capabilities，不支持就初始化拒绝；校验既有 profile；坏主库数据明确错误，不能等价于正常缺失触发重嵌入；finite/width 双重校验 |
| A6 | `src/insight.js:710–751` Redis coverage 与 SQLite coverage 有分支，SQLite 分支直接 openVectorStore/storeVersion/allEmbeddedIds | 保留显式后端分支或统一 adapter，不能声称现有所有入口都已统一 facade；两支都补故障/close/缓存 key 测试 |
| A7 | `src/vector-store-migration.js:300–303,369` 承认 pathname ABA 窄竞态；反向 snapshot 只枚举向量 ID，因此元数据无向量的合法行未包含 | v1 契约严格限制私有 0700 可信目录、停写、同 inode；不支持敌对目录，必须写进 API 拒绝边界并获独立安全审查；若恢复范围为完整 metadata，补导出 metadata-only 行，否则计划前拒绝这类源，不能静默丢弃 |
| A8 | `src/vector-store.js:45–47` identity canonical 含空 provider/revision；cache namespace 仅路径+identity，恢复旧备份可复用相同 token；cache timeout Promise.race 不取消迟到命令 | 保留既有 canonical hash，迁移不改模型身份；建立仓库 incarnation/restore generation 规则，使同路径替换/恢复旧 epoch 不命中旧缓存；迟到 put 也只能进入旧 incarnation |

`pnpm-lock.yaml` 是否存在/采用何锁文件由集成成员核实，本文不声称已检查锁文件。Node `node:sqlite` 真实最低版本也需按现有 runner 实测，不以 package engines `>=18` 当成功依据。

## 2. 一致性、身份与生命周期

### SQLite 主仓库 + Redis cache

1. SQLite 是唯一权威数据源。缓存 miss、过期、损坏、尺寸不符、连接/认证/超时/EVAL 失败一律当 miss；随后直接查 SQLite。缓存故障不得使 search、backfill、panel 失败，也不得覆盖 SQLite 结果。
2. key 至少由 namespace/schema 版本、SQLite 仓库稳定身份（不能仅依赖可变路径）、embedding `identityHash`、`embeddedId` 组成。现有实现以路径哈希+identityHash+id 分隔（`redis-vector-cache.js`）；路径变更/复制导致身份漂移须明确由新身份处理，不可跨仓库串读。
3. 缓存值须为精确 little-endian Float32 原始向量，读回校验有限数值、维度；不能解码即 miss。
4. 每条向量的缓存 token 为 `(cache_generation, cache_epoch)`。向量 upsert 同一 SQLite 事务内更新数据与 epoch/version；重建、模型身份变化或整仓清理 bump generation。读缓存前后校验 token；token 变化时拒绝结果。旧缓存可自然过期，不可被当新值命中。所有写/替换/删除路径必须在 SQLite commit 后失效对应缓存或使 epoch 变化；失效失败仍因 epoch 检查不返回旧值。
5. TTL 与容量双限必须同时成立，并原子维护，不只做进程内计数。实现需明确它是全 Redis namespace 边界而非每 worker 各自限额；对最大条目数、计费字节（含对象开销）及单值超限的行为有可测定义。已有 Lua 基于 namespace accounting、超限 LRU 淘汰，cap 配置变更应拒绝而非悄然改限额。Redis 的 maxmemory/eviction 是运维外部上限，不可拿应用 cache cap 替代。
6. Redis 客户端连接只允许按需惰性创建；关闭 facade 必须关闭该 facade 建立的 Redis client（quit，失败时 disconnect），而不能关闭调用者注入并共享的 client。`close()` 幂等；创建连接失败后清空缓存 promise，允许之后重试。每个 command 的超时要有明确的硬上界。

### Redis 向量主仓库

1. Redis 是唯一事实仓库。需要成功连接、验证 `PING`、持久化（AOF 或 RDB）、`noeviction` 与容量门禁，才能使实例进入可服务态；启动检查失败应使功能不可用并给出错误。任何请求期间 Redis 断开、命令失败或超时，不能切 SQLite、不能创建空 SQLite 来掩盖问题、不能把 miss 冒充真实缺失；向量 search 上层可以按已有契约降级 lexical，但须报告 Redis 后端故障。
2. identity 固定包含 provider/model/revision/dim/dtype/byteorder/task，当前 canonical 是空 provider、model、空 revision、dim、float32、little、retrieval 用 U+001F 串接后 SHA-256，迁移必须原样保留，不能为了新增字段改变已有 hash。向量长度须等于 `dim*4`，编码固定 float32 little-endian。`embeddedId=sha256(精确截断后的嵌入文本)`。Redis key 的 namespace、数据库路径/逻辑仓库 id 和 identity 必须一致；未来扩展 revision/任务只能显式引入不同 identity，不混用旧库。
3. 原子写应使 vector、metadata、index、计数/version 一致（优先 Lua/MULTI），重复 upsert 幂等且只增量一次；`data_version`/generation 必须与完整写事务一致。写中途失败不得报告成功。schema/profile 不兼容则 fail closed，不自动重建空库。
4. 本模式禁用 Redis read-through cache；Redis 主仓库的读即读取权威内容。连接池/客户端归仓库 facade 所有时在关闭中关闭；外部注入 client 由注入方管理，接口需说明所有权。

## 3. 双向迁移契约（快照，不是双写/持续同步）

迁移只能显式执行计划→容量预检→写新目标→回读校验→人工切换；源端在全流程保持不变。开始时暂停所有向量写入（包括 backfill）；锁或维护窗口覆盖 plan 与 verify。任何检测到 source version、profile、id 集合、metadata、向量摘要变化即 `SOURCE_CHANGED`，停止并从新快照重来，绝不可拼接混合版本。迁移 plan 是不可变、可审计、可重放的记录，包含方向、identity/profile、源计数、raw bytes、逐记录/总体 SHA-256、目标标识、容量证据、plan id 和版本。**禁止将 plan/增量任务描述成双向实时同步。**

### SQLite → Redis

- 从只读 SQLite snapshot 读取同一 `identityHash` 的 profile/vector/metadata；不重嵌入。先用 `COUNT(*)`、`SUM(LENGTH(vec))` 得到精确记录数/raw bytes，再以目标 INFO/CONFIG 和宿主可用内存的现场证据计算 overhead estimate。只有 Redis 空闲预算、maxmemory、宿主余量三者都大于等于 estimate 且 `noeviction`、持久化证据有效才放行；估值不是实测写后占用。容量缺项、超时、配置读取被拒或证据过期一律拒绝。
- Redis 写入使用专属 namespace/逻辑 DB，目标必须不存在或有经独立确认的空目标；不得覆盖已有键。批次导入要逐记录写入后回读校验 SHA-256，再持久化 cursor；重复 resume 对相同 plan 幂等。源端 vector/profile/metadata/version/digest 最终复核与目标计数、字节数、全量摘要一致才标记 complete。
- 失败保留 SQLite 为当前线上源；Redis 目标视为不完整隔离快照，不得切读写流量。不得对共享实例执行 FLUSH、清业务键或更改全局 eviction。

### Redis → SQLite

- 源端 Redis 静态快照须含 profile、所有 vectors、与其对应的 metadata/version；metadata-only 行须一并导出或在 plan 前明确拒绝，禁止静默丢失。index 与 entry/byte stats 从导出记录重建并交叉核验；不复制过期 migration cursor 等操作 state。对行数、raw bytes、ID 集及内容生成摘要。目标为全新 SQLite 文件或明确准许的空文件，拒绝任何已有业务 schema/数据/sidecar；目标绝不覆盖初始化 SQLite。
- 目标容量必须在创建/每批前重新检查。每批 vector、metadata、cursor/marker 在一个 SQLite `BEGIN IMMEDIATE` 事务内提交；逐记录校验原始字节 SHA-256；故障可仅按同一个 plan、同一个目标 marker resume。目标 profile/index/constraints 必须匹配 schema contract。完成前后核对源摘要不变、目标计数/字节/metadata/摘要一致，且只读 `verify` 返回 `ok=true`。
- apply/verify 失败保留 Redis 源；SQLite 目标是隔离的不完整迁移物，不可切换。Redis 可能在静态快照后继续变化；检测到变化就废弃此次 plan，新建空目标并重做，不把源增量补写旧目标。

### 切换、回滚与恢复

- 只有迁移 verify 通过并冻结源写入后，才允许显式切换配置；该操作属于独立授权/部署门禁，不是迁移工具的副作用。记录切换时刻、plan id、源/目标摘要、identity、程序版本。保留旧源只读，不删除、不清理。
- 上线后 Redis 为主库时产生的任何新写，意味着旧 SQLite 快照已落后。回滚前必须再次停写并运行**反向快照迁移** Redis→新的 SQLite、verify 全量一致后才切回；禁止直接切回旧 SQLite 并声称无损。迁移失败则停在 Redis 主库或维持服务 fail-closed，人工决策，不能静默 fallback。
- 启动恢复依靠持久化 Redis + 已验证快照/迁移 journal；AOF everysec/RDB 等只提供对应的持久性保证，不承诺零 RPO。对不完整/损坏状态拒绝服务并保留现场，不自动 truncate/重建/从旧快照覆盖新数据。

## 4. 客观失败矩阵

| 故障/条件 | SQLite + Redis cache | Redis 主仓库 | 必测结果 |
|---|---|---|---|
| 缺少 `redis` optional package | SQLite 启动/读取/写入正常 | 启动连接明确失败，不伪装 SQLite | 子进程隔离测试，无包导入验证 |
| 未设置 Redis URL/env | cache 作为 miss 旁路 SQLite | 明确不可用；无 fallback 写 | assert 原主库数据未改变 |
| 连接拒绝/认证失败/timeout | bounded timeout 后用 SQLite，读值等价 | fail closed；不写 SQLite | 注入断网/NOAUTH/延迟客户端 |
| 错维、坏 blob、NaN/截断 RESP | 丢弃缓存项、SQLite 回源 | 拒绝错误向量/错误 schema | 对照字节和 dimension |
| 缓存 EVAL/cap 错误/淘汰 | 旁路，cache 不影响正确性；cap 不一致报警 | 不适用 | 仍返回 SQLite 权威向量 |
| 同时启用两 Redis 角色 | 配置拒绝，零 Redis 请求 | 配置拒绝 | 单测断言 connector 调用计数=0 |
| 主仓库 Redis 在查询中消失 | SQLite 仍服务 | 请求明确报后端故障，禁止本地读写 | SQLite 目标 sentinel 不变 |
| 迁移中断/进程崩溃 | 源 SQLite 不变；目标不切换 | 源 Redis 不变；目标不切换 | 同 plan resume，不漏行/重行，摘要相同 |
| 源快照期间发生 upsert/delete/profile 变化 | 停止，不完成/不切换 | 停止，不完成/不切换 | `SOURCE_CHANGED` |
| 容量证据不足/门禁不通过 | 不影响 cache 旁路 | backend 不能启用；迁移不写首条目标记录 | 写前拒绝，计数不变 |
| 目标路径被替换、非空或 schema 异常 | 不影响源 | 不切换 | 迁移拒绝，sentinel/源 digest 不变 |

## 5. 读取/改动路径级映射

| 路径 | 责任 | 需守的架构契约/验收 |
|---|---|---|
| `src/vectors.js` | config resolve；`vectorCache()` 双模式 dispatcher；rank/search vector reads；cache facade 生命周期 | 唯一后端选择点；互斥校验；主库故障 fail-closed；cache 只回源 SQLite；`rankByVector` 的 `getMany` 统一入口；连接关闭归属明确 |
| `src/vector-store.js` | SQLite schema、profile identity、读写、stats、epoch/generation | SQLite 事实源；向量与 metadata/version/epoch 原子提交；所有 mutation 明确 bump token；store close 收敛 |
| `src/redis-vector-cache.js` | Redis 缓存 key、Lua get/put/delete、LRU/TTL/accounting、optional connector | identity 隔离、Binary-safe、cap/TTL 原子边界；异常快速退化；失效/epoch竞态；timeout 与 close |
| `src/redis-vector-store.js` | Redis 主存读写、metadata、profile、state、index、capacity/connect | 必须原子一致；所有 redis commands 可回读；校验连接和容量；Redis不可用不 fallback；client owner lifecycle |
| `src/vector-store-migration.js` | SQLite→Redis preview/migrate/verify；Redis→SQLite plan/apply/resume/verify | 两方向不可变快照、写前容量门、source drift拒绝、目标隔离、完整摘要回读；不做实时双写 |
| `src/search.js` | search 的 rank mode、候选组装、调用 `rankByVector`，异常转 lexical notice | 所有 vector/hybrid search 唯一可见读取路径；Redis 主库失败须可区分于“向量不存在”并有 notice |
| `src/command.js` | backfill/cache-window/coverage/统计与 pruning 等维护操作 | 不得只改 search 而遗留直接读/写；维护的 knownIds、get、set、stats、prune 都须使用相同选定主仓库和异常语义 |
| `src/insight.js` | panel insight 的 cache / coverage reads 与 vector stats | 不得直接旁路 dispatcher；Redis failure 不可挂起 panel；任何 cache close finally |
| `src/config.js`, `src/index.js`, `src/tool.js`, `src/live.js` | schema/resolve/live keys/tool parsing | 所有入口公开且校验同一选项、默认 SQLite + cache off；live patch 不可产生无效组合；禁止静默吞掉 Redis backend 配置 |
| `package.json`, `pnpm-lock.yaml` | optional dependency packaging/lock | redis 仍 optional，不成为必需运行依赖；包内源代码含 connector 所需模块；无凭据 |
| `test/redis-vector-cache.test.js`, `test/redis-vector-backend.test.js`, `test/redis-vector-socket.test.js`, `test/vector-store-migration.test.js`, `test/vector-store-migration-export.test.js` 及相邻 vector/search/command/insight tests | 回归契约 | 真实路径单测 + fake/loopback 隔离；fixture 不指向生产 |

静态调用图当前可见：`src/search.js` → `rankByVector()` (`src/vectors.js`) → `vectorCache().getMany()`；`src/command.js` 的 cacheWindow/backfill 还会调用 `get()`/`knownIds()`/`set()`；`src/insight.js` 通过 `vectorCache()` 与 `vectorCacheStats()`。验收需在 source search 上复查所有 `readVector`、`getMany`、`knownIds`、`allEmbeddedIds`、`embeddedProbe` 和 `vectorCache` 的引用，确认不存在绕 dispatcher 的读路径。

## 6. 测试矩阵与唯一运行时放行门禁

### 静态/隔离自动验收（可重复，不连接生产）

1. **配置表**：默认只用 SQLite/cache off；SQLite+cache Redis 合法；Redis backend 合法；Redis backend+Redis cache 拒绝；参数非法拒绝；缺 redis 包时 SQLite 模式完整工作。测试证明拒绝组合时 Redis factory 调用数为零。
2. **缓存一致性**：miss→SQLite回源→Redis写 cache；热读命中；SQLite upsert 后 epoch 更新；delete/rebuild bump generation；读期间 token 变化不回旧数据；缓存值错误尺寸/非有限/过期时当 miss；Redis 超时/断开/EVAL 报错在 timeout 内返回 SQLite 真值。并发写读不返回半向量。
3. **容量/生命周期**：entry/byte cap 及 TTL 下边界、单项大于 cap、并发插入期间 accounting 不超限；既有 namespace cap 不匹配 fail-safe；连接错误释放资源、独占 client quit、共享 client 不关闭；close 幂等。
4. **Redis 主仓库**：以隔离 loopback Redis 或等价真实 Redis fixture 验证 Float32 byte round-trip（包括高位 byte）、metadata/profile、重复写、index/version、维度错拒绝、命令故障显式失败；断言失败时 SQLite 无新增/覆盖。mock-only 测试不可宣称 Redis RESP/持久化验收。
5. **迁移双向**：小型临时 SQLite 与隔离 Redis fixture，多 identity；plan 计数/raw bytes/profile/digest；缺容量证据、预算不足、错误身份、坏向量、源变化、目标非空/路径替换均写前拒绝或原子失败；故障注入后同 plan resume；最终逐 vector、metadata、profile、stats、摘要对等；断言源未变化。迁移 snapshot 的限制和 Redis→SQLite pathname ABA 尚未关闭时必须作为阻断项。
6. **全入口回归**：search vector/hybrid；command backfill/dry-run、window、stats；insight/panel coverage；live config 更新；network failure 走正确分支；所有 store/cache handle finally closed。执行 `npm test`、`npm run check`、`git diff --check` 与 Redis/vector 定向测试，保存完整命令、exit code、count。

### 上线前唯一 runtime 验收

不得用当前生产 profile 验收。所有实现、兼容修复与其余问题必须先由本地自动测试和静态检查完成；上线前真实运行时验收只允许**本轮一次**，在一个新建且隔离的 profile/DSH_HOME 中进行真实 DSH 无头启动+端到端验收：临时数据、真实 Redis、embedding 通过 fake transport，且不写生产 Redis/SQLite/vector。独立自建 Redis 可使用 loopback socket。**唯一例外**：用户已明确确认 FNOS 上指定的 Redis 实例仅供本任务测试、无其他使用者；仅 t7 在新的独立 review t21 明确 PASS 后可用该既有测试专用 endpoint，不得将例外扩展到生产/共享 endpoint。t7 必须通过本轮自有 SSH local port forward 将 Redis 映射到 loopback，runner 只连接 loopback；使用专属非 0 DB（1–15）和每次唯一随机 prefix。开始写入前须现场确认隧道目标身份、独立 DB、prefix 及其初始状态（DBSIZE 为 0）、Redis 持久化/noeviction/maxmemory 与宿主可用容量证据；任一无法确认或容量不足即拒绝执行并 fail closed。凭据只经 secret/env 注入，禁止进入命令行、文档、runner 输出或日志。不得执行 FLUSHDB/FLUSHALL/任何 FLUSH*、修改全局 CONFIG/持久化/淘汰/容量设置、写入或删除 prefix 外数据；只能清理本次随机 prefix 创建的键。DB/prefix 不隔离实例级内存与 eviction，仍必须有现场容量门禁。此例外不授权切换生产配置、连接生产 Redis 或迁移生产向量。fake RESP server 可作隔离单测，但不等同真实 Redis Lua/持久化 runtime 验收；若独立自建 Redis 与上述经确认的测试专用 endpoint 均不可用，本轮 release blocked，不得记 pass。单次 runner 在同一临时 profile 内串行验证 SQLite 默认、SQLite+cache、Redis backend（不得操作线上配置），覆盖真实 runProfile/产品向量入口、两个方向小数据迁移、Lua/RESP byte 回读、网络故障分支、关闭资源、日志无 secret、数据目录无越界写入。不得为了测 Redis 重启任何既有服务；若另起独立临时服务也需满足操作授权。一次执行输出带时间、临时 profile 路径、版本/SHA、模式、命令、每项 pass/fail、退出码；以已记录只读哈希或可用隔离审计证明无生产改动，不为取证读生产数据。结束清理本次拥有的临时 profile/Redis tunnel/process。若此唯一运行时验收失败，立即保存日志并判定本轮 release blocked；不得在本轮修复后重跑或另起 profile 重试。只有用户之后明确授权新验证轮次，才可另行安排后续验收。本文 t1 未运行任何 runtime 验收。

### 上线阻断判据

- Redis cache 和 Redis backend 的配置互斥、Redis backend 故障不回落 SQLite、optional dependency 在无包环境成立。
- 两方向迁移各有可恢复 plan、容量门禁、identity/epoch/version 约束和 full readback；源不变；删除/路径替换/并发写入安全边界通过独立审查。
- 容量使用当前 snapshot 的向量 count 与 `SUM(LENGTH(vec))`，Redis `INFO/CONFIG` / host 现场预算且足以覆盖估算余量；SQLite 文件大小或 estimate 不能替代证明。任何数据未知即不放行。
- 所有向量读取入口映射完整并统一 dispatcher；资源生命周期与故障矩阵测试通过。
- 唯一独立 profile 无头 runtime 验收 PASS；仅有自动单测/模拟 socket 不足以宣布 release-ready。
- HANDOFF 已明确记载：截至 2026-12-14，Redis 未验收、未迁移、未切换；SQLite→Redis 真端到端与真实 Redis Lua/持久化/容量未验；Redis→SQLite 自动化虽有静态 snapshot API 及隔离测试，但未做真实生产回滚，另有 pathname ABA 审查风险；旧容量/行数证据不代表当前 Redis 可用容量。故当前结论是**架构及验收契约已冻结，不能据此批准生产切换或迁移**。

## 7. 失败时决策表

| 类别 | 对外状态 | 后续动作 |
|---|---|---|
| SQLite-only 缺 Redis module | 正常 | 无 |
| Cache Redis 任一错误 | 健康旁路 | 指标/节流告警；不把 cache error 当业务错误 |
| Redis store 初始化/容量/持久化门禁失败 | backend unavailable | 保持 Redis 配置明确失败；由操作者恢复 Redis，禁止 SQLite fallback |
| Redis store 运行时读写故障 | request/backend error | fail closed、保留现场；恢复 Redis 后明确重试 |
| Migration preflight/verify 错误 | migration failed | 保留源与快照证据；弃用目标或同 plan resume；不能切换 |
| source drift / identity mismatch | stale plan refused | 停写并生成全新计划和新目标；不得强制续跑旧 plan |
| capacity unknown/insufficient | release blocked | 只读取证补齐容量；禁止试写目标验证空间 |
| profile runtime验收失败 | 本轮 release blocked | 保存隔离日志并报告；本轮不重跑；仅用户之后明确授权新验证轮次才可另行安排 |
