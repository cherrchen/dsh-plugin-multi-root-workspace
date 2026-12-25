---
schema: 1
id: plan-2026-12-21-stage-6-distribution-certification-plan
type: plan
status: completed
lang: zh
date: 2026-12-21
acceptance: accepted
closure_report: report-2026-12-25-stage-6-distribution-certification-closure
---

# S6-6 制品与认证实施计划

## 目标与范围

在已验收的 S6-0 至 S6-5 基础上完成 Stage 6 冻结设计的“制品与认证”责任：VOR-08 Web/Desktop 独立真实运行，VOR-09 TUI 真实交互与清理，VOR-10 TUI 精确 npm 制品身份与源码映射，VOR-13 双完整制品与全量回归，VOR-19 生产/测试隔离和 packed 安全，VOR-25 能力注册表及六关认证。开发分支 `feat/refactor-distribution-certification`，起点 `develop@fa4e3de0fe761a7aca2429c01018d4c50288e391`。总目标与冻结输入见 [Stage 6 实施计划](../active/2026-12-14-stage-6-implementation-plan.md)、[Stage 5E 运行义务](../active/2026-12-12-stage-5e-obligations.md)、15 份冻结目标与 [Stage 6 工程基础](../../reference/stage-6-engineering-foundation.md)。

本阶段交付两个完整可消费 npm 制品 `@dsh-electron/dsh-plugin-multi-root-workspace` 与 `dsh-plugin-multi-root-workspace`、真实生产入口接线、41 条到期迁移、能力注册表生成与六关、正式认证执行器/证据归档、packed 正负测试、升级/回滚检查、S6-6 三平台 CI 阶段退出工作流及自审报告。本阶段授权不包括修改上游 deepseek-harness、改写冻结目标/已接受 ADR/冻结分母、改变公开合同、默认值或兼容范围，不包括合并 develop/main、写入 accepted、发布 npm/Tag/Release；Desktop/TUI 缺失的真实制品或宿主必须保留 `UNVERIFIED`/`NOT_RUN`，不得用替代品认证。

## 基线与非目标

- 已核实：分支 `feat/refactor-distribution-certification`，起点 `fa4e3de0fe761a7aca2429c01018d4c50288e391`；`stagePlan.current = S6-6`，S6-0–S6-5 固定在 accepted；`entry-migration.json` 保留 1,218 条历史映射与 0 条 pending，新增入口 29 条（S6-6 新增 1 条），S6-6 到期 41 条映射覆盖 13 个历史来源路径并全部登记目标；`acceptance:check`、`acceptance:migration`、`acceptance:matrix` 通过，矩阵展开 6,150 项；`acceptance:evidence` 为 `NOT_RUN`、0/287、`certification=false`；287 用例、228 义务、19 认证目标、15 目标合同、25 VOR、X01–X13、64 RETAIN INV、15 分域 AC、21 Delta 保持冻结。
- 基线差距：根包 `src/` 仍是已发布生产入口，`packages/*` 为已验收私有实现但多数入口尚未完整替换；`pack:check` 只验证单包，双制品校验由本阶段新增脚本承担。
- 非目标：不改变上游、公开 exports、默认关闭状态、授权模型、存储 schema、兼容 allowlist；不把模拟端口、共享逻辑、历史绿测升级为真实 Host/平台认证；TUI `SOURCE_MAPPING_UNVERIFIED` 如实保留。

## 任务与依赖

依赖顺序固定为：PRE → 生产组合根与入口切换 → 双完整制品/隔离 → 能力注册表/六关 → 认证执行器与真实 Host 车道 → 41 条迁移与阶段退出登记 → S6-6 CI 与同提交验证 → 自审整改与文档收尾。每个生产入口保持公开名称、类型和客户端入口，根包只通过 `packages/distribution` 唯一组合根接线，不引入第二 Registry/Scope/Authority，不保留绕过安全边界的旧回退；必须保留的兼容入口记录原因和验证依据。

### S6-6-PRE：盘点与冻结分母

