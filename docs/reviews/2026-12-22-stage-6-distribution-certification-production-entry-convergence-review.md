---
schema: 1
id: review-2026-12-22-stage-6-distribution-certification-production-entry-convergence-review
type: review
status: recorded
lang: zh
date: 2026-12-22
baseline: f7e1e99e90062709c82f233a5e5871cb3e879d36
result: blocked
---

# S6-6A 剩余生产入口迁移与兼容边界收敛自审（工作树候选）

## 范围与结论

审查对象为分支 `feat/refactor-distribution-certification` 基于 `f7e1e99e90062709c82f233a5e5871cb3e879d36` 的工作树：新增/修改的 shared ContextFeature、package OPS ledger、production Skills bridge、command adapter、distribution client surface、LSP package-router convergence、Registry/application validators 与 workspace-files/files-search seam，以及对应专项测试。**结论：已实施切片的本地行为、安全边界与回归门禁通过；S6-6 仍为 BLOCKED。** 本自审不把本地入口切换等同于正式认证或 S6-6 关闭。

## 发现

### 第一轮：架构与实现一致性

1. **Shared ContextFeature**：`src/production/context-feature.ts` 以应用根 `Context` 为键缓存一个 package `ContextFeature`；`src/compat/instruction-activity.ts` 与 `src/instructions.ts` 使用该共享实例，`src/production/runtime.ts` 通过 `createFeatureComposition` 的 `context.prebuilt` 注入同一实例；row 卸载不再 dispose root-owned feature，root 注销时一次性释放。活动/OPS evidence 状态不再在 instructions row 与 composition 之间分叉。
2. **OPS protection ledger**：`packages/features/src/ops.ts` 提供纯保护台账状态机；`src/scope.ts`/`src/process-fence.ts` 直接使用 package 函数，`src/compat/ops-tools.ts` 只保留根 AsyncLocalStorage spawn-permit 包装、根 guard 输入翻译与固定拒绝文案。未新增第二保护 ledger 或授权源。
3. **Skills**：`src/production/skills-feature.ts` 以真实 `MultiRootRegistry.withOperation`/`MultiRootScope` 冻结快照构造 package `FeatureGate`；`MultiRootSkills.listSession`/`previewSession` 实际执行 package `createSkillsFeature` 的 `listCatalog`/`getInvocation`，并保持 cold/live origin、stale/generation、user/model 政策与 authority fail-closed。DSH 原生 provider 仍经 `AdditionalSkillCatalog`/`FileSystemSkillProvider` 兼容适配，原因与边界已写在代码注释和报告；该边界不改变 Registry/Scope 授权，不能据此宣称 native provider 已完全替换。
4. **Command**：`src/production/command-adapter.ts` 把根斜杠语法解析后的结构化操作交给 package `parseWorkspaceCommand` / `commandRequestToRootCommand`；`src/command.ts` 的 `add/remove/access/alias/alias-id/skills/reveal` 真实 handler 均经过该 adapter，保留原 grammar、add tri-state、alias clearing/spaces、picker、help、isolate-profiles 与 error 输出。panel 通道的 session/authority 检查未改变。
5. **Client**：`packages/distribution/src/client.ts` 提供 browser-safe 的 capability/identity 组合面；root client provider、local/ssh provider、remote row menu 与 native tree compat 通过 `@dsh-plugin-multi-root-workspace/distribution/client` 消费；`tsconfig.client.json` 与 tsdown workspace aliases 对齐。未引入 Node/browser 边界违规。
6. **LSP**：`src/lsp.ts` 的新实现全部使用 package `createLspRouter`，不再调用 `routeWorkspacePath` 旧 fallback；活 session/registry 使用 `createRootFeatureGate`，无 registry/live-session 组合使用 root-scope-backed gate 并保持 `withOperation` 授权与 `authority-unavailable` 拒绝。取消、stale、provider 错误透传和 unload restore 保持。
7. **Registry/workspace-files/remote**：`src/registry.ts` 与 `src/skills/metadata.ts` 改用 application 校验器/常量；`src/files-search.ts` 使用 package `normalizeRootRef`，`src/workspace-files.ts` 使用 package `deriveFilesCapabilitySurfaces`。JSON Storage/Authority、上游 `WorkspaceFiles` 执行面、remote transport/control plane 与 native Skills provider 是明确保留的兼容适配器；它们继续在真实 Registry/Scope 边界下运行，不构成第二授权源。此限制阻止将 S6-6A 表述为“FeatureComposition 完全取代所有根实现”。

### 第二轮：安全、授权与兼容边界

1. **Scope 与 authority**：Skills/LSP/Context/OPS 的新路径都只使用 `withOperation` 冻结 scope；Registry 不可用、scope 过期或 authority fan-out 失败时 fail-closed，不回退到未授权目录读取或旧 LSP 路由。
2. **输入与配置**：Registry 的 config-invalid、alias、alias-id、access、skills 校验由 application 规则拥有；保留原有错误码/文案与 fail-closed 状态；scope 的 `toolAccess`/`dshHome` 由 application parser 归一，保持 protected-home 与 tool-cap 判定。
3. **兼容层不绕过安全边界**：OPS compat 只保留 spawn-permit ALS 与 guard 翻译；SSH compat 继续使用 package 精确 allowlist/required peer 判定；`src/registry.ts` 的 Storage/Authority 适配仍是唯一持久化写路径；指令 durable replay 与 remote transport 的保留边界已在架构/报告中明确列出。
4. **公开合同**：未修改 root `package.json` exports、私有包冻结 exports、默认关闭状态、存储 schema、兼容 allowlist 或上游 `deepseek-harness`；未修改冻结目标和已接受 ADR。

