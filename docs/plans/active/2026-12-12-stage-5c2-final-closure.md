---
schema: 1
id: plan-2026-12-12-stage-5c2-final-closure
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: pending
---

# Stage 5C.2 Final Closure

## 目标与范围

维护者已接受 Stage 5C.2 主体实验（PASS WITH LIMITATIONS），批准有限收尾。本计划只关闭已知遗留项：最终候选真实 HMR、Enhanced 覆盖层/缺失依赖恢复、Enhanced↔Native 与兼容回滚、三态授权（`inherit / read-only / read-write`）无损迁移与双模式映射、事务中断/迁移崩溃/提交后通知前恢复、Native 失权即时撤权、真实 PTY、TUI Settings/Follower、双发行规范化等价性与适用工程门禁。不开展 Round 5，不重新选型，不进入 Stage 5D/6。

**维护者 ALIGN（2026-12-12）**：批准统一 SQLite Registry 三态授权；Enhanced 保持三态语义；Native 将 `inherit` 运行时映射为 `read-write`，仍受原生 Sandbox、安全限制与 Tool Capability 约束；旧 Registry 无损迁移；模式切换只改 Effective Grant，不改 Stored Grant；不得把显式 read-only 扩大为 read-write；Native 无法实施的限制必须显式拒绝或阻止。未获授权不 commit/push/merge/tag/release/发布 npm。

## 基线与非目标

- 分支 / HEAD：`feat/refactor-poc` / `38b4aba52f21d5c4280607cf9ed03212b4e4678e`。
- 固定 DSH：`0.2.2-rc.5`（Lab `tooling/dsh-0.2.2-rc.5`）；固定 TUI：`@deepseek-harness-tui/dsh-tui` `0.20.2`，source pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0`。
- 最终候选：`dist/stage5c2/READY.json`。scoped tarball `41750c2f92db78266bf66062113c6607475900d69123efd141e282efc3d7086f`，unscoped tarball `b643691df990a2165fab5e98e22c0939b263951d3b090f80c16f3d16f8fba5ea`；legacy `53298f85a8022887aa51815e2955754e27ccf4b8aebcbd8a7c2d1e9328a41edb`。
- 非目标：不改 AS-IS 合同、历史 ADR 与原始证据；不把 Lab 目录作为运行时依赖；不以 mock/容器/其他平台冒充原生宿主；不自动豁免安全合同。

## 任务与依赖

| ID | 工作内容 | 状态 | 证据 |
| --- | --- | --- | --- |
| FC-01 | HMR v1→v2、坏 overlay/缺失依赖恢复、Enhanced→Native、兼容回滚、scoped 真实 Host 激活、双制品等价 | PASS（Desktop 除外） | `hmr-summary.json`、`recovery-summary.json`、`lifecycle-summary.json`、`equivalence-summary.json` |
| FC-02 | 三态无损迁移、双模式映射/往返、迁移冲突与崩溃恢复、事务中断/提交后通知前恢复、创建期权限 | PASS（旧代际/WAL 回滚部分） | `transaction-summary.json`、`final-native`/`final-enhanced`/`lifecycle` lane |
| FC-03 | Native 撤权/断连/Owner 死亡即时撤权、Enhanced 无宽松 fallback、路径替换、逐根逐工具限制 | PASS（混合模式/跨 Profile 部分） | `takeover-summary.json`、`final-native`、`final-enhanced`、`pty-probe.json` |
| FC-04 | TUI Settings/持久化/Follower/三态命令；Web Owner+TUI Follower 完整链路 | PARTIAL/BLOCKED（Web 链路） | `tui-settings-result.json`、`tui-follower-result.json`、`handoff/web-owner-tui-follower.md` |
| FC-05 | macOS lane、Linux/Windows/Desktop、工程门禁、52 IP/G-R4/INV 重判 | PASS（macOS）/NOT_RUN（其他平台） | `docs/reports/2026-12-12-stage-5c2-final-closure.md` |

顺序：三态 Core/管理面 → 重建双发行 → Native/Enhanced/Lifecycle/Transaction/Recovery/HMR/PTY → TUI → 门禁与报告。

## 验收与验证

- 同一最终候选制品完成 Native、Enhanced、Lifecycle、Transaction、Recovery、HMR、PTY、TUI 的代表性联合验证；不以拆分 lane 冒充完整 Web+TUI 链路，FC-04 未完成项如实 BLOCKED。
- 逐条重判 52 项 IP、G-R4-01～09 与受影响 INV；保留全部 NOT_RUN/PARTIAL/BLOCKED。
- 工程门禁：`pnpm build`、`pnpm typecheck`、`pnpm lint`、`pnpm imports:check`、`pnpm resources:check`、`pnpm docs:check`、`pnpm test`、`pnpm test:coverage`、`pnpm pack:check`、`pnpm smoke:packed`。
- Linux/Windows/Desktop 缺失必须提供手交脚本并记录 NOT_RUN，不得以历史证据替代。

## 风险与回滚

- **平台**：本机仅 macOS arm64；无 Docker、无 WSL、无隔离 Desktop 证据。Linux/Windows/Desktop 保留 NOT_RUN。
- **TUI Web 链路**：固定 TUI 启动器硬编码 `dsh-tui` profile，Web profile 与 TUI profile 不共享 Store；无模型凭据时 TUI 内无法发起真实模型工具调用。以手交脚本和 BLOCKED 记录，不拆分为 PASS。
- **Native 三态限制**：read-only 会话下 `inherit`/read-write 固定根无法由原生合同表达，显式拒绝；full-access 下显式 read-only 无法表达，显式拒绝。未静默放宽。
- **回滚**：保留 scoped/unscoped/legacy tarball 与旧 Registry JSON；新 Core 不作为旧版本数据源。

## 文档影响

新增本计划、Final Closure 报告、Web/TUI 手交说明；更新 `docs/plans/README*.md`、`docs/reports/README*.md`、`docs/roadmap/current.md`、证据索引与 SHA256SUMS。AS-IS 合同、历史 ADR、历史报告正文不改写。

## 收尾

等待维护者验收。未获授权不 commit/push/tag/release、不发布 npm、不合并 develop、不进入 Stage 5D/6。