已完成 PRE 记录：核实工作树、分支、提交身份、阶段登记、分母与矩阵；创建本计划；运行 `acceptance:check`、`acceptance:matrix`、`acceptance:migration`、`acceptance:evidence`。冻结分母与 6,150 展开项不删减、不合并、不扩大排除。

### S6-6A：生产入口切换与组合根

目标是以 `packages/distribution` 为唯一生产组合根，增加根包生产适配层与 `src/` 调用链，公开子路径在真实生产执行中调用已验收私有实现，根包构建将私有源码打包为自包含生产输出，不依赖仓库外路径或未发布 workspace 链接。

当前状态：**本地剩余生产入口切换与兼容边界收敛完成（工作树候选），Phase 阻塞**。本轮独立审计补齐 `classifyStoredRoots` 旧拼写兼容边界（先规范化指针并拒绝保护根、主根、相等边界与重叠成员）及 declaration 打包闭包。剩余生产入口已进一步收敛：`src/production/context-feature.ts` 使 instructions 与 composition 共享单一 `ContextFeature`；`packages/features/src/ops.ts` 拥有 OPS protection 纯台账，根 scope/process-fence 与 compat 消费该实现；`src/production/skills-feature.ts` 使 `listSession`/`previewSession` 经真实 Registry operation gate 执行 package `createSkillsFeature`；`src/production/command-adapter.ts` 让斜杠命令 handler 执行 package `parseWorkspaceCommand`/`commandRequestToRootCommand`；`packages/distribution/src/client.ts` 成为客户端 Files capability/identity 组合面；`src/lsp.ts` 全部经 package `createLspRouter` 且移除旧路由 fallback；Registry/scope 校验使用 application use-cases。保留的 JSON Storage/Authority、上游 `WorkspaceFiles` 执行面、native Skills provider、instructions durable replay 与 remote transport/control-plane 均为已说明的兼容适配器，不构成第二授权源；不能据此宣称 `FeatureComposition` 的 `files`/`remote` 实例已完全取代它们。`src/production/` 新增共享适配层：`runtime.ts` 以应用根 `Context` 共享一个 `createManagedHost` + `createFeatureComposition`，并注入共享 Ops 与 worktree 设置源；`root-gate.ts` 把真实 `MultiRootRegistry.withOperation` 冻结 scope 翻译为 feature 准入；`ops-feature.ts` 让运行时、Ops 服务与 Auto Review 共享单一 `OpsFeature` 状态。Auto Review、`roots`、`scope`、`containment`、`fs`（EnhancedFileSystem mutation + base ports）、`sandbox`、`process-fence`、`lsp`、`review-context`、`ops-compatibility`、`instructions`（ContextFeature activity/OPS evidence）、`worktrees`（WorktreesFeature settings gate）、`remote/tools`（package SSH compatibility seam）、客户端 Files capability/identity 及 `compat/{llm-message,instruction-activity,ssh-packages,auto-review-contract,ops-settings,worktree-settings,ops-tools}` 已进入真实生产调用链。41 条 S6-6 到期迁移均已有生产路径与正/负向行为断言；详见[生产接线架构](../../architecture/distribution-production-wiring.md)与[生产接线报告](../../reports/2026-12-22-stage-6-distribution-certification-production-wiring.md)。保留的兼容适配器包括：Registry JSON Storage/Authority（共享介质与冻结存储合同）、上游 `WorkspaceFiles` 执行面（wire codec/caps/errors/watch/search）、native DSH Skills provider（FileSystemSkillProvider 文件时序）、instructions durable replay 与 remote transport/registry 控制面（既有远端协议/生命周期）；它们不构成第二授权源，也不绕过 Registry/Scope 授权。不能据此宣称 `FeatureComposition` 的 `files`/`remote` 实例已完全取代保留兼容适配器；本轮入口收敛证据见 [S6-6A 剩余生产入口迁移与兼容边界收敛报告](../../reports/2026-12-22-stage-6-distribution-certification-production-entry-convergence.md)。

