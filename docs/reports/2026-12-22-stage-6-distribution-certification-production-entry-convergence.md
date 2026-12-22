---
schema: 1
id: report-2026-12-22-stage-6-distribution-certification-production-entry-convergence
type: report
status: recorded
lang: zh
date: 2026-12-22
baseline: f7e1e99e90062709c82f233a5e5871cb3e879d36
result: blocked
---

# S6-6A 剩余生产入口迁移与兼容边界收敛实施报告（工作树候选）

## 范围与结论

本轮在分支 `feat/refactor-distribution-certification`、基线 `f7e1e99e90062709c82f233a5e5871cb3e879d36` 的工作树上继续 S6-6A：把此前列出的 command、skills、workspace-files、客户端装配、LSP、Registry 校验与 OPS protection 边界的生产入口接到已验收的私有包实现，并以实测回归证明公开行为、授权边界与 packed 制品未退化。**S6-6 仍为 BLOCKED**：本轮完成的是本阶段剩余的本地入口切换与兼容适配器收敛，不改变 0/19 正式认证、0/287 运行证据、能力注册表 UNVERIFIED、真实多平台 Host 验证与同提交 CI gate 的状态；未写入 `accepted`，未修改冻结目标、已接受 ADR、冻结分母或历史 `migrationCommit`。

## 验证环境

- 主机：macOS arm64（Darwin 24.6.0），Node `v24.22.3`，pnpm `11.25.0`；开发 pin `0.2.3-alpha.4`。
- 工作树候选基于 `f7e1e99e90062709c82f233a5e5871cb3e879d36`；本轮修改在提交前以工作树身份验证，提交与推送后由同提交 CI 重新绑定候选 SHA/Git tree。
- 当前最终本地双制品构建 key `06afd8f0dad3cad0dc9faa53df5bdfe0d9db3e96cae85a755082c54d7be70166`（`lib` digest `3fbe868aa1feefc17999bac35560301de93a07931953ad57d619ac18e8c3103e`）：scoped SHA-256 `ca0e809a6cf613b3efb3e35a7a7d2dbe044650766825e89fafe5c828e389b3d8`（2,071,362 bytes），alias SHA-256 `19be1dc7c8ce3a5f417767c07dd2d27b0177b399fcdcf2e7e54c5334aefa39a3`；归一化 557 成员摘要 `a748acc62a88df80c0fdf2df50adec9f47fe06c667835e4b6226aafd3b3e66e4`。该构建在 `THIRD_PARTY_LICENSE` 同步后由 `verify:all` 重新打包，替代此前许可更新前的工作树摘要。
- 未提供的真实认证资源与上一轮一致：精确 DSH `0.2.2-rc.5` 与 29 版本运行时、真实 Desktop 应用、TUI 0.20.2 npm tarball/PTY、Linux/Windows 原生环境、Windows B/C 与 WSL/SSH 真实宿主。

## 结果与证据

### 生产入口接线

