---
schema: 1
id: report-2026-12-15-stage-6-remediation
type: report
status: recorded
lang: zh
date: 2026-12-15
baseline: 3cfc003e9575ea4bfa4db4df68f1feea906d5233
result: pass-with-limitations
---

# S6-1 最终整改与 S6-2 就绪评估

## 范围与结论

维护者接受[主体成果](./2026-12-15-stage-6-domain-application-acceptance.md)后，本次只完成 S6-1 有限整改：Authority 边界、Root/Membership/Grant 领域聚合、能力与预算语义、确认与授权合同，以及 S60-R02/R03 验收证据关联。冻结目标、287 条验收用例、228 项义务、19 个 CT 目标、覆盖率门槛与现有生产入口均未变更；不提前实现 SQLite/IPC 或后续阶段。

整改候选提交为 `297a9d99da0cc2caa03e295a3e721a48c7216aa2`（父提交 `3cfc003e9575ea4bfa4db4df68f1feea906d5233`，分支 `develop`）。本地专项测试、全量合并覆盖率与现行工程门禁通过，同提交 CI `gate` 成功。2026-12-15 维护者正式接受该候选并判定 **PASS WITH LIMITATIONS**，**S6-1 已关闭**；正式关闭提交（同时为 S6-2 Entry Baseline）为 `30325321104978135583b4d66024e04bf389832b`。`stage-6.json` 的 `current` 已更新为 `S6-2`、`accepted` 含 S6-0/S6-1；S6-2 尚未启动，须另行授权。

## 验证环境

基线为 `develop@3cfc003e9575ea4bfa4db4df68f1feea906d5233`，冻结目标为 `b8b6cc95108d5e6431540e040065c4886e457d2d`。本机为 Darwin arm64、Node `24.22.3`、pnpm `11.25.0`。DSH 重构对照保持 `0.2.2-rc.5`，开发 pin 保持 `0.2.3-alpha.4`，兼容范围与默认关闭状态未改变。

## 结果与证据

### 整改内容

1. **Authority 边界**：[应用端口](../../packages/application/src/ports.ts)与[用例](../../packages/application/src/use-cases.ts)让查询、确认和回执统一经绑定 Host 连接的 `AuthorityFacade` 进入；Application 不再逐次获取或释放 `AuthorityLease`。Owner 在任期内持有租约，关库后释放，Follower 只经 Facade 请求 Owner；用例依赖中不再暴露存储、租约或原始确认端口。内存端口验证同一任期、交接与关库顺序，不宣称 SQLite、选主或 IPC 已实现。
2. **领域聚合**：[领域模型](../../packages/domain/src/model.ts)让 `Root`/`Membership`/`Grant` 聚合承担共享分类、授权代次与拒绝边界判定；`StoredRootRecord` 只保留为历史解码与迁移输入，不作第二个授权事实源。非规范、歧义或失配的历史授权不生成拒绝边界；历史解码、同根跨键独立授权与当前调用提权反例均覆盖。
3. **能力与预算**：[能力规则](../../packages/domain/src/capabilities.ts)对未知事实整式拒绝，即使同级已有决定性子树也不放行；规则编译与需求检查拒绝已退役能力 ID。`requiredMode` 仅在已认证 Enhanced 能补齐全部缺项且授权、平台、版本与 Host 上下文成立时给出，祖先上限、非法工具配置和失权不获豁免。[访问判定](../../packages/domain/src/access.ts)与用例使用注入的 `deadlineMonoMs`、`timeout` 和 `cancelled` 检查，在派发前、步骤间和返回前生效；对应正负测试已补充。
4. **确认与授权合同**：[确认用例](../../packages/application/src/use-cases.ts)把确认绑定到 Profile、Store、代际、操作、目标、计划与展示摘要；派发与提交前重新解析 live Session 和计划，拒绝 Host、Session、Profile、Workspace 或策略身份漂移、摘要不符、计划漂移、重放、过期、重复请求及非单次提权；未恢复已放弃的额外安全强化。[视图投影](../../packages/application/src/views.ts)在 `EffectiveScope` 键失配时返回不可用，不伪装为健康空范围。
5. **验收衔接**：[验收证据](../../scripts/lib/acceptance-evidence.mjs)和[矩阵](../../scripts/lib/acceptance-matrix.mjs)按精确 `specCommit`/`testedCommit`、实际运行身份、阶段下限、无 CT 用例的 `targetId: null` 非认证关联及精确版本展开校验；[迁移与阶段检查](../../scripts/lib/acceptance-migration.mjs)核对 S6-1 到期断言摘要、共享逻辑范围、入口、可发现测试名与唯一通过结果，并拒绝重复用例/序数。S60-R02/R03 剩余项及相关回归测试已补齐。

