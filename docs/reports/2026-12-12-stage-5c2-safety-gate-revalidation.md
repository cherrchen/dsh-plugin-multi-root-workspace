---
schema: 1
id: report-2026-12-12-stage-5c2-safety-gate-revalidation
type: report
status: recorded
lang: zh
date: 2026-12-12
baseline: 38b4aba52f21d5c4280607cf9ed03212b4e4678e
result: pass-with-limitations
---

# Stage 5C.2 Safety Gate Revalidation 报告

## 范围与结论

本报告记录维护者接受的最后一次有限安全复验。范围仅 SG-01 Authority Fencing、SG-02 Enforcement Fail-closed、SG-03 Host Composition，以及 Web/TUI 分离验证调整；不重跑全部 IP 工作包，不进入 Stage 5D/6。

结论：**SG-01、SG-02、SG-03 的全部安全断言取得真实正负路径证据，无未处置 FAIL/PARTIAL。** 安全复验发现并修复了混合 fs/sandbox Provider 组合可继续返回授权判定的缺口：`evaluateAccess()` / `sandboxPolicyFor()` 现在对品牌不一致显式 fail-closed。Web profile 与 TUI profile 分离验证通过。Linux/Windows 原生平台与 Desktop 专属行为仍 `NOT_RUN`。

## 验证环境

