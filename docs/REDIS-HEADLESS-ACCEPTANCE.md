# DSH RC3 独立 profile 无头验收

## 范围与当前状态

本次准备目标已改为实际安装的 DSH `0.3.0-rc.3`。仅认可 `scripts/prepare-rc3-staging.mjs` 生成的新依赖视图：builder 要求 DSH 与六个 `@deepseek-ai/dsh-*` peer manifest 全部精确为 `0.3.0-rc.3`，Redis closure 必须由 operator 的 sources manifest 指定且逐项核对版本；RC2 视图/变量不再是有效 runner 输入。RC3 安装 manifest 已只读核验，但完整 Redis dependency closure 尚须在真正准备 staging 时按实际源逐项提供与验证；离线 fixture 或版本清单不能替代完整来源证明。

`scripts/dsh-redis-headless-runner.mjs` 当前只供正式指派的 RC3 runtime task 使用（目前为 t48）。放在 `scripts/`，避免 `node --test` 自动发现触发 CLI。旧 RC1 runner 已由 t14 移至 scripts/ 并要求显式授权；本文不运行它们。默认不传参数或传 `--self-test` 都只做离线模拟：临时 manifest 校验、RC3 peer gate、清理路径拒绝、环境白名单、loopback/DB 校验、提前退出拒绝；不启动 DSH profile、Redis 或隧道，不连接 Redis。

2026-12-14 只读 preflight：本地 `command -v redis-server`、`command -v docker`、`command -v podman` 均为 not-found。用户之后明确指定 FNOS 上现有 Redis 为本任务独占测试实例、没有其他使用者；**t4 未连接或查询该实例**。按 captain 的最新授权，t7 可用该例外，但必须先完成冻结合约修订、t12 全链路 namespace、t5 自动回归以及新独立 review t21 明确 PASS；t6/t13/t18 的 failed 状态不改写。

### 历史 t13 事故与证据边界

t13 的独立复审依据两次 t5 attempt 1 `npm test` 原始 stdout，确认每次各自动发现并启动 RC1 integration 与 root-owner profile runner，共四次；它们都不是 t7，也不构成 RC2 Redis runtime 验收。逐项映射如下：

| 次数 | npm test / runner | 可取回证据 |
|---:|---|---|
| 1 | 第一次 `npm test`；`test/dsh-integration-runner.mjs`；DSH `0.3.0-rc.1` | `/tmp/dsh-subprocess-JpFdMM/dsh-subprocess-103-2-b09953e87a9c-stdout.log:441-456`：真实 runProfile、命令路径、await shutdown、后台 map 清零、worker 与 supervisor cleanup 标记。文件 SHA-256：`5455da71182f08a398e8455376365e69c1a960b4db21c27e262e69a1c567f6da`。 |
| 2 | 同一次第一次 `npm test`；`test/dsh-root-owner-runner.mjs`；DSH `0.3.0-rc.1` | 同一日志 `:457-464`：root Agent/PTC runProfile、await shutdown、后台 map 清零、worker 与 supervisor cleanup 标记。 |
| 3 | 第二次 `npm test`；`test/dsh-integration-runner.mjs`；旧 runner 使用独立 RC1 依赖根，DSH `0.3.0-rc.1` | `/tmp/dsh-subprocess-JpFdMM/dsh-subprocess-103-3-3ff4c4637b54-stdout.log:279-304`：真实 runProfile 与命令路径；supervisor 因捕获输出没有 `PASS awaited profile shutdown returned` marker 而失败。不得推断 worker shutdown 一定失败或一定成功。文件 SHA-256：`b7ddeefeba1b6e418c3d4a58fec2be97f2df518271f57ccf73fec3d2b530cbfe`。 |
| 4 | 同一次第二次 `npm test`；`test/dsh-root-owner-runner.mjs`；DSH `0.3.0-rc.1` | 同一日志 `:305-312`：root Agent/PTC runProfile、await shutdown、后台 map 清零、worker 与 supervisor cleanup 标记。 |

