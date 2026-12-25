---
schema: 1
id: report-2026-12-22-stage-6-distribution-certification-production-wiring
type: report
status: recorded
lang: zh
date: 2026-12-22
baseline: f7e1e99e90062709c82f233a5e5871cb3e879d36
result: blocked
---

# S6-6A/6D 根包生产入口接线与 41 条迁移复核报告（工作树候选）

## 范围与结论

本轮在分支 `feat/refactor-distribution-certification`、基线 `f7e1e99e90062709c82f233a5e5871cb3e879d36` 的未提交工作树上推进 S6-6A（生产入口切换与组合根）和 S6-6D（41 条到期迁移复核）：新增 `src/production/` 根包适配层与共享运行时，补齐 14 条此前部分接线的 package seam 与行为等价测试，逐条复核 13 个历史来源路径的 41 条迁移映射。

**阶段结论仍为 BLOCKED。** S6-6A 仍为部分完成（非迁移根入口尚待替换）；S6-6D 的 41 条映射生产 seam 与行为断言本轮收口（41/41 已具备真实生产路径与专项正/负向测试，0 条未接线）；S6-6 其余工作包状态见[实施计划](../plans/completed/2026-12-21-stage-6-distribution-certification-plan.md)。本轮未提交、未推送、未合并、未打 Tag、未发布，未将 S6-6 写入 `accepted`，也未修改冻结目标、已接受 ADR、验收分母、`migrationCommit`、上游 deepseek-harness、公开 exports、默认关闭状态、存储格式或兼容范围。

## 验证环境

- 本机：macOS arm64（Darwin 24.6.0），Node `v24.22.3`，pnpm `11.25.0`。
- 开发 pin：DSH `0.2.3-alpha.4`；兼容对照 `0.2.2-rc.5`；工作树处于 CLI `git -C <repo> status` 的未提交状态。
- 本轮全部结果为本地验证；未重新触发 GitHub Actions，未取得同提交 CI `gate`。工作树最终提交后必须重新绑定候选 SHA/Git tree 并重取受影响证据。
- 双制品由当前工作树本地构建到 `.engineering/artifacts/dual/bf1678a10d76bfcc5ef6be52d1eeb77093ba295999a2e674371e7a5e2300461f/`，构建身份 `inputDigest=c02ac16f0edc75c830e46934bc9354ce10b6d32783d27acc480dd1074e9c1764`、`libDigest=c56ecbefc5308da107a327f2367a13747f953c9c69970a341bcfd5380af81e82`，scoped sha256 `73f406b19f98d1f48b31c013ecbaad3c88b172634a7ed2cf8fe09033d6cdc5a3`（1,904,936 bytes），alias sha256 `f4a414a5c85e275d67fe1e0a28158643190bc90b66acf361417503fe3d912b28`（1,904,924 bytes），归一 435 成员摘要 `359e114048f4cf2035656232c95a952c18b1ababd549280ec244584242bf96d1`。

## 结果与证据

### 生产入口接线前后

