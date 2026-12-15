---
schema: 1
id: report-2026-12-15-stage-6-domain-application-acceptance
type: report
status: recorded
lang: zh
date: 2026-12-15
baseline: b718c173e6b9e6d9fad443dd4972bb6c4d2a1c57
result: pass-with-limitations
---

# Stage 6 S6-1 领域与应用阶段验收报告

## 范围与结论

**S6-1 领域与应用实施完成，本地阶段验证通过（PASS WITH LIMITATIONS）。** 工作树位于 `feat/refactor-domain-aplication`，以 `b718c173e6b9e6d9fad443dd4972bb6c4d2a1c57` 为当前 HEAD、`70deb15613bb99bc056c6fd5be50ede4a7e04422` 为 S6-0 工程基线，未提交。范围覆盖 S6-1-PRE 的四项工程前置修正，以及 S6-1A–E 的纯 Domain、纯 Application、合同测试、入口迁移映射、覆盖率分组和 S6-1 阶段退出检查。

Domain 与 Application 位于 `packages/domain/` 与 `packages/application/`，不引入 DSH、Cordis、SQLite、Host UI、具体 I/O、时钟或随机性依赖；`application` 只依赖 `domain` 和本包。其余六个私有包仍为 S6-0 空边界；`src/` 运行时入口与发布面未被替换，DSH `0.2.2-rc.5` 重构基线、`0.2.3-alpha.4` 开发 pin、287 条验收用例与 228 项义务保持不变。

本阶段只证明纯函数、内存端口与阶段工程门禁，不产生运行认证、平台支持声明或 `SUPPORTED` 状态。未提交、未推送，未进入 S6-2。

## 验证环境

- 代码基线：`70deb15613bb99bc056c6fd5be50ede4a7e04422`（S6-0 实施基线）；当前 HEAD：`b718c173e6b9e6d9fad443dd4972bb6c4d2a1c57`（S6-0 验收记录提交）；分支：`feat/refactor-domain-aplication`；工作树包含本阶段未提交改动。
- 冻结目标：`b8b6cc95108d5e6431540e040065c4886e457d2d`；历史入口签认树：`eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e`。
- 本机：Darwin arm64、Node `v24.22.3`、pnpm `11.25.0`。
- 兼容基线：DSH `0.2.2-rc.5` 为重构对照，开发 pin 保持 `0.2.3-alpha.4`；本阶段未开展新版适配或兼容矩阵变更。

## 结果与证据

### S6-1-PRE 工程衔接

- **S60-R01 覆盖率分组随迁**：`scripts/lib/coverage-thresholds.mjs` 的 `core-auth` 专项分组扩展为 `{src/{roots,scope,fs,sandbox,dialects,providers,registry,registry-operation,registry-lease,process-fence}.ts,packages/{domain,application}/src/**/*.{ts,tsx}}`，阈值保持 lines 90、statements 88、functions 90、branches 78；`pnpm coverage:check` 显示 335 个生产文件、`core-auth` 组 20 个文件，未降低或缩减分母。Domain/Application 专项覆盖率实测 lines 99.73%、statements 99.48%、functions 100%、branches 99.31%，高于该组阈值。
- **S60-R02 证据组合关联**：`scripts/lib/acceptance-evidence.mjs` 校验 `targetId` 存在且 `hosts`、`platforms`、`versions`、`artifacts` 精确匹配认证目标，`modes`、`backends` 必须是目标子集；`retryOf` 必须保留同一用例、受测提交、目标与精确轴组合。失败/拒绝历史保留在不可变 run 与组合历史中，汇总分开记录实际提交、运行身份、逐断言失败数、组合历史与最终接受状态；重复 accepted 组合被拒绝，汇总始终保持 `status: NOT_RUN`、`certification: false`。
- **S60-R03 阶段级到期与退出**：`scripts/acceptance/stage-6.json` 增加 S6-0–S6-6 计划顺序、当前阶段 S6-1、已验收 S6-0、前置关系与 S6-1 必需条目；`validateStageExit` 校验阶段顺序、前置已接受、pending 映射/新增到期项、阶段必需入口与测试、目标路径及可选测试名。`pnpm acceptance:migration` 输出 `stage=S6-1` 且无退出错误；`pnpm acceptance:check` 将阶段退出检查接入 Stage 6 校验。
- **S60-R04 私有包清单清理**：八个私有包删除无效 `main`/`types`，补齐非空 `packageDocumentation`；`scripts/check-workspace.mjs` 拒绝私有包 `main`/`types` 并要求描述；根包 `exports`、`files` 与冻结发布面不变。`pnpm workspace:check` 通过（8 个私有包），`pnpm workspace:build` 在清空 `lib/` 后按依赖层级先构建声明/模块、再执行 `--noEmit` 类型检查，两步均通过。

