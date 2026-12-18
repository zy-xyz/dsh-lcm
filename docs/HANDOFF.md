# 工作交接与会话工作记录

更新时间：2026-12-14 20:17 +08:00（本节为本轮部署安装状态；下方历史段保留但已失效处已标注，不得将旧数字当作当前结果）

## 当前状态（跨会话先看本节）

- **源码工作树与发布**：分支 `feature/async-manual-compact`，本次发布 SHA `74310993345afcb0ff90dc45af6929ea56e26636` 已推送 master。未跟踪 `core` 来源未明，禁止读取、删除或提交；最终验证快照已排除 `core`、`.git` 和 `node_modules`。
- **最终集成回归**：在隔离的 DSH `0.3.0-rc.1` 依赖快照中执行；快照归档 `/tmp/dsh-lcm-rc1-final-20261214T073441Z-20360/source-snapshot.tar`，SHA-256 `3898eede0ff765e1b41b9d0c831ca00dc7cce7c12bb4921b8924a09e576d8f83`，270个源码文件的逐文件哈希清单同目录。TAP：999 total，955 pass、0 fail、0 cancelled、44 skipped；skipped保持原环境条件，未计入pass。`npm run check`、`node --check client.js`、`git diff --check`、`npm pack --dry-run --json` 均 exit 0。包为 `dsh-lcm@0.43.3`，52 files，unpackedSize 1,605,644 bytes；包内容检查未包含 core/node_modules/.git/.env/session/private-key。临时scratch和依赖链接已清理。原始TAP/status/pack日志在上述快照目录。
- **真实 DSH runner**：独立 review 与复跑 PASS（`npm run test:dsh`，DSH 0.3.0-rc.1）。真实runProfile/Agent/command registry；唯一`/compact`，busy请求accepted；`auto=false`下fake local LLM准备8叶，真实下一次`agent/pre-step`触发一次`Session.append(array)`共32事件，带`sourceCommandId`，flush后真实重开JSONL并逐事件payload deepEqual，8个summary可见；经产品`lcm_expand`恢复shadowed seq 9的原文15,030字符；`compactNow()` busy拒绝；shutdown后后台map清零、worker/supervisor清理通过。未使用付费网络。profile无webServer，真实recall tool由runner显式注册同一产品定义；未做浏览器端点验收。当前两个旧RC1 runner在`scripts/`，仅`npm run test:dsh[:owner]`显式授权执行；默认`npm test`限定于`test/*.test.js`，零spawn拒绝回归通过。t13记录的旧自动发现曾启动profile的失败证据保留。
- **owner/手动压缩审查**：独立PASS；真实双isolated preset+root Agent+PTC路由及foreign-owner拒绝通过，单测与multi-engine专项通过。serial marker排除当前in-flight叶后已独立3/3通过。所有者查询仍fail-closed；`compactNow()` idle-only契约未放宽。
- **前端进度显示**：独立复核PASS；RC1 scratch 35/35，0 fail/cancel/skip。已压、计划总量、另有已准备独立解析；仅当replacement provenance的`sourceEventSeqs`为数组且包含当前summary序号时才promote；显示“已替换 / 持久化未确认”。仅同ID `compaction/end` 明确带error才显示失败，无end/无error不宣称flush成功。真实浏览器视觉验收尚未做，部署前页面需重载/Host HMR后核验。
- **RC1 benchmark fixture**：用户授权同步后，`bench/fixtures/basic-instruction.txt` 已精确匹配安装版`@deepseek-ai/dsh-compaction-basic@0.3.0-rc.1`，byte parity专项2/2且独立review PASS。旧prompt原字节保存为`basic-instruction.pre-rc1.txt`；metadata记录源入口/哈希、旧prompt与历史三个benchmark结果的哈希。旧结果仍明确是旧prompt历史数据，未覆盖。真实RC1模型benchmark未运行；原模型路由与费用未确认，不能宣称benchmark已完成。
- **Redis：未验收、未迁移、未切换**。binary mapping独立PASS，但测试使用真实redis@5.12.5 TCP/RESP loopback fixture，不是生产Redis；反向Redis→SQLite静态迁移独立PASS、16/16，仍有明确的pathname ABA窄竞态限制。真实Redis Lua/持久化/容量/迁移回读端到端未验证。
- **SQLite只读容量证据**：一致快照唯一identity `f1bca64ee9efbe4299669cf66465d2b2e8fd3a1b523a9280d55510bc835a6c67`，178,724 rows，`SUM(length(vec))=1,098,080,256` bytes，6,144 bytes/row；model `mistral-proxy/codestral-embed`、dim1536、float32/little/retrieval。SQLite文件大小1,591,291,904 bytes不等于payload。迁移preview估值约1,409,202,996 bytes，不是Redis实测占用/容量证明。无生产向量写入、无Redis后端切换。
- **发布与用户授权**：用户已授权发布和安装 0.43.3；该授权不扩展为真实Redis迁移/切换、embedding更换、压缩参数更改。GitHub推送认证已确认：`GH_CONFIG_DIR=/home/agent/.dsh/agent-gh` 的有效身份为 `zy-xyz`，`gh api user` exit 0；无需用户再次登录，不读取 `hosts.yml` 或输出token。自动压缩真实生命周期E2E未通过/未验证，用户选择豁免本次部署门禁；不得记录成E2E通过。
- **web profile 安装状态（2026-12-14 20:03–20:17 +08:00）**：Plugin Manager 对固定来源 `github:zy-xyz/dsh-lcm#74310993345afcb0ff90dc45af6929ea56e26636` 执行一次 `install_bundle`，返回 `stage=enable`、`changed=true`、`bundle=dsh-lcm`、`version=0.43.3`、`packageResult.exitCode=0`，但 `application=restart-required`、`restartReason=unmanaged-plugin`；`nextStep` 要求重启DSH后应用。故**磁盘安装成功，运行时尚未生效**。未重启/重载；web DSH PID 110仍自2026-12-14 09:52:21运行。用户既有规则要求任何必要服务重启先说明影响并取得本次明确同意；在取得同意前不重启。未在部署后运行新测试或真机验证，也未变更真实会话。
- **部署备份与校验**：安装前备份目录 `/home/agent/.dsh/backups/pre-dsh-lcm-0.43.3-20261214T200304+0800`（权限0700）。当前 `package.json` SHA-256 `d3dcb666e247e3088ebcaed950fa4ab9cf8d2613564e3296d25f036f6074561b`；`pnpm-lock.yaml` `e7453c32dbf6a8e4e9bef66030b26d25f9b2e270f08147ff186de77fd4d65a36`；`cordis.yml` `c300dcf2ebc5f02062d6591268d29d3db6fe45e0cb138f5467276fe2ba06076e`；`cordis.patch.yml` `caf68c3294fd921b32900f5741318b0da36007902713656ec731d9a8b955511d`；`patches/dsh-subagent-default-model@2.4.0.patch` `2818ba66f9949e6c52de931365975598931f6c9caa45a43aed333658e6273ed8`；`/home/agent/.dsh/lcm-live.json` `fd4f8ad5fca0ae2d07be7a19b374aa39fcb5c4fbb9b5fb66a381fbb1e6133171`。现有备份中前两项安装前SHA分别为 `69af1a9695ba2cda8386e341383d115ed61e82c45b7c62e0c44fd0fc9e99c1d9`、`143bf8b0ab1e5d88f5f7ea8882ec5cc42b70ec12836f9b1e7b03fe0f797ff8b2`；三项 profile 配置与 patch、live配置哈希前后未变。package.json与锁文件仅按安装产生变化，锁定到目标commit；已读 `dsh-lcm/package.json` 版本为0.43.3。安装输出另提示56项peer dependency issues、`node-domexception@1.0.0` deprecated、5项包等待pnpm approve；Plugin Manager warnings字段为空。未处理这些非阻断提示。
- 由主代理维护本文件；遇到下方旧记录与本节冲突时以本节和后续实测为准。下一步只需等待用户决定是否安排所需重启；禁止重复安装、部署后测试、Redis切换或改参数。

