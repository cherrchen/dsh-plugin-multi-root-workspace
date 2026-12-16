---
schema: 1
id: ref-implementation-dependencies
type: reference
status: current
lang: zh
date: 2026-12-08
---

# 实现依赖：模块图、安全路径与技术债务

## 范围与适用版本

本文记录插件 `0.1.26`（基线 `develop@22c16446`）的构建面、模块依赖方向、上游耦合、安全关键路径、实际循环与技术债务。适用 DSH 发布为精确 allowlist `0.1.5-rc.2` 至 `0.2.3-alpha.4`。

职责、数据流与边界的规范叙述归[本地多根架构](../architecture/local-workspace.md)与[Registry authority 架构](../architecture/registry-authority-service.md)；本文只补充“谁依赖谁、哪些边不能存在、债务在哪里”，不复制架构正文，也不提出目标架构或 package 拆分。

## 技术参考

### 构建面

| 面 | 产物 | 约束 |
| --- | --- | --- |
| Node ESM host | `lib/*.js` 多入口 + `lib/types/**/*.d.ts` | production packages external，保持 Cordis/service 单例；除显式例外，optional peers 不进入静态图 |
| 独立 Windows runner | `lib/windows-runner.js` | 静态图只许 `node:` 内置；上游 ACL 包从 `--upstream-runner` 动态解析 |
| 浏览器 CJS closure | `lib/client.js` + sourcemap | 除 seeded external words 外全部内联；不得留下相对 import 或 Node 内置 import |
| Auto Review | `auto-review-legacy.js` / `auto-review-current.js` | 每代只加载自己的 bundle；另一代不得进入 host 图 |
| WSL Bridge | `wsl-deployment` / `wsl-bridge` 入口 | guest 运行时；锁定包位置与 helper hash |

`pnpm build` = host 声明 + client 声明 + Auto Review baseline 检查，然后 tsdown 打包。`scripts/clean-lib.mjs` 清理旧顶层 JS/map，保留 `lib/types`。

### 主模块依赖图

实线为运行时依赖；标注 `type` 的反向边在运行时不成立。

```mermaid
flowchart TD
  COMPAT[compat] --> VERSION[compat/dsh-version]
  PROVIDERS[providers] --> FS[fs]
  PROVIDERS --> SANDBOX[sandbox]
  SCOPE[scope] --> ROOTS[roots]
  REGISTRY[registry] --> AUTHORITY[authority]
  REGISTRY --> LEASE[registry-lease]
  REGISTRY --> OPERATION[registry-operation]
  REGISTRY --> SCOPE
  REGISTRY --> REMOTE[remote/plane]
  REGISTRY --> WORKTREES[worktrees]
  FS --> SCOPE
  FS --> OPERATION
  SANDBOX --> SCOPE
  SANDBOX --> DIALECTS[dialects]
  SANDBOX --> WINPROFILE[windows-profile]
  WINPROFILE --> WINCONTRACT[windows-runner-contract]
  WINRUNNER[windows-runner] --> WINCONTRACT
  PROCESS[process-fence] --> SCOPE
  PROCESS --> SANDBOX
  PROCESS --> OPERATION
  COMMAND[command] --> REGISTRY
  COMMAND --> CONTRACT[contract]
  COMMAND --> REMOTE
  INSTRUCTIONS[instructions] --> REGISTRY
  INSTRUCTIONS --> SCOPE
  SKILLS[skills] --> REGISTRY
  SKILLS --> SCOPE
  WORKTREES --> REGISTRY
  REMOTETOOLS[remote/tools] --> REGISTRY
  REMOTETOOLS --> REMOTE
  REMOTE --> REMOTEFILES[remote/files-service]
  CLIENT[client] --> CONTRACT
  CLIENT --> FILESTREE[client/files-tree]
  CLIENT --> PREVIEW[client/file-preview]
  FILESTREE --> PREVIEW
  PREVIEW -. type only .-> FILESTREE
```

