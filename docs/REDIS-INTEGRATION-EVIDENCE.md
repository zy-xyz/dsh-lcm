# Redis 离线集成验收证据

## 2026-12-17 RC3 离线回归更新

工作树：`/home/agent/workspaces/lcmx-study/dsh-lcm-compact-takeover`，包 `dsh-lcm@0.43.5`，目标 DSH `0.3.0-rc.3`。修复 `test/redis-vector-socket.test.js` 对 Web profile 绝对路径的依赖，改为 `DSH_REDIS_TEST_NODE_MODULES` 指定隔离依赖根；严格检查 `redis@5.12.5` 且拒绝解析到该依赖树之外。

| 检查 | 命令 / 依赖来源 | 结果 |
|---|---|---|
| 全量离线套件 | `node --import ./test/setup-temp-home.mjs --test test/*.test.js`；RC3 DSH `node_modules` 只读临时链接，Redis 从隔离 staging 经 `DSH_REDIS_TEST_NODE_MODULES` 注入 | exit 0；1026 tests，981 pass，0 fail，45 skip，0 cancelled |
| 静态检查 | `npm run check`、`git diff --check` | exit 0 |
| 打包预检 | `npm pack --dry-run --json` | exit 0；dsh-lcm@0.43.5，59 files，1,710,371 unpacked bytes；dry-run 未生成发布包 |
| 临时链接清理 | `test ! -e node_modules && test ! -L node_modules` | exit 0；仓库无遗留链接 |

范围：本轮仅运行显式 `.test.js` 离线套件与打包预检；真实 Redis daemon、profile、网络连接、线上安装、生产数据和服务重启均未触碰。socket 用例是本地 RESP fixture，不证明真实 Redis Lua/AOF/持久化。活动 profile 的 `dsh-lcm@0.43.5` 仍指向 `link:/home/agent/workspaces/lcmx-study/dsh-lcm-rc3-compat-0.43.5`，不是上述含 Redis 更新的工作树；本节不代表已部署或 runtime PASS。

任务：t5 attempt 2；attempt_id `5027f6c8-7736-41a3-9da3-c7cc57cc40a2`。日期：2026-12-15（Asia/Shanghai）。本次不启动真实 DSH profile，不连接真实 Redis；不是 t7 runtime PASS，也不批准生产迁移、后端切换或部署。

## 环境与命令

仓库为 `feature/async-manual-compact` 工作树；产品版本仍为 0.43.4。Node 实测为 v26.15.0。RC2 依赖只读使用 `/home/agent/.dsh/profiles/web/node_modules`，六个 DSH peer 均精确 0.3.0-rc.2；安装主程序 manifest `/home/agent/.hermes-web-ui/coding-agent/npm/lib/node_modules/@deepseek-ai/dsh/package.json` 为 0.3.0-rc.2。RC1 fixture 使用 `/home/agent/workspaces/dsh-rc1-probe/node_modules`，六 peer 与 DSH manifest 均为 0.3.0-rc.1。只在仓库 node_modules 不存在时创建临时 symlink，EXIT trap 仅在仍指向原目标时删除该链接；不改依赖目标。

| 检查 | 实际命令 | exit | 结果 |
|---|---|---:|---|
| canonical 全量（临时 RC2 symlink） | `npm test` → `node --import ./test/setup-temp-home.mjs --test test/*.test.js` | 0 | 1015 tests；970 pass；0 fail；45 skip；0 cancelled |
| 语法检查 | `npm run check` | 0 | 通过 |
| Redis runner 离线自测 | `node scripts/dsh-redis-headless-runner.mjs --self-test` | 0 | owned-temp、环境白名单、提前退出拒绝及 dispatch gates 通过 |
| runner 语法 | `node --check scripts/dsh-redis-headless-runner.mjs && node --check scripts/dsh-integration-runner.mjs && node --check scripts/dsh-root-owner-runner.mjs` | 0 | 三入口通过 |
| RC1 fixture（临时 RC1 symlink） | `node --import ./test/setup-temp-home.mjs --test test/rc1-compat.test.js` | 0 | 3/3，0 skip；真实包 API/schema/Native/PTC 注册兼容，不运行 profile |
| RC2 fixture + 发现安全（临时 RC2 symlink） | `node --import ./test/setup-temp-home.mjs --test test/rc1-compat.test.js test/legacy-profile-runner-safety.test.js` | 0 | 7/7，0 skip；六 peer exact version/range 与默认/错误授权 zero-spawn 通过 |
| 打包清单 | `npm pack --dry-run --json` | 0 | 55 files，1,644,272 unpacked bytes；包含 redis-lifecycle/cache/store/migration；未含 core/.git/node_modules/secret |
| 差异格式 | `git diff --check` | 0 | 通过 |
| 链接清理 | `test ! -e node_modules && test ! -L node_modules` | 0 | RC1/RC2 临时链接均已删除 |