| 入口 | 本轮前 | 本轮后真实调用链 | 专项证据 |
| --- | --- | --- | --- |
| 生产组合根 | 根入口仅有零散纯判定委托；Auto Review 单独构造 feature | 新增 [`src/production/runtime.ts`](../../src/production/runtime.ts)：每个应用根 `Context` 共享一个 `createManagedHost` + `createFeatureComposition`，通过 `ctx.effect` 随根释放；Auto Review、Ops 与 worktree gate 共享同一运行时 | [`production-composition.integration.spec.ts`](../../tests/integration/production-composition.integration.spec.ts) 6 项；`production-worktree-settings.spec.ts` 2 项 |
| 根授权翻译 | 根 `Scope` 与私有包 feature 端口之间无桥接 | 新增 [`src/production/root-gate.ts`](../../src/production/root-gate.ts)：在真实 `MultiRootRegistry.withOperation` 内捕获冻结 scope，派生 `FeatureScope`/`Admission`/`RootsView`、工具权限上限与 protected home；不写存储、不另建授权源 | `production-composition.integration.spec.ts`、[`production-root-domain.spec.ts`](../../tests/production-root-domain.spec.ts) |
| 存储根分类 | `src/roots.ts` 自行分类旧 grant | `classifyStoredRoots` 调用 domain `classifyLegacyRoots`，覆盖 canonical 重定向、结构冲突与成员冲突 | [`production-root-domain.spec.ts`](../../tests/production-root-domain.spec.ts) 3 项；原有契约/集成测试 |
| Scope 权限派生 | 根 `contract.ts` 本地计算 effective access | `src/scope.ts` 使用 domain `effectiveAccess`/`isToolCapped`；fs/sandbox 共享真实派生 scope | `production-root-domain.spec.ts`、`production-fs-execution.spec.ts` |
| 文件系统（含 mutation） | 根 `containment.ts` 自有词法判断，仅委托写授权助手 | `src/containment.ts` 使用 domain 路径几何；`src/fs.ts` 的 `writeText`/`writeBytes`/`editText`/`patchText`/`deleteFile`/`moveFile` 经 `createEnhancedFileSystem`，根 Registry scope 翻译为 package execution scope，authorized effect 委托继承 `LocalFileSystem`；保留固定拒绝消息、authority clamp、provider brand 与 revocation 顺序 | [`production-fs-execution.spec.ts`](../../tests/production-fs-execution.spec.ts) 3 项；[`production-enhanced-fs.spec.ts`](../../tests/production-enhanced-fs.spec.ts) 4 项；`fs-parity`/`registry-operation`/`authority-boundaries` 通过 |
| Sandbox Provider | 根 `MultiRootSandboxProvider` 自有 confine/restricted/clamp | `src/sandbox.ts` 的 `confine`、`restrictedExecution`、`clampedExecution` 委托 `createEnhancedSandboxProvider`；根 scope 保留 mint/ledger 记录与固定错误类/文案 | [`production-sandbox-execution.spec.ts`](../../tests/production-sandbox-execution.spec.ts) 2 项；现有 271 项 sandbox/dialect 测试 |
| Process fence | 根 `src/process-fence.ts` 自有 shell/PTY/PTC/spawn 包装 | `createProcessFence` 生产路径（`wrapShell`/`wrapPtcRuntime`/`wrapSubprocess`），经 root enforcement/sandbox 适配器接入 Registry 准入与 scope 校验；保留 OPS ledger、PTC Full-access 受限 store 和旧同步入口兼容包装；`pty-marker` gate 保持 fail-closed | [`production-process-fence.spec.ts`](../../tests/production-process-fence.spec.ts) 5 项；`process-fence`/PTY/PTC/OPS/shared-consumers 等 17 文件 275 passed / 14 skipped |
| LSP 查询 | 根 `routeWorkspacePath` 单实现 | `src/lsp.ts` 在活 session/registry 路径调用 package `createLspRouter`，经 root gate 路由主根/附加根并保留过期结果拒绝、provider 错误码与取消 | [`production-lsp-router.spec.ts`](../../tests/production-lsp-router.spec.ts) 4 项；`workspace-routing`/`lsp-workspaces.e2e`/`shared-consumers` |
| Review Context | 根 `MultiRootReviewContext` 自行构造上下文与指纹 | `src/review-context.ts` 使用 package `buildReviewContext`/`assertReviewContextCurrent`，保留 origin/stale/OPS/指令来源、预算与失败文案 | `production-composition.integration.spec.ts`；`auto-review/current/context.spec.ts` 30 项（含新增错误/边界用例） |
| Auto Review 入口 | 已用 `createAutoReviewFeature` 但自建 feature | `src/auto-review/entry.ts` 使用共享生产运行时中的 composition review feature；基线选择、fork 门禁、applySettings 与清理同一实例 | `production-composition.integration.spec.ts`；`auto-review` 既有套件 |
| OPS 服务与 guard | 根 Ops 自有状态；feature 仅存在于组合测试；package guard 未进入生产 dispatch | `src/ops-compatibility.ts` 取得共享 package `OpsFeature`；`src/compat/ops-tools.ts` 的 `opsDispatchBarrier` 调用 package `guardBeforeBody`，`src/process-fence.ts` 的 `runOpsDispatch` 调用 `enterCall`/`completeCall`；`status`/`describeRisk`/`describeNativeIndependence` 委托 package；根侧保留 `scope.opsProtection` spawn permit/drain/owner 台账与固定拒绝文案 | [`production-ops-guard.spec.ts`](../../tests/production-ops-guard.spec.ts) 4 项；`features-ops`/`ops-compat`/`ops-settings`/`process-fence` 通过 |
| Context 活动与 OPS 证据 | 根 instructions 自行配对 tool call/result、归一 OPS 证据 | `src/compat/instruction-activity.ts` 创建 package `ContextFeature`；`src/instructions.ts` 的 live tool call/result 调用 `recordToolCall`/`recordToolResult`/`recordToolEvent` 决定失败、白名单与 touched path；OPS `tools/result` 调用 `recordOpsActivity` 生成 complete/incomplete 与脱敏 warning 并驱动 `activityIncomplete`；保留根指令 framing 与 durable replay | [`production-context-activity.spec.ts`](../../tests/production-context-activity.spec.ts) 4 项；`instructions`/`instruction-activity`/`ops-activity`/`ops-instruction-activity` 等 7 文件 146 项通过 |
| Files 能力界面 | 客户端 provider 自行判断可选端口；capability 缺失未由 package 统一 | package `features/files` 新增并导出 `deriveFilesCapabilitySurfaces`/`filesCapabilityAvailable`/`filesViewerDestinations`/`filesPreviewDestinationAvailable`；`src/client/files-tree/provider.ts`、`providers/local.ts`、`providers/ssh.ts`、`remote-row-menu.ts`、`src/compat/files-tree.ts` 使用该 seam；`LocalFilesEngine`/`RemoteFilesEngine` 同样使用该 seam | [`production-files-capability.spec.ts`](../../tests/production-files-capability.spec.ts) 10 项；`client-files-provider`/`client-remote-row-menu`/`compat-files-page`/`features-files` 等 141 项通过 |
| SSH/remote 兼容 | 根 SSH allowlist/profile 自行判断，缺 SSH 时 remote 行决策路径分散 | package `features/remote` 导出并复用 `evaluateSshCompatibility`（`isSshReleaseSupported` + `isSshSupportSuffix` + `DEFAULT_REQUIRED_SSH_PACKAGES`）；`src/compat/ssh-profile.ts`、`src/compat/ssh-packages.ts`、`src/remote/tools.ts` 使用该 seam；SSH 缺失/不兼容时 remote row fail-closed 且不改本地 compat verdict；根侧仍拥有 remote transport/registry | [`production-remote-ssh.spec.ts`](../../tests/production-remote-ssh.spec.ts) 4 项；`ssh-compat`/`ssh-profile`/`optional-peers`/`remote-tools*`/`features-remote` 109 项通过；`compat:check` 通过 |
| Worktree settings gate | 根 worktrees 自持开关，未消费 package feature | `src/compat/worktree-settings.ts` 提供 `productionWorktreeSettings` 与 per-root gate 发布；`src/worktrees.ts` 在 init 时获取共享运行时，`MultiRootWorktrees.enabled`/registry gate 读取 composition `WorktreesFeature.isEnabled()`；缺失/非 `true` 值保持零 discovery/prompt/watcher/sidecar；`src/production/runtime.ts` 把设置源传入 composition 并在 dispose 释放 gate | [`production-worktree-settings.spec.ts`](../../tests/production-worktree-settings.spec.ts) 2 项；worktree 套件 104 passed/1 skipped；composition 14 项通过 |
| 客户端 Files 身份 | 根 `providerKey` 自行拼 key | `src/client/files-tree/provider.ts` 调用 package `fileNodeIdentity`；`tsdown` client 与 `tsconfig.client` 加入 workspace 别名，浏览器测试配置同步解析 | [`production-compat-adapters.spec.ts`](../../tests/production-compat-adapters.spec.ts)；`client-files-provider.spec.ts`；两组 Chromium 浏览器测试 |
| 兼容助手 | 多处本地重复常量/解析 | `src/compat/instruction-activity.ts` 的触碰路径调用 package helper；`src/compat/ssh-packages.ts` 使用 package SSH 包名常量，`dsh-version.ts` 保留静态字面 allowlist 供 `compat:check` | `production-compat-adapters.spec.ts`、`compat:check` |
| 仍保留根实现/边界 | 原实现 | `registry` Authority/storage、`command`、`skills`、`workspace-files`、客户端其余装配仍为根实现；`instructions` durable replay、`remote` transport/registry 状态机、`scope.opsProtection` spawn-permit/drain/owner 台账、LSP compact/unavailable 回退保留兼容边界；`FeatureComposition` 的 `files`/`context`/`remote`/`skills` 等实例不是这些根行的完整执行路径 | [生产接线架构](../architecture/distribution-production-wiring.md) 明确列出；不得宣称 S6-6A 全域完成 |

