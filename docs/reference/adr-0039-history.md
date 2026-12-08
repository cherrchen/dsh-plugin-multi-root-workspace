---
schema: 1
id: ref-adr-0039-history
type: reference
status: historical
lang: zh
date: 2026-11-08
---

# ADR-0039 修订与复审历史

## 范围与适用版本

本文件是 [ADR-0039](../decisions/ADR-0039-worktree-aware-root-suggestions.md) 的从属参考，收录 复审修正、首次实施审计修正与第十七至第二十六次修订的原文（第二十次修订的 UI 细节见“提示模型与 UI 呈现”）。适用版本、授权与生命周期边界与 ADR-0039 相同；本文件不独立表达决策。

## 技术参考

### 复审修正（2026-11-09）

`db50de6` 的复审补充了指针词法、持续换链、队列内异步边界、生命周期与线协议反例。保留原授权决策，现行实现边界以 §2.2、§2.4、§4.4、§7 与 §9 为准。验收证据见[路线账本](../plans/active/2026-09-12-multi-root-workspace.md#worktree-感知建议-ba-实施2026-11-09)。

### 首次实施审计修正（2026-11-09，历史）

独立审计在 `ceb708e` 上复现的六类缺陷不改变本 ADR 的决策，只把实现收回已经写明的边界；返工条目见[实施计划](../plans/completed/2026-11-09-worktree-aware-root-suggestions.md#r1r6-审计返工2026-11-09完成)。这里固定五条容易再次偏离的判据：

- B 候选必须绑定**正在枚举的 common 与 admin 条目**，owner 也必须要求 primary/candidate 的 common 相同；仅比较 admin 名称不足以证明属于同一仓库。
- 指针目标先做**字面路径的逐段拒绝**，再做 `realpath`；`realpath` 结果还必须与拒绝前观察到的目录身份相同。admin/common 目标本身是 symlink 时一律 inactive。
- POSIX 路径只以 `/` 分段，文件名中的字面反斜杠不是分隔符；祖先 index 查找同样保留它。
- 开关与 live session 的提交边界：调用 Host 在**送交 owner 前**重读 primary/mode/开关/提示代次；owner 在**串行队列内、持久化前**重读自己的开关。只在入队前检查会放过已经排队的确认。
- 专用清理的最终资格在 owner 内复验：primary 仍激活、当前 sidecar 有匹配的 B 映射、路径确认缺失；调用端选择不构成删除授权。提示 ID 只在完整 expectation 相同时复用。

### 第十九次修订（2026-11-10）

按维护者决定调整三件事；A 的 owner 串行复验、“不启动 Git”与“用户显式确认才登记”的边界不变：

1. **A 的目标改为主 checkout 根 `<main>`**。登记路径从 canonical common（通常是 `<main>/.git`）改为 `dirname(common)`，候选 kind 从 `git-common` 改为 `main-checkout`。`<main>/.git` 必须仍是 canonical common 的真实目录（非 symlink）；owner 在队列内同时复验该回指、主根目录身份与既有 admin 快照。授权范围因此包含主 checkout 的源码树——这是刻意的范围扩大，取代第十八次修订“只登记 Git 元数据”的目标。
2. **默认 pool 不再提供 A**。pool primary 位于 `<main>` 内，`<main>` 包含 primary，Registry 的 `primary-overlap` 拒绝；pool 的 `git add` / `git commit` 会重新失败。外部 linked checkout 仍适用。`--separate-git-dir` 时 `dirname(common)` 只是 store 的父目录而非真正的主 checkout，且从 linked checkout 的元数据无法区分；A 提示必须显示该实际路径并明确“若使用 separate-git-dir，请核对”，用户确认的是所见路径（ADR §1）。
3. **开关改为实验性、默认关闭**。`multi-root-worktrees.enabled` 缺省 `false`；插件详情卡在标题旁显示“实验性”Tag。缺省设置、缺失 Settings 服务与 loader 未显式开启一律视为关闭；只有显式的持久化 `true` 或 loader `true` 才启用。插件行仍加载但完全惰性（无发现、提示、watcher 或清理）。

同时，提示模型按**可见候选数量**分流：恰好一个返回 `prompt`（原单确认对话框）；两个及以上返回 `prompts`（勾选列表，一次确认多个 id）。`seenPromptId` 由 `seenViewRevision` 取代：无 seen 时首次返回当前视图；seen 相同则继续等待；seen 不同时按新视图返回 `prompt` / `prompts`，视图为空则 `stale`。批量确认逐项保留 owner 复验，失效项通过 `skipped` 返回并保持未登记，不再让整批失败（authority/存储/开关关闭仍中止整批）。

### 第二十一次修订（2026-11-15）

本轮只调整发现提示的呈现与落点，不改变任何触发、RPC、授权、宿主复验与生命周期语义。与 §20.3 冲突的呈现/操作条目以本节为准：

- **落点**：Hero（新会话/blank）页顶部居中，纵向与官方 Toast 对齐（`40px`）；对话页为 Header 下沿 `12px`、水平居中于会话内容列。两页统一居中，不再使用右下角，也不移动输入框。
- **页面检测**：只读 `[data-phase]`（`0.1.5-rc.2` 起存在）判断 Hero/对话页；Hero 水平中心取 `[data-composer-card]` 中心，回退会话列中心与视口中心；对话页内容顶部优先 `[data-conversation-content]`（`0.2.1-alpha.3+`），缺失时测量会话根第一个子元素（Header）的下沿。任何探针失败都回退 Hero 顶部居中，禁止回右下角。
- **主题**：提示卡表面随当前主题切换（浅色模式浅色、深色模式深色），与官方 Toast「两种主题都深色」不同；只用 `--dsw-*` token，`border: 0` + `--dsw-elevation-panel` + `--dsw-radius-lg`（R16）。
- **操作**：`查看` + `稍后提醒` 拆分按钮——左半文字按钮直接应用默认档位（直到出现新 worktree），右半 chevron 按钮打开 primitives `Menu`（直到出现新 worktree / 7 天 / 30 天）。拆分控件外围与中间分割线使用同一条 `--dsw-alias-border-l3` 细线。**删除「×」关闭按钮**；选择任一 snooze 档位即关闭提示，因此不再存在「只关闭、不写状态」的指针操作。常驻、非模态、无 backdrop、无 focus trap 不变。
- **控件**：容器自绘；`查看`、`稍后提醒` 与图标使用 `@deepseek-ai/dsh-client-ui-primitives` 的 `Button` / `Menu` 及既有 compat 图标。菜单通过 `portal` 渲染，避免固定浮层裁剪。
- **形态**：宽屏单行卡片；可用宽度不足或粗指针时改为两行，操作控件高 `32px`；`prefers-reduced-motion` 下取消入场动画。
- **与官方 Toast 重叠**：默认 Hero `top: 40px`；检测到 `body` 直属 `role="alert"` 的官方瞬时 Toast 时，提示临时下移 `56px`，官方 Toast 消失后恢复。
- **可访问性**：容器 `section` + `aria-label`；`role="status"` 只包文本；操作组有独立名称；Menu 自带键盘导航与 Escape。
- **手动入口**：Workspace Folders 面板的「重试」右侧新增「Worktree 建议」按钮；仅在存在当前会话、worktree 客户端可用且功能未显式关闭时显示。点击先关闭面板，再经客户端事件请求 shell overlay 打开同一个建议 Dialog——面板不复制 Dialog 的轮询与生命周期。
- **生命周期**：`openDialog`、session 切换、设置关闭仍是旧提示的失效点并递增 `workEpoch`；删掉「×」后，原「显式关闭 Toast 立即递增 epoch」一条不再适用，异步完成仍按既有 `mounted && epoch === workEpoch.current` 归属。

### 第二十二次修订（2026-11-15）

确认 Dialog 的形态、权限选择器与分支展示按维护者要求重做，**取代此前「worktree 根固定登记为 inherit」的表述**（第二十一次修订及更早的固定策略仅对 Toast 与旧 Dialog 有效）。

- **宽度与列表**：确认 Dialog 从 primitives `Modal` 的默认 380px 加宽到 `min(860px, 100%)`（窄视口回退 100%），标题与 footer 固定、候选列表内部滚动。多候选从每项一张带描边/圆角的卡片改为连续列表：行间 `0.5px` 分隔线、无卡片背景；每行是 checkbox + 文件夹名（加粗主文本）+ 绝对路径（code/tertiary 第二行）+ 分支 chip + 行尾权限选择器；单候选使用同一行结构，不带 checkbox。
- **删除说明行**：列表模式不再渲染「勾选要登记为 inherit 附加根…当前有效权限…」；权限由行尾选择器表达。主 checkout 行仍内联披露共享 config/hooks/refs/objects/admin 数据范围，选择非只读权限时额外披露 workspace 级写权限。
- **逐行权限**：每行可在 `inherit` / `read-only` / `read-write` 间选择，默认 `inherit`。客户端在 `worktreePromptResolve` 的 `action: 'add'` 上传 `accesses: [{ id, access }]`；omitted id 仍默认 `inherit`。网契约只接受 add、id 必须属于本次 `promptIds`、每个 id 至多一次、值必须属于三档；host 的 `resolve` 再校验一次，Registry 的 `addNew` 以 `grantFields` 写入对应 grant（只读登记使用 `readOnlyRecordedPath`，且 `skillsEnabled` 关闭）。**这是授权语义变化**：worktree 根不再被固定为 `inherit`，只读登记不获得写权限、也不是读隔离（ADR-0013 的既有语义）；主 checkout 的 A 根同样适用。
- **分支展示**：候选的 `branch` 从 admin `HEAD` 的 `ref: refs/heads/<name>` 解析；主 checkout 取 common `HEAD`（即主 checkout 自己的分支），不是 linked checkout 的 HEAD；detached HEAD 不显示。分支只用于展示与 `viewRevision` 摘要，不参与授权或 owner 复验；`WorktreePromptView.branch` 是可选字段，缺失即不渲染。
- **footer**：原生 `select` 换为 primitives `Button` + `Menu`（snooze 档位仍为直到出现新 worktree / 7 天 / 30 天 / 永久不再提示）；「暂不处理」「添加所选」改用 primitives `Button`，与下拉同高。预览模式仍只显示关闭按钮。
- **安全边界不变**：确认仍是显式动作；host 的 owner 串行队列、primary/candidate 复验、`worktree/prompt-stale`、seen/snooze/resolve 生命周期、RPC 只传 id 不传路径均不变；每行 access 只改变登记 grant，不能绕过 with-held/上限/受保护目录判断。
- **验收**：契约测试覆盖 access 只属于 add、未知/重复 id、非法值、branch 可选且非空；host 测试覆盖 A/B prompt branch、detached 缺省、read-only/read-write add 的 grant 字段与 effective access、非法 access 拒绝；客户端测试覆盖连续行、分支 chip、默认 inherit、逐行改为 read-only 后请求携带 `accesses`、无旧说明行；样式测试固定加宽、分隔线、分支/选择器/footer 规则。

### 第二十三次修订（2026-11-15）

PR #60 自动评审核验后的实现对齐修复，不改变授权模型与安全边界：

- **Follower 的 `addNew` IPC 与浏览器契约同档**：owner 的 `addNew` 参数 schema（`src/worktrees/protocol.ts`，经 `src/authority/protocol.ts` 的共享参数表）此前仍只接受 `inherit`，第二十二次修订新增的 `read-only` / `read-write` 在共享 Registry 部署中会被 owner 拒绝。现接受三档；缺省仍为 `inherit`，owner 的复验、grant 字段写入（`recordedPath` / `readOnlyRecordedPath` / `readWriteRecordedPath`）与 `skillsEnabled` 规则不变。
- **Files 管理器的手动入口**：`RootSwitcher` 构造嵌套 `WorkspaceFoldersDialog` 时透传 `worktrees` 与 `worktreePromptEnabled`，使 Files 页签入口与 footer / Hero 入口一样提供「Worktree 建议」按钮；Dialog 归属与生命周期不变（Files 入口仍是本地 Dialog，不接管 footer 的共享 controller）。
- **展示元数据的刷新**：主 checkout 的分支是展示字段，不属于 `expectedFor` 的授权 expectation，也不参与 owner 复验。`refreshInventory` 在 expectation 相等而复用候选记录时，仍以最新 candidate 刷新展示元数据（当前为 `mainHead`），保留 `promptId`、`discoveryKey` 与 `expected`；`viewRevision` 因而随分支变化，重开 Dialog 或轮询会得到新视图。candidate 未变化时保留原记录对象，避免无关刷新改变记录身份。
- **验收**：契约测试覆盖 owner IPC 三档与非法值；follower→owner 集成测试覆盖 `read-only` / `read-write` 的 grant 字段与 effective access；组件测试覆盖 Files 入口的入口可见性；host 测试覆盖「只切换主 checkout 分支」时 branch 与 `viewRevision` 更新、prompt id 不变。计划与证据见 [评审修复计划](../plans/completed/2026-11-15-worktree-review-fixes.md)。

### 第二十四次修订（2026-11-15）

- **页面兼容探针**：`src/compat/client-conversation-layout.ts` 集中读取上游会话和 Toast DOM，按内容标记或旧版 Header 取得几何数据。会话节点挂载或替换时，探针重新绑定会话根、输入卡、内容区和 Header 的尺寸观察。`src/client/notice-placement.ts` 负责落点计算、重测调度和 React 生命周期。
- **手动入口归属**：Workspace Folders 管理器请求打开其自身会话的建议。Overlay 核对当前会话与实时设置后才接受请求，管理器收到确认后关闭。仍绑定旧会话的 Files 页签可以继续管理该会话的目录。
- **勾选与权限**：刷新后的现存行保留勾选和逐行权限。新 worktree 默认勾选，主 checkout 默认待确认；被拒绝的行取消勾选。单行和多行使用同样的勾选及提交规则。
- **展示与确认并发**：主 checkout 分支从当前仓库快照的 common `HEAD` 派生。展示分支变化更新 `viewRevision`，候选记录及其确认身份随原有 owner expectation 复用。见[第二轮审查报告](../plans/completed/2026-11-15-worktree-review-fixes.md#12-第二轮审查报告a18c0ae)。

### 第二十五次修订（2026-11-15）

维护者收回第二十一次修订的操作决定（「删除 ×，稍后提醒本身就是关闭」），在常驻提示右上角加回关闭按钮。触发、RPC、授权、宿主复验与生命周期语义不变，与 §20.3 冲突的呈现/操作条目以本节为准：

- **控件与形态**：在原「查看」+「稍后提醒」拆分按钮之外，新增一个小号正圆关闭按钮，圆心相对卡片右上角**向内收 2px**（视觉重心不等于几何正中：贴在角点上会显得向外飘），并允许外凸出卡片（宽屏与两行 compact 形态同款落点）。视觉外径 18px、`0.5px` `--dsw-alias-border-l3` 描边、`--dsw-alias-bg-layer-2` 底色（与卡片同色，形成角上开孔观感）、`--dsw-alias-label-secondary` 字形，内容为 10px 的 ×；一个 `inset: -3px` 的不可见环把命中区扩到 24px。**控件自绘**（裸 `button` + 插件样式），不用 primitives `Button`：后者的紧凑尺寸规则把高度固定在 28px、圆角固定在 `--dsw-radius-sm`，实测会渲染成圆角矩形而不是正圆。**不设 hover / active 底色**：悬停时保持与卡片一致的白色表面，不得变灰或透明；只有 `:focus-visible` 使用 `--dsw-alias-brand-primary` 环，且允许画到卡片外。
- **语义：纯关闭**：点击只隐藏本次激活的提示，不调用 `snooze` / `resolve`，不写 sidecar 与 Registry，不打开 Dialog。提示出现时 `seen` 已把候选记入本 Host 的 `offered`，因此关闭后本 Host 生命周期内不再自动提示、Host 重启后候选重新可见；这让「关闭」与写持久延迟的「稍后提醒」和写 ignore 的「永久不再提示」三分。
- **生命周期**：关闭立即递增 `workEpoch` 并清空下拉开关状态，在飞的提醒完成不能再回写已关闭的提示（与 `openDialogFor` 相同的归属规则）；不新增 Escape 关闭。
- **可访问性**：关闭按钮使用独立词典键 `worktree.toastClose`（中「关闭提示」/英 "Dismiss"）作为 `aria-label`，位于操作 `role="group"` 之外；Tab 顺序为查看 → 稍后提醒 → 关闭。
- **验收**：组件测试覆盖「× 存在且不属于操作组」「× 是自绘控件而非 primitives 尺寸」「× 只关闭、不发 snooze/resolve、`seen` 仍只一次」「关闭后在飞提醒完成不复活提示」「compact 形态仍有 ×」；样式测试固化 18px 正圆、角上定位、外凸、24px 命中环、**没有 hover/active 规则**与 token 配色；README 双语同步。实现计划见 [2026-11-15-worktree-toast-close](../plans/completed/2026-11-15-worktree-toast-close.md)。

### 第二十六次修订（2026-11-16）

面板清理入口与失效行呈现拟由 [ADR-0045](../decisions/ADR-0045-worktree-cleanup-panel-ui.md)（Proposed，待外部评审；接受后生效）取代，本修订只记录取代范围，不改变授权与生命周期：批量清理入口从 footer 移到「附属工作目录」标题行；确认由 body 顶部内联文字改为覆盖在面板上的 primitives `Modal`；`cleanupEligible` 行的技能 / reveal / 重新登记按钮与行内橙字、路径复用提示被移除，披露移入确认 Dialog；手动发现空结果以官方 info Toast 反馈。取代的呈现条款为 §3.2 的 deletion 状态/徽标映射所对应的徽标呈现（仅 `cleanupEligible` 行）、§6.2 的徽标/副行呈现要求、§6.2 的确认形态与「没有 overlay 清理对话框」、§6.5 的路径复用提示位置、以及 Alternatives 中「清理弹窗/overlay」的否决。§6.1 的清理资格、§6.3–§6.4 的 owner 复验、§6.5 的披露义务本身、§6.8 的映射修剪、§7 的端点形状、§8 的授权边界与 §20.1 的自动空结果静默均不变。

### 第十八次修订（2026-11-09）

第十七次修订接受了 B，并因无法证明 main checkout 身份而延后 A。本修订保留 B 的安全与生命周期边界，将 A 的目标收窄到 linked worktree 执行 Git 写操作所需的 common git dir，并新增 A/B 共用的插件设置开关。B 的 P0–P7 保留，A 从 P8 接续。此前复审中的「A 延后」属于历史决定，现行规则见 Decision §1 和 §9。

### 第十七次修订（2026-11-09）

本轮按维护者补充的需求接受设计；实现尚未开始。取代前稿的四项规则：非 Git/非 checkout 根（包括曾 active 后失效）结束发现并停止后台重查；`lost` 不再携带 retry 字段；sidecar 全部写入由既有 Registry owner 串行执行，取代跨 Host read-merge/CAS 假设；旧 epoch 映射按新 owner 当前完整快照重新核对，取代“只允许同 epoch 修剪”。该版的复审事实保留为历史依据。

### 第十七次修订的复审落定（历史）

本表保留 B 验收及当时延后 A 的记录。A 的现行决策见 §1。

| 复审项 | 落定 |
| --- | --- |
| 激活判定（复审二 P1-1 / 复审三 P1-1 / 复审四 P1-1 / 复审五 P1-1 / 复审六 P1-1 / 复审七 P1-1 / 复审九 P1 / 复审十 P1 / 复审十三 P1） | v1 只做 B；A 延后。B 用插件元数据快照（指针/config/HEAD/objects/refs）证明 primary/candidate，**不启动 Git、不运行 `git worktree list`**；候选由受控 inventory 逐个枚举；admin 必须在 `common/worktrees/` 下；bare 看 common config 快照的 `core.bare`；旧式 submodule 走**完整祖先链** probe；伪 `.git`/伪 admin/子目录/无 trusted A 全部 inactive |
| HEAD 语法（复审十 P1-1） | primary/common/admin 共用同一校验器：单行 `ref: refs/<refname>` 或 40/64 位 hex；refname 按 Git 规则；v1 版本 0/sha1 即 40 位；`definitely-not-a-head`/空/CR/多行/错误长度都拒绝；入队与 owner 都执行，不解析引用/对象 |
| owner primary 祖先（复审十 P1-2） | owner 必须重跑**完整 primary 激活判据**（含祖先 index），不能只看 primary `.git`/common/canonical。等待期间内嵌 `.git` 的独立仓库被上级索引登记为 `160000` → `prompt-stale`，即使 primary `.git`、common 与 B 候选都没变 |
| `relativeWorktrees`（复审十 P2） | `git worktree add --relative-paths` 会把 common 升到 `core.repositoryformatversion=1` 并设置 `extensions.relativeWorktrees=true`；v1 只支持版本 0，明确 inactive；不依赖相对指针解析 |
| `worktree list` 移除（复审五 P1-1） | `git worktree list` 会跟随其他 admin 的 `gitdir`/`locked` symlink 并输出仓库外文件；v1 删除该命令及所有 Git 子进程。inventory 只读 `<common>/worktrees/*/gitdir`，读取前按 2.2 拒绝 symlink |
| candidate 有效性（复审五 P1-2 / 复审六 P1-2 / 复审七 P1-2 / 复审九 P1 / 复审十 P1-1） | 双向指针之外，候选必须通过元数据快照、primary/common/admin 的 HEAD 语法、`admin/HEAD` 结构校验且属于同一 common；inventory 入队与 owner 提交都检查；owner 只重读快照，不启动 Git。**不解析 commit 对象**；无 HEAD 的伪 admin、外部 index/object symlink、promisor 按需 fetch 都不提示、不登记 |
| submodule 两形态（复审五 P2-1 / 复审六 P1-1 / 复审七 P1-1 / 复审八 P1-2 / 复审九 P1 / 复审十一 P1-1 / 复审十二 P1 / 复审十三 P1） | `.git` 指针文件（无 `commondir`）直接排除；旧式内嵌 `.git` 目录，以及 `.git` 文件 + `commondir` 的 linked worktree，都在本层 `.git` 门禁通过后从 `dirname(root)` 向上遍历**所有**祖先 `.git`，用完整相对路径按**平台等价规则**查解析后的 index；任一层 mode `160000` 即 inactive，阴性继续更外层。**不使用 `--show-superproject-working-tree`/`ls-files`/Git**；祖先 config/include/探测失败 → 无法排除 → inactive |
| 近层仓库遮蔽（复审十三 P1） | `outer/vendor/lib` 是旧式 submodule，`outer/vendor` 又是独立仓库且对 `lib` 阴性；最近祖先阴性不代表没有 superproject，必须继续检查 `outer` 的 `vendor/lib` `160000`。linked worktree 版本同样覆盖；无法在读取边界内排除 → inactive |
| Unicode 索引路径（复审十二 P1） | macOS 下 NFD `café` 目录 + NFC `café` 的 `160000` 索引不能再按字节逐字比较；Linux 字节精确（`core.ignorecase` 时可大小写折叠），macOS 同时接受 NFC/NFD 并按 `core.precomposeUnicode`/`core.ignorecase` 归一化/折叠，Windows 大小写不敏感；非法 UTF-8/冲突 mode/不可靠平台 → inactive |
| linked worktree 本身是 submodule（复审十一 P1-1） | `vendor/lib` 先建 linked worktree（`.git` 文件 + `commondir`），再由上级 `git submodule add` 登记 `160000`；Git 保留原指针，所以只查 `.git` 目录会漏。primary 与 B 候选都必须做祖先 gitlink 检查，owner 也重跑 candidate 激活判据；普通 linked worktree 无祖先 gitlink 时仍 active |
| 祖先链探测（复审七 P1-1 / 复审八 P1-1/P1-2 / 复审九 P1 / 复审十三 P1） | 从 `dirname(root)` 向上遍历**所有**祖先 `.git`，不能停在最近一层；每层用完整相对路径按平台等价规则查 index，任一层 `160000` 即 inactive，阴性继续更外层；存在但 symlink/config include/core.worktree/extensions、或读取/判定失败 → 无法排除 gitlink → inactive；全部阴性且无更外层祖先才 active |
| index 格式/执行/换链（复审七 P1-2 / 复审八 P1-1/P1-2 / 复审九 P1） | **不运行 Git/`ls-files`**：split index 的 `sharedindex.*`、sparse index 的 tree 对象、父 `core.fsmonitor` 脚本都不会被触发；从可信目录句柄逐段打开 index，中间目录/最终文件都 `O_NOFOLLOW`，FIFO 用 `O_NONBLOCK`；同 fd `fstat`、限量读取；插件解析并拒绝 `link`/`sdir`/`040000`/未知版本；验收覆盖最终文件换链、中间目录换链、FIFO、config 替换 |
| 对象库/按需 fetch（复审六 P1-2） | `objects/info/alternates`/`http-alternates` 非空拒绝；v1 不启动 Git、不解析 commit 对象，promisor/partial clone 不 fetch、不写 `.pack` |
| `--separate-git-dir`（复审六 P2） | 主 checkout 自身的 `.git` 文件没有 `commondir` → inactive；从同一分离式仓库派生的 linked checkout（`.git` 文件 + `commondir`）→ **B active**，可相互发现/提示；不重新引入 A |
| A 延后与来源契约（复审五 P2-2） | v1 不启用 A；没有可验证的公开 main checkout 记录来源。未来 A 必须有公开 `repoRoot`/main-checkout 记录、与 worktree path/common/admin 绑定、明确失效条件；否则继续保持延后，不阻塞 B |
| 配置读取（复审三 P1-2 / 复审四 P1-2 / 复审九 P1 / 复审十 P2 / 复审十二 P1） | 不启动 Git；插件用 trusted fd 打开 common config 快照并解析；拒绝 `include.*`/`includeIf.*`/非空 `core.worktree`；**`extensions.worktreeConfig=true` 直接 inactive**；只支持 `core.repositoryformatversion=0`，拒绝 `extensions.relativeWorktrees=true`/版本 1/非 sha1 objectFormat；记录 `core.precomposeUnicode`/`core.ignorecase` 供索引路径等价；每次校验解析一份快照，owner 提交时重新解析，仍不启动 Git |
| 提示确认（复审二 P1-2 / 复审三 P1-3 / 复审四 P1-3 / 复审五 P1-2 / 复审十 P1-2 / 复审十一 P1-2） | prompt 快照分开 `primary`（shape/canonical/common/admin/rootIdentity/adminIdentity）与 `candidate`（kind/canonical/common/admin/adminHead/rootIdentity/adminIdentity）；`addNew.expected` 分开复验：owner 重跑完整 primary 激活判据（含祖先 index）、candidate 激活判据（含祖先 gitlink）并验证 `admin/HEAD` 与文件系统身份；候选被 move 后原路径重建普通目录、同路径删除重建、admin HEAD 缺失/语法错误/变化、primary 祖先新增 `160000` 也都失败；校验与写入使用同一个 canonical 值；`addNew` 只新建、不 revive、返回实际记录；`duplicate` 不写映射 |
| checkout 文件系统身份（复审十一 P1-2） | enqueue 记录 root/admin 目录的 `{dev, ino, birthtimeMs?}`；owner 重新打开同一 canonical 目录比对，缺失/换 symlink/非目录/身份变化 → `prompt-stale`。同路径同提交同 adminId/HEAD 的删除重建靠 inode 区分；检查仅限提交前，已登记根的路径级恢复不变 |
| 首次拒绝不重查（复审十三 P2 / 复审十四 P2） | 普通目录/仓库/worktree 子目录首次门禁失败 → `activation='unactivated'`；无 candidates/watcher/sidecar、`worktreePromptWait` 返回 `{status:'unactivated', viewRevision}`（无 `retryAfterMs`）、无后台重查；只有面板/命令 `list` 或新的显式 wait 再尝试 |
| wait 结果判别（第十七次修订） | `lost`/`unactivated` 停止重挂；所有分支禁止 `retryAfterMs`；`stale` 只用于 active workspace 的候选变化；契约与验收一致 |
| 写入口时序（复审十五 P1） | P3 只读预览，生产 `worktreePromptResolve`/确认在 P4 前禁用；P4 把 `addNew` 与完整 owner 复验（primary/candidate 激活、HEAD、目录身份）同阶段接通；P5 只做竞态/平台验收。等待 owner 时替换候选必须 Registry 无写入 |
| 默认 pool（复审十五 P2） | 没有特殊排除：主仓库 primary 时 `.agents/worktrees/<id>` 位于 primary 内按包含规则过滤；primary 本身是 pool worktree 时兄弟 pool worktree 仍可成为 B 候选。两种场景分别验收；Plan/需求不得写“一律无行为” |
| active → lost（第十七次修订） | 返回 lost，清候选/evaluated，释放 watcher、waiter、定时器；无后台恢复；既有登记不自动修改 |
| 恢复触发/重新评估（第十七次修订） | lost/unactivated 都只经用户显式操作重新检测；重建时未处理候选用新 ID，保留明确 ignore |
| owner sidecar 核对（第十七次修订） | 全部写入进入唯一 owner 队列；完整快照的两种空语义、并发交错和跨 epoch 核对见 §5 / §6.8；follower 不按旧快照覆盖文件 |
| `forget-workspace` 交付（复审十五 P2） | v1 **不交付**新命令/RPC/owner 删除路径；仅 ADR 记录为未来 Registry maintenance，单独计划/需求排期。v1 删除只走 `removeForDeletedWorktree`，不依赖 forget |
| 清理复验（复审二 P1-3 / 复审三 P1-4 / 复审四 P2） | 新增 `removeForDeletedWorktree`；资格收窄为 `record.path` 确认缺失；路径存在时若是有效 checkout 或无法判定 → `not-eligible` + 普通 Remove；**旧 admin 缺失不是依据**；owner 内绑定 `rootId + path + addedAt`（`rootAddedAt`/`expectedAddedAt`）；`rootIds` 必填，逐 id 返回 removed/skipped；inaccessible 不删除 |
| 状态表一致性（复审四 P2） | §3.2 与 §6.1–§6.4 统一：删除信号只决定状态/徽标；清理资格只由 `record.path` 确认缺失 + `addedAt` 决定；`unregistered` 且路径存在只提供普通 Remove |
| 指针路径防护（复审二 P1-4 / 复审九 P1 / 复审十 P1-1） | 跟随 `.git`/`gitdir`/`commondir` 前做词法防护；拒绝 UNC/设备/`//`/NUL；指针只接受普通文件、拒绝 symlink；从 trusted fd 逐段 `O_NOFOLLOW`/`O_NONBLOCK` 读取；相对路径按固定基准解析；primary/common/admin 的 HEAD 语法在入队与 owner 都校验 |
| 共享候选 / 长轮询（复审二 P2-1 / 复审三 P2 / 复审十四 P2，第十九次修订更新） | inventory、候选池、去重共享；展示/确认按 session 的 mode 过滤并计算 `effectiveAccess`；`worktreePromptWait` 只带 `seenViewRevision`，按可见数量返回 `prompt`（1）或 `prompts`（≥2），其余为 `timeout`/`unactivated`/`lost`/`stale`，宿主与客户端 schema 同时校验；对话框打开时保持 seen wait；`promptIds` 批量确认，逐项 stale 进 `skipped` |

| move/重建/漏事件（复审二 P2-2） | 候选 key = adminId + canonical path + admin `gitdir`；move 换 key、旧候选失效；同路径重建保留警告不自动清除；无 watcher 时不可可靠区分；`filename null` reconcile；超限 degraded；相对路径基准写入契约 |
| primaryState/forget（复审二 P2-3） | `primaryState` 独立于附加根状态；`missing`/`inaccessible` 分离；面板只对 `missing` 提供 forget；owner 内复验；inaccessible/registry unavailable 拒绝；forget 删除该 primaryKey 全部记录 + sidecar，仍不自动 |

| 范围 / 永不自动（Q1–Q5 / L1–L9） | **v1 仅 B**；A 延后（无公开可信 mainRoot 记录），worktree session 的 git 提权缺口由手动 add 兜底；B 是 worktree discovery（源码树，外部/预存在均可）；`inherit`；普通仓库子目录/submodule 两形态/separate/bare 派生/`extensions.worktreeConfig` inactive；默认 pool 无特殊排除（主仓库 primary 时由包含规则过滤；primary 本身是 pool worktree 时兄弟仍可成为 B 候选）；删除只在面板清理、永不自动；forget 仅 registry maintenance |

## 来源与验证

迁移自 ADR-0039 原文（2026-11-08 创建，经第十七至第二十六次修订）。验收证据与实施状态以[路线账本](../plans/active/2026-09-12-multi-root-workspace.md)与相关实施计划为准。

## 限制

本文件为历史参考，不替代 ADR-0039 的决策、授权或清理资格判定。
