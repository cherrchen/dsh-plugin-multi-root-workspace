---
schema: 1
id: ref-adr-0039-ui
type: reference
status: historical
lang: zh
date: 2026-11-08
---

# ADR-0039 提示模型与 UI 呈现

## 范围与适用版本

本文件是 [ADR-0039](../decisions/ADR-0039-worktree-aware-root-suggestions.md) 的从属参考，收录 A/B 提示模型、共享候选与按 session 展示，以及第二十次修订的 Toaster/Dialog/snooze 呈现规则（不含 20.11 实施返工）。适用版本、授权与生命周期边界与 ADR-0039 相同；本文件不独立表达决策。

## 技术参考

### 1. 提示模型

#### A. Linked worktree 的主 checkout 授权（B 完成后）

A 为 **linked checkout 本身就是 session primary root** 的 `workspace-write` 会话提供一次显式确认，把**主 checkout 根 `<main> = dirname(canonical common)`** 登记为 `inherit` 附加根。`<main>/.git` 通常就是该 canonical common，因此主根同时覆盖源码树、当前 checkout 的 admin（`common/worktrees/<id>`）与 Git 共享写入。默认 pool 中 `<main>` 包含 primary，触发 `primary-overlap`，**不提示 A**；外部 linked checkout 适用。`--separate-git-dir` 时 `dirname(common)` 只是 store 的父目录而非真正的主 checkout，且无法从 linked checkout 元数据区分；提示必须显示实际路径并明确该歧义，用户确认的是所见路径。Session identity 始终来自 `session.header.cwd`，动态 cwd 切换只改变执行位置（ADR-0012）。

- **来源契约**：使用 §2.2–§2.4 的同一份受控快照。primary 的 `.git` 指向 `common/worktrees/<id>` 下的真实 admin，admin 的 `gitdir` 指回该 primary 的 `.git`，`commondir` 指向同一个 canonical common；复用全部 config/HEAD/祖先索引检查。A 只接受 `basename(common) === '.git'` 且 `<main>/.git` 是真实目录、canonical 等于该 common 的布局；主根目录身份（dev/ino/birthtime）与 admin 身份一并记录。文件名只是范围限制；双向绑定、完整快照和身份校验才证明候选；**不启动 Git、不解析 commit 对象**。其他命名或 `.git` 为文件的 common 不提示 A。
- **过滤**：主根已被 primary 或既有登记覆盖、根校验拒绝（含 `primary-overlap`、嵌套、受保护路径、额度）、ignore 命中或 Registry 不可用 → 不入队。默认 pool 的 primary 总在 `<main>` 内，因此 pool 永远没有 A；旧版 `.git` 根仍在时主根也会因嵌套被拒绝，用户需先手动移除旧根。既有只读、缺失、重定向等登记由原 Registry 规则处理，A 不修改权限或 revive。
- **确认**：对话框明确显示实际授权路径、`inherit`、workspace 级持久性，以及范围涵盖主 checkout 源码树、共享配置、hooks、refs/objects 和所有 worktree 的 admin 数据。普通附加根的权限同样适用于其他受允许的工具；这些数据可能影响同仓库的其他 checkout。用户确认后才可登记；仅打开设置开关不会授予权限。A 复用 B 的提示、忽略、重置和 owner 串行写路径，候选类型为 `main-checkout`，无需枚举兄弟 checkout 来证明 A。
- **失效与撤回**：resolve 与 owner 各重跑来源契约并核对 primary/admin/common 的文件系统身份及 admin HEAD 快照，owner 额外确认 `<main>/.git` 仍 canonical 指向该 common 且主根目录身份未变。路径移动、换链、替换、`.git` 变成文件/symlink、双重绑定失效或无法证明身份 → `worktree/prompt-stale`。成功登记后沿用普通根的路径级生命周期，可在工作区目录面板或命令中手动移除。A 不进入 B 的 `worktreeRoots`，linked worktree 删除也不触发 A 清理。
- Git 在各 sandbox mode 下仍走既有 fs / kernel dialect 与 per-tool cap；A 不拦截 Git、不放宽其他目录、不增加 full-access 兜底。产品验收在真实受限 shell 中执行 Git；发现、预检和确认仍不启动 Git 子进程。

