---
schema: 1
id: plan-2026-12-19-stage-6-lifecycle-plan
type: plan
status: planned
lang: zh
date: 2026-12-19
acceptance: pending
---

# S6-4 生命周期与装配实施计划

## 目标与范围

当前仅执行 S6-4-PRE，核对专项覆盖、验证上一阶段的日常回归、登记后续实施与验收责任。S6-4 正式实施须另行授权。阶段目标及先后关系见[总计划](./2026-12-14-stage-6-implementation-plan.md)，责任来源见[5E 运行义务](./2026-12-12-stage-5e-obligations.md)。

## 基线与非目标

从 `develop@41ed9cd1f167bd55837242ad01005627e500e4a8` 开始，沿用[关闭报告](../../reports/2026-12-19-stage-6-execution-adapter-closure.md)的限制、冻结目标与有效 ADR 修订链。DSH 对照为 `0.2.2-rc.5`，开发 pin 为 `0.2.3-alpha.4`。不修改上游、公开导出、默认模式或认证范围。PRE 不加入新的授权来源、不替换现有运行入口、不装配 Host，不将未实现的空导出或计划测试计为通过。

## 任务与依赖

[迁移登记](../../../scripts/acceptance/entry-migration.json)按历史用例与来源逐条指定目标和计划测试。表中为首要落点，跨包接线遵循[装配图](../../target/architecture/integration-v1.md)。保留 114 条 pending，测试尚未落地时名称为 unresolved、迁移提交为空。各项验收后再按实测目标回填。其余 216 条分属 S6-5 和 S6-6。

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

[阶段退出登记](../../../scripts/acceptance/stage-6.json)列出 requiredEntries、14 条冻结共享断言、4 项 host-runtime 义务及 15 个计划测试。共享断言仅验证判定逻辑。正式实施时为新增入口登记 additions、实测名称与测试文件，核实每个入口的目标导出，执行真实进程、IPC、SQLite 和平台文件系统验证。保留身份、环境、观察、负向路径、留存及复现材料。

- PRE 以 `pnpm acceptance:check`、`pnpm acceptance:test`、`pnpm acceptance:migration` 和[覆盖率门禁](../../development/verification-gates.md)核对登记与既有回归。S6-4 退出仍应因未完成映射与测试而失败，不为预登记创建空测试。
- 正式退出要求 `pnpm acceptance:stage-exit --stage S6-4` 实际执行通过、114 条到期映射清零、三平台证据和同提交完整 CI。保留全部分母与资源治理，核对 `acceptance:evidence` 和 `acceptance:matrix`，不得将阶段结果外推到产品认证。

## 风险与回滚

若装配失败或旧绑定无法核验，按冻结生命周期合同拒绝受影响入口，保留已确认事实，记录清理和失效结果。不得以自动回退、静默重启或删除授权记录替代受控恢复。

## 收尾

PRE 核对了 S6-3 关闭提交的[完整 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50480035392)与 [macOS 回归产物](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50480035392/artifacts/17306507750)。提交与 Git 树匹配，日常迁移指向 S6-3，运行义务 4/4、31/31。首次 Ubuntu 第 6 组进程清理失败，同提交重跑后 41/41 通过。该证据只覆盖关闭提交。S6-4 保持 planned，正式认证为 NOT_RUN。