## Redis 后端启用准备（用户新增目标）

- 用户要求“准备打开Redis后端”，目前仅授权准备/预检：先不切配置、不迁移生产向量、不重启或增配Redis。
- 范围是向量后端：保持embedding模型、维度和identity，不重新生成向量，不替换DSH append-only会话日志。
- redis-topology-audit / redis-backend-integrator 均因 UNSUPPORTED_REASONING_EFFORT 在执行前失败；一次恢复仍失败，未形成结果。不再忙轮询重派。已启动redis-enable-preflight做本地配置/迁移API与SQLite只读聚合预检。
- 主代理完成远程只读现场检查：授权主机fnos，容器redis，镜像redis:alpine，Redis8.12.2；container memory limit805306368（768MiB）；maxmemory536870912（512MiB），noeviction，used_memory约1997288 bytes。
- 持久化AOF yes、appendfsync everysec；RDB900 1；aof_last_write_status/aof_last_bgrewrite_status/rdb_last_bgsave_status均ok。everysec有掉电损失窗口，不代表零数据丢失。INFO keyspace当前为空，16个DB；未执行任何键写入/清空或容器重启。
- 连接：本机到192.168.2.183:6379 TCP timeout；fnos实际tun0地址10.126.126.4，本机连接10.126.126.4:6379无AUTH PING返回NOAUTH，网络可达。tls-port=0，无TLS。独立DB/prefix可隔离数据但不隔离maxmemory。
- 鉴权只在fnos shell读取既有/vol3/1000/docker/redis/.env并经REDISCLI_AUTH传入redis-cli，未显示密码或带凭据URL；不要将该env文件内容放入交接文档。
- backend=redis禁止再套读缓存，后端故障fail-closed不回写SQLite；需要显式迁移容量preview/verify且保持原embedding身份。代码connectRedisFromEnv默认requiredBytes=1300000000，512MiB现限额连此默认门槛也不能满足。实际源库大小仍待聚合确认，不能先切空Redis触发重生成。
- redis-enable-preflight只读审计已结束；Web profile安装redis/@redis/client 5.12.5。当前binary mapping已修并通过模拟RESP API专项，但未证明真实socket回环。
- 源库 /home/agent/.dsh/.lcm-vectors/vectors-1536.sqlite，代理stat=1577717760 bytes，无-wal/-shm；这是文件大小，不等于raw vector bytes。唯一COUNT/SUM全库聚合前台120s超时，无job_id；ps确认无查询残留，未重复大查询，准确行数/raw bytes仍未知。
- 迁移仅有SQLite→Redis的preview/migrate/verify programmatic exports，旧bench/migrate-vectors.mjs不是当前Redis CLI；没有Redis→SQLite反向迁移API/CLI。切回旧SQLite不能自动保留切换后的Redis增量，须先设计导出/回灌或只读试用窗口，不能承诺无损一键回滚。
- Redis准备状态更新（2026-12-14 10:38）：用户已明确要求继续执行“加大Redis容量、修二进制映射、实现反向迁移”。
- 已并行派 redis-capacity：只在fnos主机安全备份后提升Redis容器/maxmemory容量；不切dsh配置、不迁移数据；不够宿主资源则停。当前实例核实为512MiB/768MiB，需至少1.5GiB maxmemory才越过1.3e9容量门。
- 已派 redis-binary-fix：代码和测试修复node-redis RESP_TYPES.BLOB_STRING→Buffer，禁止真实Redis写入。
- 已派 redis-reverse-migration：显式Redis→新/空SQLite的plan/apply/resume/verify，无生产数据操作。
- 原生产Redis扩容后独立复核：running/healthy，mem_limit=2147483648，PING=PONG，DB0…DB15均DBSIZE=0，maxmemory=1610612736、noeviction，AOF everysec、RDB900 1，持久化健康。INFO `rdb_last_load_keys_loaded=134`，但全部DB当前为空；已只读检查排除数据仍在其它DB及启动时过期（expired=0），其后134键如何从当前状态消失无法确定；不得据此猜测为过期或清除。未扫描键值、未清理/写入任何Redis数据。
- 扩容实际改动已核实仅fnos compose两项 maxmemory 512mb→1536mb、mem_limit 768m→2g，compose新SHA daf6796d；仅重建redis，data挂载未变。备份 `/vol3/1000/docker/redis/docker-compose.yml.bak.20261214-104938` 与 `.env.bak.20261214-104938`。
- 向量源SQLite `/home/agent/.dsh/.lcm-vectors/vectors-1536.sqlite` size=1,577,717,760 bytes、无-wal/-shm；只读COUNT/SUM大查询120s超时、无job遗留，实际rows/raw vector bytes仍未知，切换前必须统计并过容量门禁。
- 已修 `connectRedisFromEnv` 用 RESP_TYPES.BLOB_STRING→Buffer，仅vector hash读取走mapped client；connect失败也quit并保留原始错误。nodeRedisEquivalent为模拟RESP语义的单测，不是真node-redis socket/Redis回环。direct redisClient/_redisClientFactory绕过connector，须保证传入客户端自身binary-safe。专测代理报告18/18；主代理在隔离RC1依赖快照复跑Redis backend+cache+migrations共19/19，未接触真实Redis数据。
- 已实现 Redis→SQLite plan/apply/resume/verify 的静态快照导出，绑定profile/版本和每条向量/metadata摘要，SOURCE_CHANGED拒绝混合快照，vector/meta/cursor同事务、目标须新/显式空库且不可覆盖生产库，失败保留Redis源。专项9/9；没有Redis→SQLite自动双向同步，生产回滚未实测。
- 独立审查仍 NEEDS_REVISION(P2)：`src/vector-store-migration.js:220-231` 检查目标path后再按路径打开，目标inode未绑定，存在TOCTOU/意外目标路径风险（未证明可覆盖常规非空生产库）；`assertTarget`对index/列约束验证不足。返修正在进行，未闭环前不要用反向迁移处理生产向量。
- 禁止绕过容量门禁或切空Redis触发embedding重生成；Redis后端配置未切换、未迁移向量。
- DSH runner已实际交付且根代理重复跑通过，细节见上文；release测试夹具只修两个文件，未全量重跑。
- 原发布任务继续由dsh-reusable-test与lcm-release-check处理；Redis启用另设门禁，不能把发布授权视作生产数据迁移授权。