#### B. worktree discovery（先实施）

从 `<common>/worktrees/<id>/gitdir` 枚举**所有** worktree，不区分创建者，包括 workspace 创建前已存在的、由终端/IDE/forge/其他 DSH 创建的。

B 的入队条件：

- 候选必须是**有效的 linked checkout 且属于同一 common**：`<candidate>/.git` 是普通文件、admin 在 `common/worktrees/<id>` 下、双向指针一致、`admin/HEAD` 与 common `HEAD` 通过 2.4 的 HEAD 快照语法校验，common 的 `config`/`objects`/`refs` 结构有效；失败 → 不入队、不提示、不写 registry。**不启动 Git、不解析 commit 对象**。
- primary、common、admin 的 `HEAD` 共用同一语法校验；`admin/HEAD` 写成 `definitely-not-a-head`、空文件、CR/多行、错误长度 hex 都不接受。
- v1 只接受 `core.repositoryformatversion=0`、`extensions.objectFormat` 缺省/`sha1`；`extensions.relativeWorktrees=true`、`git worktree add --relative-paths` 产生的版本 1、`sha256` 均 inactive。
- submodule（`.git` 文件且无 `commondir`；旧式内嵌 `.git` 目录）→ 不提示；**本层 `.git` 门禁通过后，两种形态（含 `.git` 文件 + `commondir` 的 linked worktree）都遍历所有祖先仓库查完整相对路径的 index mode `160000`**；任一层命中即 inactive，阴性继续更外层；祖先 config/index/探测失败 → 无法排除 → 不提示。linked worktree 本身也可以是 submodule，不能因 `.git` 是文件跳过。
- common 的 `objects/info/alternates`/`http-alternates` 非空 → 不提示；**不解析对象**，`objects/<prefix>` 的 symlink 不会被读取。
- 主 checkout 自身的 `.git` 文件没有 `commondir`（submodule main / `--separate-git-dir` main）→ inactive；从 `--separate-git-dir` 派生的 linked checkout（`.git` 文件 + `commondir`）→ B 支持；A 按 §1 单独判定。
- 等于/位于 `primaryRoot` 内、位于已授权根内、包含 `primaryRoot` → 不提示。**没有“默认 pool 特殊排除”规则**：主仓库作为 primary 时，`.agents/worktrees/<id>` 位于 primary 内，按包含规则过滤；primary 本身是 pool worktree 时，另一个 pool worktree 属于同一 common 且通常互不包含，会正常进入 B 候选（再受 registry/上限/ignore 约束）。两种场景分别验收。
- 已在 registry / 达到上限 / registry unavailable / 被 discovery ignore → 不提示。
- 其余 → 提示把 `worktreeRoot` 加为 `inherit`。

B 的授权范围是 worktree 的**源码树**；worktree 根里的 `.git` 只是指针文件，指针所指的共享元数据需要按 A 单独确认。

#### 模式规则

| 提示 | workspace-write | read-only | danger-full-access |
| --- | --- | --- | --- |
| A | 提示（读写） | 不提示 | 不提示 |
| B | 提示（读写） | 提示（只读） | 不提示 |

有效权限由 `effectiveRootAccess('inherit', mode)` 计算；对话框显示当前有效权限与**持久登记策略 `inherit`**。B 的文案必须同时说明：其他读写 session 可以通过同一登记获得写权限，因为登记是 workspace 级、不是 session 级。

### 4. 状态、共享候选与按 session 展示

#### 4.1 `CommonState` / `WorkspaceState`