### S6-1A–D Domain 与 Application

- **Domain**：实现身份与 `WorkspaceKey`/`StoreId`、路径几何与受保护边界、`Root`/`Membership`/`Grant`/授权代次、`classifyRoots` 与拒绝边界、三态访问/工具上限/提权/`EffectiveScope`、能力条件树/规则编译/能力解析与缺失拒绝。入口为 `packages/domain/src/index.ts`。
- **Application**：实现端口字典与端口集合、配置约束（根数量、`toolAccess`、`dshHome`、后台恢复、别名/访问/保护边界）、根命令与 edit 校验、规范 JSON 与 SHA-256、计划草稿/摘要/校验、计划绑定确认与有序提交验证、租约串行队列读写/刷新/查询/提案/批准/提交用例，以及 `MemberView`/`View`/`RootsView` 投影。入口为 `packages/application/src/ports.ts`、`use-cases.ts`、`views.ts`。
- **内存端口**：`tests/support/application-memory.ts` 只作为测试支撑，使用真实领域判定和应用确认原语，不接触文件系统、数据库、进程或系统时钟。
- **合同测试**：`tests/contracts/domain.spec.ts`（66 条）与 `tests/contracts/application.spec.ts`（51 条）覆盖正向与拒绝路径、配置与边界、计划/确认/消费、租约释放/取消、视图与范围投影；117 条全部通过。

### 本地质量门禁

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| Domain/Application 合同测试与专项覆盖 | `pnpm exec vitest run tests/contracts/domain.spec.ts tests/contracts/application.spec.ts --coverage --coverage.include='packages/{domain,application}/src/**/*.ts' --coverage.reporter=text-summary` | PASS；117 tests；lines 99.73%、statements 99.48%、functions 100%、branches 99.31% |
| 合同 + 工程边界测试 | `pnpm exec vitest run tests/contracts/domain.spec.ts tests/contracts/application.spec.ts tests/workspace-boundaries.spec.ts tests/engineering/coverage-map.spec.ts` | PASS；4 files / 140 tests |
| 验收门禁夹具 | `pnpm acceptance:test` | PASS；62 tests |
| Stage 6 harness | `pnpm test:stage6-harness` | PASS；15 passed、1 skipped |
| 私有包构建与类型 | `rm -rf packages/*/lib && pnpm workspace:build` | PASS；build 与 typecheck 均通过 |
| workspace 与发布面 | `pnpm workspace:check` | PASS；8 个私有包、冻结 exports 与依赖方向有效 |
| 导入图与资源登记 | `pnpm imports:check`、`pnpm resources:check` | PASS；导入图无新增违规；94 个任务、0 error、4 个既有 warning |
| 根类型检查 | `pnpm typecheck` | PASS；`tsconfig.host.json`、`tsconfig.client.json` |
| Lint | `pnpm lint` | PASS；0 error；仅 `src/client/files-tree/{face,providers/local}.ts` 2 个既有 `require-yield` warning |
| 覆盖率分类 | `pnpm coverage:check` | PASS；335 个生产文件已分类；`core-auth` 组 20 文件 |
| 验收完整性 | `pnpm acceptance:check` | PASS；5 shards、287 cases、228 obligations covered=228、19 CT targets |
| 入口迁移 | `pnpm acceptance:migration` | PASS；historical=`eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e`、mappings=1218、additions=4、stage=S6-1 |
| 运行证据汇总 | `pnpm acceptance:evidence` | PASS；`status=NOT_RUN`、`certification=false`、runs=0、covered=0/287 |
| 精确矩阵展开 | `pnpm acceptance:matrix` | PASS；`status=NOT_RUN`、`certification=false`、cases=287、targets=19、expansions=18640 |
| 文档门禁 | `pnpm docs:check` | PASS |

