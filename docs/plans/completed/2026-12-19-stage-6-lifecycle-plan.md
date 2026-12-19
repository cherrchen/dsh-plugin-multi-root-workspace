---
schema: 1
id: plan-2026-12-19-stage-6-lifecycle-plan
type: plan
status: completed
lang: zh
date: 2026-12-19
acceptance: accepted
closure_report: report-2026-12-20-stage-6-lifecycle-closure
---

# S6-4 生命周期与装配实施计划

## 目标与范围

S6-4-PRE 已完成预登记；维护者已另行授权在 `feat/refactor-lifecycle-composition` 实施 S6-4。当前候选在私有包中实现组合健康、运行绑定、能力六关、激活协调、真实 Host 装配、逐入口拒绝及 LC-1 至 LC-4 退役/恢复，并完成三平台 CI 接线与验收登记；[初审](../../reviews/2026-12-19-stage-6-lifecycle-review.md)后，维护者授权扩展私有激活记录和启动器接口。整改通过复验并关闭。阶段目标及先后关系见[总计划](../active/2026-12-14-stage-6-implementation-plan.md)，责任来源见[5E 运行义务](../active/2026-12-12-stage-5e-obligations.md)。

## 基线与非目标

S6-4-PRE 从 `develop@41ed9cd1f167bd55837242ad01005627e500e4a8` 开始；S6-4 实施从授权基线 `feat/refactor-lifecycle-composition@53202fff7084a678eef3d1bdb3ab0b324e84d6f6` 开始，沿用[关闭报告](../../reports/2026-12-19-stage-6-execution-adapter-closure.md)的限制、冻结目标与有效 ADR 修订链。DSH 对照为 `0.2.2-rc.5`，开发 pin 为 `0.2.3-alpha.4`。不修改上游、根包公开导出、默认模式或认证范围，不将空导出、占位测试或共享逻辑证据计为真实 Host 通过。

## 任务与依赖

[迁移登记](../../../scripts/acceptance/entry-migration.json)按历史用例与来源逐条指定目标和计划测试。表中为首要落点，跨包接线遵循[装配图](../../target/architecture/integration-v1.md)。候选已把 114 条 S6-4 到期映射全部关联到实际导出的目标入口、已执行测试路径与真实测试名称，并登记 6 条 additions（`packages/adapters/src/dsh.ts`、`packages/distribution/src/launcher.ts`、`packages/hosts/src/{web,desktop,tui,settings}.ts`）；验收后 `migrationCommit` 固定为 `9b781872`。其余 216 条分属 S6-5 和 S6-6，继续保持 pending / NOT_RUN。各项验收后再按实测目标回填。

| 历史来源 | 数量 | 目标包与导出 | 后续实施责任 |
| --- | ---: | --- | --- |
| `src/scope.ts` | 38 | distribution `./bootstrap` | 接入共享授权投影和执行帧，禁止 Host 自行重建授权 |
| `src/command.ts` | 16 | hosts `./commands` | 可信管理请求和活动 Session 绑定 |
| `src/contract.ts` | 14 | application `./views` | 统一视图与操作判别，保持客户端协议边界 |
| `src/compat.ts` | 15 | adapters `./dsh` | 安装一致性和能力探测 |
| `src/compat/dsh-version.ts` | 11 | adapters `./dsh` | 版本事实与不兼容诊断 |
| `src/index.ts` | 10 | distribution `./bootstrap` | 启动、接线与清理栈 |
| `src/providers.ts` | 10 | distribution `./bootstrap` | 同代 Provider 配对与拒绝入口 |

1. **组合与准入。** 从[能力六关](../../target/architecture/capabilities-v1.md)和[运行绑定](../../target/architecture/lifecycle-v1.md)建立实测组合、能力失效与状态投影。VOR-02 验证共享意图下各 Host 独立绑定、closing 竞争、过期 ACK、接管与无关域可用。
2. **冷启与迁移。** 按[激活合同](../../target/architecture/activation-v1.md)在 distribution `./launcher` 和 bootstrap 接线。VOR-24 以真实持久化与进程竞争验证单次 claim、崩溃不回放、升级回滚、旧偏好及一次通知。
3. **发布与恢复。** 先装拒绝点，再按[Host 合同](../../target/architecture/hosts-v1.md)验证 Web、Desktop、TUI 的状态和派发。VOR-22 复现 SG-03，核对 invalid-composition、文件及进程零副作用、显式健康冷恢复。含 Session 切换、失权、迟到结果和 X01–X13 入口。原生接缝无法兑现时提交 ALIGN。
4. **撤除与重装。** VOR-20 逐项核对 LC-1 至 LC-4。区分正常退出、HMR、明确卸载与被迫失控，检查安全交接、清理失败、安装连续性未知、重装无遗权以及在途操作的 CD-A09 边界。

## 验收与验证

[阶段退出登记](../../../scripts/acceptance/stage-6.json)列出 requiredEntries、14 条冻结共享断言、4 项 host-runtime 义务及 20 个登记测试。共享断言仅验证判定逻辑。候选已登记全部 6 条新增入口、实测测试名称与测试文件，核实目标导出，并在真实 SQLite/Authority、真实临时文件系统与子进程上执行进程、IPC、SQLite 与平台文件系统路径；真实 Host 接线覆盖 Web/Desktop/TUI 视图、管理请求、活 Session 与 SG-03 混合组合零副作用。

- `pnpm acceptance:check`、`pnpm acceptance:test`、`pnpm acceptance:migration`、`pnpm acceptance:evidence`、`pnpm acceptance:matrix` 与[覆盖率门禁](../../development/verification-gates.md)已验证登记和既有回归；`acceptance:evidence`/`acceptance:matrix` 保持 `NOT_RUN`、`certification: false`。
- 本地 `pnpm acceptance:stage-exit --stage S6-4` 通过：shared-logic 14/14、运行义务 4/4（整改后 20/20 测试）、到期映射 114/114、additions 6/6；下游 216 条保持 pending/NOT_RUN。
- `.github/workflows/authority-runtime.yml` 在 macOS、Linux、Windows 车道显式执行 `pnpm acceptance:stage-exit --stage S6-4` 并将结果 JSON 收入同提交制品，保留既有 S6-3 回归与 Authority 原生回归。关闭后同一工作流保留三平台回归；保留全部分母与资源治理，不将阶段结果外推到产品认证。

## 风险与回滚

若装配失败或旧绑定无法核验，按冻结生命周期合同拒绝受影响入口，保留已确认事实，记录清理和失效结果。不得以自动回退、静默重启或删除授权记录替代受控恢复。实现细节见[生命周期、组合健康与 Host 装配架构](../../architecture/lifecycle-composition.md)，候选验证与限制见[实施与验证报告](../../reports/2026-12-19-stage-6-lifecycle-composition-implementation.md)。

## 收尾

PRE 已核对 S6-3 关闭提交的[完整 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50480035392)与 [macOS 回归产物](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50480035392/artifacts/17306507750)；该证据只覆盖关闭提交。S6-4 原候选 `e1dd6a536d2a9089bb06d599f7e851ca3d635286` 的同提交 [完整 CI run 50514140308](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50514140308) attempt 1 通过（41/41 作业成功，含三平台 authority `s6-4-stage-exit.json` PASS 与 `gate`）；候选实现、阶段退出与失败重试记录在[实施与验证报告](../../reports/2026-12-19-stage-6-lifecycle-composition-implementation.md)。整改提交 `9b781872` 已以 PASS WITH LIMITATIONS 验收，见[关闭报告](../../reports/2026-12-20-stage-6-lifecycle-closure.md)。正式认证仍为 NOT_RUN。