### 模块职责与依赖方向

| 模块 | 职责 | 主要依赖 | 被谁依赖 | 上游耦合 |
| --- | --- | --- | --- | --- |
| `src/index.ts` | 公共 barrel；无副作用 carrier | host 公共模块 | 外部消费者/测试 | 必须不急切求值 optional peers |
| `src/compat.ts` | 安装门禁、`MultiRootCompatService` | `compat/dsh-version`、PTY marker、SSH profile | barrel、拓宽行 | 精确包/发布 allowlist、混装判定 |
| `src/compat/` | 结构/版本适配、延迟加载、Windows 原语 | 上游包入口与宿主服务 | 几乎所有行/客户端 | 导出名、方法存在性、包锚点、0.2.x API 差异 |
| `src/providers.ts` | `multiRootProviders` 品牌/冲突门禁 | `ctx.fs`、`ctx.sandbox` | Registry 与拓宽消费方 | Cordis 服务身份；symbol 品牌而非 `instanceof` |
| `src/roots.ts` | canonical 身份、校验、状态 | 上游 `canonicalPath` | scope、registry、dialects、remote、worktrees、skills | 上游 canonical 语义 |
| `src/scope.ts` | 唯一授权源 `multiRootScope` | registry operation、roots、tool/ops adapters | fs、sandbox、process fence、registry、context 消费方 | `sandboxPolicy`、session origin、system prompt/tools |
| `src/registry.ts` | 持久化、变更、准入、authority | authority IPC、lease、storage domain、scope、remote plane | command、skills、worktrees、remote tools、fs、instructions、review | storage-domain API、session/sandbox policy、Cordis |
| `src/registry-operation.ts` | 有序准入 frame、profile 绑定 | scope 类型 | registry、fs、lsp、instructions、skills、process fence | `SandboxExecutionPolicy` |
| `src/registry-lease*` | store-wide owner 选举 | 原生 flock / Win32 `koffi` | registry | `node-addon-system/flock`、宿主 `koffi` |
| `src/authority/` | 认证 IPC、有界 RPC、恢复 | Koffi、worktree schema | registry、remote protocol | OS socket/pipe 凭据与 Windows token API |
| `src/fs.ts` | `ctx.fs`；拓宽 mutation fence | `LocalFileSystem`、scope、admission | host 文件工具/消费方 | 子类化与方法形状漂移 |
| `src/sandbox.ts` | `ctx.sandbox`；拓宽/限制 profile | `LocalSandboxProvider`、dialects、scope | shell/PTC/PTY 经宿主、process fence | 上游 `confine` 结果与 metadata |
| `src/dialects.ts` | 识别/克隆内核 profile argv | roots、Windows contract | sandbox | Seatbelt/bwrap/Landlock/ACL argv 形状 |
| `src/process-fence.ts` | Full-access shell/PTC/PTY fence | scope、sandbox、operation frame | host 执行服务 | 公共 subprocess/shell/PTC/PTY 入口 |
| `src/windows-*`、`compat/windows-*` | ACL runner、ambient deny-token | Node builtins、上游 ACL 动态 | sandbox/process fence、SSH personal store | `AclSandbox`、Win32 API、capability SID |
| `src/instructions.ts` | 附加根指令 provider | registry admission、scope、上游 instruction 包 | Auto Review/context 消费方 | `agent-instructions`、session events、工具活动 |
| `src/lsp.ts` | 附加根 LSP 路由 | scope、registry read admission、routing | host LSP 消费方 | `dsh-lsp` workspace surface |
| `src/workspace-files.ts`、`files-search.ts` | 附加根 Files 路由/搜索 | registry、scope、workspace routing | command/client 本地 provider | `workspaceFiles` 方法与 watch 语义 |
| `src/skills.ts`、`src/skills/` | `multiRootSkills` catalog/routing/invocation | registry read admission、scope、原生 Skills/fs | command/client Skills 面 | `dsh-skill`、`dsh-skill-filesystem`、agent hooks |
| `src/worktrees.ts`、`src/worktrees/` | `multiRootWorktrees` 建议、提示、sidecar | registry、roots、安全 Git/native I/O | command、client prompt、authority RPC | 文件系统身份、Git 元数据、watcher 行为 |
| `src/command.ts`、`contract.ts` | 操作命令与面板 RPC 边缘 | registry 与所有可选 feature endpoint | client 与文本 UI | Connection RPC、sessions、可选服务 |
| `src/remote/` | 远端控制面、工具、传输、Files | registry admission、manifest、SSH、authority transport | remote row、command RPC、client | 四个 optional SSH peer、Helper v3、SFTP v3 |
| `src/remote/broker/` | 历史 team/hardened broker | broker protocol/server | 无生产 row；pack 排除 | 历史 custody |
| `src/remote/initiator/` | Windows OpenSSH/WSL/POSIX 发起端 | SSH package loader、personal store、部署记录 | remote tools/plane | 宿主 SSH 工件身份与 WSL 代次布局 |
| `src/client/` | 浏览器组合与 UI | RPC 契约、React、客户端服务 | 浏览器模块 loader | slot/service/export 跨版本漂移 |
| `src/client/files-tree/` | Fork 树、provider、搜索、菜单 | 契约、client store/primitives、preview port | RootSwitcher、preview Folder | 上游 Files Factory/DOM/layout 漂移 |
| `src/client/file-preview/` | opaque resource 路由与只读 Viewer | Files 契约/树、RPC client | client 入口、SSH provider | 文档预览/resource/sidebar-right seats |
| `src/client/open-in-app/` | Fork 目录打开控件 | 上游 namespace/routes 与 primitives 探测 | Files header | glyph/route/control API 漂移 |
| `src/auto-review/` | 可选 reviewer fork 与基线 loader | review context、compat contract、上游包 | 可选 disabled row | 冻结 reviewer 源码与 Cordis root API |
| `src/review-context.ts` | 只读 review context/指纹 | registry、scope、instructions、fs | Auto Review forks | agent/session/working-directory 契约 |

