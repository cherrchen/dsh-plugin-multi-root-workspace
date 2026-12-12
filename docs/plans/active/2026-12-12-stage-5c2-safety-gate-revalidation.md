---
schema: 1
id: plan-2026-12-12-stage-5c2-safety-gate-revalidation
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: pending
---

# Stage 5C.2 Safety Gate Revalidation

## 目标与范围

维护者已接受 Final Closure 主要成果，批准最后一次有限安全复验。仅关闭 SG-01 Authority Fencing、SG-02 Enforcement Fail-closed、SG-03 Host Composition 的确定性正负路径，并落实 Web 与 TUI 分离验证调整。不重跑全部 IP 工作包，不开展 Round 5，不进入 Stage 5D/6。

**维护者 ALIGN（2026-12-12）**：Web 与 dsh-TUI 分离测试；Desktop 共用 Host/业务能力可由 Web 验证替代；Desktop 专属行为保留 `NOT_RUN`；保持 Profile 隔离；不得用历史证据、mock 或其他平台冒充通过。未获授权不 commit/push/merge/tag/release/发布 npm。

## 基线与非目标

- 分支 / HEAD：`feat/refactor-poc` / `38b4aba52f21d5c4280607cf9ed03212b4e4678e`。
- 固定 DSH：`0.2.2-rc.5`；固定 TUI：`0.20.2`，source pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0`。
- 安全复验候选由 Final Closure 候选增量产生：新增 evidence-only takeover barrier（环境变量关闭即无行为）、provider brand mismatch fail-closed、pre-commit/迁移崩溃与异常策略注入 harness。
- 未修改 AS-IS 合同、历史 ADR 或既有原始证据；Linux/Windows 原生与 Desktop 专属行为仍 `NOT_RUN`。

## 任务与依赖

| ID | 断言 | 证据 |
|---|---|---|
| SG-01 | COMMIT 前 SIGKILL 原子回滚；one-shot capability 未消费；旧代际入口拒绝；合法接管；DB/WAL/SHM 首次创建 0600、目录 0700 | `safety-transaction`、`safety-takeover` |
| SG-02 | Native 断连/Owner 死亡后、接管屏障释放前拒绝过期授权；合法接管后恢复；Enhanced 策略异常时 fs/bash/PTY fail-closed；混合模式与跨 Workspace 隔离 | `safety-takeover`、`safety-enhanced`、`safety-composition`、`safety-workspace` |
| SG-03 | 混合/部分 Provider 初始化不产生可授权运行态；brand mismatch 显式拒绝；安全恢复 | `safety-composition` |
| HOST | Web profile 与 TUI profile 分离；Desktop 仅复用共用 Host/业务能力 | `safety-web`、`safety-tui`；Desktop `NOT_RUN` |

## 验收与验证

- SG-01～03 无未处置安全关键 FAIL/PARTIAL。
- 受影响构建、typecheck、lint、imports/resources/docs、test、pack、packed smoke 通过；未受影响的 coverage/旧 IP 证据按身份复用。
- 保留 Linux/Windows 原生平台与 Desktop 专属行为未验证状态。
- 未 commit/push/merge/tag/release；等待维护者验收。

## 收尾

全部 SG 证据已落盘；未 commit/push/merge/tag/release，等待维护者验收。
