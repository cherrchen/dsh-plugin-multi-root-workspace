---
schema: 1
id: ref-stage-6-engineering-foundation
type: reference
status: current
lang: zh
date: 2026-12-16
---

# Stage 6 工程基础参考

## 范围与适用版本

本文拥有 S6-0 建立并由 S6-1-PRE 与 S6-2-PRE 修正的 workspace 工程契约、依赖图、验收证据登记、历史树追踪、阶段退出检查与精确矩阵操作入口。适用于 Stage 6 重构分支；行为基线固定为 DSH `0.2.2-rc.5`。产品行为、授权语义与发布支持范围不变。

目标设计见[装配图](../target/architecture/integration-v1.md)与[发行设计](../target/architecture/distribution-v1.md)；阶段边界见[Stage 6 实施计划](../plans/active/2026-12-14-stage-6-implementation-plan.md)与 [S6-2 Authority 与存储实施计划](../plans/completed/2026-12-16-stage-6-authority-storage-plan.md)。本文描述已实现的工程设施；S6-1 的 Domain/Application 实现见[领域与应用核心](../architecture/domain-application-core.md)，已通过验收并由关闭提交 `30325321` 固化；S6-2 已关闭，见[复核及关闭报告](../reports/2026-12-19-stage-6-authority-closure.md)。

## 技术参考

### Workspace 与公共面

`pnpm-workspace.yaml` 同时包含现有发布包与 `packages/*` 私有包。八个私有包为 `domain`、`application`、`authority`、`execution`、`features`、`adapters`、`hosts`、`distribution`，统一使用 `@dsh-plugin-multi-root-workspace/<package>` 命名，只通过各自 `package.json` 的 `exports` 暴露冻结目标入口。现有根包名称、`exports`、`files`、client loader 锚点与 `src/` 实现保持不变；私有包不进入发布 tarball。

S6-1 已实现 `domain` 与 `application` 的纯函数、端口/用例与视图；S6-2 已实现 `authority`、`adapters` 与 `distribution/bootstrap` 的 Authority/存储组合入口；S6-3 已实现 `execution` 的 Native/Enhanced Provider、文件效果、进程/PTY/PTC 围栏与操作帧；S6-4 已在 `adapters/dsh`、`distribution/launcher`、`distribution/bootstrap`、`hosts` 与 `application/views` 中实现组合健康、运行绑定、能力六关、激活协调、Host 接线、退役/恢复和生命周期视图。S6-5 已实现 `features` 的六个冻结业务入口（Files、Context、Worktree、Review、OPS、Remote）、`adapters` 的真实 Node/文件系统/Git/SSH/Windows 端口及 `distribution` 的统一组合根与 Host feature 路由，结构见[业务功能与远端](../architecture/features-remote.md)；`hosts` 继续只做入口、活 Session 绑定、协议转换与视图贡献，不包含业务工作流或占位返回。私有包不得声明 `main` 或 `types`，必须提供非空 `packageDocumentation`，入口仅由 `exports` 决定。静态允许方向为：

```text
distribution → {hosts, features, adapters, execution, authority} → application → domain
```

中间层也可直接依赖 `domain`。跨包导入只允许包名及已声明 exports；禁止相对跨包、`src/` deep import、未导出子路径和反向依赖。node 环境包只能通过 `workspace-boundaries.json` 中显式的 `externalDependencies` 声明已被根清单 pin 住的外部依赖，且版本必须与根清单一致。S6-2 有限 ALIGN 允许 `packages/adapters` 声明 `@deepseek-ai/node-addon-system` `0.1.2`（根 peer/dev pin，宿主随 DSH 提供），用于复用既有 `flock` 原生原语；该声明不新增发布依赖、不改变根包 `exports`、`files` 或任何公共入口。

### 工程入口

