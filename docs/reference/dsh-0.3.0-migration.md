# DSH 0.3.0 接口与安全契约审查

2026-12-14 对上游发布 tag 做只读源码对照；发布包行为另由本仓库测试、隔离安装与真实 Host 证据验证，执行状态只记[路线账本](../plans/active/2026-09-12-multi-root-workspace.md)。不修改上游 checkout，也不深导入其内部源码。

| tag | commit | 发布提交 | npm dist-tag |
|---|---|---|---|
| `dsh-v0.3.0-alpha.1` | `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90` | `8d5a8f0d76` | `alpha` |
| `dsh-v0.3.0-rc.1` | `bb6cdc38265d7e445b9ae6e18ff025cc918a9b87` | `b0b57bb6ac` | `next` / `latest` |
| `dsh-v0.3.0-rc.2` | `3c8592f5417a5cb74e52832ac656260f3a3b58ee` | `694d792285` | `next` / `latest` |
| `dsh-v0.3.0-rc.3` | `181d6850adc0aee018af2e4d66def7f42f23e3be` | `1f07cdf5ed` | `next` / `latest` |
| `dsh-v0.3.0-rc.4` | `22a53e17f6b4c38096bfa655da76c46f2f9887b3` | `8039a8d2a7` | `next` / `latest` |
| `dsh-v0.3.0-rc.5` | `42235f1263a2e7bd2e07617d27f498dcbb77a261` | `70e4c2ebb9` | `next` / `latest` |

## 发布边界

两个 tag 都是 `0.2.3-alpha.4`（`da0d984253`）的后代：`alpha.1` 之间合入 744 个提交，`alpha.1` 到 `rc.1` 只有 21 个提交，且后者是 CUA 动画 / 侧边会话 / app-cast 与 vendor 版本行，**没有改动本插件消费的任何服务端接缝**。两个发布都在 2026-12-11 / 12 发布到 npm；空目录安装后 `dsh --version` 分别输出 `0.3.0-alpha.1` 与 `0.3.0-rc.1`（`0.2.3-alpha.1` 发布不可启动的教训不再成立），因此两个都进入支持合同。

对插件消费的包，`alpha.1` 与 `rc.1` 的 `src` 树**逐字节相同**，唯一例外是 `dsh-client-ui-primitives` 的 `HoverCard.tsx`（插件未使用，纯增量）。因此**同一份适配代码同时覆盖两版**，两者只作为两条精确发布各占一行 allowlist。

## 逐树核对（`git rev-parse <tag>:<path>/src`）

`0.2.3-alpha.4` → `0.3.0-alpha.1` = `0.3.0-rc.1`：

| 包 | 0.2.3-alpha.4 | 0.3.0-alpha.1 / rc.1 |
|---|---|---|
| `dsh-fs` | `8e6e4088` | `1412cd37` |
| `dsh-sandbox` | `a6f6b8c6` | `d2459612` |
| `dsh-sandbox-local` | `db8cdefd` | `6b21b823` |
| `dsh-sandbox-policy` | `c1fc6b14` | `3469e265` |
| `dsh-tools` | `c91fed36` | `cdc82713` |
| `dsh-tool-registry-ptc` | `fccb246b` | `a15fb699` |
| `dsh-agent` | `dea13b5d` | `1dd672cf` |
| `dsh-agent-loop` | `1df35e7d` | `8d6586ff` |
| `dsh-session` | `68b48d83` | `91218e96` |
| `dsh-session-projection` | `c85c1c3c` | `52ba6b01` |
| `dsh-session-data` | `3ec8a0c4` | `3e871dbe` |
| `dsh-session-store` | `9078603c` | `b0e937e0` |
| `dsh-api-workspace-files` | `f843ba0c` | `84bd8b7f` |
| `dsh-skill` | `2c9068b0` | `b026918f` |
| `dsh-skill-filesystem` | `5b3b937d` | `bdb8f2e9` |
| `dsh-settings` | `b636e51c` | `fd893b71` |
| `dsh-system-prompt` | `9c846884` | `3e80427a` |
| `dsh-agent-instructions` | `6c7bf1e8` | `7771128a` |
| `dsh-session-query` | `00398fd1` | `1a4758a0` |
| `dsh-api-session-controller` | `cccb7ba5` | `0db57ca9` |
| `dsh-working-directory` | `d8497b70` | `4ff944ea` |
| `dsh-util-values` | `408a56e0` | `c47c702c` |
| `dsh-ssh` | `ac4b2a23` | `610547d0` |
| `dsh-sandbox-ssh` | `ca2401aa` | `b13527e3` |
| `dsh-client-connection` | `23cf791d` | `23cf791d`（未变） |
| `dsh-client-ui-primitives` | `5422f216` | `57902256`（alpha.1）/ `f3ad56ac`（rc.1） |
| `dsh-client-ui-sidebar-files` | `4511635c` | `4511635c`（未变） |
| `dsh-client-ui-open-in-app` | `50d898ce` | `50d898ce`（未变） |
| `dsh-host-open-in-app` | `c2af406f` | `c2af406f`（未变） |
| `dsh-app-boot` | `262bfb58` | `262bfb58`（未变） |
| `dsh-experimental-auto-review` | `1975d8c6` | `1975d8c6`（未变） |