### 41 条 S6-6 到期迁移复核

41 条映射覆盖 13 个历史来源路径；映射表、`migrationCommit`、冻结分母均未改。逐条结论：

- **已具备真实生产 seam 与行为断言 41 条**：
  - `src/roots.ts` 15 条（ACC-CORE-001/002/003/005/006/011/012/016/044/050/051/052/053/054/055）→ domain `classifyLegacyRoots`。
  - `src/compat/pty-marker.ts` 2 条（ACC-EXEC-021/022）→ `src/process-fence.ts` → package `createProcessFence`。
  - `src/compat/llm-message.ts` 1 条（ACC-CTX-003）→ `createInstructionMessage`。
  - `src/compat/instruction-activity.ts` 2 条（ACC-CTX-004/ACC-OPS-006）→ package `ContextFeature.recordToolCall`/`recordToolResult`/`recordToolEvent`/`recordOpsActivity`（生产测试 `production-context-activity.spec.ts`）；durable replay 保留根边界。
  - `src/compat/files-tree.ts` 2 条（ACC-FILES-001/013）→ `fileNodeIdentity` 与 `deriveFilesCapabilitySurfaces` 等 capability seam（`production-compat-adapters.spec.ts`、`production-files-capability.spec.ts`）。
  - `src/compat/ssh-packages.ts` 3 条（ACC-REMOTE-003/014、ACC-PLAT-018）→ package `evaluateSshCompatibility`/exact allowlist/suffix + absent fail-closed（`production-remote-ssh.spec.ts`）；remote transport 状态机保留根边界。
  - `src/compat/worktree-settings.ts` 1 条（ACC-WORKTREE-001）→ shared composition `WorktreesFeature` settings gate（`production-worktree-settings.spec.ts`）。
  - `src/compat/auto-review-loader.ts` 5 条（ACC-REVIEW-001/006/009、ACC-OPS-011/012）与 `auto-review-contract.ts` 2 条（ACC-REVIEW-002/010）→ composition `AutoReviewFeature` + shared `OpsFeature`（`production-composition.integration.spec.ts` 与既有 review/ops 套件）。
  - `src/compat/session-directory.ts` 1 条（ACC-REVIEW-007）→ `buildReviewContext`/`assertReviewContextCurrent`（`production-composition.integration.spec.ts`、`auto-review/current/context.spec.ts`）。
  - `src/compat/ops-settings.ts` 2 条（ACC-OPS-001/010）→ shared `OpsFeature` release/settings publication（`production-ops-guard.spec.ts`、既有 ops 套件）。
  - `src/compat/ops-tools.ts` 4 条（ACC-OPS-003/005/008/009）→ `OpsFeature.guardBeforeBody`/`enterCall`/`completeCall`/`describeRisk`/`status`（`production-ops-guard.spec.ts`）；根 `scope.opsProtection` 仍负责 spawn permit/drain/owner 台账。
  - `src/containment.ts` 1 条（ACC-PLAT-003）→ `createEnhancedFileSystem` mutation seam（`production-enhanced-fs.spec.ts`）。