```ts
interface CommonState {
  common: string
  worktrees: Map<adminId, { path: string; adminGitdir: string; key: CandidateKey }>
  workspaces: Set<primaryKey>
  watchers: WatcherSet
}

interface WorkspaceState {
  primaryKey: string
  primaryRoot: string
  common: string
  candidates: Map<CandidateKey, WorktreeCandidate>   // 共享 inventory 派生
  evaluated: Set<CandidateKey>
  prompted: Set<string>                              // discovery ignore/dedupe key
  queue: WorktreePrompt[]                            // 共享候选池
  waiters: Map<sessionId, Set<Deferred>>
  activation: 'unactivated' | 'active' | 'lost'
}
```

- **不再保留 `WorkspaceState.known`**：admin→path 的唯一来源是 `CommonState.worktrees`；workspace 只记住评估过的 `CandidateKey`。
- 同一 workspace 的两个 session 共享 inventory、候选池、`prompted`、watcher；不会各建一套。
- `prompted`/sidecar ignore 是 workspace 级；一个 session 忽略的候选对整个 workspace 生效。

#### 4.2 共享候选，按 session 过滤（P2-1 / P2 长轮询）

- 候选池与去重是共享的；**展示与确认按请求 session 过滤**。
- `eligibleForSession(candidate, mode)`：A 仅 `workspace-write`；B 在 `workspace-write`/`read-only`；`danger-full-access` 无。
- `worktreePromptWait(sessionId, seenViewRevision?)` 返回**对该 session 可见的全部 eligible 候选**：恰好一个时用 `prompt`，两个及以上时用 `prompts`，并按该 session 的 mode 计算每项的 `effectiveAccess`；`remaining` 也是该 session 视角下剩余的 eligible 候选数。
- `viewRevision` 是该 session 的**可见视图**（可见候选集合与每项 prompt id、`effectiveAccess`、`prompted`）的稳定摘要，不是全局共享队头的版本。任何候选 id 替换、可见项或权限变化都会改变它。
- 所有 waiter 在候选池变化时都被唤醒，但各自重新过滤；只读 session 不会拿到 A，读写 session 会拿到；两个 session 不会因为“共享队头”而互相阻塞。
- resolve 时再次读取 session 的当前 primaryRoot/mode；候选已变化、不再 eligible、或已从池中移除 → `worktree/prompt-stale`。
- `prompted` 共享：一个 session 忽略 B 会让整个 workspace 不再提示 B；这是 Q3“以 workspace 为单位”的取舍。A 对只读 session 不可见，因此只读 session 不会把它标记为 prompted。

#### 4.3 waiter 唤醒与 `seen`

- waiter 请求只携带 `seenViewRevision`（首次取提示时为空）。无 `seen` 时等同一次查询：可见列表非空立即返回，否则等待。
- 宿主在该 workspace 的候选池变化、或该 session 的可见视图变化时唤醒所有 waiter；每个 waiter 返回自己视角的当前视图或空。
- **`worktreePromptWait` 返回判别联合 `WorktreePromptWaitResult`，不得用 `prompt: undefined` 猜行为**：
  - `{ status: 'prompt', prompt: WorktreePromptView, viewRevision }`：恰好一个可见候选，打开/更新单确认对话框；
  - `{ status: 'prompts', prompts: WorktreePromptView[], viewRevision }`：两个及以上可见候选，打开/更新勾选列表；
  - `{ status: 'timeout', viewRevision }`：正常超时，客户端**立即重挂**；
  - `{ status: 'unactivated', viewRevision }`：首次门禁拒绝，客户端**停止重挂**，不启动后台重查；后续由面板/命令 `list` 或新的显式 wait 触发；
  - `{ status: 'lost', viewRevision }`：曾 active 后失效；关闭对话框并停止重挂，不安排后台恢复。
  - `{ status: 'stale', viewRevision, reason: 'seen-missing' | 'resolved' | 'candidate-changed' }`：seen 视图非空而当前可见列表为空，关闭对话框，不附 `retryAfterMs`。