原始日志没有打印 supervisor 生成的随机 mkdtemp suffix；故四个实际绝对 DSH_HOME/profile path 不可恢复。源代码只支持路径模式 `/tmp/dsh-lcm-integration-<random>/home/profiles/lcm-integration` 与 `/tmp/dsh-lcm-root-owner-<random>/home/profiles/lcm-root-owner`，不应冒充实际绝对路径。四次都有 supervisor cleanup marker；第二次 integration 的 worker shutdown/map markers 缺失，supervisor 失败路径的目录删除证据在代码及 marker 中，但没有保留该随机目录名。t13 报告了事后只读 `/proc` 无匹配进程及 `/tmp` 两类根前缀为空；未保存该扫描的独立原始输出或 hash。

已保留的日志位于 `/tmp` 临时目录，不是仓库归档；必须在文件仍可读时按上述 hash 核验，不可把临时路径称为长期稳定归档。现有 runner 输出、cleanup marker 与事后扫描只能说明记录覆盖的临时资源清理，**不能证明历史上绝无 OS 网络访问或生产写入**；没有完整 OS 网络审计/生产 side-effect 审计。事故不计入 t7，也不消耗新授权。

## 可重复的离线检查

```sh
node --check scripts/dsh-redis-headless-runner.mjs
node scripts/dsh-redis-headless-runner.mjs --self-test
node scripts/dsh-redis-headless-runner.mjs
```

以上不是 runtime 证据。不在 t4/t5/t6/t20/t21/t23/t24 执行 `--run-final-once`。t21 已独立 review PASS，但之后的 t7 已终态 failed：现场资料不全，`--run-final-once` 调用 0 次，真实 profile/Redis runtime 未执行。此失败不自动恢复、不待自动续跑，也不重试；后续 runtime 必须有新的明确授权及正式调度。

## 后续 runtime 的前置条件（t7 已终态失败，不自动重开）

- Node 必须实际支持 `node:sqlite`，以当前安装环境为准；不能只信 package engines >=18。
- `DSH_RC3_NODE_MODULES` 必须指向由 `scripts/prepare-rc3-staging.mjs` 从真实 RC3 DSH 安装与 operator 提供的完整 Redis dependency closure 创建的独立视图；DSH 与六 peer manifest 必须精确为 RC3，Redis/dsh-base及传递依赖必须全部解析在该副本。既有 RC2 staging 仅是历史准备材料，不能供当前 runner 使用。t23 已把已安装 DSH RC2 与 web profile 的 redis 5.12.5 **复制**到 `/tmp/dsh-lcm-t7-prep-9ANHHQET/node_modules`；staging 根目录为 0700、包目录只读、无 symlink，`profile-boot`、dsh-base、六 peer 与 Redis 均解析在该副本中。它是可清理的准备材料，不是已启动的 profile，不得把 symlink/模式位描述成能隔绝 root 写源。t7 已终态 failed，后续正式调度仍须重新核验 staging 可用性和 runner 所需解析。
- 产品 `vectorRedisNamespace` 必须已实现并通过 t12：runner 给 cache、backend、ranking、migration 一致传入随机完整 namespace `dsh-lcm:acceptance:<UUID>:dsh-lcm:vector:v1:`。它不是只给迁移 target 加 prefix。
- Redis 使用专属非 0 DB（1–15）；初始 `DBSIZE` 必须为 0。非空即拒绝，不执行 FLUSH、不读取其业务值。本次没有选定 endpoint/DB，也没有当前 `DBSIZE`、`CONFIG` 或 `INFO` 现场证据；任何未来正式调度都须重新只读取证，不能借用旧值。
- Redis 已具备 noeviction、AOF 或 RDB、明确的非零 maxmemory 及余量。只读 CONFIG GET/INFO 取证，不修改既有服务器全局策略。
- t6（attempt 1）、t13（attempt 1）、t18（attempt 1）仍保留 failed / needs_revision，不得改写；t21 review 为 PASS，但 t7 attempt 1 已终态 failed。其调用 `--run-final-once` 为 0 次，故没有 runtime 结果。任何后续执行均须新的明确授权、正式任务调度及当时完整前置材料；t7 failure 不重试、不自动恢复。四次意外 RC1 profile 启动不是 t7。

## 两种真实 Redis 供应方式

### A. 本地独立可销毁 Redis