`dsh-fs-ssh`、`dsh-subprocess-ssh` 的 `src` 树在两个 tag 间也逐字节不变。上游官方在 `docs/upgrade-guide/v0.2.3-alpha.4/` 下新增了 21 篇升级指南，其中与本插件相关的五篇是 `exec-host-rename`、`session-state-map`、`session-projection-publication`、`session-data-service-binding` 与 `working-directory-context-plugin`。

## 接口差异逐项分类

| 接缝 / 上游源码 | 变化 | 分类与插件处理 |
|---|---|---|
| `dsh-tools` `src/contracts.ts`、`pipeline.ts`、`index.ts` | 执行目标从 "environment" 全量改名为 "host"：`ToolExecution.environment` → `host`、`ToolCallParent.environment` → `host`、`ToolDefinition.environment`/`resolveEnvironment` → `host`/`resolveHost`、`ctx.tools.setEnvironments` → `setHosts`、`ENVIRONMENT_*` 错误码与 `*Environment*Error` 类 → `HOST_*` / `*Host*Error`。 | **运行时适配（安全，P0）**：`src/compat/tool-context.ts` 原先只探测 `'environment' in exec`；在 0.3.0 上该字段不存在，探针恒假，`tools/execute` 与 `tools.guard` 对非本地派发的 fail-closed 拒绝会静默失效（fail-open），而编译与既有测试都不会报警。现在同时接受 `host` 与 `environment`（含 `parent` 的继承目标），两代字段都拒绝；回归测试覆盖两种拼写的 dispatch、真实 pipeline 与非本地 parent 目标。`tests/tool-access.spec.ts` 的 `skipIf` 探针也改为 `HostUnsupportedError` / `EnvironmentUnsupportedError` 双探测，避免新版上整条用例静默跳过。 |
| `dsh-session-projection`、`dsh-session-data`、`dsh-session-store` | Session 状态注册迁入 `ctx.sessionData`：注册表 `inject = ['sessionData']`，`checkpoint()`/`restore`/`ProjectionCheckpoint*` 删除，`ProjectionSnapshot` 新增 `meta`（含 `stateVersion`）/ `error`；`ArraySessionData` / `ReadonlyArraySessionData` 构造器增加第二个 `sessionData` 参数；Store 的三个内核状态也注册到 `sessionData`。 | **运行时适配（P1）**：`src/compat/session-directory.ts` 的 `workingDirectoryStateVersion` 改为三代表面结构探测（先 `getProjections`、再 `getProjectionsFromCache` 的 `meta.workingDirectory.stateVersion`，最后旧 `checkpoint()`），仍只认 `1`/`3`；Host 不提供任何读面时退化为链尾比较而不是抛错。`scripts/lib/session-fixture.mjs` 用 `ReadonlyArraySessionData.length` 探测代际（派生类 `ArraySessionData.length` 为 0），新版经调用方 `Context`/`sessions` 服务绑定数据；测试栈统一在投影注册表之前挂 `MemorySessionDataService`。 |
| `dsh-session-projection` 注入链 | `SystemPrompt`、`SandboxPolicyService` 都 inject `sessionProjections`；投影注册表不激活时 `systemPrompt` → `tools`、`sandboxPolicy` → `fs` 整条链都不激活。 | **测试夹具适配**：`mountRegistryStack` 与 `mountSessionProjections` 先在栈根挂 `sessionData` provider；所有直接 mount 投影的规格改为经同一入口，否则出现 `ctx.tools`/`ctx.fs` 为 undefined 的级联失败。 |
| `src/remote/ssh-environment.ts` 自建 Context | 该隔离栈 mount `SessionProjectionRegistry` + `SandboxPolicyService` + 四个 SSH 包；0.3.0 起前者需要 `sessionData`，缺失时整栈不激活，`dsh-fs-ssh` 需要的 `sandboxPolicy` 缺失，SSH remote 打不开。 | **运行时适配（P1）**：在挂载前动态装载 `@deepseek-ai/dsh-session-data-persisted` 的 `PersistedSessionDataService`（与上游 `dsh-ssh` helper 同款：没有 persistence 后端时数据留在内存，足够本隔离栈使用）。provider 的安装归属与代际判定集中在 `src/compat/session-data.ts`，且都是结构式的：同发布安装检查只认宿主自身 `dsh-base` manifest 声明该包（旧宿主虚拟存储里由新 SSH 包 peer 残留的副本不满足）；代际探测看模块能否 import、其 `PersistedSessionDataService` 原型是否继承宿主自身的 `SessionDataService`，不比较版本字符串——残留副本 import 旧 `dsh-session` 缺新导出，按旧代际跳过；旧版发布没有该包同样是旧代际、行为不变；该包**刻意不进** `CORE_PACKAGES`/`OPTIONAL_CORE_PACKAGES`：它只存在于 0.3.0 起，且旧宿主上 0.3.0-only 的 SSH 包 peer 依赖会在 `.pnpm` 里留下它的副本，纳入核心包集合会让统一安装被误判为 mixed；运行时经 `@deepseek-ai/dsh` 宿主锚点用 `createRequire` 解析（不声明 peer：其精确版本并集包含该包尚未发布的旧宿主，声明为 peer 会让旧宿主安装出混版副本）。 |
| `dsh-agent-loop` | 声明式 `agents` 配置被删除（含 `agents: []`）：不认识该键的 profile 在加载时校验失败；`createAgent/resume` 改私有，改用 `ctx.agents`；`configuredAgentIdentities` 移除。 | **测试/脚本适配**：插件运行时不调用 agentLoop；只有手工 OPS 探针 `scripts/verify-ops-activity.mjs` 传了 `{ agents: [], maxParallelToolCalls: 3 }`，改为只传 `maxParallelToolCalls`（对旧版同样合法）。 |
| `dsh-sandbox`、`dsh-sandbox-local` | 新增非抽象 `SandboxProvider.describe()`、`SANDBOX_RUNNERS`/`SandboxBackendDescription`；`EscalationEnvironment` → `EscalationHost`、`EscalationRequest.environment` → `host`。 | **无影响**：`MultiRootSandboxProvider extends LocalSandboxProvider` 自动继承 `describe()`；插件只在已拒绝非本地派发后匹配 `escalate sandbox to danger-full-access: ` 前缀，本地 reason 文案不变。 |
| `dsh-sandbox-policy` | 新增模型可见的 `contextPolicy()`（仅在 `toolExecHosts.allowHostSwitch === false` 时把文本根的 workspaceRoot 换成 host cwd）；`resolve()` 本身不变。 | **无影响**：ADR-0012 的 origin/有效目录分离继续以 `session.header.cwd` 为准，默认组合不挂 `tool-exec-host`。 |
| `dsh-fs`、`dsh-storage-json`、`dsh-error` | `HarnessError` 改从 `dsh-error` 导入；single-layout 序列化改 compact，`parseRecord` 仍接受缩进。 | **无影响**：插件不 import HarnessError；两个 storage domain 都走默认 single layout 且只写不读旧格式，compact 向后兼容。 |
| `dsh-agent-instructions`、`dsh-skill`、`dsh-skill-filesystem`、`dsh-working-directory` | 内部 environment→exec-host 改名（`ctx.execHosts`/`ExecHostFiles`/`workingDirectory.host()`、新 `snapshot.ts`）；`renderAgentInstructions`、`discoverBaselineInstructionFiles` 名称与签名不变；`WorkingDirectory` 的 "Current working directory" 行移到新包 `@deepseek-ai/dsh-working-directory-context`；`SessionHeader.origin` 增 `'rewind'`。 | **无产品代码适配**：插件的指令发现/渲染走公开导出与绝对路径 displayPath；Skills provider 构造签名不变（delegate 假 ctx 的 `inject` 仍足以保持 `execHosts` 注入挂起）；插件只查 `origin === 'subagent'`。`dsh-base` 自动为新包加行，插件 patch 行 id 不变。测试夹具需要 `workingDirectory.host()` 的双拼写桩。 |
| 客户端 | 被 fork 的 `ui-sidebar-files`/`ui-open-in-app`/`host-open-in-app`/`ui-workspace` `src` 树逐字节不变；`client-connection` 不变；`ui-primitives` 只增 DropZone/HoverCard/图标/Markdown 等 additive 变更；React 19.3.1 / TypeScript ^6.0.3 不变；`client-ui-environment` 改名 `client-ui-exec-host`、`client-ui-rewind` 移除。 | **无需重放 fork patch**，只做回归（client 套件、面板浏览器）。插件对旧 environment/exec-host 包名、`rewind` 零引用。 |
| `@deepseek-ai/dsh-experimental-auto-review` | `src` 树逐字节不变（`1975d8c6`）；`0.3.0` 的改名与迁移都不在该包内。 | **联合合同扩展**：两个发布并入当前冻结代际，联合集 14 → 16，编译 pin 前移到 `0.3.0-rc.1`；不新增冻结代际、不改 `fork.patch`。 |
| `dsh-ssh`、`dsh-sandbox-ssh` | helper 进程挂载 `PersistedSessionDataService` 并在回包里多带 `backend`；`SshSandboxProvider` 新增 `describe()` 并把 `factsSchema` 改为 strict + `backend`。`dsh-fs-ssh`/`dsh-subprocess-ssh` `src` 不变。 | **SSH 地板扩展**：插件从同一发布部署 helper、自身 remote 协议不消费 `backend`，因此在两版上跑独立验收（见账本）后把 `SUPPORTED_SSH_RELEASES` 扩到两版。混装 helper 会被 strict schema 拒绝，属既有的 tree/hash 校验范围。 |
| `packages/bundle/base/cordis.patch.yml` | 新增 `working-directory-context` 行；`agent-loop` 去掉 `config.agents`；telemetry/account 微调。 | **无适配**：插件 patch 只 disable `fs-sandbox`/`sandbox` 并插入自己的行，不引用这些 id。 |