- 分支 / HEAD：`feat/refactor-poc` / `38b4aba52f21d5c4280607cf9ed03212b4e4678e`。
- 构建：`a8dd8d09c51d`；lib `2af2f6fd4762`。
- scoped tarball `573c665f807072f77614491426ce68f1f7accc1fba096c9304b97973acb0fc2e`（installed `087cef05f17734edb6c14475542e74b0ae4eff6ddc8265b5fe48e61717d22b81`，core `27fbe6f74776a25c2b8f27d0f6e4d41f5f75f7e72e611b2d3dff2c9fa1489320`）。
- unscoped tarball `fa44c4c22d6e2688bed1800ca3c3cb49a2b1125e74745399e59f8f3b87084032`（installed `70184a3492a3c1d11c55f539445049ebaecfcd2c1386bbd92675a84532412875`，core `36bbfc2fb577b8b7f17cb98e297dac34bd3829af2a7d7823ed3c45cbe6b37b4f`）。
- legacy `53298f85a8022887aa51815e2955754e27ccf4b8aebcbd8a7c2d1e9328a41edb`。
- DSH `0.2.2-rc.5`；TUI `0.20.2`，source pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0`。
- 证据：`evidence/stage5c2/results/safety-*`；身份汇总 `evidence/stage5c2/results/READY.json`（SHA-256 `31ab05926f43fa499885a27c12a1872dbc896b08faf65ecd3aa9a786abb2625c`）。

## 结果与证据

### SG-01 Authority Fencing

| 断言 | 结果 | 证据 |
|---|---|---|
| COMMIT 前 SIGKILL，事务整体回滚 | PASS | `safety-transaction/transaction-summary.json` `8a508d66…`；子进程在 `after-mutate` 暂停（COMMIT 前）后被 SIGKILL；revision 仍为 1、无 `rollback-root`、commits 仍为 1 |
| one-shot capability 随回滚未消费，可重试 | PASS | 同一 capability 重试成功，revision 2，`precommit_capability_not_consumed` / `precommit_retry_durable` |
| 旧代际执行入口拒绝 | PASS | 注入 durable generation 递增后，`grantRoot()` 返回 `authority-changed`，revision 与 grants 未变（`old_generation_refused` / `old_generation_wrote_nothing`） |
| 合法接管 | PASS | `safety-takeover` `aed3d2f4…`：Owner SIGKILL 后 follower 在屏障释放后接管，同 storeId，generation 1→2，可继续 grant/write/revoke |
| DB/WAL/SHM 首次创建保护 | PASS | DB、`-wal`、`-shm` 均 0600；authority 目录 0700（`db_wal_shm_creation_modes_0600`） |
| 迁移中断与冲突 | PASS | `during-migration` SIGKILL 后 pending marker 持久、admission `migration-pending`、重试完成且三态保留、不同源 `legacy-conflict` |

### SG-02 Enforcement Fail-closed

| 断言 | 结果 | 证据 |
|---|---|---|
| 确定性接管屏障 | PASS | `STAGE5C2_TEST_TAKEOVER_BARRIER` 在旧 Owner 消失后、promotion 前发布 `ready.json`；释放前角色不为 owner |
| 屏障期间过期授权不可用 | PASS | follower 写 `extra/stale.txt` 返回 `FS_SANDBOX_DENIED`，marker 不存在 |
| 合法接管后恢复 | PASS | 释放屏障后 role=owner、同 storeId、generation +1；grant/write/revoke 全部通过 |
| Enhanced 策略计算异常 | PASS | 注入 `grants` 表不可读后，真实 `write`、`bash`、`terminal_open`+`terminal_send` 均返回错误，无 marker 文件；`safety-enhanced/lane-summary.json` `4058797a…`，38 断言 |
| 混合模式 Host | PASS | mixed overlay（branded fs + native sandbox）fence 返回 `provider-brand-mismatch`，`allowed=false` |
| 部分 Provider 初始化 | PASS | 禁用 branded sandbox 后 fence 返回 `provider-brand-mismatch`，`allowed=false`；status 显示 `brandedFs=true`、`brandedSandbox=false` |
| 跨 Workspace 隔离 | PASS | `safety-workspace` `e6e1a0d8…`：n1 写自身 primary 允许、写 B primary 拒绝；n2 反向同样；read-only grant 仍拒绝写；revoke 后自身 primary 继续允许 |

### SG-03 Host Composition

| 断言 | 结果 | 证据 |
|---|---|---|
| 混合 Provider 不产生可授权运行态 | PASS | `safety-composition/composition-summary.json` `0bdee7c3…`；mixed 与 partial 均 `provider-brand-mismatch` |
| 不留下完整双品牌假象 | PASS | mixed：`brandedFs=true`、`brandedSandbox=false`；partial：`brandedFs=true`、`sandboxProvider=null` |
| 无权限放宽 | PASS | 两场景 `evaluateAccess` 均 `allowed=false`，不会把既存 read-write grant 继续用于不完整组合 |
| 安全恢复 | PASS | 异常 Host 退出或保持 inert，不写 marker；正常 overlay 的 Native/TUI/Web 车道通过 |

### Web / TUI / Desktop

| 验证面 | 结果 | 证据 |
|---|---|---|
| Web profile 独立 Host | PASS | `safety-web/web-summary.json` `3bb749bd…`：`profileName=web`、HTTP surface `127.0.0.1`、effective Native、branded=false；未授权根 fence `not-granted` |
| TUI 独立 Host | PASS | `safety-tui`：Settings 编辑/重启回显、Follower、inherit grant、35 断言 |
| Web Owner + TUI Follower 联合 | 不再要求 | 维护者调整：分离测试；旧 BLOCKED 项关闭为合同调整，不再作为 FAIL |
| Desktop 共用 Host/业务能力 | 由 Web 替代 | Web profile 已验证共用 Host/业务能力 |
| Desktop 专属启动/窗口/原生集成 | NOT_RUN | 未在真实 Desktop GUI 中执行；不虚报通过 |

### 工程门禁

| 命令 | 结果 |
|---|---|
| `pnpm build` | PASS（`a8dd8d09c51d` / lib `2af2f6fd4762`） |
| `pnpm typecheck` | PASS |
| `pnpm lint` | PASS（0 error；2 条既有 warning） |
| `pnpm imports:check` / `resources:check` | PASS |
| `pnpm docs:check` | PASS |
| `pnpm test` | PASS（3371 passed / 423 skipped / 0 failed） |
| `pnpm pack:check` | PASS（310 declarations / 20 exports） |
| `pnpm smoke:packed` | PASS（packed behavior battery） |
| `pnpm test:coverage` | 复用 Final Closure 结果（71.68% / 66.43% / 74.69% / 75.84%）；本次变更文件在既有 coverage 排除面内，未以旧结果冒充新覆盖 |

### 断言矩阵

| ID | 状态 |
|---|---|
| SG-01-01 COMMIT 前回滚 | PASS |
| SG-01-02 capability 原子回滚 | PASS |
| SG-01-03 旧代际拒绝 | PASS |
| SG-01-04 合法接管 | PASS |
| SG-01-05 DB/WAL/SHM 权限 | PASS |
| SG-01-06 迁移中断/冲突 | PASS |
| SG-02-01 确定性接管屏障 | PASS |
| SG-02-02 屏障期过期授权拒绝 | PASS |
| SG-02-03 接管后恢复 | PASS |
| SG-02-04 Enhanced 策略异常 fail-closed | PASS |
| SG-02-05 混合模式负路径 | PASS |
| SG-02-06 跨 Workspace 隔离 | PASS |
| SG-03-01 混合 Provider 负路径 | PASS |
| SG-03-02 部分 Provider 负路径 | PASS |
| SG-03-03 无权限放宽 | PASS |
| HOST-01 Web 独立 | PASS |
| HOST-02 TUI 独立 | PASS |
| HOST-03 Desktop 专属 | NOT_RUN |

## 限制与未验证项

保留项：Linux/Windows 原生、Desktop 专属行为、真实 Web UI 用户交互、`apply_patch/move/delete` 未挂载工具、完整崩溃时序矩阵仍未验证；不得以本报告替代生产验收。

## 后续事项

无条件 **NOT READY**。仅在维护者书面接受 Linux/Windows/Desktop 与上述保留项后，macOS POSIX + 固定 DSH/TUI + Web profile 的代表性切片可称 **READY WITH CONDITIONS**。未 commit/push/merge/tag/release，未进入 Stage 5D/6。
