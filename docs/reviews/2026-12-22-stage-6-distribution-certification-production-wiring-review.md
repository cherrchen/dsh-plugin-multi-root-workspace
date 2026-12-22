---
schema: 1
id: review-2026-12-22-stage-6-distribution-certification-production-wiring-review
type: review
status: recorded
lang: zh
date: 2026-12-22
baseline: f7e1e99e90062709c82f233a5e5871cb3e879d36
result: blocked
---

# S6-6A/6D 生产接线与 41 条迁移复核自审（工作树候选）

## 范围与结论

审查对象为分支 `feat/refactor-distribution-certification` 基于 `f7e1e99e90062709c82f233a5e5871cb3e879d36` 的未提交工作树：`src/production/` 新增适配层、根包 `roots`/`scope`/`containment`/`fs`/`sandbox`/`process-fence`/`lsp`/`review-context`/`ops-compatibility`/`auto-review`/`instructions`/`worktrees`/`remote/tools`/客户端 provider 接线、`packages/distribution`/`packages/execution`/`packages/features` 的配合修改、生产专项测试与文档。结论：**已接线切片未发现未解决的 P0；阶段仍为 BLOCKED**。验证中发现并修复 2 个门禁级问题、5 个 process-fence 安全复核问题（2 个 P1、3 个 P2）、2 个集成类型/时序问题；41 条 S6-6 到期映射均已有真实生产 seam 与专项正/负向断言（0 条未接线），但 S6-6A 非迁移根入口仍未全部切换，S6-6 其余工作包也未完成，属于未关闭的阶段阻塞项，不能据此建议正式关闭 S6-6 或 Stage 6。

## 发现

1. **[已修复，P1 门禁] `SSH_PEER_PACKAGES` 改为引用 package 常量后破坏 pre-build `compat:check`。** 静态检查脚本按设计从 `src/compat/dsh-version.ts` 读取字面数组；改成 import 绑定后 `pnpm compat:check` 直接报 `SSH_PEER_PACKAGES is not declared as an array literal`。已恢复字面 allowlist，仅保留运行时 `ssh-packages.ts`/`ssh-profile.ts` 使用 package 常量与 seam，并以 `production-compat-adapters.spec.ts` 逐项校验一致性。
2. **[已修复，P1 测试门禁] 客户端 Files provider 导入 workspace 私有源码在 remote-tree 浏览器配置中未解析。** `src/client/files-tree/provider.ts` 改为导入 `@dsh-plugin-multi-root-workspace/features/files` 后，`vitest.remote-tree-browser.config.ts`（及 panel 配置）未配置 Vite 别名，浏览器测试预转换失败。已在两组浏览器配置补别名并重跑真实 Chromium 通过；`tsdown` client 构建与 `tsconfig.client.json` 别名已在实现中。
3. **[已修复，P1 集成时序] Enhanced FS mutation lock 破坏 revocation 顺序测试。** 首次全量测试 `tests/registry-operation.spec.ts` 两项 `allows an admitted write/edit to finish after revocation` 超时：package `createEnhancedFileSystem` 在 root admission/target check 前获取 mutation lock，第二个已撤销调用等待第一个暂停调用。已增加可选 `lockMutations`（默认保持 package 串行化），根 `src/fs.ts` 使用 `lockMutations: false`，由继承 `LocalFileSystem` 的原子 effect lock 串行化并恢复旧有顺序；`registry-operation`/`fs-parity`/`production-enhanced-fs` 46 项复跑通过。
4. **[已修复，P1 类型] Worktree settings binding 精确可选属性错误。** `src/compat/worktree-settings.ts` 将 `featureGate`/`read` 赋 `undefined` 触发 `exactOptionalPropertyTypes`；改为 `delete` 清除后 `pnpm typecheck` 全通过。
5. **[已修复并复核，P1/P2] process-fence 生产接线及安全发现。** 根 `src/process-fence.ts` 已通过 package `createProcessFence` 的 `wrapShell`/`wrapPtcRuntime`/`wrapSubprocess` 执行生产路径，`pty-marker` 启动探测保持 fail-closed；独立安全复核随后发现并要求修复：公共 `ctx.ptcRuntime.release` 绕过 package owner 绑定（P1）、共享模式 Agent PTY 缺少 await 后重定向根复检（P1）、one-shot escalation 元数据丢失（P2）、非 OPS 过期 shell 上下文可逃逸（P2）、OPS 前缀快捷路径复用旧 profile（P2）。已分别通过动态 `target.release`、内外层终端包装与 package 帧内 `admissionPathsValid`、`oneShotEscalationActive()` → invocation `approval`、非 OPS `store.active` 过期拒绝、移除 `restrictedArgvPrefix` 旧前缀快捷路径完成整改；安全复核确认 F1–F5 已解决且无新 P0/P1。ACC-EXEC-021/022 现为已接线，保留 OPS ledger 与 PTC Full-access 兼容包装。
6. **[已收口，迁移 seam] 14 条部分接线已补齐生产 seam 与行为等价测试。** ContextFeature live activity/OPS evidence（ACC-CTX-004/ACC-OPS-006）、Files capability helper（ACC-FILES-013）、SSH compatibility/absent fail-closed（ACC-REMOTE-003/014、ACC-PLAT-018）、WorktreesFeature settings gate（ACC-WORKTREE-001）、OpsFeature guard/enter/complete/risk/default-off（ACC-OPS-003/005/008/009/011/012）、EnhancedFileSystem mutations（ACC-PLAT-003）均通过真实根入口调用 package 实现并由新专项测试驱动；41/41 条有生产路径与断言，0 条未接线。Context durable replay、remote transport/registry 状态机与根 `scope.opsProtection` spawn 台账保留兼容边界，已如实限制声明。
7. **[未修复，P1 阶段阻塞] S6-6A 仍非全域完成。** `FeatureComposition` 虽构造 `files`/`context`/`remote`/`skills` 等 package 实例，但 `src/registry.ts` Authority/storage、`src/command.ts`、`src/skills.ts`、`src/workspace-files.ts` 与客户端其余装配仍运行根实现；`src/lsp.ts` 对 compact/无 registry/无活 session/authority-unavailable 保留旧路由回退。它们共享真实 Registry/Scope 授权且不构成第二 Authority，但不能宣称“所有已验收业务域通过真实生产入口可达”。