- 所有分支都带 `viewRevision`，均禁止 `retryAfterMs`。宿主与客户端 schema 同时拒绝缺字段/多余 retry 字段。`lost` 表示 workspace 激活条件失效，`stale` 仅表示 active workspace 的旧候选失效；前者优先判定。
- 客户端在**对话框打开期间也保持一个带 `seen` 的 wait**；提示被 resolve/remove/权限变化时，宿主返回 `stale` 或新的 `viewRevision`，客户端主动关闭/更新，而不是等用户点按钮才报 stale。
- session mode 变化若没有专属事件，最迟在下一次 20s 重挂时通过重新计算的 `viewRevision` 返回；若 `sandbox/mode` 事件可用，宿主应在事件上唤醒该 session 的 waiter。
- 批量 resolve 逐项复验：已被处理/移除或 expect 变化的 id 进入 `skipped`（`worktree/prompt-stale`）且不写入；authority、存储或开关关闭中止整批。
- `reset` 清空该 `primaryKey` 的 `evaluated`/`prompted`/queue 并重新 inventory；`forget` 删除整个 workspace 状态。

#### 4.4 Primary 失效与撤销（P2）

- 每个 workspace 有 `activation: 'unactivated' | 'active' | 'lost'`；只有 primary 的完整激活判据（2.4，含两种 checkout 形态的祖先链）通过时才是 active。
- `worktreePromptWait` 每次重挂/超时，以及 primary `.git` 或祖先 `.git`/index 的 watcher 事件，都先复验 primary 完整判据；不依赖事件是否覆盖全部条件。
- 首次门禁失败（普通目录、仓库/worktree 子目录、伪 `.git`、祖先链无法排除等）→ `activation='unactivated'`：不建 candidates/watcher、不写 sidecar、不启动后台重查；`worktreePromptWait` 返回 `{ status:'unactivated', viewRevision }`，本次发现结束。后续只有面板/命令 `list` 或新的显式 wait 可以重新尝试。
- 曾经 active 后复验失败（primary `.git` 被移走、变成普通目录、祖先索引新增 `160000`、祖先链探测无法判定等）：
  - `activation='lost'`；清空该 workspace 的 candidates/queue/当前 prompt；**清空 transient `evaluated`**；递增 `viewRevision`；
  - 关闭并释放该 workspace 持有的 watcher 订阅（primary/ancestor/admin/父目录），不再产生新提示；
  - 所有 waiter 返回 `{ status:'lost', viewRevision }`；客户端关闭对话框、停止重挂并取消定时器；宿主取消剩余 waiter 和 activation recheck，不安排 one-shot 或周期恢复。
  - **已登记的附加根与 sidecar 不受影响**：不自动删除、不自动撤销授权；`primaryState` 仍独立表示根目录 missing/inaccessible；清理策略不变。
- 恢复触发源：
  - `lost`：只允许用户面板/命令 `list` 或显式重新检测触发；已有 waiter、自动重挂、超时、one-shot 和设置开关重启的轮询都不能触发恢复。开关和激活代次使在途发现失效，旧任务无法发布候选或重建 watcher。
  - `unactivated`：不后台重查，只由面板/命令 `list` 或新的显式 wait 触发。
- 重新激活：primary 完整判据恢复 → `activation='active'`，重建 inventory/watcher，**重新评估所有未在 `prompted` 中的候选**（包括停用前已 `evaluated` 但尚未处理的）；只保留用户明确忽略/处理的 `prompted` 决定，旧 prompt ID 失效，新候选以新 prompt ID 出现；`viewRevision` 递增；旧对话框不会自动复活。
- `lost`/`unactivated` 不订阅该 workspace 的 Registry change 来触发发现或映射核对；已排队但尚未执行的本功能任务失效。专用 cleanup/ignore/reset/reconcile 同样先检查 primary 激活门禁，失败仅返回 inactive/not-eligible，不写 sidecar；既有普通 Remove 仍可使用。新 owner 只在 workspace 显式重新激活后核对其映射，不遍历非 Git workspace 启动任务。
- owner 提交时若 primary/candidate 激活判据已失效 → `worktree/prompt-stale`，不写入。

### 第二十次修订（2026-11-14）

