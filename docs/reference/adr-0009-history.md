---
schema: 1
id: ref-adr-0009-history
type: reference
status: historical
lang: zh
date: 2026-09-15
---

# DSH 兼容性契约修订与版本提升历史

## 范围与适用版本

本文件是 [ADR-0009：DSH 兼容性从文档约定变成代码契约](../decisions/ADR-0009-dsh-compat-contract.md) 的历史附录，逐字保留该 ADR 自 2026-09-15 起的返工补充、历次支持版本提升记录（`0.1.6-alpha.2`、`0.1.7-alpha.1`、`0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`）与 2026-10-18 的 `permissionPresets/catalog` 事故复盘。

适用版本：这些记录描述的是当时被测的 DSH 宿主版本与当时的插件实现。当前支持矩阵以 `src/compat/dsh-version.ts` 的 `SUPPORTED_DSH_RELEASES` 为准，ADR-0009 正文仍是决策与约束的权威来源；本文件不重新定义决策。

## 技术参考

### 返工补充（2026-09-15，PR #1 评审）

PR #1（head `507c954`）的 P2-3 / P2-4 / P2-5 收紧了两条规则（内容见 [ADR-0009](../decisions/ADR-0009-dsh-compat-contract.md) 的「4. 版本差异只允许存在于 `src/compat`，并且用结构探测而非版本比较」与「5. `DSH_MULTI_ROOT_COMPAT=warn` 只为升级车道存在」，此处只记落点与证据）：

| 规则 | 落点 | 钉住它的测试 |
| --- | --- | --- |
| `warn` 只放宽 `unsupported`，`mixed` / `incomplete` 两种模式都拒绝 | `src/compat.ts` 的 `assertSupportedInstallation()` | `tests/compat.spec.ts` 的 `describe('the gate policy')` 两条新用例（混装 / 缺包在 `warn` 下仍抛 `DshCompatUnsupportedError`） |
| 可选 peer 不得被静态值导入；“包没装”与“包装了但求值失败”必须区分 | `src/compat/llm-message.ts`（`createInstructionMessage()` 按需 `import`）、`src/compat/agent-instructions.ts`（`isPackageInstalled()` + `instructionsApi()` 只在真缺失时返回 `undefined`） | `tests/optional-peers.spec.ts`（barrel 与指令行加载时 `@deepseek-ai/dsh-llm` 未被解析；抛错的 mock peer 必须以 rejection 浮出而非被当成缺失） |

`src/index.ts` 因此 export `createInstructionMessage` 与 `InstructionMessageInput`；`src/instructions.ts` 只保留 `import type { UserMessage }`（类型导入被擦除，不构成加载期依赖）。

### 后续提升（2026-09-22）：纳入 `0.1.6-alpha.2`

按本 ADR 的人工提升流程，把 `0.1.6-alpha.2` 写入 `SUPPORTED_DSH_RELEASES`，`peerDependencies` 改为 `0.1.5-rc.2 || 0.1.6-alpha.1 || 0.1.6-alpha.2`。开发 pin 仍是 `0.1.5-rc.2`。

实测：该版本的 `confine` 仍是 `Promise<ConfinedArgv>`（可选 `signal`），instruction renderer 仍是 `renderAgentInstructions`，journey 的 Messages 协议端点无需改动。完整矩阵在 warn（纳入前）与 enforce（纳入后）下都全绿。基线 `0.1.5-rc.2` 在同一份 allowlist 上回归全绿。

**后续修正（2026-09-22）**：host 矩阵全绿不等于客户端形状没变。`0.1.6-alpha.2` 删除了 `SessionListState.current`，面板读这个字段时把已打开的会话显示成「当前没有活动会话」。结构探测落在 `src/compat/client-session.ts`：先认非空 `current`，否则取 `retainedBy.mainView > 0` 的目录行；禁止回退 `ids[0]`。`tests/client-session.spec.ts` 与 `tests/client-panel.spec.tsx` 钉住两种快照。升级车道的 journey smoke 不打开 Web 面板，这类客户端形状变化不会被 `pnpm verify:all` 抓住——纳入新版本时必须对照客户端 Session 快照，不能只看 host 矩阵。

