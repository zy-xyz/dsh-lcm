# dsh-lcm 文档导航

初次使用从[中文主页](../README.md)开始。[English](../README.en.md) · [配置示例](../config.example.yaml) · [版本记录](../CHANGELOG.md)

## 接手任务

1. 阅读[项目协作指南](../AGENTS.md)，按功能找到实现和测试。
2. 阅读[当前交接](HANDOFF.md)，对照 `git status --short` 和 `git log -1 --oneline` 核实进度。
3. 修改设计前核对[当前架构](ARCHITECTURE.md)。[早期设计](DESIGN.md)用于追溯事务约束，具体接口以源码为准。

## 按问题查资料

| 我想了解 | 先看 | 何时使用 |
|---|---|---|
| 如何安装和回滚 | [安装手册](PRODUCTION-INSTALL.md) · [安全说明](../SECURITY.md) | 确认目标 profile、版本与回滚步骤。 |
| 怎样验证宿主接线 | [集成测试](DSH-INTEGRATION-TEST.md) · [离线测试发现](OFFLINE-TEST-DISCOVERY.md) | 核实用例是否真正运行，区分隔离测试与在线验证。 |
| 一项结论能证明什么 | [验收记录](ACCEPTANCE.md) · [证据边界](PROOF-BOUNDARIES.md) · [G0 运行手册](G0-RUNBOOK.md) | 复查当时的版本、环境和通过条件。 |
| Redis 在哪一层 | [向量库架构](REDIS-ARCHITECTURE-ACCEPTANCE.md) · [无界面验收](REDIS-HEADLESS-ACCEPTANCE.md) · [集成证据](REDIS-INTEGRATION-EVIDENCE.md) | 分开核对主库、读缓存及实际运行证据。 |
| 评测如何复现 | [方法与口径](../bench/METHODOLOGY.md) · [历史实验报告](../bench/REPORT.md) · [工具结果回放](../bench/preview-replay.mjs) | 核对样本、预算和指标后再比较。 |
| 借鉴了哪些工作 | [论文、产品与许可](REFERENCES.md) · [行业调研](RESEARCH-INDUSTRY.md) · [LCM-X 功能对照](research/LCM-X-功能族对比.md) | 区分代码复用、设计参考和未实测的同类方案。 |

## 如何维护

| 发生变化 | 同步更新 |
|---|---|
| 模块、职责、工具入口、测试命令 | [协作指南](../AGENTS.md)的定位表与[架构](ARCHITECTURE.md)的调用边界。 |
| 实现落地、测试结论变化、委派完成、发现风险或中断 | [当前交接](HANDOFF.md)的已验证事实、未完成项和下一步。 |
| 用户可见行为、配置或评测结果 | 中英文主页、相关手册与可复现证据。数字旁注明版本、样本和指标。 |
| 新增论文、参考实现、移植代码或许可证变化 | [参考索引](REFERENCES.md)与相应来源声明，标明具体采用了什么。 |
| 新增、移动或归档资料 | 更新本页及所有指向旧位置的链接。历史记录按日期存入 `archive/`。 |

## 历史快照

[2026 年 11 月会话记录](archive/SESSION-STATE-2026-11.md) · [2026 年 12 月 14 日交接](archive/HANDOFF-2026-12-14.md)

快照中的分支、临时路径、任务状态和操作授权只描述当时的环境。