### 第三轮：验收与证据真实性

1. **新增生产测试**：`tests/production-context-sharing.spec.ts`、`production-ops-ledger.spec.ts`、`production-skills-entry.spec.ts`、`production-command-client.spec.ts`、`production-registry-workspace-lsp.spec.ts` 共 24 项通过，直接断言 package seam 被执行、拒绝路径、取消信号与 disposed owner 闭合生效；不以测试名或文件存在代替行为。
2. **回归**：合并运行 13 个既有生产/组合专项 62 项通过；全量 `pnpm test` 4/4 组通过（331s）；`pnpm typecheck`、lint、workspace/imports/resources/compat/acceptance 静态门禁通过。
3. **制品**：最终构建双制品 557 个归一成员、415 个打包声明、20 个公开导出；scoped/alias SHA-256 分别为 `ca0e809a...` 与 `19be1dc7...`，归一摘要 `a748acc6...`；生产隔离 487 个模块、两包各 91 chunk、0 测试模块；独立消费者、packed behavior、升级/回滚/卸载/重装/中断恢复/残留清理通过。构建在 `THIRD_PARTY_LICENSE` 同步后重新打包，旧许可前摘要已被取代。
4. **未伪造认证**：`acceptance:evidence` 仍为 `NOT_RUN`、0/287、`certification=false`；`acceptance:stage-exit --stage S6-6` PASS 仅代表登记/本地运行义务，不写入 `accepted`；正式认证仍 0/19、0/559 槽位，能力仍 0 SUPPORTED / 55 UNVERIFIED。

## 证据与复现

- 本轮新增/修改核心文件：`src/production/context-feature.ts`、`src/production/skills-feature.ts`、`src/production/command-adapter.ts`、`src/production/runtime.ts`、`packages/features/src/ops.ts`、`packages/distribution/src/client.ts`、`src/skills.ts`、`src/command.ts`、`src/lsp.ts`、`src/registry.ts`、`src/scope.ts`、`src/process-fence.ts`、`src/instructions.ts`、`src/workspace-files.ts`、`src/files-search.ts`、`src/skills/metadata.ts` 与客户端 files 装配。
- 复现命令：`pnpm exec vitest run tests/production-context-sharing.spec.ts tests/production-ops-ledger.spec.ts tests/production-skills-entry.spec.ts tests/production-command-client.spec.ts tests/production-registry-workspace-lsp.spec.ts`（24 passed）；`pnpm test`（4 groups passed）；`pnpm test:coverage`（4 groups passed，coverage gate passed，分母 420/420 required covered）；`pnpm test:panel-browser` / `test:remote-tree-browser`；`pnpm verify:all`（26/26）；`node scripts/ci/s65/regression.mjs`；`pnpm typecheck`；`pnpm lint`；`pnpm workspace:check`；`pnpm imports:check`；`pnpm resources:check`；`pnpm resources:gate -- --static`；`pnpm compat:check`；`pnpm acceptance:check`/`acceptance:migration`/`acceptance:matrix`/`acceptance:evidence`/`acceptance:stage-exit --stage S6-6`；`pnpm build:artifacts`、`check:artifact-parity`、`pack:check`、`check:production-isolation`、`licenses:check`、`smoke:packed:dual`、`smoke:packed:dual:behavior`、`verify:packed:lifecycle`。
- 覆盖率分母、`pnpm test:coverage`、浏览器专项及最终 `verify:all` 均在本轮最后一次生产/测试配置与测试改动后通过，完整结果与最终制品摘要见[本轮实施报告](../reports/2026-12-22-stage-6-distribution-certification-production-entry-convergence.md)的最终门禁记录；合并覆盖率记录随本次代码改动重新生成。

## 限制

- S6-6 未关闭：真实 Web/Desktop/TUI/CLI、精确 `0.2.2-rc.5`、29 版本 support-matrix、TUI 0.20.2 npm 制品与 PTY、Linux/Windows/Windows B/C/WSL/SSH 宿主资源缺失；TUI `SOURCE_MAPPING_UNVERIFIED` 保留。
- 正式能力六关与正式认证门禁仍未通过；`certification:gate` 预期失败；能力上下文为 0、证据为 0。
- 保留的 Storage/Authority、WorkspaceFiles、native Skills provider、instructions durable replay 与 remote transport/control-plane 是兼容适配器，不是第二授权源；不能据此宣称所有根业务实现均被 `FeatureComposition` 完全取代。
- 本地工作树尚未绑定新的最终 commit SHA；提交后必须由同提交三平台 CI 重新取证。

## 处置与复核

已按本轮要求完成可实施的入口切换、测试、构建和本地门禁复核；未发现未整改的本地 P0/P1 代码缺陷。S6-6 的关闭登记、真实认证与发布状态保持不变，等待后续干净候选提交、同提交 CI 与维护者独立复审。