### 后续提升（2026-09-22）：纳入 `0.1.7-alpha.1`

按本 ADR 的人工提升流程，把 `0.1.7-alpha.1` 写入 `SUPPORTED_DSH_RELEASES`，`peerDependencies` 改为 `0.1.5-rc.2 || 0.1.6-alpha.1 || 0.1.6-alpha.2 || 0.1.7-alpha.1`。开发 pin 仍是 `0.1.5-rc.2`。

`confine` 仍是带可选 `signal` 的 `Promise`，instruction renderer 仍是 `renderAgentInstructions`，journey 仍走 `/v1/messages`。客户端 Session 目录与 `0.1.6-alpha.2` 一样没有 `current`，主视图仍是 `retainedBy.mainView > 0`（`ui-workspace` 的 `mainSessionId` 未改）；0.1.7 挪走了 `subagentsByParent` / `jobsBySession` 等其它目录字段，但本插件的探针不读它们。这一版仍要改适配层，因为别的形状变了，而且不能靠比较版本字符串：

- session format 4 的编码器拒绝 `kind: 'plugin'`。`createInstructionMessage` 读取 `@deepseek-ai/dsh-session` 导出的 `SESSION_FORMAT_VERSION`：小于 4 时仍投 `{ kind: 'plugin', plugin, form: 'instructions' }`，从 4 起投 `{ kind: 'multi-root-workspace', plugin, form: 'instructions' }`。不用 `agent-instructions`，上游把那个 kind 的 `changes` 当作自己的协调权威。renderer 名字不能当这个探针：`0.1.6` 已经改名却仍接受 `plugin`。
- 工具失败位从 content block 的 `isError` 移到 `ToolResultMessage.isError`。`toolResultFailed` 两种都读。
- 面板图标从像素名改为 Regular 线宽。`client-icons.ts` 先取像素名，没有再取 Regular。
- `healProfilesModuleFallback` 不再导出。进程内启动在它是函数时仍调用它，否则 `createRuntimeResolution` 再在 `boot` 的 prepare 里挂 `PluginPackages`。
- `SandboxBashExecutor.run` 改成 `execute(spec)`，结果在返回的 execution 上 `result()`。smoke 的 `runForeground` 按方法名选择。

该版本的 `dsh` 依赖 cordis `^4.0.3`。探测树里若同时留下 `4.0.2`，pnpm 会给出两份 `dsh-tools`：agent-loop 持有的 `TOOL_RUNTIME_SCHEDULER` 是模块局部 `Symbol`，对不上另一份构造出来的 ToolRuntime，工具调用在第一步抛 `Cannot read properties of undefined (reading 'prepare')`。`upgrade-dsh.mjs` 因此把 cordis 开发 pin 改到候选 `dsh` 所声明范围里的那个精确版本。基线 pin 回到 `0.1.5-rc.2` 时 cordis 回到 `4.0.2`。

实测（macOS，seatbelt 可用，bwrap / landlock 不可用）：rebase `main`（PR #4 的 `client-session` 适配器）之后，纳入后 enforce 与 pin 回到 `0.1.5-rc.2`（cordis `4.0.2`）的基线回归都是 343 passed / 3 skipped，compose 40/40，behavior 99/99，journey 55/55。相对纳入当时的 329 项，多出来的是 Session 目录探针的回归。0.1.7 的客户端目录与 alpha.2 一样没有 `current`，`retainedBy.mainView` 谓词仍成立。

### 后续提升（2026-09-24）：纳入 `0.1.7-alpha.2` 与 `0.1.7-rc.1`

按本 ADR 的人工提升流程，把这两项写入 `SUPPORTED_DSH_RELEASES`，`peerDependencies` 改为六项精确或。开发 pin 仍是 `0.1.5-rc.2`。