### S6-6B：两个完整发行制品

已实现 `scripts/build-artifacts.mjs`、`scripts/lib/artifact-parity.mjs`、`scripts/check-artifact-parity.mjs`：从同一次不可变 `lib/` 构建生成 scoped/alias 两个干净 staging，归一化比较 554 个成员，仅允许 `package.json`、`cordis.patch.yml`、`lib/client.js` 的名称/loader/自身份差异；两个真实 tgz 的摘要、字节数、类型消费（各自按实际包名）、公开导出导入与最小 peer 消费已通过本地校验。`smoke:packed:dual` 覆盖独立消费者安装、未公开子路径/条件导出拒绝、混装/重复/符号链接漂移/篡改及隐藏 hook 负例；`smoke:packed:dual:behavior` 在两个真实 tgz 上独立执行完整 packed 行为 battery；`verify:packed:lifecycle` 完成两包真实安装、派生下一版本升级、回滚、卸载、重装、损坏 tarball 失败恢复、受控中断修复与残留检查。双制品 manifest 现在记录 source/toolchain/metafile/dependencyGraph/artifact 溯源；仍需最终候选同提交 CI 复核。

### S6-6C：生产隔离与 packed 安全

已实现静态文件清单、归一成员、符号链接/路径逃逸/未公开子路径、测试替身与禁止文件、类型消费、隔离安装负例检查，并接入 `s66` CI 车道。`check:production-isolation` 现在从实际 tsdown metafile（host/wsl-bridge/client）与两个真实 tgz 联合审计：91 个可执行 chunk（483 个 metafile 模块）全部由公开入口/patch row/独立 runner 可达（unreachable=0）、测试/实验路径与测试模块为 0、生产与测试图交集为空、环境变量读取仅限 19 项批准集合、全部动态 import/require/eval 要么为字面量要么属于已登记宿主锚定/审查 fork/原生插件例外、条件导出目标真实存在且没有隐藏 hook chunk；产物清单同时拒绝 sourcemap、测试替身、未公开子路径和篡改/额外成员。`coverage:denominator` 将 424 个生产文件与合并后的 Istanbul 记录对账（417 required/covered、25 zero-hit、7 明示静态排除、0 unaccounted/0 extra），并拒绝任何非空临时豁免。Windows runner/WSL Bridge/Auto Review/SSH 延迟加载与运行时升级回滚的最终候选真实制品复核仍需同提交三平台 CI 证据；本机结果不能替代该认证。

### S6-6D：41 条迁移映射

41 条 dueStage=S6-6 映射均已登记到对应的私有包目标、导出符号、测试路径与测试名称，覆盖 13 个历史来源路径；新增 `packages/distribution/src/internal/certification.ts` 入口已按 additions 机制登记，历史 S6-0–S6-5 映射与 `migrationCommit` 未改动。逐条复核 13 个来源的生产可达性后，**41/41 条均已有真实生产 seam 与专项正/负向断言**：roots 分类 15、process-fence/pty-marker 2、llm-message 1、ContextFeature activity/OPS evidence 2、files identity/capability 2、SSH compatibility 3、worktree settings 1、Auto Review 6、OPS guarded/risk/default-off 6、Enhanced FS 1。剩余兼容边界（durable replay、remote transport 状态机、根 OPS spawn ledger）在架构与报告中明确记录；共享逻辑与阶段退出登记保持通过。41 条映射的 packed 完整行为 battery 仍须在 S6-6G 最终候选重取。

### S6-6E：能力注册表与六关

