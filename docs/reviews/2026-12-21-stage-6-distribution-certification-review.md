---
schema: 1
id: review-2026-12-21-stage-6-distribution-certification-review
type: review
status: recorded
lang: zh
date: 2026-12-21
baseline: 705bf60293190fbbe6e426d75a523a833640a713
result: blocked
---

# S6-6 制品与认证候选自审

## 范围与结论

本次自审针对 `feat/refactor-distribution-certification` 分支候选 `705bf60293190fbbe6e426d75a523a833640a713`（树 `f305c9e8464282905853c2acab5a9ed490f7b082`），覆盖双制品构建与 packed 安全、能力六关、认证执行器/证据归档、41 条到期迁移、S6-6 阶段退出登记和 S6-6 CI 车道。结论：**未发现已交付设施中存在未整改的 P0 缺陷；但阶段仍存在多项 P1 级未完成责任，S6-6 不满足正式关闭条件。**

## 发现

| 级别 | 发现 | 证据与处置 |
| --- | --- | --- |
| P1（未关闭） | 生产入口切换未完成（S6-6A） | 根包 `src/fs.ts`、`src/sandbox.ts`、`src/registry.ts`、`src/scope.ts`、`src/command.ts`、`src/instructions.ts`、`src/worktrees.ts`、`src/remote/tools.ts` 等仍运行旧实现；根包构建产物未包含 `createManagedHost`/`createFeatureComposition`。仅 Auto Review 生产入口已接入 `createAutoReviewFeature`，以及 roots/containment/dsh-version/llm-message/auto-review-contract/ops-settings 的纯判定委托。未以空包装或测试替身填补，按未完成记录。 |
| P1（未关闭） | 真实 Host 与制品认证为 0/19 | `scripts/certification/lanes.json` 的 19 个目标全部显式 `BLOCKED`；没有真实 Desktop/TUI/Web/CLI 安装与生命周期取证；TUI `SOURCE_MAPPING_UNVERIFIED` 保留。`certification:run --lane artifact` 只通过双制品检查，`certified=0`、`certification=false`。 |
| P1（未关闭） | 能力注册表六关未通过 | `check-capabilities.mjs` 结果：Schema/Condition/Regression 通过，Completeness/Evidence/Consistency 失败；`SUPPORTED=0`、`UNVERIFIED=55`。无真实认证上下文与封存证据，未从历史绿测或设计登记生成 SUPPORTED。 |
| P1（未关闭） | 真实制品升级、卸载、重装与回滚未取证 | S6-6 阶段退出执行了生命周期退役/重装与 rolled-back Store/stale 计划的真实集成测试，但没有在最终两个 tgz 上执行安装、升级、卸载、重装、失败中断和残留清理；VOR-13/19 的最终证据仍不完整。 |
| P1（已整改） | 首个候选 Windows 构建产物与 POSIX 摘要漂移 | 下载 CI 现场证据比较发现 Windows tarball 中 `lib/client.js`、`lib/index.js`、registry chunk 与 WSL bridge 文件因 pnpm 虚拟存储路径注释和 chunk 哈希不同而字节漂移；归一化 `// node_modules/.pnpm/.../node_modules/` 注释并让第三方许可清单解析归一化路径后，候选 `705bf602` 的三平台 input/lib/归一摘要完全一致；`verify-s66-evidence.mjs` 现机械拒绝跨平台摘要漂移。 |
| P1（已整改） | Auto Review fork 门禁因 contract 实现映射被改写而失败 | 首次 `verify:all` 报 `0.2.2: contract implementation file does not match current`；恢复 `src/compat/auto-review-contract.ts` 中两个字面实现路径，保留其余包委托。`check-auto-review-fork.mjs` 与 `smoke:auto-review` 均通过。 |
| P2（已整改） | 根包源码引入私有包后，部分裸 Node 子夹具无法解析私有包 | 将仍使用 `NODE_TS_ARGS` 的子进程测试统一改用既有 `NODE_SOURCE_ARGS`（`tests/support/source-hooks.mjs`）；registry-lease、multiprocess、soak、remote、SSH 子夹具测试复验通过。该 loader 仅用于测试源码平面，不进入生产代码。 |
| P2（已整改） | 新脚本引入 lint 错误与第三方许可清单过期 | 移除未用 import/变量，修复 `verifyPackedConsumption` 的 finally 警告；`pnpm licenses:update` 同步 `THIRD_PARTY_LICENSE`；`pnpm lint` 仅余两条既有 require-yield warning，`pnpm verify:all` 通过。 |
| P2（保留观察） | 根包构建/类型检查现每次先构建私有 workspace | `scripts/build-declarations.mjs`/`scripts/typecheck.mjs` 调用 `build-workspace.mjs`，干净构建约多耗数十秒；`pnpm verify:all` 在有效缓存下通过。后续完整生产入口切换时应纳入资源预算评估。 |

