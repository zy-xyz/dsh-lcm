# dsh-lcm

[English](README.en.md) · [文档导航](https://github.com/zy-xyz/dsh-lcm/blob/master/docs/README.md) · [配置示例](config.example.yaml) · [架构](docs/ARCHITECTURE.md) · [版本记录](CHANGELOG.md)

**让 DeepSeek Harness 在长任务中保留最近的对话，需要时还能找回被压缩的原文。**

例如，编译日志已经折叠成摘要，模型却需要核对一条报错。用 `lcm_search` 搜索错误码，再把命中的 `seq` 交给 `lcm_expand`，就能读回那条工具结果。恢复依赖原始会话日志仍在。摘要本身可能遗漏细节。

## 实测

<!-- current-results -->

**LongMemEval_S · 全量检索（离线，500 题）**
按问题原文做转义字面检索时，主线 `searchSession` 的 `seq`、`score`、`density` 三种排序完全一致：`Recall@10=0.002`，`MRR=0.002`，`NDCG@10=0.001`，`zero-hit=0.998`。
| 离线检索臂 | Recall@5 | Recall@10 | 覆盖率@10 | MRR | NDCG@10 |
|---|---:|---:|---:|---:|---:|
| 主线 density（500 题） | 0.002 | 0.002 | 0.001 | 0.002 | 0.001 |
| 主线 density（去除 30 道 `_abs`，470 题） | 0.002 | 0.002 | 0.001 | 0.002 | 0.001 |
| 词 OR 对照 B（非主线，500 题） | 0.676 | 0.872 | 0.781 | 0.373 | 0.465 |

词 OR 对照将题干内容词按 OR 检索，**不是本产品当前实现，也不代表已启用优化**。

**端到端 QA smoke（group/free）**

使用本机 Magpie `http://localhost:3425/v1/chat/completions`，回答模型和 LLM judge 都是 `group/free`。8/35 题 smoke 仍分别为 LLM judge `8/8`、`33/35`；完整 500 题 QA 已使用完整 haystack 真实运行：回答成功 `485/500`，Judge 成功 `462/500`，exact `48/500=0.096`，大小写归一 `89/500=0.178`，gold-contained `180/500=0.360`，LLM judge CORRECT `244/462=0.528`（按 rated）或 `244/500=0.488`（按全量）。完整 QA 的逐题输出、失败和延迟见 [Free QA 报告](bench/results/free-qa-full-20261225.md) 与 JSONL。

### LMGate 向量、Hybrid 与 Rerank（本次全量）

使用 FNOS `hindsight-rerank-shim:18099`，Embedding 模型 `text-embedding-embeddinggemma-2`、768 维，Rerank 为 `qwen3-reranker-0.6b`，本次记录为 `source=local` / `local-cross-encoder`。C470（排除 30 道 `_abs`）如下：

| 检索臂 | Recall@10 | MRR | NDCG@10 |
|---|---:|---:|---:|
| vector | 0.849 | 0.817 | 0.692 |
| hybrid | 0.849 | 0.817 | 0.693 |
| rerank | 0.849 | 0.759 | 0.654 |

完整结果见 [LMGate 评测 JSON](bench/results/longmemeval-lmgate768-500.json) 和 [报告](bench/results/longmemeval-lmgate768-500.md)。

### Naive RAG + Rerank（本次全量）

固定 1600 字符切块、200 字符重叠、Embedding Top-K=20、Rerank Top-N=5、上下文上限 8000 字符；不跨 session 切块。500 题全部 rated：LLM judge CORRECT `246/500=0.492`，exact `70/500=0.140`，大小写归一 `95/500=0.190`，gold-contained `186/500=0.372`；Embedding Recall@5/10/20 为 `0.85/0.93/0.97`，Rerank Recall@5/10/20 为 `0.91/0.96/0.97`。见 [脚本](bench/naive-rag-rerank.mjs) 和 [逐题报告](bench/results/naive-rag-rerank-20261225.md)。

### 同一数据集上的独立 LCM-X 报告

| 系统 / 检索臂 | LongMemEval_S 会话 Recall@5 | Recall@10 | 评测条件 |
|---|---:|---:|---|
| dsh-lcm 主线字面查询，C470 | 0.002 | 0.002 | 本次离线运行；不调用嵌入模型。 |
| dsh-lcm 词 OR 对照 B，C470 | 0.677 | 0.868 | 本次独立基线，不是发布功能。 |
| LCM-X FTS，n=470 | 0.201 | 0.364 | 独立 v3 报告，含不同的摄取、查询与排序管线。 |
| LCM-X chunk vectors，n=470 | 0.955 | 0.984 | 独立 v3 报告，使用 `BAAI/bge-small-en-v1.5`；不是本次同条件对照。 |

LCM-X 数字来自其 [500 题 v3 FastEmbed 报告](https://github.com/electricsheephq/lcm-x/blob/64f8b186301ed6dbdb3a8f101a95e690da0f41c1/benchmarks/results/longmemeval-v3-500q-fastembed.md)。双方使用相同的 LongMemEval_S 固定 revision 和 470 道非拒答题，但索引、题干处理、候选单位与嵌入设置不同；这是一张**文献/实现参照表，不是受控胜负榜**。正式比较需在同一 runner、配置、候选窗口及评分流程下重跑。

[历史实验](bench/results/longmemeval-20261107.md)曾把完整问题当作字面字符串查询。[历史保真测试](bench/REPORT.md)则统计压缩后能逐字引用的内容。两者回答的问题不同，不能用来推断端到端问答准确率。

### 工具结果能否逐字读回？

在 36 次合成回放中，18 个 `bash` 结果有 12 个生成了预览，18 个 `read` 对照全部保留原样。按原始 `seq` 读回后 **36/36 逐字一致**，其中包括全部 12 个预览。

| 原始字符数 | 8,192 | 32,768 | 65,536 | 131,072 |
|---|---:|---:|---:|---:|
| `bash` 预览字符数 | 1,712 | 1,714 | 1,715 | 1,717 |
| `read` 保留字符数 | 8,192 | 32,768 | 65,536 | 131,072 |

[回放脚本](bench/preview-replay.mjs)使用内存会话、生产预览和回读函数。每组分别设定 4,096、65,536、262,144 个前缀 token，按每 4 个 ASCII 字符约 1 token 加固定开销估算。另两档 512 和 2,048 字符均保持原样。运行 `node bench/preview-replay.mjs` 可核对[逐例结果](bench/results/preview-replay.json)。这里只测可见文本长度和回读一致性，不测真实账单。

## 快速开始

```bash
dsh plugin --profile web add github:zy-xyz/dsh-lcm
```

将 `web` 换成目标 profile。按插件管理器提示重启，在 LCM 面板选择要启用的预设，重新加载预设后用 `/lcm-status` 检查。未选中的预设沿用原有压缩器。需要回滚时参见[安装手册](docs/PRODUCTION-INSTALL.md)。

## 一条消息如何经过 LCM

```mermaid
flowchart TD
  P{预设启用 LCM？} -->|否| B[预设原有压缩器]
  P -->|是| A[消息和工具结果写入追加式日志]
  A --> S[当前可见上下文]
  S --> E[Penro 估算复用间隔、回读概率与重建成本]
  E --> I[大结果按收益生成首尾预览]
  I --> L[本地小切评估旧工具结果]
  L --> W{是否需要压缩？}
  W -->|正常| N[继续推理]
  W -->|窗口超限或模型切换| EM[同步处理单个历史片段]
  EM --> J
  G -->|摘要失败时可降级| Z[保留原文片段与序号]
  Z --> J
  W -->|压力触发或手动请求| F[划分历史片段并保留近期消息]
  S -->|主动压缩| F
  F --> G[叶摘要 · 可并行准备]
  G -->|历史摘要再压缩| H[分层摘要]
  G --> J[校验会话与提交边界]
  H --> J
  S -->|阶段硬切| K{主模型提供正文？}
  K -->|是| KA[直写交接摘要 · 无额外摘要请求]
  K -->|否| KB[后台生成交接摘要]
  KA --> J
  KB --> J
  J --> C[原子提交检查点和原文序号]
  C --> N
  A --> R[历史检索与恢复]
  R --> X[按 seq 或结果编号展开原文]
  R -->|时间线| Y[按天查看历史]
  R --> Q[关键词与正则检索]
  R --> V[可选向量检索]
  V --> X
  V --- D[SQLite 或 Redis 向量库 · 可选 Redis 读缓存]
  Q --> M[混合排序 RRF]
  V --> M
  M --> T[可选 Rerank 重排]
  Q --> X
  T --> X
  M --> X
  X --> N
  X -.回读反馈.-> E
  C --> U[管理面板 · 检查点树与硬切标记]
  E --> O[成本估算与用量]
  O --> U
  U --- UI[预设选择 · 热配置 · 运行日志]
```

**读图提示**　预览和小切只在预计能节省成本时替换可见内容，原始事件仍留在日志里。Penro 使用场景费率和会话反馈估算收益，不能据此推算服务商的实际账单。向量检索、重排和 Redis 都是可选项。

## 同类方案和研究来源

[产品对照与论文依据](docs/REFERENCES.md)列出各项目解决的问题、借鉴关系和证据来源。Penro 复用范围见[声明](src/NOTICE)与[许可](src/LICENSE-PENRO)。

## 工具

| 工具 | 用途 |
|---|---|
| `lcm_expand` | 按 `seq`（`"3-7,15"`）、`result`（`"3"`）或 `checkpoint`（`"1"`）逐字还原原文 |
| `lcm_search` | 在整个持久日志上做关键词/正则检索，包括 checkpoint 省略掉的内容；配置了嵌入时可选 `vector`/`hybrid` 排序 |
| `recall` / `search` | **原后端的名字，保留为别名**——行为完全相同 |
| `/lcm-search <pattern>` | 人这一侧的检索；把命中作为一条持久 user 消息追加 |
| `/lcm-status` | checkpoint 数、深度、省下的 token |
| `/lcm-embed status` | 模型、宽度、缓存目录、文件数、**bearer token 由哪个来源提供**、以及这一层是否开着 |
| `/lcm-embed backfill [--apply] [--limit N] [--window]` | 预演（默认）或填满整个已压缩语料的向量缓存——即 lcm-x 的 `/lcm embed backfill`。`--limit` 限定单轮工作量（每一轮都推进）；`--window` 只填计价过的检索窗口 |
| `/recall <pattern>` | **原命令名，保留为别名** |

换后端时，原来指向 `recall`、`search` 或 `/recall` 的东西都不会坏。在两行插件任一上设 `legacyNames: false` 可去掉别名、只注册 LCM 名字。

`lcm_timeline` 按日浏览历史，`lcm_compact` 支持主动压缩与阶段交接。

### 阶段交接与压力提示

主模型在阶段结束时调用 `lcm_compact`，选择 `action: "handoff"`，并用 `request_id` 标识这次交接。

- **主模型直写**　提供 `summary` 时，当前主模型直接写明已完成事项、决策、风险、下一步和可核对的原文序号。引擎检查正文、处理锚点并计算封装后的长度，不再发起摘要模型请求。
- **后台生成**　省略 `summary` 时，沿用原有摘要生成流程。需要强调某些信息时用 `emphasis` 指定重点。

两条路径都保留追加式日志，排队后在安全边界校验并提交。队列状态不代表已提交。交接正文只记录任务进度，不能替代当前指令。

压力提示报告实测剩余 token、阈值、已提交 checkpoint 数、checkpoint generation
以及调度/自动压缩状态；同时列出可能更适合主动压缩或阶段交接的中性因素，
不代替会话主模型作选择。

已提交的 handoff checkpoint 带有区别于普通叶摘要的结构化 source 元数据。LCM
洞察页会在桌面 DAG 和手机 subtree 中标出真实窗口边界，并显示 seq 范围和
token 估值；普通 checkpoint 不会被标成硬切。

## 检索选项

默认按关键词或正则检索。启用向量后，`rank: "vector"` 按语义召回，`hybrid` 用 RRF 合并词面和向量候选，`rerank` 可进一步重排。向量检索聚焦已折叠的历史。使用外部嵌入或重排服务前，确认允许将候选内容发送到该端点。

Redis 读缓存可选且默认关闭。该模式下 Redis 只是有界缓存，SQLite 仍是主向量库/事实来源（单独显式选择 Redis 向量存储后端是另一种模式）。代码默认的 Redis 读缓存上限为 1,000 条、记账字节 64 MiB、滑动 TTL 30 秒。

<details>
<summary>展开配置示例与运行日志</summary>

## 配置

触发阈值按 adapter 提供的 contextWindow 选择 contextThresholdRatios；整个对象或个别档位缺失时按下列默认值补齐；不再有全局 thresholdRatio fallback，modelPolicies 的精确 provider/model 项可覆盖。完整带注释文件：[config.example.yaml](config.example.yaml)。

迁移说明：旧顶层 thresholdRatio 会被拒绝。全局统一比例应移入 contextThresholdRatios 四档；特定模型比例应移入对应的 modelPolicies 项。

```yaml
- id: compaction-lcm
  name: dsh-lcm
  config:
    # ── 按 contextWindow 分档（K=1000）──
    contextThresholdRatios:    # K=1000；前三档 0.8，512K 起 0.75；超 1M 沿用末档
      below128k: 0.8
      from128kTo256k: 0.8
      from256kTo512k: 0.8
      from512k: 0.75
    headroomTokens: 65536
    retainRatio: 0.05          # 与 retainTokens 互斥；1M 窗口下约 47k
    summarizationProvider: ""  # "" = 走当前路由的模型
    summarizationModel: ""
    maxTokens: 65536           # 限制摘要目标；请求上限是目标的 2 倍
    compactionRetries: 1
    maxOverflowRetries: 1
    modelPolicies: []            # provider/model 精确匹配；行内 thresholdRatio 优先
    auto: true
    # ── 仅 LCM ──
    summaryRatio: 0.20         # 下限==上限==2000，所以目标恒为 2000
    summaryFloorTokens: 2000   # lcm-x leaf_target_min_tokens
    checkpointCap: 2000        # lcm-x leaf_target_max_tokens（相等是有意的）
    leafSpanTokens: 24000      # 一次压缩最多吃这么多；48000 可把调用次数减半
    leafConcurrency: 4         # 一轮同时「准备」多少个叶摘要（默认 4；只是生成窗口，与 fan-in/提交宽度无关）
    # 自动阈值 sweep 在会话空闲时按 leafConcurrency（默认 4）并发准备同层叶摘要，
    # 整轮全部备齐并校验后，才在安全边界（当前 turn 的 pre-step）一次性原子提交：单次日志追加，含
    # 每叶的 start/summary/替换/end 四事件组，按表面顺序最老在前。任一叶失败则整批
    # 零提交、已生成的体留给下轮回收；提交后只做一次落盘 flush，flush 失败时新
    # checkpoint 仅在内存中（不算 durable），fail-closed 闩停止该会话后续压缩直到
    # 探测 flush 成功。崩溃后的磁盘恢复是 JSONL 写入方的尽力 torn-tail 截断，不是
    # 绝对的原子回滚。/compact 采用后台准备与安全 pre-step 整批提交；
    # compactNow API、overflow 恢复、nightly 与 idle 强制 pass 仍保持逐叶串行。
    condensationFanin: 4       # 同深度 checkpoint 凑够这个数就合并成上一层的一个节点
    anchorPointers: true       # 事后给每条逐字锚点补 (seq N)
    emptySummaryRetries: 2     # 无文本块的响应重试；有文本但被截断的从不重试
    backgroundLeafPrep: false  # 空闲时预计算下一个叶；默认关，与 lcm-x 一致
    temporalRollups: true      # 按天时间线索引；默认开，与 lcm-x 一致
    rollupBuildsPerPass: 2
    rollupMaintenanceBudgetMs: 5000
    assertionExtraction: false # 抽取（主语, 谓语, 宾语）三元组；默认关，与 lcm-x 一致
    assertionMaxSourcesPerPass: 4
    # ── sweep 的两个时钟与收尾预留 ──
    fullSweepMaxSeconds: 120       # lcm-x 的 120s；110s 可用 / 32.3s 中位叶 = 3 个叶
    fullSweepSoftSeconds: 0        # 0 = 不设软目标；比目标还短的时钟会一个叶就掐死 sweep
    fullSweepTargetShare: 0.08     # 0.08×750000=60000，在一次穿越能压的 64437 之内
    fullSweepReserveSeconds: 10    # 硬上限里为“提交 + 重新测量”预留的一段
    leafEstimateFloorSeconds: 15   # 软目标判定用的叶耗时下限

# 语义路由挂在 SEARCH 行上，不在引擎行。引擎声明并解析 vector 键，
# 但压缩路径一个都不读，所以这里写 "vectorEnabled: true" 只会在
# --dump-config 里看起来是开的，而 search 悄悄仍是词面。
- id: tool-lcm-expand
  name: dsh-lcm/tool
  config:
    rank: hybrid               # 两道门都得开：这个 + vectorEnabled
    vectorEnabled: false       # 默认关；为 false 时 rank hybrid 就是词面结果
    vectorBaseUrl: "http://10.126.126.4:20128/v1"
    vectorModel: "mistral-proxy/codestral-embed"
    vectorDim: 1536
    # 密钥由环境变量名指定，再从 $DSH_HOME/.credentials.yaml 的 refs: 兜底。
    # ""（默认）不发 Authorization 头。
    vectorApiKeyEnv: "OMNIROUTE_API_KEY"
    vectorTopK: 8
    vectorCandidateTokens: 30000   # 首搜成本按文本计价，这个界定它
    vectorCandidateLimit: 500      # 条数上限，防止一堆小事件买到同样的成本
    vectorTimeoutMs: 30000
    vectorCacheDir: ".lcm-vectors"
```

向量缓存相对路径统一基于当前 `DSH_HOME`（未设置则 `~/.dsh`），不依赖启动目录。省略 `vectorCacheDir` 或设为 `.lcm-vectors` 即为跨平台默认。显式绝对路径仍有效；从 Linux 移植的旧值须同时检查工具/命令 row 覆盖及 `$DSH_HOME/lcm-live.json` 的 `vector.vectorCacheDir`，改为 `.lcm-vectors` 或本机已有缓存绝对目录。不会自动搬移、删除缓存或更换嵌入模型。

## 运行日志

现有 LCM 面板新增「日志」页签，分为**插件级**（启动、热配置键变更、洞察路由失败）与**当前会话级**（压缩生命周期）两种范围。结构化 JSONL 保存在 `$DSH_HOME/lcm-logs/`，按最新优先分页；每个文件达 2 MiB 后轮转，并保留上一代。若分页游标已随轮转过期，界面会明确提示，不会回到最新页循环。

压缩记录只含触发方式、批次数、token 估算、停止原因和耗时等元数据；不记录消息正文或 prompt。凭据字段和常见密钥格式在落盘前清理；每个 `compaction/start` 恰配一个 `finish`、`partial`、`error` 或 `aborted` 终态。

日志仅在打开页签时轮询；时间按本地时区显示，悬停可查看原始 ISO 时间戳。插件级与当前会话级互不混读。

</details>

## 维护与许可

[开发设计](docs/DESIGN.md) · [集成测试](docs/DSH-INTEGRATION-TEST.md) · [安全披露](SECURITY.md) · [MIT](LICENSE)