## 历史记录

## 工作区与基线

- 仓库工作树：`/home/agent/workspaces/lcmx-study/dsh-lcm-compact-takeover`
- 分支：`feature/async-manual-compact`
- 基线 HEAD：`99c958d675a3603054705b1df23404d63c857d44`
- 当前工作区有未提交改动；本任务范围只在此隔离分支。不要提交、推送、部署或重启，除非用户另行授权。
- 工作树有未跟踪文件 `core`（ELF core dump，约 200–904 MB 报告值随检查口径不同）。来源未确定；不要读取内容、删除或纳入提交。
- 临时 `node_modules` 软链已移除。需要测试时，可临时链接已安装依赖，结束后必须删除。

## 当前目标

1. 接管官方 DSH `/compact`：唯一命令注册；忙时接受后台制备；只在当前 owner 的安全 pre-step 边界整批原子提交；保留 `compactNow()` idle-only。
2. 修复阈值配置缺字段导致启动失败：补上四档默认值与回归测试，不改生产配置。
3. 在隔离 headless DSH 环境做启动/功能冒烟验收；不触碰真实生产 profile/session，不调用付费模型。

## 已实现（未提交）

变更文件（本次功能开发）：

- `cordis.patch.yml`：停用 host-plane 官方 `command-compact` 行。
- `gate/index.js`：在动态 preset 的 compaction group 内停用官方命令行，同时保留 LCM engine、tool-result-pruner 和其余节点。
- `src/command.js`：只在 search/default command row 注册唯一 `compact`；handler 从 `invocation.agent.ctx.get('compaction')` 获取目标 agent 的 scoped engine，并调用 `requestBackgroundCompaction(agent, signal, commandId)`；embed row 不重复注册。
- `src/index.js`：显式后台请求 API；复用 background job/atomicBatch；UI request signal 仅作接收时预检，接受后任务 detached；manual 全量 planner 排空；auto=false 时有 manual-only owner pre-step listener；失败、销毁、路由/config/source变化、flush latch 等路径闭合终态；无界异常重试已改为 identity/generation/runner-owner 保护及终止处理；`compactNow()` 仍 idle-only。
- `src/region.js`：atomic batch 将 `sourceCommandId` 写入 start/summary/end 和 checkpoint provenance。
- 测试更新：`test/atomic-background-batch.test.js`、`test/compat.test.js`、`test/compose.test.js`、`test/embed-command.test.js`、`test/gate.test.js`。