| 入口 | 本轮实际生产调用链 | 保留的兼容边界与验证 |
| --- | --- | --- |
| 指令活动与 OPS 证据 | 新增 [`src/production/context-feature.ts`](../../src/production/context-feature.ts)：每个应用根 Context 共享一个 package `ContextFeature`；`src/compat/instruction-activity.ts` 的 `createInstructionActivityFeature` 与 `src/production/runtime.ts` 注入的 `FeatureComposition` 使用同一实例；`src/instructions.ts` 的 live tool call/result、OPS evidence 与 warning 经 package `recordToolCall`/`recordToolResult`/`recordToolEvent`/`recordOpsActivity` 决定；row 卸载不拆共享实例，root 注销时释放 | 根侧仍拥有指令消息 framing、durable replay 与 session header 身份（兼容边界，不绕过授权）。`production-context-activity`、`production-context-sharing`、`instructions` 回归通过 |
| OPS protection 台账与 scope 配置 | `packages/features/src/ops.ts` 提供纯 `OpsProtectionState` 生命周期（create/claim/revoke/ready/assert/enter/leave/drain）；`src/scope.ts` 直接持有 package 状态，`src/process-fence.ts` 调用 package 函数；`src/compat/ops-tools.ts` 仅保留根 AsyncLocalStorage spawn-permit 包装和根 guard 翻译；scope 使用 application `parseToolAccess` / `parseDshHome` | 不改变默认关闭、release 限制与固定拒绝文案。`production-ops-guard`、`production-ops-ledger`、`production-process-fence`、`scope` 回归通过 |
| Skills | 新增 [`src/production/skills-feature.ts`](../../src/production/skills-feature.ts)：把 `MultiRootRegistry.withOperation` 的冻结 scope 翻译成 package `FeatureGate`，root `MultiRootSkills.listSession`/`previewSession` 实际调用 package `createSkillsFeature.listCatalog`/`getInvocation`；保留 `observedSkillOrigin`、stale/generation 检查、user/model invocation 政策与 authority fail-closed | DSH 原生 `ctx.skills.registerProvider` 与 `agent/pre-step` 适配仍经 `AdditionalSkillCatalog`/`FileSystemSkillProvider` 保留（其文件时序与上游 `get` 语义被既有 invocation 合同直接观察）；两条路径共享同一 Registry/Scope 授权，不形成第二数据源。`skills-*` 与 `production-skills-entry` 通过 |
| Command | 新增 [`src/production/command-adapter.ts`](../../src/production/command-adapter.ts)：根 `/workspace-folders` 与 `/add-dirs` 在斜杠语法解析、引用解析后，把结构化操作交给 package `parseWorkspaceCommand` 与 `commandRequestToRootCommand`；`add/remove/access/alias/alias-id/skills/reveal` 均在真实 handler 上执行该 seam，保持原 output/error 形状 | 根斜杠语法、序号/路径/id 解析、路径选择、`isolate-profiles`、help 与固定错误文案保留。`command` 与 `production-command-client` 通过 |
| Client 装配 | [`packages/distribution/src/client.ts`](../../packages/distribution/src/client.ts) 提供 browser-safe 的 Files capability/identity 组合面；root `src/client/files-tree/provider.ts`、`providers/local.ts`、`providers/ssh.ts`、`remote-row-menu.ts`、`src/compat/files-tree.ts` 经 `@dsh-plugin-multi-root-workspace/distribution/client` 消费 package `features/files` 的 capability/identity helpers；`tsconfig.client.json` 增加声明路径，两个 browser Vitest 配置同步将该包别名指向源码组合面 | 保持裸包名 client 入口、provider identity/incarnation、absent-port 语义与浏览器关闭行为。`client-files-provider`、`client-remote-row-menu`、`compat-files-page`、`client-bundle` 与真实 Chromium 浏览器专项通过 |
| LSP | [`src/lsp.ts`](../../src/lsp.ts) 移除 `routeWorkspacePath`/`withRegistryRead` 旧路由分支；所有查询经 package `createLspRouter`。活 session/registry 使用 `createRootFeatureGate`；无 registry/live-session 的测试或 compact 组合使用 root-scope-backed gate（共享 registry 时仍在 `withOperation` 内，authority unavailable 返回 `authority-unavailable`） | 保留取消、stale 结果拒绝、provider 错误透传、unproven 路径 primary fallback 与卸载恢复。`workspace-routing`、`lsp-workspaces`、`production-lsp-router`、`production-registry-workspace-lsp` 通过 |
| Registry 校验与 Roots/搜索 | `src/registry.ts` 与 `src/skills/metadata.ts` 使用 application `parseRootLimit`、`parseBackgroundRecovery`、`normalizeRootAlias`、`validateRootAliasId`、`validateRootSkillsEnabled`、`validateAccessValue`；`src/files-search.ts` 使用 package `normalizeRootRef`；`src/workspace-files.ts` 使用 package `deriveFilesCapabilitySurfaces` 决定 search seam | JSON 存储与根 Registry Authority 仍是既有共享介质/DSH Storage domain 兼容适配器（冻结存储格式与多 Host 合同不允许在本轮替换为第二存储）；上游 `WorkspaceFiles` 仍是 wire codec、caps、错误与 watch/search 执行实现，不改变 caps/错误码/会话 origin。`registry`、`roots`、`workspace-routing`、`production-root-domain` 通过 |
| Remote SSH 兼容 | `src/compat/ssh-packages.ts`、`src/compat/ssh-profile.ts`、`src/remote/tools.ts` 继续由 package `evaluateSshCompatibility`/精确 allowlist/suffix/required peers 决定 remote row 资格，缺 SSH 或版本不匹配时 fail-closed | 根侧仍拥有既有 personal remote transport/control-plane 与 Windows initiator 状态机（冻结远端协议和生命周期边界）；不将兼容判定升级为真实远端认证。`production-remote-ssh` 与 SSH 相关回归通过 |