已实现 `scripts/lib/capability-catalog.mjs`、`scripts/lib/capability-inputs.mjs`、`scripts/check-capabilities.mjs` 与 `tests/engineering/capability-catalog.spec.ts`、`capability-inputs.spec.ts`，覆盖四态（SUPPORTED/CONDITIONAL/UNSUPPORTED/UNVERIFIED）、六关（Schema/Completeness/Evidence/Condition/Consistency/Regression）、缺证/冲突/过期/跨身份/条件有限性/依赖闭包/运行时收窄等正反例。能力上下文与证据只从经过校验、绑定当前 commit/tree 与当前双制品 manifest 的封存 PASS 记录派生，不从历史绿测、源码夹具或设计登记生成；`scripts/certification/capability-surfaces.json` 显式登记全 `UNVERIFIED` 的 docs/UI 矩阵与 5 个 `knownUnsupported`。`scripts/check-capabilities.mjs` 提供 `generate`/`check`/`verify` 并注册 `capabilities:generate`、`capabilities:check`；`scripts/check-formal-certification.mjs` 注册 `certification:gate`，是严格只读门禁，要求干净树、当前双制品 manifest、19/19 认证与能力六关通过且证据链接可回溯。当前仓库没有真实封存上下文与通过证据，`pnpm capabilities:check` 诚实失败并保持 0 SUPPORTED / 55 UNVERIFIED，`pnpm certification:gate` 因 dirty 树与 0/19 预期失败；仍需通过 S6-6F 真实 Host 与制品取证后重新生成注册表并通过六关。

### S6-6F：Host 与真实平台认证

已实现执行器 `scripts/lib/certification-execution.mjs` 与 `scripts/certify-host.mjs`（注册 `certification:certify`）：dirty 树硬阻断；精确目标/提交/树/双制品与 tarball SHA-256/字节数/运行时校验；短路径 staging；子进程环境删除凭据变量；逐用例经 `persistCertificationRecord` 封存并重算覆盖；TUI 的 `SOURCE_MAPPING_UNVERIFIED` 永不计为认证。`scripts/lib/certification-requirements.mjs` 从冻结矩阵派生 559 个要求槽位，矩阵保持 6,150 项展开与 19 个目标。四个 Host 驱动 `scripts/lib/certification-drivers/{web,desktop,tui,cli}.mjs` 分别覆盖 27/23/23/21 个必需用例且并集与 `buildCertificationRequirements` 精确一致；驱动执行真实 packed 安装/内容摘要、精确运行时身份、真实 Host/UI/PTY/CLI 与平台 `ACC-PLAT-001` 至 `ACC-PLAT-018` 探测、allow/deny/zeroSideEffect 检查，缺失前置条件诚实返回 `BLOCKED`/`NOT_RUN`/`UNVERIFIED`（TUI win32 缺 PTY bridge 前置条件保持 blocked）。`scripts/certification/lanes.json` 与 `scripts/run-certification.mjs` 提供 19 条精确可执行车道及 `artifact`/`status`/`lanes` 模式；当前 dirty 树运行 `lanes` 为 19 个 `BLOCKED`/`NOT_RUN`（退出 0，诚实报告）。本机驱动抽查（Darwin arm64、DSH `0.2.3-alpha.4`、重建 scoped tgz）仅属工程证据：CLI `ACC-HOST-005/019/022/025` 与 Web `ACC-HOST-025` PASS，Desktop/TUI 按缺失真实前置条件 blocked；Web、Desktop、TUI、CLI 及三平台真实制品认证仍未执行，0/19 目标、0/559 槽位；不得由源码夹具或共享逻辑测试外推。

### S6-6G：正式验收执行与证据归档