## 环境要求变化

root `engines` 与 `0.2.3` 线一致（`^24.22.3 || >=26.13.1`），CI 的 0.3.0 车道继续走 Node `24.22.3`。vendor 从 alpha 转正式：cordis `4.2.0`、schemastery `3.20.0`、loader `1.2.0`。插件的 cordis/schemastery peer 稳定范围本就覆盖正式版；`0.3.0-alpha.1` 用的是 `4.2.0-alpha.4` / `3.20.0-alpha.4`，预发布不落入稳定范围，因此两个 peer 范围各追加这一条拼写。`pnpm-workspace.yaml` 的 release-age 条目由升级脚本整体重指到 `0.3.0-rc.1`。

## 提升步骤（本分支已执行）

1. `src/compat/auto-review-contract.ts` 先加两个发布与 rc.1 编译 pin（升级脚本按合同决定安装哪些 Auto Review 开发包）；`src/compat/dsh-version.ts` 允许列表追加两版，SSH 地板同步追加。
2. `node scripts/upgrade-dsh.mjs 0.3.0-rc.1` 重指 devDependencies / release-age / 生态 pin；`pnpm install --config.minimumReleaseAge=0`；全部 DSH peer 列表改为 31 个精确版本，cordis/schemastery peer 各补 alpha.4 拼写。
3. P0 安全适配：`tool-context` 双拼写探针与回归测试；修正 `tool-access` 的 `skipIf` 死探针。
4. 投影迁移适配：`session-directory` 三代表面探针、`session-fixture` 代际构造、测试栈 sessionData provider、SSH 隔离 Context 的 provider。
5. Auto Review 联合集 16、编译 pin `0.3.0-rc.1`、冻结源码与 `fork.patch` 不动。
6. SSH 两版独立验收后扩地板到 10 个发布（证据见路线账本）。
7. OPS 维持 `0.2.*` 限定；0.3.0 上 OPS 行为用例按 `opsCompatibilityRelease` 门禁跳过。
8. 更新八语言 README、`AGENTS.md` 兼容契约段、双语兼容笔记、ADR-0012/ADR-0040 修订、路线账本与本文。