- **未接线 0 条**：没有仍完全未进入真实生产路径的映射；剩余边界按上方“仍保留根实现/边界”记录，不以空包装或测试专用路径伪装完成。
- 另有新增登记 1 条（ACC-ART-012、ACC-ENG-011、ACC-ENG-013–018 → `packages/distribution/src/internal/certification.ts`），按设计由认证执行器消费，不属于根运行时业务入口；阶段退出校验仍为 additions 1/1。

**process-fence 安全复核整改。** 独立安全复核发现 2 个 P1（公共 `ptcRuntime.release` 绕过 package owner 绑定；共享模式 Agent PTY 缺少 await 后重定向根复检）与 3 个 P2（one-shot escalation 元数据丢失、非 OPS 过期 shell 上下文可逃逸、OPS 前缀快捷路径复用旧 profile）；已全部整改并经复核确认，新增 persistent PTC run/release 与 one-shot escalation 回归测试。详见[自审记录](../reviews/2026-12-22-stage-6-distribution-certification-production-wiring-review.md)。

**本轮发现并修复的集成问题。** 首次全量测试暴露 `tests/registry-operation.spec.ts` 两项 revocation 时序测试超时：package `createEnhancedFileSystem` 的 mutation lock 在 root admission/target check 之前获取，导致第二个已撤销调用等待第一个暂停调用。已为 package 增加可选 `lockMutations`（默认保持 package 串行化），根 `src/fs.ts` 使用 `lockMutations: false`，由继承的 `LocalFileSystem` 原子 effect lock 串行化并恢复旧有 revocation 顺序；`registry-operation`、`fs-parity`、`production-enhanced-fs` 复跑 46 项通过。