对照 tag `dsh-v0.1.7-alpha.1` → `dsh-v0.1.7-alpha.2` → `dsh-v0.1.7-rc.1`：本插件依赖的 `confine`、instruction renderer、session format 4、工具失败位、面板图标、`retainedBy.mainView`、`createRuntimeResolution` / `PluginPackages`、`shell.execute().result()` 都没有改形状。`0.1.7-alpha.2` 把 cordis 从 `4.0.3` 升到 `4.0.4`（发布范围 `~4.0.4`），`rc.1` 保持 `~4.0.4`。适配层没有新分支。

`0.1.7-rc.1` 新增的是安装期门禁：`dsh plugin add` 与 `loadProfile` 用 `semver.satisfies`（`includePrerelease: true`）核对每一个 `@deepseek-ai/dsh*` peer，不满足就拒绝安装或跳过 bundle。`peerDependencies` 必须在同一次提升里带上该精确版本；`DSH_MULTI_ROOT_COMPAT=warn` 放宽不了这一关。因此 `rc.1` 的 warn 探测无法在旧 peer 范围上完成 `plugin add`，纳入证据是把 peer 与 allowlist 一起加宽后的 enforce 全矩阵。

实测（macOS，seatbelt 可用，bwrap / landlock 不可用）：

| 项 | 结果 |
| --- | --- |
| `0.1.7-alpha.2` 纳入前（cordis `4.0.4`，`DSH_MULTI_ROOT_COMPAT=warn`） | lint / typecheck / build / kernel:probe 通过；343 passed / 3 skipped，compose 40/40，behavior 99/99，journey 55/55 |
| `0.1.7-rc.1` 纳入后 enforce（cordis `4.0.4`，peer 已含该版本） | 同样 343 passed / 3 skipped，compose 40/40，behavior 99/99，journey 55/55 |
| 基线回归（pin 回到 `0.1.5-rc.2`，cordis `4.0.2`，enforce） | `compat:check` 与 `docs:check` 通过；计数相同 |

### 后续提升（2026-09-25）：纳入 `0.1.7-rc.2`

按本 ADR 的人工提升流程，把 `0.1.7-rc.2` 写入 `SUPPORTED_DSH_RELEASES`，`peerDependencies` 改为七项精确或。开发 pin 仍是 `0.1.5-rc.2`。

对照 tag `dsh-v0.1.7-rc.1` → `dsh-v0.1.7-rc.2`：本插件依赖的 `confine`、instruction renderer、session format 4、工具失败位、面板图标、`retainedBy.mainView`、`createRuntimeResolution` / `PluginPackages`、`shell.execute().result()` 都没有改形状。cordis 仍是 `~4.0.4`。适配层没有新分支。安装期 peer 门禁与 `rc.1` 相同，所以 peer 与 allowlist 在同一次改动里加宽。

实测（macOS，seatbelt 可用，bwrap / landlock 不可用）：`0.1.7-rc.2` 纳入后 enforce（cordis `4.0.4`）与基线回归（pin 回到 `0.1.5-rc.2`，cordis `4.0.2`）都是 343 passed / 3 skipped，compose 40/40，behavior 99/99，journey 55/55。

### 修订（2026-10-18）：`permissionPresets/catalog` 事故——误报检测 + 被门禁的 provider

DSH `0.2.0`（复现于 `0.2.0-rc.2`）上插件报 `gateway/service-unavailable: permissionPresets/catalog: active Service "permissionPresets" is unavailable`。进程内复现还原出完整链：**一次检测误报 × 一个过宽的爆炸半径**。

