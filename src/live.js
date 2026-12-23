/**
 * Live (restart-free) tuning for the two config surfaces this plugin has.
 *
 * The engine row and the tool/command rows are separate Cordis rows with separate
 * configs, and both resolve their config ONCE at load. Resolved configs are read
 * as `cfg.key` at decision time everywhere, never destructured at construction —
 * which is what makes a swap-in-place sufficient: assign the new resolved object
 * onto the row's field (engine) or Object.assign it onto the row's live resolved
 * record (tool/command) and the next decision sees it.
 *
 * The overlay file is what makes it survive a restart: every row merges its
 * surface's slice in before resolving, so a value set from the panel is also the
 * value a freshly booted process starts with.
 *
 * The key list is a WHITELIST on purpose. `modelPolicies` and
 * `summarizationProvider/Model` change which route a pending request would use,
 * and a config edit mid-turn would silently re-target a request already priced
 * against the old route.
 *
 * @module dsh-lcm/live
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { appendLog } from "./log-store.js";

/** Where the panel's edits are persisted. */
function overlayPath() {
  const home = process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh");
  return path.join(home, "lcm-live.json");
}

/**
 * 面板可以修改的每一项配置。
 *
 * `surface` 说明这一项归哪一行所有：引擎行读 `compaction`，工具行与命令行读
 * `vector`。`label` 是中文名，`desc` 是这一项到底做什么（面板上直接显示），
 * `risk` 只在"运行时改它会有副作用"时出现——它不阻止修改，只是把后果写在
 * 字段旁边，让人在点之前就知道。
 *
 * 没有 `risk` 的是纯决策型参数：阈值、token 预算、并发度这类值在每次使用时
 * 重新读取，改完下一次决策就生效，没有留下半套状态。带 `risk` 的也照样可改，
 * 因为这一栏存在的意义就是把整张配置表摊开。
 */