### 本机验证

| 检查 | 结果 |
| --- | --- |
| `pnpm docs:check` / `docs:format:test` / `agents:check` / `agents:test` | PASS；338 份检查 0 error/0 warning，format 13/13，agents 24/24（最终文档改动后复跑见 Final） |
| `pnpm lint` | PASS；仅保留 2 条既有 `src/client` require-yield warning |
| `pnpm typecheck` / `workspace:check` / `workspace:build` / `imports:check` / `compat:check` | PASS；8 个私有包方向有效，424 源文件无新循环/未解析导入/静态 SSH 导入/可选 peer 泄漏，compat allowlist/SSH floor 对齐 |
| `pnpm resources:check` / `resources:gate -- --static` | PASS；106 任务 0 error、4 条既有 manual applicability warning；静态门禁通过（动态测量未证明） |
| `pnpm test` | PASS；4/4 组（逐组 unit/integration/e2e/runtime 全部通过；首次 unit 2 个时效测试超时已在上方修复并复跑） |
| `pnpm test:coverage` | PASS；4/4 组；global lines 79.71% / statements 74.85% / functions 79.70% / branches 69.72%；`src/{instructions,skills,lsp,review-context}.ts` lines 91.69% / statements 86.56% / functions 94.53% / branches 76.96%；其他分组阈值通过 |
| `pnpm coverage:check` | PASS；424 生产文件分类，45 个显式非覆盖并记录理由 |
| `pnpm smoke` | PASS（最终 `verify:all` 复跑见下）；compose 58/58、behavior 137/137、journey 98/98 |
| `pnpm pack:check` | PASS；293 declarations、20 public exports 可解析；packed artifact complete |
| `pnpm build:artifacts` / `check:artifact-parity` | PASS；scoped 与 alias 双 tgz，归一 435 成员，仅允许 `cordis.patch.yml`、`lib/client.js`、`package.json` 差异；scoped sha256 `73f406b19f98d1f48b31c013ecbaad3c88b172634a7ed2cf8fe09033d6cdc5a3`、alias sha256 `f4a414a5c85e275d67fe1e0a28158643190bc90b66acf361417503fe3d912b28`、归一摘要 `359e114048f4cf2035656232c95a952c18b1ababd549280ec244584242bf96d1`；双制品类型消费通过 |
| `pnpm smoke:packed:dual` | PASS；最终双 tgz 在隔离消费者各自 import 20 个公开导出、17 个 loader rows，未公开子路径 `ERR_PACKAGE_PATH_NOT_EXPORTED`，混装/重复/符号链接漂移/篡改负例通过 |
| `pnpm test:panel-browser` / `pnpm test:remote-tree-browser` | PASS（真实 Chromium）；files capability 变更后两组配置均通过 |
| `pnpm acceptance:check` / `acceptance:test` / `acceptance:migration` / `acceptance:evidence` / `acceptance:matrix` | PASS；287 cases / 228 obligations、1,218 mappings / 29 additions、6,150 expansions；evidence 仍 `NOT_RUN`、0/287、`certification=false`；acceptance:test 96/96 |
| `pnpm acceptance:stage-exit --stage S6-6` | PASS（本地登记门禁）；41/41 due mappings、1/1 additions、shared 3/3、runtime obligations 5/5（8/8 tests）、`certification=false`；**不代表阶段关闭** |
| `pnpm certification:run --lane artifact` / `certification:check` | artifact 车道两项检查 pass；19 个目标 `certified=0/19`、`NOT_RUN`、`certification=false` |
| `pnpm capabilities:check` | 预期失败（缺真实上下文/证据）；schema/condition/regression 通过，completeness/evidence/consistency 失败，四态 `SUPPORTED=0/CONDITIONAL=0/UNSUPPORTED=0/UNVERIFIED=55` |
| `node scripts/ci/s65/regression.mjs` | PASS；status=PASS，shared 62/62、runtime 8/8（35/35 tests） |
| `pnpm verify:all` | PASS；21 阶段全部通过（docs、acceptance*、coverage-map、lint、imports、workspace*、typecheck、build、licenses、kernel、test、smoke、pack、packed、auto-review-fork、auto-review-smoke）；`builds=1/6`、`packs=1/3`、`testGroups=4`、`coverageMerges=0`；最终 build `bf1678a10d76` / lib `c56ecbefc530` |

