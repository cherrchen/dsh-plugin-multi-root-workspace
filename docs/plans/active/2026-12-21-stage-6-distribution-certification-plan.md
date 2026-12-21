---
schema: 1
id: plan-2026-12-21-stage-6-distribution-certification-plan
type: plan
status: active
lang: zh
date: 2026-12-21
acceptance: pending
---

# S6-6 制品与认证实施计划

## 目标与范围

在已验收的 S6-0 至 S6-5 基础上完成 Stage 6 冻结设计的“制品与认证”责任：VOR-08 Web/Desktop 独立真实运行，VOR-09 TUI 真实交互与清理，VOR-10 TUI 精确 npm 制品身份与源码映射，VOR-13 双完整制品与全量回归，VOR-19 生产/测试隔离和 packed 安全，VOR-25 能力注册表及六关认证。开发分支 `feat/refactor-distribution-certification`，起点 `develop@fa4e3de0fe761a7aca2429c01018d4c50288e391`。总目标与冻结输入见 [Stage 6 实施计划](./2026-12-14-stage-6-implementation-plan.md)、[Stage 5E 运行义务](./2026-12-12-stage-5e-obligations.md)、15 份冻结目标与 [Stage 6 工程基础](../../reference/stage-6-engineering-foundation.md)。

本阶段交付两个完整可消费 npm 制品 `@dsh-electron/dsh-plugin-multi-root-workspace` 与 `dsh-plugin-multi-root-workspace`、真实生产入口接线、41 条到期迁移、能力注册表生成与六关、正式认证执行器/证据归档、packed 正负测试、升级/回滚检查、S6-6 三平台 CI 阶段退出工作流及自审报告。本阶段授权不包括修改上游 deepseek-harness、改写冻结目标/已接受 ADR/冻结分母、改变公开合同、默认值或兼容范围，不包括合并 develop/main、写入 accepted、发布 npm/Tag/Release；Desktop/TUI 缺失的真实制品或宿主必须保留 `UNVERIFIED`/`NOT_RUN`，不得用替代品认证。

## 基线与非目标

- 已核实：分支 `feat/refactor-distribution-certification`，起点 `fa4e3de0fe761a7aca2429c01018d4c50288e391`；`stagePlan.current = S6-6`，S6-0–S6-5 固定在 accepted；`entry-migration.json` 保留 1,218 条历史映射与 0 条 pending，新增入口 29 条（S6-6 新增 1 条），S6-6 到期 41 条映射覆盖 13 个历史来源路径并全部登记目标；`acceptance:check`、`acceptance:migration`、`acceptance:matrix` 通过，矩阵展开 6,150 项；`acceptance:evidence` 为 `NOT_RUN`、0/287、`certification=false`；287 用例、228 义务、19 认证目标、15 目标合同、25 VOR、X01–X13、64 RETAIN INV、15 分域 AC、21 Delta 保持冻结。
- 基线差距：根包 `src/` 仍是已发布生产入口，`packages/*` 为已验收私有实现但大部分尚未进入根包生产调用链；`pack:check` 只验证单包，双制品校验由本阶段新增脚本承担。
- 非目标：不改变上游、公开 exports、默认关闭状态、授权模型、存储 schema、兼容 allowlist；不把模拟端口、共享逻辑、历史绿测升级为真实 Host/平台认证；TUI `SOURCE_MAPPING_UNVERIFIED` 如实保留。

## 任务与依赖

依赖顺序固定为：PRE → 生产组合根与入口切换 → 双完整制品/隔离 → 能力注册表/六关 → 认证执行器与真实 Host 车道 → 41 条迁移与阶段退出登记 → S6-6 CI 与同提交验证 → 自审整改与文档收尾。每个生产入口保持公开名称、类型和客户端入口，根包只通过 `packages/distribution` 唯一组合根接线，不引入第二 Registry/Scope/Authority，不保留绕过安全边界的旧回退；必须保留的兼容入口记录原因和验证依据。

### S6-6-PRE：盘点与冻结分母