## 最近验证

2026-12-14 最近一次主代理全量执行：

- `npm run check`：exit 0。
- `node --import ./test/setup-temp-home.mjs --test`：959 tests，957 pass、0 fail、2 skipped，exit 0。
- 定向命令/gate/区域测试：94/94 pass。
- `git diff --check`：exit 0。

注意：这只是当前隔离工作树自动测试结果，不等于已做 headless DSH profile 实启动。

## 尚在进行的委派

- `threshold-default-fix`（running）：在当前分支补 `contextThresholdRatios` 默认值与缺字段测试。用户已确认四档值 `below128k=0.8`、`from128kTo256k=0.8`、`from256kTo512k=0.8`、`from512k=0.75`；不可加入 root/global `thresholdRatio` 兜底，不改生产配置。等待报告后检查测试与 diff。
- `compact-headless-check`（running）：按用户简化验收要求，在隔离 DSH/headless 环境启动并逐项测试；使用默认模型路由、不调用真实付费模型/embedding、不操作现有 profile/session；报告实测与模拟边界、实际命令/退出码并清理临时资源。

## 头less profile 线索

- 旧 profile 目录：`/home/agent/.dsh/profiles/headless`。
- 另有隔离探针目录：`/home/agent/workspaces/dsh-rc1-probe`，内容此前仅报告含 node_modules、package-lock.json、package.json；需要只读检查其用途后再用。
- headless 验收必须复制/隔离配置和 DSH_HOME，避免写入既有 profile。禁止输出凭据内容。