全量日志：`/tmp/dsh-subprocess-JpFdMM/dsh-subprocess-103-8-405129cd0614-stdout.log`；格式化摘录 `/tmp/dsh-spill-nhcOKF/session-167b535bc83c/2e03c1c35ce1-run_code.txt`。skipped 不计为 pass。打包 dry-run 不生成正式发布包；新 Redis t7 runner/两份 Redis 验收文档未列入 package files，当前交付为源码仓库工具。

## 失败历史与修复边界

旧 t5 attempt 1 的两次 npm test 自动发现两个 RC1 profile CLI，t13 已独立确认实际启动共四次；不能以缺 RC2 peer 推断没启动。第二次 integration runner 缺 awaited-shutdown marker，原失败不改判。t14 把旧 CLI 移至 scripts/，默认/import 无副作用且真实模式要求 --run-profile；npm test 改为显式 test/*.test.js。本次不执行该真实模式。此次全量比原 1018 少 7 个 helper/CLI 自动发现项，再增加 4 个离线 zero-spawn 测试，计 1015；不得把减少项目当丢失产品断言。

本 attempt 2 曾在临时依赖链接已清理后，单独执行 RC1 compat 命令，exit 1，ENOENT node_modules/@deepseek-ai/dsh-tools/package.json（1 test/0 pass/1 fail）；这是已明确的缺依赖环境错误。随后用实际 RC1 fixture 重跑定向离线命令 3/3 通过，两个结果分别保留，不将前者改为 pass。

此前后端报告的迁移 inode 错误文案断言已由 t3 修正；当前全量中双向迁移、metadata-only 拒绝、私有目录及 inode/schema 保护均通过。RC2 全量覆盖 cache/backend facade、namespace 隔离、故障/生命周期、source drift 和同计划 resume；真实 node-redis RESP decoder fixture 不是 Redis Lua/持久化实测。

## t5 attempt 1 意外 RC1 profile 启动（t13 复审）

t13 独立复审基于两份可取回的原始 `npm test` stdout：两次执行每次各自动发现并启动 RC1 integration 与 root-owner runner，合计四次。它们均非 t7，也非 RC2 Redis runtime 验收。

| # | 触发顺序 / runner / runtime | 原始日志位置 | 清理与结果 |
|---:|---|---|---|
| 1 | 第一次 `npm test`；integration；DSH 0.3.0-rc.1 | `/tmp/dsh-subprocess-JpFdMM/dsh-subprocess-103-2-b09953e87a9c-stdout.log:441-456`；SHA-256 `5455da71182f08a398e8455376365e69c1a960b4db21c27e262e69a1c567f6da` | runProfile/command、await shutdown、后台 maps=0、worker/supervisor cleanup 均有 marker。 |
| 2 | 第一次 `npm test`；root-owner；DSH 0.3.0-rc.1 | 同日志 `:457-464` | runProfile、await shutdown、maps=0、worker/supervisor cleanup 均有 marker。 |
| 3 | 第二次 `npm test`；integration；该 runner 使用独立 RC1 fixture，DSH 0.3.0-rc.1 | `/tmp/dsh-subprocess-JpFdMM/dsh-subprocess-103-3-3ff4c4637b54-stdout.log:279-304`；SHA-256 `b7ddeefeba1b6e418c3d4a58fec2be97f2df518271f57ccf73fec3d2b530cbfe` | 实际 runProfile/command 有 marker；supervisor 因 worker stdout 缺少 `PASS awaited profile shutdown returned` 而断言失败。只证实 marker 缺失，不推断 shutdown 成败。supervisor cleanup marker 在 :303。 |
| 4 | 第二次 `npm test`；root-owner；DSH 0.3.0-rc.1 | 同日志 `:305-312` | runProfile、await shutdown、maps=0、worker/supervisor cleanup 均有 marker。 |

两个原始日志在 `/tmp` 临时目录，不是仓库归档。日志未记录随机 mkdtemp suffix，故四个实际绝对 DSH_HOME/profile 路径无法恢复。runner 代码只证实路径模式：`/tmp/dsh-lcm-integration-<random>/home/profiles/lcm-integration` 与 `/tmp/dsh-lcm-root-owner-<random>/home/profiles/lcm-root-owner`；不可冒充实际路径。t13 报告事后只读 `/proc` 无匹配进程、`/tmp` 相应两类 prefix 为空，但扫描的原始输出/hash未归档。t5 报告临时仓库 `node_modules` symlink 已核对指向后删除。

这些 cleanup marker 与事后扫描只支持记录中的临时资源清理范围，**不能证明历史上绝无 OS 网络访问或生产写入**；没有完整 OS 网络/生产 side-effect 审计。缺失的 profile suffix 与扫描原始记录均按证据缺口披露，不推测、不伪造。

### 保留的逐字摘录与归档限制

以下从上述原始 stdout 按行摘录，随本文保留便于定位；不是完整原始日志的替代品。原始文件 hash 已重新核对一致，但完整 stdout 尚无仓库内长期归档（本任务仅允许修改三份文档），因此长期稳定原始证据位置仍是未解决项；`/tmp` 清除后不可承诺还能取回全量日志。

```text
第一次 stdout :447-455（integration）
PASS real runProfile boot + dsh-lcm load (DSH 0.3.0-rc.1)
PASS awaited profile shutdown returned
BACKGROUND_AFTER_SHUTDOWN {"jobs":0,"manualRequests":0,"passes":0}
PASS cleanup: temporary home/profile/source snapshot/dependencies removed; source checkout untouched
PASS supervisor cleanup: worker exited; temporary tree removed
第一次 stdout :458-463（root-owner）
PASS real runProfile root Agents + PTC retained-preset owner routing and foreign refusal
PASS awaited profile shutdown returned
PASS supervisor cleanup: worker exited; temporary tree removed
第二次 stdout :285,289,303-304（integration）
PASS real runProfile boot + dsh-lcm load (DSH 0.3.0-rc.1)
AssertionError [ERR_ASSERTION]: The input did not match the regular expression /PASS awaited profile shutdown returned/. Input:
PASS supervisor cleanup: worker exited; temporary tree removed
✖ test/dsh-integration-runner.mjs (16390.028452ms)
第二次 stdout :306-311（root-owner）
PASS real runProfile root Agents + PTC retained-preset owner routing and foreign refusal
PASS awaited profile shutdown returned
BACKGROUND_AFTER_SHUTDOWN {"jobs":0,"manualRequests":0,"passes":0}
PASS supervisor cleanup: worker exited; temporary tree removed
```

第二份原始 stdout :297 的 runProfile 文本属于 :289 断言的 Input 回显，不是第五次启动。以上逐字行不连续时已省略中间行；不据 marker 推测 OS 网络或生产写入范围。

## 放行边界

用户已在本会话明确授权新增一轮、仅一次的 RC2 隔离 profile runtime 验收；授权不是已经执行/通过的证据，也不豁免 review。t6 attempt 1、t13 attempt 1、t18 attempt 1 均保持 failed / needs_revision，不改写为通过。t19 清理修复与 t20 披露完成后，由新的独立 review t21（deps: t19、t20、t17）复核；只有 t21 明确 PASS 后才解锁 t7。t7 只执行一次，任一失败（依赖、环境或 cleanup）即本轮 release blocked，不重试或另建 profile 重跑。四次意外 RC1 启动不是 t7。FNOS test-only 例外见 `docs/REDIS-ARCHITECTURE-ACCEPTANCE.md`，没有 t7 runtime PASS 不可宣布 release-ready。
