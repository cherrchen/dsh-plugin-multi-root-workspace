---
schema: 1
id: ADR-0039
type: adr
status: accepted
lang: zh
date: 2026-11-08
amended_by: ["ADR-0045"]
---

# ADR-0039: Worktree 感知的附加根建议、Git 元数据授权与删除生命周期

已接受（2026-11-16 第二十六次修订；2026-11-15 第二十一至二十五次修订；2026-11-14 第二十次修订；2026-11-10 第十九次修订；2026-11-09 第十八次修订与同日实施审计返工 R1–R6）。A 的目标是主 checkout 根，开关实验性、默认关闭；自动发现收敛为会话激活时一次只读检查 + 非模态 Toast，用户点「查看」后才打开单/多候选确认 Dialog。本文记录设计，实施与验证状态以[路线账本](../plans/active/2026-09-12-multi-root-workspace.md)为准。2026-11-16：面板清理确认、deletion 徽标呈现与路径复用提示位置拟由 [ADR-0045](./ADR-0045-worktree-cleanup-panel-ui.md)（Proposed，待外部评审；接受后生效）取代，授权、分类、清理资格与生命周期结论不变。

## 背景

### 1. 问题

当 Session 的 workspace 本身是一个 Git linked worktree 时，`.git` 不是目录，而是指向主仓库的 `worktrees/<id>` 的文件：

```text
<workspace>/.git              → 文件：gitdir: <main>/.git/worktrees/<name>
<main>/.git/worktrees/<name>  → 目录：含 commondir，指向 <main>/.git
```