## 安静陷阱（开发树）

- **只认旧拼写就是 fail-open**：`exec.host` 改名没有任何编译错误；凡是按字段名探测 `ToolExecution` 的代码都必须双拼写，否则安全边界静默消失。
- **投影链是整条注入链**：0.3.0 起 `SessionProjectionRegistry` 需要 `sessionData`，而 `systemPrompt`/`sandboxPolicy`/`fs`/`tools` 都间接依赖它。任何测试或探针栈只 mount 投影而不 mount provider，会让后面所有服务静默不激活（表现为 `ctx.tools`/`ctx.fs` 为 undefined，而不是投影报错）。
- **派生类的构造器长度不可用于代际探测**：`ArraySessionData.length === 0`；要用未派生基类 `ReadonlyArraySessionData.length`。
- **SSH 隔离 Context 要补 provider**：与上游 `dsh-ssh` helper 相同，挂 `PersistedSessionDataService`；缺失时不会报错，而是 `SandboxPolicyService` 永不激活、远端栈打不开。provider 归属与代际由 `src/compat/session-data.ts` 结构式判定（见上表），SSH 生命周期只挂它给出的服务。
- **可选 SSH peer 会把新世代的依赖带进旧 profile**：pnpm 按 peer 并集自动安装可选 SSH 包时选到最新版；0.3.0 的 SSH 包 peer 依赖 `dsh-session-data-persisted`，后者又依赖 `dsh-error`，于是 0.2.x 及更早的 profile 里会出现 0.3.0 的这两个包。它们不会执行，但若参与兼容判定会把统一安装误判为 `mixed` 并使插件拒绝启动。`dsh-error` 与 `dsh-session-data-persisted` 因此不进入 `CORE_PACKAGES`（见 `src/compat/dsh-version.ts` 的说明）；这是发布侧的既有限制，不改变运行时行为。
- **OPS 不随 0.3.0 扩展**：`opsCompatibilityRelease` 只认 `0.2.*`；0.3.0 宿主的 OPS 行 inert，测试必须按发布门禁。
- **沙箱内跑测试的既有噪声**：本会话 Host 自身处于 DSH 沙箱时，共享 Registry 的核内 IPC 按设计拒绝 sandboxed peer，`registry*`、`skills-*`、`authority-boundaries`、`b9-review-regressions`、`remote-*` 的 follower 用例会以 `contended`（期望 `follower`）失败；这是仓库既有环境限制，需由未沙箱化的 CI 复验。