export const HOT_KEYS = Object.freeze([
  {
    key: "enabledPresetIds",
    surface: "presets",
    type: "presetIds",
    label: "启用 LCM 的 Agent presets",
    desc: "未配置时对所有 presets 启用；指定 ID 后只替换所选 presets 的原生压缩。空列表表示全部停用。",
    risk: "保存后需重新加载 preset 才生效；当前 Agent 的 composition 保持不变。"
  },
  // ── 压缩：纯决策，改完即生效 ────────────────────────────────────────
  {
    key: "contextThresholdRatios",
    surface: "compaction",
    type: "json",
    label: "按上下文容量分档的压缩触发比例",
    desc: "JSON 对象，可含 below128k、from128kTo256k、from256kTo512k、from512k 四项；缺失档位按默认值补齐，显式比例均须在 (0,1]。K=1000；默认值依次为 0.8、0.8、0.8、0.75。区间为 [0,128000)、[128000,256000)、[256000,512000)、[512000,∞)；超过 1,000,000 token 仍沿用末档。modelPolicies 的精确 provider/model thresholdRatio 优先。"
  },
  {
    key: "retainRatio",
    surface: "compaction",
    type: "number",
    min: 0,
    exclusiveMax: 1,
    label: "保留原文比例",
    desc: "压缩后保留多少比例的最新原文不动。默认 0.05，100 万窗口约保留 5 万 token。这部分是最新的对话，保持原样以保证连续性；调大更连贯但每次压缩能腾出的空间更少。"
  },
  {
    key: "summaryRatio",
    surface: "compaction",
    type: "number",
    min: 0,
    exclusiveMax: 1,
    label: "摘要目标比例",
    desc: "一条 checkpoint 的摘要目标大小，按被压缩区间的比例算，再被下面的下限和上限夹住。默认 0.2，但与下限、上限同为 2000 时比例实际不起作用，每条摘要固定 2000 token。"
  },
  {
    key: "summaryFloorTokens",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "摘要下限（token）",
    desc: "摘要大小不得低于这个值。默认 2000，与上限相等，所以每条摘要就是 2000 token，不随源区间变化。想按比例缩放就把这个值调小、让比例说话。"
  },
  {
    key: "checkpointCap",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "摘要上限（token）",
    desc: "摘要大小不得高于这个值。默认 2000。调大会让每条 checkpoint 保留更多细节、压缩比降低，后续每一步的提示词也更大。"
  },
  {
    key: "leafSpanTokens",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "单叶跨度（token）",
    desc: "一次压缩最少吞掉多少 token 的原文。默认 24000。调小压缩更细、次数更多；调大一次处理更多，但单次摘要会丢掉更多细节。"
  },
  {
    key: "leafConcurrency",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "并行准备叶数",
    desc: "同时准备多少个互不依赖的叶摘要。默认 4（历史值，可按路由承受能力调整）。它只决定「同时准备几片」，不决定凝聚：上层合并看同深度连续 checkpoint 是否达到凝聚扇入，两者无关。整轮备齐并校验后在安全边界一次原子批量提交（顺序仍是 surface 顺序最老在前）。"
  },
  {
    key: "condensationFanin",
    surface: "compaction",
    type: "integer",
    min: 2,
    label: "凝聚扇入",
    desc: "多少个同级 checkpoint 合并成一个上层节点。默认 4，也就是四层结构每层收窄四倍。这是多层压缩的开关，最小为 2。"
  },
  {
    key: "thresholdFullSweep",
    surface: "compaction",
    type: "boolean",
    label: "越阈值时连续扫多个叶",
    desc: "打开后，一次越过阈值会连续压缩多个叶，直到回到阈值以下；关闭则每次只压一个叶，恢复得更慢但每一步更轻。默认打开。"
  },
  {
    key: "fullSweepMaxPasses",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "单次扫描最多几个叶",
    desc: "一次 sweep 最多释放多少个叶。默认 12，按每叶 24000 token 算是 28.8 万 token，足够把一次越界拉回阈值内。这是花费上限，不是必须用完的额度。"
  },
  {
    key: "idleCompact",
    surface: "compaction",
    type: "boolean",
    label: "闲置后先压一次",
    desc: "打开后，会话静置超过下面那个阈值，下次发请求前先压一遍再发。默认打开：它只在真的闲置一天后才花钱，而那时前缀缓存早就过期，不压只会让这次请求更慢。关掉则只按 token 阈值压缩，和旧行为一致。"
  },
  {
    key: "idleCompactSeconds",
    surface: "compaction",
    type: "integer",
    min: 0,
    label: "闲置多久后开场先压一次（秒）",
    desc: "会话静置超过这个秒数，下次发请求前先压一遍再发。默认 86400（一天），设 0 关闭。依据是 DeepSeek 前缀缓存分钟级就过期：隔一天后首个请求本来就要冷发整段前缀，改写它此刻不额外损失缓存。代价是这次请求要多等最多 fullSweepMaxSeconds 秒。"
  },
  {
    key: "pressureNotice",
    surface: "compaction",
    type: "boolean",
    label: "阈值前模型提醒",
    desc: "压强进入压缩阈值下方 band 带内时，向模型追加一条持久的引擎状态提示（自动、非用户发言），说明水位与压缩将如何发生；auto 关闭时明说不会自动跑。频控：一段接近只发一条，60 秒跨段下限；消息带 source 标记，压缩不会把它写进 checkpoint 正文。默认开启（已批准）；显式关闭设 false。"
  },
  {
    key: "pressureNoticeBand",
    surface: "compaction",
    type: "number",
    min: 0,
    exclusiveMax: 1,
    label: "提醒接近带宽度",
    desc: "threshold 的比例，默认 0.1：压强到达阈值的 90% 时提醒。解析值直接生效，0.01 就在 99% 才提醒。须在 0 到 1 的开区间内。"
  },
  {
    key: "nightlySweep",
    surface: "compaction",
    type: "boolean",
    label: "每晚定时压闲置会话",
    desc: "打开后每晚在下面那个钟点，把落在「闲置窗口」内的会话逐个挂起、压缩、释放，白天打开时零等待。关闭时只有上面那条按需闸门生效。默认关闭：它会在没人看着的时候花 token。已经被夜间压过的会话，打开时不会重复压。"
  },
  {
    key: "nightlyHour",
    surface: "compaction",
    type: "integer",
    min: 0,
    max: 23,
    label: "夜间任务钟点（0-23）",
    desc: "本地时间几点跑。默认 3，即凌晨三点。改完在一天内生效，不用重启：定时器每次触发后按当前值重新排下一次。"
  },
  {
    key: "nightlyMaxSessions",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "每晚最多压几个会话",
    desc: "一夜的花费上限。默认 3。窗口内按最近活动排序，新的优先——最可能被重新打开的会话先压缩。超出的留给第二天，或者留给打开时的按需闸门。"
  },
  {
    key: "nightlyMaxAgeDays",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "超过几天就不管（天）",
    desc: "闲置超过这么多天的会话不再进入夜间任务：它已经废弃，压它等于给不读的日志付一次摘要费。默认 7 天。已废弃的会话只有在被重新打开时才走按需闸门。"
  },
  {
    key: "fullSweepMaxSeconds",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "单次扫描硬上限（秒）",
    desc: "一次 sweep 的墙钟硬上限。默认 120 秒。到点就停，剩下的欠账由下一次越阈值或空闲续跑接手。"
  },
  {
    key: "fullSweepSoftSeconds",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "单次扫描软上限（秒）",
    desc: "更早结束 sweep 的软时钟。默认 0 表示不启用。设成比目标所需时间还短会变成真正的约束，让 sweep 每次都半途而废，所以只在想主动收紧时才填。"
  },
  {
    key: "fullSweepTargetShare",
    surface: "compaction",
    type: "number",
    min: 0,
    exclusiveMax: 1,
    label: "单次扫描目标份额",
    desc: "一次 sweep 想回收多少比例的阈值。默认 0.08，配合 120 秒硬时钟，让目标能在一次越界内达成——这样 sweep 是因为做完了才停，而不是被时钟截断。"
  },
  {
    key: "fullSweepReserveSeconds",
    surface: "compaction",
    type: "number",
    min: 0,
    label: "扫描预留时间（秒）",
    desc: "从硬上限里预留出来的余量，避免最后一个叶刚好卡在时钟边界上。默认 10 秒。"
  },
  {
    key: "leafEstimateFloorSeconds",
    surface: "compaction",
    type: "number",
    min: 0,
    label: "单叶耗时估算下限（秒）",
    desc: "估算下一个叶要多久时用的地板值。默认 15 秒。地板的作用是防止一次很快的压缩让系统误判后续也快，从而放进过多的叶。"
  },
  {
    key: "stallCooldownMs",
    surface: "compaction",
    type: "integer",
    min: 0,
    label: "无进展冷却（毫秒）",
    desc: "一次压缩没取得进展后，等多久再试。默认 60000，也就是一分钟。避免每一步都重新判断同一个无法压缩的区间，同时又能自己恢复。"
  },
  {
    key: "anchorPointers",
    surface: "compaction",
    type: "boolean",
    label: "摘要里保留 seq 锚点",
    desc: "打开后每条摘要都带 (seq N) 指针，指向被折叠的原始事件，lcm_expand 靠它精确恢复。默认打开。关掉会失去按 seq 恢复的能力，不建议。"
  },
  {
    key: "emptySummaryRetries",
    surface: "compaction",
    type: "integer",
    min: 0,
    label: "空摘要重试次数",
    desc: "模型返回零文本时的额外重试次数。默认 2，也就是同一提示词最多试三次。这是采样偶发问题，重试通常就出文本了；换路由不试，因为那样失败就不可复现。"
  },
  {
    key: "backgroundLeafPrep",
    surface: "compaction",
    type: "boolean",
    label: "后台预生成摘要",
    desc: "打开后在空闲时提前为下一个叶写好摘要，真正压缩时直接用。默认关闭。打开能缩短压缩停顿，代价是空闲时也在花模型调用。"
  },
  {
    key: "auto",
    surface: "compaction",
    type: "boolean",
    label: "自动压缩",
    desc: "总开关。关闭后只有手动 /compact 才会压缩，上下文会一直涨到上游拒绝为止。默认关闭，打开后按上面的阈值自动触发。"
  },
  {
    key: "maxTokens",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "上下文上限（token）",
    desc: "这个引擎认定的上下文上限。默认 65536，但更常见的是按实际模型窗口走 modelPolicies。这个值直接决定阈值算出来是多少。"
  },
  {
    key: "headroomTokens",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "预留余量（token）",
    desc: "从上限里预先扣掉、不参与压缩计算的空间。默认 65536。留出来给回复和工具结果，防止刚压完就又被撑满。"
  },
  {
    key: "compactionRetries",
    surface: "compaction",
    type: "integer",
    min: 0,
    label: "压缩失败重试次数",
    desc: "一次压缩事务失败后的重试次数。默认 1。压缩失败通常是路由或校验问题，重试能救活偶发的传输失败。"
  },
  {
    key: "maxOverflowRetries",
    surface: "compaction",
    type: "integer",
    min: 0,
    label: "溢出重试次数",
    desc: "上游报上下文溢出后，再压缩一轮并重发请求的次数。默认 1。调大会在真的超窗时多试几次，但每次都要重新压缩。"
  },
  // ── 压缩：会改变进行中决策的输入 ──────────────────────────────────
  {
    key: "retainTokens",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "保留原文 token 数",
    desc: "用绝对 token 数代替上面的保留比例。两者互斥：填这个就会自动丢掉 retainRatio，反之亦然。默认不填，走比例。适合想固定一个「最近多少 token 原文绝不动」的场景，比如 24000 对应 lcm-x 的 fresh_tail_max_tokens。",
    risk: "与「保留原文比例」互斥。改这一项会清掉那一项；已经按比例定价过的压缩会沿用旧边界。"
  },
  {
    key: "summarizationProvider",
    surface: "compaction",
    type: "string",
    // The panel renders this one and `summarizationModel` TOGETHER, as one
    // setting with a "follow the session / use a dedicated model" choice, because
    // the resolver accepts them only as a pair. The marker is data, so the browser
    // does not have to keep its own copy of which keys belong together.
    pair: "summarization",
    label: "摘要模型提供商",
    desc: "写摘要用的提供商，与下面一项成对出现。留空表示跟会话本身走。填了之后摘要不再消耗主模型的额度。",
    risk: "会改变摘要路由。下一个叶用新路由；已经在流式返回的请求仍在旧路由上跑完。必须与摘要模型一起设。"
  },
  {
    key: "summarizationModel",
    surface: "compaction",
    type: "string",
    pair: "summarization",
    label: "摘要模型",
    desc: "写摘要用的模型名，例如 mistral-proxy/codestral-embed 或某个便宜的小模型。必须与上面的提供商成对填写，只填一个不生效；留空则摘要跟会话本身用同一个模型。",
    risk: "同上：要么两个都填，要么都不填。"
  },
  {
    key: "temporalRollups",
    surface: "compaction",
    type: "boolean",
    label: "按天时间线",
    desc: "空闲时把每天发生的事汇总成一条时间线，让「11 号做了什么」这类问题不用扫全量日志。默认打开，因为成本被下面的预算和条数双重限制。",
    risk: "关掉不会删除已经生成的时间线，只是不再生成新的。"
  },
  {
    key: "rollupBuildsPerPass",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "每次生成几条时间线",
    desc: "一次空闲维护最多生成几条日时间线。默认 2。调大能在一次空闲里补完更多天，代价是这一趟占用的模型调用更多；时间线只在打开「按天时间线」时才会生成。"
  },
  {
    key: "rollupMaintenanceBudgetMs",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "时间线维护预算（毫秒）",
    desc: "一次空闲维护最多占用多少毫秒。默认 5000。调大能在一趟里做完更多时间线，但空闲槽位被占用的时间也更长。"
  },
  {
    key: "rollupDailyTargetTokens",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "日时间线目标长度（token）",
    desc: "要求模型把一天的汇总写到多大。默认 5000 token。这是给模型的长度指令，不是硬限制；真正封顶的是下面的上限。"
  },
  {
    key: "rollupDailyMaxTokens",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "日时间线上限（token）",
    desc: "一天的汇总不得超过这个值。默认 15000。设得比目标还小会让目标永远达不成。"
  },
  {
    key: "assertionExtraction",
    surface: "compaction",
    type: "boolean",
    label: "断言抽取",
    desc: "一天的汇总不得超过这个值。默认 15000。设得比上面的目标还小会让目标永远达不成，那样模型会一直被要求写更长却写不出来。",
    risk: "关掉不会删除已抽取的断言，只是不再新增。"
  },
  {
    key: "assertionMaxSourcesPerPass",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "每次抽取几条来源",
    desc: "一次抽取最多读几条 checkpoint。默认 4，这个数字同时也是这一趟的花费。"
  },
  {
    key: "assertionTimeoutSeconds",
    surface: "compaction",
    type: "integer",
    min: 1,
    label: "抽取超时（秒）",
    desc: "一趟抽取的时限。默认 30 秒。模型慢的时候要给得更大，否则这一趟直接跳过。"
  },
  {
    key: "rollupDir",
    surface: "compaction",
    type: "string",
    label: "时间线目录",
    desc: "时间线文件放在哪。默认 .lcm-rollups，相对进程工作目录。",
    risk: "改这一项会让已有时间线全部看起来不存在，文件仍在原处，不会迁移。"
  },
  {
    key: "assertionDir",
    surface: "compaction",
    type: "string",
    label: "断言目录",
    desc: "断言文件放在哪。默认 .lcm-assertions，相对进程工作目录。断言是 checkpoint 里的事实三元组，按天分文件。",
    risk: "同时间线目录：改了旧文件就看不见了。"
  },
  {
    key: "debug",
    surface: "compaction",
    type: "boolean",
    label: "诊断日志",
    desc: "打开后每次决策都往下面的路径追加一行。默认关闭。排查压缩为什么不触发时先开这个。",
    risk: "打开会持续写文件，长期开着要注意磁盘占用。"
  },
  {
    key: "debugLogPath",
    surface: "compaction",
    type: "string",
    label: "诊断日志路径",
    desc: "诊断日志写到哪个文件。默认 /tmp/dsh-compaction-debug.log。只在诊断日志打开时被读取。"
  },
  {
    key: "modelPolicies",
    surface: "compaction",
    type: "json",
    label: "按模型覆盖参数",
    desc: "为指定 provider/model 单独设一套阈值与预算，填一个 JSON 数组，每项是 {provider, model, ...}，其余字段与上面同名。默认空数组，表示所有模型共用一套参数。",
    risk: "写错格式会被直接拒绝。provider 与 model 都必填；同名模型重复出现也会被拒绝。填了但匹配不到任何路由的条目不会生效。"
  },
  // ── 向量：工具行与命令行 ───────────────────────────────────────────
  {
    key: "vectorEnabled",
    surface: "vector",
    type: "boolean",
    label: "语义召回",
    desc: "打开后 lcm_search 增加一条按向量相似度排序的通道，能命中字面不匹配但语义相近的原文。默认关闭。关着时搜索完全走词法匹配。"
  },
  {
    key: "vectorConcurrency",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "嵌入并发数",
    desc: "回填时同时发出几个请求。默认 19，等于凭据池的账号数——网关一个账号服务一个请求，19 是不排队的前提下能拿到的最大吞吐。超时是上游模型自身延迟，每个并发度都会发生，所以调低并不减少超时，只是变慢。"
  },
  {
    key: "vectorTimeoutMs",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "单请求超时（毫秒）",
    desc: "一次嵌入请求的墙钟上限。默认 20000。批越大越容易超，回填行用的是 240000。超时会重试，但重试救不活已经挂掉的端点。"
  },
  {
    key: "vectorTopK",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "向量召回条数",
    desc: "向量通道取回多少条候选交给排序。默认 8。调大召回更全，但每条候选都要算一次相似度。"
  },
  {
    key: "vectorCandidateTokens",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "候选窗口（token）",
    desc: "参与向量排序的最近原文窗口有多大。默认 100000 token。窗口越大越可能命中旧内容，嵌入成本也越高。"
  },
  {
    key: "vectorCandidateLimit",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "候选条数上限",
    desc: "候选窗口里最多取多少条事件。默认 500。与上面的 token 窗口共同决定候选集合。"
  },
  {
    key: "embedMaintenanceLimit",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "空闲预嵌入条数",
    desc: "每次空闲维护最多补多少条嵌入。默认 64，大约一到两个批次，不是把整个语料一次灌完。"
  },
  {
    key: "rank",
    surface: "vector",
    type: "string",
    label: "排序方式",
    desc: "支持 density（默认）、vector、hybrid（RRF）和 rerank（候选精排）。rerank 只影响 lcm_search，失败自动回退 RRF。",
    risk: "rerank 会把候选文本经 shim 发送给 Cloudflare；默认不启用。只影响 lcm_search，斜杠命令 /lcm-search 保持纯词法。"
  },
  {
    key: "maxRecallTokens",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "恢复输出上限（token）",
    desc: "lcm_expand 一次最多返回多少 token。默认按内置上限。调小可以避免一次恢复就把上下文撑爆。"
  },
  {
    key: "maxSearchHits",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "搜索命中上限",
    desc: "lcm_search 一次最多返回多少条命中。默认按内置上限。超出部分会被标记为省略并给出总数。"
  },
  {
    key: "legacyNames",
    surface: "vector",
    type: "boolean",
    label: "保留旧工具名",
    desc: "是否额外注册 recall 和 search 这两个旧名字，让为旧名字写好的提示词继续可用。默认打开。关掉只保留 lcm_expand / lcm_search / lcm_timeline 这三个新名字，工具列表更短。",
    risk: "这一项在工具注册时就定了，改完要重启 dsh 才生效——这是全表唯一需要重启的参数。"
  },
  {
    key: "allowLanAccess",
    surface: "vector",
    type: "boolean",
    label: "允许非本机访问面板",
    desc: "默认关闭，只服务本机。打开后面板的接口能被局域网访问，而它读的是会话历史与文件路径，也会写入这份配置。",
    risk: "打开等于把会话内容和配置写入能力暴露到局域网。默认关闭是有原因的。"
  },
  {
    key: "vectorBaseUrl",
    surface: "vector",
    type: "string",
    label: "嵌入端点地址",
    desc: "任意 OpenAI 兼容的 /v1 地址。默认指向本机网关。",
    risk: "换端点后，已缓存的向量是旧端点产的、按模型名分目录存的；模型名相同而端点不同会把两个向量空间混在一起。"
  },
  { key: "vectorRerankBaseUrl", surface: "vector", type: "string", label: "Rerank 端点", desc: "rank=rerank 使用的 Cloudflare rerank shim 地址。" },
  { key: "vectorRerankTimeoutMs", surface: "vector", type: "integer", min: 1, label: "Rerank 超时（毫秒）", desc: "等待 rerank 服务的最长时间；超时后搜索回退到 RRF 排序，不会阻塞结果返回。" },
  {
    key: "vectorModel",
    surface: "vector",
    type: "string",
    label: "嵌入模型",
    desc: "用来算向量的模型名。默认 mistral-proxy/codestral-embed。",
    risk: "缓存按模型名分目录，换模型等于已有向量全部作废，需要重新回填。"
  },
  {
    key: "vectorDim",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "向量维度",
    desc: "模型输出的向量长度，必须与模型真实维度一致。默认 1536。",
    risk: "填错会让已存的每个向量都不可用，而且不会报错——只是相似度全是噪声。"
  },
  {
    key: "vectorCacheDir",
    surface: "vector",
    type: "string",
    label: "向量缓存目录",
    desc: "向量缓存默认 .lcm-vectors；相对路径基于当前 DSH_HOME（未设置则 ~/.dsh），不随启动目录改变。显式绝对路径原样使用。",
    risk: "换目录等于现有缓存全部看不见，需要重新回填。"
  },
  {
    key: "vectorApiKeyEnv",
    surface: "vector",
    type: "string",
    label: "密钥环境变量名",
    desc: "填的是环境变量名，不是密钥本身。默认空，表示不发 Authorization 头（无鉴权端点）。",
    risk: "填了一个进程里没有导出的变量名，请求就不带鉴权头，端点会直接拒绝。"
  },
  {
    key: "vectorReadCache",
    surface: "vector",
    type: "string",
    label: "向量 Redis 读缓存",
    desc: "off 关闭；redis 在 SQLite 向量主存储外启用 Redis 读缓存。"
  },
  {
    key: "vectorRedisCredential",
    surface: "vector",
    type: "string",
    label: "Redis 凭据引用",
    desc: "DSH credentials store 中 Redis URL 的引用名，不是 URL 或密码本身。"
  },
  {
    key: "vectorRedisMaxEntries",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "Redis 缓存条数上限",
    desc: "每个 SQLite 向量身份空间最多保留的 Redis 缓存条数；命中后按最近使用顺序续期，写入超限时淘汰最旧项。"
  },
  {
    key: "vectorRedisMaxBytes",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "Redis 缓存记账字节上限",
    desc: "每个 SQLite 向量身份空间的缓存记账上限，包含向量编码与每条对象开销估算；不等同于 Redis 实例的物理内存。"
  },
  {
    key: "vectorRedisTtlMs",
    surface: "vector",
    type: "integer",
    min: 1,
    label: "Redis 缓存滑动过期时间（毫秒）",
    desc: "缓存条目的空闲过期时间；每次成功命中会重新计时，持续访问的热向量会保留更久。"
  }
]);