`git add` / `git commit` 会写 linked worktree 私有 admin 下的 `index`、`HEAD` 等数据，也会写 common git dir 下的 `objects`、`refs` 和共享 reflog。若 common 在 primary root 之外，模型可能反复申请 `danger-full-access`。[Git worktree 手册](https://git-scm.com/docs/git-worktree#_details)

同时，worktree 是临时目录：它会被 `git worktree remove`、`prune`、手动删除或移动。已经登记为附加根的 worktree 根随后会变成 `missing`，占用 `maxAdditionalRoots` 额度，并在面板中留下记录。

因此本决策同时覆盖两件事：

- **发现与授权**：何时提示登记共享 Git 元数据目录（A）或另一个 linked checkout（B）；
- **删除生命周期**：worktree 消失/移动后，已登记根如何呈现、如何清理，以及哪些清理**永远不自动发生**。

### 2–4 现有模型与复审事实

Workspace 模型、worktree 插件默认 pool、Registry 的 missing/恢复语义，以及复审二至复审十五验证的数十条边界事实见[证据与复审事实](../reference/adr-0039-evidence.md)。它们共同限定 v1 的激活门禁：不启动 Git、只解析受控元数据快照，任何无法证明的身份一律 inactive。

### 5. 约束与非目标

- **先交付 B 的完整行为，再接入 A**。A 使用 §1 的 common 来源契约；A/B 都不依赖 `ctx.worktrees` 或默认 pool 路径。
- **不启动 Git、不运行 `git worktree list`**；候选由受控 inventory 逐个枚举；每个候选必须通过 2.4 的元数据快照（指针/config/HEAD/objects/refs）、primary/common/admin 的 HEAD 语法校验与 `admin/HEAD` 结构校验，并属于同一 common；**不解析 commit 对象**。
- **只支持 `core.repositoryformatversion=0`**：`extensions.relativeWorktrees=true`、`--relative-paths` 产生的版本 1、`sha256`/其他 objectFormat 都 inactive；`--relative-paths` 布局不在 v1 范围。
- **不支持 submodule（两种形态，以及“linked worktree 本身被登记为 submodule”）/ `--separate-git-dir` 主 checkout / bare repo / 启用 `extensions.worktreeConfig` 的布局**：`.git` 文件没有 `commondir` 时 inactive；旧式 `.git` 目录**与** `.git` 文件 + `commondir` 的 linked worktree 都用**所有祖先仓库 + 完整相对路径**的 index mode `160000` 判定，任一层命中即 inactive、阴性继续更外层；common 的 `core.bare` 为 true 时 inactive；extension 为 true 时 inactive。**从 `--separate-git-dir` 派生的 linked checkout（`.git` 文件 + `commondir`）支持 B**（但若被祖先登记为 `160000` 则 inactive）；主 checkout 自身 inactive，派生 checkout 的 A 资格另按 §1 判断。
- **对象/index 边界**：v1 不解析 commit 对象、不读 `objects`；`objects/info/alternates`/`http-alternates` 仍防御性拒绝；父 index 路径由指针/gitdir 直接得到（`<gitdir>/index`），用 `O_NOFOLLOW`/`O_NONBLOCK` 打开、同 fd `fstat`、限量读取，由插件解析 header/entries/extensions：`link`（split）/`sdir`（sparse）/`040000` 目录条目/version 非 2–4/解析失败 → inactive；`core.splitIndex`/`core.sparseCheckout`/`index.sparse` 也拒绝；**不运行 `ls-files`**，直接按字面完整路径查 `160000` 条目。
- **parent probe 边界**：从 `dirname(root)` 向上遍历**所有**祖先 `.git`；每层只读 `.git`/config/index；任一层 config include/core.worktree/extensions 或探测失败 → 无法排除 gitlink → inactive；用该层根到 root 的完整相对路径按 2.4 的平台等价规则查 index，命中 `160000` 即 inactive，阴性继续更外层。
- **workspace `.git` 门禁先执行**：普通仓库子目录/worktree 子目录在第一道门禁直接退出，不进入祖先探测。
- **不覆盖普通仓库子目录 workspace**：只有 `<primaryRoot>/.git` 本身存在（目录，或带 `commondir` 的文件）才启用；`.git` 只在祖先目录时整段 inactive。
- **不自动添加、不自动删除**；不改 `primary-overlap`；不改 `maxAdditionalRoots` 计数。
- **不修改上游包**，不新增 DSH 版本分支。

## 决策

### 决策摘要

完整设计、激活判据、状态机、契约与安全边界分别见[生命周期与持久化](../reference/adr-0039-lifecycle.md)、[安全、契约与失败方向](../reference/adr-0039-security.md)、[提示模型与 UI 呈现](../reference/adr-0039-ui.md)。要点：

- **A：主 checkout 授权（B 完成后）**。linked checkout 本身是 session primary root 且会话为 workspace-write 时，可在用户显式确认后把 `dirname(canonical common)`（主 checkout 根）登记为附加根；默认 pool 的 worktree 因 `primary-overlap` 永不提示 A。`--separate-git-dir` 时提示显示实际路径并明确歧义。A 不进入 `worktreeRoots`，linked worktree 删除不触发 A 清理。
- **B：worktree 发现（先实施）**。从 `<common>/worktrees/<id>/gitdir` 枚举所有 linked checkout，不区分创建者；候选必须绑定同一 common、双向指针一致、HEAD 与元数据快照通过校验。B 的授权范围是 worktree 源码树，共享 Git 元数据按 A 单独确认。
- **提示与触发**：仅在 session 激活时做一次只读检查；有 fresh 候选才显示非模态 Toast，用户点「查看」后打开单/多候选确认 Dialog。不启动常驻轮询，不自动弹窗、不自动添加、不自动删除；候选按 common 共享、按 session 过滤。
- **模式与权限**：A 只对 workspace-write 提示；B 对 workspace-write 提示读写、对 read-only 提示只读、对 danger-full-access 不提示。确认 Dialog 的每一行可在 `inherit`/`read-only`/`read-write` 间选择，默认 `inherit`；登记是 workspace 级，其他读写会话可经同一登记获得写权限。
- **激活门禁**：只接受 `<primaryRoot>/.git` 为目录、或带 `commondir` 文件的 linked checkout；只在路径防护与元数据快照校验之后解析元数据。submodule、bare、`--separate-git-dir` 主 checkout、版本 1/`relativeWorktrees`、`extensions.worktreeConfig`、祖先 gitlink、元数据无法证明等一律 inactive。不启动 Git、不解析 commit 对象、不读外部 index/object。
- **状态与持久化**：sidecar 按 `primaryKey` 分文件，只有持有 store-wide lease 的 Registry owner 在串行队列内读写；`ignored` 只服务发现，不是授权数据。
- **删除生命周期**：admin 消失、checkout 目录缺失或 moved 产生 deletion 信号，但清理资格只对 `record.path` 被确认缺失且有匹配 mapping 的 B 根开放；面板需用户显式确认，owner 复验 `rootId + path + addedAt`，服务永不自动清理。
- **默认与降级**：`multi-root-worktrees.enabled` 实验性、默认 `false`；关闭或失效时零 watcher、零 sidecar、零 scope 变化，既有普通根管理不受影响。

### 修订历史

复审修正、首次实施审计修正与第十七至第二十六次修订的原文见[修订与复审历史](../reference/adr-0039-history.md)。其中第二十次修订把自动发现收敛为会话激活时一次只读检查 + 非模态 Toast + 显式确认 Dialog；第二十二次把 worktree 根固定 `inherit` 改为逐行 `access`（默认 `inherit`）；第二十五次加回纯关闭按钮；第二十六次记录面板清理入口与 deletion 徽标呈现拟由 [ADR-0045](./ADR-0045-worktree-cleanup-panel-ui.md) 取代，授权、清理资格与生命周期不变。

## 备选方案

- **只用文本条件（`HEAD` + `config`/`commondir`）做激活，不解析结构。** 复审已验证会把伪 `.git`、伪 admin、bare 派生的 linked worktree 误判为仓库；否决。v1 用插件的元数据快照（config parser + `HEAD`/`objects`/`refs` + admin/common 指针 + parent index parser）交叉校验，不启动 Git。
- **用 `dirname(common)`、`worktree list` 第一条、`ls-files` 或文件名匹配推断 mainRoot。** `--separate-git-dir` + `/unrelated/README.md` 可让这些检查全部通过；否决（复审四 P1-1）。A 只登记经 §1 证明并经用户确认的 common。
- **A 登记整个主 checkout。** 其身份缺少可验证来源，且默认 pool 会触发 `primary-overlap`。A 只登记 Git 写入所需的 common，不以扩大授权绕开重叠校验。
- **用 `git -C <primaryRoot> config --bool core.bare` 判定 bare。** worktree config 可以把 `core.bare` 覆盖为 false；否决（复审三 P1-1）。v1 解析 common 的 config 快照，不启动 Git。
- **只检查 common config、仍允许 `extensions.worktreeConfig=true`。** `<admin>/config.worktree` 的 `include.path` 会被 Git 读取；否决（复审四 P1-2）。v1 由插件解析 common config 快照并直接拒绝启用该 extension 的布局，不启动 Git。
- **只靠调用方复验后把 `{path, access}` 交给 owner。** 确认与提交之间候选可被 symlink 替换；否决（复审三 P1-3）。`addNew` 携带 expected 并在 owner 队列内复验。
- **`addNew` 只复验 primary，或只复验 candidate。** B 可以从主仓库发起（primary `.git` 是目录），而 candidate 被 move 后原路径可重建普通目录；否决（复审四 P1-3）。`expected.primary` 与 `expected.candidate` 分开复验，校验与写入使用同一个 canonical 值。
- **以旧 admin 缺失作为清理依据。** 主仓库迁移 + `git worktree repair` 后旧 admin 可消失而原 checkout 仍有效；否决（复审三 P1-4）。只按 `record.path` 确认缺失清理，并绑定 addedAt。
- **admin 消失即把 `unregistered` 标为 cleanup-eligible。** 与 §6.1–§6.4 冲突；否决（复审四 P2）。删除信号只决定徽标；清理资格只看 `record.path` 缺失 + `addedAt`，路径存在时只提供普通 Remove。
- **把 A 改为授权 common git dir。** 能覆盖默认 pool，且授权最小；但本决策按用户选择 B（主 worktree 根），并显式接受默认 pool 的 gap。若未来要覆盖默认 pool，这是唯一不改 `primary-overlap` 的自动方案。
- **自动添加。** 违反“用户明确确认”的前提；否决。
- **删除时自动移除。** 违反 Registry “nothing is deleted on the operator's behalf”；暂时缺失/网络盘会被误删；否决（L2/L3）。
- **清理弹窗/overlay。** 用户要求面板内处理；且非当前 workspace 的清理弹窗无法正确定位；否决（L7）。（2026-11-16：该否决拟由 [ADR-0045](./ADR-0045-worktree-cleanup-panel-ui.md)（Proposed，接受后生效）取代——面板本身已是 session 派生的模态 Dialog，确认层作用于当前视图列出的 id，不存在跨 workspace 定位问题；仍是面板内处理。）
- **客户端 localStorage 存“不再提醒”。** 不符合“宿主持久化、以 workspace 为单位”；否决（Q3）。
- **单个全局 sidecar 文件 + merge-on-write。** 跨 Host 不同 workspace 的写仍会互相覆盖；否决（P1）。改为按 `primaryKey` 分文件。
- **session 级状态。** 同一 workspace 的两个 session 各建 watcher、各提示一次；否决（P3）。按 `primaryKey` 共享，session 只做 waiter/鉴权。
- **依赖 `ctx.worktrees` 做发现/包装其 `create`/`restore`。** 只覆盖 DSH 创建的 worktree，漏掉终端/IDE/forge/其他 Host；A/B 均用各自的磁盘快照判据。
- **用 `git worktree list` 做激活/发现（任何频率）。** 它会遍历并跟随其他 admin 的 `gitdir`/`locked` symlink，输出仓库外文件；否决（复审五 P1-1）。v1 不运行该命令，候选由受控 inventory 逐个枚举。
- **只靠双向 `.git`/`gitdir`/`commondir` 判断 candidate。** 没有 admin `HEAD` 的伪 admin 仍能通过；否决（复审五 P1-2）。候选必须额外通过元数据快照与 `admin/HEAD`、common 结构校验；不启动 Git。
- **只排除 `.git` 指针文件形态的 submodule。** 旧式内嵌 `.git` 目录会通过主仓库根判据；否决（复审五 P2-1 / 复审六 P1-1）。`.git` 文件无 `commondir` 的形态直接排除；`.git` 目录的形态用受控 parent probe + index mode `160000`；父仓库 config/include/探测失败 → 无法判定 → inactive。
- **信任 Git 的对象解析或 `rev-parse`。** 会读外部 alternates、promisor fetch、跟随 `objects/<prefix>` symlink；否决（复审六 P1-2）。v1 不启动 Git、不解析 commit 对象、不读 `objects`；alternates 仅作防御性拒绝。
- **整体拒绝 `--separate-git-dir`，包括派生的 linked checkout。** 这会把两个合法 linked worktree 也挡掉；否决（复审六 P2）。只拒绝主 checkout（`.git` 文件无 `commondir`）；派生的 linked checkout 支持 B，A 另按 §1 判定 common。
- **直接对原 index 运行 `ls-files`，或复制后仍运行它。** split index 的 `sharedindex.*`、sparse index 的 tree 对象会被读取；副本调用还会执行父 `core.fsmonitor` 脚本；否决（复审七/九 P1）。v1 用 `O_NOFOLLOW` 打开源 index、同 fd 读取并由插件解析，不运行 `ls-files`。
- **只拒绝 `sdir`/`core.sparseCheckout`。** 删除 `sdir`、保留 `040000` 目录条目的伪造 index 仍会被 Git 展开；否决（复审九 P1）。格式门禁无条件拒绝任何 `040000` 条目。
- **`lstat` 后再按路径复制 index。** 检查与复制之间可换成 symlink；否决（复审九 P1）。用 `O_NOFOLLOW` 打开源文件，对同一 fd `fstat`、限量读取。
- **只检查 `core.splitIndex`/`core.sparseCheckout` 配置。** 实际 split/sparse 可由 index 扩展启用而配置未设置；否决。必须解析 index 的 `link`/`sdir` 扩展。
- **把完整相对路径直接当 pathspec。** `:lib` 会被解释成 magic；否决（复审七 P1-2）。固定 `--literal-pathspecs`，并按返回路径逐字匹配。
- **放宽 `primary-overlap` 允许主根包含 primary。** 会把父目录整棵树纳入写集合，等于任何权限问题都能靠加祖先解决；否决。
- **给 Registry 增加 worktree 身份字段。** 可消除 L4 路径复用残余，但需要 schema/scope/协议改动；本次不做，作为已知残余记录。
- **让 `add` 继续承担提示的提交（含 revive）。** 会把手动记录/其他 session 的记录 revive 成“本功能追踪的 B 根”；否决（P1-2）。新增 `addNew` 只新建。
- **用 `removeAt` 做清理。** 只按引用删除，无法拒绝“已恢复/不可访问”的 worktree；否决（P1-3）。新增 `removeForDeletedWorktree` 在 owner 内复验，复审三进一步收窄为 `record.path` 确认缺失 + addedAt 绑定。
- **长轮询只带 `sessionId`。** 宿主无法区分首次取提示与已展示提示等失效，也无法在共享队头未变但会话可见项变化时返回；否决（复审三 P2）。改用 `seenPromptId`/`seenViewRevision` + `viewRevision`/`stale`。
- **WebSocket 推送代替长轮询。** 需要 `webServer.registerUpgrade` + `connection.openWebSocket` 的鉴权/帧协议；v1 不做，长轮询足够。
- **`forget-workspace` 自动清理 dead primary key。** 会把暂时不可用的 workspace 误删；否决（L6）。

## 后果

- 外部/预存在/移动/修复的 worktree 都能被 **B** 识别，不依赖 DSH worktree 服务。A 在 B 后接入相同的提示流程。
- 激活以**插件的元数据快照**为准，不启动 Git：伪 `.git`、伪 admin、admin 不在 `common/worktrees/`、bare 派生 worktree、普通/worktree 子目录、submodule 两种形态、`include`/非空 `core.worktree`/`extensions.worktreeConfig=true`、`--separate-git-dir` 主 checkout、非法 `HEAD` 都 inactive；**v1 只接受 `core.repositoryformatversion=0`**，`--relative-paths`/`extensions.relativeWorktrees=true` 的版本 1 也 inactive；代价是插件要维护 config/index/HEAD 解析器，解析失败即 inactive。
- **对象/index 边界**：v1 不解析 commit 对象、不读 `objects`；`objects/info/alternates`/`http-alternates` 非空仍拒绝；父 index 路径由指针/gitdir 直接得到，`O_NOFOLLOW`/`O_NONBLOCK` 打开、同 fd `fstat`、限量读取，由插件解析并拒绝 `link`/`sdir`/`040000`/未知版本；**不运行 `ls-files`/Git**，因此不执行 `core.fsmonitor`、不读 sharedindex/tree；promisor remote 不补对象、不写 `.pack`。
- **submodule 祖先链 probe**：从 `dirname(root)` 向上遍历**所有**祖先 `.git`，每层用完整相对路径按 2.4 的平台等价规则查 index，任一层 mode `160000` 即 inactive，阴性继续更外层；只读祖先 `.git`/config/index；任一层 config include/core.worktree/extensions 或探测失败 → 无法排除 → inactive；不使用 `--show-superproject-working-tree`，空输出不等于“没有 superproject”。
- **`--separate-git-dir`**：主 checkout（`.git` 文件无 `commondir`）inactive；从同一分离式仓库派生的 linked checkout（`.git` 文件 + `commondir`）支持 B，可相互发现/提示；A 的候选只取符合 §1 的 common。
- **不运行 `git worktree list`/任何 Git 子进程**：v1 用受控 inventory 逐个枚举，每个候选通过元数据快照、`admin/HEAD`、祖先链 probe 与 index 守卫；**不解析 commit 对象**，无效候选不提示、不登记。
- A 经确认后覆盖默认 pool 和外部 linked checkout 的 Git 元数据写入。B 授权兄弟 checkout 源码树。专用清理仍只在面板由用户显式触发，并且只针对 B 根。
- 清理资格在 owner 串行队列内复验：只有 `record.path` 确认缺失才清理；worktree 恢复、路径存在但无法判定、旧 admin 缺失但 checkout 仍有效 → `not-eligible`，保留普通 Remove；批量只认显式 `rootIds`，并绑定 `id + path + addedAt`。
- 提示确认在 owner 内 `addNew`，分别携带 primary/candidate 的 Git 身份与 candidate `admin/HEAD`；symlink 替换、candidate 被 move 后原路径重建普通目录、admin `HEAD` 消失/变化、primary/candidate 任一变化、index/对象扇出 symlink → `prompt-stale`；**不解析 commit 对象**，校验与写入使用同一个 canonical 值；不会 revive 手动记录；只追踪本功能新建的 B 根。
- L4 残余：清理前同路径新目录可能继承旧 B 根授权；同路径重建在无 watcher 时不可可靠区分；面板警告 + 本 ADR 记录；不引入自动清理/身份字段。
- 永不自动清理意味着 deleted 根会占 `maxAdditionalRoots`，直到用户点清理/手动删除；面板必须显眼；`unregistered` 但路径仍存在的行只能普通 Remove。
- sidecar memory-only 降级会丢失清理追踪；B 根变手动根；授权不受影响。
- sidecar 全部写入由既有 owner 串行处理；follower 不写文件。跨 epoch 映射重新核对，规则见 §5 / §6.8。
- `forget-workspace` 的键是 verbatim 拼写；symlink 创建的 workspace 必须用原拼写；`primaryState` 区分 missing/inaccessible，inaccessible 不提供 forget。
- 长轮询带 `seenViewRevision`；共享队头未变但该 session 的可见项/权限变化也会返回；对话框打开时保持 seen wait，`stale` 时主动关闭。
- 父 watcher 有成本；网络盘可能不可靠；watcher 超限/`filename null` 降级为 reconcile，不声称完整事件覆盖。
- 宿主重启/无 client 时，发现靠下次 workspace 创建时的 inventory；删除状态靠 refresh/list 重算。
- `git worktree move` 后旧根不自动迁移；旧根 cleanup、新路径 B 提示；不自动转移授权。
- 不覆盖普通仓库子目录、submodule（两种形态）、`--separate-git-dir` 主 checkout、worktree 子目录、bare 派生 worktree；派生的 linked checkout 仍支持 B。
- A 仅在 `workspace-write` 提示；B 在 `read-only` 仍可显示只读提示。
- 没有 TUI/headless 对话框；面板/命令可用。
- 不修改上游、不新增 DSH 版本；inactive 时与未安装本功能一致。
- `addNew`/`removeForDeletedWorktree` 是 Registry 的新内部操作；共享 authority 的协议方法随包发布，不与旧版插件混用（ADR-0009/ADR-0025 的 fail-closed 原则）。

## 相关文档

- [ADR-0004：Registry 持久化与校验](./ADR-0004-root-registry-persistence-and-validation.md)
- [ADR-0008：面板主根由 host session 推导](./ADR-0008-panel-session-derived-authority.md)
- [ADR-0012：Session 原始项目与 effective cwd](./ADR-0012-session-origin-and-effective-cwd.md)
- [ADR-0014：根数量上限与 provider 冲突](./ADR-0014-root-limit-and-provider-conflict.md)
- [ADR-0025：共享 Registry Authority](./ADR-0025-shared-registry-authority.md)
- [ADR-0027：revive 目标与受保护路径](./ADR-0027-revive-target-and-protected-paths.md)
- [ADR-0028：上游主根身份与共享模式](./ADR-0028-upstream-primary-identity-and-shared-only-registry.md)
- [需求文档](../requirements/multi-root-workspace.md#7-行为约束)（§7.16–§7.18）
- [实施计划](../plans/completed/2026-11-09-worktree-aware-root-suggestions.md)
- [路线账本](../plans/active/2026-09-12-multi-root-workspace.md)