有 `redis-server` 时，runner 在自己的 0700 OS-temp 目录生成配置：只绑定 127.0.0.1、AOF/RDB、64 MiB maxmemory、noeviction。父进程启动并拥有前台进程，收到 ready 标记后交给唯一 worker；最终按进程组 TERM/KILL 并移除自有临时树。

若无默认可执行文件，可显式设置 `DSH_FINAL_REDIS_LAUNCHER` 为绝对路径 wrapper。wrapper 接收配置路径为 argv[1]，也有 `DSH_REDIS_CONFIG/HOST/PORT/DATA_DIR/READY_MARKER` 环境。它必须前台运行，创建专属真实 Redis，打印 `DSH_REDIS_READY`，并在 TERM 时清理自己拥有的实例；不得连接或代理共享 Redis。可选 `DSH_FINAL_REDIS_ADDRESS` 仅允许 `127.0.0.1:<port>`。wrapper 的所有输出不得包含 secret 或远端标识。

### B. 用户明确指定的 FNOS task-only Redis（须在未来正式调度中重新核实授权）

只允许经本地 SSH 隧道映射成 loopback，拒绝直接 remote URL。由 operator 准备绝对路径 `DSH_FINAL_REDIS_TUNNEL_LAUNCHER` wrapper：只建立本次拥有的 SSH 前台隧道，绑定 runner 提供的 `DSH_REDIS_HOST/PORT`，连接该用户指定测试实例；隧道 ready 后打印 `DSH_REDIS_READY`，TERM 时关闭隧道，**不能停/重启 FNOS Redis**。SSH key/远端参数由 wrapper 在受限配置文件中读取，不放在 runner 命令行，不输出到日志；不允许 wrapper 启动其他 profile 或修改 Redis。

t23 离线核验发现 OneSSH 的 FNOS 登录仅是网关内部密码认证；本地没有已核实的 FNOS SSH config/key/agent 通道，现有本机 SSH key 链接属于 winps 主机通道，不能挪用。所建 `/tmp/dsh-lcm-t7-prep-9ANHHQET/tunnel-preflight-only.sh` 只是参数拒绝/校验器，默认退出 78，显式 `--validate-only` 不发 ready、不启动 SSH，**不是**可供 runner 使用的 tunnel launcher。以上为 t23 历史状态。t26 已新增 `/tmp/dsh-lcm-t7-prep-9ANHHQET/t26/tunnel.sh` 前台 launcher、同UID本地 socket secret broker 与匿名FD入口，交接协议见该目录 `HANDOFF.md`；严格 ECDSA host pin 已由 t29 比对匹配，保持 StrictHostKeyChecking=yes。10项假SSH/合成secret离线测试通过，不等于真实隧道已接通。新runtime授权已成立，旧t7终态不改；真实安全注入值当前未配置，实例专用性/具体非0DB仍待明确确认，不能视为接入就绪。

仅在未来正式调度已明确选择该资源且用户当轮确认其 task-only 约束后，方可设置以下环境；OneSSH 主机 online/configured 本身不是 task-only 证明。不得由助手自造 `DSH_FINAL_REDIS_TASK_ONLY` marker；本次未设置该变量，也未选择 DB。凭据只由正式批准的 secret/env 注入，不进文档或命令行：

- `DSH_FINAL_REDIS_TASK_ONLY=USER_CONFIRMED_FNOS_TASK_ONLY`
- `DSH_FINAL_REDIS_URL`：含 auth 的 loopback URL，路径明确为 `/1`–`/15` 的独立测试 DB；只有此变量会作为显式 secret 白名单传给 worker，父进程对 URL 日志脱敏。
- `DSH_FINAL_REDIS_TUNNEL_LAUNCHER`：上述专用前台隧道 wrapper 的绝对路径。
- `DSH_FINAL_REDIS_HOST_AVAILABLE_BYTES`：在获授权 runtime task 当轮取得的 Redis 主机可用内存只读证据（bytes）。它必须来自 FNOS 当前测量，不能把本机 freemem 冒充远端内存。证据时间和采集命令写入当前 runtime task 报告。