const BY_KEY = new Map(HOT_KEYS.map((entry) => [entry.key, entry]));

/**
 * Resolved field names for the vector keys.
 *
 * `resolveVectorConfig` RENAMES them when it freezes the record — the raw key is
 * `vectorEnabled`, the resolved field is `enabled`. A row reporting its live values
 * hands back the RESOLVED object, so without this table the form showed every
 * `vector*` field as unset while the layer was running. Same trap the panel's
 * vector-detection test pins for `enabled`.
 */
const RESOLVED_NAMES = Object.freeze({
  vectorEnabled: "enabled",
  vectorBaseUrl: "baseUrl",
  vectorRerankBaseUrl: "rerankBaseUrl",
  vectorRerankTimeoutMs: "rerankTimeoutMs",
  vectorModel: "model",
  vectorDim: "dim",
  vectorTopK: "topK",
  vectorCandidateLimit: "candidateLimit",
  vectorCandidateTokens: "candidateTokens",
  vectorTimeoutMs: "timeoutMs",
  vectorConcurrency: "concurrency",
  vectorCacheDir: "cacheDir",
  vectorApiKeyEnv: "apiKeyEnv",
  vectorReadCache: "readCache",
  vectorRedisCredential: "redisCredential",
  vectorRedisMaxEntries: "redisMaxEntries",
  vectorRedisMaxBytes: "redisMaxBytes",
  vectorRedisTtlMs: "redisTtlMs"
});