## 证据与复现

- 本地完整链：`pnpm verify:all` PASS（docs、acceptance、acceptance-test、acceptance-evidence、acceptance-migration、acceptance-matrix、coverage-map、lint、imports、workspace、workspace-build、typecheck、build、licenses、kernel、test、smoke、pack、packed、auto-review-fork、auto-review-smoke）。
- 覆盖率：`pnpm test:coverage` PASS（4/4 组；global 79.57% lines / 74.68% statements / 79.49% functions / 69.62% branches，全部既有阈值保持）。
- 阶段退出：`node scripts/check-stage-exit.mjs --stage S6-6 --json` PASS；41/41 映射、1/1 新增、共享逻辑 3/3、运行义务 5/5（8/8 测试）、`certification=false`。
- 制品：CI 三平台 `build-artifacts.mjs` / `check-artifact-parity.mjs` / `smoke-packed-dual.mjs` 对 416 个归一成员校验通过；三平台 `libDigest=363730667dbf6e42bc7d9d541ee0d55d292b5759305ec9b6a52f3b5b20801374`、归一摘要 `a734bf247dae959f5698ad742de16f6e0dd4ae0d3790281db440e737ed910f4c` 相同；允许差异仅 `package/cordis.patch.yml`、`package/lib/client.js`、`package/package.json`；各平台原始 tgz 摘要见实施报告。
- 认证/能力：`certification:run --lane artifact` 为 `status=NOT_RUN`、`certified=0/19`、`certification=false`；`certification:run --lane lanes` 19 个目标全部 `BLOCKED`；`check-capabilities.mjs` 失败并保持 55 个 `UNVERIFIED`。
- 回归：`node scripts/ci/s65/regression.mjs` PASS（S6-5 共享 62/62、运行义务 8/8、35/35 测试、5 项观察）；`pnpm acceptance:check`、`acceptance:migration`、`acceptance:matrix`、`acceptance:evidence` 通过且证据保持 `NOT_RUN`。
- 同提交完整 CI：[run 50853510486](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50853510486) 在候选 `705bf60293190fbbe6e426d75a523a833640a713` 上 44/44 作业成功，`gate` 成功。下载并检查 42 个产物：116/116 个版本组合成功（ubuntu-latest、ubuntu-22.04、macos-latest、windows-latest 各 29 个版本），Node 26.13.1 通过；三平台 `s66` 证据的阶段退出均为 `S6-6 PASS`、共享 3/3、运行义务 5/5（8/8 测试）、`certification=false`；跨平台 `build.inputDigest`、`libDigest` 与 `normalizedDigest` 一致；Authority 三平台回归产物与平台安全脚手架通过。该 CI 记录不改变本自审的阻塞结论。

## 限制

本自审是候选实现自审，不替代维护者独立复审，也不替代真实 Desktop/TUI/Web/CLI 与三平台原生认证。材料化结果仅覆盖当前候选提交与当前本地环境；CI 结果以同提交运行记录为准。

## 处置与复核

建议维持 `stagePlan.current=S6-6`、不写入 `accepted`、不合并 `develop`/`main`、不发布。后续必须先完成 S6-6A 生产入口切换、真实 Host/制品认证、能力注册表证据闭环及升级回滚取证，再重新提交候选并进行同提交完整 CI 复审。