## `0.3.0-rc.2` 增量审查（2026-12-14）

上游 tag `dsh-v0.3.0-rc.2` → `3c8592f5417a5cb74e52832ac656260f3a3b58ee`（发布提交 `694d792285`，npm `next` / `latest`）。`rc.1 → rc.2` 共 68 个提交，构成是发布形态调整而不是行为重写：

- `.agents/` 归档重组（1894 个文件）与每包 `README` / `README.i18n.yaml` 拆分（245 个 `docs/` 文件）；
- Computer Use 从 experimental 转正：新增 `computer-use/` 包分组（`cua`、`cua-macos`、`cua-windows`、`cua-mcp`、`cua-animations`、`app-cast` 迁移到位），`dsh-cua-bundle` 退役，`dsh-web-app` bundle 新增 `cua.patch.yml` 并在 `loadProfileDirectory` 中执行 `migrate-cua` 一次性迁移，`frame-forwarding` 移入 `shared-texture/`；
- `packages/**/src` 只变 **151 个文件**，其中约 340 个属于 CUA / 共享纹理的包移动。

**逐树核对（`git rev-parse <tag>:<path>/src`，`rc.1` → `rc.2`）**：插件消费的服务端包中只有 8 棵 `src` 树变化。

| 包 | 变化 | 分类与插件处理 |
|---|---|---|
| `dsh-agent-loop` | `Config.agents` 由 `never`（加载即拒）改为 `unknown`（接受 + 每次加载一条 warning） | 唯一真实行为变化；插件运行时不调用 agentLoop，OPS 手工探针只传 `maxParallelToolCalls` → **无适配** |
| `dsh-tools` | `contracts.ts` 一处 JSDoc 链接（composable-tool-registries 的归档路径） | 注释 |
| `dsh-session-projection`、`dsh-session-projection-cache` | 模块头注释的决策链接 | 注释 |
| `dsh-agent-instructions` | `render.ts` 一处注释链接 | 注释 |
| `dsh-api-session-controller` | client `projection-store.ts` 注释 | 注释 |
| `dsh-host-open-in-app` | `shared.ts` 注释 | 注释 |
| `dsh-app-boot` | 新增 `migrate-cua.ts` 并在 `loadProfileDirectory` 调用 | 只影响选择 `dsh-cua-bundle` 的 profile；插件只用 `boot` / `initProfile` / `readProfilePatches` → 无适配 |

其余插件消费的 `src` 树逐字节相同：`dsh-fs`、`dsh-fs-local`、`dsh-fs-sandbox`、`dsh-fs-patch`、`dsh-sandbox`、`dsh-sandbox-local`、`dsh-sandbox-policy`、`dsh-tool-registry-native`/`-ptc`、`dsh-agent`、`dsh-session`、`dsh-session-data`、`dsh-session-store`、`dsh-api-workspace-files`、`dsh-skill`、`dsh-skill-filesystem`、`dsh-settings`、`dsh-system-prompt`、`dsh-session-query`、`dsh-working-directory`、`dsh-util-values` 与四个 SSH 包。四个被 fork 的 client 树（`ui-sidebar-files`、`ui-open-in-app`、`host-open-in-app`、`ui-workspace`）以及插件全部 client 依赖不变；`dsh-experimental-auto-review` 的 reviewer `src` 仍为 `1975d8c6`（与 `0.2.3-alpha.4`、`0.3.0-alpha.1`、`0.3.0-rc.1` 相同）。工具链不变：root `engines` `^24.22.3 || >=26.13.1`、vendor cordis `4.2.0`、schemastery `3.20.0`、React 19.3.1 / TypeScript ^6.0.3。

**不相关但值得记录的发布变化**：`dsh-web-app` 的 `cua.patch.yml` 让 web profile 多挂 CUA 行并新增 `dsh-frame-forwarding` / `dsh-cua*` 依赖；`plugins.item.control` 是 `dsh-client-ui-plugin-manager` 的新 keyed slot（插件不 import 该包）；`dsh-client-ui-session-panel` 只改活动折叠预算；`dsh-util-official-bundles` 把 `dsh-experimental-auto-review` 从 `MORE_BUNDLES` 移到 `EXTENSION_BUNDLES`、移除 CUA bundle 分类（插件只引用 auto-review 包本身，不使用 bundle 分类）。

**结论**：`rc.2` 不引入需要适配分支的接缝。插件把 allowlist 扩到 **32 个精确发布**，SSH floor 扩到 **11 个**（合同 suffix 规则要求；四包 `src` 与 rc.1 逐字节相同），Auto Review 联合集合扩到 **17 个**、编译 pin 前移到 `0.3.0-rc.2`（reviewer 源码不变，不重冻、不改 `fork.patch`），dev pin 与全部 DSH peers 前移到 `0.3.0-rc.2`。安全不变量、授权模型与 OPS `0.2.*` 限定均不变。