| 命令 | 职责 | 失败条件 |
| --- | --- | --- |
| `pnpm workspace:check` | 校验私有包、非空描述、禁止 `main`/`types`、exports、依赖方向、构建配置与根发布面隔离 | 包缺失、非私有、无效声明、入口或方向不符、根公共面漂移 |
| `pnpm workspace:build` | 清空 `lib/` 后按依赖层级先构建各私有包声明与模块，再执行 `--noEmit` 类型检查 | 任一包构建、类型或声明生成失败 |
| `pnpm imports:check` | 扫描 `src/` 与 workspace 生产根，解析静态、动态、type 与 typeof 边，重算文件/包 SCC、入口可达和禁止边 | 新环、悬空导入、深导入、反向依赖、平台或 peer 边界违规 |
| `pnpm coverage:check` | 将全部生产源文件映射到既有覆盖分组或明确平台专有分组 | 新生产文件未归组；不改变既有阈值 |
| `pnpm resources:check` | 覆盖根与包脚本、verify 子任务和 CI 工程入口 | 未登记入口、依赖无效、策略旁路 |
| `pnpm acceptance:check` | 校验 287 条用例、228 项义务、19 个认证目标及冻结设计投影 | 分母、引用、展开、证据类别或追踪投影不符 |
| `pnpm acceptance:evidence` | 校验独立运行登记并生成汇总；绑定真实提交/树或制品身份、认证目标与精确轴组合，保留失败历史与最终接受状态，并按 `verificationClass` 分离共享逻辑与运行证据 | 错身份、缺证、错树、跨提交拼接、目标或轴不符、重复 accepted 组合、未复核、静态证据冒充运行证据或缺失 `verificationClass` |
| `pnpm acceptance:migration` | 日常回归：校验签认 Git 树历史路径、双向入口映射与最近已验收阶段的到期/退出检查 | 历史树不可读、来源丢失、到期目标缺失、阶段前置/必需入口/测试名或到期项阻塞 |
| `pnpm acceptance:stage-exit --stage <S6-x>` | 候选阶段退出：只接受显式 `--stage` 且目标必须等于当前阶段；校验迁移与阶段退出，并分别执行 shared-logic `dueAssertions` 与真实 `runtimeObligations` | 缺少阶段参数、使用已验收/未来阶段、pending 到期映射、缺失入口/测试、due 断言或运行义务失败、证据要求不符 |
| `pnpm acceptance:matrix` | 展开精确版本、能力子集、平台、Host、制品、模式和后端的适用交集 | 漏项、重复、跨轴外推或未声明排除 |
| `pnpm acceptance:test` | 运行验收门禁正负夹具 | 任一夹具失败 |

导入图缓存只保存解析记录；包方向、exports、SCC、可达性与禁止边在每次命中时重算。缓存身份包含 workspace 清单、规则、解析器与 TypeScript 版本。源文件读取按实际文件大小有界分配，不使用固定最大缓冲逐个文件复制。

覆盖率映射不降低阈值、不排除既有文件，也不把未执行文件当作已覆盖。迁移时按来源路径保留安全、上下文、Files、远端与客户端分母；平台专有文件必须具有明确替代证据类别。

### 独立运行证据

运行结果保存在被忽略的 `.engineering/acceptance/runs/`，与 `scripts/acceptance/` 的设计规格分离。运行记录、证据包与事件须关联同次实际运行。`specCommit` 核对当前验收规格内容（含模型、用例、认证目标、义务与阶段计划，其中 `stage-6.json` 为可选规格文件），规则保持不变；`testedCommit` 须为全 40 位小写 SHA，且指向仓库中真实、无歧义的 commit 对象（对象类型为 commit 且 `git rev-parse --verify --quiet <sha>^{commit}` 成功），并绑定该提交的实际树身份。`runtime.testedTree` 必须等于 `git rev-parse <testedCommit>^{tree}`；有 `runtime.artifactSha256` 的制品运行另须 `runtime.artifactSourceCommit === testedCommit` 且 `runtime.artifactSourceTree === testedTree`，无制品运行不得携带制品来源字段。证据包与每个事件必须携带与运行登记相同的 runtime 身份；伪造或缺失提交、错树、跨提交拼接、制品来源提交不符与 `specCommit` 漂移均拒绝。`stage` 必须是 runtime 阶段且不早于该用例的 `implementation_stage`。每轴填写单个实际值，版本必须精确到具体 DSH 或 TUI 版本，不能填写 `support-matrix`；只接受矩阵展开中该用例、目标及版本的交集。有 CT 时核对声明目标以及 Host、平台、制品、模式和后端，无 CT 时显式填写 `targetId: null`。

