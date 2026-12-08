---
schema: 1
id: ref-adr-0039-security
type: reference
status: historical
lang: zh
date: 2026-11-08
---

# ADR-0039 安全、契约与失败方向

## 范围与适用版本

本文件是 [ADR-0039](../decisions/ADR-0039-worktree-aware-root-suggestions.md) 的从属参考，收录 删除生命周期与清理资格、线协议契约、安全边界、失败方向与插件级开关。适用版本、授权与生命周期边界与 ADR-0039 相同；本文件不独立表达决策。

## 技术参考

### 6. 发现、确认与删除生命周期

#### 6.1 删除信号与清理资格（L1 / P1-4）

- `<common>/worktrees/<id>` 消失（`git worktree remove` / `prune`）→ `unregistered`。
- B 根的 worktree 目录缺失（手动 `rm -rf` 等）→ `directory-missing`。
- admin `gitdir` 指向新路径（`git worktree move`）→ `moved` / `changed`。
- 三者任一且映射存在 → 状态为 deletion 信号；三者都正常 → `active`。
- **清理资格收窄为 `record.path` 被确认缺失**（`ENOENT`/`ENOTDIR`），或 `moved` 且旧路径缺失。仅 admin 缺失而 `record.path` 仍存在（`unregistered` / orphan / changed）**不是** cleanup-eligible：它可能是一个被 `git worktree repair` 修好的有效 checkout，或无法判定的目录；面板只提供普通 Remove。
- 这是对 L1 “两者都算删除信号”的细化：两者都改变状态，但清理动作只对“路径本身已确认缺失”开放，避免误删活跃 checkout。

#### 6.2 面板显示，不弹窗，不自动清理（L2/L3/L7）

- Workspace Folders 对话框对 deletion 状态的 B 根显示徽标/副行：“Worktree deleted” / “Worktree directory missing” / “Worktree moved” / “Worktree unregistered”。（2026-11-16：`cleanupEligible` 行不再显示行内状态副行，拟由 [ADR-0045](../decisions/ADR-0045-worktree-cleanup-panel-ui.md)（Proposed）取代该呈现要求；不可清理状态保持本行。）
- 只有 `cleanupEligible`（路径确认缺失）的行显示 `...` → “Clean up additional root”；批量“Clean up deleted worktree roots (N)”也只统计这些行。`cleanupEligible` = 映射存在 + `record.path` 确认缺失 + `rootAddedAt` 与当前 `addedAt` 一致；`unregistered` / `changed` 且路径仍存在、或 addedAt 不一致的行保留普通 Remove，由用户显式确认。
- 点击后可在面板内做一次**用户主动的**确认（不是自动弹窗），再调用清理端点。
- **没有 overlay 清理对话框**；“不再提醒” checkbox 只存在于 A/B 发现对话框。（2026-11-16：该确认形态拟由 [ADR-0045](../decisions/ADR-0045-worktree-cleanup-panel-ui.md)（Proposed，接受后生效）取代——改为覆盖在面板上的确认 Modal；清理资格、授权与 owner 复验不变。）
- **永远不自动清理**：服务不会在删除事件上调用 `registry.removeForDeletedWorktree`；只有用户点清理按钮（或显式命令）才删除。
- 清理只允许删除 mapped、`cleanupEligible` 的 B 根；A 根与用户手动添加/revive 的根永不进入。

#### 6.3 提示的确认必须复验（P1-2 / P1-3）

- 每个 prompt 保存快照，primary 与 candidate 分开：

  ```ts
  interface PromptSnapshot {
    primaryKey: string
    primaryRoot: string
    primary: {
      shape: 'main' | 'linked'
      canonical: string
      common: string
      adminId?: string
      adminGitdir?: string
      adminHead?: string // A 绑定 primary 的 admin HEAD
      rootIdentity?: FileIdentity
      adminIdentity?: FileIdentity
    }
    candidate: {
      kind: 'main-checkout' | 'worktree'
      canonical: string
      common: string
      adminId?: string
      adminGitdir?: string
      adminHead?: string
      rootIdentity?: FileIdentity
      adminIdentity?: FileIdentity
    }
    promptKey: string
  }
  ```

  B 的 `promptKey` 是 `CandidateKey`；A 的 `promptKey` 是 `main-checkout\0<canonical common>`。B 可以从普通主仓库发起（`primary.shape='main'`），所以不能要求 `<primaryRoot>/.git` 指向 admin。