/**
 * The hot keys one surface owns.
 *
 * Both the tool row and the command row resolve the same `vector*` keys, so a
 * patch must reach both; routing per key instead would let the row that happens
 * to be registered first absorb an edit the other never sees.
 * @param surface - `compaction` or `vector`.
 * @returns a Set of key names.
 */
export function hotKeysFor(surface) {
  const out = new Set();
  for (const entry of HOT_KEYS) if (entry.surface === surface) out.add(entry.key);
  return out;
}

/** Rows that can absorb a live patch, in registration order. */
const consumers = new Map();

/**
 * The persisted overlay, read fresh each call.
 *
 * A malformed or unreadable file must not take the row down: the overlay is a
 * convenience layer over the patch file, so an unreadable one means "no
 * overrides", which is also what a missing file means.
 * @returns the stored `{ compaction?, vector? }` object, or an empty one.
 */
export function readOverlay() {
  let raw;
  try {
    raw = fs.readFileSync(overlayPath(), "utf8");
  } catch {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out = {};
  for (const surface of ["compaction", "vector", "presets"]) {
    const slice = parsed[surface];
    if (slice === null || typeof slice !== "object" || Array.isArray(slice)) continue;
    const clean = {};
    for (const [key, value] of Object.entries(slice)) {
      const entry = BY_KEY.get(key);
      if (entry === undefined || entry.surface !== surface) continue;
      if (key === "enabledPresetIds" && value !== null &&
          (!Array.isArray(value) || value.some((id) => typeof id !== "string" || id.trim() === ""))) continue;
      clean[key] = key === "enabledPresetIds" ? normalizePresetIds(value) : value;
    }
    if (Object.keys(clean).length > 0) out[surface] = clean;
  }
  return out;
}

/**
 * One surface's persisted overrides.
 * @param surface - `compaction` or `vector`.
 * @returns the stored key/value pairs for that surface, or an empty object.
 */
export function overlayFor(surface) {
  return readOverlay()[surface] ?? {};
}

function normalizePresetIds(value) {
  if (value === null) return null;
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || id.trim() === "")) {
    throw new Error("lcm live config: enabledPresetIds must be null or an array of non-empty preset IDs");
  }
  return [...new Set(value)];
}