`runtime` 记录 HostRun、CPU 架构、系统构建、变体、受测树及制品 SHA-256；允许无制品的场景须说明依据。记录还包含逐断言预期/实际、独立观察、拒绝副作用、证据包摘要、复现步骤和复核结论。每条运行必须声明 `verificationClass`，允许值为 `shared-logic`、`authority-runtime`、`execution-runtime`、`host-runtime`、`artifact-runtime`。`shared-logic` 仅证明共享逻辑判定，不得升级为 Authority、IPC 或平台证据；内存端口与共享逻辑测试不构成运行认证。

写入采用追加/原子方式；`retryOf` 必须保留同一用例、受测提交、目标、验证类别、精确轴组合与 runtime 身份（`hostRun` 除外），失败与原始证据不得覆盖。pending/rejected 历史用于保留失败轨迹，不阻断汇总；重复 accepted 组合被拒绝。校验拒绝错身份、缺证、错树、跨提交拼接、partial、未复核、跨制品拼接和静态证据升级。汇总始终为 `status: NOT_RUN`、`certification: false`，输出 run 总数、失败断言数、逐组合历史与最终状态、`acceptedByClass`、共享逻辑单列计数与覆盖用例；`acceptedCases`、`coveredCases` 与 `coveredCombinations` 只统计非 `shared-logic` 的 accepted 运行，共享逻辑单列 `sharedLogicCases` 与 `sharedLogicCombinations`，单条 pass 不外推为整例、目标或支持矩阵通过。测试夹具不进入正式运行登记。

### 历史树与入口迁移

入口拆分由映射的 testRevision 保留历史与修订提交、原测试及后继测试。终阶段日常静态校验回查此前阶段到期的共享断言及具名运行引用。AST 匹配仅证明入口仍可定位，不提升 unresolved 映射或运行状态。