- **checkout 文件系统身份（P1，复审十一）**：`FileIdentity = { dev, ino, birthtimeMs? }`。enqueue 时用 trusted fd 以 `O_DIRECTORY|O_NOFOLLOW` 打开 canonical root 目录与 admin 目录（`shape='main'` 的 admin 为 common `.git`；A candidate 的 `rootIdentity` 为主 checkout 根目录身份，admin 身份来自 linked primary），对同一 fd `fstat` 记录 `rootIdentity`/`adminIdentity`。owner 提交前重新打开同一 canonical 目录并比对；目录缺失、变成 symlink/非目录、或 `dev/ino`（可用时含 `birthtimeMs`）变化 → `prompt-stale`。这能区分“删除后在同一路径用同一提交/同一 adminId/同一 HEAD 重建”的 worktree；检查仅限提交前，不改变已登记根的路径级恢复策略。平台无法提供稳定 file ID（如 Windows 无 `ino`）时使用原生 file ID；取不到则不发提示/直接 `prompt-stale`，不回退到仅路径比较。
- resolve 时：
  1. 重新解析 session 的 primaryRoot 与 mode；
  2. 重新 `resolveRepo`，B 重算 inventory，A 重算 §1 的主 checkout 候选（`dirname(common)`，并要求 `<main>/.git` 仍 canonical 指向该 common）；
  3. 按 `promptKey` 找到候选；`primary` 或 `candidate` 任一变化 → `worktree/prompt-stale`；
  4. 候选不再 eligible → `worktree/prompt-stale`；
  5. 只有全部一致才进入 `addNew`。
- **只新建，不 revive**：Registry 新增内部方法 `addNew(primaryRoot, { path, access, expected })`，在 owner 串行队列内先复验 `expected` 再校验/写入：
  - `expected` 含 `primary` 与 `candidate` 两部分；`primary` 描述 session 的 primary root（`shape`/canonical/common/admin/`rootIdentity`/`adminIdentity`），`candidate` 描述用户确认的目标（`kind`/canonical/common/admin/`rootIdentity`/`adminIdentity`，以及 B 在 enqueue 时读取的 `adminHead`）。A 的 `adminHead` 属于 linked primary；A 的 `candidate.canonical` 是主 checkout 根，`common` 仍是身份锚，owner 额外复验 `<main>/.git` 与主根目录身份。
  - primary 复验：owner 必须重跑**完整的 primary 激活判据**（2.4），而不是只看 canonical/common。包括 `shape='main'/'linked'`、primary/common/admin 的 HEAD 语法、config/index、以及祖先 submodule probe；**两种 checkout 形态都查祖先 gitlink**（linked worktree 本身也可能是 submodule）；若等待期间 primary 被上级仓库登记为 `160000`，或祖先探测无法判定 → `worktree/prompt-stale`。primary `.git`/common/candidate 未变化不构成通过。
  - B candidate 复验：`candidate.canonical` 仍等于当前 canonical；`kind='worktree'` 时 `<candidate>/.git` 仍是普通文件、指向 `candidate.adminId`（admin 在 `candidate.common/worktrees` 下、`commondir` == `candidate.common`、`gitdir` 指回 `<candidate>/.git`），admin `HEAD` 与 common `HEAD` 通过 HEAD 语法校验，且 admin HEAD 内容 == `expected.adminHead`；**owner 重新打开 canonical root/admin 目录并比对 `rootIdentity`/`adminIdentity`**：目录缺失、变成 symlink/非目录、或 `dev/ino`（可用时含 `birthtimeMs`）变化 → `worktree/prompt-stale`（同路径删除重建会被抓住）；**owner 同时重跑 candidate 激活判据（含祖先 gitlink）**：candidate 在等待期间被上级索引登记为 `160000` 或祖先探测无法判定 → `worktree/prompt-stale`。
  - A candidate 复验按 §1 重跑来源契约：candidate `canonical` 必须等于当次快照的 `dirname(common)`、`common` 仍等于该快照的 common、`<main>/.git` 仍是 canonical 指向该 common 的真实目录，并比对主根目录身份及 primary 的 admin HEAD。
  - owner 在串行队列内重新读取一份元数据快照（config/HEAD/admin 指针；不启动 Git），重跑上述 primary 和对应类型的 candidate 判据。失败或 owner 看不到候选路径 → `worktree/prompt-stale`。
  - 任一变化 → `worktree/prompt-stale`，不写入。
  - **校验与写入使用同一个 canonical 值**：owner 只 canonical 化一次，把该值作为 `addNew` 的 `path` 与最终记录路径，不在复验后从客户端/字符串重新解析；`recordedPath` 就是这个值。
  - 复验通过后使用与 `add` 相同的校验（protected paths、`primary-overlap`、nested、limit）；若已存在同路径记录（按 canonical 或 stored 拼写任一命中，任何状态）→ `duplicate`/`already-registered`，**不 revive、不改 access、不更新既有记录**；
  - 成功时返回实际新建的记录与 owner 快照代次 `{ id, path, addedAt, registryEpoch, registryRevision }`；B 的 sidecar 条目记录该 owner 快照代次，供后续核对与跨 epoch 诊断。