## 生产与配置边界

- 生产 live 配置 `/home/agent/.dsh/lcm-live.json` 曾于 2026-12-13 补齐四档比例 `0.8/0.8/0.8/0.75` 并验证重启成功；这次默认值修复不得改写该文件。
- 旧问题根因：代码解析层未对缺失 `contextThresholdRatios.below128k` 提供默认值；线上补配置不等于代码默认已修。
- 当前请求是修代码默认值，目标是旧配置缺整个对象/个别档位时可安全解析；默认值须与上方用户确认值一致。

## 继续工作的顺序

1. 查看 `threshold-default-fix` 与 `compact-headless-check` 的最新状态/报告；不要重复派发同职责代理。
2. 对默认值补丁复核：schema、config resolve、DSH 0.3 compatibility adapter、example config 是否一致；确认没有全局兜底键。运行定向测试与全量测试。
3. 读取 headless 验收报告，确认无现有配置/会话改动、无遗留后台进程/终端/软链。
4. 查看 `git status -sb` 与完整 diff；检查 `core` 仍未触碰。
5. 用户当前目标尚未授权 commit/push/deploy/restart，保持未提交状态并回报 SHA（如有用户后续要求）。

## 设计硬约束

- 官方 `/compact` 必须只注册一次；host 官方行由 bundle patch disable，动态 preset 内官方行由 compaction gate disable。
- `compactNow()` busy 仍报 busy；不可借此 API 偷改 idle-only 契约。
- manual accepted 语义是 queued，不是已压缩完成；不得绑定 UI invocation signal 的整个生命周期。
- preparation 不写 surface；整批只在 owned pre-step 经一次 `Session.append(array)` 和 flush 提交。
- route/config/source/owner/inbox/flush identity 不满足时 fail closed；append 后 flush 失败不得重放旧批次。
- automatic pressure 行为、阈值与默认 preset 原样语义不可因手动请求而意外开启/改写。
- 不操作生产 profile、真实 Redis 或生产 session；不调用真实付费模型，不提交、不推送。