历史 `implementation` / `tests` 路径以维护者签认提交 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e` 的 Git 树对象校验；当前工作树继续校验 AS-IS 路径。`scripts/acceptance/entry-migration.json` 按用例 ID、入口类型与原路径关联目标包、入口、符号、测试路径/名称、迁移提交和状态。阶段计划中的 `dueAssertions` 逐项核对用例断言摘要、`shared-logic` 范围、目标新增入口与测试名称；`dueAssertions[].entry` 必须指向已迁移且 `dueStage` 不晚于目标阶段的新增入口，每个新增入口的 `targetTestName` 须由一条 `dueAssertion` 行或同测试文件的 `runtimeObligation` 覆盖，未覆盖即拒绝。`acceptance:check` 执行日常静态阶段退出校验，`acceptance:migration` 另执行最近已验收阶段的合同测试并核对每个到期断言唯一匹配通过的测试结果。

映射允许拆分与合并，但每个历史来源与义务关联必须保留。未到期入口显式 pending 并登记 `dueStage`；S6-1 的 4 条 additions 已将 `migrationCommit` 固定为 `297a9d99da0cc2caa03e295a3e721a48c7216aa2`。S6-2 到期责任修正：`src/registry-operation.ts` 与 `src/profile-isolation.ts` 的 pending 映射归 S6-3，`src/remote/{plane,manifest,capabilities,ssh-environment}.ts` 归 S6-5；`src/registry.ts`、`src/registry-lease*.ts`、`src/authority/*` 与 `src/compat/authority-storage.ts` 保留 S6-2；S6-2 登记了 96 条到期映射（全部迁移至 Authority/Storage 目标入口）、6 条新增入口、18 条 shared-logic due 断言与 12 项 runtime 义务，全部 1218 条历史映射、用例与义务不减少。S6-3 登记了 118 条到期映射（全部迁移至 `packages/execution` 目标入口）、4 条新增入口（`native.ts`、`enhanced.ts`、`runtime.ts`、`windows-runner.ts`）、28 条 shared-logic due 断言、4 项 runtime 义务（31 条测试）与 8 条平台原生观察。迁移门禁按 Linux/macOS/Windows 至少 4/3/3 条检查登记、关联义务、测试标题与冻结断言摘要，实际执行另看平台结果。S6-3 到期映射和新增入口的 `migrationCommit` 固定为 `0c023a574e4e3e8dcf0fb139e53a14b193ac1572`。S6-2 阶段计划必须声明 `requiredEntries`、`dueAssertions`、`runtimeObligations` 与 `evidenceRequirements`：`dueAssertions` 仅允许 `shared-logic`；`runtimeObligations` 列为 `{id, area, description, testFile, testNames[], requires[]}`，测试文件必须真实存在且不得是 shared-logic 到期断言的测试文件，`requires` 非空且取自 `sqlite`、`real-process`、`ipc`、`flock`、`platform-fs`、`legacy-json`、`physical-identity`，其测试由阶段退出实际执行并逐个核对通过结果；`evidenceRequirements` 声明 `verificationClasses`、与 runtime 义务并集一致的 `requires`、`requiredEvidence`（须含六类基础证据）、`outputStatus: NOT_RUN` 与 `certification: false`。到期目标必须存在于受测提交且测试可发现；新增入口必须说明无历史来源、声明目标包导出并关联目标测试。CI 获取签认树，不得用浅克隆缺失或当前文件存在替代历史校验。

仅末阶段可在验收后保留为 `current`，以便显式重跑。此时必须已验收全部前序阶段，末阶段迁移与新增入口须绑定其验收提交，并检查 S6-1 至 S6-6 的必需入口和测试文件。

`acceptance:migration` 是日常回归门禁：默认检查最近已验收阶段（当前为 S6-6），输出 `mode=daily-regression`、`current=S6-6`、`candidate-stage-exit=NOT_RUN`，并拒绝 `--stage`，不得用于宣告当前阶段完成。候选阶段退出必须显式运行 `acceptance:stage-exit --stage <S6-x>`；该命令没有默认阶段，目标阶段必须等于 `stagePlan.current`，校验迁移与阶段退出后分别执行 shared-logic `dueAssertions` 与真实 `runtimeObligations` 测试，并分别输出共享逻辑断言（执行数/通过数）、运行义务（总数/通过数/测试数）、未到期 pending（`NOT_RUN`）与运行证据登记（`NOT_RUN`、`certification: false`）。阶段退出只读，不写 `.engineering/acceptance/`，不生成 `SUPPORTED` 或平台认证；任一失败测试或缺失义务均阻断。候选阶段实现或测试未落地时，显式退出检查会失败。

### 精确矩阵与平台车道

矩阵以 DSH `0.2.2-rc.5` 为重构对照，`support-matrix` 展开为当前 allowlist 的精确版本，并按 SSH、Auto Review、OPS 等能力子集过滤。每条展开记录保留 Host、平台、架构、制品、模式、后端、认证目标与用例交集；无 CT 的必需用例单列。未声明组合保持 `NOT_RUN`，排除项必须附维护者裁决。

Darwin、Linux、Windows 车道独立计划、执行与归档。平台 harness 通过统一 Supervisor 拥有子进程、超时与清理；fake 端口只证明契约，不为平台签证。崩溃点、拒绝点和物理身份设施只提供可执行测试基础，不在 S6-0 实现 Authority 或执行行为。

## 来源与验证

- workspace 与图：`scripts/check-workspace.mjs`、`scripts/build-workspace.mjs`、`scripts/check-import-graph.mjs`、`scripts/lib/workspace-graph.mjs`、`workspace-boundaries.json`。
- 覆盖与治理：`scripts/check-coverage-map.mjs`、`scripts/lib/coverage-map.mjs`、`scripts/check-engineering-registry.mjs`。
- 验收：`scripts/check-acceptance*.mjs`、`scripts/check-entry-migration.mjs`、`scripts/check-stage-exit.mjs`、`scripts/lib/acceptance-evidence.mjs`、`scripts/lib/acceptance-migration.mjs`、`scripts/lib/acceptance-matrix.mjs`、`scripts/acceptance/stage-6.json`；门禁夹具在 `tests/acceptance-evidence.test.mjs`、`tests/entry-migration.test.mjs`、`tests/check-acceptance.test.mjs`。
- 阶段到期断言、运行义务与测试证据：`scripts/acceptance/stage-6.json` 的 `dueAssertions`、`runtimeObligations` 与 `evidenceRequirements`、`scripts/acceptance/entry-migration.json` 的 additions、`tests/contracts/domain.spec.ts`、`tests/contracts/application.spec.ts` 及 S6-2 到期测试。
- CI 与设施：`scripts/ci/check-foundation.mjs`、`scripts/ci/platform-lanes.mjs`、`tests/support/` 与 `tests/engineering/` 的 S6-0 harness 测试。
- 领域与应用实现：`docs/architecture/domain-application-core.md`、`packages/domain/src/`、`packages/application/src/`、`tests/contracts/`。
- 点时间结果：`docs/reports/2026-12-14-stage-6-foundation-acceptance.md`、`docs/reports/2026-12-15-stage-6-domain-application-acceptance.md`、`docs/reports/2026-12-15-stage-6-remediation.md`。
- S6-2 前置与责任边界：`docs/plans/completed/2026-12-16-stage-6-authority-storage-plan.md`。
- S6-3 执行适配：`docs/architecture/execution-adapter.md`、`docs/plans/completed/2026-12-19-stage-6-execution-adapter-plan.md`、`docs/reports/2026-12-19-stage-6-execution-adapter-acceptance.md`、`packages/execution/src/` 与 `tests/{contracts,integration}/execution-*`。
- S6-4 生命周期与装配：`docs/architecture/lifecycle-composition.md`、`docs/plans/completed/2026-12-19-stage-6-lifecycle-plan.md`、`docs/reports/2026-12-19-stage-6-lifecycle-composition-implementation.md`、`packages/adapters/src/dsh.ts`、`packages/distribution/src/{bootstrap,launcher}.ts`、`packages/hosts/src/` 与 `tests/{contracts,integration}/lifecycle-*.spec.ts`。

## 限制

S6-1 只实现纯 Domain 与 Application 及内存端口合同测试，已通过验收并关闭；S6-2 Authority 与存储已验收关闭，S6-2-PRE 建立证据身份绑定、`verificationClass` 责任分离、显式阶段退出与到期责任修正，并登记 S6-2 的 96 条到期映射、6 条新增入口、18 条 shared-logic due 断言与 12 项 runtime 义务；S6-3 实现 `packages/execution` 并登记 118 条到期映射、4 条新增入口、28 条 shared-logic 断言、4 项 runtime 义务与 8 条平台观察，在本地 `acceptance:stage-exit --stage S6-3` 通过，以 PASS WITH LIMITATIONS 关闭，见[关闭报告](../reports/2026-12-19-stage-6-execution-adapter-closure.md)。S6-5 已通过[关闭复核](../reports/2026-12-21-stage-6-features-remote-closure.md)，正式产品认证保持 `NOT_RUN`。受限宿主下的 strict-peer 正例与 Linux/Windows 平台条件测试等未列入运行义务或本机不可执行的项按 `NOT_RUN` 单列，不计入通过数。S6-4 已在私有包装配真实 Host 组合与生命周期，S6-5 已实现六个 `features` 私有入口与真实适配/组合根接线（双完整制品仍不属于本阶段）；根包 `src/` 生产入口与正式认证保持未替换/`NOT_RUN`。`acceptance:evidence` 与 `acceptance:matrix` 的登记继续为 `NOT_RUN` 与 `certification: false`，共享逻辑、内存端口与阶段退出通过不得作为平台认证或支持声明。本地单平台结果不代表 Darwin/Linux/Windows 全矩阵通过；CI 绿灯只证明其实际执行的同提交车道，不补造未运行证据。资源静态门禁不等同动态预算验收。`packages/adapters` 的 `@deepseek-ai/node-addon-system` 声明是根 pin 的有限依赖对齐，不表示 Windows/Linux 平台验收完成。S6-4-PRE 已将 execution 共享模块纳入 [core-auth 专项门禁](../development/verification-gates.md)；S6-4 又将其新增的 `adapters/dsh` 、`distribution/launcher`、`internal/boot` 与 `internal/supervisor` 安全关键共享逻辑纳入同一专项分组。[S6-4 实施计划](../plans/completed/2026-12-19-stage-6-lifecycle-plan.md)追踪 114 条到期映射、6 条 additions、14 条 shared-logic 断言与 4 项 host-runtime 运行义务；已以 PASS WITH LIMITATIONS 关闭，见[关闭报告](../reports/2026-12-20-stage-6-lifecycle-closure.md)。