- 服务只用 `addNew` 为 A/B 建根；`duplicate` 视为“已存在，按手动根处理”，**不写** `worktreeRoots` 映射。这样 cleanup 永远只追踪本功能新建的 B 根，不会误删手动记录或 revive 的记录。
- **确认与提交之间的竞态**：即使服务侧已复验，owner 队列仍可能被阻塞；`addNew` 的 `expected` 复验必须在 owner 串行队列内执行。验收覆盖：
  - **主仓库正常添加 B**：`primary.shape='main'`，`candidate.kind='worktree'`；owner 分别复验 primary `.git` 目录与 candidate `.git`/admin，成功。
  - **等待 owner 队列时移走 B、原路径重建普通目录**：`candidate.canonical` 不变，但 `<candidate>/.git` 消失；candidate 复验失败 → `prompt-stale`，不添加。
  - **无效 admin（无 HEAD）**：admin 与外部普通目录 `.git` 互指、`commondir` 正确但无 `HEAD`；inventory 的 `admin/HEAD` 结构校验失败，不入队；若 owner 前被删除/替换，`admin/HEAD` 复验失败 → `prompt-stale`。
  - **index/对象 symlink**：父 `.git/index` symlink 或 `objects/<prefix>` symlink；index 用 `O_NOFOLLOW` 打开、同 fd `fstat`、插件解析，拒绝 `link`/`sdir`/`040000`；**不运行 `ls-files`**，因此 `core.fsmonitor` 不执行；v1 不解析 commit 对象，`objects` symlink 不读取；断言外部文件没有被读取。
  - **等待 owner 队列时把候选替换为指向另一目录的 symlink**：candidate canonical 变化 → `prompt-stale`。
  - **A 的来源变化**：等待期间切换 common、替换同路径 common/admin，或使 admin 不再指回 primary → `prompt-stale`；无 Registry 写入。
- `add` 仍保留给命令/面板的显式 revive 语义。

#### 6.4 清理资格的 owner 复验（复审三 P1-4 / 复审四 P2）

- `removeAt()` 只按引用删除，没有“必须仍符合清理条件”的判断；临时离线的 worktree 在用户点击前恢复、或主仓库迁移后 `git worktree repair` 让旧 admin 消失但原 checkout 仍有效时，都会被误删。新增内部方法：

  ```ts
  removeForDeletedWorktree(primaryRoot, {
    rootId, expectedPath, expectedAddedAt
  })
  ```