DB/prefix 不能隔离 Redis 实例总内存；若 CONFIG/INFO 无权限、容量未知、策略不满足、隧道身份不确定或数据初态不空，立即拒绝。不能为了测试修改 FNOS 全局持久化/淘汰/容量参数。t4 不建立隧道、不读取凭据、不连接该 Redis。

## 单次命令

依赖视图和 Redis 供应方式均满足当前门禁后，仅由未来获新授权并正式调度的 runtime task 执行；已终态失败的 t7 不可重试：

```sh
DSH_FINAL_ACCEPTANCE=I_AUTHORIZE_THE_SINGLE_T48_RUNTIME_ATTEMPT \
node scripts/dsh-redis-headless-runner.mjs --run-final-once
```

仅在将来经新授权并正式指派的 attempt、且本地已存在合法 tunnel launcher 后，operator 才可先由既有 secret manager/.env 管理流程把 Redis URL 在内存中注入 supervisor 环境；不得读取/复制密钥或远端 `.env` 到本地，不得将凭据放 argv、脚本、仓库或日志。worker 仅通过 runner 的显式 secret-env 白名单接收 URL，日志仍脱敏。本次未取 secret、未构造/连接 URL，也未执行 SSH/tunnel。授权标记只是误触保护，不替代正式任务授权。

## worker 覆盖与清理

父进程只传 PATH、独立临时根、精确依赖根、生成 prefix、显式测试 URL，以及需要时的远端容量证据；不继承现有 DSH_PROFILE、HOME、模型凭据、代理、生产 Redis URL。worker 新建 DSH_HOME/profile 和插件源快照，通过真实 RC3 `runProfile()` 挂载并确认 `LcmCompactionEngine`，不挂 web 或已有 headless profile。

同一 worker 串行验证 SQLite 默认、SQLite+Redis cache、Redis 主后端；调用产品 `rankByVector()` 冷 embedding/热复用路径，embedding 仅由精确 URL 匹配的内存 fake fetch 返回确定值，其他 fetch 拒绝。缓存 outage 必须读 SQLite，Redis 主后端 outage 必须 fail closed 且 SQLite sentinel 不变。小数据 SQLite→Redis 和 Redis→SQLite 都执行不可变 plan、中断注入、同 plan resume、verify；真实 Lua/RESP 与向量回读不以 mock 替代。backend fixture factory 用真实连接器但将容量门槛设为 1 MiB，以适配小型测试实例，不用生产默认 1.3 GB 门槛冒充 fixture 实测。

结束时先 await profile shutdown，再仅对随机 prefix 下的本次键执行 DEL，并用 DBSIZE 与 prefix 键数比较证明没有 prefix 外新增键；不读取或删除 prefix 外数据，不执行 FLUSHDB/FLUSHALL。初始 DB 非空时不写不删；若中途有 prefix 外键，清理 gate 失败并保留异常证据。 若 worker 异常退出、超时或被 SIGKILL，supervisor 在 worker 已 reaped 后、关闭自有隧道/Redis 前，用独立 client 对本次随机 prefix 再做一次最多 5s 的限时清理；只对经过 startsWith(prefix) 校验的键执行 DEL，并比对 DBSIZE 差值及 prefix 剩余键。失败时明确报告 `REMOTE PREFIX RESIDUE RISK`，但继续停止自有进程和删除本地临时树；worker 根因优先于清理错误。所有 runner 直接拥有的 Redis client 关闭都走有界 quit：超过 1.5s 便 destroy/disconnect 并以 `REDIS_QUIT_TIMEOUT` 失败退出；quit 自身报错时先强制断开并保留原错误。模拟挂起 quit 与拒绝 quit 的覆盖在 `--self-test` 执行。父进程终止自己拥有的 Redis/隧道进程组并移除准确自有临时树。错误或超时、缺 shutdown/cleanup 完成标记均不得假 pass；不重复运行。

记录 ATTEMPT 时间/版本/SHA、单次命令、每项 PASS/FAIL、退出码、完整脱敏日志和清理结果。自动单测、离线自测和真实 profile fixture 分开标注；通过也不授权生产 backend/cache 切换、迁移生产向量、卸载/安装或重启线上服务。