### 独立复核

独立 Reviewer 复核发现四项需要修正：祖先/非法工具上限拒绝错误附带 `requiredMode`；查询返回后未比较完整 Profile 身份；部分到期断言映射到未覆盖断言的测试且缺少退役能力 ID 拒绝测试；视图键失配未显式标记不可用。四项均已按下列方式整改并由 Reviewer 复查确认无残留阻断：

- 仅在普通工具上限分支调用 `enhancedRemedy`，祖先上限与非法工具配置不附带 `requiredMode`；补充两个反例。
- 查询解析返回 `{ origin, profile }`，返回后比较 `id`、`store`、`bindingEpoch`、`anchor`、`run`；补充查询中 Profile 漂移测试。
- 移除不实的到期断言映射，新增确认绑定/计划复检/单次消费专项测试，扩展条件测试覆盖退役能力 ID 拒绝，并实现规则与需求两层拒绝；补充重复用例/序数拒绝检查。
- 视图 `scope` 键失配返回 `authority: 'unavailable'`、`unavailable: 'scope-mismatch'` 且不暴露 scope 派生字段；补充测试。

### 本地验证结果

| 门禁 | 结果 |
| --- | --- |
| `pnpm exec vitest run tests/contracts/domain.spec.ts tests/contracts/application.spec.ts` | PASS；154/154 |
| `pnpm acceptance:test` | PASS；76/76 |
| `pnpm acceptance:check` | PASS；5 shards / 287 cases / 228 obligations |
| `pnpm acceptance:migration` | PASS；历史树 `eb2e1c8b…`，1218 mappings / 4 additions / 287 cases |
| `pnpm acceptance:evidence` | NOT_RUN；`certification: false`，0 runs / 0 accepted / 0 of 287 covered |
| `pnpm acceptance:matrix` | 展开校验 PASS；19 targets / 6150 expansions，状态保持 NOT_RUN |
| `pnpm test:coverage` | PASS；4/4 组通过并合并门槛：global 329 文件 77.28% lines / 73.25% statements / 75.89% functions / 68.76% branches；`core-auth` 20 文件 94.81% / 92.28% / 95.23% / 88.77%，均不低于原阈值 |
| `pnpm verify:all` | PASS；21 个阶段全部通过，含 build/typecheck/test（4 组）、smoke compose 58、behavior 137、journey 98、pack（tarball `dcb6efe896458530…`，2,479,091 bytes）、packed behavior 136 与 Auto Review 两轮开关 |
| `pnpm docs:check` / `docs:format:test` / `agents:test` | PASS；304 checked documents、13/13、24/24 |
| `pnpm lint` / `imports:check` / `workspace:check` / `workspace:build` | PASS；仅保留既有两条 `require-yield` warning |
| `pnpm coverage:check` / `compat:check` / `resources:check` / `resources:gate -- --static` | PASS；335 production files classified；4 条既有 manual applicability warning；静态治理通过，不代表动态资源验收 |
| `pnpm test:stage6-harness` | PASS；15 passed / 1 skipped |
| `pnpm test:panel-browser` / `test:remote-tree-browser` | PASS；两个 Chromium 套件通过 |