- 在 owner 串行队列内：
  1. 重新分类；按 `rootId` 找到记录，要求 `samePath(record.path, expectedPath)` 且 `record.addedAt === expectedAddedAt`；不匹配 → `not-eligible`（revive 会保留 id/path、只更新 addedAt，因此必须绑定 addedAt）。
  2. 对 `record.path` 做路径防护后 `lstat`：
     - 确认缺失（`ENOENT`/`ENOTDIR`）→ 进入删除；
     - 无法访问（`EACCES`/`EPERM`/网络/设备）→ `not-eligible`，不把“无法访问”当作“已删除”；
     - 存在 → **不删除**；读取 `record.path/.git`（带 2.2 防护）判断它是否仍是有效 checkout：
       - `.git` 文件/目录仍指向有效 admin 与 common，或无法判定 → `not-eligible`；面板保留普通 Remove；
       - 只有 `record.path` 不存在才允许清理。
  3. **旧 admin 缺失本身不是清理依据**：主仓库迁移 + `git worktree repair` 后，旧 admin 可以消失而原 checkout 仍有效并指向新的 common；必须以 `record.path` 的存在性为准。
  4. 通过后才删除记录。
- 如果 worktree 已恢复、或路径存在但 `.git` 无法判定，owner 返回 `not-eligible`；面板提供普通 Remove，由用户显式确认。`changed` 状态不自动清除，也不自动转为 `active`。
- `worktreeRootsCleanup` 的 `rootIds` **必填**（面板先列出待清理条目，再提交精确 id 集合）；Host 逐个复验，返回每个 id 的结果（removed / skipped + code）。批量确认对应明确的条目，不做隐式“清理所有”。
- sidecar 映射参与决定“哪些登记可以清理”，但不构成删除授权：owner 仍按 `rootId + path + addedAt + 最新 record.path 状态` 复验；rootId 不存在、path 不匹配或 addedAt 不一致 → `not-eligible` 并 prune。
- 普通面板 Remove 继续用 `removeAt`；清理按钮用 `removeForDeletedWorktree`。两者都是用户显式操作。

#### 6.5 清理后与路径复用（L4 残余）

- 用户点清理 → 删除 B 根 + 移除映射 + 清除 discovery ignore。
- 之后同路径再出现 worktree → 重新走 B 提示。
- **残余**：因为清理永不自动，在用户点清理之前旧 B 根仍在；如果同路径出现新目录/worktree，Registry 的 `recordedPath` 路径级恢复仍可能把它标为 `available` 并授权。面板必须显著提示：
  > “该 worktree 已不存在。清理前，同一路径的新目录可能继承此授权。”

  （2026-11-16：该提示的呈现位置拟由 [ADR-0045](../decisions/ADR-0045-worktree-cleanup-panel-ui.md)（Proposed，接受后生效）从列表常驻改为删除确认层；披露义务保留。）
- 要彻底消除，只能自动清理或给 Registry 增加 worktree 身份字段；两者均不在本次范围。这是本决策显式接受的残余。

#### 6.6 ignore 只关发现（L5）

- sidecar `ignored` 只在 A/B 发现入队前检查。
- 删除 worktree 时清除该路径的 ignore，使清理后重建的 worktree 能重新提示。
- 删除流程从不读取 ignore；“不再提醒”不是删除策略。

#### 6.7 workspace 本身被删除（P2-3 / L6）

- `primaryState` 是独立宿主事实，不是从附加根状态推导：

  ```ts
  primaryState?: 'present' | 'missing' | 'inaccessible'
  ```

  - `present`：primaryRoot 的 `stat` 成功；
  - `missing`：`ENOENT`/`ENOTDIR`；
  - `inaccessible`：`EACCES`/`EPERM`/其他错误；
  - 不复用 `unavailable`（store 打不开）。
- A 根可能仍 `available`（主仓库目录还在）而 primary 已 `missing`；`forget` 正是为这种 workspace 级清理服务。
- 面板只在 `primaryState === 'missing'` 时显示 “Forget this workspace”；`inaccessible` 显示错误、不提供 forget。
- `workspaceForget` 在 owner 串行队列内重新 `stat` primaryRoot：`present` → `workspace/not-missing`；`inaccessible` → `workspace/inaccessible`；registry 不可用 → `workspace/registry-unavailable`；只有 `missing` 才删除该 `primaryKey` 的全部记录 + sidecar 文件。
- 命令 `/workspace-folders forget-workspace [path] --yes` 用于非当前/dead workspace；路径按 verbatim 拼写检查；不在当前 session 也可用；`--yes` 是唯一确认。
- **v1 交付边界**：本功能**不交付** `forget-workspace` 的新命令/RPC/owner 删除路径；它是 ADR 记录的未来 Registry maintenance，必须单独计划/需求排期。v1 的删除生命周期只包含 `removeForDeletedWorktree`（B 根清理），不依赖 forget；Plan 与需求必须显式标注该延期。
- **永不自动**；不影响其他 workspace。
- `primaryKey` 是 verbatim 拼写；symlink 创建的 workspace 必须用原 symlink 拼写，不能用 realpath；命令 help 必须写明。