## 交接约定

本文件兼作工作记录；每次重要实现、测试结果、风险变化或委派完成后更新“最近验证 / 尚在进行 / 继续顺序”。新会话应先读此文件和当前 `git status`，再接续任务；不要仅凭旧聊天记忆假设工作树状态未变化。

## 2026-12-14 后续记录：阈值默认修复进行中

- 用户明确要求补代码默认值；已派 `threshold-default-fix`，无模型覆盖。
- 子代理初步核实：`src/config.js` 对整对象缺失已有默认，但部分档位缺失仍强制 required；`src/index.js` 嵌套 z.object 没 default，Schemastery 3.19 会把缺对象规范化为 `{}`，resolver 随后因 required 报错。
- 当前拟定方案：schema 对象不声明会覆盖显式值的数字 defaults；resolver 对对象/单档缺失逐项补 `0.8/0.8/0.8/0.75`，并处理 composition 自动合成的 `{}`。需测试旧配置、缺一档、显式值保留和 DSH 0.3 adapter。
- 子代理报告当前出现 `node_modules` 指向已安装 profile 的 symlink，称并非其创建。根代理此前曾检查到无 symlink；需核实运行期间状态变化。允许只读解析依赖，不允许写入 symlink target；若本任务创建则测试后删除，若来源不明不得擅删，最终报告。
- 无头 DSH 验收代理仍在运行；等其交付后追加实测结果。

## 2026-12-14 默认值补丁与 headless 启动结果

### 默认值补丁已完成（未提交）

- `src/index.js`：contextThresholdRatios 嵌套 schema 设为 `.default(undefined)`，避免 Schemastery 将缺对象自动合成为空对象。
- `src/config.js`：解析层对缺对象/缺档位逐项补默认：`below128k=0.8`、`from128kTo256k=0.8`、`from256kTo512k=0.8`、`from512k=0.75`。显式值继续严格校验；拒绝未知键；无 root/global `thresholdRatio` fallback。
- `src/live.js`、`README.md`、`README.zh-CN.md` 同步说明；`config.example.yaml` 原示例已正确，无需改值。测试新增/更新：`test/model-context-thresholds.test.js`、`test/config-surface.test.js`。
- 报告验证：`npm test` 963 tests，961 pass、0 fail、2 skipped；`npm run check` 通过；定向 config 67/67；DSH 0.3 RC1 隔离依赖测试 22/22；`git diff --check` 通过。生产/profile 配置未改。
- 依赖链接情况：目标工作树最终无 `node_modules` symlink。阈值代理称只读使用出现过的 web-profile symlink、未创建/修改/删除；RC1 临时镜像和隔离 profile-stage 已清理。

### headless DSH 实启动验收