已实现封存记录核心与 `scripts/run-certification.mjs`/`scripts/check-certification.mjs`、`scripts/ci/verify-s66-evidence.mjs`；证据校验器校验同提交三平台证据、`certification-lanes`/`certification-check`、能力 generate/check 与正式门禁报告，仅允许带真实封存记录引用的诚实部分认证目标，拒绝伪造/跨提交/缺失/过期证据及能力门禁失败时的 `SUPPORTED` 声明。三平台 CI `s66` job 已接入可执行认证车道、诚实能力生成与门禁报告，并由共享 `gate` 调用验证器。S6-6 阶段退出登记已加入 `scripts/acceptance/stage-6.json`，显式执行 `pnpm acceptance:stage-exit --stage S6-6` 本地通过（41/41 映射、1/1 新增、共享逻辑 3/3、运行义务 5 组、运行测试 8/8、`certification=false`）。本轮重建的双制品仅绑定当前 dirty 工作树，`certification:check` 为 0/19、0/559，`certification:gate` 因 dirty 树与 0/19 预期失败；受测候选 `705bf60293190fbbe6e426d75a523a833640a713` 的 [CI run 50853510486](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50853510486) 44/44 作业与 `gate` 通过，详见[实施报告](../../reports/2026-12-21-stage-6-distribution-certification-implementation.md)、[本轮报告](../../reports/2026-12-22-stage-6-distribution-certification-execution-capability.md)与[本轮自审](../../reviews/2026-12-22-stage-6-distribution-certification-execution-capability-review.md)；这些证据不改变 S6-6 仍阻塞的结论。

### S6-6H：升级、迁移、回滚与兼容

阶段退出运行义务已纳入生命周期退役/重装与 rolled-back Store/stale 计划拒绝测试并通过本地运行；`verify:packed:lifecycle` 现在对两个真实 tgz 分别执行隔离环境中的真实 `dsh plugin add/remove` 安装、派生下一补丁版本升级、回滚、卸载、重装、损坏 tarball 失败、恢复与受控中断修复、最终移除、残留扫描和临时目录清理，持久化种子状态在全部阶段保持字节一致；真实 Authority/storage/tombstone/rollback 语义仍由既有真实 SQLite 集成套件验证并在报告中引用，尚未完成同提交三平台 CI 与最终候选复取。

### 测试、门禁与回滚

本地按仓库命令执行工程门禁和新增 S6-6 专项；新增命令已登记 `scripts/engineering/task-registry.json` 并纳入资源治理。S6-5 的 41 个 CI 作业与 116 镜像版本组合仅作历史回归，不代替 S6-6。候选实现、测试、登记或构建逻辑变化必须重新绑定候选身份并重取受影响证据；回滚以提交为单位，不回写冻结目标/ADR/上游，不降门禁。

## 验收与验证

阶段退出条件：已验收私有实现真实接入生产消费路径；两个独立完整制品构建、安装、运行和一致性通过；41 条到期迁移全部完成并具有行为等价证据；新增入口完整登记且历史迁移无回退；VOR-08/09/10/13/19/25 及前置移交责任核清；能力注册表六关通过且运行与声明一致；所有阶段必需认证组合具备真实运行证据（缺真实资源项如实 BLOCKED/NOT_RUN/UNVERIFIED）；Desktop/TUI/Web/CLI 与 Darwin/Linux/Windows 适用责任独立验证；packed 安全、生产隔离、升级和回滚通过；原有安全机制/默认值/兼容范围未退化；工程门禁、覆盖率与同提交 CI gate 通过；零临时豁免、零未解决 P0/P1、零未运行的阶段必需项。

## 文档影响

同步维护本计划、当前生产架构与装配说明、公开接口/配置 owner、双制品构建安装升级卸载回滚说明、能力注册表与认证政策、验收映射与证据、CI/开发/测试流程、路线图与阶段状态、实施报告/专项验证报告/自审记录及必需的中英文索引/`source_sha256`。冻结目标和历史 ADR 不改写；历史结果保留原始时间与提交身份；候选验证后新增报告与受测候选分别记录；不提前修改发布状态或版本号。

## 收尾