#### 6.8 上限与映射修剪（L9 / P2）

- `maxAdditionalRoots` 继续统计所有存储记录，包括 `missing`/deleted B 根；清理后释放额度。不改 ADR-0014 的计数规则。
- **只能在 owner 同一次队列操作的完整快照上 prune**：active workspace 的服务订阅 `registry.onChange`，durable change 仅触发 owner reconcile；该操作内部取 `RegistrySnapshotView`（展示查询使用只读适配器）：
  - `RegistrySnapshotView = { roots: RootStatus[], available: boolean, epoch: string, revision: number }`；`available=true` 表示 owner（或 owner 经 IPC 确认的 follower 代理）返回的完整快照；epoch/revision 来自同一次响应。
  - follower 路径必须返回**owner 的同一份快照 envelope**（应用后也返回该 envelope），不能应用后回退到本地 `list()`；`registry.available` 的当前状态与返回数组不是同一证明，不得组合使用。
  - 只有当前 owner 队列内成功获取 `available=true` 的完整快照才可 prune；不可用、读取失败、请求 epoch 与当前 owner 不符则不修改。客户端/follower 的旧快照只能用于展示，不能作为提交依据。
  - `registry.list()` 只是内存读取；无缓存/authority 不可用时可能返回空，**不得据此 prune**。面板 `list` 的兜底也必须消费上述完整 envelope。
  - **空 roots 的两种语义**：`available=false` + 空 → 保留映射；`available=true` + 空（owner 确认登记为空）→ 允许删除映射。二者必须分别验收。
  - **队列内核对**：读取当前 sidecar，重新分类并取得本次 owner 完整快照，按 `rootId + path + rootAddedAt` 与登记匹配。匹配则保留（包括 missing 根）；rootId 不存在或 path/addedAt 不一致则仅移除旧映射，不删除 Registry 根。新建、清理、普通 Registry mutation 与本操作共用队列，因此快照与落盘之间不能插入新映射。
  - **跨 epoch**：owner 重启/接管生成新 epoch，revision 从新代次开始，禁止跨 epoch 比较数值。旧映射不是陈旧请求：当前 owner 在上述完整快照下核对，匹配条目重绑当前 `registryEpoch`/`registryRevision`，不匹配条目 prune；更新 sidecar `revision`/`mapRevision`。当前快照不可证明完整则全量保留，不因 epoch 不同删除。旧 epoch 在飞请求仍按 IPC 协议拒绝。
  - `registry.onChange` 只入队合并后的核对任务；核对不写 Registry、不反向触发 Registry change。完全相同的映射不重复写入/递增，避免通知反馈循环。
- authority 从不可用恢复后，下一次 `available=true` 的完整快照再做 prune；期间 `worktreeRoots` 映射保留，专用清理入口不丢。
- 映射 prune 不删除 Registry 根；仍匹配但 missing 的登记保留映射，已删除或已被 revive/替换的旧登记映射按上述三元组核对。

### 7. 契约