**安静陷阱（rc.2 开发树）**：

- **release-age 是逐发布清单**：rc.2 在数小时前发布，其全部 388 个已解析 `@deepseek-ai/*` 包都落在发布年龄窗口内；`upgrade-dsh` 只重写既有条目，因此 15 个新解析的传递包（`dsh-app-cast`、`dsh-client-ui-device-info`、`dsh-client-ui-exec-host`、`dsh-client-ui-slot-inspector`、`dsh-cua-animations`、`dsh-device-hub`、`dsh-exec-host`、`dsh-exec-host-ssh`、`dsh-exec-host-ssh-config`、`dsh-fs-exec-host`、`dsh-host-environment`、`dsh-latest-reminder`、`dsh-sdk-preset`、`dsh-tool-exec-host`、`dsh-working-directory-context`）必须手动补进 `minimumReleaseAgeExclude`，否则此后每个 `pnpm run` 的依赖自检都会失败。CUA 转正把 `dsh-app-cast` / `dsh-cua-animations` 等带进 web-app 依赖图，是其中多数的来源。
- **upgrade 脚本留下的 probe overrides 不能提交**：`upgrade-dsh` 会把 workspace-only 的 `# BEGIN DSH probe overrides` 块写进 `pnpm-workspace.yaml` 供探测安装使用；提升到合同前必须删除该块并重装，让 lockfile 回到无 override 的解析。
- **`dsh-agent-loop` 的旧配置从“拒绝”变“警告”**：仍带声明式 `agents` 的 profile 在 rc.2 上不再启动失败，只记一条 warning；任何“配置会被拒绝”的旧断言都不再成立，插件侧没有这类配置。

## `0.3.0-rc.3` 增量审查（2026-12-17）

上游 tag `dsh-v0.3.0-rc.3` → `181d6850adc0aee018af2e4d66def7f42f23e3be`（发布提交 `1f07cdf5ed`，npm `next` / `latest`）。`rc.2 → rc.3` 共 98 个提交、713 个文件，其中 443 个 `package.json` 主要是版本号与依赖重排；`packages/**/src` 只有 **46 个文件**变化。发布主体是 Computer Use 默认化与收尾修复：

- `dsh-cua` 的 `enabled` 与 `offerSkill` 默认值转为 `true`，新增应用/系统输入 approval 的可配置超时（Web/Desktop 默认 30 秒，未挂 `ui-cua` 的组合仍无限等待）与首次使用提示；
- `chat` preset 在 web-app 与 sdk-preset 中新增 `optional-working-directory-context`（`required: false`）和受限 `tool-registry-native`（只允许 `web_search` / `web_fetch`）；
- `user-questions` 把 blocking timeout 从 timed wait 中拆出并新增 watch/hold 端点，支撑上述 approval timeout；
- 其余主要是 app-cast / cua-animations / cua-windows 的预览、指针、输入释放与 macOS 窗口父子关系修复。

**逐树核对（`git rev-parse <tag>:<path>/src`，`rc.2` → `rc.3`）**：插件消费的服务端包中只有 3 棵 `src` 树变化。

| 包 | 变化 | 分类与插件处理 |
|---|---|---|
| `dsh-working-directory-context` | 新增可选 `Config.required`（默认 `true`）；`required: false` 时 context 条目可选，且在 scoped mount 中不安装验证 listener。chat preset 以 `required: false` 挂载它 | **无适配**：未传配置时 `required` 仍为 `true`，注册顺序、验证 listener 与文案保持 rc.2 行为；插件 patch 不引用该行、不配置该字段，也不消费 Chat preset 的可选化语义 |
| `dsh-tool-registry-native` | 新增可选 `Config.allow`；省略时仍安装原始 `NativeToolRegistry`，传入数组时包装 `get`/`getAll` 按名称过滤。chat preset 用它收窄到 `web_search` / `web_fetch` | **无适配**：省略与传入空数组被明确区分，默认路径逐字节保持原 root；插件运行时不配置 root registry，测试 mounting helper 也不传 `allow` |
| `dsh-working-directory` | `ensure()` 的一处 JSDoc 改述，不再点名 context 包 | 注释 |

其余插件消费的 `src` 树逐字节相同：`dsh-fs`、`dsh-fs-local`、`dsh-fs-sandbox`、`dsh-fs-patch`、`dsh-sandbox`、`dsh-sandbox-local`、`dsh-sandbox-policy`、`dsh-tools`、`dsh-tool-registry-ptc`、`dsh-agent`、`dsh-agent-loop`、`dsh-session`、`dsh-session-projection`、`dsh-session-data`、`dsh-session-store`、`dsh-api-workspace-files`、`dsh-skill`、`dsh-skill-filesystem`、`dsh-settings`、`dsh-system-prompt`、`dsh-agent-instructions`、`dsh-session-query`、`dsh-api-session-controller`、`dsh-util-values` 与四个 SSH 包。四个被 fork 的 client 树（`ui-sidebar-files`、`ui-open-in-app`、`host-open-in-app`、`ui-workspace`）不变；`dsh-experimental-auto-review` 的 reviewer `src` 仍为 `1975d8c6`（与 `0.2.3-alpha.4` 起的各版相同）。root `engines` 仍为 `^24.22.3 || >=26.13.1`；vendor patch 线前移为 cordis `4.2.1`、schemastery `3.20.1`、loader `1.2.1`、cosmokit `1.10.1`，React 19.3.1 / TypeScript `^6.0.3` 不变。