S6-6-PRE 已完成并直接进入正式开发；S6-6A/D 已接入生产适配层与 41 条到期迁移的生产 seam 与行为断言，S6-6B/C/H 按既有报告在本地实现，本轮完成 S6-6E/F/G 可执行认证执行器、四类 Host 驱动、封存记录/证据闭环、能力注册表六关与严格正式门禁的本地实现与工程验证，并修复 Registry 诊断绝对路径泄漏；本轮独立审计完成 S6-6A 至 S6-6H 本地代码与证据闭环复核，整改并复跑生产隔离、声明闭包、生命周期、覆盖率分母、迁移登记、能力 schema、认证证据校验与 TUI 源码映射约束，详见 [最终审计报告](../../reports/2026-12-22-stage-6-distribution-certification-final-audit.md) 与 [自审记录](../../reviews/2026-12-22-stage-6-distribution-certification-final-audit-review.md)；随后继续完成 command/skills/workspace-files/client/LSP/Registry/OPS protection 生产入口切换与兼容边界收敛，详见 [入口收敛报告](../../reports/2026-12-22-stage-6-distribution-certification-production-entry-convergence.md) 与 [自审记录](../../reviews/2026-12-22-stage-6-distribution-certification-production-entry-convergence-review.md)；首轮同提交 CI 暴露的跨版本类型兼容、平台测试夹具与 Windows packed 消费问题已整改，详见 [CI 整改报告](../../reports/2026-12-22-stage-6-distribution-certification-ci-remediation.md) 与 [自审记录](../../reviews/2026-12-22-stage-6-distribution-certification-ci-remediation-review.md)。该段记录 2026-12-22 的历史状态（当时工作树未提交、0/19 目标、0/559 槽位、能力注册表 0 SUPPORTED / 55 UNVERIFIED）；2026-12-24 的当前状态见下；S6-6A 本地剩余入口已收敛，保留的兼容适配器见[入口收敛报告](../../reports/2026-12-22-stage-6-distribution-certification-production-entry-convergence.md)，真实 Desktop/TUI/`0.2.2-rc.5`/29 版本 support-matrix/Windows/Linux/SSH 证据缺失，TUI `SOURCE_MAPPING_UNVERIFIED` 保持锁定，S6-6 仍为 BLOCKED。

2026-12-24 进展：引入 `scripts/acceptance/certification-profiles.json` 与 `scripts/lib/certification-profile.mjs`，重构分支正式认证范围收敛为 `dsh-0.2.2-rc.5` profile 的 11 个目标/215 个槽位（Linux Desktop 因上游无官方制品从该 profile 排除，保留在 `full` 19/559 供 main 与历史审计）；Web/CLI 共用真实 OpenSSH/SFTP/WSL Bridge 夹具，Windows TUI 的 ACC-PLAT-007/ACC-HOST-021 改为真实命名管道/受限 token/语言诊断探测；每个真实 Host 运行输出六个强制能力检查，`capability-surfaces.json` 的 docs/UI 强制能力声明为 SUPPORTED；TUI 默认 `SOURCE_MAPPING_UNVERIFIED`，CI 通过 `scripts/ci/verify-tui-provenance.mjs` 验证精确 tarball 的 npm SLSA provenance 后才记录 `verified`；`s66` 作业在重构分支 dispatch 同时收集三平台 CLI 与 Web/Desktop/TUI native/Enhanced 证据（含 macOS/Windows 官方 Desktop rc.5 制品 provisioning），并拒绝 stale 双制品；`gate` 合并三平台封存记录重算能力六关与 aggregate formal certification，重构 profile 要求全部认证。仍为 BLOCKED 的原因与源码依据见[收敛报告](../../reports/2026-12-24-stage-6-distribution-certification-rc5-convergence.md)。阶段尚未满足退出条件，停留在 `feat/refactor-distribution-certification`，等待在干净候选提交上取得真实 Host/平台证据并封存记录、重新生成能力注册表使六关通过、运行正式门禁与同提交三平台 CI、接受维护者独立复审；保留的兼容适配器边界不降低真实认证要求。不合并 `develop`/`main`，不将 S6-6 写入 accepted，不发布、不打 Tag。

2026-12-25 进展：候选 `3106e51a` 的三平台 CI 和 rc.5 联合正式认证通过，详见[复验报告](../../reports/2026-12-25-stage-6-distribution-certification-recheck.md)。复审后接受该候选并关闭本阶段，见[关闭复核](../../reports/2026-12-25-stage-6-distribution-certification-closure.md)。以上各轮阻塞与授权范围均为当时记录。