自动发现从**常驻长轮询 overlay** 收敛为**会话激活时一次只读检查 + 非模态 Toast + 显式确认 Dialog**，并新增按候选 key 的提醒延迟（snooze）。授权语义不变：不自动添加、不自动删除根，`addNew` 仍是唯一写入路径，owner 的完整复验与 `worktree/prompt-stale` 行为沿用前文。本节是 §1、§3.3、§4.2–§4.4、§7 与 §9 中**提示触发、呈现与提醒节奏**的现行规则；这些条款里与「客户端常驻长轮询」直接相关的表述由本节取代，其余边界继续有效。

#### 20.1 触发收敛

- 自动检查只在「客户端当前 session 从空/其他变为一个有效 session」时发生一次：打开、切换、新建 session 后首次进入都算一次激活。
- 该次激活调用一次 `worktreePrompt(sessionId, { fresh: true })`：有 fresh 候选就显示 Toast，没有就什么都不显示。
- **不启动 `worktreePromptWait`**；只有用户点「查看」打开 Dialog 后才启动（见 20.8）。
- 同一 session 的页面重挂不重复检查：该 session 看过的候选已由 `seen` 写入 Host `offered` 认领，`fresh` 因此为空。

#### 20.2 禁止的自动触发

下列事件都不得发起 fresh 检查、不得自动弹 Toast 或打开 Dialog：

| 触发点 | 本轮结论 |
| --- | --- |
| 页面重挂到同一 session | 不检查：该 session 的候选已由 `offered` 认领 |
| 切换设置开关重新开启 | 不检查：开关是能力门，不是提示时机 |
| Workspace Folders 面板 `list` | 不自动弹 Toast：面板 `list` 仍按 §4.4 承担显式恢复职责，但不发起 fresh 检查 |
| 面板 action 的 `worktrees.notify()` | 不自动唤醒：通知只服务面板自身刷新，不重挂自动检查或 wait |
| 新 worktree 的 `fs.watch` 事件 | 不检查、不提示 |
| 20 秒定时器、窗口 focus、重连退避 | 不检查：常驻轮询消失后不再有这些恢复源 |

**新 worktree 不要求即时提示**：它会在「下一次 session 激活」或用户显式「查看」时因 fresh 重新出现——未被 `offered` 认领的新 key 不在抑制集合里，因此立即可见。这是刻意的取舍：本功能是建议，不是实时通知。

#### 20.3 UI：非模态 Toast 与显式 Dialog

- Toast 是**非模态**的：无 backdrop、无 focus trap、不阻塞页面和输入框；默认常驻、不自动消失。
- 文案 A/B 中性：「发现 {count} 个可添加的工作目录」。只有 A、只有 B 或 A/B 同时存在都用同一文案，不暴露候选类型。
- 操作：「查看」「稍后（下拉：直到出现新 worktree（默认）/ 7 天 / 30 天）」「×」。「×」只关闭 Toast；提醒延迟只来自「稍后」下拉，不打开 Dialog。（第二十一次修订删除「×」并更换落点，现行规则见下文。）
- 只有「查看」才打开现有 `WorktreePrompt` Dialog。
- A（主 checkout）与 B 走同一套 Toast + Dialog，不单独自动弹；Dialog 列表仍默认只勾选 `kind='worktree'`，A 保持显式勾选。类型、`effectiveAccess` 与共享元数据披露留在 Dialog 内。
- Toast/Dialog 的生命周期属于显示它的 session 激活：切换 session、关闭设置或重新打开 Dialog 都会作废旧激活的异步完成；旧的 snooze/resolve 响应不得关闭或改写新生命周期的 UI（§20.11 第 12 条）。

#### 20.4 `worktreePrompt` 的可选 `fresh`

端点形状：

```text
worktreePrompt { sessionId, fresh? } → { prompts, viewRevision }
```