/** null preserves the historical all-presets behavior; [] opts every preset out. */
export function enabledPresetIds() {
  return overlayFor("presets").enabledPresetIds ?? null;
}

export function presetUsesLcm(id, selection = enabledPresetIds()) {
  return selection === null || (typeof id === "string" && selection.includes(id));
}

/**
 * Persist one surface's overrides, replacing what was there.
 *
 * Atomic by rewrite-through-rename: the panel can be saved twice in a second and
 * a half-written file would make every later boot fall back to "no overrides"
 * until someone noticed.
 * @param surface - `compaction` or `vector`.
 * @param patch - complete override set for that surface; an empty object clears it.
 */
function writeOverlay(surface, patch) {
  const file = overlayPath();
  const current = readOverlay();
  if (Object.keys(patch).length === 0) delete current[surface];
  else current[surface] = patch;
  const tmp = file + ".tmp";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

/**
 * Register a row that can absorb a live patch.
 *
 * `keys` is what that row actually resolves — the tool row and the command row
 * share the `vector` surface but do not own the same key set, so the surface alone
 * cannot say who should receive a patch.
 * @param name - row identity used in errors.
 * @param surface - which overlay slice this row's keys are persisted under.
 * @param keys - zero-argument function returning the keys this row accepts.
 * @param apply - `(patch, options) => (commit | undefined)`.
 * @param describe - `() => object`, the row's current effective hot values.
 * @returns a disposer that unregisters the row.
 */
export function registerLiveConsumer(name, surface, keys, apply, describe) {
  const token = Symbol(name);
  consumers.set(token, { name, surface, keys, apply, describe });
  return () => consumers.delete(token);
}

/**
 * Current effective value of every hot key, as the live rows see it.
 * @returns `{ key: value }` for keys some registered row reports.
 */
export function describeLive() {
  const out = { enabledPresetIds: enabledPresetIds() };
  for (const consumer of consumers.values()) {
    let snapshot;
    try {
      snapshot = consumer.describe();
    } catch {
      continue;
    }
    // Only keys this row CLAIMS count: two rows share the vector surface but not
    // the same key set, and a row that does not own `rank` must not overwrite the
    // value the row that does own it reported.
    let owned;
    try { owned = consumer.keys(); } catch { owned = null; }
    for (const [key, value] of Object.entries(snapshot ?? {})) {
      const entry = BY_KEY.get(key);
      if (entry === undefined) continue;
      if (entry.surface !== consumer.surface) continue;
      if (owned !== null && owned !== undefined) {
        const claims = owned instanceof Set ? owned.has(key) : Array.isArray(owned) && owned.includes(key);
        if (!claims) continue;
      }
      out[key] = value;
    }
    // A vector row reports the RESOLVED record, whose field names are not the
    // config key names. Map them so the form shows what the row is really using.
    if (consumer.surface === "vector") {
      for (const [raw, resolvedName] of Object.entries(RESOLVED_NAMES)) {
        const value = snapshot?.[resolvedName];
        if (value !== undefined) out[raw] = value;
      }
    }
  }
  return out;
}

/** The form's own description of the whitelist, so the client never restates it. */
export function describeKeys() {
  return HOT_KEYS.map((entry) => ({
    key: entry.key,
    surface: entry.surface,
    type: entry.type,
    min: entry.min ?? null,
    exclusiveMax: entry.exclusiveMax ?? null,
    // The form renders these three: the name a reader understands, what the value
    // does, and — only where it applies — what changing it at runtime costs.
    label: entry.label ?? entry.key,
    desc: entry.desc ?? null,
    risk: entry.risk ?? null,
    // Only the pair members carry this; `null` for everything else, so the form
    // can test one field instead of asking twice.
    pair: entry.pair ?? null
  }));
}

/** Every key some registered row accepts, with the rows that accept it. */
function ownersOf(key) {
  const entry = BY_KEY.get(key);
  if (entry === undefined) return [];
  const owners = [];
  for (const consumer of consumers.values()) {
    if (consumer.surface !== entry.surface) continue;
    let owned;
    try {
      owned = consumer.keys();
    } catch {
      continue;
    }
    const ok = owned === undefined || owned === null
      ? true
      : owned instanceof Set ? owned.has(key) : Array.isArray(owned) && owned.includes(key);
    if (ok) owners.push(consumer);
  }
  return owners;
}

/**
 * Apply one panel patch to every row that owns a key in it.
 *
 * Validation happens in the owning row's own resolver, not here: that resolver is
 * the single source of what a legal value is, and restating its rules in this
 * module is how the two drift apart.
 *
 * Two-phase: every touched row dry-runs first and returns a commit closure, and
 * only when all of them accepted is the overlay written and the commits fired. A
 * rejected value therefore changes nothing, instead of leaving the process
 * half-updated with the file holding a value no row accepted.
 * @param patch - `{ key: value }` from the panel.
 * @returns `{ values }` — the effective values after the change.
 * @throws Error carrying the row's own message when a value is refused.
 */
export function applyLive(patch) {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("lcm live config: the patch must be an object");
  }
  const staged = new Map();
  const accepted = {};
  for (const [key, value] of Object.entries(patch)) {
    const entry = BY_KEY.get(key);
    if (entry === undefined) throw new Error(`lcm live config: "${key}" is not a live-tunable key`);
    if (key === "enabledPresetIds") {
      accepted.presets = { enabledPresetIds: normalizePresetIds(value) };
      continue;
    }
    const owners = ownersOf(key);
    if (owners.length === 0) throw new Error(`lcm live config: no loaded row owns "${key}"`);
    for (const owner of owners) {
      if (!staged.has(owner)) staged.set(owner, {});
      staged.get(owner)[key] = value;
    }
    (accepted[entry.surface] ??= {})[key] = value;
  }
  const prepared = [...staged.entries()].map(([consumer, rowPatch]) => ({
    consumer,
    commit: consumer.apply(rowPatch, { dryRun: true })
  }));
  for (const { consumer, commit } of prepared) {
    if (typeof commit !== "function") throw new Error(`lcm live config: row "${consumer.name}" refused to stage a patch`);
  }
  // Persist first: a failed write must leave the running rows on their old values,
  // otherwise the process is patched to something no restart would reproduce.
  for (const [surface, slice] of Object.entries(accepted)) {
    writeOverlay(surface, { ...overlayFor(surface), ...slice });
  }
  for (const { commit } of prepared) commit();
  // Key NAMES only. The values are configuration, not secrets, but "which knob moved"
  // is the question this answers, and a value log would be the one place a future
  // credential-shaped key could quietly land.
  // `accepted` is keyed by SURFACE, with the key names one level down.
  const changedKeys = Object.values(accepted).flatMap((slice) => Object.keys(slice)).sort();
  appendLog({
    scope: "plugin",
    level: "info",
    event: "config/update",
    message: "live config updated: " + changedKeys.join(", "),
    details: { keys: changedKeys, surfaces: Object.keys(accepted).sort() }
  });
  return { values: describeLive() };
}
