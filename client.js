window.__ModuleLoader__.load({
  // The id MUST be the package name: client-modules keys the module graph by
  // `graphRow(packageName, ...)` and resolves `<id>/client` to that same row. A
  // subpath here left the bundle unregisterable and the row never activated.
  id: 'dsh-lcm',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useCallback, useRef } = React;

    // Slot keys are this plugin's own namespace; they are NOT the module id.
    const PLUGIN = 'lcm-insight';
    const NS = 'lcmInsight';
    // `conversation.view` is the row that carries 轨迹 / 上下文: a View tab beside
    // them, which is what "编队标签页" means. Two other placements were built and
    // removed — a chip in the session header row (competes with the host's own
    // navigation) and a floating overlay (covers the conversation it describes).
    const VIEW_SLOT = 'conversation.view';
    // The sidebar's panel list is built from `ctx.slots.entriesOfSlot("sidebar.panellist")`
    // (ui-sidebar's `syncPanels`), one row per registration, and selecting a row
    // dispatches `main` by that same id. So a sidebar entry needs BOTH rows, under one
    // id: the entry supplies the label, the panel supplies the body.
    const ENTRY_SLOT = 'sidebar.panellist';
    const PANEL_SLOT = 'main';
    const REFRESH_MS = 5000;

    // ── palette ────────────────────────────────────────────────────────────
    // Three series hues that hold up in both themes, plus the host's own tokens
    // for everything structural. No gradients and no glow: a chart is read, not
    // admired.
    const SERIES = ['#4f7cf0', '#3fa89b', '#d3922f', '#c2686b'];

    const DICT = {
      en: {
        title: 'LCM insight',
        description: 'Compaction, structure and embedding statistics for this profile.',
        view: 'LCM',
        live: 'live',
        stale: 'stale',
        refresh: 'Refresh',
        graphHint: 'Each box is a checkpoint; a box with several lines into it is a rollup of those checkpoints. A box with a solid left edge is still in the context window; a dimmed one was folded into the box on its left and takes no room any more.',
        graphOverview: 'Structure overview',
        graphColumnSwitch: 'Switch layout column',
        graphPrev: 'Previous page',
        graphNext: 'Next page',
        graphMobileHint: 'The subtree of the newest checkpoint: its real parent above, its real children below, every edge a recorded parent→child pair. Tap a card to focus it; tap a crumb to walk up.',
        parentPath: 'Parent chain',
        rootSwitch: 'Switch checkpoint root',
        layerPrefix: 'compression layer',
        layerSuffix: '',
        columnLabel: 'col',
        tokShort: 'tok',
        rawLeaf: 'raw leaf',
        rollupNode: 'rollup',
        handoff: 'stage handoff',
        windowBoundary: 'window boundary',
        absorbedRaw: 'raw messages absorbed',
        sourceSpan: 'source',
        keptEst: 'kept (est.)',
        savedEst: 'removed (est.)',
        columnHint: 'layout column, by distance from a root',
        depth: 'depth',
        inWindow: 'in window',
        absorbed: 'compacted away',
        children: 'children',
        close: 'Close',
        session: 'This session',
        app: 'This profile',
        emptySession: 'No checkpoint in this session yet. Nothing has been compacted.',
        emptyApp: 'No session has been compacted in the last 30 days.',
        loading: 'Reading session logs…',
        offline: 'The insight endpoint did not answer. Restart dsh if the bundle was just installed.',
        checkpoints: 'Checkpoints',
        checkpointsRecent: 'Checkpoints (recent window)',
        colCheckpointsFull: 'Checkpoints (full history)',
        ratio: 'Compression',
        saved: 'Removed',
        kept: 'Kept',
        fallback: 'Degraded',
        anchors: 'Anchors',
        anchorsPerNode: 'per node',
        pressure: 'Pressure',
        ofThreshold: 'of the limit',
        days: 'Per day',
        spans: 'Span distribution',
        depths: 'Structure depth',
        sessions: 'Sessions',
        events: 'Events',
        rollups: 'Rollups',
        assertions: 'Assertions',
        embeddings: 'Embeddings',
        embedNote: 'Measured against the vector cache: "embedded" means a vector exists for that exact text and model.',
        embedCandidates: 'Corpus',
        embedEmbedded: 'Embedded',
        embedPending: 'Pending',
        embedCache: 'Cached',
        embedMeasured: 'Measured',
        embedCorpus: 'texts the engine can embed',
        embedWork: 'not yet embedded',
        embedMeasuring: 'measuring…',
        embedComplete: 'all recent sessions',
        embedOff: 'The vector layer is off for this profile, so there is nothing to measure.',
        embedCoverage: 'Coverage',
        embedFirstNote: 'Measured against the vector cache for this session: "embedded" means a vector exists for that exact text and model, and a gap is work not done — not a failure rate.',
        embedDetailTitle: 'Embedding details',
        embedUnavailable: 'coverage not measured for this session yet',
        embedWeakest: 'Lowest coverage',
        embedRoute: 'Vector route',
        embedDimensions: 'Dimensions',
        logs: 'Logs',
        logsScope: 'Log scope',
        logsPlugin: 'Profile',
        logsSession: 'This session',
        logsEmpty: 'No log entries in this scope.',
        logsEnd: 'Oldest entry loaded.',
        logsMore: 'Load older',
        logsLoadingMore: 'Loading…',
        logsDetails: 'details',
        logsCount: 'entries',
        logsCapped: 'only the newest entries are kept:',
        logsNoSession: 'no session is open',
        logsStale: 'Those older entries were rotated out of the log. Refresh to see the newest records.',
        unreadable: 'unreadable',
        config: 'Config',
        configUnset: 'not set',
        configNote: 'Most values apply at the next decision. Preset-level LCM selection persists to ~/.dsh/lcm-live.json and applies when that preset is next loaded or reloaded; this panel does not reload it. Every field explains what the value does; the ones marked "note" have a side effect when changed at runtime, and it is written under the field. Field descriptions are in Chinese.',
        configSave: 'Apply',
        configSaving: 'Applying…',
        configSaved: 'Applied',
        configReset: 'Clear overrides',
        configEmpty: 'Nothing to show.',
        configGroupCompaction: 'Compaction',
        configGroupVector: 'Embedding',
        configGroupPresets: 'Agent presets',
        configIntroPresets: 'Choose which presets use LCM. With no saved selection, all presets remain enabled. Changes apply when a preset is next loaded or reloaded.',
        configPresetAll: 'Use LCM for all presets (default)',
        configPresetClaude: 'Claude Code — use LCM instead of Claude preset compaction',
        configPresetClaudeNote: 'This replaces the Claude preset’s compaction engine only; its other tools and prompt remain unchanged.',
        configPresetUnavailable: 'The DSH preset registry is unavailable.',
        configPresetRemoved: 'Preset no longer in registry — clear to remove this saved ID:',
        configPresetSaved: 'Saved. Reload the preset to apply this selection.',
        configIntroCompaction: 'How the engine decides to compact, how much it keeps, and what bounds one pass. These read at decision time, so a new value is in force on the next step. Descriptions are in Chinese.',
        configIntroVector: 'The optional semantic layer behind lcm_search. Off by default; with it off every search is lexical. Changing the model or the endpoint invalidates what is already embedded.',
        configRisk: 'Note',
        configSummarySection: 'Summarization model',
        configSummaryIntro: 'Which model writes the leaf summaries. "Follow this session" (the default) uses whatever route the conversation being compacted is on; a dedicated model keeps summarization off the main model\'s budget. The provider and the model are two halves of one setting: they are saved together, and going back to "follow" clears both in the same write.',
        configSummaryFollow: 'Follow this session',
        configSummaryCustom: 'Use a dedicated model',
        configSummaryFollowNote: 'Nothing is stored for the pair, so summaries use the route of the session being compacted.',
        configSummaryProviderPlaceholder: 'e.g. mistral',
        configSummaryModelPlaceholder: 'e.g. mistral-proxy/codestral-embed',
        configSummaryPairHint: 'Fill the provider and the model together: one half alone is not a route, and it is not saved.',
        configSummaryEmptyHint: 'A dedicated model needs both a provider and a model. Switch back to "follow this session" to clear the pair.',
        progressLabel: 'Manual compaction',
        progressLabelAuto: 'Automatic compaction',
        progressLabelProactive: 'Proactive compaction',
        progressUnit: ' slices',
        progressDoneLabel: 'replaced',
        progressPreparedLabel: 'prepared',
        progressPlanLabel: 'planned',
        progressUnknown: 'unknown',
        progressPersistenceUnconfirmed: 'persistence unconfirmed',
        progressFailed: 'compaction failed',
        progressAbout: '~',
        progressEstimateTag: 'estimate',
        progressEstimateHint: 'The slice count is a running estimate: condensation adds work, so the real total can grow.',
        progressTimeLabel: 'time',
        progressReclaimedLabel: 'reclaimed',
        estimated: 'Estimated from checkpoint bodies; spans are engine-recorded.',
        noPressure: 'No session is loaded in this process, so live pressure is unavailable.',
        pressureNote: '% of the compaction threshold; red is over',
        pressureUnknown: 'unknown',
        noSession: 'No session is open. Open one and this window follows it.',
        context: 'Context',
        rawMessages: 'Raw messages',
        recent: 'Recent checkpoints',
        nodes: 'nodes',
        colSeq: 'seq',
        colAt: 'at',
        colSpan: 'span',
        colDepth: 'd',
        colSession: 'session',
        colTokens: 'tokens',
        colModel: 'model',
        liveParamsTitle: 'Live values',
        liveParamsNote: 'Values the running engine resolved right now (read live from /lcm-insight/config), not the source defaults. The source defaults and the live values drift whenever an override is set.',
        paramThreshold: 'trigger',
        paramSweepBudget: 'sweep budget',
        paramSweepShare: 'reclaim target',
        paramLeafSpan: 'leaf span',
        paramLeafConcurrency: 'leaf concurrency',
        paramSummaryCap: 'summary cap',
        paramRetries: 'retry budget',
        paramModel: 'summary model',
        obsTitle: 'Usage & cost',
        obsReclaimed: 'Reclaimed (est.)',
        obsBilled: 'Billed tokens',
        obsObserved: 'Reported tokens (subtotal)',
        obsObservedTitle: 'Sum of the fields the provider actually reported. Missing fields are unknown, so this is NOT a complete billed total.',
        obsCacheWriteUnreported: 'this route never reported cache-write',
        obsNoObservations: 'no usage observations in this scope',
        obsCost: 'Cost',
        obsUnavailable: 'unavailable',
        obsEstimate: 'estimated from checkpoint bodies (heuristic meter), not billed tokens',
        obsUsageShort: 'no usage on these rows',
        obsDurationShort: 'not enough samples',
        obsCostShort: 'no price source',
        obsUsageNote: 'Provider-reported tokens from the compaction events. Billed is the four-field sum and shows only when every measured row carries all four; provider total is the route\'s own totalTokens, a different figure.',
        obsDurationNote: 'Endpoint-clock intervals per compaction: start→summary covers prep + model call, summary→end covers the commit. NOT pure inference latency or TTFT.',
        obsProviderTotal: 'Provider total',
        obsCoverage: 'usage coverage',
        obsInput: 'input',
        obsOutput: 'output',
        obsCacheRead: 'cache read',
        obsCacheWrite: 'cache write',
        obsPrep: 'prep+call',
        obsCommit: 'commit',
        obsWallScope: 'session: full log · profile: per-session recent window',
        obsWallAppNote: 'percentiles are per session; the aggregate does not average them',
        obsCostNote: 'No real price source is wired, so no money figure is shown and none is guessed.',
        obsScopeFull: 'scope: full session history',
        obsScopeRecent: 'scope: recent 30 checkpoints per session',
        obsRows: 'rows measured',
        econTitle: 'Penro economics — this session (50:1:200 scenario)',
        econNote: 'Cached-read token equivalents estimated for this active session under the 50:1:200 scenario (input:cache:output), not billed amounts. Larger tau_steps or more offloads lower suffix rewrite cost; rereads add recall cost. Model-derived estimates, not measured billing.',
        econTauSteps: 'tau steps',
        econOffloadQ: 'offload q',
        econOffloads: 'offloads',
        econRereads: 'rereads',
        econEstimates: 'estimates',
        econBreakEven: 'break-even requests',
        econSuffix: 'suffix tokens',
        econFixed: 'fixed cached equiv.',
        econCuts: 'local cuts',
        econRework: 'expected rework',
        econNet: 'net cached equiv.',
        econNoData: 'No economics observation data for this session yet (50:1:200 scenario; not billed amounts).',
        savedDaily: 'Saved per day (est.)',
        filter: 'Filter',
        liveParamsUnavailable: 'live values not available right now',
      },
      zh: {
        title: 'LCM 洞察',
        description: '本配置档的压缩、结构与嵌入统计。',
        view: 'LCM',
        live: '实时',
        stale: '已断开',
        refresh: '刷新',
        graphHint: '每个方块是一个检查点；多条线汇入的方块是把它们合并的凝聚节点。带左侧竖条的是仍在上下文窗口里的节点，变暗的已被左侧节点吸收、不再占位置。',
        graphOverview: '结构总览',
        graphColumnSwitch: '切换布局列',
        graphPrev: '上一页',
        graphNext: '下一页',
        graphMobileHint: '最新检查点的子树：上方是真实父节点，下方是真实子节点，每条连线都对应引擎记录的一对父子关系。点卡片切换焦点，点面包屑逐层上行。',
        parentPath: '父链',
        rootSwitch: '切换检查点根',
        layerPrefix: '压缩第',
        layerSuffix: ' 层',
        columnLabel: '列',
        tokShort: 'tok',
        rawLeaf: '原始叶',
        rollupNode: '凝聚',
        handoff: '阶段硬切',
        windowBoundary: '窗口边界',
        absorbedRaw: '直接吸收原始消息',
        sourceSpan: '源',
        keptEst: '保留（估算）',
        savedEst: '已移除（估算）',
        columnHint: '布局列（按距根的远近）',
        depth: '深度',
        inWindow: '窗口中',
        absorbed: '已压缩',
        children: '子节点',
        close: '关闭',
        session: '本会话',
        app: '本配置档',
        emptySession: '本会话还没有 checkpoint，尚未压缩过。',
        emptyApp: '近 30 天没有会话被压缩过。',
        loading: '正在读取会话日志…',
        offline: '洞察接口没有响应。若刚安装该 bundle，请重启 dsh。',
        checkpoints: '检查点',
        checkpointsRecent: '检查点（近期窗口）',
        colCheckpointsFull: '检查点（全量历史）',
        ratio: '压缩比',
        saved: '已移除',
        kept: '保留',
        fallback: '降级',
        anchors: '锚点',
        anchorsPerNode: '每节点',
        pressure: '压力',
        ofThreshold: '占上限',
        days: '按天',
        spans: '跨度分布',
        depths: '结构深度',
        sessions: '会话',
        events: '事件',
        rollups: '时间线',
        assertions: '断言',
        embeddings: '嵌入',
        embedNote: '对向量缓存实测：只有该文本与模型确实存在向量文件才算「已嵌入」。',
        embedCandidates: '语料',
        embedEmbedded: '已嵌入',
        embedPending: '待嵌入',
        embedCache: '缓存条数',
        embedMeasured: '已测',
        embedCorpus: '引擎可嵌入的文本',
        embedWork: '尚未嵌入',
        embedMeasuring: '测量中…',
        embedComplete: '近期会话已全部测完',
        embedOff: '本配置档未启用向量层，没有可测数据。',
        embedCoverage: '覆盖率',
        embedFirstNote: '按本会话语料对向量缓存实测：「已嵌入」指该文本与模型确实存在向量文件；缺口是尚未做的活，不是失败率。',
        embedDetailTitle: '嵌入明细',
        embedUnavailable: '本会话覆盖率尚未测出',
        embedWeakest: '覆盖率最低的会话',
        embedRoute: '向量路由',
        embedDimensions: '向量维度',
        logs: '日志',
        logsScope: '日志范围',
        logsPlugin: '本配置档',
        logsSession: '本会话',
        logsEmpty: '该范围内没有日志条目。',
        logsEnd: '已到最早一条。',
        logsMore: '加载更早',
        logsLoadingMore: '加载中…',
        logsDetails: '详情',
        logsCount: '条',
        logsCapped: '只保留最近',
        logsNoSession: '当前没有打开的会话',
        logsStale: '较早日志已轮转，请刷新查看最新记录。',
        unreadable: '个不可读',
        estimated: '正文 token 为估算，跨度为引擎记录。',
        noPressure: '本进程未加载任何会话，实时压力不可用。',
        noSession: '当前没有打开的会话。打开一个，本窗口会自动跟随。',
        context: '上下文',
        rawMessages: '原始消息',
        recent: '最近的检查点',
        nodes: '节点',
        colSeq: '序号',
        colAt: '时间',
        colSpan: '跨度',
        colDepth: '深度',
        colSession: '会话',
        colTokens: 'token',
        colModel: '模型',
        liveParamsTitle: '当前运行值',
        liveParamsNote: '引擎此刻实际生效的值（实时读自 /lcm-insight/config），不是源码默认值。设过覆盖时两者会不同。',
        paramThreshold: '触发线',
        paramSweepBudget: '整轮预算',
        paramSweepShare: '回收目标',
        paramLeafSpan: '单叶跨度',
        paramLeafConcurrency: '并行叶数',
        paramSummaryCap: '摘要上限',
        paramRetries: '重试预算',
        paramModel: '摘要模型',
        obsTitle: '用量与费用',
        obsReclaimed: '回收（估算）',
        obsBilled: '计费 tokens',
        obsObserved: '已上报 tokens（子合计）',
        obsObservedTitle: '仅对 provider 实际上报的字段求和。缺失字段是未知，因此这不是完整的计费总额。',
        obsCacheWriteUnreported: '该路由从未上报 cache-write',
        obsNoObservations: '该口径内无 usage 观察样本',
        obsCost: '费用',
        obsUnavailable: '不可得',
        obsEstimate: '按检查点正文启发式估算，非计费口径。',
        obsUsageShort: '这些行无 usage',
        obsDurationShort: '样本不足',
        obsCostShort: '无真实价格来源',
        obsUsageNote: '压缩事件上 provider 上报的 tokens。「计费」为四字段之和，仅当每条被测行四字段齐全才显示；provider total 是路由自报 totalTokens，口径不同。',
        obsDurationNote: '端点时间戳间隔：start→summary 含准备+模型调用墙钟，summary→end 为提交墙钟。不是纯推理耗时或 TTFT。',
        obsProviderTotal: 'Provider total',
        obsCoverage: 'usage 覆盖',
        obsInput: '输入',
        obsOutput: '输出',
        obsCacheRead: 'cache 读',
        obsCacheWrite: 'cache 写',
        obsPrep: '准备+调用',
        obsCommit: '提交',
        obsWallScope: '会话：全量日志 · 配置档：每会话近期窗口',
        obsScopeFull: '口径：会话全量历史',
        obsScopeRecent: '口径：每会话最近 30 条检查点',
        obsWallAppNote: '分位数按会话统计，汇总层不做平均',
        obsCostNote: '未接入真实价格来源，因此不显示金额，也不猜一个。',
        pressureNote: '占压缩触发阈值的百分比；越过 100% 为红色。',
        pressureUnknown: '未知',
        obsRows: '样本行',
        econTitle: 'Penro 经济性 — 本会话（50:1:200 假设场景）',
        econNote: '本活跃会话按 50:1:200（输入:缓存:输出）假设场景估算的 cache 读 token 当量，非实际计费金额。tau_steps 越大、offloads 越多，后缀重写成本越低；rereads 计入回读成本。数值为模型估算，不是计费实测。',
        econTauSteps: 'tau 步数',
        econOffloadQ: '卸载分位 q',
        econOffloads: '卸载次数',
        econRereads: '回读次数',
        econEstimates: '估算次数',
        econBreakEven: '回本请求数',
        econSuffix: '后缀 tokens',
        econFixed: '固定 cache 当量',
        econCuts: '本地小切次数',
        econRework: '预计回读成本',
        econNet: 'tau 步净收益',
        econNoData: '本会话暂无经济性观测数据（50:1:200 假设场景，非实际账单）。',
        savedDaily: '每日回收（估算）',
        filter: '筛选',
        liveParamsUnavailable: '当前运行值暂不可得',
        config: '参数',
        configUnset: '未设置',
        configNote: '多数参数会在下一次决策时生效。按预设启用 LCM 的选择写入 ~/.dsh/lcm-live.json，并在该预设下次加载或重新加载时生效；本面板不会触发重载。下方每一项都标了默认值与影响，带「注意」的那几项在运行中修改会有副作用，后果写在字段下面。',
        configSave: '应用',
        configSaving: '应用中…',
        configSaved: '已生效',
        configReset: '清除覆盖',
        configEmpty: '没有可显示的项。',
        configGroupCompaction: '压缩',
        configGroupVector: '语义召回',
        configGroupPresets: 'Agent 预设',
        configIntroPresets: '选择哪些预设使用 LCM。未保存选择时，所有预设保持启用；更改会在预设下次加载或重新加载时生效。',
        configPresetAll: '所有预设使用 LCM（默认）',
        configPresetClaude: 'Claude Code — 用 LCM 替换预设自带压缩',
        configPresetClaudeNote: '只替换 Claude 预设的压缩引擎；其他工具和提示词保持不变。',
        configPresetUnavailable: 'DSH 预设注册表当前不可用。',
        configPresetRemoved: '此预设 ID 已不在注册表中；取消勾选可清除：',
        configPresetSaved: '已保存；请重新加载预设以应用此选择。',
        configIntroCompaction: '这一组决定引擎什么时候压缩、保留多少原文、一次压缩最多花多久。这些值在每次决策时重新读取，改完下一步就按新值走。',
        configIntroVector: '这一组是 lcm_search 背后的语义层，默认关闭；关着时搜索完全走词法匹配。换模型或换端点会让已经算好的向量全部作废。',
        configRisk: '注意',
        configSummarySection: '摘要模型',
        configSummaryIntro: '写摘要用哪个模型。「跟随会话」（默认）沿用被压缩会话当前的路由；指定模型可以让摘要不占主模型的额度。提供商与模型是同一个设置的两半：一起保存，切回跟随会在同一次写入里把两项一起清空。',
        configSummaryFollow: '跟随会话',
        configSummaryCustom: '指定模型',
        configSummaryFollowNote: '当前没有保存任何指定值，摘要走被压缩会话自己的路由。',
        configSummaryProviderPlaceholder: '例如 mistral',
        configSummaryModelPlaceholder: '例如 mistral-proxy/codestral-embed',
        configSummaryPairHint: '提供商和模型要一起填：只填一个不构成路由，也不会被保存。',
        configSummaryEmptyHint: '指定模型需要同时有提供商和模型。想清空就切回「跟随会话」。',
        progressLabel: '手动压缩',
        progressLabelAuto: '自动压缩',
        progressLabelProactive: '主动压缩',
        progressUnit: ' 片',
        progressDoneLabel: '已替换',
        progressPreparedLabel: '已准备',
        progressPlanLabel: '计划',
        progressUnknown: '未知',
        progressPersistenceUnconfirmed: '持久化未确认',
        progressFailed: '压缩失败',
        progressAbout: '约',
        progressEstimateTag: '估计',
        progressEstimateHint: '片数是动态估计：凝聚会新增工作，实际总数可能变多。',
        progressTimeLabel: '用时',
        progressReclaimedLabel: '回收',
        progressKeeps: '剩余原文保留'
      }
    };

    // ── formatting ─────────────────────────────────────────────────────────

    /** Compact token count: 1234 -> 1.2k, 1234567 -> 1.2M. */
    function tok(value) {
      if (value === null || value === undefined) return '—';
      const n = Number(value);
      if (!Number.isFinite(n)) return '—';
      if (n < 1000) return String(Math.round(n));
      if (n < 1000000) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + 'k';
      return (n / 1000000).toFixed(1) + 'M';
    }

    function pct(value) {
      if (value === null || value === undefined || !Number.isFinite(value)) return '—';
      return (value * 100).toFixed(value >= 0.1 ? 0 : 1) + '%';
    }

    /** Signed cached-read token equivalent: preserves negatives (net loss). */
    function tokSigned(value) {
      if (value === null || value === undefined) return '—';
      const n = Number(value);
      if (!Number.isFinite(n)) return '—';
      return (n < 0 ? '-' : '') + tok(Math.abs(n));
    }

    /** Decimal ratio such as offload_q, shown only when finite. */
    function dec(value) {
      if (value === null || value === undefined) return '—';
      const n = Number(value);
      return Number.isFinite(n) ? n.toFixed(2) : '—';
    }

    function ratioText(value) {
      if (value === null || value === undefined || !Number.isFinite(value)) return '—';
      return value.toFixed(1) + ':1';
    }

    function dayLabel(day) {
      return day.slice(5);
    }

    // ── styles ─────────────────────────────────────────────────────────────
    // One radius system, tabular figures for every number, host tokens for
    // structure. Rendered as a React element so unmounting removes it.
    // ── the surface language, learned from dsh-context ──────────────────────
    // Every colour is a HOST TOKEN, never a literal: the panel has to hold up in
    // both themes and across a host reskin. Radius is one scale (8 tiles, 12 cards),
    // shadows come from the host's own elevation tokens, and hairlines are 1px at
    // the border tokens so a card edge is visible on a light canvas without drawing
    // a box on a dark one.
    //
    // Motion follows dsh-context's vocabulary exactly: one ease curve
    // (cubic-bezier(.4,0,.2,1)), short durations (bars .35 s, donuts .45 s), and a
    // STAGGER driven by a --lcmi-i index so a chart draws left to right instead of
    // appearing as a block. Everything is disabled under prefers-reduced-motion —
    // an animated chart is a preference, not a requirement.
    const CSS = `
      .lcmi-view, .lcmi-panel {
        /* dsh-context: 12 px cards on the light canvas, 10 px on the dark one. */
        --lcmi-radius-card: 12px;
        --lcmi-radius-tile: 8px;
        --lcmi-ease: cubic-bezier(.4, 0, .2, 1);
        --lcmi-line: 1px solid var(--dsw-alias-border-l2);
        --lcmi-shadow-card: var(--dsw-shadow-lv1, 0 1px 2px rgb(0 0 0 / 8%)), var(--dsw-shadow-lv1-blur, 0 2px 8px rgb(0 0 0 / 6%));
        --lcmi-shadow-hover: var(--dsw-shadow-lv2, 0 4px 16px rgb(0 0 0 / 12%));
        /* A recessed track rather than a flat one: the unfilled arc has to read as a
           container the filled arc sits in, which is how dsh-context draws its donut.
           color-mix keeps it neutral across both themes instead of pinning a grey. */
        --lcmi-track: color-mix(in srgb, var(--dsw-alias-label-secondary) 18%, transparent);
        color: var(--dsw-alias-label-primary);
        font-size: 13px; line-height: 1.45;
        display: flex; flex-direction: column; gap: 14px;
      }
      /* A View tab renders inside the conversation column, which already owns the
         scroll container and the outer padding: no height, no overflow. */
      [data-ds-dark-theme] .lcmi-view, [data-ds-dark-theme] .lcmi-panel { --lcmi-radius-card: 10px; }
      .lcmi-view { padding: 16px 20px 28px; background: transparent; }
      /* The "main" panel IS the page: it owns the scroll and the height. */
      .lcmi-panel { height: 100%; overflow-y: auto; padding: 18px 20px 28px; background: var(--dsw-alias-bg-base); }

      @keyframes lcmi-bar-in { 0% { transform: scaleY(0); } }
      @keyframes lcmi-donut-in { 0% { stroke-dasharray: 0 100; } }
      @keyframes lcmi-stacked-in { 0% { transform: scaleX(0); } }
      @keyframes lcmi-fade-up { 0% { opacity: 0; transform: translateY(6px); } }
      @keyframes lcmi-pulse { 0%, 100% { opacity: .55; } 50% { opacity: 1; } }

      /* Stagger by position, not by a prop: the views are literal element trees, and
         an index prop would have to be threaded through every call and kept in sync
         with each insertion. */
      .lcmi-grid > :nth-child(1), .lcmi-view > :nth-child(2) { --lcmi-i: 0; }
      .lcmi-grid > :nth-child(2), .lcmi-view > :nth-child(3) { --lcmi-i: 1; }
      .lcmi-grid > :nth-child(3), .lcmi-view > :nth-child(4) { --lcmi-i: 2; }
      .lcmi-grid > :nth-child(4), .lcmi-view > :nth-child(5) { --lcmi-i: 3; }
      .lcmi-grid > :nth-child(5), .lcmi-view > :nth-child(6) { --lcmi-i: 4; }
      .lcmi-grid > :nth-child(6), .lcmi-view > :nth-child(7) { --lcmi-i: 5; }
      /* Fill mode is backwards, matching dsh-context: the element is styled for its
         pre-animation frame before the delay elapses and then is simply itself, so a
         repaint that does NOT remount the node never replays anything. "both" would
         also pin the end state, which is what makes a re-render look like a jump. */
      .lcmi-anim-bar { animation: lcmi-bar-in .35s var(--lcmi-ease) calc(var(--lcmi-i, 0) * 15ms) backwards; transform-origin: bottom; }
      .lcmi-anim-donut { animation: lcmi-donut-in .45s var(--lcmi-ease) backwards; }
      /* 40 ms per column, dsh-context's stacked-in step. */
      .lcmi-anim-stacked { animation: lcmi-stacked-in .4s var(--lcmi-ease) calc(var(--lcmi-i, 0) * 40ms) backwards; transform-origin: left; }
      .lcmi-anim-fade { animation: lcmi-fade-up .35s var(--lcmi-ease) calc(var(--lcmi-i, 0) * 35ms) backwards; }
      /* Only a state indicator pulses, and only while the state is live: a finished
         row must be able to sit still. */
      .lcmi-anim-pulse { animation: lcmi-pulse 1.8s ease-in-out infinite; }
      /* Motion is a preference, and it covers transitions and hover transforms too,
         not just keyframes: dsh-context disables all three. */
      @media (prefers-reduced-motion: reduce) {
        .lcmi-anim-bar, .lcmi-anim-donut, .lcmi-anim-stacked, .lcmi-anim-fade, .lcmi-anim-pulse {
          animation: none !important;
        }
        .lcmi-view *, .lcmi-panel *, .lcmi-progress * {
          transition: none !important;
        }
        .lcmi-stat:hover { box-shadow: var(--lcmi-shadow-tile, none); }
        .lcmi-table tbody tr:hover { background: none; }
      }
      .lcmi-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
      .lcmi-head h2 { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
      .lcmi-head .lcmi-sub { color: var(--dsw-alias-label-secondary); font-size: 12px; }
      /* A live dot, not decoration: the panel re-reads every 5 s, and a readout with
         no freshness signal is indistinguishable from a frozen one. It pulses while
         the last poll succeeded and goes flat the moment one fails. */
      .lcmi-live { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
      .lcmi-live i {
        width: 6px; height: 6px; border-radius: 50%; display: block;
        background: var(--dsw-alias-brand-primary);
      }
      .lcmi-live[data-stale='true'] i { background: var(--dsw-alias-state-error-primary); animation: none; }
      .lcmi-tabs { display: flex; gap: 2px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .lcmi-tab {
        appearance: none; background: none; border: 0; cursor: pointer;
        padding: 7px 12px; min-height: 34px; font: inherit; font-size: 12px;
        color: var(--dsw-alias-label-secondary);
        border-bottom: 2px solid transparent; margin-bottom: -1px;
      }
      .lcmi-tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); border-bottom-color: var(--dsw-alias-brand-primary); }
      /* ── config form ──────────────────────────────────────────────────── */
      .lcmi-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px 20px; align-items: start; }
      .lcmi-field { display: flex; flex-direction: column; gap: 3px; }
      .lcmi-field > label { font-size: 11px; color: var(--dsw-alias-label-secondary); display: flex; align-items: center; gap: 6px; }
      .lcmi-field > label code { font-size: 11px; }
      .lcmi-field input[type='text'], .lcmi-field input[type='number'], .lcmi-field textarea {
        font: inherit; font-size: 12px; padding: 6px 8px; min-height: 32px;
        color: var(--dsw-alias-label-primary);
        background: var(--dsw-alias-bg-base);
        border: var(--lcmi-line); border-radius: var(--lcmi-radius-tile);
      }
      .lcmi-field input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .lcmi-field[data-dirty='true'] input { border-color: var(--dsw-alias-brand-primary); }
      .lcmi-field .lcmi-field-name { font-size: 12px; color: var(--dsw-alias-label-primary); font-weight: 500; }
      .lcmi-field .lcmi-field-key { font-size: 10px; color: var(--dsw-alias-label-secondary); opacity: .75; }
      .lcmi-field .lcmi-field-unset { font-size: 10px; color: var(--dsw-alias-label-secondary); }
      .lcmi-field .lcmi-desc {
        font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary);
        margin: 2px 0 4px;
      }
      .lcmi-field .lcmi-risk {
        font-size: 11px; line-height: 1.45; color: var(--dsw-alias-label-primary);
        border-left: 2px solid var(--dsw-alias-state-warn-primary, var(--dsw-alias-brand-primary));
        padding-left: 7px; margin-top: 4px;
      }
      .lcmi-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .lcmi-btn {
        appearance: none; font: inherit; font-size: 12px; cursor: pointer;
        padding: 7px 14px; min-height: 32px; border-radius: var(--lcmi-radius-tile);
        border: var(--lcmi-line); background: var(--dsw-alias-bg-base);
        color: var(--dsw-alias-label-primary);
      }
      .lcmi-btn[data-primary='true'] { background: var(--dsw-alias-brand-primary); border-color: transparent; color: #fff; }
      .lcmi-btn:disabled { opacity: .5; cursor: default; }
      .lcmi-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      .lcmi-config-status { font-size: 12px; }
      .lcmi-config-status[data-tone='error'] { color: var(--dsw-alias-state-error-primary); }
      /* The summarization pair is ONE setting in two inputs: the mode radios sit
         above them and the hint under, so a half-filled pair reads as one
         unfinished thing rather than two independent fields. */
      .lcmi-choices { display: flex; gap: 16px; flex-wrap: wrap; margin: 2px 0 6px; }
      .lcmi-choice {
        display: inline-flex; align-items: center; gap: 6px; cursor: pointer;
        font-size: 12px; color: var(--dsw-alias-label-primary);
      }
      .lcmi-choice input { accent-color: var(--dsw-alias-brand-primary); margin: 0; }
      .lcmi-summary .lcmi-fields { margin-top: 6px; }
            .lcmi-tab:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      /* The retry control sits at the end of the tab row. It is quiet until a read
         fails, then it carries the error colour — the only thing on this panel that
         changes appearance based on state, because it is the only control. */
      .lcmi-retry {
        margin-left: auto; align-self: center;
        appearance: none; background: none; border: 1px solid transparent;
        border-radius: 4px; cursor: pointer; font: inherit; font-size: 11px;
        color: var(--dsw-alias-label-secondary);
        display: inline-flex; align-items: center; gap: 4px;
        padding: 2px 8px; min-height: 24px;
      }
      .lcmi-retry:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
      .lcmi-retry:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .lcmi-retry[data-failed='true'] { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
      .lcmi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; }
      .lcmi-stat {
        border: var(--lcmi-line); border-radius: var(--lcmi-radius-tile);
        background: var(--dsw-alias-bg-layer-2); padding: 7px 9px;
        display: flex; flex-direction: column; gap: 2px; min-width: 0;
        box-shadow: var(--lcmi-shadow-tile, none);
        transition: box-shadow var(--ds-transition-duration, .2s) var(--lcmi-ease);
      }
      .lcmi-stat:hover { box-shadow: var(--lcmi-shadow-hover); }
      .lcmi-stat .k {
        color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 600;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .lcmi-stat .v { font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; letter-spacing: -0.01em; line-height: 1.2; }
      .lcmi-stat .n { color: var(--dsw-alias-label-secondary); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .lcmi-card {
        border: var(--lcmi-line); border-radius: var(--lcmi-radius-card);
        background: var(--dsw-alias-bg-layer-1); padding: 8px 10px;
        box-shadow: var(--lcmi-shadow-card);
      }
      .lcmi-card > h3 {
        margin: 0 0 9px; padding-bottom: 7px;
        border-bottom: var(--lcmi-line);
        font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary);
        display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      }
      .lcmi-note { color: var(--dsw-alias-label-secondary); font-size: 11px; }
      .lcmi-msg { padding: 28px 4px; color: var(--dsw-alias-label-secondary); font-size: 13px; }
      .lcmi-msg[data-tone='error'] { color: var(--dsw-alias-state-error-primary); }
      .lcmi-legend { display: flex; gap: 14px; flex-wrap: wrap; font-size: 11px; color: var(--dsw-alias-label-secondary); margin-top: 8px; }
      .lcmi-legend i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 5px; }
      /* The track is the host's recessive layer, the fill is the series colour: a
         bare fill on the card background reads as a floating line, not as a bar. */
      .lcmi-bar { background: var(--dsw-alias-bg-layer-2); border-radius: 3px; overflow: hidden; }
      .lcmi-bar > i { transition: width .4s var(--lcmi-ease); }
      .lcmi-bar { height: 8px; border-radius: 2px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
      .lcmi-bar > i { display: block; height: 100%; border-radius: 2px; }
      .lcmi-chip {
        appearance: none; cursor: pointer; font: inherit;
        display: inline-flex; align-items: center; gap: 6px;
        border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px;
        background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary);
        padding: 3px 10px; min-height: 26px; font-size: 11px;
        font-variant-numeric: tabular-nums;
      }
      .lcmi-chip:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
      .lcmi-chip:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      .lcmi-chip b { font-weight: 600; color: var(--dsw-alias-label-primary); }
      .lcmi-table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
      .lcmi-table th { text-align: left; font-weight: 500; color: var(--dsw-alias-label-secondary); font-size: 11px; padding: 4px 8px 4px 0; text-transform: uppercase; letter-spacing: 0.03em; }
      .lcmi-table td { padding: 5px 8px 5px 0; border-top: 1px solid var(--dsw-alias-border-l1); }
      .lcmi-table tbody tr { transition: background-color var(--ds-transition-duration, .2s) var(--lcmi-ease); }
      .lcmi-table tbody tr:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }

      /* ── embedding coverage bar ─────────────────────────────────────────── */
      .lcmi-embedbar {
        height: 10px; border-radius: 3px; overflow: hidden;
        background: var(--dsw-alias-bg-layer-2);
        border: var(--lcmi-line);
      }
      .lcmi-embedbar-fill {
        /* Coverage is a STATE, not a series: dsh-context paints success fills with
           the host's success token, and the series hue stays for real multi-series
           charts. */
        height: 100%; background: var(--dsw-alias-state-success-primary, #3fa89b);
        transition: width .4s var(--lcmi-ease);
      }
      /* ── the node graph ─────────────────────────────────────────────────── */
      .lcmi-graph-wrap { display: flex; flex-direction: column; gap: 8px; }
      /* The graph scrolls inside its own box: a 59-checkpoint DAG is taller and wider
         than any panel, and shrinking it to fit would make the labels unreadable.
         The scroll happens on this DIV — an "svg" with overflow does not scroll its
         own content. */
      .lcmi-graph-scroll {
        max-height: 320px; overflow: auto;
        border: var(--lcmi-line); border-radius: var(--lcmi-radius-tile);
        background: var(--dsw-alias-bg-base);
      }
      /* A drawing narrower than the card is CENTRED: hugging the left edge made a
         two-column DAG look like a broken layout with a hole on the right. A drawing
         wider than the card still overflows and scrolls — never squeezed. */
      .lcmi-graph { display: block; margin: 0 auto; }
      .lcmi-gedge {
        fill: none;
        stroke: color-mix(in srgb, var(--dsw-alias-label-secondary) 45%, transparent);
        stroke-width: 1.25;
        transition: stroke .2s var(--lcmi-ease), stroke-width .2s var(--lcmi-ease);
      }
      .lcmi-gedge[data-active='true'] { stroke: var(--dsw-alias-brand-primary); stroke-width: 2; }
      .lcmi-gnode { cursor: pointer; }
      .lcmi-gnode:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      .lcmi-gnode-box {
        fill: var(--dsw-alias-bg-layer-1);
        stroke: var(--dsw-alias-border-l2);
        stroke-width: 1;
        transition: fill .2s var(--lcmi-ease), stroke .2s var(--lcmi-ease);
      }
      .lcmi-gnode:hover .lcmi-gnode-box { stroke: var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); }
      .lcmi-gnode.is-selected .lcmi-gnode-box { stroke: var(--dsw-alias-brand-primary); stroke-width: 1.75; }
      .lcmi-gnode-box[data-fallback='true'] { stroke: var(--dsw-alias-state-error-primary); stroke-dasharray: 3 2; }
      .lcmi-gnode-seq { fill: var(--dsw-alias-label-primary); font-size: 10px; font-weight: 600; font-variant-numeric: tabular-nums; }
      .lcmi-gnode-meta { fill: var(--dsw-alias-label-secondary); font-size: 9px; font-variant-numeric: tabular-nums; }
      .lcmi-gnode-track { fill: var(--dsw-alias-bg-layer-2); }
      .lcmi-gnode-fill { fill: var(--dsw-alias-brand-primary); opacity: .75; }
      .lcmi-gnode-mark { fill: var(--dsw-alias-brand-primary); }
      .lcmi-gnode.is-absorbed .lcmi-gnode-box { opacity: .45; }
      .lcmi-gnode.is-absorbed .lcmi-gnode-seq,
      .lcmi-gnode.is-absorbed .lcmi-gnode-meta { opacity: .55; }
      .lcmi-gnode.is-handoff .lcmi-gnode-box { stroke: var(--dsw-alias-brand-primary); stroke-width: 2; stroke-dasharray: 4 2; }
      .lcmi-gnode.is-absorbed .lcmi-gnode-track,
      .lcmi-gnode.is-absorbed .lcmi-gnode-fill { opacity: .3; }
      /* ── a DAG with nothing to link: cards, not a one-column drawing ───── */
      .lcmi-gflat {
        display: grid; gap: 8px;
        grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      }
      .lcmi-gflat-card {
        appearance: none; font: inherit; cursor: pointer; text-align: left;
        display: flex; flex-direction: column; gap: 5px;
        border: var(--lcmi-line); border-radius: var(--lcmi-radius-tile);
        background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
        padding: 7px 9px; min-width: 0;
        transition: border-color .2s var(--lcmi-ease), background-color .2s var(--lcmi-ease);
      }
      .lcmi-gflat-card:hover { border-color: var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); }
      .lcmi-gflat-card.is-selected { border-color: var(--dsw-alias-brand-primary); }
      .lcmi-gflat-card:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .lcmi-gflat-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .lcmi-gflat-when {
        margin-left: auto; font-size: 11px; color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums; white-space: nowrap;
      }
      .lcmi-gflat-facts {
        display: flex; flex-wrap: wrap; gap: 4px 10px;
        font-size: 11px; color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums;
      }
      .lcmi-gflat-track {
        display: block; height: 3px; border-radius: 2px; overflow: hidden;
        background: var(--dsw-alias-bg-layer-2);
      }
      .lcmi-gflat-fill {
        display: block; height: 100%; border-radius: 2px;
        background: var(--dsw-alias-brand-primary); opacity: .75;
      }
      @media (max-width: 559px) {
        /* Same 44 px touch floor as the rest of the narrow layout. */
        .lcmi-gflat-card { min-height: 44px; }
      }
      .lcmi-glegend { display: flex; gap: 12px; align-items: center; padding: 0 0 6px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
      .lcmi-glegend span { display: inline-flex; align-items: center; gap: 4px; }
      .lcmi-glegend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; }
      .lcmi-glegend i.is-in-window { background: var(--dsw-alias-brand-primary); }
      .lcmi-glegend i.is-absorbed { border: 1px solid var(--dsw-alias-border-l2); opacity: .55; }
      .lcmi-gdetail {
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        border: var(--lcmi-line); border-radius: var(--lcmi-radius-tile);
        background: var(--dsw-alias-bg-layer-2); padding: 6px 8px 6px 10px;
      }
      .lcmi-gdetail-row { display: flex; flex-wrap: wrap; gap: 10px; font-size: 11px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
      .lcmi-gdetail-row b { color: var(--dsw-alias-label-primary); }
      .lcmi-gdetail-warn { color: var(--dsw-alias-state-error-primary); }
      .lcmi-close {
        appearance: none; border: 0; background: none; cursor: pointer;
        color: var(--dsw-alias-label-secondary); font: inherit; font-size: 15px; line-height: 1;
        width: 22px; height: 22px; border-radius: 4px;
        display: inline-flex; align-items: center; justify-content: center;
      }
      .lcmi-close:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); }
      .lcmi-close:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .lcmi-table td.num { text-align: right; }
      /* A wide table scrolls INSIDE its card instead of being clipped by it: every
         column stays reachable on a phone without the card itself moving sideways,
         and no column is dropped to make it fit. */
      .lcmi-table-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; }
      .lcmi-table-scroll > .lcmi-table { min-width: 100%; }
      @media (max-width: 559px) {
        /* Below the breakpoint the columns need room to stay readable, so the table
           keeps its natural width and the wrapper scrolls it. */
        .lcmi-table-scroll > .lcmi-table { min-width: 480px; }
      }
      .lcmi-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }

      /* ── high-density additions ───────────────────────────────────────── */
      /* A two-column card row for wide charts: the panel carries a lot of cards
         and stacking every one of them eats the viewport. Two columns at
         >=560 px, one below. */
      .lcmi-cols { display: grid; gap: 10px; grid-template-columns: 1fr; }
      @media (min-width: 560px) { .lcmi-cols { grid-template-columns: 1fr 1fr; } }
      /* The live-params strip: one card of chips instead of a stats grid, because
         these are LABELLED values, not comparable numbers. */
      .lcmi-chips { display: flex; flex-wrap: wrap; gap: 6px 8px; }
      .lcmi-chip-static {
        display: inline-flex; align-items: baseline; gap: 5px;
        border: var(--lcmi-line); border-radius: 999px;
        background: var(--dsw-alias-bg-layer-2);
        padding: 2px 10px; font-size: 11px;
        font-variant-numeric: tabular-nums;
        max-width: 100%;
      }
      .lcmi-chip-static .k { color: var(--dsw-alias-label-secondary); white-space: nowrap; }
      .lcmi-chip-static .v { color: var(--dsw-alias-label-primary); font-weight: 600; white-space: nowrap; }
      .lcmi-chip-static .v[data-unavailable='true'] { font-weight: 400; color: var(--dsw-alias-label-secondary); }
      /* Sortable column headers: a button, not a div, so keyboard users sort too. */
      .lcmi-sort {
        appearance: none; background: none; border: 0; padding: 0;
        font: inherit; color: inherit; cursor: pointer;
        display: inline-flex; align-items: center; gap: 3px;
        text-transform: inherit; letter-spacing: inherit;
      }
      .lcmi-sort:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .lcmi-sort .dir { font-size: 9px; opacity: .8; }
      .lcmi-filter {
        font: inherit; font-size: 12px; padding: 4px 8px; min-height: 26px; width: 160px;
        color: var(--dsw-alias-label-primary);
        background: var(--dsw-alias-bg-base);
        border: var(--lcmi-line); border-radius: var(--lcmi-radius-tile);
      }
      .lcmi-filter:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .lcmi-card-head-actions { margin-left: auto; display: inline-flex; align-items: center; gap: 8px; }
      .lcmi-collapse > h3 { margin: 0 0 9px; padding-bottom: 7px; border-bottom: var(--lcmi-line); display: flex; align-items: center; }
      .lcmi-collapse > h3 .lcmi-collapse-btn {
        appearance: none; background: none; border: 0; padding: 0; margin: 0;
        font: inherit; color: inherit; cursor: pointer; text-align: left;
        display: inline-flex; align-items: center; gap: 8px;
        flex: 1; min-height: 22px;
      }
      .lcmi-collapse > h3 .lcmi-collapse-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; border-radius: 2px; }
      .lcmi-collapse .tw { display: inline-block; width: 1em; font-size: 10px; }
      /* ── semantic charts ──────────────────────────────────────────────── */
      .lcmi-bullet { display: flex; flex-direction: column; gap: 4px; }
      .lcmi-bullet-head { display: flex; justify-content: space-between; font-size: 12px; }
      .lcmi-bullet-head .l { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
      .lcmi-bullet-head .n { font-variant-numeric: tabular-nums; }
      .lcmi-bullet-track { position: relative; height: 10px; background: var(--dsw-alias-bg-layer-2); border-radius: 2px; overflow: hidden; }
      .lcmi-bullet-track > i { display: block; height: 100%; border-radius: 2px; }
      .lcmi-bullet-tick { position: absolute; top: 0; right: 0; width: 2px; height: 100%; background: var(--dsw-alias-label-secondary); opacity: .6; }
      .lcmi-comp { display: flex; height: 14px; border-radius: 3px; overflow: hidden; background: var(--dsw-alias-bg-layer-2); }
      .lcmi-comp > i { display: block; height: 100%; }

      /* ── responsive structure view ─────────────────────────────────────── */
      /* The node-link drawing is the DESKTOP read and is deliberately not reflowed:
         at 118 px a node box stays legible, and a 59-checkpoint DAG is wider than any
         panel. On a phone that same box costs the reader two-axis scrolling to see a
         fragment of the picture, so below 560 px the panel renders a compact overview
         plus a depth pager instead of a shrunken drawing. BOTH trees exist in the DOM
         and a media query picks one, so no resize listener is involved and a viewport
         change keeps the reader's depth, page and selected node. */
      .lcmi-gdesktop { display: flex; flex-direction: column; gap: 8px; }
      .lcmi-gmobile { display: none; }
      @media (max-width: 559px) {
        .lcmi-gdesktop { display: none; }
        .lcmi-gmobile { display: flex; flex-direction: column; gap: 8px; }
        /* The host's sticky composer sits over the bottom of the scroll body. Lead with the
           context graph on phones so its mini-map and node cards occupy the first fold
           instead of leaving the last visible card behind the composer. Desktop order stays
           KPI-first. */
        .lcmi-view > .lcmi-context-card { order: -1; }
      }
      .lcmi-gmini {
        border: var(--lcmi-line); border-radius: var(--lcmi-radius-tile);
        background: var(--dsw-alias-bg-base); padding: 4px 6px;
      }
      /* Capped hard: the overview is a map, not the reading surface. At 140 px it costs
         a fifth of a 667 px phone screen instead of a third, which is what keeps the
         first node card visible without scrolling. */
      .lcmi-gmini svg { display: block; width: 100%; height: auto; max-height: 140px; }
      /* The mobile subtree: one focus card, its real parent above, its real children
         below. Edges are 12px SVG connectors between NAMED seq cards — every line maps
         to one engine-recorded parent->child pair, and nothing shrinks to fit. */
      .lcmi-subtree { display: flex; flex-direction: column; }
      /* The forest bar: one chip per real root. Active root gets the brand outline;
         the chip shows the descent size so a lone checkpoint is tellable at a glance. */
      .lcmi-groots { display: flex; flex-direction: column; gap: 4px; }
      .lcmi-groots-row { display: flex; flex-wrap: wrap; gap: 6px; }
      .lcmi-groot {
        appearance: none; font: inherit; cursor: pointer; flex: none;
        display: inline-flex; align-items: center; gap: 5px;
        padding: 4px 9px; min-height: 30px; font-size: 11px;
        border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px;
        background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums;
      }
      .lcmi-groot:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
      .lcmi-groot.is-active { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-brand-primary); }
      .lcmi-groot b { font-weight: 600; }
      .lcmi-groot:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .lcmi-gpath { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; }
      .lcmi-gpath-crumb {
        appearance: none; font: inherit; cursor: pointer;
        display: inline-flex; align-items: center; gap: 6px;
        padding: 3px 9px; min-height: 30px; font-size: 11px;
        border: 1px dashed var(--dsw-alias-border-l2); border-radius: 999px;
        background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums;
      }
      .lcmi-gpath-crumb:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); }
      .lcmi-gpath-crumb:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .lcmi-subtree-parent { opacity: .92; }
      .lcmi-subtree-link { display: flex; justify-content: flex-start; padding-left: 26px; }
      .lcmi-subtree-link svg { width: 12px; height: 14px; display: block; }
      .lcmi-subtree-edge { fill: none; stroke: var(--dsw-alias-border-l4, var(--dsw-alias-label-secondary)); stroke-width: 1.2; }
      .lcmi-subtree-kids-label {
        font-size: 11px; color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums; margin: 2px 0;
      }
      .lcmi-subtree-kids { display: flex; flex-direction: column; }
      .lcmi-subtree-kid { display: flex; gap: 0; align-items: stretch; }
      .lcmi-subtree-kid .lcmi-subtree-link { align-self: center; }
      .lcmi-subtree-kid .lcmi-gcard { flex: 1; min-width: 0; }
      .lcmi-gdepths {
        /* Wrapped rows, not a hidden horizontal overflow: on the porting session seven
           chips measured 490 px against a 438 px row, so the last column was UNREACHABLE.
           Every column must be tappable from the first screen. */
        display: flex; flex-wrap: wrap; gap: 6px; padding: 1px 0 3px;
      }
      .lcmi-gdepth {
        appearance: none; font: inherit; cursor: pointer; flex: none;
        display: inline-flex; align-items: center; gap: 5px;
        padding: 4px 9px; min-height: 28px; font-size: 11px;
        border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px;
        background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums;
      }
      .lcmi-gdepth:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
      .lcmi-gdepth[aria-pressed='true'] {
        color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-brand-primary);
      }
      .lcmi-gdepth b { font-weight: 600; }
      .lcmi-gdepth:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .lcmi-gcards { display: flex; flex-direction: column; gap: 6px; }
      .lcmi-gcard {
        border: var(--lcmi-line); border-radius: var(--lcmi-radius-tile);
        background: var(--dsw-alias-bg-layer-1); overflow: hidden;
      }
      .lcmi-gcard[data-selected='true'] { border-color: var(--dsw-alias-brand-primary); }
      .lcmi-gcard.is-handoff, .lcmi-gflat-card.is-handoff { border-color: var(--dsw-alias-brand-primary); box-shadow: inset 3px 0 0 var(--dsw-alias-brand-primary); }
      .lcmi-gcard-head {
        appearance: none; width: 100%; font: inherit; cursor: pointer; text-align: left;
        display: flex; align-items: center; gap: 8px; padding: 6px 9px; min-height: 34px;
        background: none; border: 0; color: var(--dsw-alias-label-primary);
      }
      .lcmi-gcard-head:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
      .lcmi-gcard-seq { font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
      .lcmi-gcard-meta {
        margin-left: auto; font-size: 11px; color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums;
      }
      .lcmi-gtag {
        font-size: 10px; padding: 1px 5px; border-radius: 3px;
        border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary);
      }
      .lcmi-gtag[data-state='window'] {
        border-color: transparent;
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent);
        color: var(--dsw-alias-label-primary);
      }
      .lcmi-gtag[data-state='fallback'] {
        color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary);
      }
      .lcmi-gcard-body { padding: 0 9px 7px; }
      .lcmi-gcard-body[hidden] { display: none; }
      .lcmi-gpage {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        font-size: 11px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums;
      }
      .lcmi-gpage-btn {
        appearance: none; font: inherit; font-size: 11px; cursor: pointer;
        padding: 3px 12px; min-height: 26px; border-radius: var(--lcmi-radius-tile);
        border: var(--lcmi-line); background: var(--dsw-alias-bg-base);
        color: var(--dsw-alias-label-primary);
      }
      .lcmi-gpage-btn:disabled { opacity: .4; cursor: default; }
      .lcmi-gpage-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      /* Placed after component base rules so their default 26–34 px heights do not
         override the 44 px touch target inside the narrow viewport. */
      @media (max-width: 559px) {
        .lcmi-gmobile .lcmi-gcard-head, .lcmi-gmobile .lcmi-gpage-btn, .lcmi-gmobile .lcmi-gpath-crumb, .lcmi-gmobile .lcmi-groot { min-height: 44px; min-width: 44px; }
      }

      /* ── embedding summary: one headline figure, three facts, one bar ───── */
      /* The session view's first screen answers "is this session embedded?" with the
         coverage figure first and the three counts beside it: they are the same
         measurement at two levels, so they must not compete for the eye. */
      .lcmi-embed-strip { display: flex; flex-direction: column; gap: 8px; }
      .lcmi-embed-lead {
        display: flex; align-items: flex-end; gap: 14px; flex-wrap: wrap;
        justify-content: space-between;
      }
      .lcmi-embed-lead .k { color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 600; }
      .lcmi-embed-lead .v {
        font-size: 22px; font-weight: 600; line-height: 1.15;
        font-variant-numeric: tabular-nums; letter-spacing: -0.01em;
      }
      .lcmi-embed-lead .v[data-unavailable='true'] { color: var(--dsw-alias-label-secondary); font-weight: 400; }
      .lcmi-embed-kpis { display: flex; gap: 6px; flex-wrap: wrap; }
      .lcmi-kpi {
        display: inline-flex; flex-direction: column; gap: 1px; min-width: 64px;
        border: var(--lcmi-line); border-radius: var(--lcmi-radius-tile);
        background: var(--dsw-alias-bg-layer-2); padding: 3px 8px;
      }
      .lcmi-kpi .k { font-size: 10px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
      .lcmi-kpi .v { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
      /* An unmeasured bar is dashed and carries NO fill: a 0 px fill is a claim that
         nothing is embedded, which is a different statement from "not measured". */
      .lcmi-embedbar[data-unknown='true'] { border-style: dashed; }
      .lcmi-metrics {
        display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
        gap: 2px 14px; margin-top: 2px;
      }
      .lcmi-metric {
        display: flex; align-items: baseline; justify-content: space-between; gap: 10px;
        padding: 4px 0; border-bottom: 1px dashed var(--dsw-alias-border-l1);
      }
      .lcmi-metric .k { font-size: 11px; color: var(--dsw-alias-label-secondary); }
      .lcmi-metric .v { font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
      .lcmi-metric .v[data-unavailable='true'] { font-weight: 400; color: var(--dsw-alias-label-secondary); }
      .lcmi-covcell { display: inline-flex; align-items: center; gap: 6px; justify-content: flex-end; }
      .lcmi-covcell .lcmi-bar { width: 46px; flex: none; }
      .lcmi-covcell .lcmi-bar > i { background: var(--dsw-alias-state-success-primary, #3fa89b); }
      .lcmi-section {
        font-size: 11px; color: var(--dsw-alias-label-secondary);
        margin: 10px 0 2px; letter-spacing: .02em;
      }

      /* ── logs ───────────────────────────────────────────────────────────── */
      /* A log line is read, not compared: time and level are the only aligned columns,
         the message takes the row, and the level tone comes from the host's state
         tokens so the same row reads correctly in both themes. */
      .lcmi-logs { display: flex; flex-direction: column; gap: 8px; }
      .lcmi-logs-bar {
        display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
        justify-content: space-between;
      }
      .lcmi-seg {
        display: inline-flex; border: var(--lcmi-line); border-radius: 999px;
        overflow: hidden; background: var(--dsw-alias-bg-layer-1);
      }
      .lcmi-seg > button {
        appearance: none; font: inherit; font-size: 11px; cursor: pointer;
        padding: 0 12px; min-height: 30px; border: 0;
        background: none; color: var(--dsw-alias-label-secondary);
      }
      .lcmi-seg > button[aria-pressed='true'] {
        background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
      }
      .lcmi-seg > button:disabled { opacity: .45; cursor: default; }
      .lcmi-seg > button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
      .lcmi-logs-list { display: flex; flex-direction: column; border-top: var(--lcmi-line); }
      .lcmi-log {
        display: flex; flex-direction: column; gap: 2px; padding: 6px 2px;
        border-bottom: var(--lcmi-line); min-width: 0;
      }
      .lcmi-log-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; min-width: 0; }
      .lcmi-log-time {
        font-size: 11px; color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums; white-space: nowrap;
      }
      .lcmi-log-level {
        font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: .03em;
        padding: 0 5px; border-radius: 3px; border: 1px solid var(--dsw-alias-border-l2);
        color: var(--dsw-alias-label-secondary);
      }
      .lcmi-log-level[data-level='error'] { color: var(--dsw-alias-state-error-primary); border-color: currentColor; }
      .lcmi-log-level[data-level='warn'] { color: var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-primary)); border-color: currentColor; }
      .lcmi-log-level[data-level='info'] { color: var(--dsw-alias-brand-primary); border-color: currentColor; }
      .lcmi-log-level[data-level='debug'] { color: var(--dsw-alias-label-secondary); }
      .lcmi-log-event {
        font-size: 11px; color: var(--dsw-alias-label-secondary);
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%;
      }
      .lcmi-log-session {
        font-size: 10px; color: var(--dsw-alias-label-secondary);
        border: 1px dashed var(--dsw-alias-border-l2); border-radius: 3px; padding: 0 4px;
        max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .lcmi-log-msg { font-size: 12px; overflow-wrap: anywhere; }
      /* A native disclosure: no JS, no focus trap, and it announces its own state. */
      .lcmi-log-details > summary {
        font-size: 11px; color: var(--dsw-alias-label-secondary); cursor: pointer;
        list-style: none;
      }
      .lcmi-log-details > summary::-webkit-details-marker { display: none; }
      .lcmi-log-details > summary::before { content: '▸ '; }
      .lcmi-log-details[open] > summary::before { content: '▾ '; }
      .lcmi-log-details > summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .lcmi-log-details > pre {
        margin: 4px 0 0; padding: 6px 8px; border-radius: var(--lcmi-radius-tile);
        background: var(--dsw-alias-bg-layer-2);
        white-space: pre-wrap; overflow-wrap: anywhere; overflow-x: auto;
      }
      .lcmi-logs-more { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .lcmi-logs-more .lcmi-note[data-tone='error'] { color: var(--dsw-alias-state-error-primary); }
      @media (max-width: 559px) {
        /* Same 44 px floor as the graph controls: a scope switch and a pager are
           thumb targets on a phone. */
        .lcmi-seg > button { min-height: 44px; padding: 0 16px; }
        .lcmi-logs-more .lcmi-btn { min-height: 44px; }
      }
    `;

    function Style() {
      return h('style', { 'data-plugin': PLUGIN }, CSS);
    }

    // ── charts ─────────────────────────────────────────────────────────────

    /**
     * Vertical bars over a labelled axis.
     *
     * Bars are drawn at a fixed viewBox and scaled by the container, so the chart
     * never reflows on resize. Values are printed above a bar only when it is tall
     * enough to hold the text.
     */
    function ColumnChart({ data, height = 96, color = SERIES[0], format = tok, ariaLabel }) {
      const max = Math.max(1, ...data.map((d) => d.value));
      const slot = 100 / Math.max(1, data.length);
      const barW = slot * 0.62;
      return h('div', null,
        h('svg', {
          viewBox: '0 0 100 ' + height,
          preserveAspectRatio: 'none',
          role: 'img',
          'aria-label': ariaLabel,
          style: { width: '100%', height: height + 'px', display: 'block' }
        },
          h('line', { x1: 0, y1: height - 14, x2: 100, y2: height - 14, stroke: 'var(--dsw-alias-border-l1)', strokeWidth: 0.5, vectorEffect: 'non-scaling-stroke' }),
          data.map((d, i) => {
            const barH = Math.max(d.value === 0 ? 0 : 1.5, ((height - 22) * d.value) / max);
            // `--lcmi-i` staggers the draw left to right: 15 ms per bar is fast
            // enough to feel like one motion and slow enough to see direction.
            return h('rect', {
              key: d.label + i,
              className: 'lcmi-anim-bar',
              // Capped like dsh-context (Math.min(i, 8)): past the eighth bar the
              // stagger would be a visible wait rather than a direction.
              style: { '--lcmi-i': Math.min(i, 8) },
              x: i * slot + (slot - barW) / 2,
              y: height - 14 - barH,
              width: barW,
              height: barH,
              rx: 0.8,
              fill: d.color ?? color,
              opacity: d.muted ? 0.45 : 1
            });
          })
        ),
        h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } },
          data.length <= 8
            ? data.map((d, i) => h('span', { key: i }, d.label))
            : [data[0]?.label, data[data.length - 1]?.label].filter(Boolean).map((label, i) => h('span', { key: i }, label))
        ),
        h('div', { className: 'lcmi-note', style: { marginTop: '4px' } }, 'max ' + format(max))
      );
    }

    /**
     * A line TREND over days, for values whose shape over time is the message.
     *
     * Days with NO data break the line (the segment is skipped) instead of being
     * drawn as zero — a missing sample is not a zero-reclaim day. Gaps of one day
     * read as a gap; longer gaps split the line so a resumed series is visible.
     */
    function TrendLine({ data, height = 96, color = SERIES[0], format = tok, ariaLabel }) {
      const values = data.map((d) => (d.value === null || d.value === undefined) ? null : Number(d.value));
      const known = values.filter((v) => v !== null);
      const max = Math.max(1, ...known);
      const slot = 100 / Math.max(1, data.length);
      const x = (i) => i * slot + slot / 2;
      const y = (v) => (height - 18) * (1 - v / max) + 4;
      const segments = [];
      let run = [];
      for (let i = 0; i < values.length; i++) {
        if (values[i] === null) { if (run.length > 1) segments.push(run); run = []; }
        else run.push([x(i), y(values[i])]);
      }
      if (run.length > 1) segments.push(run);
      return h('div', null,
        h('svg', {
          viewBox: '0 0 100 ' + height, preserveAspectRatio: 'none', role: 'img', 'aria-label': ariaLabel,
          style: { width: '100%', height: height + 'px', display: 'block' }
        },
          h('line', { x1: 0, y1: height - 14, x2: 100, y2: height - 14, stroke: 'var(--dsw-alias-border-l1)', strokeWidth: 0.5, vectorEffect: 'non-scaling-stroke' }),
          segments.map((seg, si) => h('polyline', {
            key: si, className: 'lcmi-anim-fade',
            points: seg.map((pt) => pt[0] + ',' + pt[1]).join(' '),
            fill: 'none', stroke: color, strokeWidth: 1.5, vectorEffect: 'non-scaling-stroke',
            strokeLinejoin: 'round', strokeLinecap: 'round'
          })),
          values.map((v, i) => v === null ? null : h('circle', {
            key: 'p' + i, cx: x(i), cy: y(v), r: 1.1, fill: color
          }))
        ),
        h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } },
          [data[0]?.label, data[data.length - 1]?.label].filter(Boolean).map((label, i) => h('span', { key: i }, label))
        ),
        h('div', { className: 'lcmi-note', style: { marginTop: '4px' } }, 'max ' + format(max))
      );
    }

    /**
     * A THRESHOLD-oriented bullet: one bar against its limit, not a category
     * comparison. The limit is drawn as a tick at 100% of the gauge; the fill is
     * the session's pressure share with the host's own state colour past it.
     */
    function Bullet({ label, share, ariaLabel, t }) {
      // A MISSING share is unknown pressure, not 0%: the tile shows the
      // unavailable marker and draws NO fill — a zero-width bar would read as a
      // real "nothing pending" measurement.
      const unknown = share === null || share === undefined;
      const clamped = unknown ? 0 : Math.min(1, Math.max(0, share));
      const over = !unknown && share >= 1;
      const warn = !unknown && share >= 0.9;
      return h('div', { className: 'lcmi-bullet', role: 'img', 'aria-label': ariaLabel },
        h('div', { className: 'lcmi-bullet-head' },
          h('span', { className: 'l' }, label),
          h('span', { className: 'n', 'data-unavailable': unknown ? 'true' : 'false', style: over ? { color: 'var(--dsw-alias-state-error-primary)' } : undefined },
            unknown ? t('pressureUnknown') : Math.round(share * 100) + '%')
        ),
        h('div', { className: 'lcmi-bullet-track' },
          unknown ? null : h('i', {
            className: 'lcmi-anim-stacked',
            style: { '--lcmi-i': 0, width: clamped * 100 + '%', background: over ? 'var(--dsw-alias-state-error-primary)' : warn ? SERIES[2] : SERIES[0] }
          }),
          // The threshold tick: where the engine triggers a sweep.
          h('b', { className: 'lcmi-bullet-tick', 'aria-hidden': true })
        )
      );
    }

    /**
     * A single COMPOSITION bar: parts of one whole, read left to right. Used for
     * saved-vs-kept where the ratio against the total IS the number; a donut spends
     * its area on a comparison this bar states in one line.
     */
    function CompositionBar({ parts, ariaLabel, format = tok }) {
      const total = Math.max(1, parts.reduce((sum, part) => sum + part.value, 0));
      return h('div', { role: 'img', 'aria-label': ariaLabel },
        h('div', { className: 'lcmi-comp' },
          parts.map((part, i) => h('i', {
            key: part.label, className: 'lcmi-anim-stacked',
            style: { '--lcmi-i': Math.min(i, 8), width: (100 * part.value) / total + '%', background: part.color }
          }))
        ),
        h('div', { className: 'lcmi-legend' },
          parts.map((part) => h('span', { key: part.label },
            h('i', { style: { background: part.color } }),
            part.label + ' ' + format(part.value) + ' (' + pct(part.value / total) + ')'
          ))
        )
      );
    }


    /** One stat tile. */
    function Stat({ label, value, note }) {
      return h('div', { className: 'lcmi-stat lcmi-anim-fade' },
        h('div', { className: 'k' }, label),
        h('div', { className: 'v' }, value),
        note === undefined ? null : h('div', { className: 'n' }, note)
      );
    }

    function Card({ title, children, note, className }) {
      const rootClass = className === undefined ? 'lcmi-card lcmi-anim-fade' : 'lcmi-card lcmi-anim-fade ' + className;
      return h('div', { className: rootClass },
        title === undefined ? null : h('h3', null, title),
        children,
        note === undefined ? null : h('div', { className: 'lcmi-note', style: { marginTop: '8px' } }, note)
      );
    }

    /**
     * A card whose body folds away behind its heading.
     *
     * Density is not deletion: a secondary block (sidecars, structure histograms)
     * stays one click away instead of pushing the primary readouts below the fold.
     * The open state is local, so a 5 s poll never re-opens what the reader closed.
     */
    function CollapseCard({ title, children, note, actions }) {
      const [open, setOpen] = useState(false);
      // The heading is a NATIVE button inside the h3: a div with role=button and no
      // tabindex is invisible to keyboard users, and Enter/Space would scroll the
      // panel instead of folding the card. The button carries aria-expanded and
      // aria-controls; the body region carries the matching id. The stylesheet
      // resets the button chrome so the heading still looks like a heading, and the
      // fold state moves to the HTML hidden attribute instead of the CSS selector.
      const bodyId = 'lcmi-collapse-body-' + String(title ?? '').replace(/\s+/gu, '-').toLowerCase();
      return h('div', { className: 'lcmi-card lcmi-collapse lcmi-anim-fade', 'data-open': open ? 'true' : 'false' },
        h('h3', null,
          h('button', {
            type: 'button', className: 'lcmi-collapse-btn',
            'aria-expanded': open ? 'true' : 'false',
            'aria-controls': bodyId,
            onClick: () => setOpen((prev) => !prev)
          },
            h('span', { className: 'tw', 'aria-hidden': true }, open ? '▾' : '▸'),
            title
          ),
          actions === undefined ? null : h('span', { className: 'lcmi-card-head-actions' }, actions)
        ),
        h('div', { id: bodyId, hidden: open ? undefined : true },
          children,
          note === undefined ? null : h('div', { className: 'lcmi-note', style: { marginTop: '8px' } }, note)
        )
      );
    }

    /**
     * A sortable column header.
     *
     * A `<button>` inside the `<th>` (a div with onClick would be invisible to
     * keyboard users, and the table has to be operable). `active` names the column
     * currently sorted and `dir` is its direction; every other header renders quiet.
     */
    function SortTh({ label, col, sort, onSort, numeric }) {
      const active = sort.col === col;
      // aria-sort lives on the TH (the WAI-ARIA table pattern), so a screen reader
      // announces the column's current order without focusing the button; the
      // direction glyph stays aria-hidden because aria-sort already says it.
      const ariaSort = active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
      return h('th', { ...(numeric === true ? { className: 'num' } : {}), 'aria-sort': ariaSort },
        h('button', {
          type: 'button', className: 'lcmi-sort',
          onClick: () => onSort(col),
          'aria-label': label
        },
          label,
          h('span', { className: 'dir', 'aria-hidden': true }, active ? (sort.dir === 'asc' ? '▲' : '▼') : '↕')
        )
      );
    }

    /**
     * Sort rows by one column; nulls always sink to the bottom.
     * @returns a new sorted array (the input is not mutated).
     */
    function sortRows(rows, col, dir, numeric) {
      const factor = dir === 'asc' ? 1 : -1;
      return rows.slice().sort((a, b) => {
        const va = a[col]; const vb = b[col];
        const na = va === null || va === undefined;
        const nb = vb === null || vb === undefined;
        if (na && nb) return 0;
        if (na) return 1;
        if (nb) return -1;
        // A string cell ('fallback') in a numeric column must not poison the sort
        // with a NaN comparator: fall back to keeping the current order.
        if (numeric) return ((Number(va) - Number(vb)) || 0) * factor;
        return String(va).localeCompare(String(vb)) * factor;
      });
    }

    /**
     * Billed-usage aggregation over checkpoint rows, with the endpoint's honest
     * gaps kept. `usage` lives on the persisted `compaction/summary` events but the
     * insight endpoint does not aggregate it, so every field here is UNKNOWN until
     * the endpoint exposes it — and the panel says so instead of guessing.
     * @param usageBySeq - a map of summary seq to the event's `usage` object.
     * @param rows - checkpoint rows this panel is about to show.
     * @returns `{ billed: number|null, input: number|null, output: number|null,
     *   cacheRead: number|null, rows: number }`; every token field is `null` when
     *   no matching row carried usage.
     */
    /**
     * The usage & wall-clock card body, fed by the endpoint's observability payload.
     *
     * Every value renders through the same rule: a real number shows, anything
     * missing shows "unavailable" through `data-unavailable` — no zero fills a gap.
     * `billed` is the four-field sum and appears only when the endpoint computed
     * it; `providerTotal` is labelled as the provider's OWN figure, never as a
     * billed total. Wall percentiles carry the endpoint-clock caveat in the note.
     */
    function UsagePanel({ obs, t, scopeNote }) {
      if (obs === null || obs === undefined) {
        return h('div', { className: 'lcmi-chips' },
          h('span', { className: 'lcmi-chip-static' },
            h('span', { className: 'k' }, t('obsBilled')),
            h('span', { className: 'v', 'data-unavailable': 'true' }, t('obsUsageShort'))
          ),
          h('span', { className: 'lcmi-chip-static' },
            h('span', { className: 'k' }, t('obsCost')),
            h('span', { className: 'v', 'data-unavailable': 'true' }, t('obsCostShort'))
          )
        );
      }
      const u = obs.usage ?? {};
      const wall = obs.wall ?? {};
      // Wall intervals arrive in SECONDS (the backend normalizes from millisecond
      // event timestamps). Show small values as milliseconds — a 4 ms commit is
      // invisible as "0.00 s" — and larger ones as seconds.
      const fmtSec = (s) => {
        if (s === null || s === undefined) return '—';
        if (Math.abs(s) < 0.1) return Math.round(s * 1000) + ' ms';
        return s >= 10 ? Math.round(s) + ' s' : s.toFixed(2) + ' s';
      };
      const chip = (label, value, title) => h('span', { className: 'lcmi-chip-static', title },
        h('span', { className: 'k' }, label),
        h('span', { className: 'v', 'data-unavailable': value === null || value === undefined ? 'true' : 'false' },
          value === null || value === undefined ? t('obsUnavailable') : String(value)
        )
      );
      const wallChip = (label, q) => chip(
        label,
        q?.p50 === null || q?.p50 === undefined ? null : fmtSec(q.p50) + ' / ' + fmtSec(q.p95),
        q?.samples ? String(q.samples) : undefined
      );
      // F2: the OBSERVED subtotal is the honest number the backend can give — the
      // sum of fields the provider actually reported. It is labelled as a subtotal,
      // never as the billed total; billed shows only when billedComplete says
      // every measured row carried all four fields.
      const observedTitle = t('obsObservedTitle');
      // cacheWrite coverage: with real observations and ZERO cacheWrite values,
      // the tile says the route never reported the field. The same claim is NOT
      // allowed from zero observations: completeness.rows===0 means nothing was
      // measured at all, so the note falls back to the general "no observations"
      // wording instead of asserting a provider capability from an empty sample.
      const cwFields = u.completeness?.fields ?? {};
      const cacheWriteNote = u.completeness?.rows > 0 && cwFields.cacheWrite === 0
        ? t('obsCacheWriteUnreported')
        : (u.completeness?.rows === 0 ? t('obsNoObservations') : undefined);
      return h(React.Fragment, null,
        h('div', { className: 'lcmi-chips' },
          chip(t('obsCoverage'), u.coverage === null || u.coverage === undefined ? null : pct(u.coverage)),
          chip(t('obsObserved'), u.observed === null || u.observed === undefined ? null : tok(u.observed), observedTitle),
          // Billed only when the backend says every measured row carried all four
          // fields; otherwise the tile stays unavailable rather than a smaller sum.
          chip(t('obsBilled'), u.billedComplete === true && u.billed !== null && u.billed !== undefined ? tok(u.billed) : null),
          chip(t('obsProviderTotal'), u.providerTotal === null || u.providerTotal === undefined ? null : tok(u.providerTotal)),
          chip(t('obsInput'), u.input === null || u.input === undefined ? null : tok(u.input)),
          chip(t('obsOutput'), u.output === null || u.output === undefined ? null : tok(u.output)),
          chip(t('obsCacheRead'), u.cacheRead === null || u.cacheRead === undefined ? null : tok(u.cacheRead)),
          chip(t('obsCacheWrite'), u.cacheWrite === null || u.cacheWrite === undefined ? null : tok(u.cacheWrite), cacheWriteNote),
          h('span', { className: 'lcmi-chip-static' },
            h('span', { className: 'k' }, t('obsCost')),
            h('span', { className: 'v', 'data-unavailable': 'true' }, t('obsCostShort'))
          )
        ),
        h('div', { className: 'lcmi-chips', style: { marginTop: '6px' } },
          wallChip(t('obsPrep'), wall.prep),
          wallChip(t('obsCommit'), wall.commit)
        ),
        h('div', { className: 'lcmi-note', style: { marginTop: '8px' } },
          t('obsUsageNote') + ' ' + t('obsDurationNote') + ' ' + (scopeNote ?? '') + ' ' + t('obsCostNote')
        )
      );
    }

    // ── data ───────────────────────────────────────────────────────────────

    /**
     * Poll one endpoint while a component is mounted.
     *
     * The interval is cleared on unmount and the in-flight request is abandoned via
     * its own signal, so closing the panel stops the work instead of leaving a
     * timer behind — the disposal rule this plugin's `ctx.effect` also follows.
     * @returns `{ data, error, loading, reload }`.
     */
    function useEndpoint(url, refreshMs = REFRESH_MS) {
      const [state, setState] = useState({ data: null, error: null, loading: true });
      const [nonce, setNonce] = useState(0);
      const reload = useCallback(() => setNonce((n) => n + 1), []);
      useEffect(() => {
        let live = true;
        const controller = new AbortController();
        const load = async () => {
          try {
            const response = await fetch(url, { credentials: 'same-origin', signal: controller.signal });
            if (!response.ok) {
              const detail = await response.json().catch(() => ({}));
              throw new Error(detail.error ?? 'HTTP ' + response.status);
            }
            const body = await response.json();
            if (live) setState({ data: body, error: null, loading: false });
          } catch (error) {
            if (!live || controller.signal.aborted) return;
            setState((prev) => ({ data: prev.data, error: String(error.message ?? error), loading: false }));
          }
        };
        load();
        // A form must not be re-read under the operator's cursor: the config panel
        // passes 0 and refreshes only after its own write.
        const timer = refreshMs > 0 ? setInterval(load, refreshMs) : null;
        return () => {
          live = false;
          controller.abort();
          if (timer !== null) clearInterval(timer);
        };
      }, [url, nonce, refreshMs]);
      return { ...state, reload };
    }

    // ── embeddings ─────────────────────────────────────────────────────────

    /**
     * Embedding coverage, per session and in total.
     *
     * The numbers are MEASURED, never inferred: the host walks each session's corpus
     * with the engine's own collector and checks every candidate's cache digest, so
     * "embedded" means a vector file exists for that exact text and model. A gap is
     * work not done — the cache cannot tell "never attempted" from "attempted and
     * failed", because a failure writes nothing — so the panel reports it as pending
     * rather than as a success rate it cannot compute.
     */
    function EmbeddingPanel({ data, t }) {
      const embedding = data.embedding;
      const cache = data.vectors ?? [];
      // The cache rows come from the vector directory listing, and a listing is not a
      // contract: a family written by an older shape can arrive without `bytes` or
      // `entries`. Summing those with a 0 initial value produced "NaN MB"; the total
      // is UNKNOWN instead, and the tile says so rather than inventing a figure.
      const sumField = (field) => {
        if (cache.length === 0) return 0;
        let total = 0;
        for (const family of cache) {
          const value = family[field];
          if (!Number.isFinite(value)) return null;
          total += value;
        }
        return total;
      };
      const bytes = sumField('bytes');
      const entries = sumField('entries');

      if (embedding === undefined || embedding.enabled === false) {
        return h('div', { className: 'lcmi-note' }, t('embedOff'));
      }

      const share = embedding.candidates === 0 ? null : embedding.embedded / embedding.candidates;
      // "measured / total" is only a ratio when both arrive; upstream can omit them.
      const measured = Number.isFinite(embedding.measured) && Number.isFinite(embedding.total) ? true : null;
      // `null · nulld` is a fabricated route string: print it only when both halves do.
      const route = embedding.model === null || embedding.model === undefined
        || embedding.dim === null || embedding.dim === undefined
        ? null
        : embedding.model + ' · ' + embedding.dim + 'd';
      // Weakest measured coverage first: those sessions have the most work left. An
      // UNMEASURED row is not 0 %, so it sorts to the bottom instead of posing as the
      // weakest session — the column then prints an em dash for it, not a figure.
      const rows = data.perSession
        .filter((row) => row.embedCandidates !== null && row.embedCandidates > 0)
        .sort((a, b) => (a.embedCoverage ?? 2) - (b.embedCoverage ?? 2))
        .slice(0, 10);

      return h(React.Fragment, null,
        h('div', { className: 'lcmi-grid' },
          h(Stat, { label: t('embedCandidates'), value: tok(embedding.candidates), note: t('embedCorpus') }),
          h(Stat, { label: t('embedEmbedded'), value: tok(embedding.embedded), note: share === null ? '—' : pct(share) }),
          h(Stat, { label: t('embedPending'), value: tok(embedding.pending), note: t('embedWork') }),
          h(Stat, {
            label: t('embedCache'),
            value: tok(entries),
            // Both halves come from the same listing: if either is missing the pair is
            // unknown, and a byte count derived from a missing field is not a byte count.
            note: bytes === null || entries === null ? t('obsUnavailable') : (bytes / 1048576).toFixed(1) + ' MB'
          }),
          h(Stat, {
            label: t('embedMeasured'),
            value: measured === null ? '—' : embedding.measured + '/' + embedding.total,
            note: measured === null
              ? t('obsUnavailable')
              : (embedding.measured < embedding.total ? t('embedMeasuring') : t('embedComplete'))
          })
        ),
        // A null share is an unmeasured corpus, not an empty one: the bar goes dashed
        // and carries no fill at all, because a zero-width fill still reads as "0 %".
        h('div', {
          className: 'lcmi-embedbar',
          'data-unknown': share === null ? 'true' : 'false',
          role: 'img',
          'aria-label': t('embedCoverage') + ' ' + (share === null ? t('obsUnavailable') : pct(share)),
          title: share === null ? t('obsUnavailable') : pct(share)
        },
          share === null
            ? null
            : h('div', { className: 'lcmi-embedbar-fill lcmi-anim-stacked', style: { width: share * 100 + '%' } })
        ),
        h('div', { className: 'lcmi-legend' },
          h('span', null, h('i', { style: { background: SERIES[1] } }), t('embedEmbedded') + ' ' + tok(embedding.embedded)),
          h('span', null, h('i', { style: { background: 'var(--dsw-alias-bg-layer-2)' } }), t('embedPending') + ' ' + tok(embedding.pending)),
          h('span', { className: 'lcmi-mono' }, route === null ? t('obsUnavailable') : route)
        ),
        rows.length === 0
          ? null
          : h(React.Fragment, null,
              // A labelled section, because the table answers a different question from
              // the tiles above it: which sessions carry the remaining work.
              h('div', { className: 'lcmi-section' }, t('embedWeakest')),
              h('div', { className: 'lcmi-table-scroll' },
                h('table', { className: 'lcmi-table', style: { marginTop: '2px' } },
                  h('thead', null, h('tr', null,
                    h('th', null, t('colSession')),
                    h('th', { className: 'num' }, t('embedCandidates')),
                    h('th', { className: 'num' }, t('embedEmbedded')),
                    h('th', { className: 'num' }, t('embedCoverage'))
                  )),
                  h('tbody', null, rows.map((row) => h('tr', { key: row.id },
                    h('td', { className: 'lcmi-session', title: row.title ?? row.id }, row.title ?? row.id.replace(/^session-/u, '').slice(0, 10)),
                    h('td', { className: 'num' }, tok(row.embedCandidates)),
                    h('td', { className: 'num' }, tok(row.embedEmbedded)),
                    h('td', { className: 'num' },
                      row.embedCoverage === null
                        ? '—'
                        : h('span', { className: 'lcmi-covcell' },
                            // The bar is a second encoding of the same number, so a row's
                            // gap is visible before the percentage is read.
                            h('span', { className: 'lcmi-bar' },
                              h('i', { style: { width: row.embedCoverage * 100 + '%' } })
                            ),
                            h('span', null, pct(row.embedCoverage))
                          )
                    )
                  )))
                )
              )
            )
      );
    }

    /**
     * The session's embedding state, as the first thing the tab shows.
     *
     * One headline figure (coverage) with the three counts beside it, because those
     * are the four facts a corpus's embedding state is made of and they are the same
     * measurement at two levels — the ratio leads, the counts qualify it. An
     * unmeasured corpus (no candidate text, so no ratio to compute) prints an em dash
     * and a dashed, unfilled bar: "nothing to embed yet" must never read as 0 %.
     * @param embedding - the session payload's `embedding` object.
     * @param vectorModel - the route's model, or null when the vector layer is off.
     * @param vectorDim - its dimension, or null.
     * @returns the summary element tree.
     */
    function EmbeddingSummary({ embedding, vectorModel, vectorDim, t }) {
      const share = embedding.coverage;
      const unknown = share === null || share === undefined;
      // The route is printed only when BOTH halves arrived: "null · nulld" is a
      // fabricated string, and a missing dimension is not a dimension of zero.
      const route = vectorModel === null || vectorModel === undefined
        || vectorDim === null || vectorDim === undefined
        ? null
        : vectorModel + ' · ' + vectorDim + 'd';
      const kpi = (label, value) => h('span', { className: 'lcmi-kpi' },
        h('span', { className: 'k' }, label),
        h('span', { className: 'v' }, value)
      );
      return h('div', { className: 'lcmi-embed-strip' },
        h('div', { className: 'lcmi-embed-lead' },
          h('div', null,
            h('div', { className: 'k' }, t('embedCoverage')),
            h('div', { className: 'v', 'data-unavailable': unknown ? 'true' : 'false' }, unknown ? '—' : pct(share))
          ),
          h('div', { className: 'lcmi-embed-kpis' },
            kpi(t('embedCandidates'), tok(embedding.candidates)),
            kpi(t('embedEmbedded'), tok(embedding.embedded)),
            kpi(t('embedPending'), tok(embedding.pending))
          )
        ),
        h('div', {
          className: 'lcmi-embedbar',
          'data-unknown': unknown ? 'true' : 'false',
          role: 'img',
          'aria-label': t('embedCoverage') + ' ' + (unknown ? t('obsUnavailable') : pct(share)),
          title: unknown ? t('obsUnavailable') : pct(share)
        },
          unknown
            ? null
            : h('div', { className: 'lcmi-embedbar-fill lcmi-anim-stacked', style: { width: share * 100 + '%' } })
        ),
        h('div', { className: 'lcmi-legend' },
          h('span', null, t('embedEmbedded') + ' ' + tok(embedding.embedded)),
          h('span', null, t('embedPending') + ' ' + tok(embedding.pending)),
          h('span', { className: 'lcmi-mono' }, route === null ? t('obsUnavailable') : route)
        )
      );
    }

    // ── the node graph ─────────────────────────────────────────────────────
    //
    // A NODE-LINK DIAGRAM, not an indented list. The checkpoint DAG is a graph: one
    // condensation absorbs up to `fanin` siblings, so a linear list hides the very
    // thing worth seeing — how many leaves each rollup swallowed and how deep the
    // chain runs. Nodes are laid out by depth on X and by leaf order on Y, edges are
    // drawn as curves so a merge reads as a merge.

    /** Node box geometry, in viewBox units. */
    // Wide enough for the numbers a checkpoint actually has: a 118 x 26 box could only
    // fit "seq / depth / span", which is why the drawing read as decoration. The extra
    // 14 px of width and 14 px of height buy a timestamp and a raw-message count on
    // every node, and the bar still shows the compression underneath them.
    const NODE = { w: 168, h: 52, gapX: 46, gapY: 10, padX: 8, padY: 8, r: 5 };

    /**
     * Lay a tree out: depth on X, leaf order on Y.
     *
     * A row is assigned only to LEAVES; a parent is centred on its children, which is
     * what makes a merge visually obvious. Doing it the other way (a row per node)
     * would leave gaps wherever a parent has several children.
     * @param roots - tree roots from the session report.
     * @returns `{ nodes, edges, width, height, rows }`.
     */
    function layoutGraph(roots) {
      const nodes = [];
      const edges = [];
      let row = 0;

      const place = (node, depth) => {
        const children = node.children ?? [];
        const childRows = [];
        for (const child of children) childRows.push(place(child, depth + 1));
        const y = childRows.length === 0
          ? row++
          : (childRows[0] + childRows[childRows.length - 1]) / 2;
        // `depth` here is the LAYOUT column: distance from a root, 0-based, and it only
        // decides where the box is drawn. The engine's own compression level (1 for a
        // leaf, 2 for a rollup of leaves, …) is a different number and MUST NOT be
        // overwritten — printing "d0" while the depth histogram says d1 read as a bug.
        // It travels as `compressionDepth`, and every label that means "how deep" uses
        // that, never the column.
        const placed = {
          ...node,
          depth,
          row: y,
          inWindow: depth === 0,
          compressionDepth: typeof node.depth === 'number' ? node.depth : null,
          parent: undefined
        };
        nodes.push(placed);
        for (const child of children) {
          const linked = nodes.find((candidate) => candidate.seq === child.seq);
          edges.push({ from: placed, to: linked });
          linked.parent = placed;
        }
        return y;
      };

      for (const root of roots) place(root, 0);

      const maxDepth = nodes.reduce((max, node) => Math.max(max, node.depth), 0);
      const width = (maxDepth + 1) * (NODE.w + NODE.gapX) - NODE.gapX + NODE.padX * 2;
      const height = Math.max(1, row) * (NODE.h + NODE.gapY) - NODE.gapY + NODE.padY * 2;
      return { nodes, edges, width, height, rows: row };
    }

    /**
     * What a checkpoint IS, structurally.
     *
     * A checkpoint that absorbed no earlier CHECKPOINT is a raw leaf: everything it
     * folded was a raw message. One that absorbed checkpoints is a rollup. The
     * distinction is not decoration — it is the difference between "the engine
     * compressed 24 messages here" and "the engine compressed three summaries here".
     * @param node - a laid-out node.
     * @returns the dictionary key naming the kind.
     */
    function nodeKindKey(node) {
      return (node.children?.length ?? 0) === 0 ? 'rawLeaf' : 'rollupNode';
    }

    function isHandoffNode(node) {
      return node?.handoff === true || node?.form === 'handoff';
    }

    /**
     * The engine's compression level, spelled out.
     * @param node - a laid-out node.
     * @returns `压缩层级 2` (zh) / `compression layer 2` (en), or an em dash when the
     *   report did not carry one.
     */
    function layerText(node, t) {
      // "not reported" is not layer zero: an em dash would read as a number that happens
      // to be missing, and the panel has a word for this ("unavailable").
      return node.compressionDepth === null || node.compressionDepth === undefined
        ? t('obsUnavailable')
        : t('layerPrefix') + ' ' + node.compressionDepth + t('layerSuffix');
    }

    /**
     * The numbers a checkpoint carries, each one LABELLED.
     *
     * `span` is what the checkpoint replaced (engine-recorded), `kept` is the summary's
     * size and is an ESTIMATE (chars / 3.9) — printing them bare, or calling the
     * difference "current usage", is the mistake this function exists to prevent.
     * `rawMessages` counts the raw entries THIS checkpoint absorbed directly; it is not
     * a count of everything its ancestors swallowed.
     * @param node - a laid-out node.
     * @returns `[{ key, text }]` in reading order.
     */
    function nodeFacts(node, t) {
      // The KIND is not in this list: every caller already renders it as a tag beside
      // the seq, and printing it twice in one card reads as two different facts.
      const facts = [
        { key: 'layer', text: layerText(node, t) },
        { key: 'raw', text: t('absorbedRaw') + ' ' + (node.rawMessages ?? 0) },
        // Both figures are TOKENS and the second is an ESTIMATE: printing "48k → 1.2k"
        // bare let a reader take them for bytes, or for what the session occupies now.
        // The estimate label IS the word "kept" ("保留（估算）"), so it replaces it rather
        // than following it — "保留 2.3k 保留（估算）" said kept twice.
        {
          key: 'size',
          text: t('sourceSpan') + ' ' + tok(node.handoffMeta?.sourceTokens ?? node.span) + ' ' + t('colTokens')
            + ' → ' + t('keptEst') + ' ' + tok(node.handoffMeta?.summaryTokens ?? node.kept) + ' ' + t('colTokens')
        },
        { key: 'children', text: String(node.children?.length ?? 0) + ' ' + t('children') }
      ];
      if (isHandoffNode(node)) {
        const meta = node.handoffMeta ?? {};
        const span = meta.startSeq != null && meta.endSeq != null
          ? 'seq ' + meta.startSeq + '–' + meta.endSeq : null;
        facts.unshift({ key: 'handoff-boundary', text: t('windowBoundary') });
        facts.splice(1, 0, { key: 'handoff-status', text: t('handoff') + ' · ' + (meta.status ?? 'committed') });
        if (span) facts.splice(2, 0, { key: 'handoff-span', text: span });
      }
      return facts;
    }

    /** How many node cards one mobile page holds: enough to compare, few enough to page. */
    const MOBILE_PAGE = 4;

    /** Mini-map geometry, in viewBox units: band columns on a FIXED 64-unit height, so
        band widths and the touch target stay constant whatever the tree holds. */
    const MINI = { w: 100, h: 64, pad: 6, minBand: 4, bandW: 6 };

    /**
     * Group laid-out nodes by depth, for the narrow-viewport pager.
     *
     * The order inside a depth is by seq — the order the engine wrote them, which is
     * also what the desktop column shows top to bottom — so moving between the two
     * trees never rearranges the subject the reader is looking at.
     * @param nodes - laid-out nodes from {@link layoutGraph}.
     * @returns `[{ depth, nodes }]`, shallowest first; every depth that has a node.
     */
    function depthGroups(nodes) {
      const byDepth = new Map();
      for (const node of nodes) {
        const bucket = byDepth.get(node.depth);
        if (bucket === undefined) byDepth.set(node.depth, [node]);
        else bucket.push(node);
      }
      return [...byDepth.keys()]
        .sort((a, b) => a - b)
        .map((depth) => ({
          depth,
          nodes: byDepth.get(depth).slice().sort((a, b) => a.seq - b.seq)
        }));
    }

    /**
     * One checkpoint node.
     *
     * The bar inside the box is the compression of that node — span on the track, kept
     * on the fill — so a rollup that barely shrank anything is visible without
     * reading the numbers.
     */
    function GraphNode({ node, x, y, selected, onSelect, t }) {
      const ratio = node.kept === 0 ? 1 : Math.min(1, node.kept / Math.max(1, node.span));
      // The exact instant, spelled out for the tooltip: the box has room for the clock,
      // not for the zone, and a reader who needs to match a host log gets the ISO there.
      const instant = typeof node.at === 'number' && Number.isFinite(node.at)
        ? new Date(node.at).toISOString()
        : null;
      // The state is spelled out for assistive tech as well as drawn: dimming alone
      // would carry it for sighted readers only.
      const state = node.inWindow ? ' is-in-window' : ' is-absorbed';
      return h('g', {
        transform: 'translate(' + x + ',' + y + ')',
         className: 'lcmi-gnode' + (selected ? ' is-selected' : '') + state + (isHandoffNode(node) ? ' is-handoff' : ''),
        role: 'button',
        tabIndex: 0,
        'aria-label': 'seq ' + node.seq + ', ' + layerText(node, t) + ', ' + t(nodeKindKey(node)) + ', '
          + t(node.inWindow ? 'inWindow' : 'absorbed'),
        onClick: () => onSelect(node.seq),
        onKeyDown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onSelect(node.seq);
          }
        }
      },
        // A left edge only the in-window nodes carry. A dash pattern is already the
        // degraded marker here, and opacity alone is easy to miss at this box size.
        node.inWindow
          ? h('rect', { className: 'lcmi-gnode-mark', x: 0, y: 4, width: 2.5, height: NODE.h - 8, rx: 1.25 })
          : null,
        h('rect', {
          className: 'lcmi-gnode-box',
          width: NODE.w, height: NODE.h, rx: NODE.r, ry: NODE.r,
          'data-fallback': node.fallback ? 'true' : 'false'
        }),
        instant === null
          ? null
          : h('title', null,
              'seq ' + node.seq + ' · ' + instant + ' · ' + layerText(node, t) + ' · '
              + t(nodeKindKey(node)) + ' · ' + t('absorbedRaw') + ' ' + (node.rawMessages ?? 0) + ' · '
              + t('sourceSpan') + ' ' + node.span + ' → ' + t('keptEst') + ' ' + node.kept),
        h('text', { className: 'lcmi-gnode-seq', x: 7, y: 13 }, 'seq ' + node.seq),
        // The clock is what a reader looks for when correlating two checkpoints; a
        // missing stamp prints an em dash rather than a plausible-looking zero.
        h('text', { className: 'lcmi-gnode-meta', x: NODE.w - 7, y: 13, textAnchor: 'end' },
          localStamp(node.at)),
        // Row 2 names the SEMANTICS: the engine's compression level and whether this is
        // a raw leaf or a rollup. Row 1 used to say "d0" here, which was the layout
        // column and read as a compression level of zero.
        h('text', { className: 'lcmi-gnode-meta', x: 7, y: 27 },
          (isHandoffNode(node) ? t('handoff') + ' · ' + t('windowBoundary') : layerText(node, t) + ' · ' + t(nodeKindKey(node)))),
        // Row 3 labels BOTH numbers: source (engine-recorded, in tokens) and kept (an
        // estimate, hence the ≈). "48k → 1.2k" alone read as bytes or as current usage.
        h('text', { className: 'lcmi-gnode-meta', x: 7, y: 41 },
           (isHandoffNode(node) ? t('windowBoundary') + ' · ' : t('sourceSpan') + ' ') + tok(node.span) + ' ' + t('tokShort')
            + ' → ≈' + tok(node.kept) + ' ' + t('tokShort')),
        h('rect', { className: 'lcmi-gnode-track', x: 7, y: 46, width: NODE.w - 14, height: 3, rx: 1.5 }),
        h('rect', {
          className: 'lcmi-gnode-fill', x: 7, y: 46, width: (NODE.w - 14) * ratio, height: 3, rx: 1.5
        })
      );
    }

    /**
     * A node's numbers, shared by the desktop detail row and the mobile card body.
     *
     * Every value is labelled with what it MEANS: the compression level (not the layout
     * column), the structural kind, how many raw messages this node absorbed directly,
     * and source -> kept with kept marked as an estimate.
     */
    function NodeFacts({ node, t }) {
      return h('div', { className: 'lcmi-gdetail-row' },
        nodeFacts(node, t).map((fact) => h('span', { key: fact.key }, fact.text))
      );
    }

    /**
     * One checkpoint as a card, for a DAG that has nothing to link.
     *
     * A tree whose every checkpoint is a root has ONE depth, so the node-link layout
     * spends its width on an x axis with a single column and leaves the rest of the card
     * empty — measured on the real GUI: 134 px of drawing inside a 1024 px frame. A card
     * says the same structure without the void, and it has room for the numbers the
     * drawing could not fit: what it absorbed, what it kept, and when.
     *
     * A <button>, so the card is the control: keyboard operable, and its selection state
     * is announced through aria-pressed instead of being only a border colour.
     */
    function GraphFlatCard({ node, selected, onSelect, t }) {
      const ratio = node.kept === 0 ? 1 : Math.min(1, node.kept / Math.max(1, node.span));
      return h('button', {
        type: 'button',
        className: 'lcmi-gflat-card' + (selected ? ' is-selected' : '') + (isHandoffNode(node) ? ' is-handoff' : ''),
        'aria-pressed': selected ? 'true' : 'false',
        'aria-label': 'seq ' + node.seq + ', ' + layerText(node, t) + ', ' + t(nodeKindKey(node)) + ', '
          + t(node.inWindow ? 'inWindow' : 'absorbed') + ', '
          + t('absorbedRaw') + ' ' + (node.rawMessages ?? 0),
        onClick: () => onSelect(node.seq)
      },
        h('span', { className: 'lcmi-gflat-head' },
          h('span', { className: 'lcmi-gcard-seq' }, 'seq ' + node.seq),
          isHandoffNode(node) ? h('span', { className: 'lcmi-gtag', 'data-kind': 'handoff' }, t('handoff')) : null,
          // The KIND is structural, so it leads: a raw leaf and a rollup are different
          // events even when their token numbers look alike.
          h('span', { className: 'lcmi-gtag', 'data-kind': nodeKindKey(node) }, t(nodeKindKey(node))),
          h('span', { className: 'lcmi-gtag', 'data-state': node.inWindow ? 'window' : 'absorbed' },
            t(node.inWindow ? 'inWindow' : 'absorbed')),
          node.fallback ? h('span', { className: 'lcmi-gtag', 'data-state': 'fallback' }, t('fallback')) : null,
          h('span', { className: 'lcmi-gflat-when', title: typeof node.at === 'number' ? new Date(node.at).toISOString() : undefined },
            localStamp(node.at))
        ),
        h('span', { className: 'lcmi-gflat-facts' },
          nodeFacts(node, t).map((fact) => h('span', { key: fact.key }, fact.text))
        ),
        h('span', { className: 'lcmi-gflat-track' },
          h('span', { className: 'lcmi-gflat-fill', style: { width: ratio * 100 + '%' } })
        )
      );
    }

    /** The flat fallback: every checkpoint as a card, in a grid that fills the card. */
    function GraphFlatCards({ nodes, selected, onSelect, t }) {
      return h('div', { className: 'lcmi-gflat' },
        nodes.map((node) => h(GraphFlatCard, {
          key: node.seq,
          node,
          selected: selected === node.seq,
          onSelect,
          t
        }))
      );
    }

    /** The selected node's numbers, because a box has no room for them. Desktop-only. */
    function GraphDetail({ node, t, onClose }) {
      if (node === undefined) return null;
      return h('div', { className: 'lcmi-gdetail' },
        h('div', { className: 'lcmi-gdetail-row' },
          h('b', null, 'seq ' + node.seq),
          h('span', { className: 'lcmi-gtag', 'data-kind': nodeKindKey(node) }, t(nodeKindKey(node))),
          h('span', null, t(node.inWindow ? 'inWindow' : 'absorbed')),
          h(NodeFacts, { node, t }),
          node.fallback ? h('span', { className: 'lcmi-gdetail-warn' }, t('fallback')) : null
        ),
        h('button', { type: 'button', className: 'lcmi-close', onClick: onClose, 'aria-label': t('close') }, '×')
      );
    }

    /** Previous/next over the current sibling window; the count is announced, not just drawn. */
    function GraphPager({ page, pages, onPage, t }) {
      return h('div', { className: 'lcmi-gpage' },
        h('button', {
          type: 'button', className: 'lcmi-gpage-btn',
          disabled: page <= 0,
          'aria-label': t('graphPrev'),
          onClick: () => onPage(page - 1)
        }, '‹'),
        h('span', { role: 'status', 'aria-live': 'polite' }, (page + 1) + ' / ' + pages),
        h('button', {
          type: 'button', className: 'lcmi-gpage-btn',
          disabled: page >= pages - 1,
          'aria-label': t('graphNext'),
          onClick: () => onPage(page + 1)
        }, '›')
      );
    }

    /**
     * The forest bar: one chip per REAL root of the checkpoint DAG.
     *
     * A session's compaction forest is usually one tree, but an isolated checkpoint
     * (nothing absorbed, nothing absorbing it) is its own root, and several roots are
     * normal. Without this bar the newest-root default focus makes every OTHER root
     * and its whole descent unreachable. The chip carries the root's seq and the size
     * of its descent (itself included), so a reader can tell a lone checkpoint from a
     * big tree before tapping. Roots beyond a page get the same pager as siblings.
     */
    function GraphRootBar({ roots, activeRootSeq, onPick, t }) {
      const pages = Math.max(1, Math.ceil(roots.length / MOBILE_PAGE));
      // The bar OPENS on the page holding the focus's own root, and follows the focus
      // when it moves to a root on another page — the ACTIVE chip is always visible;
      // the reader's own paging still wins until the focus changes again.
      const activeIndex = roots.findIndex((root) => root.seq === activeRootSeq);
      const activePage = activeIndex === -1 ? 0 : Math.floor(activeIndex / MOBILE_PAGE);
      const [page, setPage] = useState(activePage);
      const [lastFocusRoot, setLastFocusRoot] = useState(activeRootSeq);
      if (lastFocusRoot !== activeRootSeq) {
        setLastFocusRoot(activeRootSeq);
        setPage(activePage);
      }
      const safePage = Math.min(Math.max(0, page), pages - 1);
      const window = roots.slice(safePage * MOBILE_PAGE, safePage * MOBILE_PAGE + MOBILE_PAGE);
      return h('div', { className: 'lcmi-groots' },
        h('div', { className: 'lcmi-groots-row', role: 'group', 'aria-label': t('rootSwitch') },
          window.map((root) => {
            const active = root.seq === activeRootSeq;
            return h('button', {
              key: root.seq,
              type: 'button',
              className: 'lcmi-groot' + (active ? ' is-active' : ''),
              'aria-pressed': active ? 'true' : 'false',
              onClick: () => onPick(root.seq)
            },
              h('span', { className: 'lcmi-gcard-seq' }, 'seq ' + root.seq),
              isHandoffNode(root) ? h('span', { className: 'lcmi-gtag', 'data-kind': 'handoff' }, t('handoff')) : null,
              h('b', null, String(root.descendants))
            );
          })
        ),
        pages > 1 ? h(GraphPager, {
          page: safePage,
          pages,
          onPage: setPage,
          t
        }) : null
      );
    }

    /** Previous/next over the current sibling window; the count is announced, not just drawn. */

    /**
     * One checkpoint as a compact card in the mobile subtree.
     *
     * The card IS the control (native button, aria-expanded): its body carries the same
     * labelled facts the desktop detail prints, so a phone reader never gets a smaller
     * vocabulary than a desktop one.
     */
    function GraphSubtreeNode({ node, selected, expanded, onSelect, t }) {
      const detailId = 'lcmi-subtree-detail-' + node.seq;
       return h('div', { className: 'lcmi-gcard' + (selected ? ' is-selected' : '') + (isHandoffNode(node) ? ' is-handoff' : ''), 'data-selected': selected ? 'true' : 'false' },
        h('button', {
          type: 'button',
          className: 'lcmi-gcard-head',
          'aria-expanded': expanded ? 'true' : 'false',
          'aria-controls': detailId,
          'aria-label': 'seq ' + node.seq + ', ' + layerText(node, t) + ', ' + t(nodeKindKey(node)) + ', '
            + t(node.inWindow ? 'inWindow' : 'absorbed'),
          onClick: () => onSelect(node.seq)
        },
          h('span', { className: 'lcmi-gcard-seq' }, 'seq ' + node.seq),
          isHandoffNode(node) ? h('span', { className: 'lcmi-gtag', 'data-kind': 'handoff' }, t('handoff')) : null,
          h('span', { className: 'lcmi-gtag', 'data-kind': nodeKindKey(node) }, t(nodeKindKey(node))),
          h('span', { className: 'lcmi-gtag', 'data-state': node.inWindow ? 'window' : 'absorbed' },
            t(node.inWindow ? 'inWindow' : 'absorbed')),
          node.fallback ? h('span', { className: 'lcmi-gtag', 'data-state': 'fallback' }, t('fallback')) : null,
          h('span', { className: 'lcmi-gcard-meta' },
            t('sourceSpan') + ' ' + tok(node.span) + ' → ' + tok(node.kept))
        ),
        h('div', { id: detailId, className: 'lcmi-gcard-body', hidden: expanded ? undefined : true },
          h(NodeFacts, { node, t })
        )
      );
    }

    /**
     * The real parent chain above the focus, newest ancestor first.
     *
     * Every crumb is a real DAG edge (each step is parent->child in the engine tree),
     * and tapping one re-focuses there: the path back up the tree is always one tap
     * per level, never a re-draw of the whole DAG.
     */
    function GraphParentPath({ ancestors, focus, onSelect, t }) {
      if (ancestors.length === 0) return null;
      return h('nav', { className: 'lcmi-gpath', 'aria-label': t('parentPath') },
        ancestors.map((node) => h('button', {
          key: node.seq,
          type: 'button',
          className: 'lcmi-gpath-crumb',
          onClick: () => onSelect(node.seq),
          'aria-label': 'seq ' + node.seq + ', ' + layerText(node, t)
        },
          h('span', { className: 'lcmi-gcard-seq' }, 'seq ' + node.seq),
          h('span', { className: 'lcmi-gcard-meta' }, layerText(node, t))
        ))
      );
    }

    /**
     * The mobile main structure: the REAL checkpoint DAG around one focus node.
     *
     * A phone cannot lay out a 347-node DAG at labelled-card size — but it never has to:
     * the subtree view shows the focus card, its real parent above, and its real direct
     * children below, every edge drawn between two named seqs that the engine recorded
     * (shadowedSeqs). Siblings page when they exceed MOBILE_PAGE; nothing shrinks.
     * Depth labels are the ENGINE's compression level, never a layout column.
     */
    function GraphMobileSubtree({ focus, parent, ancestors, children, childPage, childPages, onFocus, onChildPage, expanded, onToggleExpand, t }) {
      return h('div', { className: 'lcmi-subtree' },
        h(GraphParentPath, { ancestors, focus, onSelect: onFocus, t }),
        parent === undefined ? null : h('div', { className: 'lcmi-subtree-parent' },
          h(GraphSubtreeNode, { node: parent, selected: false, expanded: false, onSelect: onFocus, t })),
        h('div', { className: 'lcmi-subtree-link', 'aria-hidden': 'true' },
          h('svg', { viewBox: '0 0 12 14', preserveAspectRatio: 'xMidYMid meet', focusable: 'false' },
            h('path', { className: 'lcmi-subtree-edge', d: 'M6,0 L6,14' }))),
        h(GraphSubtreeNode, { node: focus, selected: true, expanded, onSelect: onToggleExpand, t }),
        children.length > 0 ? h('div', { className: 'lcmi-subtree-kids-label' },
          t('children') + ' ' + (children.length > 0 ? '' : '') + focus.children.length) : null,
        h('div', { className: 'lcmi-subtree-kids' },
          h('div', { className: 'lcmi-subtree-link', 'aria-hidden': 'true' },
            h('svg', { viewBox: '0 0 12 14', preserveAspectRatio: 'xMidYMid meet', focusable: 'false' },
              h('path', { className: 'lcmi-subtree-edge', d: 'M6,0 L6,14' }))),
          children.map((child) => h('div', { key: child.seq, className: 'lcmi-subtree-kid' },
            h('div', { className: 'lcmi-subtree-link', 'aria-hidden': 'true' },
              h('svg', { viewBox: '0 0 12 14', preserveAspectRatio: 'xMidYMid meet', focusable: 'false' },
                h('path', { className: 'lcmi-subtree-edge', d: 'M6,0 C6,7 6,7 6,14' }))),
            h(GraphSubtreeNode, { node: child, selected: false, expanded: false, onSelect: onFocus, t })
          ))
        ),
        childPages > 1 ? h(GraphPager, {
          page: childPage,
          pages: childPages,
          onPage: onChildPage,
          t
        }) : null
      );
    }

    function ContextGraph({ data, t }) {
      const report = data.report;
      const roots = report.tree?.roots ?? [];
      // Desktop keeps its node-link drawing with a plain selection; the narrow
      // viewport's whole state is WHICH node the subtree is drawn around and which
      // sibling window of its children is open. All of it lives above the 5 s poll, so
      // a repaint never moves the reader; the SessionView key resets them per session.
      const [selected, setSelected] = useState(null);
      const [focusSeq, setFocusSeq] = useState(null);
      const [childPage, setChildPage] = useState(0);
      // The focus card carries its own facts inline; a separate detail row is redundant.
      const [expanded, setExpanded] = useState(true);
      const layout = useMemo(() => layoutGraph(roots), [roots]);
      // seq -> node for O(1) focus/parent lookups, rebuilt only with the tree itself.
      const bySeq = useMemo(() => {
        const map = new Map();
        for (const node of layout.nodes) map.set(node.seq, node);
        return map;
      }, [layout]);

      if (roots.length === 0) {
        return h('div', { className: 'lcmi-note' }, t('emptySession'));
      }

      const xOf = (depth) => NODE.padX + depth * (NODE.w + NODE.gapX);
      const yOf = (row) => NODE.padY + row * (NODE.h + NODE.gapY);
      const onSelect = (seq) => setSelected((prev) => (prev === seq ? null : seq));

      // No edges = one depth = no structure for a node-link drawing to show.
      const flatDesk = layout.edges.length === 0;

      // ── mobile subtree state, clamped rather than trusted ─────────────────
      // Default focus: the NEWEST checkpoint (max seq) — the reader's most recent
      // compaction. A poll adding nodes keeps the chosen focus pinned; a focus that
      // vanished (prune) falls back to the newest node instead of blanking.
      const newest = layout.nodes.reduce((latest, node) => (node.seq > latest.seq ? node : latest), layout.nodes[0]);
      const focus = (focusSeq !== null && bySeq.get(focusSeq) !== undefined) ? bySeq.get(focusSeq) : newest;
      const parent = focus.parent ?? undefined;
      const ancestors = [];
      for (let walker = parent; walker !== undefined; walker = walker.parent) {
        ancestors.push(walker);
        if (ancestors.length > 32) break; // depth guard; the engine tree is shallow anyway
      }
      // The FOREST: every real root, oldest first, with the size of its descent. The
      // active root is the one the focus actually descends from — walking up the parent
      // chain lands on it; the chain NEVER crosses roots because each node's parent is
      // the engine-recorded one, so a crumb cannot fabricate a cross-root edge.
      const rootList = roots.slice().sort((a, b) => a.seq - b.seq);
      const rootOf = (node) => {
        let walker = node;
        while (walker.parent !== undefined) walker = walker.parent;
        return walker;
      };
      const activeRoot = rootOf(focus);
      const countDescendants = (node) => {
        let total = 1;
        for (const child of node.children ?? []) total += countDescendants(child);
        return total;
      };
      const rootChips = rootList.map((root) => ({ seq: root.seq, descendants: countDescendants(root) }));
      const children = (focus.children ?? []).slice().sort((a, b) => a.seq - b.seq);
      const childPages = Math.max(1, Math.ceil(children.length / MOBILE_PAGE));
      const safeChildPage = Math.min(Math.max(0, childPage), childPages - 1);
      const childWindow = children.slice(safeChildPage * MOBILE_PAGE, safeChildPage * MOBILE_PAGE + MOBILE_PAGE);
      const onFocusSeq = (seq) => {
        setFocusSeq(seq);
        setChildPage(0);
        setExpanded(true);
      };

      return h('div', { className: 'lcmi-graph-wrap' },
        h('div', { className: 'lcmi-gdesktop' },
          // The legend sits outside the scroll container so it cannot scroll away: the
          // two states are the whole point of the view.
          h('div', { className: 'lcmi-glegend' },
            h('span', null, h('i', { className: 'is-in-window', 'aria-hidden': 'true' }), t('inWindow')),
            h('span', null, h('i', { className: 'is-absorbed', 'aria-hidden': 'true' }), t('absorbed'))
          ),
          // A tree with no edges has ONE depth, so the drawing is a single column: on a
          // 1376 px desktop that was 134 px of boxes inside a 1024 px frame, with ~900 px
          // of nothing. Cards say the same structure and hold the numbers the boxes could
          // not. A tree WITH edges keeps the drawing — that is where merging is visible.
          flatDesk
            ? h(GraphFlatCards, { nodes: layout.nodes, selected, onSelect, t })
            : h('div', { className: 'lcmi-graph-scroll' },
            h('svg', {
              className: 'lcmi-graph',
              viewBox: '0 0 ' + layout.width + ' ' + layout.height,
              width: layout.width,
              height: layout.height,
              role: 'img',
              'aria-label': t('context')
            },
              h('g', { className: 'lcmi-gedges' },
                layout.edges.map((edge, index) => {
                  const x1 = xOf(edge.from.depth) + NODE.w;
                  const y1 = yOf(edge.from.row) + NODE.h / 2;
                  const x2 = xOf(edge.to.depth);
                  const y2 = yOf(edge.to.row) + NODE.h / 2;
                  const mid = (x1 + x2) / 2;
                  return h('path', {
                    key: 'e' + index,
                    className: 'lcmi-gedge',
                    'data-active': selected === edge.from.seq || selected === edge.to.seq ? 'true' : 'false',
                    d: 'M' + x1 + ',' + y1 + ' C' + mid + ',' + y1 + ' ' + mid + ',' + y2 + ' ' + x2 + ',' + y2
                  });
                })
              ),
              h('g', { className: 'lcmi-gnodes' },
                layout.nodes.map((node) => h(GraphNode, {
                  key: node.seq,
                  node,
                  x: xOf(node.depth),
                  y: yOf(node.row),
                  selected: selected === node.seq,
                  onSelect,
                  t
                }))
              )
            )
          ),
          selected === null
            ? null
            : h(GraphDetail, {
                node: layout.nodes.find((candidate) => candidate.seq === selected),
                t,
                onClose: () => setSelected(null)
              })
        ),
        h('div', { className: 'lcmi-gmobile' },
          // The FOREST BAR first: every real root is one tap away, so no part of the
          // checkpoint DAG is unreachable from the default focus. Picking a root
          // focuses it; its descent is then walkable card by card.
          h(GraphRootBar, {
            roots: rootChips,
            activeRootSeq: activeRoot.seq,
            onPick: onFocusSeq,
            t
          }),
          // The REAL subtree around the focus: real ancestor edges above, real direct
          // children below, every card a named seq with the engine's own compression
          // level. Crowding is handled by paging the siblings, never by shrinking.
          h(GraphMobileSubtree, {
            focus,
            parent,
            ancestors,
            children: childWindow,
            childPage: safeChildPage,
            childPages,
            onFocus: onFocusSeq,
            onChildPage: (next) => setChildPage(next),
            expanded,
            onToggleExpand: () => setExpanded((prev) => !prev),
            t
          }),
          h('div', { className: 'lcmi-note' }, t('graphMobileHint'))
        )
      );
    }

    // ── session view ───────────────────────────────────────────────────────

    function SessionView({ data, t }) {
      const report = data.report;
      const totals = report.totals;
      if (totals.count === 0) {
        return h(React.Fragment, null,
          h('div', { className: 'lcmi-msg' }, t('emptySession')),
          h(Card, { title: t('econTitle') }, h(EconomicsPanel, { economics: data.economics, t }))
        );
      }

      const share = data.tokens !== null && data.threshold ? data.tokens / data.threshold : null;
      const spans = report.spans.map((s) => ({ label: s.label, value: s.count }));
      const depths = report.depths.map((d) => ({ label: 'd' + d.depth, value: d.count }));
      // Saved-per-day is the TREND worth a chart: span removed minus kept added,
      // both heuristic meter prices, which is exactly what the "est." label says.
      const savedDays = report.days.slice(-14).map((d) => ({ label: dayLabel(d.day), value: Math.max(0, d.span - d.kept) }));
      // SESSION scope: the endpoint aggregates the WHOLE log into this payload.
      const usage = report.observability ?? null;

      // Embedding coverage is a SESSION fact: its compact KPI belongs above the
      // structure, while the full summary follows the graph so the phone opens on
      // the tree rather than another stack of cards. All values come from the
      // payload; unmeasured coverage is unknown, never "0 % done".
      const embedding = data.embedding ?? null;
      const embedRoute = data.vectorModel === null || data.vectorModel === undefined
        || data.vectorDim === null || data.vectorDim === undefined
        ? null
        : data.vectorModel + ' · ' + data.vectorDim + 'd';
      const embedUnknown = embedding === null
        || embedding.coverage === null || embedding.coverage === undefined;
      // The detail rows are the same measurements one level down: a labelled list, not
      // a second set of tiles, because these are facts about one corpus rather than
      // comparable magnitudes. A field the payload does not carry says so.
      const embedMetrics = embedding === null ? [] : [
        { k: t('embedCandidates'), v: tok(embedding.candidates), unknown: false },
        { k: t('embedEmbedded'), v: tok(embedding.embedded), unknown: false },
        { k: t('embedPending'), v: tok(embedding.pending), unknown: false },
        { k: t('embedCoverage'), v: embedUnknown ? t('obsUnavailable') : pct(embedding.coverage), unknown: embedUnknown },
        { k: t('embedRoute'), v: embedRoute === null ? t('obsUnavailable') : embedRoute, unknown: embedRoute === null },
        {
          k: t('embedDimensions'),
          v: data.vectorDim === null || data.vectorDim === undefined ? t('obsUnavailable') : String(data.vectorDim),
          unknown: data.vectorDim === null || data.vectorDim === undefined
        }
      ];

      // The recent-checkpoints table is the panel's densest read, so it carries its
      // own sort + filter state: a poll re-renders but never resets what the reader
      // chose, because the state lives above the 5 s interval.
      const [sort, setSort] = useState({ col: 'seq', dir: 'desc' });
      const [filter, setFilter] = useState('');
      const needle = filter.trim().toLowerCase();
      const tableRows = sortRows(
        report.recent.filter((row) => needle === ''
          || String(row.seq).includes(needle)
          || String(row.model ?? '').toLowerCase().indexOf(needle) !== -1),
        sort.col, sort.dir, sort.col !== 'model'
      );
      const onSort = (col) => setSort((prev) => (
        prev.col === col ? { col, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { col, dir: 'desc' }
      ));

      return h(React.Fragment, null,
        h('div', { className: 'lcmi-grid' },
          h(Stat, { label: t('checkpoints'), value: tok(totals.count), note: tok(totals.nodes) + ' ' + t('nodes') }),
          h(Stat, { label: t('ratio'), value: ratioText(totals.ratio), note: tok(totals.saved) + ' ' + t('saved') }),
          h(Stat, { label: t('pressure'), value: share === null ? '—' : pct(share), note: t('ofThreshold') }),
          h(Stat, {
            label: t('anchors'),
            value: tok(totals.anchors),
            note: totals.anchorsPerNode === null ? '—' : totals.anchorsPerNode.toFixed(2) + ' ' + t('anchorsPerNode')
          }),
          h(Stat, {
            label: t('fallback'),
            value: totals.fallbacks,
            note: totals.fallbackRate === null ? '—' : pct(totals.fallbackRate)
          }),
          // One compact embedding figure stays in the summary row, because "is this
          // session embedded" has to be answerable without scrolling at all. The
          // full picture (bar, counts, route) and the detail card live further down,
          // AFTER the structure: on a phone the tree is the reason the tab is opened,
          // and it must not be pushed under two embedding blocks.
          embedding === null
            ? null
            : h(Stat, {
                label: t('embedCoverage'),
                value: embedUnknown ? '—' : pct(embedding.coverage),
                note: t('embedCandidates') + ' ' + tok(embedding.candidates)
                  + ' · ' + t('embedPending') + ' ' + tok(embedding.pending)
              })
        ),
        h(Card, { title: t('context'), note: t('graphHint'), className: 'lcmi-context-card' }, h(ContextGraph, { data, t })),
        h(Card, { title: t('embeddings'), note: t('embedFirstNote') },
          embedding === null
            ? h('div', { className: 'lcmi-note', 'data-unavailable': 'true' },
                data.vectorEnabled === false ? t('embedOff') : t('embedUnavailable'))
            : h(EmbeddingSummary, {
                embedding,
                vectorModel: data.vectorModel ?? null,
                vectorDim: data.vectorDim ?? null,
                t
              })
        ),
        // The detail stays folded under the summary: it is the same measurement listed
        // out, so it costs one thin row instead of a block.
        embedding === null
          ? null
          : h(CollapseCard, { title: t('embedDetailTitle'), note: t('embedNote') },
              h('div', { className: 'lcmi-metrics' },
                embedMetrics.map((row) => h('div', { key: row.k, className: 'lcmi-metric' },
                  h('span', { className: 'k' }, row.k),
                  h('span', { className: 'v', 'data-unavailable': row.unknown ? 'true' : 'false' }, row.v)
                ))
              )
            ),
        h(Card, { title: t('econTitle') }, h(EconomicsPanel, { economics: data.economics, t })),
        h(Card, { title: t('obsTitle') }, h(UsagePanel, { obs: usage, t, scopeNote: t('obsScopeFull') })),
        h(Card, { title: t('kept') + ' / ' + t('saved') },
          h(CompositionBar, {
            parts: [
              { label: t('saved'), value: totals.saved, color: SERIES[1] },
              { label: t('kept'), value: totals.kept, color: 'var(--dsw-alias-bg-layer-2)' }
            ],
            ariaLabel: t('kept') + ' / ' + t('saved')
          })
        ),
        h('div', { className: 'lcmi-cols' },
          savedDays.some((d) => d.value > 0)
            ? h(Card, { title: t('savedDaily'), note: t('obsEstimate') }, h(TrendLine, { data: savedDays, color: SERIES[1], ariaLabel: t('savedDaily') }))
            : null,
          h(Card, { title: t('pressure') },
            share === null
              ? h('div', { className: 'lcmi-note' }, t('noPressure'))
              : h(Bullet, { label: t('ofThreshold'), share, ariaLabel: t('pressure'), t })
          ),
          h(Card, { title: t('spans') }, h(ColumnChart, { data: spans, color: SERIES[2], ariaLabel: t('spans'), format: String })),
          h(Card, { title: t('depths') },
            h('div', { className: 'lcmi-chips' },
              depths.map((d) => h('span', { key: d.label, className: 'lcmi-chip-static' },
                h('span', { className: 'k' }, d.label),
                h('span', { className: 'v' }, String(d.value))
              ))
            )
          )
        ),
        h(Card, { title: t('recent') },
          h('div', { className: 'lcmi-card-head-actions', style: { margin: '0 0 6px' } },
            h('input', {
              type: 'text', className: 'lcmi-filter', value: filter,
              placeholder: t('filter'),
              onChange: (event) => setFilter(event.target.value),
              'aria-label': t('filter')
            })
          ),
          h('div', { className: 'lcmi-table-scroll' },
            h('table', { className: 'lcmi-table' },
              h('thead', null, h('tr', null,
                h(SortTh, { label: t('colSeq'), col: 'seq', sort, onSort }),
                h(SortTh, { label: t('colAt'), col: 'at', sort, onSort }),
                h(SortTh, { label: t('colSpan'), col: 'span', sort, onSort, numeric: true }),
                h(SortTh, { label: t('kept'), col: 'kept', sort, onSort, numeric: true }),
                h(SortTh, { label: t('ratio'), col: 'ratio', sort, onSort, numeric: true }),
                h(SortTh, { label: t('colDepth'), col: 'depth', sort, onSort, numeric: true }),
                h(SortTh, { label: t('anchors'), col: 'anchors', sort, onSort, numeric: true }),
                h(SortTh, { label: t('colModel'), col: 'model', sort, onSort })
              )),
              h('tbody', null, tableRows.map((row) => h('tr', { key: row.seq },
                h('td', { className: 'lcmi-mono' }, row.seq),
                h('td', { className: 'lcmi-mono' }, row.at === null ? '—' : new Date(row.at).toISOString().slice(5, 16).replace('T', ' ')),
                h('td', { className: 'num' }, tok(row.span)),
                h('td', { className: 'num' }, tok(row.kept)),
                h('td', { className: 'num' }, ratioText(row.span / Math.max(1, row.kept))),
                h('td', { className: 'num' }, row.depth),
                h('td', { className: 'num' }, row.fallback ? 'fallback' : row.anchors),
                h('td', { className: 'lcmi-mono' }, row.model ?? '—')
              )))
            )
          )
        ),
        h('div', { className: 'lcmi-note' }, t('estimated'))
      );
    }

    /**
     * Session-level Penro economics readout, fed by `data.economics` on
     * `/lcm-insight/session`. Adapted from Tranquillitatis-Lab/dsh-live-compact
     * 1.3.0 (Penro Loop v1.2.0 by Xiangjin Xie, Apache-2.0; see src/LICENSE-PENRO
     * and src/NOTICE). Every field is optional: a missing or null value is shown as
     * unavailable, never as zero or as a computed guess.
     */
    function EconomicsPanel({ economics, t }) {
      if (economics === null || economics === undefined) {
        return h('div', { className: 'lcmi-note', 'data-unavailable': 'true' }, t('econNoData'));
      }
      const numeric = (key) => {
        const value = economics[key];
        return typeof value === 'number' && Number.isFinite(value) ? value : null;
      };
      const fields = [
        { key: 'tau_steps', label: t('econTauSteps'), fmt: String },
        { key: 'offload_q', label: t('econOffloadQ'), fmt: dec },
        { key: 'offloads', label: t('econOffloads'), fmt: tok },
        { key: 'rereads', label: t('econRereads'), fmt: tok },
        { key: 'estimates', label: t('econEstimates'), fmt: tok },
        { key: 'break_even_requests', label: t('econBreakEven'), fmt: (v) => v === null ? t('obsUnavailable') : String(v) },
        { key: 'suffix_tokens', label: t('econSuffix'), fmt: tok },
        { key: 'fixed_cached_equivalent', label: t('econFixed'), fmt: tok },
        { key: 'cuts', label: t('econCuts'), fmt: tok },
        { key: 'expected_rework_cached_equivalent', label: t('econRework'), fmt: tok },
        { key: 'net_cached_equivalent', label: t('econNet'), fmt: tokSigned }
      ];
      return h(React.Fragment, null,
        h('div', { className: 'lcmi-metrics' },
          fields.map(({ key, label, fmt }) => {
            const value = numeric(key);
            const missing = value === null;
            return h('div', { key, className: 'lcmi-metric' },
              h('span', { className: 'k' }, label),
              h('span', {
                className: 'v',
                'data-field': key,
                'data-unavailable': missing ? 'true' : 'false'
              }, missing ? t('obsUnavailable') : fmt(value))
            );
          })
        ),
        h('div', { className: 'lcmi-note', style: { marginTop: '8px' } }, t('econNote'))
      );
    }

    // ── application view ───────────────────────────────────────────────────

    function AppView({ data, t, config }) {
      const days = data.days.slice(-21).map((d) => ({ label: dayLabel(d.day), value: d.count }));
      const spans = data.spans.map((s) => ({ label: s.label, value: s.count }));
      const totals = data.totals;
      if (data.perSession.filter((s) => s.checkpoints).length === 0) {
        return h('div', { className: 'lcmi-msg' }, t('emptyApp'));
      }

      // APP scope: the endpoint folds each session's recent-window aggregate
      // (foldObservability); missing rows stay null, never zero.
      const usage = data.observability ?? null;

      // Live parameters, one chip per value the RUNNING engine resolved. These come
      // from the config endpoint's `values` — the live read, not the source
      // defaults — because a value the engine will act on is the only one worth
      // printing. Nothing here is editable: this card is a readout, the form is in
      // the Config tab.
      const v = config?.values ?? null;
      const liveChips = v === null ? [] : [
        [t('paramThreshold'), v.thresholdRatio],
        [t('paramLeafSpan'), v.leafSpanTokens],
        [t('paramLeafConcurrency'), v.leafConcurrency],
        [t('paramSummaryCap'), v.checkpointCap],
        [t('paramSweepBudget'), v.fullSweepMaxSeconds === undefined ? undefined : v.fullSweepMaxSeconds + 's'],
        [t('paramSweepShare'), v.fullSweepTargetShare],
        [t('paramRetries'), v.emptySummaryRetries],
        [t('paramModel'), v.summarizationProvider && v.summarizationModel ? v.summarizationProvider + '/' + v.summarizationModel : undefined]
      ];

      // The per-session table: sortable and filterable, same contract as the
      // session view's checkpoint table. Numeric columns compare as numbers; the
      // sort state lives above the 5 s poll, so a repaint never resets it.
      const [sort, setSort] = useState({ col: 'checkpoints', dir: 'desc' });
      const [filter, setFilter] = useState('');
      const needle = filter.trim().toLowerCase();
      const tableRows = sortRows(
        data.perSession.filter((s) => s.checkpoints !== null)
          .filter((s) => needle === '' || String(s.title ?? s.id).toLowerCase().indexOf(needle) !== -1),
        sort.col, sort.dir, sort.col !== 'id'
      );
      const onSort = (col) => setSort((prev) => (
        prev.col === col ? { col, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { col, dir: 'desc' }
      ));

      return h(React.Fragment, null,
        h('div', { className: 'lcmi-grid' },
          h(Stat, { label: t('sessions'), value: tok(data.sessions), note: data.unreadable ? data.unreadable + ' ' + t('unreadable') : null }),
          h(Stat, { label: t('events'), value: tok(data.events) }),
          h(Stat, { label: t('checkpointsRecent'), value: tok(totals.count), note: t('obsScopeRecent') }),
          h(Stat, { label: t('ratio'), value: ratioText(totals.ratio), note: tok(totals.saved) + ' ' + t('saved') }),
          h(Stat, { label: t('rollups'), value: tok(data.sidecars.rollupRows), note: data.sidecars.rollupFiles + ' files' }),
          h(Stat, { label: t('assertions'), value: tok(data.sidecars.assertionRows), note: data.sidecars.assertionFiles + ' files' })
        ),
        h(Card, { title: t('liveParamsTitle'), note: t('liveParamsNote') },
          liveChips.length === 0
            // Distinct from configUnset: configUnset means a field IS empty; this
            // means the values object itself never arrived (loading or endpoint
            // gap), so it must not read as "the operator set nothing".
            ? h('div', { className: 'lcmi-note', 'data-unavailable': 'true' }, t('liveParamsUnavailable'))
            : h('div', { className: 'lcmi-chips' },
                liveChips.map(([label, value]) => h('span', { key: label, className: 'lcmi-chip-static' },
                  h('span', { className: 'k' }, label),
                  h('span', { className: 'v', 'data-unavailable': value === undefined || value === null ? 'true' : 'false' },
                    value === undefined || value === null ? t('obsUnavailable') : String(value)
                  )
                ))
              )
        ),
        h(Card, { title: t('obsTitle') }, h(UsagePanel, { obs: usage, t, scopeNote: t('obsScopeRecent') + ' ' + t('obsWallAppNote') })),
        h(Card, { title: t('embeddings'), note: t('embedNote') }, h(EmbeddingPanel, { data, t })),
        h('div', { className: 'lcmi-cols' },
          days.length > 0 ? h(Card, { title: t('days') }, h(TrendLine, { data: days, ariaLabel: t('days'), format: String })) : null,
          h(Card, {
            title: t('pressure'),
            note: t('pressureNote')
          },
            data.pressure.length === 0
              ? h('div', { className: 'lcmi-note' }, t('noPressure'))
              // One bullet per live session: pressure is a value AGAINST A THRESHOLD,
              // not a category comparison, so each session gets the gauge with the
              // trigger tick, not a bar row.
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                  data.pressure.slice(0, 8).map((pr) => h(Bullet, {
                    key: pr.id,
                    label: pr.id.replace(/^session-/u, '').slice(0, 8),
                    share: pr.share,
                    ariaLabel: t('pressure') + ' ' + pr.id,
                    t
                  }))
                )
          ),
          h(Card, { title: t('spans') },
            h('div', { className: 'lcmi-chips' },
              spans.map((s) => h('span', { key: s.label, className: 'lcmi-chip-static' },
                h('span', { className: 'k' }, s.label),
                h('span', { className: 'v' }, String(s.count))
              ))
            )
          )
        ),
        h(Card, { title: t('sessions') },
          h('div', { className: 'lcmi-card-head-actions', style: { margin: '0 0 6px' } },
            h('input', {
              type: 'text', className: 'lcmi-filter', value: filter,
              placeholder: t('filter'),
              onChange: (event) => setFilter(event.target.value),
              'aria-label': t('filter')
            })
          ),
          h('div', { className: 'lcmi-table-scroll' },
            h('table', { className: 'lcmi-table' },
              h('thead', null, h('tr', null,
                h(SortTh, { label: t('colSession'), col: 'id', sort, onSort }),
                h(SortTh, { label: t('colTokens'), col: 'tokens', sort, onSort, numeric: true }),
                h(SortTh, { label: t('colCheckpointsFull'), col: 'checkpoints', sort, onSort, numeric: true }),
                h(SortTh, { label: t('ratio'), col: 'ratio', sort, onSort, numeric: true }),
                h(SortTh, { label: t('fallback'), col: 'fallbacks', sort, onSort, numeric: true }),
                h(SortTh, { label: t('rollups'), col: 'rollups', sort, onSort, numeric: true })
              )),
              h('tbody', null, tableRows.map((row) => h('tr', { key: row.id },
                h('td', { className: 'lcmi-session', title: row.title ?? row.id }, row.title ?? row.id.replace(/^session-/u, '').slice(0, 10)),
                h('td', { className: 'num' }, tok(row.tokens)),
                h('td', { className: 'num' }, row.checkpoints),
                h('td', { className: 'num' }, ratioText(row.ratio)),
                h('td', { className: 'num' }, row.fallbacks === null ? '—' : row.fallbacks),
                h('td', { className: 'num' }, row.rollups)
              )))
            )
          )
        ),
        h('div', { className: 'lcmi-note' }, t('estimated'))
      );
    }

    // ── the panel ──────────────────────────────────────────────────────────

    /**
     * The sidebar entry's glyph.
     *
     * `sidebar.panellist` renders this in a fixed-size box with `{ size, active }`, so
     * the icon must be pure SVG on `currentColor` and must not bring its own label:
     * the sidebar draws the label beside it when the column is wide.
     */
    function SidebarGlyph(props) {
      const size = typeof props?.size === 'number' ? props.size : 16;
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round',
        'aria-hidden': true, style: { display: 'block' }
      },
        h('path', { d: 'M3 20h18' }),
        h('rect', { x: 5, y: 12, width: 3, height: 8, rx: 0.5 }),
        h('rect', { x: 10.5, y: 7, width: 3, height: 13, rx: 0.5 }),
        h('rect', { x: 16, y: 3, width: 3, height: 17, rx: 0.5 })
      );
    }

    /**
     * The View tab's body.
     *
     * This is the ONLY surface the plugin renders. A header chip and a floating
     * window were both built and removed; the tab is where a per-session report
     * belongs, because the tab row is already how the host switches between views of
     * one session.
     *
     * `sessionId` arrives from the View registration's `inject(sessionId)`; the store
     * lookup is the fallback for a host that does not pass it.
     */
    function Panel(props) {
      const t = props.t;
      // Two containers render this: the View tab (inside the conversation column,
      // which owns the scroll) and the `main` panel behind the sidebar entry (its own
      // full-height page). `variant` picks the root class; the body is identical.
      const variant = props.variant ?? 'view';
      // The View registration's `inject(sessionId)` hands this in; the store lookup
      // stays as a fallback for a host that does not pass it.
      const sessionId = props.sessionId ?? useActiveSessionId(props.sessions);
      const sessionUrl = sessionId === null ? null : '/lcm-insight/session?id=' + encodeURIComponent(sessionId);
      // Read once, not on the poll: a form that re-reads under the cursor is a form
      // that fights the operator. It refreshes after its own write.
      const config = useEndpoint('/lcm-insight/config', 0);
      const session = useEndpoint(sessionUrl);
      const app = useEndpoint('/lcm-insight/app');
      // A View tab renders INSIDE the conversation column, which already owns the
      // scroll and the padding: no fixed height and no second title bar competing
      // with the tab label. A `main` panel is the whole page, so it gets the height
      // and the heading back.
      if (variant === 'panel') {
        const stale = app.error !== null && app.data !== null;
        return h('div', { className: 'lcmi-panel' },
          h(Style),
          h('div', { className: 'lcmi-head' },
            h('h2', null, t('title')),
            h('span', { className: 'lcmi-sub' }, t('description')),
            h('span', { className: 'lcmi-live', 'data-stale': stale ? 'true' : 'false' },
              h('i', { className: 'lcmi-anim-pulse', 'aria-hidden': true }),
              t(stale ? 'stale' : 'live')
            )
          ),
          h(PanelBody, { t, sessionId, session, app, config })
        );
      }
      return h('div', { className: 'lcmi-view' },
        h(Style),
        h(PanelBody, { t, sessionId, session, app, config })
      );
    }

    /**
     * The panel's tabs and body: the profile summary first, the session detail second.
     *
     * The profile leads because it is the wider view; a reader who wants one
     * session's history moves to the second tab.
     */
    // ── compaction progress marker ─────────────────────────────────────────
    // The host's folded compaction row is built by dsh-client-ui-chat from
    // `shadowedItemCount` / `shadowedTokenCount` only, and the keyed slot
    // `conversation.chat.node` holds ONE renderer per node kind — so there is no
    // seam to append to that row, and the host's `compaction` key must stay its
    // own. This contributes a SECOND, plugin-owned row instead: same anchor, its
    // own kind, and no `exclusive` claim, so the host row and the command
    // lifecycle that owns manual compactions both keep working untouched.
    //
    // The numbers ride in the summary text (the engine writes them there), because
    // `compactSummary()` copies only the three documented fields out of the event
    // and drops anything else. Parsing is therefore the only way in.
    const PROGRESS_KIND = 'lcm-compaction-progress';
    /** Leading text of the engine-written MANUAL marker line (/compact). */
    const PROGRESS_PREFIX = '手动压缩进度';
    /** Leading text of the engine-written AUTOMATIC marker (a threshold sweep). */
    const PROGRESS_PREFIX_AUTO = '自动压缩进度';
    /** Leading text of the engine-written PROACTIVE marker (the lcm_compact tool). */
    const PROGRESS_PREFIX_PROACTIVE = '主动压缩进度';
    /**
     * Three markers, one parser.
     *
     * All three modes write the same field shape and differ only in the prefix, so a
     * single parse reads both and the row can say which pass produced the checkpoint.
     * The list is not a priority order: a line matches at most one of them, because
     * the test is an exact leading-position match.
     */
    const PROGRESS_PREFIXES = [PROGRESS_PREFIX_AUTO, PROGRESS_PREFIX_PROACTIVE, PROGRESS_PREFIX];

    /**
     * The strip's own stylesheet, scoped by its own class and installed once.
     *
     * It cannot ride on the panel's `Style`: the chat flow renders outside
     * `.lcmi-view` / `.lcmi-panel`, so panel-scoped rules never reach this row.
     * Host tokens only, and the same transition vocabulary the rest of the panel
     * uses, so a theme switch moves both surfaces together.
     */
    const PROGRESS_CSS = `
      .lcmi-progress {
        display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
        margin: 2px 0 6px 26px; padding: 4px 10px;
        border-left: 2px solid var(--dsw-alias-border-l2);
        border-radius: 0 var(--lcmi-radius-tile, 8px) var(--lcmi-radius-tile, 8px) 0;
        background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-secondary);
        font-size: 11px; line-height: 1.4;
        font-variant-numeric: tabular-nums;
        animation: lcmi-progress-in .35s cubic-bezier(.4, 0, .2, 1) backwards;
        transition: background-color var(--ds-transition-duration, .2s) var(--ds-ease-in-out, ease-in-out);
      }
      @keyframes lcmi-progress-in { 0% { opacity: 0; transform: translateY(6px); } }
      .lcmi-progress:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .lcmi-progress-label { color: var(--dsw-alias-label-tertiary); }
      .lcmi-progress b { color: var(--dsw-alias-label-primary); font-weight: 600; }
      .lcmi-progress-sep { color: var(--dsw-alias-label-tertiary); margin: 0 1px; }
      .lcmi-progress-item { display: inline-flex; align-items: center; gap: 3px; }
      .lcmi-progress-tag {
        font-size: 10px; padding: 0 4px; border-radius: 4px;
        border: 1px solid var(--dsw-alias-border-l2);
        color: var(--dsw-alias-label-tertiary);
      }
      @media (prefers-reduced-motion: reduce) {
        .lcmi-progress, .lcmi-progress * { animation: none !important; transition: none !important; }
      }
    `;



    /**
     * Join a summary event's text blocks.
     * @param data - `compaction/summary` payload.
     * @returns the summary text, or '' when the payload carries none.
     */
    function summaryTextOf(data) {
      const blocks = data?.summary;
      if (!Array.isArray(blocks)) return '';
      let out = '';
      for (const block of blocks) if (block?.type === 'text' && typeof block.text === 'string') out += block.text;
      return out;
    }

    /**
     * Read the engine's progress marker out of a summary body.
     *
     * Every field is optional and independently parsed: the engine may grow the
     * line, and a marker with one field missing must still show the others rather
     * than vanish. `estimate` is what the engine GUESSED — it moves as condensations
     * add work — so callers must never render it as a percentage or as completion.
     * @param text - summary text.
     * @returns the parsed fields, or null when no marker line is present.
     */
    function parseCompactionProgress(text) {
      if (typeof text !== 'string' || text === '') return null;
      // indexOf rather than startsWith, for all prefixes: the bundle-wide "every
      // h(...) target is a component" scan reads "startsWith(" as an element named
      // after the constant. A marker only counts at the START of a line — a checkpoint
      // that quotes one mid-body is prose about compaction, not its progress.
      const line = text.split('\n').map((part) => part.trim()).find(
        (part) => PROGRESS_PREFIXES.some((prefix) => part.indexOf(prefix) === 0)
      );
      if (line === undefined) return null;
      const out = {
        raw: line,
        /** 'auto' for a threshold sweep, 'manual' for /compact, and 'proactive' for lcm_compact. */
        mode: line.indexOf(PROGRESS_PREFIX_AUTO) === 0 ? 'auto' : line.indexOf(PROGRESS_PREFIX_PROACTIVE) === 0 ? 'proactive' : 'manual',
        done: null,
        estimate: null,
        prepared: null,
        seconds: null,
        reclaimed: null,
        reclaimedUnit: '',
        keepsOriginal: line.includes('剩余原文保留')
      };
      // These are independent facts, not operands: never reconstruct a missing
      // total from completed or prepared work, or accumulate snapshots again.
      const done = line.match(/已压\s*(\d+)(?=\s*(?:\/|片))/u);
      if (done !== null) out.done = Number(done[1]);
      const estimate = line.match(/已压[^；;（）]*?\/\s*约?\s*(\d+)\s*片/u);
      if (estimate !== null) out.estimate = Number(estimate[1]);
      const prepared = line.match(/另有\s*(\d+)\s*片已准备/u);
      if (prepared !== null) out.prepared = Number(prepared[1]);
      const seconds = line.match(/用时\s*([\d.]+)\s*(?:s|秒)/u);
      if (seconds !== null && Number.isFinite(Number(seconds[1]))) out.seconds = Number(seconds[1]);
      const reclaimed = line.match(/回收\s*~?\s*([\d.]+)\s*(万|k|K)?\s*(?:tokens?|个)/u);
      if (reclaimed !== null && Number.isFinite(Number(reclaimed[1]))) {
        out.reclaimed = Number(reclaimed[1]);
        out.reclaimedUnit = reclaimed[2] ?? '';
      }
      // A marker line with no numbers at all is not worth a row.
      if (out.done === null && out.estimate === null && out.prepared === null && out.seconds === null && out.reclaimed === null) return null;
      return out;
    }

    /**
     * The Chat node Definition for the progress row.
     *
     * Deliberately WITHOUT `exclusive`: a claim would make the host's command and
     * compaction Definitions skip the same events, and manual compaction summaries
     * are exactly the ones the command Definition folds into its own card.
     * @returns a ConversationNodeDefinition for the Chat target.
     */
    function createProgressDefinition() {
      return {
        kind: PROGRESS_KIND,
        target: 'chat',
        match(event) {
          if (event === null || typeof event !== 'object') return null;
          // `start` carries no payload: it only opens the Context, because a start
          // event cannot know whether its summary will carry a marker. The marker is
          // read on the summary itself, which is an update.
          if (event.type === 'compaction/start') {
            const id = event.data?.compactionId;
            if (typeof id !== 'string' || id === '') return null;
            return { id, role: 'start' };
          }
          if (event.type === 'compaction/summary') {
            const id = event.data?.compactionId;
            if (typeof id !== 'string' || id === '') return null;
            if (parseCompactionProgress(summaryTextOf(event.data)) === null) return null;
            return { id, role: 'update' };
          }
          // The landed checkpoint, so the row can sit under the host's folded row
          // instead of above it. Matched by shape only: an unfamiliar source kind
          // simply never matches.
          if (event.type === 'user/message') {
            // A checkpoint is a REPLACEMENT surface event: the host's own recognizer
            // (isReplacementSurfaceEvent) requires the top-level `surfaceOp` marker,
            // and matching without it would anchor our row on an ordinary message
            // that merely carries a source-shaped payload.
            if (event.surfaceOp === undefined || event.surfaceOp === 'append') return null;
            const source = event.data?.source;
            if (source === null || typeof source !== 'object') return null;
            if (source.kind !== 'compact-checkpoint') return null;
            const id = source.compactionId;
            if (typeof id !== 'string' || id === '') return null;
            return { id, role: 'update' };
          }
          if (event.type === 'compaction/end') {
            const id = event.data?.compactionId;
            if (typeof id !== 'string' || id === '') return null;
            return { id, role: 'update' };
          }
          return null;
        },
        start: () => ({}),
        update: (context, match) => {
          const state = context.state ?? {};
          const event = match.event;
          if (event.type === 'compaction/summary') {
            const progress = parseCompactionProgress(summaryTextOf(event.data));
            if (progress === null) return state;
            // Summaries are candidate/preparation events. Keep them pending until
            // this compaction id has a replacement checkpoint; a later summary
            // without its own replacement must not overwrite the prior completed
            // snapshot while reusing its old checkpoint anchor.
            return { ...state, pendingProgress: progress, summarySeq: event.seq };
          }
          if (event.type === 'compaction/end') {
            // Only an explicit same-id error is evidence of failure. An end marker
            // without error is NOT evidence that the later flush succeeded.
            return event.data?.error === undefined ? state : { ...state, failed: true };
          }
          // A replayed/reordered replacement must be newer than the pending summary
          // it is intended to confirm; an older checkpoint cannot promote it.
          if (typeof state.summarySeq === 'number' && typeof event.seq === 'number' && event.seq <= state.summarySeq) return state;
          const replacementSources = event.sourceEventSeqs;
          if (state.pendingProgress !== undefined
            && (typeof state.summarySeq !== 'number' || !Array.isArray(replacementSources) || !replacementSources.includes(state.summarySeq))) return state;
          return {
            ...state,
            ...(state.pendingProgress === undefined ? {} : { progress: state.pendingProgress }),
            pendingProgress: undefined,
            checkpointSeq: event.seq
          };
        },
        buildViewNode: (context) => {
          const state = context.state;
          // A summary is only the prepared candidate. Show the engine's “已压”
          // count after its replacement checkpoint has landed; a failed/in-flight
          // attempt must not be presented as completed work.
          if (state?.progress === undefined || state.progress === null || typeof state.checkpointSeq !== 'number') return null;
          const anchor = state.checkpointSeq;
          if (typeof anchor !== 'number') return null;
          return {
            key: context.key,
            kind: PROGRESS_KIND,
            id: context.id,
            target: 'chat',
            // Just after the checkpoint that carries the folded row, so this reads
            // as a second line of the same block.
            anchorSeq: anchor + 0.1,
            location: context.start?.location ?? context.matches?.[0]?.location ?? { kind: 'unresolved' },
            visibility: 'visible',
            data: { progress: state.progress, failed: state.failed === true, persistenceUnconfirmed: true }
          };
        }
      };
    }

    /**
     * Install the strip's stylesheet once per document.
     *
     * The chat flow renders outside `.lcmi-view` / `.lcmi-panel`, so the panel's own
     * `Style` never reaches this row. `data-plugin` makes the sheet OURS: the client
     * module loader removes owned styles when this module unloads instead of leaving
     * a dead rule set behind.
     * @returns a disposer that removes the sheet.
     */
    function installProgressStyle() {
      if (typeof document === 'undefined' || document?.head === undefined) return undefined;
      const style = document.createElement('style');
      style.setAttribute('data-plugin', PLUGIN);
      style.setAttribute('data-plugin-css', PLUGIN + '-progress');
      style.textContent = PROGRESS_CSS;
      document.head.append(style);
      return () => { style.remove(); };
    }

    /** Resolve one localized string, falling back when the seat is not ours. */
    function say(t, key, fallback) {
      if (typeof t !== 'function') return fallback;
      try {
        const value = t(key);
        return typeof value === 'string' && value !== '' && value !== key ? value : fallback;
      } catch {
        return fallback;
      }
    }

    /** Compact token figure: the engine's own unit spelling is kept. */
    function reclaimedText(progress) {
      if (progress.reclaimed === null) return null;
      const rounded = progress.reclaimed >= 100 || Number.isInteger(progress.reclaimed)
        ? String(Math.round(progress.reclaimed))
        : String(progress.reclaimed);
      return '~' + rounded + progress.reclaimedUnit;
    }

    /**
     * The progress strip under a folded compaction row.
     *
     * Text only, no bar and no percentage: `estimate` is a moving guess, and a
     * proportion would state as a measurement something the engine only estimated.
     * Nothing pulses — a finished compaction is not a live state.
     */
    function CompactionProgressRow(props) {
      const progress = props?.node?.data?.progress;
      if (progress === undefined || progress === null) return null;
      const t = props?.t;
      const chips = [];
      if (Number.isFinite(progress.done)) {
        chips.push(h('span', { key: 'done', className: 'lcmi-progress-item' },
          say(t, 'progressDoneLabel', '已替换'),
          h('b', null, String(progress.done)),
          h('span', null, say(t, 'progressUnit', ' 片'))
        ));
      }
      if (Number.isFinite(progress.estimate) || Number.isFinite(progress.done)) {
        chips.push(h('span', { key: 'plan', className: 'lcmi-progress-item' },
          h('span', { className: 'lcmi-progress-sep' }, '/'),
          say(t, 'progressPlanLabel', '计划'),
          // The "about" word is localized: a seat in another language must not be
          // reading a Chinese qualifier glued to an estimated number.
          Number.isFinite(progress.estimate) ? h('span', { className: 'lcmi-progress-sep' }, say(t, 'progressAbout', '约')) : null,
          h('b', null, Number.isFinite(progress.estimate) ? String(progress.estimate) : say(t, 'progressUnknown', '未知')),
          Number.isFinite(progress.estimate) ? h('span', null, say(t, 'progressUnit', ' 片')) : null
        ));
      }
      if (Number.isFinite(progress.prepared)) {
        chips.push(h('span', { key: 'prepared', className: 'lcmi-progress-item' },
          say(t, 'progressPreparedLabel', '已准备'),
          h('b', null, String(progress.prepared)),
          say(t, 'progressUnit', ' 片')
        ));
      }
      if (progress.seconds !== null) {
        chips.push(h('span', { key: 'time', className: 'lcmi-progress-item' },
          say(t, 'progressTimeLabel', '用时'),
          h('b', null, String(progress.seconds) + 's')
        ));
      }
      const reclaimed = reclaimedText(progress);
      if (reclaimed !== null) {
        chips.push(h('span', { key: 'reclaimed', className: 'lcmi-progress-item' },
          say(t, 'progressReclaimedLabel', '回收'),
          h('b', null, reclaimed),
          h('span', null, ' tokens')
        ));
      }
      if (progress.keepsOriginal) {
        chips.push(h('span', { key: 'keeps', className: 'lcmi-progress-item' }, say(t, 'progressKeeps', '剩余原文保留')));
      }
      if (chips.length === 0) return null;
      chips.push(h('span', { key: 'persistence', className: 'lcmi-progress-item' },
        props?.node?.data?.failed === true
          ? say(t, 'progressFailed', '压缩失败')
          : null,
        say(t, 'progressPersistenceUnconfirmed', '持久化未确认')
      ));
      // Nothing parsed means nothing worth a strip: an empty box would read as a
      // broken row rather than as a compaction without numbers.
      // The operator is the label's job: the same numbers come from three different
      // passes, and which one ran is the only thing that tells them apart.
      const label = progress.mode === 'auto'
        ? say(t, 'progressLabelAuto', '自动压缩')
        : progress.mode === 'proactive'
          ? say(t, 'progressLabelProactive', '主动压缩')
          : say(t, 'progressLabel', '手动压缩');
      // No <style> here: the sheet is installed once by `installProgressStyle`, because
      // one copy per compaction row would grow with the session's history.
      return h('div', { className: 'lcmi-progress', 'data-compaction-progress': 'true', title: progress.raw },
        h('span', { className: 'lcmi-progress-label' }, label),
        progress.estimate === null ? null : h('span', { className: 'lcmi-progress-tag', title: say(t, 'progressEstimateHint', '片数是动态估计：凝聚会新增工作') }, say(t, 'progressEstimateTag', '估计')),
        chips
      );
    }
    // ── end compaction progress marker ─────────────────────────────────────

    // ── summarization pair ─────────────────────────────────────────────────
    // The pair is ONE setting in two fields, and the form's generic rule ("an
    // emptied input means leave this key alone") is exactly wrong for it: clearing
    // an input would post nothing and leave the old route in place forever. So the
    // pair is composed here, as data, and posted as data. This block is free of
    // React and of the locale table on purpose — the node test extracts it VERBATIM
    // and runs it, because a browser bundle cannot be imported by `node --test`.
    const SUMMARY_PAIR = 'summarization';

    /**
     * What the SAVED values say, as `{ mode, provider, model }`.
     *
     * `custom` whenever either half is non-empty: a half-written pair is exactly
     * what the resolver refuses, so the form must show it as it is instead of
     * quietly calling it "follow".
     * @param values - the endpoint's `values` object.
     * @returns `{ mode: 'follow'|'custom', provider, model }`.
     */
    function summarizationPairOf(values) {
      const provider = typeof values?.summarizationProvider === 'string' ? values.summarizationProvider : '';
      const model = typeof values?.summarizationModel === 'string' ? values.summarizationModel : '';
      const custom = provider.trim() !== '' || model.trim() !== '';
      return { mode: custom ? 'custom' : 'follow', provider, model };
    }

    /**
     * The payload one save must post for the pair, or why it cannot post one.
     *
     * BOTH keys always travel together and `''` is a value, not "unchanged": the
     * resolver documents the empty pair as "no dedicated model", and it is the only
     * way back to following the session. A model id legitimately carries a slash
     * (`owner/model`), so nothing here trims more than the edges or rewrites it.
     * @param values - the endpoint's saved `values`.
     * @param draft - `{ mode?, provider?, model? }` edits, or null for none.
     * @returns `{ payload, problem }`, problem being `null | 'pair' | 'empty'`.
     */
    function summarizationPayload(values, draft) {
      const saved = summarizationPairOf(values);
      const current = draft === null || draft === undefined
        ? saved
        : {
            mode: draft.mode === undefined ? saved.mode : draft.mode,
            provider: draft.provider === undefined ? saved.provider : draft.provider,
            model: draft.model === undefined ? saved.model : draft.model
          };
      if (current.mode !== 'custom') return { payload: { summarizationProvider: '', summarizationModel: '' }, problem: null };
      const provider = String(current.provider ?? '').trim();
      const model = String(current.model ?? '').trim();
      if (provider === '' && model === '') return { payload: null, problem: 'empty' };
      if (provider === '' || model === '') return { payload: null, problem: 'pair' };
      return { payload: { summarizationProvider: provider, summarizationModel: model }, problem: null };
    }

    /**
     * Whether a draft would actually change what is saved.
     *
     * An INVALID edit still counts as an edit: the save button must be live so the
     * operator can press it and read why the pair is refused, instead of staring at
     * a dead button.
     */
    function summarizationDirty(values, draft) {
      if (draft === null || draft === undefined) return false;
      const saved = summarizationPairOf(values);
      const next = summarizationPayload(values, draft);
      if (next.problem !== null) return true;
      const from = saved.mode === 'custom'
        ? { provider: saved.provider.trim(), model: saved.model.trim() }
        : { provider: '', model: '' };
      return next.payload.summarizationProvider !== from.provider
        || next.payload.summarizationModel !== from.model;
    }
    // ── end summarization pair ─────────────────────────────────────────────

    /**
     * The live-config form.
     *
     * The field list comes from the endpoint, not from a copy here: the whitelist
     * lives in the plugin (one place that knows which keys are live-tunable and
     * what each one costs to change), and a second copy in the browser would drift
     * the moment a key is added.
     *
     * Saving posts only the fields the operator actually changed, so an untouched
     * field keeps whatever value the running row resolved — including a value that
     * came from the patch file rather than from this overlay.
     */
    function ConfigView({ t, state, onSaved }) {
      const { data, error, loading } = state;
      const [draft, setDraft] = useState({});
      // The pair keeps its own draft: the generic one records "this key was edited"
      // by PRESENCE, and the pair's clearing value is the empty string, which the
      // generic setter reads as "drop the edit".
      const [pairDraft, setPairDraft] = useState(null);
      const [busy, setBusy] = useState(false);
      const [status, setStatus] = useState(null);

      if (error !== null && data === null) {
        return h('div', { className: 'lcmi-msg', 'data-tone': 'error', role: 'alert' }, t('offline') + ' (' + error + ')');
      }
      if (loading && data === null) return h('div', { className: 'lcmi-msg' }, t('loading'));
      if (data === null) return h('div', { className: 'lcmi-msg' }, t('configEmpty'));

      const values = data.values ?? {};
      const set = (key, raw, type) => {
        setDraft((prev) => {
          const next = { ...prev };
          // An emptied field means "leave this key alone", not "set it to 0 or ''":
          // posting '' to a numeric key would be rejected by the row's resolver and
          // the operator would see a validation error for clearing an input.
          if (raw === '') delete next[key];
          else if (type === 'boolean') next[key] = raw === 'true';
          else if (type === 'number' || type === 'integer') next[key] = Number(raw);
          // JSON fields stay raw text until save: parsing on every keystroke would
          // reject every intermediate state of a half-typed array.
          else if (type === 'json') next[key] = raw;
          // A text key keeps its string: coercing "8080" to a number would be a type
          // error the resolver reports as the operator's mistake.
          else next[key] = raw;
          return next;
        });
        setStatus(null);
      };
      const dirty = Object.keys(draft).length > 0;

      // The pair's section is DATA-DRIVEN: the plugin marks the two keys that form
      // one setting (`pair: 'summarization'` in the key list), so the browser does
      // not keep a second copy of which keys belong together.
      const pairEntries = (data.keys ?? []).filter((entry) => entry.pair === SUMMARY_PAIR);
      const pairNow = pairDraft === null
        ? summarizationPairOf(values)
        : { ...summarizationPairOf(values), ...pairDraft };
      const pairEdit = summarizationPayload(values, pairDraft);
      const pairDirty = summarizationDirty(values, pairDraft);
      const setPair = (patch) => {
        setPairDraft((prev) => ({ ...summarizationPairOf(values), ...(prev ?? {}), ...patch }));
        setStatus(null);
      };

      const save = async () => {
        if (busy) return;
        // A half-typed pair never reaches the wire: the operator gets the reason
        // here instead of a 400 whose message they would have to decode.
        if (pairDirty && pairEdit.problem !== null) {
          setStatus({ tone: 'error', text: t(pairEdit.problem === 'pair' ? 'configSummaryPairHint' : 'configSummaryEmptyHint') });
          return;
        }
        if (!dirty && !pairDirty) return;
        setBusy(true);
        setStatus(null);
        try {
          // A JSON field is text in the form and data on the wire; the parse
          // failure belongs to the operator's edit, not to the row's resolver.
          const payload = { ...draft };
          for (const entry of data.keys ?? []) {
            if (entry.type !== 'json') continue;
            const raw = payload[entry.key];
            if (typeof raw !== 'string') continue;
            try { payload[entry.key] = JSON.parse(raw); }
            catch (err) { throw new Error(entry.key + ': ' + String(err.message ?? err)); }
          }
          // The pair is posted ALOUD, both keys at once, and only when it moved:
          // the two empty strings are the clear instruction, not an omission.
          if (pairDirty) Object.assign(payload, pairEdit.payload);
          const response = await fetch('/lcm-insight/config', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload)
          });
          const body = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(body.error ?? 'HTTP ' + response.status);
          setDraft({});
          setPairDraft(null);
          setStatus({ tone: 'ok', text: Object.prototype.hasOwnProperty.call(payload, 'enabledPresetIds') ? t('configPresetSaved') : t('configSaved') });
          onSaved();
        } catch (err) {
          setStatus({ tone: 'error', text: String(err.message ?? err) });
        } finally {
          setBusy(false);
        }
      };

      // The pair's keys are OWNED by the section below, so the generic group filters
      // them out: one key must not render two controls that can disagree.
      const groups = [
        { id: 'compaction', label: t('configGroupCompaction'), intro: t('configIntroCompaction') },
        { id: 'vector', label: t('configGroupVector'), intro: t('configIntroVector') },
        { id: 'presets', label: t('configGroupPresets'), intro: t('configIntroPresets') }
      ];
      const pairField = (entry) => {
        const key = entry.key === 'summarizationProvider' ? 'provider' : 'model';
        const disabled = pairNow.mode !== 'custom';
        return h('div', { key: entry.key, className: 'lcmi-field', 'data-dirty': pairNow[key] !== summarizationPairOf(values)[key] ? 'true' : 'false' },
          h('label', { htmlFor: 'lcmi-' + entry.key },
            h('span', { className: 'lcmi-field-name' }, entry.label ?? entry.key),
            h('code', { className: 'lcmi-field-key' }, entry.key)
          ),
          entry.desc === null || entry.desc === undefined ? null : h('div', { className: 'lcmi-desc' }, entry.desc),
          h('input', {
            id: 'lcmi-' + entry.key,
            type: 'text',
            disabled,
            spellCheck: false,
            autoComplete: 'off',
            placeholder: t(key === 'provider' ? 'configSummaryProviderPlaceholder' : 'configSummaryModelPlaceholder'),
            value: pairNow[key],
            onChange: (event) => setPair({ [key]: event.target.value })
          })
        );
      };

      return h(React.Fragment, null,
        h(Card, { title: t('config'), note: t('configNote') },
          groups.map((group) => {
            const keys = (data.keys ?? []).filter((entry) => entry.surface === group.id && entry.pair !== SUMMARY_PAIR);
            if (keys.length === 0) return null;
            return h('div', { key: group.id, style: { marginBottom: '22px' } },
              h('div', { className: 'lcmi-sub', style: { marginBottom: '4px' } }, group.label),
              // A group intro says what this block of settings is FOR, before a
              // reader starts scanning 39 field names.
              h('div', { className: 'lcmi-desc', style: { marginBottom: '10px' } }, group.intro),
              h('div', { className: 'lcmi-fields' }, keys.map((entry) => {
                const current = draft[entry.key] !== undefined ? draft[entry.key] : values[entry.key];
                const isDirty = draft[entry.key] !== undefined;
                return h('div', { key: entry.key, className: 'lcmi-field', 'data-dirty': isDirty ? 'true' : 'false' },
                  h('label', { htmlFor: 'lcmi-' + entry.key },
                    h('span', { className: 'lcmi-field-name' }, entry.label ?? entry.key),
                    // The raw config key stays visible: it is what appears in
                    // cordis.patch.yml and in the live overlay, so a reader who
                    // wants to set it outside the panel needs the exact spelling.
                    h('code', { className: 'lcmi-field-key' }, entry.key),
                    current === undefined ? h('span', { className: 'lcmi-field-unset' }, t('configUnset')) : null
                  ),
                  entry.desc === null || entry.desc === undefined ? null : h('div', { className: 'lcmi-desc' }, entry.desc),
                  entry.type === 'presetIds'
                    ? (() => {
                        const selection = current === undefined ? null : current;
                        const roster = Array.isArray(data.presets) ? data.presets : [];
                        const selected = Array.isArray(selection) ? selection : null;
                        const rosterIds = new Set(roster.map((preset) => preset.id));
                        const staleIds = selected === null ? [] : selected.filter((id) => !rosterIds.has(id));
                        const toggle = (id, checked) => {
                          const base = selected === null ? roster.map((preset) => preset.id) : selected;
                          const next = checked ? [...new Set([...base, id])] : base.filter((value) => value !== id);
                          set(entry.key, next, 'presetIds');
                        };
                        const checkbox = (id, label, checked, disabled) => h('label', { key: id, className: 'lcmi-choice' },
                          h('input', { type: 'checkbox', checked, disabled, onChange: (event) => toggle(id, event.target.checked) }),
                          h('span', null, label), h('code', { className: 'lcmi-field-key' }, id)
                        );
                        return h('div', null,
                          h('label', { className: 'lcmi-choice' },
                            h('input', { type: 'checkbox', checked: selection === null, onChange: (event) => set(entry.key, event.target.checked ? null : [], 'presetIds') }),
                            h('span', null, t('configPresetAll'))
                          ),
                          data.presetsAvailable === false ? h('div', { className: 'lcmi-desc' }, t('configPresetUnavailable')) : null,
                          roster.map((preset) => h('div', { key: preset.id },
                            checkbox(preset.id, preset.id === 'claude-code' ? t('configPresetClaude') : (preset.name || preset.id) + (preset.broken ? ' — ' + String(preset.broken) : ''), selection === null || selection.includes(preset.id), false),
                            preset.id === 'claude-code' ? h('div', { className: 'lcmi-desc', style: { margin: '2px 0 8px 24px' } }, t('configPresetClaudeNote')) : null
                          )),
                          staleIds.length === 0 ? null : h('div', { className: 'lcmi-desc', style: { marginTop: '8px' } }, t('configPresetRemoved')),
                          staleIds.map((id) => checkbox(id, id, true, false))
                        );
                      })()
                    : entry.type === 'boolean'
                    ? h('select', {
                        id: 'lcmi-' + entry.key,
                        value: current === undefined ? '' : String(current),
                        onChange: (event) => set(entry.key, event.target.value, 'boolean'),
                        style: { font: 'inherit', fontSize: '12px', padding: '6px 8px', minHeight: '32px', borderRadius: 'var(--lcmi-radius-tile)', border: 'var(--lcmi-line)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)' }
                      },
                        h('option', { value: '' }, '—'),
                        h('option', { value: 'true' }, 'true'),
                        h('option', { value: 'false' }, 'false')
                      )
                    : entry.type === 'json'
                    ? h('textarea', {
                        id: 'lcmi-' + entry.key,
                        rows: 6,
                        spellCheck: false,
                        style: { font: 'inherit', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px', padding: '6px 8px', borderRadius: 'var(--lcmi-radius-tile)', border: 'var(--lcmi-line)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', resize: 'vertical' },
                        value: current === undefined ? '' : typeof current === 'string' ? current : JSON.stringify(current, null, 2),
                        onChange: (event) => set(entry.key, event.target.value, 'json')
                      })
                    : h('input', {
                        id: 'lcmi-' + entry.key,
                        type: entry.type === 'number' || entry.type === 'integer' ? 'number' : 'text',
                        step: entry.type === 'integer' ? '1' : entry.type === 'number' && entry.exclusiveMax === null && entry.min !== null ? 'any' : 'any',
                        min: entry.min ?? undefined,
                        value: current === undefined ? '' : String(current),
                        onChange: (event) => set(entry.key, event.target.value, entry.type)
                      }),
                  entry.risk === null || entry.risk === undefined ? null : h('div', { className: 'lcmi-risk' }, h('strong', null, t('configRisk') + '：'), entry.risk)
                );
              }))
            );
          }),
          // The pair renders last, because it is a DECISION about routing rather
          // than one more number, and the two inputs below it only exist when the
          // decision says "a dedicated model".
          pairEntries.length === 0 ? null : h('div', { key: 'summarization', className: 'lcmi-summary', style: { marginBottom: '22px' } },
            h('div', { className: 'lcmi-sub', style: { marginBottom: '4px' } }, t('configSummarySection')),
            h('div', { className: 'lcmi-desc', style: { marginBottom: '6px' } }, t('configSummaryIntro')),
            h('div', { className: 'lcmi-choices', role: 'radiogroup', 'aria-label': t('configSummarySection') },
              h('label', { className: 'lcmi-choice' },
                h('input', {
                  type: 'radio', name: 'lcmi-summary-mode', value: 'follow',
                  checked: pairNow.mode !== 'custom',
                  onChange: () => setPair({ mode: 'follow' })
                }),
                h('span', null, t('configSummaryFollow'))
              ),
              h('label', { className: 'lcmi-choice' },
                h('input', {
                  type: 'radio', name: 'lcmi-summary-mode', value: 'custom',
                  checked: pairNow.mode === 'custom',
                  // A mode switch must not carry a stale half: entering "custom"
                  // keeps whatever is saved, so a saved pair is editable in place.
                  onChange: () => setPair({ mode: 'custom' })
                }),
                h('span', null, t('configSummaryCustom'))
              )
            ),
            pairNow.mode !== 'custom'
              ? h('div', { className: 'lcmi-desc' }, t('configSummaryFollowNote'))
              : h('div', { className: 'lcmi-fields' }, pairEntries.map(pairField)),
            pairEdit.problem === null
              ? null
              : h('div', { className: 'lcmi-risk', role: 'alert' }, h('strong', null, t('configRisk') + '：'), t(pairEdit.problem === 'pair' ? 'configSummaryPairHint' : 'configSummaryEmptyHint'))
          )
        ),
        h('div', { className: 'lcmi-actions' },
          h('button', {
            type: 'button', className: 'lcmi-btn', 'data-primary': 'true',
            disabled: (!dirty && !pairDirty) || busy, onClick: save
          }, busy ? t('configSaving') : t('configSave')),
          dirty || pairDirty ? h('button', {
            type: 'button', className: 'lcmi-btn',
            onClick: () => { setDraft({}); setPairDraft(null); setStatus(null); }
          }, t('configReset')) : null,
          status === null ? null : h('span', { className: 'lcmi-config-status', 'data-tone': status.tone, role: status.tone === 'error' ? 'alert' : 'status' }, status.text)
        )
      );
    }

    // ── logs view ──────────────────────────────────────────────────────────
    //
    // The host log, read through ONE endpoint:
    //   GET /lcm-insight/logs?scope=plugin|session&id=<id>&limit=100&before=<cursor>
    //   → { scope, sessionId, entries: [{ id, at, level, event, message,
    //        sessionId?, sessionTitle?, details? }], nextCursor }
    // This module owns the URL it asks for, the merge rules that keep a 5 s poll from
    // dropping or duplicating rows, and the four states a log feed can be in (empty,
    // loading, error, paged). The feed is MOUNTED ONLY from the logs tab, so the other
    // tabs never ask the host for a log page.

    /**
     * A timestamp in the READER's zone: `MM-DD HH:MM:SS`, or `'—'` when the value is
     * not a time at all.
     *
     * ONE implementation for the whole panel — the log rows and the checkpoint nodes
     * above both call it. A panel that printed UTC in one place and local time in
     * another would make two surfaces of the same session disagree by eight hours.
     * @param at - ISO string or epoch milliseconds.
     * @returns the local stamp, or `'—'`.
     */
    function localStamp(at) {
      const stamp = typeof at === 'string' || typeof at === 'number' ? new Date(at) : null;
      if (stamp === null || Number.isNaN(stamp.getTime())) return '—';
      const pad = (value) => String(value).padStart(2, '0');
      return pad(stamp.getMonth() + 1) + '-' + pad(stamp.getDate())
        + ' ' + pad(stamp.getHours()) + ':' + pad(stamp.getMinutes()) + ':' + pad(stamp.getSeconds());
    }

    /** The log endpoint. One route, so a typo cannot fork the contract. */
    const LOGS_ROUTE = '/lcm-insight/logs';

    /** Rows asked for per request — the endpoint's own page size. */
    const LOG_PAGE_LIMIT = 100;

    /** Rows kept in the DOM at once. "Load older" converges instead of growing forever. */
    const LOG_ROW_CAP = 500;

    /**
     * Build the request URL.
     * @param scope - `'plugin'` (the whole profile) or `'session'` (one session).
     * @param sessionId - the open session's id; omitted unless the scope needs it.
     * @param before - the cursor for the OLDER page, or null for the head.
     * @param limit - page size, defaulting to {@link LOG_PAGE_LIMIT}.
     * @returns the URL, with the id encoded.
     */
    function logsUrl(scope, sessionId, before, limit = LOG_PAGE_LIMIT) {
      const query = ['scope=' + scope];
      // `id` is the session being read. A missing id is left out rather than sent as
      // the string "null": the endpoint must decide, not accidentally parse a name.
      if (typeof sessionId === 'string' && sessionId !== '') query.push('id=' + encodeURIComponent(sessionId));
      query.push('limit=' + limit);
      if (typeof before === 'string' && before !== '') query.push('before=' + encodeURIComponent(before));
      return LOGS_ROUTE + '?' + query.join('&');
    }

    /**
     * A log timestamp, for the row's first column.
     *
     * Rendered in the READER's zone: the endpoint stamps UTC, and a log is read while
     * correlating it with what happened on this machine — pressing that stamp verbatim
     * reads eight hours off in Asia/Shanghai. An unparseable one prints an em dash
     * instead of "Invalid Date", and the exact instant stays on the row's title.
     * @param at - ISO string or epoch milliseconds.
     * @returns `MM-DD HH:MM:SS` in local time, or `'—'`.
     */
    function logTime(at) {
      // One formatter for the whole panel: see {@link localStamp}. A log is read while
      // correlating it with what happened on this machine, and the endpoint stamps UTC,
      // so pressing that verbatim reads eight hours off in Asia/Shanghai. The exact
      // instant stays on the row's title (see {@link logIso}).
      return localStamp(at);
    }

    /**
     * The canonical instant for the row's title.
     * @param at - ISO string or epoch milliseconds.
     * @returns the source string unchanged (it IS the instant), else the parsed ISO,
     *   else undefined so the attribute is dropped rather than printed as "Invalid Date".
     */
    function logIso(at) {
      if (typeof at === 'string' && at !== '') return at;
      const stamp = typeof at === 'number' ? new Date(at) : null;
      return stamp !== null && !Number.isNaN(stamp.getTime()) ? stamp.toISOString() : undefined;
    }

    /**
     * The level's tone, for the badge.
     * @param level - the host's level string.
     * @returns one of `'error' | 'warn' | 'info' | 'debug' | 'unknown'`. An unfamiliar
     *   level is UNKNOWN, never error: painting a host's custom level red would be a
     *   claim about severity nobody made.
     */
    function logLevelTone(level) {
      const value = typeof level === 'string' ? level.trim().toLowerCase() : '';
      if (value === 'error' || value === 'fatal') return 'error';
      if (value === 'warn' || value === 'warning') return 'warn';
      if (value === 'debug' || value === 'trace') return 'debug';
      if (value === 'info') return 'info';
      return 'unknown';
    }

    /**
     * Fold a fresh HEAD page into what the reader already has.
     *
     * The poll refreshes the newest rows only. Rows the reader loaded beyond the head
     * are kept (deduped by id, since the head overlaps them), and the cursor is the
     * READER's boundary: it moves only when they ask for an older page, so a poll can
     * neither rewind it nor skip past entries they have not seen.
     * @param prev - the feed state.
     * @param page - the response body.
     * @param cap - rows kept in the DOM.
     * @returns the next feed state.
     */
    /**
     * The identity of the log being read.
     *
     * A scope plus the session it names. Two logs with different keys are different
     * FILES: a row, a cursor or a response may only cross between them by being thrown
     * away. The key is what makes an in-flight answer checkable — "is this still the log
     * the reader is looking at?" — so arrival order cannot decide it.
     * @param scope - `'plugin'` or `'session'`.
     * @param sessionId - the session, when the scope is session.
     * @returns a stable string.
     */
    function logsKey(scope, sessionId) {
      return scope === 'session' ? 'session:' + (sessionId ?? '') : 'plugin:';
    }

    /**
     * The key a RESPONSE belongs to, read from its own envelope.
     * @param page - the endpoint's body.
     * @returns the key, or null when the body does not say (an older or broken answer).
     */
    function logPageKey(page) {
      const scope = page?.scope;
      if (scope !== 'plugin' && scope !== 'session') return null;
      return logsKey(scope, typeof page.sessionId === 'string' ? page.sessionId : null);
    }

    /** The feed's initial state: nothing read yet, so it starts by loading. */
    function logFeedState(key = null) {
      return {
        key, entries: [], nextCursor: null, deep: false, capped: false, stale: false, error: null, loading: true
      };
    }

    /** The pager's state, tied to the same key so a stale click cannot clear a fresh one. */
    function logMoreState(key = null) {
      return { key, loading: false, error: null };
    }

    /**
     * Move the feed to the other scope.
     *
     * The two scopes are different FILES, so nothing survives the switch: the rows, the
     * cursor and the `deep` flag all describe the log that was being read. Carrying any
     * of them over would mix two logs and page the wrong one — a cursor from the profile
     * log means nothing in a session log.
     * @param state - `{ scope, feed, more }`, as the view holds it.
     * @param nextScope - the scope asked for.
     * @param sessionId - the open session, required by the session scope.
     * @returns the next `{ scope, feed, more }`, or null when the switch is refused.
     */
    function switchLogScope(state, nextScope, sessionId) {
      if (nextScope !== 'plugin' && nextScope !== 'session') return null;
      if (nextScope === state.scope) return null;
      // Without the id the session scope cannot name a file, so the switch is refused
      // rather than silently reading the profile log under the wrong label.
      if (nextScope === 'session' && (sessionId === null || sessionId === undefined)) return null;
      const key = logsKey(nextScope, nextScope === 'session' ? sessionId : null);
      return { scope: nextScope, feed: logFeedState(key), more: logMoreState(key) };
    }

    function mergeLogPage(prev, page, cap = LOG_ROW_CAP) {
      const entries = Array.isArray(page?.entries) ? page.entries : null;
      // A response without an entries array is not "no logs": it is a broken answer,
      // and wiping the rows would dress that up as an empty log.
      if (entries === null) return { ...prev };
      const key = logPageKey(page);
      // The state's key is authoritative. A response that names a DIFFERENT log is a
      // late answer from the log the reader already left, and merging it would show one
      // file under another's name. Nothing it carries may cross over.
      if (key !== null && prev.key !== null && prev.key !== undefined && key !== prev.key) return { ...prev };
      // "stale" says the ROWS ASKED FOR no longer exist — the log rotated under the
      // cursor. The contract sends it with an empty page and no cursor. The rows on
      // screen stay (they are what the reader is holding), paging stops, and the flag
      // moves so the feed can say "rotated" rather than "this is the oldest entry".
      //
      // The test is strict (`=== true`) because the field is OPTIONAL: a normal page
      // carries `undefined`, which must never be read as a truthy rotation signal.
      // Any rows a contradictory answer also carries are kept — a flag is not a licence
      // to drop data.
      if (page.stale === true) {
        const seen = new Set(entries.map((entry) => entry.id));
        const kept = prev.entries.filter((entry) => !seen.has(entry.id));
        return {
          entries: entries.concat(kept).slice(0, cap),
          nextCursor: null,
          deep: prev.deep === true,
          capped: prev.capped === true,
          stale: true,
          key: prev.key ?? key,
          error: null,
          loading: false
        };
      }
      const seen = new Set(entries.map((entry) => entry.id));
      const kept = prev.entries.filter((entry) => !seen.has(entry.id));
      // A good head answer is the way OUT of a rotation: the reader did what the note
      // asked, so the fresh page's cursor becomes the boundary again and the flag drops.
      // Without this the note would outlive its own advice and paging would stay dead.
      const recovered = prev.stale === true;
      return {
        // Newest first, so the cap drops the OLDEST tail — a head that grew must never
        // evict the rows that just arrived.
        entries: entries.concat(kept).slice(0, cap),
        nextCursor: recovered
          ? (page.nextCursor ?? null)
          : (prev.deep === true ? prev.nextCursor : (page.nextCursor ?? null)),
        deep: recovered ? false : prev.deep === true,
        capped: prev.capped === true,
        stale: false,
        key: prev.key ?? key,
        error: null,
        loading: false
      };
    }

    /**
     * Fold an OLDER page in, the "load older" path.
     * @param prev - the feed state.
     * @param page - the response body.
     * @param cap - rows kept in the DOM.
     * @returns the next feed state, with `deep` set so polls stop moving the cursor.
     */
    function appendLogPage(prev, page, cap = LOG_ROW_CAP) {
      const entries = Array.isArray(page?.entries) ? page.entries : null;
      if (entries === null) return { ...prev };
      const key = logPageKey(page);
      // "Load older" is the same rule as the poll: the page must belong to the log on
      // screen. A click that raced a scope switch is dropped, not appended.
      if (key !== null && prev.key !== null && prev.key !== undefined && key !== prev.key) return { ...prev };
      // The cursor this click carried no longer points at anything: the file rotated.
      // Paging STOPS here — the old contract answered a lost cursor with the newest page,
      // which turned "load older" into an endless loop. The reason is recorded so the
      // feed can say "rotated", never "this is the oldest entry", and any rows the answer
      // still carries are appended rather than thrown away.
      if (page.stale === true) {
        const seen = new Set(prev.entries.map((entry) => entry.id));
        const fresh = entries.filter((entry) => !seen.has(entry.id));
        return {
          entries: prev.entries.concat(fresh).slice(0, cap),
          nextCursor: null,
          deep: true,
          capped: false,
          stale: true,
          key: prev.key ?? key,
          error: null,
          loading: false
        };
      }
      const seen = new Set(prev.entries.map((entry) => entry.id));
      const fresh = entries.filter((entry) => !seen.has(entry.id));
      const room = Math.max(0, cap - prev.entries.length);
      const took = fresh.slice(0, room);
      const filled = prev.entries.length + took.length >= cap;
      return {
        entries: prev.entries.concat(took),
        // When the DOM is full the feed ENDS: advancing the cursor to a page that will
        // never be rendered would silently skip those rows on the next click.
        nextCursor: filled ? null : (page.nextCursor ?? null),
        deep: true,
        capped: filled,
        stale: prev.stale === true,
        key: prev.key ?? key,
        error: null,
        loading: false
      };
    }

    /**
     * One log line.
     *
     * Time and level are the only aligned columns; the message takes the row and wraps.
     * `details` is a native disclosure, so it is keyboard operable and needs no state.
     * @param entry - one entry from the endpoint.
     * @param showSession - true for the profile scope, where a row may name its session.
     * @returns the row element.
     */
    /**
     * A session id, shortened for a badge.
     *
     * A full id is a forty-character wall that pushes the event name off the row. The
     * badge keeps the id's own prefix (which is the part a reader recognizes) plus the
     * first eight payload characters; the full value never leaves the title attribute.
     * @param id - a session id such as `session-1a2b3c4d…`.
     * @returns `session-1a2b3c4d` for that id, the whole id when it is already short.
     */
    function shortSessionId(id) {
      const match = /^([a-z]+-)([\s\S]*)$/u.exec(id);
      const prefix = match === null ? '' : match[1];
      const rest = match === null ? id : match[2];
      return prefix + rest.slice(0, 8);
    }

    /**
     * What the session badge shows, and what it keeps for hover.
     *
     * A readable title wins, because it is the thing a human can scan. Without one the
     * badge falls back to a SHORT code rather than the raw id. Either way the title
     * attribute carries the full id, so nothing is lost — it is one hover away.
     * @param entry - one log entry.
     * @returns `{ text, title }`, or null when the entry names no session at all.
     */
    function sessionLabel(entry) {
      const id = typeof entry.sessionId === 'string' && entry.sessionId !== '' ? entry.sessionId : null;
      const title = typeof entry.sessionTitle === 'string' && entry.sessionTitle !== '' ? entry.sessionTitle : null;
      if (title === null && id === null) return null;
      if (title !== null) return { text: title, title: id === null ? title : title + ' · ' + id };
      return { text: shortSessionId(id), title: id };
    }

    function LogRow({ entry, t, showSession }) {
      const details = entry.details === null || entry.details === undefined
        ? null
        : (typeof entry.details === 'string' ? entry.details : JSON.stringify(entry.details, null, 2));
      // The profile scope is the only one where a row needs to say WHICH session it came
      // from; under the session scope the answer is the tab itself.
      const label = showSession === true ? sessionLabel(entry) : null;
      const tone = logLevelTone(entry.level);
      return h('div', { className: 'lcmi-log', 'data-level': tone },
        h('div', { className: 'lcmi-log-head' },
          // The face is local, the title keeps the instant: a reader who needs to match a
          // host-side timestamp can still read the UTC value it came from.
          h('span', { className: 'lcmi-log-time', title: logIso(entry.at) }, logTime(entry.at)),
          h('span', { className: 'lcmi-log-level', 'data-level': tone }, entry.level ?? '—'),
          h('span', { className: 'lcmi-log-event lcmi-mono', title: entry.event ?? undefined }, entry.event ?? '—'),
          label === null
            ? null
            : h('span', { className: 'lcmi-log-session', title: label.title }, label.text)
        ),
        h('div', { className: 'lcmi-log-msg' }, entry.message ?? ''),
        details === null
          ? null
          : h('details', { className: 'lcmi-log-details' },
              h('summary', null, t('logsDetails')),
              h('pre', { className: 'lcmi-mono' }, details)
            )
      );
    }

    /**
     * The feed's body: scope switch, rows, and the four states, with no fetching.
     *
     * Split from {@link LogsView} on purpose — this half is a pure function of the
     * feed state, which is what makes the empty/error/paged rendering testable without
     * a network.
     * @returns the feed element tree.
     */
    function LogsFeed({ t, scope, sessionId, entries, nextCursor, error, loading, more, capped, stale, cap, onScope, onMore, onRetry }) {
      const scopeButton = (value, label, disabled, title) => h('button', {
        type: 'button',
        'aria-pressed': scope === value ? 'true' : 'false',
        disabled: disabled === true ? true : undefined,
        title,
        onClick: () => onScope(value)
      }, label);
      return h('div', { className: 'lcmi-logs' },
        h('div', { className: 'lcmi-logs-bar' },
          h('div', { className: 'lcmi-seg', role: 'group', 'aria-label': t('logsScope') },
            scopeButton('plugin', t('logsPlugin'), false, t('logsPlugin')),
            scopeButton('session', t('logsSession'), sessionId === null, sessionId === null ? t('logsNoSession') : t('logsSession'))
          ),
          h('span', { className: 'lcmi-note' },
            // The cap is stated, so "load older" never looks broken when it stops.
            entries.length + ' ' + t('logsCount')
            + (entries.length >= cap ? ' · ' + t('logsCapped') + ' ' + cap + ' ' + t('logsCount') : '')
          )
        ),
        error !== null && error !== undefined
          ? h('div', { className: 'lcmi-msg', 'data-tone': 'error', role: 'alert' },
              error,
              h('button', {
                type: 'button', className: 'lcmi-btn', style: { marginLeft: '10px' },
                onClick: onRetry
              }, t('refresh'))
            )
          : loading && entries.length === 0
            ? h('div', { className: 'lcmi-msg' }, t('loading'))
            : entries.length === 0
              ? h('div', { className: 'lcmi-note' }, t('logsEmpty'))
              : h('div', { className: 'lcmi-logs-list' },
                  entries.map((entry) => h(LogRow, {
                    key: entry.id, entry, t, showSession: scope === 'plugin'
                  }))
                ),
        entries.length === 0
          ? null
          : h('div', { className: 'lcmi-logs-more' },
              nextCursor === null || nextCursor === undefined
                // Three different reasons for "no page button", and they must not be
                // worded alike: rotated away (the rows are GONE, refresh helps), the row
                // cap (the rows exist, the DOM is full), or the actual oldest entry.
                ? h('span', { className: 'lcmi-note' },
                    stale === true
                      ? t('logsStale')
                      : capped === true
                        ? t('logsCapped') + ' ' + cap + ' ' + t('logsCount')
                        : t('logsEnd'))
                : h('button', {
                    type: 'button', className: 'lcmi-btn', disabled: more.loading === true,
                    onClick: onMore
                  }, more.loading === true ? t('logsLoadingMore') : t('logsMore')),
              // Rotation is the one dead end with a way out, so it carries the action.
              stale === true
                ? h('button', { type: 'button', className: 'lcmi-btn', onClick: onRetry }, t('refresh'))
                : null,
              more.error !== null && more.error !== undefined
                ? h('span', { className: 'lcmi-note', 'data-tone': 'error', role: 'alert' }, more.error)
                : null
            )
      );
    }

    /**
     * The logs tab: the only place that asks the host for a log page.
     *
     * Owns the scope, the head page, the poll and the cursor. The poll runs while this
     * component is MOUNTED — PanelBody mounts it only for `tab === 'logs'` — and the
     * effect aborts the in-flight read and clears its timer on unmount, so leaving the
     * tab stops the traffic instead of leaving a timer behind.
     * @returns the feed element tree.
     */
    function LogsView({ t, sessionId }) {
      const [scope, setScope] = useState('plugin');
      // The key names the log on screen: scope plus the session it reads. It is the one
      // piece of identity every async answer is checked against, so a late response for
      // a log the reader left can never be merged into the one they are reading.
      const key = logsKey(scope, scope === 'session' ? sessionId : null);
      const [feed, setFeed] = useState(() => logFeedState(key));
      const [more, setMore] = useState(() => logMoreState(key));
      const [nonce, setNonce] = useState(0);
      // The head effect holds its own controller; the pager needs a shared box so the
      // effect's cleanup can abort a pending "older page" when the key changes.
      const moreController = useRef(null);
      const keyRef = useRef(key);
      // One builder for both reads, so the head and an older page cannot drift apart.
      const urlFor = (before) => logsUrl(scope, scope === 'session' ? sessionId : null, before);
      const head = urlFor(null);

      // A different key is a different log, so the feed is cleared.
      //
      // This is a SAFETY NET for a key change that did not come with a remount: a scope
      // switch is already applied synchronously in changeScope (the click handler's
      // setState is flushed before paint), and a SESSION switch unmounts this component
      // through its React key — so its state is rebuilt from logFeedState with no stale
      // frame. Keeping the effect covers any path that leaves rows and key out of step.
      useEffect(() => {
        keyRef.current = key;
        setFeed((prev) => (prev.key === key ? prev : logFeedState(key)));
        setMore((prev) => (prev.key === key ? prev : logMoreState(key)));
      }, [key]);

      useEffect(() => {
        let live = true;
        const controller = new AbortController();
        const load = async () => {
          try {
            const response = await fetch(head, { credentials: 'same-origin', signal: controller.signal });
            const body = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(body.error ?? 'HTTP ' + response.status);
            if (!live) return;
            // mergeLogPage refuses a page whose envelope names another log, so an
            // answer that arrives out of order is dropped even here.
            setFeed((prev) => mergeLogPage(prev, body, LOG_ROW_CAP));
          } catch (error) {
            if (!live || controller.signal.aborted) return;
            setFeed((prev) => ({ ...prev, error: String(error.message ?? error), loading: false }));
          }
        };
        load();
        // The tab's own poll: nothing outside this component asks for a log page.
        const timer = setInterval(load, REFRESH_MS);
        return () => {
          live = false;
          controller.abort();
          clearInterval(timer);
          // The log is leaving the screen: a pending older page belongs to it too.
          if (moreController.current !== null) {
            moreController.current.abort();
            moreController.current = null;
          }
        };
      }, [head, nonce]);

      const changeScope = (next) => {
        // One transition function decides everything: which switches are legal, and
        // that a legal one starts from an EMPTY feed with no cursor from the old scope.
        const moved = switchLogScope({ scope, feed, more }, next, sessionId);
        if (moved === null) return;
        if (moreController.current !== null) {
          moreController.current.abort();
          moreController.current = null;
        }
        keyRef.current = moved.feed.key;
        setScope(moved.scope);
        setFeed(moved.feed);
        setMore(moved.more);
      };

      const loadMore = async () => {
        if (feed.nextCursor === null || more.loading) return;
        // The key at CLICK time. Everything this request produces is applied only if
        // that is still the key on screen when it lands.
        const requested = keyRef.current;
        const controller = new AbortController();
        if (moreController.current !== null) moreController.current.abort();
        moreController.current = controller;
        setMore((prev) => (prev.key === requested ? { ...prev, loading: true, error: null } : prev));
        try {
          const response = await fetch(urlFor(feed.nextCursor), { credentials: 'same-origin', signal: controller.signal });
          const body = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(body.error ?? 'HTTP ' + response.status);
          if (keyRef.current !== requested) return;
          setFeed((prev) => appendLogPage(prev, body, LOG_ROW_CAP));
          setMore((prev) => (prev.key === requested ? logMoreState(requested) : prev));
        } catch (error) {
          if (controller.signal.aborted || keyRef.current !== requested) return;
          setMore((prev) => (prev.key === requested
            ? { ...prev, loading: false, error: String(error.message ?? error) }
            : prev));
        }
      };

      return h(LogsFeed, {
        t,
        scope,
        sessionId,
        entries: feed.entries,
        nextCursor: feed.nextCursor,
        error: feed.error,
        loading: feed.loading,
        more,
        capped: feed.capped === true,
        stale: feed.stale === true,
        cap: LOG_ROW_CAP,
        onScope: changeScope,
        onMore: loadMore,
        onRetry: () => setNonce((n) => n + 1)
      });
    }

    function PanelBody({ t, sessionId, session, config, app }) {
      const [tab, setTab] = useState('app');
      const active = tab === 'config' ? config : tab === 'app' ? app : session;

      const body = (() => {
        // The logs feed owns its own read AND its own poll, so it is mounted before the
        // generic endpoint states below: those describe app/session/config, and a logs
        // request must never be made on their behalf.
        // `key` is the SESSION identity, not the scope. A passive effect reset lands
        // after paint, so one frame would still carry the previous session's rows; a
        // React key unmounts the feed instead, and its state is rebuilt from
        // logFeedState before the first paint. A scope switch is different: it happens
        // inside a click handler, where setState is already applied before paint.
        if (tab === 'logs') return h(LogsView, { key: sessionId ?? 'no-session', t, sessionId });
        if (active.error !== null && active.data === null) {
          return h('div', { className: 'lcmi-msg', 'data-tone': 'error', role: 'alert' }, t('offline') + ' (' + active.error + ')');
        }
        if (active.loading && active.data === null) return h('div', { className: 'lcmi-msg' }, t('loading'));
        if (tab === 'config') return h(ConfigView, { t, state: config, onSaved: config.reload });
        if (tab === 'app') {
          if (app.data === null) return h('div', { className: 'lcmi-msg' }, t('loading'));
          return h(AppView, { data: app.data, t, config: config.data });
        }
        if (sessionId === null) return h('div', { className: 'lcmi-msg' }, t('noSession'));
        if (session.data === null) return h('div', { className: 'lcmi-msg' }, t('loading'));
        return h(SessionView, { data: session.data, t });
      })();

      const retry = () => {
        if (tab === 'config') config.reload();
        else if (tab === 'app') app.reload();
        else session.reload();
      };
      const failed = active.error !== null;

      return h(React.Fragment, null,
        h('div', { className: 'lcmi-tabs', role: 'tablist' },
          h('button', {
            className: 'lcmi-tab', role: 'tab', type: 'button',
            'aria-selected': tab === 'app' ? 'true' : 'false',
            onClick: () => setTab('app')
          }, t('app')),
          h('button', {
            className: 'lcmi-tab', role: 'tab', type: 'button',
            'aria-selected': tab === 'session' ? 'true' : 'false',
            onClick: () => setTab('session')
          }, t('session')),
          h('button', {
            className: 'lcmi-tab', role: 'tab', type: 'button',
            'aria-selected': tab === 'config' ? 'true' : 'false',
            onClick: () => setTab('config')
          }, t('config')),
          h('button', {
            className: 'lcmi-tab', role: 'tab', type: 'button',
            'aria-selected': tab === 'logs' ? 'true' : 'false',
            onClick: () => setTab('logs')
          }, t('logs')),
          // A manual retry, because the panel is read-only and there is no other
          // way to recover from a failed read: the poll is every 5 s but a failure
          // that repeats is indistinguishable from a panel that stopped trying.
          // The button is only live-looking when it can do something.
          tab === 'logs' ? null : h('button', {
            type: 'button',
            className: 'lcmi-retry',
            'data-failed': failed ? 'true' : 'false',
            onClick: retry,
            title: t('refresh'),
            'aria-label': t('refresh')
          },
            (active.loading ? '…' : '↻'),
            h('span', null, t('refresh'))
          )
        ),
        body
      );
    }

    /**
     * The Session the panel is describing.
     *
     * `retainedBy.mainView > 0` marks the session the conversation column is
     * holding, which is the one a statistics panel should describe. Subscribed, so
     * opening a different session moves the panel with it.
     * @param sessions - the client `sessions` service.
     * @returns the active session id, or null when none is mounted.
     */
    function useActiveSessionId(sessions) {
      const read = useCallback(() => {
        try {
          const list = sessions?.list?.getSnapshot?.();
          if (list === undefined || list === null) return null;
          const row = Object.values(list.byId ?? {}).find((candidate) => (candidate?.retainedBy?.mainView ?? 0) > 0);
          return typeof row?.id === 'string' ? row.id : null;
        } catch {
          return null;
        }
      }, [sessions]);
      const [id, setId] = useState(read);
      useEffect(() => {
        if (sessions?.list?.subscribe === undefined) return undefined;
        const unsubscribe = sessions.list.subscribe(() => {
          const next = read();
          setId((previous) => (previous === next ? previous : next));
        });
        setId(read());
        return unsubscribe;
      }, [sessions, read]);
      return id;
    }

    return {
      // `uiConversation` is where a Chat Node Definition is registered; the package
      // already declares it in `dsh.client.inject`, so naming it here makes the
      // dependency real instead of a `ctx.get` probe.
      inject: ['slots', 'locale', 'sessions', 'uiConversation'],
      apply(ctx) {
        ctx.effect(function* () {
          yield ctx.locale.register(NS, DICT);
          const t = ctx.locale.bind(NS);

          // A View tab beside 轨迹 and 上下文: `conversation.view` is the row that
          // carries those, and its registration receives an `inject(sessionId)`
          // callback, so the tab is handed the session it is showing instead of
          // hunting for it. That is the placement the operator meant by "编队标签页".
          yield ctx.slots.inject(VIEW_SLOT, () => ctx.slots.register(
            {
              name: VIEW_SLOT,
              id: PLUGIN,
              order: 30,
              locale: NS,
              label: () => t('view'),
              inject: (sessionId) => ({ sessionId })
            },
            (props) => h(Panel, { ...props, t, variant: 'view' })
          ));

          // The sidebar entry and its panel. ui-sidebar's `syncPanels` reads
          // `entriesOfSlot("sidebar.panellist")` and needs `id`, `order` and `label`;
          // selecting the row then dispatches `main` by that same `id`. Two rows, one
          // id — an entry alone opens nothing and a panel alone has no row.
          yield ctx.slots.inject(ENTRY_SLOT, () => ctx.slots.register(
            { name: ENTRY_SLOT, id: PLUGIN, order: 30, label: () => t('view'), locale: NS },
            SidebarGlyph
          ));

          yield ctx.slots.inject(PANEL_SLOT, () => ctx.slots.register(
            { name: PANEL_SLOT, key: PLUGIN, locale: NS },
            (props) => h(Panel, { ...props, t, variant: 'panel', sessions: ctx.sessions })
          ));

          // The compaction progress row is a Chat contribution, not a panel one: it
          // registers into the Chat flow's keyed node slot under its OWN kind, so the
          // host's `compaction` renderer is never replaced. Both halves are optional
          // — a profile without the conversation service simply gets the panel.
          const conversation = (() => {
            try { return ctx.uiConversation ?? undefined; } catch { return undefined; }
          })();
          ctx.effect(() => installProgressStyle());
          if (typeof conversation?.events?.register === 'function') {
            ctx.effect(() => conversation.events.register(createProgressDefinition()));
          }
          ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
            { name: 'conversation.chat.node', key: PROGRESS_KIND, locale: NS },
            CompactionProgressRow
          ));
        });
      }
    };
  }
});