- `fresh?: boolean`，缺省 `false`，strict：多余字段拒绝。
- `fresh: false`：返回全部可见候选（Dialog 用），行为与既有视图查询一致。
- `fresh: true`：只返回「不在本 Host `offered` 集合、且不被当前 snooze 覆盖」的候选；**纯查询、无副作用**——不写 sidecar、不写 Registry、不改变 `offered`/`prompted`/queue、不建 watcher、不延长 waiter。
- 该次调用触发的首次激活是**被动的（passive）**：只读`resolveRepo` 与 sidecar 读取、只重建候选队列；**不安装 watcher、不调度 owner 侧 `reconcile`、不改写 sidecar**。持久发现（watcher + 映射核对）只在首个显式请求（打开 Dialog 的 `prompt()`、`worktreePromptWait`、面板 `list`、reset）时开始，之后维持原行为。
- 每次 `fresh: true` 在过滤前重读 owner 当前的提醒投影（只读 sidecar op）：snooze 是共享工作区状态，不重读会让本 Host 忽略另一个 Host 刚写入的延迟（§20.7）。
- `prompt()` 内部的 `ensureWorkspace` 使用 `'first'`，不得用 `'explicit'`：自动检查不得复活 `lost`；`lost` 仍只由面板/命令显式 `list` 或显式检查恢复（§4.4 不变）。
- 返回形状仍是 `{ prompts, viewRevision }`；候选为空时 `prompts: []`，客户端不显示 Toast。

#### 20.5 `worktreePromptSeen` 与 Host 内存 `offered`

```text
worktreePromptSeen { sessionId, promptIds: string[] } → { seen: number }
```

- 只把命中当前 queue 且仍 eligible 的候选的 discovery key 加入 Host 内存的 `WorkspaceState.offered`；失效 id 静默忽略。
- 不写 sidecar、不写 Registry、不改变授权；不要求 owner 队列（纯 Host 内存操作）。
- `offered` 按 workspace 共享；`reset` 清空；`disposeAll`（开关关闭/卸载）清空；Host 重启自然清空——允许重新提示一次，是可接受的降级；不持久化。
- 客户端在 Toast 显示后调用一次 `seen`，Dialog 打开后也调用一次（把 Dialog 中看到的候选一并认领）。

#### 20.6 snooze：客户端与线协议

- 客户端新增 `client.snooze(sessionId, promptIds, choice, signal)`。
- `worktreePromptResolve` 扩展：`action: 'add' | 'dismiss' | 'snooze'`，`snooze?: { mode: 'until-new-worktree' | '7d' | '30d' }`。
- 双端校验：`snooze` 只能与 `action: 'snooze'` 同时出现；`action: 'snooze'` 必须带 `snooze`；`dontRemind` 只能与 `action: 'dismiss'` 同时出现。
- 客户端永远不发送 keys/path：keys 由宿主从 `promptIds` 对应的当前记录派生。
- 宿主仍按现有逻辑复验 session、mode、switch、queue 与候选是否仍 eligible；失效 id 进入 `skipped`。有效 id 派生 discovery keys 写入 sidecar 的待处理提醒集合（`snoozes`；合并规则见 §20.7）；不写 Registry、不加入 `prompted`——候选仍留在队列，用户之后还能在 Dialog 里添加。返回形状复用 `WorktreeResolveAnswerView`。
- sidecar 写失败时内存生效，Toast/Dialog 仍可关闭；降级与现有 `ignore` 一致（memory-only）。

#### 20.7 sidecar `snooze` 与生效规则

文档形状（`version` 仍为 1；字段为**待处理提醒记录的列表**）：

```ts
interface WorktreeSnooze {
  mode: 'until-new-worktree' | 'until'
  until?: string   // ISO 时刻；仅 mode === 'until' 时存在
  keys: string[]   // 宿主从 promptIds 派生
  at: string       // 写入时刻
}
```