### 安全不变量与失败路径

- **单一授权来源**：新增 Skills/LSP/Context/OPS 入口都只消费 `MultiRootRegistry.withOperation` 的冻结 scope，经 `deriveRootFeatureScope`/`buildRootAdmission` 翻译；没有新 Registry、Scope、Authority 或持久化 grant。
- **失败闭合**：Skills 在 registry/scope authority 不可用时返回 `authority-unavailable`，不落到旧目录读取；LSP 在 authority 不可用时拒绝且不回退旧路由；OPS close/代次变化继续在正文前拒绝；指令共享 feature 随 root Context 一次性释放。
- **兼容适配器不绕过边界**：`src/compat/*` 的包装仍只做格式、时序或上游 DSH 服务适配；授权判断仍由根 Registry/Scope 与 package feature gate 共同执行。`src/registry.ts` 仍拒绝非法 access/alias/skills 输入，`config-invalid` 与 fail-closed 状态保持。
- **公开合同**：未改变公开 exports、类型声明入口、默认关闭状态、存储 schema、兼容 allowlist 与上游 `deepseek-harness`；未修改冻结目标、已接受 ADR 或验收分母。

### 本地验证

| 检查 | 结果 |
| --- | --- |
| `pnpm typecheck` | PASS；8 个私有包构建/类型检查、host/client 与 Auto Review typecheck-only 通过 |
| `pnpm test` | PASS；4/4 组（unit/integration/e2e/runtime）通过，耗时约 331s |
| 新增专项测试 | `production-context-sharing`、`production-ops-ledger`、`production-skills-entry`、`production-command-client`、`production-registry-workspace-lsp` 共 24 项通过（含新增的 aborted signal 与 disposed owner 闭合用例）；合并相关生产专项 62 项通过 |
| `pnpm lint` / `workspace:check` / `imports:check` | PASS；仅 2 条既有 `require-yield` warning；8 个私有包冻结方向有效；427 源文件无新增未解析导入、静态 SSH 泄漏或运行时环 |
| `pnpm resources:check` / `resources:gate -- --static` / `compat:check` | PASS；113 任务 0 error/4 既有 manual applicability warning；静态资源门禁与兼容 allowlist 通过 |
| `pnpm coverage:check` / `pnpm test:coverage` | PASS；4/4 测试组通过，上下文组 statements `86.28%`、global statements `74.94%`；分母 427 个生产文件：420 required / 420 covered、25 zero-hit、7 excluded、0 unaccounted / 0 extra |
| `pnpm test:panel-browser` / `test:remote-tree-browser` | PASS；两个真实 Chromium 浏览器组各 1 组通过，使用更新后的 `distribution/client` 别名解析源码组合面 |
| `node scripts/ci/s65/regression.mjs` | PASS；S6-5 daily-regression：62/62 shared assertions、8/8 runtime obligations 文件、35/35 runtime tests、`certification=false` |
| `pnpm acceptance:check` / `acceptance:migration` / `acceptance:matrix` / `acceptance:evidence` | PASS（evidence 仍为 `NOT_RUN`、0/287、`certification=false`）；287 用例、228 义务、19 目标、1,218 历史映射、29 additions、6,150 展开项保持 |
| `pnpm acceptance:stage-exit --stage S6-6` | PASS（本地登记门禁；41/41 due mappings、1/1 additions、shared 3/3、runtime obligations 5/5（8/8 tests）、`certification=false`；不代表正式关闭） |
| `pnpm build:artifacts` / `check:artifact-parity` / `pack:check` | PASS；415 个打包声明文件、20 个公开导出、557 归一成员；两 tgz 的许可/摘要/公开导出一致 |
| `pnpm licenses:update` / `licenses:check` | PASS；`THIRD_PARTY_LICENSE` 与当前构建图一致 |
| `pnpm check:production-isolation` | PASS；487 个 metafile 模块、两包各 91 个可执行 chunk、19 个批准环境变量、45 个动态入口、0 测试模块 |
| `pnpm smoke:packed:dual` / `smoke:packed:dual:behavior` / `verify:packed:lifecycle` | PASS；两个真实 tgz 的公开导出/独立消费者/升级回滚/卸载重装/损坏中断恢复/残留清理通过 |
| `pnpm verify:all` | PASS；26/26 阶段（docs、acceptance、typecheck、test 4 组、smoke、pack、双制品、生产隔离、packed behavior、lifecycle、Auto Review）耗时 675s；`builds=0/7`、`packs=1/4`、`testGroups=4`、`coverageMerges=0`，最终 tarball SHA-256 `ca0e809a...` |