### 入口迁移映射

`scripts/acceptance/entry-migration.json` 保留 1,218 条历史 `mappings` 与签认树校验；未到期 pending 行按阶段登记为 S6-2–S6-6，S6-1 没有 pending 阻塞项。新增 4 条无历史来源的 `additions`：

- `packages/domain/src/index.ts`（`@dsh-plugin-multi-root-workspace/domain`，export `.`，13 个用例映射，测试 `tests/contracts/domain.spec.ts`）。
- `packages/application/src/ports.ts`（`@dsh-plugin-multi-root-workspace/application`，export `./ports`，8 个用例映射，测试 `tests/contracts/application.spec.ts`）。
- `packages/application/src/use-cases.ts`（export `./use-cases`，11 个用例映射，测试同上）。
- `packages/application/src/views.ts`（export `./views`，4 个用例映射，测试同上）。

四条新增均标记 `status=migrated`、`dueStage=S6-1`，`migrationCommit` 留空等待阶段提交固化；阶段退出检查已核对目标入口与测试文件存在。

### S6-2 Readiness

**READY（有条件）**：Application 已提供存储、租约、确认、物理身份、通道/请求/应答、环境、宿主生命周期与集成端口，Domain 提供可复用的身份、几何、访问与能力纯函数；`packages/authority` 仍为空边界，依赖方向已允许 `authority → application → domain`。S6-2 可在维护者验收并固化 S6-1 提交后启动，范围仍限于 SQLite Authority、单写租约、事务/回执/消费、IPC 与迁移隔离；本阶段未实施其中任何一项。

## 限制与未验证项

- 工作树改动尚未提交或推送；没有同提交 CI `gate`，没有维护者独立验收结论；`scripts/acceptance/stage-6.json` 仍记录 `current: S6-1`、`accepted` 仅含 S6-0。本报告不把本地通过写成 S6-1 已被维护者接受。
- 运行证据仍为空：`acceptance:evidence` 为 `0/287`、`acceptance:matrix` 的 18,640 条展开全部 `NOT_RUN`；没有 `SUPPORTED`、平台认证或发布声明。
- 本次专项覆盖率只覆盖 `packages/{domain,application}/src/**/*.ts`，未重跑全量合并 `pnpm test:coverage`；全量 Node/Browser 测试、`verify:all`、smoke、packed 检查未在本阶段本地执行。CI 同提交检查仍须在后续授权提交后重跑。
- 纯函数与内存端口不能替代 Authority、文件系统、进程围栏、平台原生适配或 Host 集成；S6-2–S6-6 的实现、迁移、兼容适配与真实运行取证仍未开始。
- 测试支撑 `tests/support/application-memory.ts` 仅为测试夹具，不得作为认证证据或平台能力证明；历史迁移新增项 `migrationCommit` 与 `targetTestNames` 未固化，待提交与后续阶段补齐。

## 后续事项

1. 提交维护者审阅本报告、代码与门禁输出；经授权后再 commit/push，并以提交后的同提交 CI `gate` 固化 S6-1 验收记录（更新 `stage-6.json` 的 `accepted` 与 `current`）。
2. 在 S6-1 获得维护者验收前不进入 S6-2，不修改冻结目标、ADR 正文、根发布 exports、DSH 兼容矩阵或默认关闭状态。
3. S6-2 启动时承接 Application 端口契约，优先实现 SQLite Authority/事务/回执/消费、单写 Lease、双向认证 IPC 与旧 JSON 迁移隔离，并按阶段退出检查补到期映射与独立运行证据。