### 私有包依赖（S6-1/S6-2）

S6-0 建立八个私有包 `packages/{domain,application,authority,execution,features,adapters,hosts,distribution}`，依赖方向固定为 `distribution → {hosts, features, adapters, execution, authority} → application → domain`；分包清单、export 集合、允许的内部依赖与外部依赖由 `workspace-boundaries.json` 与 `scripts/check-workspace.mjs` 校验。

- `domain` 无运行时依赖；`application` 只依赖 `domain`。S6-1 的域与用例实现见[领域与应用核心](../architecture/domain-application-core.md)。
- `authority` 只依赖 `application`、`domain` 与 Node 内置模块；导出 `./owner`、`./follower`。S6-2 实现见 [Authority 与存储](../architecture/authority-storage.md)。
- `adapters` 允许依赖 `application`、`domain` 与 Node 内置，导出 `./sqlite`、`./platform`、`./ipc`、`./dsh`、`./git`、`./ssh`。其中 `./sqlite`、`./platform`、`./ipc` 为 S6-2 实现。`platform/` 使用内核 `flock` 与平台文件系统证据，因此 `workspace-boundaries.json` 的 adapters `externalDependencies` 精确声明根包已 pin 的 `@deepseek-ai/node-addon-system`（`0.1.2`），`check-workspace` 同时校验其与根 `package.json` 的版本一致；这是有限依赖对齐，不新增外部依赖、公共 exports 或发布面。Koffi 仍由宿主提供并在 `ipc/koffi.ts` 惰性加载，不进入包依赖。
- `distribution` 是唯一组合根，`bootstrap/` 为 S6-2 入口；S6-0 的空边界环境分类曾为 `universal`，S6-2 组合根实际引入 node-only 的 adapters/authority 后修正为 `node`，`client` 保留给 S6-4/S6-6 的浏览器入口并按环境为界拆分。`execution`、`features`、`hosts` 在 S6-2 仍为空边界。