已完成 PRE 记录：核实工作树、分支、提交身份、阶段登记、分母与矩阵；创建本计划；运行 `acceptance:check`、`acceptance:matrix`、`acceptance:migration`、`acceptance:evidence`。冻结分母与 6,150 展开项不删减、不合并、不扩大排除。

### S6-6A：生产入口切换与组合根

目标是以 `packages/distribution` 为唯一生产组合根，增加根包生产适配层与 `src/` 调用链，公开子路径在真实生产执行中调用已验收私有实现，根包构建将私有源码打包为自包含生产输出，不依赖仓库外路径或未发布 workspace 链接。

当前状态：**部分完成，Phase 阻塞**。已把 Auto Review 生产入口（`src/auto-review/entry.ts`）改为经 `packages/features/src/review.ts` 的 `createAutoReviewFeature` 管理基线选择、fork 门禁和加载实现；根包构建已包含该私有实现。`src/roots.ts`、`src/containment.ts`、`src/compat/llm-message.ts`、`src/compat/auto-review-contract.ts`、`src/compat/dsh-version.ts`、`src/compat/ops-settings.ts` 已把纯判定委托给 domain/adapters/features。其余生产入口（fs、sandbox、registry、scope、command、instructions、skills、lsp、workspace-files、worktrees、review-context、ops-compatibility、remote-tools 及客户端 Files 身份）仍主要运行原有根包实现，尚未切换到新的 Authority/组合根，因此不满足“已验收私有实现真正接入生产消费路径”和“所有已验收业务域通过真实生产入口可达”。本计划不将该缺口伪装为完成。

### S6-6B：两个完整发行制品

已实现 `scripts/build-artifacts.mjs`、`scripts/lib/artifact-parity.mjs`、`scripts/check-artifact-parity.mjs`：从同一次不可变 `lib/` 构建生成 scoped/alias 两个干净 staging，归一化比较 416 个成员，仅允许 `package.json`、`cordis.patch.yml`、`lib/client.js` 的名称/loader/自身份差异；两个真实 tgz 的摘要、字节数、类型消费和 20 个公开导出导入已通过本地校验。`smoke:packed:dual` 验证了独立消费者安装、未公开子路径拒绝、混装/重复/符号链接漂移/篡改负例。仍需在最终候选上复核完整行为 battery 与升级卸载链路。

### S6-6C：生产隔离与 packed 安全

已实现静态文件清单、归一成员、符号链接/路径逃逸/未公开子路径、测试替身与禁止文件、类型消费、隔离安装负例检查，并接入 `s66` CI 车道。生产与测试构建图隔离、Windows runner/WSL Bridge/Auto Review/SSH 延迟加载和运行时升级回滚仍需以最终候选的真实制品重新取证；当前不能以脚本通过宣称全部 packed 安全完成。

### S6-6D：41 条迁移映射

41 条 dueStage=S6-6 映射均已登记到对应的私有包目标、导出符号、测试路径与测试名称，覆盖 13 个历史来源路径；新增 `packages/distribution/src/internal/certification.ts` 入口已按 additions 机制登记，历史 S6-0–S6-5 映射与 `migrationCommit` 未改动。共享逻辑测试与登记检查通过；由于 S6-6A 多数生产入口尚未切换，不能对所有 41 条宣称已具备完整“真实生产入口 → 实际断言 → 制品证据”链。阶段退出登记将 41/41 映射和 5 组运行义务显式校验。

### S6-6E：能力注册表与六关

已实现 `scripts/lib/capability-catalog.mjs`、`scripts/check-capabilities.mjs` 与 `tests/engineering/capability-catalog.spec.ts`，覆盖四态、六关（Schema/Completeness/Evidence/Condition/Consistency/Regression）、缺证/冲突/过期/跨身份/条件有限性/依赖闭包/运行时收窄等正反例。当前仓库没有真实认证上下文与通过证据，`pnpm capabilities:check` 诚实失败并保持 0 SUPPORTED / 55 UNVERIFIED；未从历史绿测或设计登记生成 SUPPORTED。需要通过 S6-6F 真实 Host 与制品取证后重新生成注册表并通过六关。