## 证据与复现

- 修复 1 验证：`pnpm compat:check`；`tests/production-compat-adapters.spec.ts` 3 passed。
- 修复 2 验证：`pnpm test:panel-browser`、`pnpm test:remote-tree-browser`（真实 Chromium，1 group passed）。
- 修复 3 验证：`tests/registry-operation.spec.ts` + `tests/fs-parity.spec.ts` + `tests/production-enhanced-fs.spec.ts` 46 passed。
- 修复 4 验证：`pnpm typecheck` 全通过（8 workspace 包 + host/client）。
- 41 条迁移行为验证：`tests/production-context-activity.spec.ts` 4 项、`tests/production-files-capability.spec.ts` 10 项、`tests/production-remote-ssh.spec.ts` 4 项、`tests/production-worktree-settings.spec.ts` 2 项、`tests/production-ops-guard.spec.ts` 4 项、`tests/production-enhanced-fs.spec.ts` 4 项，连同既有 production 专项（`production-root-domain`、`production-fs-execution`、`production-sandbox-execution`、`production-lsp-router`、`production-compat-adapters`、`production-process-fence`）与 `production-composition.integration.spec.ts`。
- process-fence 安全整改验证：17 个相关测试文件 275 passed / 14 skipped；`tsc -p tsconfig.host.json` 与 `oxlint` 通过；安全复核静态确认 F1–F5 解决且未引入新 P0/P1。
- 覆盖率验证：`pnpm test:coverage` 通过；4/4 组；global lines 79.71% / statements 74.85% / functions 79.70% / branches 69.72%；`src/{instructions,skills,lsp,review-context}.ts` lines 91.69% / statements 86.56% / functions 94.53% / branches 76.96%；新增 live OPS error-effect 测试补足此前 context 组 statements 85.78% < 86% 的缺口。
- 最终本地验证：`pnpm verify:all`（最终复跑）、`pnpm test:coverage`、`pnpm smoke`、`pnpm pack:check`、`pnpm build:artifacts`、`pnpm check:artifact-parity`、`pnpm smoke:packed:dual`、`pnpm acceptance:stage-exit --stage S6-6`、`pnpm test:panel-browser`、`pnpm test:remote-tree-browser`、`node scripts/ci/s65/regression.mjs` 与工程静态门禁结果见 [生产接线验证报告](../reports/2026-12-22-stage-6-distribution-certification-production-wiring.md)；冻结分母与历史 `migrationCommit` 未改。
- 迁移逐条复核依据 `scripts/acceptance/entry-migration.json` 与当前源码调用链，结论 41 条有生产 seam/行为断言 / 0 条未接线；详见报告。

## 限制

- 本自审是同一工作树上的实现后本地审查，不是独立外部复审；未触发同提交 CI，未在真实 Web/Desktop/TUI/CLI 或 Darwin/Linux/Windows 制品上复跑 19 个认证目标。
- 未提交工作树没有新的候选 SHA/Git tree；报告中的双制品摘要仅绑定当前本地构建。提交或后续修改后必须重取全部受影响证据。
- 审查不覆盖 S6-6B/C/E/F/G/H 的完整责任；`acceptance:evidence` 保持 `NOT_RUN`、`certification=false`，能力注册表 55 项保持 `UNVERIFIED`。41 条映射的 packed 完整行为 battery 仍需在最终候选重取。
- Context durable replay、remote transport/registry 状态机、根 `scope.opsProtection` spawn permit/drain/owner 台账与 LSP fallback 仍为兼容边界；不得将 41/41 映射 seam 收口等同于 S6-6A 全域或 S6-6 关闭。

## 处置与复核

- 已整改上述第 1–6 项并通过对应门禁、专项测试与独立安全复核；第 7 项及 S6-6B/C/E/F/G/H 作为未关闭的阶段阻塞项保留，不降低门槛、不伪造完成声明。
- 41 条 due 映射与 1 条新增登记保持通过：`pnpm acceptance:stage-exit --stage S6-6` 本地 PASS，明确 `certification=false`；该 PASS 仅表示登记/门禁结构成立，不代表阶段认证完成。
- 复核结论：本轮 S6-6A/6D 可交付为 41 条迁移 seam/行为证据与局部进展，**S6-6 仍为 BLOCKED**；完成后停留在 `feat/refactor-distribution-certification`，等待维护者独立复审及正式关闭/合并授权。