1. **检测误报（`mixed` 幻影）**。`classifyInstallation()` 曾把所有 optional 包一视同仁：只要从本模块解析得到版本就作证。但 optional 列表里混着三类包——本插件运行时真正 `import()` 的（`dsh-llm` / `dsh-agent-instructions` / `dsh-session` / `dsh-typert-protocol`）、只作为宿主挂载服务/类型被消费的（`dsh-lsp` / `dsh-lsp-stdio` / `dsh-working-directory` / `dsh-tools` / `dsh-subprocess` / `dsh-agent` / `dsh-api-workspace-files` / `dsh-client-connection` / `dsh-commands` / `dsh-system-prompt`），以及由独立 runner 进程从上游 runner 锚点加载的（`dsh-sandbox-windows-acl`，`src/windows-runner.ts` 自引用解析）。`link:` 安装的检出会把宿主服务包解析到**自己的 devDependencies**（0.2.1-rc.2 树），于是一个版本统一的 `0.2.0-rc.2` 宿主被判成 `mixed`。修法：`OPTIONAL_CORE_PACKAGES` 拆为 `RUNTIME_OPTIONAL_PACKAGES`、`HOST_SERVICE_PACKAGES` 与 `RUNNER_ANCHORED_PACKAGES`；宿主服务包只有在解析命中**落在本插件根之外**的副本时才作证，插件根内的命中一律计为缺席，宿主锚点回退（经 `@deepseek-ai/dsh` 的 package.json）随之推广到全部宿主服务包并受同一根边界约束；runner 锚定包只从已安装 `dsh-sandbox-local` 的兄弟位置取证——锚点解析不到即缺席（runner 同样加载不到它），锚点命中一律作证（锚点即执行链，含插件根内命中）。
2. **爆炸半径**。`fs-sandbox` / `sandbox` 两行在 patch 里是**无条件禁用**的，而替身 `multi-root-fs` / `multi-root-sandbox` 当时也 inject `multiRootCompat`。门禁一倒，`ctx.fs` / `ctx.sandbox` 消失 → `ctx.shell`（inject `sandbox`）起不来 → `permissionPresets`（inject `shell`）起不来 → UI 报 service-unavailable。文档原承诺“退化成未安装本插件”，实际是整个 profile 瘫痪——检测层任何误报都会放大成宿主死亡。修法：provider 行不再 inject 门禁。放宽由 scope 驱动，被门禁的 registry 不可能在被拒安装上填充 scope，所以 provider 空 scope 启动、授予面与上游逐字节一致；这不引入“门禁失败也能放宽”的路径，只保住 host 基线服务图。

两条边界同时保持：`mixed` / `incomplete` 依旧 fail-closed（宽授权行全部仍被门禁扣住），`DSH_MULTI_ROOT_COMPAT=warn` 的放宽面不变。钉住它的测试：`tests/compat.spec.ts` 的 `describe('host-service package inspection')`（本仓库自身 devDependencies 不得作证、运行时加载包仍作证）与 `describe('the gate is what the widened-authority rows wait on')`（provider 不 inject 门禁、缺门禁时 `ctx.fs`/`ctx.sandbox` 仍在服务）。`scripts/check-dsh-compat.mjs` 同步改读 `HOST_SERVICE_PACKAGES`。

附注：同期观测到的 `job/registered` 未知事件报错与本插件无关——那是 `0.2.1` 线 harness 写入的 session 日志被 `0.2.0` reader 读到，属历史会话污染/版本混用，不是本修复的对象。

## 来源与验证

内容逐字取自 ADR-0009 在 2026-09-15 至 2026-10-18 期间的修订与后续提升小节，迁移时未改写措辞。各节记录的是当时运行的矩阵结果（lint / typecheck / build / kernel current probe / unit / compose / behavior / journey）、对照的上游 tag 与 `tests/compat.spec.ts`、`tests/client-session.spec.ts`、`tests/optional-peers.spec.ts` 等回归用例。

## 限制

这些是历史证据，不是当前承诺：其中的版本号、peer 范围、开发 pin 与测试计数反映记录当时的状态，可能已被后续提升取代。不要据本文件推断当前支持的版本集合或当前门禁行为，那些以 ADR-0009 正文、`src/compat/` 与 `scripts/check-dsh-compat.mjs` 为准。