**不相关但值得记录的发布变化**：`user-questions` 的 timeout API 与 CUA approval UI 变化较大，但插件既不 import 也不挂载该服务；Computer Use 默认开启会让模型可见的 skill catalog 多一个 `computer-use` 条目，这属于上游产品行为变化，不是多根授权面变化。chat preset 的“只允许 web 工具”由上游新 native-root 配置完成，插件不应把自己的行塞进该 preset。

**结论**：`rc.3` 不引入需要适配分支的接缝。插件把 allowlist 扩到 **33 个精确发布**，SSH floor 扩到 **12 个**（四包 `src` 与 rc.2 逐字节相同），Auto Review 联合集合扩到 **18 个**、编译 pin 前移到 `0.3.0-rc.3`（reviewer 源码不变，不重冻、不改 `fork.patch`），dev pin 与全部 DSH peers 前移到 `0.3.0-rc.3`。安全不变量、授权模型、插件默认行为与 OPS `0.2.*` 限定均不变；SSH 仍为实验性、默认关闭。

**安静陷阱（rc.3 开发树）**：

- **vendor patch 也要进 release-age**：`upgrade-dsh` 只重指 DSH 精确条目和 cordis 行；rc.3 同时发布了 cordis `4.2.1`、schemastery `3.20.1`、cordis-plugin-group/include/loader `1.2.1`、timer `1.3.1`、cosmokit `1.10.1`。这些新稳定 patch 必须追加到既有 union 豁免行（不能替换旧 alpha 拼写，旧车道仍需要它们），否则删除 probe overrides 后的普通 `pnpm install` 会被发布年龄门禁拒绝。
- **`required: false` 不是缺失验证的回归**：该配置只由 chat preset 传入；默认组合仍走 `required: true` 并在 assembly 前验证 Session 目录。不要把 chat preset 的可选行复制进插件 patch，也不要把“scoped mount 不注册验证 listener”误判为插件围栏失效。
- **`allow` 省略与空数组语义相反**：`undefined` 是全量原生 root，`[]` 是一个工具都不提供。测试 helper 与 profile patch 若将来传配置，必须保留这一区分；本批二者都不传。
- **CUA 默认化会改变 smoke 的模型可见上下文**：`computer-use` skill 默认进入 catalog 是上游行为；journey/behavior 断言应关注多根事实是否仍送达，不要把新增上游 skill 当作插件回归，也不要在插件侧禁用它。

## `0.3.0-rc.4` 增量审查（2026-12-18）

上游 tag `dsh-v0.3.0-rc.4` → `22a53e17f6b4c38096bfa655da76c46f2f9887b3`（发布提交 `8039a8d2a7`，npm `next` / `latest`，2026-12-17 18:45:39 +0800）。`rc.3 → rc.4` 共 4 个提交（2 个 merge）、462 个文件，其中 450 个 `package.json` 只有版本号变化（`version` 字段；不新增或删除任何包）；`packages/**/src` 只有 **2 个文件**变化，其余 10 个非 `package.json` 改动是 `packages/shell/tool-bash` 与 `packages/client/ui-tool` 的 README、`i18n.yaml`、测试以及一份 `snapshots/session/bash-tool-turn/session.v4.jsonl`。

- `packages/shell/tool-bash/src/index.ts`：`description` 入参从必填变为**执行时可选**（`description?: string`；模型 schema 仍要求 `required: ['description', 'command']`，只是 `presentBashCall` / 结果内容在缺省时不再产出该字段）；
- `packages/client/ui-tool/src/client/tool/models/terminal-card-model.ts`：终端调用卡片模型接收整块 `ToolCallBlock` 与已解析调用，只对缺省 `description` 的 bash 记录按 `cwd` 区分 one-shot 与持久 shell。

**逐树核对（`git rev-parse <tag>:<path>/src`，`rc.3` → `rc.4`）**：本插件消费的包（`dsh-fs*`、`dsh-sandbox*`、`dsh-tools*`、`dsh-agent*`、`dsh-session*`、`dsh-skill*`、`dsh-lsp*`、`dsh-subprocess*`、`dsh-terminal*`、`dsh-storage*`、`experimental/auto-review`）的 `src` 树全部逐字节相同；`packages/experimental/auto-review/src` 为 `1975d8c6…`，与 `rc.2`、`rc.3` 一致（`locales.ts` 也一致）。五个 SSH 可选包（`dsh-ssh`、`dsh-fs-ssh`、`dsh-sandbox-ssh`、`dsh-subprocess-ssh`、`dsh-ssh-helper-runtime`）的 `src` 树与 `rc.3` 逐字节相同。`engines` 仍为 `^24.22.3 || >=26.13.1`，cordis `4.2.1` / schemastery `3.20.1` / koffi `3.1.1` 均不变。