- `WorktreeSidecarDocument` 增加可选 `snoozes: WorktreeSnooze[]`；`WorktreeSidecarView` 暴露 `snoozes`（始终是数组），`sidecarViewOf`/`parseSidecarView` 同步。字段名从第二十次修订早期的单对象 `snooze` 迁移而来：读侧同时接受旧字段并按一条记录处理，写侧只写 `snoozes`。
- `readSidecar` 解析失败时按**单条记录**宽容：坏记录丢弃、其余记录与 `ignored`/`worktreeRoots` 保持可读，不因一个可选 UI 字段损坏而拒绝整个 sidecar。
- `worktreeSidecar` 增加 `{ op: 'snooze', snooze }`（一次一个记录），只在 owner 串行队列内写，仍走 `requireWorktreeMutation`/`worktreeGate`；inactive/开关关闭/authority 不可用时拒绝且不写。owner 把它**按 key 合并**进待处理集合：本次选择点名的 key 被新记录取代（操作者刚对它们重新表态），旧记录中**未被点名的剩余 keys 保留原期限与原 `at`**（部分重叠时把旧记录拆成一条残余记录，而不是整条删除）——两个 Host 可能持有覆盖不同候选集合的提示，整条删除会丢掉没人重新选择过的期限。完全被覆盖的记录才消失，不相交的记录原样保留；集合上限 `MAX_SNOOZE_RECORDS = 32`，超出时丢最旧的记录；**宿主观察到该淘汰时必须把它的 keys 从 `offered` 释放**，否则被淘汰的定时选择会在本 Host 生命周期内退化为永久抑制（PR #55 review）。
- `ignore`/`reconcile`/映射增删必须保留 `snoozes`。
- sidecar 的 `reset` 同时清空 `ignored` 与 `snoozes`；没有可清内容时仍不制造 revision。
- 生效规则：
  - 每条记录独立到期：`until` 在 `Date.now() < until` 时抑制它自己的 `keys`；`until-new-worktree` 永久抑制它自己的 `keys`。所有记录按并集抑制。
  - `until-new-worktree`：出现的新 key 不在任何记录的 `keys` 中，故立即可见（旧 key 若已被 `offered` 也不会重复提示，不要求主动清除过期记录）。
  - 宿主把 `7d`/`30d` 用**宿主时钟**换算成 `until`，不使用浏览器时间。
  - **到期释放**：某条 `until` 到期后，宿主在内存中丢弃该记录并把它的 keys 从 `offered` 释放，下一次自动检查会重新提示同一候选，而其它未到期的记录照常抑制——操作者先被 `seen` 认领、再选「7/30 天后」的浏览器顺序不会让提醒永久沉默；sidecar 不因到期而写入（不要求主动清理），重启后按同样的到期规则生效。**释放与「谁先观察到到期」无关**：自动检查读内存记录、以及任何显式请求（面板 `list`、确认、cleanup）从 sidecar 读回该记录时，只要观察到已到期都必须先释放 keys 再丢弃记录；否则记录已被丢弃、下一次自动检查没有可到期的记录，候选会一直被 `offered` 隐藏到 reset 或 Host 重启。**同一条记录的同一个 key 只释放一次**：sidecar 有意保留过期记录，所以后续每次读取都会再次看到它；重复释放会删掉操作者在「重新提示」之后通过 `seen` 又一次做出的认领，导致下一次 session 激活重复提示。Workspace 内存按**延迟身份 + 单个发现 key** 记录已释放的认领：身份是 `mode`/`until`/`at`（**不含 key 集合**），因此按 key 拆分出的残余记录（身份不变、keys 变少）不会被当成新记录再次释放；真正的新选择 `at` 不同，到期时照常释放自己的 keys（PR #55 review）。
  - `reset` 的「无内容不写」判断必须针对**原始文档**（同时看 `ignored` 与 `snoozes` 是否为空）：只清 snooze 的 reset 也必须落盘，否则重启后旧延迟复活。
  - **共享工作区的读取时机**：snooze 记录是 per-workspace 共享状态，而 snooze 写入不改变 Registry roots、不会触发 Registry 变更刷新。因此每次 `fresh: true` 自动检查在过滤前**从 owner 重读当前 `snoozes` 投影（只读 sidecar op，不写、不建 watcher）**，否则另一个 Host 刚做出的提醒决定会被本 Host 的陈旧内存忽略。