### 同提交 CI 与合并

[GitHub Actions 运行 49551265165](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/49551265165)（attempt 2）在精确提交 `297a9d99da0cc2caa03e295a3e721a48c7216aa2` 上完成：37 个作业全部成功，包括 releases、Node 26、平台安全、全部版本分组与[最终 gate 作业](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/49551265165/job/152620589304)。首次尝试仅 `verify (macos-latest, group 8, Node 24.22.3)` 的既有计时抖动失败（`tests/remote-copy.spec.ts:865` 的 `bounds a stalled hardlink without publishing again`，与本整改改动无关），随后在同一提交上仅重跑失败作业，该车道与 gate 均通过。

### 维护者签认、关闭与 S6-2 Entry Baseline

- 维护者接受提交 `297a9d99da0cc2caa03e295a3e721a48c7216aa2`，判定 **PASS WITH LIMITATIONS**；S6-1 关闭，不自动进入 S6-2。
- 正式关闭提交（同时为 **S6-2 Entry Baseline**）：`30325321104978135583b4d66024e04bf389832b`（`develop`）。该提交将 `stage-6.json` 的 `current` 更新为 `S6-2`、`accepted` 加 S6-1，并把 4 条 S6-1 迁移 additions 的 `migrationCommit` 固定为 `297a9d99da0cc2caa03e295a3e721a48c7216aa2`；1,218 条历史映射与 S6-2–S6-6 pending 到期项保持不变。
- 阶段退出检查改为核对最近已验收阶段（无已验收阶段时为当前阶段），因此 S6-1 关闭后进入 S6-2 不会提前要求完成 S6-2 的 pending 义务；S6-2 启动后先执行计划中的 S6-2-PRE。
- 关闭改动后复跑：`pnpm acceptance:test`（76/76）、`pnpm acceptance:check`、`pnpm acceptance:migration`（stage=S6-1）、`pnpm acceptance:evidence`（`NOT_RUN`，0/287）、`pnpm acceptance:matrix`（`NOT_RUN`，6150 展开）、`pnpm lint`、`pnpm typecheck` 与 `pnpm docs:check` 通过。

本报告、计划、参考与路线图在关闭提交之后记录；不合并 `main`，不发布。

## 限制与未验证项

内存端口没有执行 SQLite、真实选主、跨进程传输或平台认证；运行证据登记继续保持 `NOT_RUN`、`certification: false` 和 `0/287`。本地通过不等于 Darwin/Linux/Windows 全矩阵通过，CI 绿灯也只证明其实际执行的同提交车道。`tests/support/application-memory.ts` 仅为测试夹具，不升级为平台能力或认证证据。Authority、执行适配、生命周期装配、业务 Host 与双制品仍未在 S6-1 实现，S6-2 尚未启动。

S6-1 的 `testedCommit` 仍只校验 SHA 格式与证据内一致，实际 Git 身份校验尚未实现；共享逻辑断言与真实 Authority 验收的责任分离尚未落地。两项与全部未完成运行义务一并纳入 [S6-2-PRE](../plans/active/2026-12-14-stage-6-implementation-plan.md#s6-2-进入与前置检查s6-2-pre)，不在本次阶段关闭中扩大 S6-1 范围。

## 后续事项

S6-1 已正式关闭；**S6-2 尚未启动**，入口基线为 `develop@30325321104978135583b4d66024e04bf389832b`，须维护者另行授权。启动后先完成 S6-2-PRE 的 `testedCommit` 实际身份校验、共享逻辑断言与真实 Authority 验收责任分离，并保留全部 287 用例、228 义务、19 个认证目标、25 项 VOR 与 X01–X13 的未完成运行义务；详见 [Stage 6 实施计划](../plans/active/2026-12-14-stage-6-implementation-plan.md)。本次不进入 S6-2，不合并 `main`，不发布。