### 依赖方向规则

- **Registry 是排序点。** 变更按主根串行；authority 是 store-wide；owner/follower 都经同一准入。
- **Scope 是唯一授权发布点。** `setAdditionalRoots()` 只由 Registry 调用；`setRegistryAuthority()` 只发布 `available`/`unavailable`，不改根表。
- **执行消费者只读 scope。** fs、sandbox、process fence、LSP、instructions、Skills、workspace-files 不自行判断根。
- **兼容层不反向拥有业务。** `src/compat/` 只适配上游形状；业务决策留在对应 service。
- **客户端不导入 host 实现。** 浏览器只使用浏览器安全契约与 RPC；transport/storage/native 代码不得进入 client 运行时图。
- **Barrel 的可加载性按构建面约束。** Host barrel `src/index.ts` 可以静态导出 core host 模块，包括 `registry.ts` → `remote/plane.ts` 这条真实依赖；它**不得**静态拉入 `SSH_PEER_PACKAGES` 中的包（当前四个）。`client/**`、`auto-review/**` 与独立 Windows runner 是分离构建面，不由 host barrel 导入。`dsh-llm`、`dsh-skill-filesystem`、`dsh-agent-instructions` 在最小组合的 host barrel / instructions / Skills 行必须延迟；Auto Review 的两个 bundle 是 opt-in、独立加载的产物，允许并确实静态 value-import `dsh-llm`。

### 实际循环与禁止图

**运行时循环：两个已知源码级环，门禁防止新增。** 先前“运行时循环：无”的人工结论不成立；`scripts/check-import-graph.mjs`（测试入口 `tests/import-graph.spec.ts`）按静态 value import 构图，测得：

- `src/client/ssh-panel.tsx → src/client/wizard/add-binding.tsx → src/client/wizard/add-connection.tsx → src/client/wizard/add-remote.tsx → src/client/ssh-panel.tsx`：组件之间相互引用 `CredentialsPanel` / `WizardPathBrowser`；浏览器面板单测与端到端通过，未观察到初始化失败，但这是真实 ESM 环。
- `src/remote/initiator/windows-openssh-runtime.ts ↔ src/remote/personal/windows-credentials.ts`：运行时与 Windows 凭据存储相互 value import；只在 Windows 发起端路径加载。

两个环是引入门禁时的特征化基线，不是批准。门禁对 `KNOWN_RUNTIME_CYCLES` 之外的任何新环失败；移除一个环时必须同时更新该列表。它们属于维护性风险，不是已观察到的功能缺陷；修复需要单独的重构授权。

**实际类型级 SCC（3 个）：**

- `src/client/files-tree/adapter.tsx` 以 `import type` 导入 `../file-preview/install.tsx` 的 `RemotePreviewIntegration`；`install.tsx` 运行时导入 `adapter.tsx` 的 `createFilesTreeSurface`，反向的 install 边被擦除。运行时方向是 `file-preview/install → files-tree/adapter → file-preview/open-port`。
- `src/compat/ops-tools.ts ↔ src/scope.ts`：仅类型导入，运行时由 `scope.ts` 单向依赖 operation/ops helpers。
- `src/registry.ts ↔ src/remote/plane.ts ↔ src/remote/tools-registration.ts ↔ remote initiator 模块`：Registry 以 type 导入 remote 的视图/工厂类型，remote 运行时依赖 Registry 服务。

这些 SCC 的边在编译后擦除；`scripts/check-import-graph.mjs` 把它们与运行时环分开报告。

**依赖图门禁：**