- 子代理复制旧 `/home/agent/.dsh/profiles/headless` 到临时 DSH_HOME，并通过真实 `runProfile` 成功启动：输出 `REAL_PROFILE_BOOT_OK true true true LcmCompactionEngine`，exit 0，无 stderr。旧 profile 只读。首次启动曾因隔离覆盖层缺 `contextThresholdRatios.below128k` 失败；补入后成功。
- 功能验收**未完成**：合成 session 探针因 JSONL 夹具不满足真实 DSH `system/message` 格式而失败；没有执行 /compact，也不能据此判定命令、忙时后台准备/提交、原文恢复等功能通过或失败。
- 安全：临时覆盖层禁用 runner、凭据及网络/遥测消费者；未调用真实 LLM/embedding；临时 DSH_HOME 与进程已清理；未触碰 `core`。报告实际启动命令见会话记录，形式为 isolated HOME/DSH_HOME 下执行临时 `boot.mjs`。

## 下一步更新

1. 当前 HEAD 仍应是原基线 `99c958d675a3603054705b1df23404d63c857d44`；所有功能和阈值补丁尚未提交。先检查 git status、diff，保留 `core` 未跟踪文件。
2. 确认阈值代理已停止；更新交接状态。
3. 若继续 headless 功能验收，修复 synthetic session JSONL fixture，沿用临时 DSH_HOME/真实 runProfile 与网络/凭据禁用策略；然后实际触发唯一 /compact、验证 queued receipt、auto=false 的 owned pre-step 批量 append+flush、compactNow idle-only、lcm_expand 原文恢复。每项只需跑通一次，符合用户简化验收要求。不得使用当前真实会话或触碰生产 session。
4. 全量测试最新 reported count 必须以复跑为准；补完 fixture 后跑功能定向测试。默认值代理完成后已验证 963/961/2，该数是代理报告，根代理尚未独立复跑。
5. 不提交、不推送、不部署、不重启，除非用户明确授权。

## 2026-12-14 新目标：可复用 DSH 测试后提交/部署/推送

用户已明确授权：完成可复用 DSH 环境 dsh-lcm 测试，再提交、部署、推送。当前仍在 `feature/async-manual-compact`，HEAD 为 `99c958d`，阈值默认补丁和 /compact 接管实现均未提交。不得假设已有测试足够：需要 DSH 0.3 环境真实集成测试，至少执行 command registration/scoped dispatch、queued acceptance、auto=false 后台 prep→真实 DSH pre-step 原子 append+flush、原文恢复、compactNow idle-only。测试用临时 DSH_HOME，关闭凭据/网络/遥测/收费模型；可注入 fake transport，但事件/命令必须真实经 DSH runtime。

并行任务：
- `dsh-reusable-test`（running）：只改新增集成测试文件、package.json 测试脚本及专门说明文档；不碰核心 src/profile/生产配置；实现可重复执行且自动清理。
- `dsh-deploy-audit`（running）：只读核实 remote/master、profile 安装与重启需求、部署风险；不得执行安装/重启/push。

当前未提交改动列表见 `git status -sb`；此前全量测试报告 959/957/0/2，阈值代理另报 963/961/0/2；实现新增异常覆盖后还应再跑，最终以实际本地全量结果为准。真实 headless profile 启动已成功，但此前功能探针因 session JSONL fixture 格式失败，功能尚未验收。最新可复用测试任务正在修复此缺口。

执行顺序：先收两个只读/实现结果；审核脚本安全与准确，执行集成及完整测试；审阅最终 diff、移除临时资源（不得碰 core）；再根据 deploy audit 只在明确隔离/可回滚范围内做提交、推送与部署。用户已明示部署，但若具体操作会重启正在服务的生产会话、运行真实压缩或改在线 profile，仍须先以 non-destructive staging 验证；必要时在操作前再次确认具体 downtime/生产影响。部署后检查运行态版本及服务状态，报告 SHA。