#### 20.8 `reset`、开关与 Dialog 生命周期

- `worktreePromptReset` 继续清空 `prompted`/`ignored`/queue/`evaluated` 并重新 inventory，并额外清空 `offered`/`snoozes`（内存 + sidecar）；开关关闭或 workspace inactive 时仍不写 sidecar。
- Dialog 打开时调用 `worktreePrompt(sessionId)`（不带 `fresh`）拿全量可见候选，然后才启动 `worktreePromptWait(sessionId, { seenViewRevision })`。
- Dialog 关闭立即 abort；`prompt`/`prompts` 更新列表、`stale` 关闭、`lost`/`unactivated` 关闭并停止；X/ESC 关闭不写任何状态。
- 「添加所选」继续走 `resolve('add')`，owner 的完整复验不变。
- 「稍后 / 永久不再提醒」批量必须检查 `resolve`/`snooze` 响应里的 `skipped`：候选在渲染 Dialog/Toast 之后发生变化时，宿主的该行决策**没有落盘**，客户端不得直接关闭。Toast 只为未处理行保留提示（用刷新后的 id）；Dialog 保留刷新后的行、行错误与 skipped 计数（与「添加所选」一致），供操作者重试。否则 `seen` 认领会没有期限地压制该候选（PR #55 review）。

#### 20.9 不变的授权语义与非目标

- 不自动添加、不自动删除根；客户端永远不发送 path/key/`primaryRoot`。
- owner 的完整复验、`addNew` 唯一写路径、`worktree/prompt-stale` 行为保持不变。
- `danger-full-access` 不提示；A 仅 `workspace-write`；B 在 `read-only` 仍可见。
- 实验性开关默认关闭、缺失 Settings 视为关闭、空态 pass-through 不变。
- 非目标：不做 repo（common）级去重（状态仍按 `primaryKey`/workspace 存储）；不移除 `worktreePromptWait`（Dialog 打开时仍用）；不依赖 `ctx.worktrees` 或 forge 事件；不新增 DSH 版本分支、不改上游包与支持矩阵；不把 snooze/`offered` 用于授权、不写入 Registry 授权数据；不改 owner 的 `addNew`/`removeForDeletedWorktree`/`probeAdd` 校验。

#### 20.10 契约清单变化

```text
worktreePrompt        { sessionId, fresh? }                                 → { prompts, viewRevision }
worktreePromptSeen    { sessionId, promptIds: string[] }                     → { seen }
worktreePromptResolve { sessionId, promptIds, action, dontRemind?, snooze? } → WorktreeResolveAnswerView
worktreePromptWait    { sessionId, seenViewRevision? }                       → WorktreePromptWaitResult   // 仅 Dialog 打开时
worktreePromptReset   { sessionId }                                          → { cleared }
```

- `worktreePrompt` 增加 `fresh`；新增 `worktreePromptSeen`；`worktreePromptResolve` 增加 `action: 'snooze'` 与 `snooze`。
- 双端 schema 同步：strict，拒绝多余字段；`promptIds` 必填、去重、上限 64。
- 64 上限属于**请求批次**：响应必须能携带完整可见列表（发现不设候选上限），否则客户端会整份拒绝、提示完全不出现。`WorktreeClient` 对 `seen`/`resolve`/`snooze` 按 64 个 id 顺序分批，并合并答复（`seen` 求和；`resolved`/`skipped` 合并；`viewRevision`/`prompts` 取最后一批）。
- `worktreePromptReset`/`worktreeRootsCleanup` 形状不变；`WorktreePromptView` 不新增字段。

## 来源与验证

迁移自 ADR-0039 原文（2026-11-08 创建，经第十七至第二十六次修订）。验收证据与实施状态以[路线账本](../plans/active/2026-09-12-multi-root-workspace.md)与相关实施计划为准。

## 限制

本文件为历史参考，不替代 ADR-0039 的决策、授权或清理资格判定。