## 限制与未验证项

- **S6-6A 未完成**：剩余根入口与客户端装配未切换；`FeatureComposition` 的 `context`/`files`/`remote`/`skills` 实例仍未成为对应根公开行的完整执行路径；instructions durable replay、remote transport/registry 状态机、OPS spawn permit/drain/owner 台账与 LSP compact/unavailable 回退保留兼容边界。当前不存在第二 Registry/Scope/Authority 数据源，但存在并行实现，不能宣称“所有已验收业务域通过真实生产入口可达”。
- **S6-6D**：41/41 条映射已有生产 seam 与专项正/负向断言、0 条未接线；41 条映射的 packed 完整行为 battery 仍须在 S6-6G 最终候选重取，不能由本地专项测试外推。
- **认证与真实 Host**：未执行 Web/Desktop/TUI/CLI 真实验证，未取得 TUI 0.20.2 精确 npm 制品与源码映射；19 个目标 0 通过，TUI `SOURCE_MAPPING_UNVERIFIED` 保留。能力注册表 55 项全部 `UNVERIFIED`，`capabilities:check` 预期失败。
- **双制品与升级**：本地双 tgz 构建、归一比较与静态/隔离消费通过，但未证明真实 Host 完整行为 battery、Windows 原生 runner/WSL Bridge、升级/卸载/重装/回滚及残留清理；当前产物与摘要只绑定未提交工作树，提交或后续代码变化后必须重取。
- **CI 与证据**：本轮未触发同提交 CI，未取得 `gate` 或三平台 `s66` 证据；`acceptance:evidence` 仍为 `NOT_RUN`。本地 `acceptance:stage-exit --stage S6-6` PASS 仅证明登记/门禁结构，不是正式认证。`THIRD_PARTY_LICENSE` 仅因构建 chunk 哈希变更而刷新，不含新第三方许可证条目。
- 新增文档与代码尚未提交；历史报告与自审记录保持原样，本报告只记录本轮工作树观察。

## 后续事项

1. 完成 S6-6A 剩余非迁移入口切换：Registry Authority/Storage、command、skills、workspace-files、客户端其余装配；收敛 instructions durable replay、remote transport/registry 状态机、root `scope.opsProtection` 台账与 LSP compact/unavailable 回退，并逐入口补正/负向及 packed 消费证据。
2. 在 S6-6G 最终候选上为 41 条映射重取 packed 完整行为 battery；保持历史 `migrationCommit` 与冻结分母不变。
3. 在真实 Web/Desktop/TUI/CLI 与 Darwin/Linux/Windows 上执行 19 个认证目标，取得 TUI 精确 npm 制品身份与源码映射证据；保留 `SOURCE_MAPPING_UNVERIFIED` 决策请求。
4. 以真实封存证据生成能力注册表并通过六关；补齐双 tgz 升级、卸载、重装、回滚、失败中断与残留清理验证。
5. 固定最终候选提交 SHA/Git tree，重取同提交完整 CI、三平台 `s66` 与 `gate` 证据，等待维护者独立复审与正式关闭授权。