- `node scripts/check-import-graph.mjs`（`tests/import-graph.spec.ts`）：相对导入必须解析；只允许上列已知运行时环；Host barrel 静态图不得出现 optional peer（按包名或其 `/` 子路径匹配）；独立 Windows runner 静态图只许 Node builtin，浏览器入口禁止任何 Node builtin（两者均以 `node:module.isBuiltin()` 判定，裸名与 `node:` 等价）。
- `pnpm pack:check` 在打包产物上复查静态 SSH 与 optional peer 隔离，并跟随每个 `lib/*.js` 的 chunk 图。

**禁止进入 packed 静态图的包（按构建面）：**

- Host 面的 `@deepseek-ai/dsh-ssh`、`dsh-fs-ssh`、`dsh-sandbox-ssh`、`dsh-subprocess-ssh`：所有 packed host `lib/*.js` 都禁止静态 import/re-export；只能延迟、宿主锚定加载。唯一例外是单独的 WSL Bridge 构建面（`src/remote/initiator/wsl-bridge-*`，`tsdown.config.ts` 的 `alwaysBundle` 把 `@deepseek-ai/dsh-ssh/protocol` 内联进 `wsl-bridge.js`），它不进入 host barrel 图。
- 最小组合的 host barrel / instructions / Skills 行不得静态拉入 `@deepseek-ai/dsh-llm`、`dsh-skill-filesystem`、`dsh-agent-instructions`。这是最小组合可加载性的约束，不是对所有产物的禁令：Auto Review 的 `auto-review-current.js` / `auto-review-legacy.js` 有静态 `dsh-llm` value import，但只在对应 opt-in Loader 行启用时加载。
- Windows native 依赖与独立 runner import：`lib/windows-runner.js` 静态图只许 `node:`。
- 浏览器 bundle 只允许 seeded words：`react`、`react/jsx-runtime`、`react-dom`、`@deepseek-ai/cordis`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-primitives`。

### 动态导入清单

按设计动态加载：

- Win32 authority transport：`src/authority/native.ts`。
- Win32 lease：`src/registry-lease.ts`。
- POSIX remote initiator：`src/remote/tools.ts`。
- Optional storage/instructions/skills/LLM/session peers：`src/compat/{authority-storage,agent-instructions,skills,skill-content,llm-message}.ts`。
- Host SSH protocol/artifacts：`src/compat/ssh-packages.ts`。
- 单一 Auto Review baseline：`src/auto-review/entry.ts`。
- 上游 Windows ACL 包：`src/windows-runner.ts`。

### 安全关键路径

**Scope → fs/sandbox/dialect：**

1. Session 身份来自 session origin；`sandboxPolicy` 提供 mode/effective workspace facts。
2. Registry 经 `setAdditionalRoots`/`setRegistryAuthority` 发布校验后的根与 authority 状态。
3. `MultiRootScopeService.project` 计算有效可写根、显式拒绝根、工具上限效果、`protectedHome` 与失权回退。
4. `fs.ts` 准入 mutation，并同时检查 source/destination target。
5. `sandbox.ts` 在 dispatch 时快照 scope，先向上游 `confine` 要原生 profile，再克隆/拓宽 argv。
6. `dialects.ts` 对未知 profile 拼写 fail closed，不静默退回单根。
7. `process-fence.ts` 覆盖 `danger-full-access` 下上游执行器绕过 `confine` 的路径。

**关键事实：只读根是写限制，不是读隔离。** `review-context.ts` 在 review 快照中明确记录 `readConfinement: false`；`scope.ts` 本身只以 `writableRoots` / `deniedRoots` 表达写限制，不提供读隔离字段。

**Registry → admission → process fence：**

- `registry.ts` 是排序点；mutation 按 primary key 串行，ownership 是 store-wide。
- `registry-operation.ts` 冻结 scope，并在回调 settle 时让 admission 过期；异步后代不能复用过期 profile。
- `scope.ts` 进一步把 minted profile 绑定到当前 publication generation。
- `process-fence.ts` 只 prepend 与当前 active operation/proof 精确匹配的 profile。
- `authority/protocol.ts` 在内核传输层认证、限制帧/待处理请求、校验 epoch、对 mutation request id 去重。
- 无法证明 ownership 时，Registry 发布空 scope + `authority:'unavailable'`；Full-access 变为主根可写，而不是 ambient。

**远端准入：**

- `remote/plane.ts` 拥有独立 remote grant 域与 remote-2 endpoint。
- `registry.ts` 解析 live Session、收窄 read-only/tool-capped 请求、把 follower admission 转给 owner、验证 epoch/digest、让冻结 remote handle 过期。
- `remote/records.ts` 故意不含 `access`/`mode`；远端 grant 从不是本地根。
- 传输使用的本地 endpoint 必须经 `admittedLocalRecord`；远端 endpoint 必须匹配当前 manifest/binding/environment 身份。

**预览与 Files：**

- `remote/files-service.ts` 在 listing I/O 前要求 `directoryListing:'stable-path'`。
- Preview 独立要求 `filePreview:'stable-path'`、`read`、live preview transport gate 与 eligible manager。
- 授权是 live epoch、grant incarnation、binding digest、environment digest 的哈希；网络工作前后都检查。
- 每次 read 使用一个自有 SFTP channel，执行 lstat/canonical/FSTAT/read/close/final-admission。
- `compat/remote-file-preview.ts` 直接从 `SUPPORTED_SSH_RELEASES` 派生预览资格，没有第二张版本表。
- SFTP v3 缺少 inode/fd-bound/ABA 保护；`stable-path` 明确是部署断言，不是运行时证明。

**Windows runner：**

- `windows-profile.ts` 识别上游 `[node, runner, ...flags]`；网络/设备根与不可表达的 deny 减法 fail closed。
- `windows-runner.ts` 作为独立进程运行，从 `--upstream-runner` 自引用解析上游 ACL 包，而不是从插件安装目录。
- 根在 ACL 初始化前后都做 canonical 检查。
- `windows-runner-contract.ts` 与其静态图必须保持 node-builtin-only；`scripts/check-pack.mjs` 在 packed bytes 上强制。

**Auto Review fork：**

- 独立 release contract，比普通支持更窄。
- Legacy baseline：`dsh-v0.2.1-rc.2`，commit `687f282e...`。
- Current baseline：原 `dsh-v0.2.2-alpha.3`，commit `05b1cae8...`；重新冻结的 `dsh-v0.2.3-alpha.3`，commit `841f76d3...`。
- Compile pins：legacy `0.2.1-rc.5`；current `0.2.3-alpha.4`。
- `entry.ts` 只动态加载选中代次，另一代导入不进入 host 图。
- Fork 注入 `multiRootReviewContext`；review context 提供约束，从不授予权威。
- Current baseline 用 `compat/cordis-root.ts` 桥接 4.1 `ctx.root` 与 4.2 `Context.root`。
- 官方 risk policy、identity/role 函数、decision protocol 与 owner teardown 由 differential checks 保护。

### 技术债务

1. **Registry 是多职责巨型模块。** `src/registry.ts` 3,369 行，混合本地持久化、authority recovery、IPC、admission、worktree sidecar、remote ownership、Windows initiator 与公共视图，直接同时导入本地与远端子系统。
2. **Command/RPC dispatcher 集中大多数可选表面。** `src/command.ts` 1,471 行，导入 SSH、个人凭据/操作、远端 Files、worktrees、profile isolation、Skills 与 session 兼容，使“用户边缘”成为宽集成枢纽。
3. **兼容行为分散在 50+ 适配器。** `src/compat/` 用导出名、方法存在性、DOM 形状、包锚点与运行时服务读取处理版本差异；`files-tree/FORK.md` 记录大量 shim/fallback。
4. **Fork 维护量大且刻意冻结。** Files tree、open-in-app、Auto Review 各有冻结基线、CSS/selector/locale shim 或 patch-replaced 上游行。
5. **大型 legacy 客户端模块。** `styles.ts` 约 103 KB；`WorkspaceFoldersAction.tsx` 约 64 KB；`RootSwitcher.tsx` 约 44 KB；`WorktreePrompt.tsx` 约 39 KB；`ssh-panel.tsx` 约 82 KB。Forked CSS 被复制进中心 stylesheet，并由 DOM/layout 测试钉住。
6. **历史 broker 代码仍在但不发布。** `src/remote/broker/` 与其 live 测试保留，`scripts/check-pack.mjs` 与 `package.json.files` 显式排除 broker 工件。
7. **审阅 API 的 deprecated 用法是刻意的。** 当前/legacy fork 抑制 deprecated 警告，因为尚无 projection/paged reader。
8. **已知上游语义缺口被本地补偿逻辑编码。**
   - 上游 Files 历史上缺少 workspace confinement；`workspace-files.ts` 增加路由与 withheld 根检查。
   - 上游指令发现只走 session cwd；`instructions.ts` 补附加根发现。
   - 上游 Full-access 执行器绕过 `confine`；`process-fence.ts` 包装公共入口。
   - 上游 Files 根不能重定向；客户端树被 fork。
9. **已知平台限制。** Windows 网络/设备根不能 confine；ACL 受限 token 不能表达任意子树减法；SFTP v3 不能防御所有 ABA/symlink/hardlink 交换；远端预览只读且无 edit/watch/diff/LSP/open-in-app；Auto Review 无法无损分区所有混合 native frame，遇到陈旧附加根内容会拒绝并要求刷新基线；`/workspace-folders` 文本仅英文，因为 host command handler 无 locale。
10. **没有字面 TODO/FIXME/HACK。** 债务表达在 provenance 文档、intentional delta 段、兼容注释、deprecated 抑制、冻结 fork 与文档化限制中，而不是常规标记。

## 来源与验证

- 构建：`tsdown.config.ts`、`tsconfig.json`、`tsconfig.host.json`、`tsconfig.client.json`、`package.json`、`scripts/build.mjs`、`scripts/build-declarations.mjs`、`scripts/build-bundle.mjs`、`scripts/assemble-declarations.mjs`、`scripts/verify-declarations.mjs`、`scripts/clean-lib.mjs`、`scripts/check-pack.mjs`、`scripts/check-packed-types.mjs`、`scripts/lib/static-ssh-imports.mjs`。
- 运行时行图：`cordis.patch.yml`、`tests/patch.spec.ts`。
- 安全路径：`src/scope.ts`、`src/registry-operation.ts`、`src/registry.ts`、`src/fs.ts`、`src/sandbox.ts`、`src/dialects.ts`、`src/process-fence.ts`、`src/authority/**`、`src/remote/files-service.ts`、`src/windows-runner.ts`、`src/auto-review/**`。
- 测试入口：`tests/optional-peers.spec.ts`、`tests/client-bundle.spec.ts`、`tests/static-ssh-imports.spec.ts`、`tests/registry-operation.spec.ts`、`tests/shared-registry.spec.ts`、`tests/fs-parity.spec.ts`、`tests/sandbox-multi-root.spec.ts`、`tests/process-fence.spec.ts`、`tests/remote-files-service.spec.ts`、`tests/windows-native.e2e.ts`、`tests/auto-review/**`。

本阶段只做静态依赖与源码核对；没有运行构建、打包、模块图工具或测试。

## 限制

- 依赖图是主要模块级近似，不列出每个类型导入或测试文件。
- 行号与文件规模随代码演进漂移；以符号与路径为准。
- “无运行时循环”基于当前源码导入检查，不是打包产物的完整 ESM 图证明。
- 技术债务清单不是重构计划；目标架构与 package 边界留给后续阶段。
- 测试入口存在不等于已执行；没有平台、live SSH 或 packed artifact 证据。
