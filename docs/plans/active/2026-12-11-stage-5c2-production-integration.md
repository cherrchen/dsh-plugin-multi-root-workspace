---
schema: 1
id: plan-2026-12-11-stage-5c2-production-integration
type: plan
status: active
lang: zh
date: 2026-12-11
acceptance: pending
---

# Stage 5C.2 生产集成 PoC

## 目标与范围

本计划在正式仓库 `feat/refactor-poc` 上执行维护者已批准的 Stage 5C.2 有限生产集成：Single Artifact、Dual Activation Modes、Profile-scoped SQLite 唯一授权真源、Live Owner-bound Executor、Native Mode 默认保留上游 Provider、Enhanced Mode 受控冷启动、同一源码 scoped/unscoped 双完整发行，并把指定 DSH-TUI 作为一等公民。

范围只覆盖 IP-01～IP-06 的纵向代表性切片；不是 Stage 6 全面重构，不把 Lab 目录作为运行时依赖，不重写 AS-IS 合同、已接受 ADR 或历史证据。高风险缺口以 BLOCKED / NOT_RUN / PARTIAL 记录，不以独立夹具成功替代真实集成。

## 基线与非目标

- 正式仓库基线：冻结 AS-IS `c258c02630b493e187a11e8984d2c4b475925c74`；交付树已 rebase 到 `develop@38b4aba52f21d5c4280607cf9ed03212b4e4678e`（2026-12-12），并在新基线上重建双发行、重跑全部核心 lane、`pnpm test`、分组 coverage、`pack:check` 与 `smoke:packed`。
- 固定 DSH：`0.2.2-rc.5`；固定 TUI：`@deepseek-harness-tui/dsh-tui` `0.20.2`，source pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0`。
- 共享候选事实来源：Lab `reports/round4-final-closure.md`、`experiments/round4-shared`、`experiments/SP-26`；Lab 只读，不进入运行时。
- 非目标：不修改上游 `deepseek-harness`；不把 Files/Skills/LSP/SSH 既有 77 条 INV 全量迁移到新 Core；不发布 npm、不 commit/push/tag/release；不自动进入 Stage 5D/6。

## 任务与依赖

| ID | 工作包 | 执行内容 | 依赖 | 状态 |
| --- | --- | --- | --- | --- |
| IP-01 | Production Lifecycle | 自包含 packed 制品、Native 安全安装、Enhanced 冷启动/切换/升级/禁用/失败恢复、无关插件 v1→v2 HMR、Desktop 重启指引 | IP-06 制品 | 完成（macOS POSIX；Desktop NOT_RUN） |
| IP-02 | Identity & Migration | ProfileContext/identity、真实 `multi_root_workspace.json` 迁移、rename/rebind、fork 新身份与默认授权继承、FR-03 提交期复核、幂等/崩溃恢复 | 嵌入 Core | 完成（POSIX） |
| IP-03 | Registry & Authority | SQLite 唯一真源、Strict IPC、Live Owner、事务 Fencing、失权拒绝、planDigest 强制、DB/WAL/SHM/lease 创建期 0600 | Core port | 完成（POSIX；事务中 kill 与 Linux/Windows 未运行） |
| IP-04 | Enforcement Integration | Native/Enhanced 真实 Provider+Session；read/write/edit/bash/PTY 消费方；撤权、断连、Owner 死亡、路径替换、跨 Host/Workspace；显式拒绝不支持合同 | IP-03 | 完成（fs/edit/bash/PTY 正向 macOS POSIX；apply_patch/move/delete 未挂载） |
| IP-05 | TUI Vertical Slice | 真实 PTY Settings 编辑/持久化/重启回显、Web/TUI Owner+Follower IPC、grant→tool→revoke、revision 一致、清理、非 DSH kernel 缺席 | IP-01/04 | 完成（代表性；清理复用历史证据） |
| IP-06 | Distribution & Platform | scoped/unscoped 完整 tarball 独立安装、双 Core 激活前互斥、旧名兼容、代际隔离、平台矩阵 | — | 完成（双发行；Windows/Linux/Desktop 平台缺口） |

任务顺序：Core/制品 → Identity/Authority → Enforcement → TUI → 平台与双发行证据。所有真实 lane 使用隔离 `HOME`/`DSH_HOME` 与 `$DSH_HOME/storages` 之外的用户数据；Lab 只作只读参考。

## 验收与验证

验收以 `docs/reports/2026-12-11-stage-5c2-production-integration.md` 的 `IP-01`～`IP-06` 断言矩阵为准，逐条记录 PASS/FAIL/PARTIAL/BLOCKED/NOT_RUN、源码/制品身份、复现命令、脱敏证据与 SHA-256。最低验证集：

- `pnpm build`（低内存串行）、`tsc -p tsconfig.host.json --noEmit`、`tsc -p tsconfig.client.json --noEmit`、`pnpm lint`。
- `VITEST_MAX_WORKERS=1 vitest run tests/stage5c2-core.spec.ts --maxWorkers=1`。
- `node scripts/stage5c2/build.mjs` 生成双发行并记录 tarball/installed digest/core hash。
- `node evidence/stage5c2/harness/{capability,fork,fencing,identity-concurrency}-lane.mjs <staged-package>`。
- 真实 DSH host：`native-lane.mjs`（迁移/grant/write/edit/bash/revoke/native-contract）、`enhanced-lane.mjs`（cold start、read-only 固定根、protected/full-access、redirected path）、`takeover-lane.mjs`（Owner 崩溃接管）、`pty-probe.mjs`（真实 PTY 正向 confinement）、`lifecycle-lane.mjs`（自包含安装/升级/禁用/坏 schema/双名）、`tui-lane.mjs`（Settings 与 Owner/Follower）。
- 不可执行平台必须给出可复现 handoff，不以容器或 mock 冒充原生宿主。

## 风险与回滚

- **产品合同偏差**：新 Native 默认组合不替换 `ctx.fs`/`ctx.sandbox`，与 AS-IS `INV-LOCAL-007` 的品牌默认不同；本计划以 Stage 5C.2 限定 PoC 记录，不修改 AS-IS 合同。Files/Search/Skills/LSP 路由未进入新 Core，保留为未批准偏离。
- **平台**：Windows 原生、Linux 原生、真实 Desktop GUI 未运行；macOS external-volume 重挂载会造成 `dev` 变化并触发 identity/index `*-replaced` 假阳性，已在报告记录。
- **PTY**：macOS POSIX shell 后端真实打开并通过正向 confinement；`type=bash` 返回 `NO_BACKEND`，Windows/Linux PTY 未运行。
- **回滚**：保留 AS-IS 根包与 `dist/stage5c2/legacy-*.tgz`；新制品失败时卸载并重装旧 scoped 包，不删除历史 Registry JSON，不把新 Core 作为旧版本数据源。

## 文档影响

新增本计划与集成报告；更新 `docs/plans/README.md`、`docs/reports/README.md`、`docs/roadmap/current.md` 的导航/阶段状态。AS-IS 合同、ADR、兼容矩阵与历史报告不改写。

## 收尾

等待维护者验收。未获授权不 commit/push/tag/release、不发布 npm、不合并 develop、不进入 Stage 5D 或 Stage 6。验收后按结论把计划移入 `completed/`，或按 BLOCKED 项建立后续计划。