### S6-6F：Host 与真实平台认证

已实现 `scripts/run-certification.mjs` 的 artifact 车道与 19 个精确目标的车道枚举；`scripts/certification/lanes.json` 显式列出 19 个目标并将缺失的真实 Host 车道记录为 `BLOCKED`，TUI 目标保留 `SOURCE_MAPPING_UNVERIFIED`。Web、Desktop、TUI、CLI 及三平台真实制品认证尚未执行，0/19 认证；不得由现有共享逻辑、浏览器或源码夹具测试外推。

### S6-6G：正式验收执行与证据归档

已实现封存记录核心与 `scripts/run-certification.mjs`/`scripts/check-certification.mjs`、`scripts/ci/verify-s66-evidence.mjs`；S6-6 阶段退出登记已加入 `scripts/acceptance/stage-6.json`，显式执行 `pnpm acceptance:stage-exit --stage S6-6` 本地通过（41/41 映射、1/1 新增、共享逻辑 3/3、运行义务 5 组、运行测试 8/8、`certification=false`）。三平台 CI `s66` job 与共享 `gate` 同提交证据校验已加入工作流；受测候选 `705bf60293190fbbe6e426d75a523a833640a713` 的 [CI run 50853510486](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50853510486) 44/44 作业与 `gate` 通过，详见[实施报告](../../reports/2026-12-21-stage-6-distribution-certification-implementation.md)与[候选自审](../../reviews/2026-12-21-stage-6-distribution-certification-review.md)；该证据不改变 S6-6 仍阻塞的结论。

### S6-6H：升级、迁移、回滚与兼容

阶段退出运行义务已纳入生命周期退役/重装与 rolled-back Store/stale 计划拒绝测试并通过本地运行；完整真实制品升级、卸载、重装、失败中断与残留清理验证尚未在最终候选执行，不能宣称阶段完成。

### 测试、门禁与回滚

本地按仓库命令执行工程门禁和新增 S6-6 专项；新增命令已登记 `scripts/engineering/task-registry.json` 并纳入资源治理。S6-5 的 41 个 CI 作业与 116 镜像版本组合仅作历史回归，不代替 S6-6。候选实现、测试、登记或构建逻辑变化必须重新绑定候选身份并重取受影响证据；回滚以提交为单位，不回写冻结目标/ADR/上游，不降门禁。

## 验收与验证

阶段退出条件：已验收私有实现真实接入生产消费路径；两个独立完整制品构建、安装、运行和一致性通过；41 条到期迁移全部完成并具有行为等价证据；新增入口完整登记且历史迁移无回退；VOR-08/09/10/13/19/25 及前置移交责任核清；能力注册表六关通过且运行与声明一致；所有阶段必需认证组合具备真实运行证据（缺真实资源项如实 BLOCKED/NOT_RUN/UNVERIFIED）；Desktop/TUI/Web/CLI 与 Darwin/Linux/Windows 适用责任独立验证；packed 安全、生产隔离、升级和回滚通过；原有安全机制/默认值/兼容范围未退化；工程门禁、覆盖率与同提交 CI gate 通过；零临时豁免、零未解决 P0/P1、零未运行的阶段必需项。

## 文档影响

同步维护本计划、当前生产架构与装配说明、公开接口/配置 owner、双制品构建安装升级卸载回滚说明、能力注册表与认证政策、验收映射与证据、CI/开发/测试流程、路线图与阶段状态、实施报告/专项验证报告/自审记录及必需的中英文索引/`source_sha256`。冻结目标和历史 ADR 不改写；历史结果保留原始时间与提交身份；候选验证后新增报告与受测候选分别记录；不提前修改发布状态或版本号。

## 收尾

S6-6-PRE 已完成并直接进入正式开发；本阶段尚未满足退出条件，停留在 `feat/refactor-distribution-certification`，等待后续完成生产入口切换、真实认证与维护者独立复审。不合并 `develop`/`main`，不将 S6-6 写入 accepted，不发布、不打 Tag。