## 限制与未验证项

- **S6-6 仍为 BLOCKED**：正式认证 0/19 目标、0/559 槽位，`accepted` 登记与正式运行证据未生成；`acceptance:evidence` 为 `NOT_RUN`、0/287；能力注册表仍为 0 SUPPORTED / 55 UNVERIFIED。
- **S6-6A 保留的兼容适配器**：`src/registry.ts` 的 JSON Storage/Authority 实现、上游 `WorkspaceFiles` 执行包装、DSH 原生 Skills provider 适配、`src/instructions.ts` durable replay、`src/remote` 的 remote transport/control plane 与 Windows initiator 状态机继续存在。它们是冻结存储/上游服务/远端协议合同要求的适配边界，不是第二授权源，也不绕过 Registry/Scope；但不等同于把全部根实现替换为 `FeatureComposition` 的 `files`/`remote` 执行实例。
- **真实资源缺失**：没有真实 Desktop 应用、TUI 精确 npm tarball/PTY、精确 DSH `0.2.2-rc.5` 与 29 版本运行时、Linux/Windows 原生文件系统/Authority/SSH 宿主；TUI `SOURCE_MAPPING_UNVERIFIED` 必须保留。
- **未完成同提交 CI**：本轮提交并推送后必须触发 `.github/workflows/ci.yml` 的三平台 `s66` 与 `gate`，以新候选 SHA/Git tree 重新取证；提交前的本地双制品摘要不能作为正式认证证据。

## 后续事项

1. 由维护者在干净候选提交上触发并监控三平台 CI（含 `s66` 真实车道、Node 26、Windows 专项与 `gate`），按实际结果更新证据。
2. 在具备真实 Desktop/TUI/精确 DSH 运行时和 Linux/Windows/SSH 资源的环境执行 19 条认证车道，保留 TUI `SOURCE_MAPPING_UNVERIFIED` 的真实状态。
3. 以真实封存 PASS 证据生成能力注册表并通过六关、正式 `certification:gate` 与阶段退出后，再申请 S6-6 关闭和 Stage 6 复审；在此之前不写入 `accepted`、不合并、不发布。