**分类与插件处理**：`tool-bash` 的 `description` 只在执行入参上放宽，模型可见 schema 与工具结果结构保持原有要求可满足；本插件既不 subclass 该工具也不构造 bash 工具参数，故**无适配分支**。终端卡片模型变化属客户端展示层，插件不消费其内部模型。**结论**：`rc.4` 不引入需要适配的接缝；插件把 allowlist 扩到 **27 个精确发布**（支持地板为 `0.2.0`，`0.1.*` 不在矩阵内），SSH floor 扩到 **13 个**，Auto Review 联合集合扩到 **19 个**、编译 pin 前移到 `0.3.0-rc.4`（冻结副本不重冻、`fork.patch` 不改），dev pin 与全部 DSH peers 前移到 `0.3.0-rc.4`。

**边界**：本发布是补齐 `bash` 工具 `description` 可选行为的补丁发布；不改变授权、沙箱、进程围栏或 SSH 语义。

## `0.3.0-rc.5` 增量审查（2026-12-23）

上游 tag `dsh-v0.3.0-rc.5` → `42235f1263a2e7bd2e07617d27f498dcbb77a261`（发布提交 `70e4c2ebb9`，npm `next` / `latest`，2026-12-23 14:40:44 +0800；`latest` 此时仍为 rc.4）。`rc.4 → rc.5` 共 7 个提交（2 个 merge）、472 个文件，其中 450 个 `package.json` 只改 `version` 字段（1 行插入 / 1 行删除），不新增或删除任何包；`packages/**/src` 只有 **3 个文件**变化，其余 19 个非 `package.json` 改动是 `tool-pwsh` / `ui-tool` / `webworker-runtime` 的 README、`i18n.yaml`、测试、展示夹具与两份快照。

- `packages/shell/tool-pwsh/src/index.ts`：`description` 入参从必填变为**执行时可选**（保留模型 schema 的 `required: ['description', 'command']`，执行与回放接受省略；与 rc.4 对 bash 的放宽对称）；
- `packages/client/ui-tool/src/client/tool/models/terminal-card-model.ts`：one-shot 判定扩到 pwsh（同样按记录的 `cwd` 识别）；新增 `isStatuslessShellCall`，把超时后转入后台任务的 shell 输出视为无终态，原 `isSpilledShellCall` 的更名影响 `bash-sample.tsx`；
- `packages/client/ui-tool/src/client/tool/toolviews/bash-sample.tsx`：随更名更新，行为不变。

**逐树核对（`git rev-parse <tag>:<path>/src`，`rc.4` → `rc.5`）**：本插件消费的全部服务端包（`dsh-fs*`、`dsh-sandbox*`、`dsh-tools*`、`dsh-agent*`、`dsh-session*`、`dsh-storage*`、`dsh-skill*`、`dsh-lsp*`、`dsh-terminal*`、`dsh-subprocess*`、`experimental/auto-review`）的 `src` 树与 rc.4 逐字节相同；`packages/experimental/auto-review/src` 为 `1975d8c6…`（与 rc.2/rc.3/rc.4 及 `0.2.3-alpha.4` 一致），`locales.ts` 不变。五个 SSH 可选包（`dsh-ssh`、`dsh-fs-ssh`、`dsh-sandbox-ssh`、`dsh-subprocess-ssh`、`dsh-ssh-helper-runtime`）的 `src` 树也与 rc.4 逐字节相同。`engines` 仍为 `^24.22.3 || >=26.13.1`，cordis `4.2.1` / schemastery `3.20.1` / koffi `3.1.1` 均不变。

**分类与插件处理**：`tool-pwsh` 只放宽执行期入参，模型 schema 与工具结果结构可满足性不变；本插件不 subclass pwsh/bash 工具、不构造其参数，故**无适配分支**。终端卡片与 webworker 展示夹具属客户端展示层，插件不消费其内部模型。**结论**：`rc.5` 不引入需要适配的接缝；插件把 allowlist 扩到 **28 个精确发布**，SSH floor 扩到 **14 个**，Auto Review 联合集合扩到 **20 个**、编译 pin 前移到 `0.3.0-rc.5`（冻结副本不重冻、`fork.patch` 不改），dev pin 与全部 DSH peers 前移到 `0.3.0-rc.5`。

**边界**：本发布把 rc.4 对 bash 的 `description` 执行期放宽补齐到 pwsh 并修正转入后台任务的 shell 卡片状态；不改变授权、沙箱、进程围栏或 SSH 语义。