- owner IPC 增加 sidecar 查询及 ignore/reset/reconcile 操作；严格 schema、store/epoch/配置绑定和既有内核认证均保留。能力协商及去重答复见[共享 Registry 线协议](../architecture/registry-authority-service.md#3-授权与版本协议)。映射新增/清理由 owner 的 Registry 操作内部完成，不暴露任意文件写入或客户端映射导入接口。
- 新增独立 `WORKTREE_ENDPOINTS` + `worktreeRequestSchema`，在 dispatch 中像 `SKILLS_ENDPOINTS` 一样先分支处理；**不修改** `panelRequestSchema` 的 `.strict()`。
- 新增 `WorktreeResponseMap` 并并入 `WorkspaceResponseMap`；`expectShape` 增加 worktree 分支，不再把所有非 `reveal` 端点按 `RootsView` 解析。
- `RootView` 增加可选 `worktree`：

  ```ts
  worktree?: {
    adminId: string
    path: string
    state: 'active' | 'directory-missing' | 'unregistered' | 'moved' | 'changed'
    cleanupEligible: boolean
  }
  ```

- `RootsView` 增加可选 `primaryState` 与 `worktreeCleanupCount`；`rootViewSchema` 保持非 strict，旧客户端忽略。`worktreeCleanupCount` 只统计 `cleanupEligible`（`record.path` 确认缺失）的行；`RootView.worktree.cleanupEligible` 为 false 时面板只显示普通 Remove。
- 端点：

  ```text
  worktreePrompt        { sessionId }                                            → { prompts, viewRevision }
  worktreePromptWait    { sessionId, seenViewRevision? }                          → WorktreePromptWaitResult   // ≤20s
  worktreePromptResolve { sessionId, promptIds: string[], action, dontRemind? }   → { viewRevision, prompts, resolved, skipped }
  worktreePromptReset   { sessionId }                                             → { cleared }
  worktreeRootsCleanup  { sessionId, rootIds: string[] }                          → { removed, skipped, roots }
  ```

  `prompts` 在单候选时也可以用来查询完整视图；`wait` 才是单/列表分流的地方。`resolved` 项含 `id`/`key`/`path` 与（add 成功时的）`rootId`；`skipped` 项含 `id`/可选 `key`/`path` 与稳定 code。`promptIds` 必填、1–64 个、去重。

- **v1 端点不包含 `workspaceForget`**：该命令/RPC/owner 删除路径延期，见 §6.7；未来单独计划/需求排期。v1 删除只走 `worktreeRootsCleanup` / `removeForDeletedWorktree`。
- **面板 RPC 只在 `connection` + `webServer` 存在的 Web 组合挂载**；headless 不新增浏览器入口，也不要求面板 RPC 路由。Web 验收覆盖宿主/客户端 schema、确认和清理；headless 验收只覆盖组合启动、现有命令与 Registry 行为。
- `WorktreePromptView` 含 `id`、`key`、`kind`、`path`、`primaryRoot`、`access`、`effectiveAccess`、`remaining`、`viewRevision`；`kind` 为 `worktree` 或 `main-checkout`；`path` 在 B 为候选 checkout 路径，在 A 为主 checkout 根；`viewRevision` 是该 session 可见视图的摘要（见 4.2）。
- `WorktreePromptWaitResult` 是判别联合：`prompt`（单候选）、`prompts`（多候选，schema 至少 2 项）、`timeout`（viewRevision，重挂）、`unactivated`/`lost`（viewRevision，停止）、`stale`（viewRevision/reason，seen 视图非空而当前为空）。所有分支禁止 `retryAfterMs`，schema 双端一致；失效 workspace 不走 timeout/stale 自动重挂。
- 客户端只发送 `sessionId`/`promptIds`/`action`/`dontRemind`/`rootIds`/`seenViewRevision`；不发送路径。
- `worktreePromptWait` 在 `seenViewRevision` 变化或 activation 变化时返回；视图从非空变为空返回 `{ status:'stale', viewRevision, reason }`，客户端关闭对话框；正常超时返回 `{ status:'timeout', viewRevision }` 并立即重挂。
- `rootIds` 必填且必须命中 sidecar 映射；否则 `worktree/not-eligible`。不做隐式“全部清理”；Host 在 owner 内用映射的 `path`/`rootAddedAt` 作为 `expectedPath`/`expectedAddedAt` 复验。
- `workspaceForget` 延期，不在 v1 端点清单；其未来契约见 §6.7 的交付边界。
- `worktreePromptWait` 的 `AbortSignal` 由 Connection 透传；客户端断开即移除 waiter。
- `addNew`、`removeForDeletedWorktree` 是 Registry 内部方法，进入 owner 串行队列；follower 经既有 authority IPC 提交。`addNew` 的 `expected` 分开 `primary` 与 `candidate`（`shape`/`kind`/canonical/common/admin/`rootIdentity`/`adminIdentity`/`adminHead`），owner 重跑完整 primary 激活判据（含祖先索引）、candidate 激活判据（含祖先 gitlink）、primary/common/admin HEAD 语法与文件系统身份，**不启动 Git**，通过后才写（不解析 commit 对象）；`removeForDeletedWorktree` 绑定 `rootId + path + addedAt`。新增方法随本包发布，不与旧版插件混用；混装/协议不兼容按 ADR-0009/ADR-0025 的 fail-closed 原则处理，不静默降级。
- `probeAdd` 是 **advisory only**：只用于入队前过滤，不发布 scope、不写存储；`addNew` 仍是唯一权威校验；probe→resolve 之间的 race 由 `addNew` 在串行队列内兜底。`probeAdd` 留在 registry 内，因为 `knownProtectedPaths()` 私有。

### 8. 安全

- 不自动添加、不自动删除；cleanup 只删 mapped、`cleanupEligible`（路径确认缺失）的 B 根。
- 路径只来自宿主；客户端只回传 id。`primary-overlap`、`protected-path`、`nested`、`root-limit-reached` 全部保留。
- 元数据 I/O 先做 2.2 的路径防护，再按 2.4 的 trusted fd/`O_NOFOLLOW`/`O_NONBLOCK` 打开、`fstat`、限量读取；指针文件只接受普通文件；相对路径按 2.3 的基准解析；不启动 Git。
- A 的主 checkout（源码树 + 共享 Git 元数据）与 B 的源码树授权分别披露，并复用现有面板身份边界。用户通过面板明确确认；owner cookie 的身份边界与 BYP-01 一致。[根授权安全修复计划](../plans/completed/2026-11-05-root-authorization-security-fixes.md#byp-01-两条入口与-cookie-链)
- `fs.watch` 事件只是提示；每次事件后重新解析、`probeAdd`、用户确认。
- sidecar 不是授权数据；损坏/丢失只影响提示与清理追踪。
- 不把“无法访问”当作“已删除”：cleanup 在 owner 内复验，inaccessible → not-eligible。

### 9. 失败方向、兼容与默认

- 新增 additive、compat-gated 行 `multi-root-worktrees`；`package.json` 增加 `./worktrees` export；`tsdown` 增加 entry；`cordis.patch.yml` 插入；不静态 import 到 `src/index.ts`。
- 不新增可选 peer；不新增 DSH 版本分支；支持矩阵不变。
- inactive 时零 watcher、零 sidecar、零 scope 变化，保持空态 pass-through。
- 失败方向：
  - `addNew` 成功但 sidecar 映射写入前崩溃 → 根按手动根处理，cleanup 拒绝；安全侧。
  - sidecar memory-only → 重启丢失 ignore/映射；B 根变手动根；授权不变。
  - watcher 失效/超限/`filename null` → degraded reconcile；授权不变。
  - `fs.watch` 事件伪造/丢失 → 最多多一次提示/漏一次提示；每次仍走 registry 校验与用户确认。
  - 元数据打开/解析失败、config 含 `include`/非空 `core.worktree`/启用 `extensions.worktreeConfig` → inactive；不启动 Git、不猜测。
  - 祖先索引路径等价无法可靠判定（非 UTF-8、冲突 mode、平台/config 未知）→ inactive；不把 Unicode 变体当普通嵌套仓库。
  - `worktreePromptWait` 结果必须按 `status` 分支；把 `unactivated` 当 `timeout` 会让首次拒绝持续后台重查，客户端/宿主 schema 均应拒绝歧义形状。
  - authority 不可用或完整快照失败时保留映射；所有写入/修剪由唯一 owner 排序。恢复和跨 epoch 核对见 §6.8，不使用客户端空列表或过期文件覆盖当前映射。
  - primary 激活判据失效 → 曾 active 返回 `lost`，否则 `unactivated`；二者都停止后台动作，释放资源、不写 sidecar、不改既有授权。仅显式操作重新检测，重新评估未处理候选。
  - primary 完整判据失败（含等待期间被上级仓库登记为 `160000`、祖先链探测无法判定）、candidate 元数据快照/HEAD 语法失败、index `O_NOFOLLOW`/格式门禁失败（`link`/`sdir`/`040000`/未知版本）、`objects/info/alternates`/`http-alternates` 非空、submodule 祖先链任一层无法判定或 mode `160000`、`core.repositoryformatversion=1`/`relativeWorktrees`/非 sha1、或 `.git`/admin 指针不一致 → 跳过/`prompt-stale`，不提示、不写 registry；**不启动 Git、不解析 commit 对象、不读外部 index/object**。
  - `addNew` 的 `expected` 在 owner 队列内变化（primary 或 candidate 任一，含 checkout/admin 文件身份与祖先索引）→ `prompt-stale`，不写入；candidate 路径被移走并重建普通目录、同路径删除重建、或 admin `HEAD` 消失/变化也走这条。
  - cleanup 时 worktree 恢复、`record.path` 仍存在但无法判定、旧 admin 缺失但 checkout 仍有效、不可访问 → `not-eligible`；不删除。
- 默认：`promptsRoot` 必填（绝对路径）；父 watcher 开启；删除时清除 ignore；没有自动清理开关。

#### 插件级开关

- 「设置 → 插件 → Multi-root Workspace → 插件详情」新增 **启用 Worktree 附加根建议**（**Enable worktree root suggestions**），与「启用附属根 Skills」同一张配置卡、同样的 Switch 交互，标题旁显示**实验性** Tag（与多根 Auto Review 一致）。独立使用 `multi-root-worktrees.enabled`，**缺省 `false`**，A 与 B 共用；只有显式的持久化 `true` 或 loader `true` 才启用，缺失 Settings 服务视为关闭。Settings 接缝复用 [ADR-0023](../decisions/ADR-0023-multi-root-skill-discovery-and-invocation.md) 的现代行 Config / 旧版 namespace 适配。插件行仍加载但关闭时完全惰性。
- 关闭即时停止当前 Host 的发现、后台 watcher、重查和专用清理，唤醒 waiter、关闭提示并作废旧 ID。关闭后的新 worktree 请求返回 `worktree/not-enabled`，客户端停止重挂；宿主和客户端同时处理该结果。已确认的普通 Registry 根与 sidecar 决定保留；普通根管理始终可用。各客户端通过现有 Settings form 订阅同一设置变化。重新开启后按当前 live session 重新探测并使用新 ID。先前因 primary 失效进入 `lost` 的 workspace 仍须按 §4.4 显式恢复。
- 调用 Host 在权威恢复之后、实际发送 IPC 前复查本地开关、提示代次、live session 和候选快照。Registry owner 在队列内完成最后一次异步 Registry 读取之后、开始持久化之前复查自己的开关和提交条件。跨 Host 已送交 owner 的确认按 owner 队列结果对账。关闭当前 Host 的设置不会回滚已提交的确认，也不会更改其他 profile 的配置。B 的 P3 只读预览仍遵循实施计划中的写入门禁。
- **客户端信号区分“未知”与“关闭”**：`installSkillsSettingsCard()` 返回的 `enabled()` 只在已绑定、`status === 'ready'` 且已发布布尔值的 form 上按值抑制 overlay；没有 form（例如 loader `enabled: true` 但浏览器组合没有 `configForms`/`settingsScope`）、form 未 ready 或 unavailable 一律视为未知，照常轮询，由宿主的 `worktree/not-enabled` 结束循环。缺失的浏览器 form 不得被读成“关闭”。
- **owner 开关 fail closed**：`multi-root-worktrees` 行在 init 时安装 `setWorktreeGateProvider()`、dispose 时清除；provider 缺失（行未挂载或已销毁）一律按**关闭**处理，只有显式 `true` 才允许 `addNew`、`removeForDeletedWorktree` 与 sidecar mutation。read 形状的 sidecar 操作不受此门禁影响。缺少 owner 开关不是放宽授权的理由。

## 来源与验证

迁移自 ADR-0039 原文（2026-11-08 创建，经第十七至第二十六次修订）。验收证据与实施状态以[路线账本](../plans/active/2026-09-12-multi-root-workspace.md)与相关实施计划为准。

## 限制

本文件为历史参考，不替代 ADR-0039 的决策、授权或清理资格判定。
