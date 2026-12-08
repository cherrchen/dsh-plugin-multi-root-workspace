---
schema: 1
id: ref-adr-0039-evidence
type: reference
status: historical
lang: zh
date: 2026-11-08
---

# ADR-0039 证据与复审事实

## 范围与适用版本

本文件是 [ADR-0039](../decisions/ADR-0039-worktree-aware-root-suggestions.md) 的从属参考，收录 现有模型事实、复审二至复审十五的验证事实，以及第二十次修订 20.11 的实施返工记录。适用版本、授权与生命周期边界与 ADR-0039 相同；本文件不独立表达决策。

## 技术参考

### 2. 现有模型与事实

- 本插件的 Workspace 模型是「一个 primary root + N 个 additional roots」。`validateRootCandidate` 双向拒绝候选与 primary root 的包含关系（`primary-overlap`，`src/roots.ts:421`），也拒绝附加根之间的嵌套。
- worktree 插件的默认 pool 是 `.agents/worktrees`（相对 repo root，`relativePath` 禁止 `..`），因此默认 pool 的 worktree 位于主 worktree 根内。把主 worktree 根登记到该 worktree 的 session 会被 `primary-overlap` 拒绝；而同仓库的 `<main>/.git` 与 pool checkout 互不包含，可以单独通过根几何校验。
- Registry 对消失的登记目录保留记录、标记 `missing`、从 scope 撤销授予，但**不自动删除**；只要目录以相同 canonical 路径回来，`recordedPath` 匹配后会**自动恢复授予**（ADR-0004）。这是路径级恢复，不区分“同一个 worktree 恢复”与“同路径换了一个新目录”。
- `maxAdditionalRoots` 统计所有存储记录，包括 `missing`（ADR-0014）。
- 没有“workspace 删除”事件；Registry 按 `primaryKey(primaryRoot)` 存整组记录。`primaryKey` 是 `path.resolve` + Windows 小写折叠的**上游 verbatim 拼写**，永不 canonical 化（ADR-0028）。
- ADR-0012 明确“外部 gitdir、逃逸 symlink、未登记 repository 或未授权的自定义 pool 不能通过扩大权限解决”。本决策不是静默扩大，而是**用户明确确认后的登记**；但它仍然不自动添加、不自动删除。
- 客户端没有可供普通插件随时弹出的全局 Dialog 服务；Connection RPC 是请求/响应，浏览器没有通用 host→client stream。`shell.overlay` 槽位与 `Modal`/`Checkbox` primitive 可复用。
- 上游 `dsh-experimental-worktree` 服务存在，但它只覆盖 DSH/插件创建的 worktree；用户可能用终端、IDE、forge 或其他 DSH 创建 worktree。A/B 均使用 Git 磁盘布局，因而也覆盖用终端、IDE 或其他 Host 创建的 checkout。开发 pin 的公开 `create()` 返回的是创建当下的 source checkout `repositoryRoot`，可以是 linked checkout，也没有按 primary 查询任意既有 worktree 的记录接口。
- Git 的磁盘布局是唯一能覆盖任意创建者的依据：`worktrees/<id>/gitdir` 指向 worktree 的 `.git` 文件，`worktree/.git` 反向指回 admin；linked worktree 的 admin 目录有 `commondir`，submodule 没有。`git worktree move` 只改 admin `gitdir` 的内容，`worktrees/` 目录本身不增删（macOS 原生探测确认）。

### 3. 复审二（2026-11-08）新增事实

复审用临时仓库验证了以下边界，均须进入本 ADR：

1. **伪 `.git` 会被 Git 拒绝。** 只有 `HEAD` + `config` 的 `.git` 目录、以及 `.git` 文件与 admin 互指但 admin 不是有效仓库的布局，`git rev-parse` 都返回 fatal；仅靠 `HEAD`/`config`/`commondir` 的文本条件会把它们误判为仓库。
2. **bare 仓库派生的 linked worktree 会被当前文字条件命中。** 实测 `git rev-parse --is-inside-work-tree` 返回 `true`、`--is-bare-repository` 返回 `false`，但 common 的 `core.bare` 为 `true`；文档声明排除 bare，必须显式检查 `core.bare`。
3. **普通仓库子目录与 linked worktree 子目录**的 `--show-toplevel` 都返回仓库/worktree 根，不等于 `session.header.cwd`；以 `--show-toplevel` 等于 primary root 作为“workspace 本身是 checkout 根”的判据，可以精确排除子目录。
4. **`--relative-paths` 下指针可以是相对路径。** 实测 `.git` 文件可写 `gitdir: ../repo/.git/worktrees/relwt`（相对包含 `.git` 的目录），admin `gitdir` 可写 `../../../../relwt/.git`（相对 admin 目录）；`commondir` 同样相对 admin 目录。解析基准必须写进契约。
5. **`fs.watch` 的 `filename` 可能为 `null`**，且逐 admin/父目录 watcher 有数量上限；不能让这些情况静默漏事件。

### 4. 复审三至复审十五（2026-11-09）新增事实

复审用临时仓库验证了以下边界，均须进入本 ADR：

1. **`--separate-git-dir` 的主 checkout 身份无法由 `dirname(common)`、`worktree list` 第一条、`ls-files` 或文件名匹配证明。** 实测在 `/unrelated` 放一个与索引同名的 `README.md` 后，上述检查全部通过；A 必须在没有宿主可信 `mainRoot` 记录时 inactive。
2. **admin 不在 `common/worktrees/` 下仍可能通过 `rev-parse`。** 必须显式校验 admin 归属。
3. **bare 的 `core.bare=true` 可被 worktree config 覆盖为 false。** 必须只读 common 的 local config 判定 bare。
4. **`<admin>/config.worktree` 是独立配置入口。** common config 干净时，`extensions.worktreeConfig=true` + `<admin>/config.worktree` 的 `include.path` 仍会被 `rev-parse` 读取；v1 直接拒绝启用 `extensions.worktreeConfig` 的布局。
5. **`addNew` 的复验必须分开 primary 与 candidate。** B 可以从主仓库发起（primary `.git` 是目录），不能把 primary 当 linked；候选被 `git worktree move` 移走后原路径重建普通目录时 canonical 不变，必须复验 candidate 的 `.git`/admin 指针。
6. **主仓库迁移 + `git worktree repair` 后旧 admin 消失、原 checkout 仍有效。** 清理不能以“旧 admin 缺失”为依据；必须先看 `record.path` 是否仍是一个有效 checkout。
7. **`worktreePromptWait` 只带 `sessionId` 无法区分首次取提示与已展示提示等失效。** 必须带 `seenPromptId`/`seenViewRevision`，并在该会话可见视图变化时返回。
8. **§3.2 的状态表与 §6.1–6.4 的清理资格冲突。** 删除信号只决定徽标；清理只看 `record.path` 缺失 + `addedAt`；路径存在时只提供普通 Remove。
9. **`git worktree list` 会跟随其他 admin 的 symlink。** 把另一个 worktree 的 `gitdir`/`locked` 指向仓库外文件时，`worktree list --porcelain -z` 会输出外部内容；v1 删除该命令，改为受控 inventory。
10. **双向指针不能证明 candidate 是有效 checkout。** 在 `common/worktrees/<id>` 构造 admin、与外部普通目录 `.git` 互指、`commondir` 正确，但没有 admin `HEAD`，仍能通过指针校验；必须在入队和 owner 提交时验证 `admin/HEAD` 是普通非 symlink 文件且非空。v1 不解析 commit 对象，避免读取外部对象库。
11. **旧式 submodule 的内嵌 `.git` 目录会通过主仓库根判据，且 `--show-superproject-working-tree` 会读取未预检的父仓库。** 父仓库 `include.path` 损坏时该命令退出 0 但省略 superproject，空输出不能当成“没有 superproject”。v1 改为受控 parent probe + index mode `160000`；父 config/探测失败 → 无法判定 → inactive。
12. **没有可验证的公开 main checkout 记录来源。** `ctx.worktrees` 只被测试用于 `create`，没有可依赖的 `repoRoot`；按复审建议，v1 延后 A，只做 B，避免继续猜 `mainRoot`。
13. **`rev-parse --verify HEAD^{commit}` 会读外部 alternates，并在 promisor remote 下按需 fetch、写 `.pack`。** 复审六还发现 `objects/<prefix>` 的 symlink 可绕过 `objects`/`info` 检查；v1 不启动 Git、取消 commit 对象解析，因此不读 `objects`，并保留 alternates 防御性拒绝。
14. **`--separate-git-dir` 派生的 linked checkout 能通过 B 检查。** 主 checkout 自身的 `.git` 文件没有 `commondir`，应 inactive；派生的 linked checkout（`.git` 文件 + `commondir`）明确支持 B，不重新引入 A。
15. **只检查直接父目录会漏掉多层路径下的旧式 submodule。** `repo/vendor/lib` 的 `vendor/.git` 不存在，但 `repo` 索引的 `vendor/lib` 是 `160000`；必须向上找最近祖先仓库，并用完整相对路径查询。
16. **`lstat` 与按路径复制之间仍有换链窗口。** 检查为普通文件后、复制前换成 symlink，按路径读取会拿到外部内容；v1 用 `O_NOFOLLOW` 打开源 index、对同一 fd `fstat` 并限量读取，不按路径二次打开/复制。
17. **实际 split/sparse index 可在配置未设置时启用，仍会读外部文件。** `link` 扩展会读 `sharedindex.*`（可被换成外部 symlink）；`sdir` 与 `040000` 目录条目会让 Git 展开并读取 tree 对象。v1 由插件解析器拒绝 `link`/`sdir`/`040000`/未知版本，不运行 `ls-files`。
18. **只拒绝 `sdir` 仍不足。** 删除 `sdir`、保留 `040000` 目录条目并关闭 sparse 配置的伪造 index 仍会被 Git 展开；格式门禁必须无条件拒绝任何 `040000` 条目。
19. **完整相对路径仍会被 Git 当作 pathspec magic。** 名为 `:lib` 的目录在 `ls-files -s -- :lib` 下返回空；v1 不运行 `ls-files`，插件解析器按字面完整路径精确匹配。
20. **`ls-files` 读取临时副本时仍会执行父仓库 `core.fsmonitor` 指定的程序。** v1 从已解析的 index 直接查 gitlink，不再运行 `ls-files`；验收断言 fsmonitor 脚本未被启动。
21. **`O_NOFOLLOW` 只保护最后一级，中间目录换链仍能读外部；FIFO 还会让 open 阻塞。** 复审九把 `.git` 换成外部 symlink、把 index 换成 FIFO 复现；v1 从可信目录句柄逐段打开、中间目录与最终文件都拒绝 symlink，`O_NONBLOCK` 打开后同 fd `fstat` 再读。
22. **配置预检后、后续 Git 命令仍会读取被替换的 config。** 复审九在 `config --no-includes` 通过后加入外部 `include.path`，`rev-parse` 仍打开了外部文件；owner 重跑预检也有同样窗口。v1 不启动任何 Git，config 只解析一次快照，后续不再读文件。
23. **`admin/HEAD` 只检查非空仍会接受无效候选。** 复审十把有效 admin 的 HEAD 写成 `definitely-not-a-head`，双向指针和 `commondir` 仍正确；v1 必须给 primary/common/admin 共用 HEAD 语法校验（`ref: refs/<refname>` 或 40/64 位 hex），入队与 owner 都执行。
24. **owner 只复验 primary `.git`/common 会漏掉祖先索引变化。** 内嵌 `.git` 的独立仓库可以先通过发现，再在等待 owner 期间被上级仓库登记为 `160000`；owner 必须重跑完整 primary 激活判据（含祖先 index），否则会错误登记。
25. **`--relative-paths` 会升到版本 1。** 该布局把 common 的 `core.repositoryformatversion` 升为 1 并设置 `extensions.relativeWorktrees=true`；v1 只支持版本 0，必须明确 inactive，而不是依赖相对指针解析。
26. **linked worktree 本身也可以是 submodule。** 复审十一在 `vendor/lib` 创建 linked worktree 后执行 `git submodule add`，Git 保留 `.git` 文件 + `commondir`，同时把父索引登记为 `160000`；只查 `.git` 目录的祖先索引会漏掉。v1 在本层 `.git` 门禁通过后，对 `.git` 目录和 `.git` 文件 + `commondir` 两种形态统一查祖先 gitlink。
27. **同路径删除重建可复用旧提示。** 删除 detached worktree 后用同一提交在原路径重建，canonical/adminId/指针/HEAD 都不变，但根目录 inode 改变；路径级 `expected` 无法区分。v1 在提示中绑定 root/admin 的 `{dev, ino}`（可用时含 birthtime），owner 提交前复验。
28. **primary 失效时缺少候选/对话框撤销。** 仅靠 owner 只能挡住提交；v1 在长轮询重挂和 primary/祖先 watcher 事件上复验完整判据，失效即清空候选、返回 `stale`、释放该 workspace 的 watcher；已登记根不自动删除。
29. **Git index 路径与文件系统 canonical 路径逐字比较会漏掉 Unicode 变体。** 复审十二在 macOS 用分解形式（NFD）的 `café` 创建内嵌 `.git` submodule，父索引在 `core.precomposeUnicode=true` 下保存预组合形式（NFC），mode 是 `160000`；逐字比较会误判为普通嵌套仓库。v1 必须按平台/config 做 Unicode 与大小写等价，无法可靠判定时 inactive。
30. **停用后没有恢复触发源，且 `evaluated` 会跳过未处理候选。** 客户端停掉重挂、宿主释放 watcher 后，primary 恢复也没有下一次调用；即使 `list` 触发，清空队列但保留 `evaluated` 也会跳过停用前已评估、未确认的候选。前稿曾增加慢速 recheck；第十七次修订按“不执行任何动作”要求取消后台恢复，改为显式重新检测；仍清空 transient `evaluated` 并保留明确 ignore。
31. **最近祖先阴性不能证明没有 superproject。** 复审十三构造 `outer/vendor/lib` 旧式 submodule，再在 `outer/vendor` 初始化独立仓库；`outer` 索引仍有 `vendor/lib` 的 `160000`，但最近 `vendor` 仓库没有 `lib`。只查最近祖先会放行；必须遍历所有祖先层，任一层命中即 inactive，无法排除即 inactive。
32. **首次门禁拒绝不应启动后台重查。** 对所有 `inactive` 返回 `retryAfterMs` 会让普通目录/仓库子目录持续轮询。v1 区分 `unactivated`（从未 active；本次发现结束、无后台）与 `lost`（曾 active 后失效；关闭旧提示并停止后台动作；第十七次修订取消前稿的慢速恢复）。
33. **首次拒绝与正常超时的 RPC 响应无法区分。** `{ prompt: undefined, viewRevision }` 同时表示 `unactivated` 和 `timeout`，客户端一个应停止、一个应立即重挂；前稿 §7 的恢复字段也不一致（第十七次修订已统一取消 retry 字段）。v1 用判别联合 `WorktreePromptWaitResult`（`prompt`/`timeout`/`unactivated`/`lost`/`stale`），宿主与客户端 schema 同时校验。
34. **authority 不可用的空列表不能作为删除映射的证据。** `refresh()` 在 authority 不可用时返回 `[]`，`list()` 无缓存也可能返回空；若面板兜底 prune 据此删除 `worktreeRoots`，authority 恢复后登记仍在但失去专用清理入口。v1 仅依据 owner 成功返回的完整快照 prune，并验收“authority 暂不可用 → 打开面板 → 恢复”后映射仍在。
35. **`registry.available` 与 `refresh()` 数组不是同一份 owner 快照证明。** follower 路径会应用远程快照后返回本地 `list()`；`available` 的当前状态与返回数组不能组合成“本次 owner 确认”。v1 消费带 `available`/`epoch`/`revision` 的 `RegistrySnapshotView`，follower 返回 owner 同一 envelope；`available=false` 的空保留映射，`available=true` 的空才删除。
36. **默认 pool 不是特殊排除项。** 主仓库作为 primary 时 `.agents/worktrees/a`/`b` 位于 primary 内，按包含规则过滤；以 `a` 为 primary 时 `b` 同 common、互不包含，会进入 B 候选。Plan/需求不能笼统写“默认 pool 一律无行为”，两种场景分别验收。
37. **`forget-workspace` 新入口当前源码不存在。** ADR 若把它算入 v1，Plan 必须单列 Registry 维护任务；v1 选择延期，ADR/需求/Plan 明确标注，专用 cleanup 不依赖它。
38. **P3/P4 不能在 owner 复验（P5）前接通写入。** 用户确认写 Registry 的时点必须晚于完整 primary/candidate 激活判据、HEAD 与目录身份实现；Plan 把首次可写 `addNew` 与 owner 复验放在 P4 同阶段，P3 只做只读预览，等待 owner 替换候选的验收断言 Registry 无写入。

### 20.11 实施返工（2026-11-14，代码审查）

PR #55 的代码审查复现了十三处实现偏离 §20.3–§20.10 的问题，全部已修复并各自留下回归：

1. **snooze-only 的 `reset` 不落盘。** `worktreeSidecar` 的 `reset` 用「去掉 snooze 的副本」做空态判断，判断永远通过，于是只有 snooze、没有 `ignored` 的工作区在 reset 时直接返回：内存清了，sidecar 仍留着延迟，重启后旧提醒复活。改为对**原始文档**判断 `ignored.length === 0 && snooze === undefined`；只清 snooze 也会写一次 revision，无内容时仍不写。回归：`tests/worktrees-sidecar.spec.ts` 的 snooze-only reset（写后重开 owner 读回为空、二次 reset 不再制造 revision）与 `tests/worktrees-discovery.spec.ts` 的服务层 reset 后重启不恢复。
2. **`fresh` 自动检查启动了持久发现。** `prompt(fresh)` 走完整 `activate`：安装 watcher、调度 owner 侧 `reconcile`（有映射时可能写 sidecar），违反「纯查询、无副作用」。改为**被动激活/被动 inventory**：只读 `resolveRepo` 与 sidecar、只重建候选队列，不装 watcher、不调度 reconcile、不写 sidecar；首个显式请求（Dialog 的 `prompt()`、`wait`、面板 list、reset）把工作区提升为持久发现一次（并恢复映射核对），统计/registry change 的 reconcile 也沿用当前姿态。回归：`tests/worktrees-discovery.spec.ts` 以 fresh 为第二个 Host 的首个调用，断言 `watching === false`、sidecar 操作只有 `read`、文件逐字不变、后台不发现新 worktree；打开 Dialog 后 watcher 与 reconcile 才出现。
3. **定时 snooze 到期后 `offered` 仍压制。** 浏览器顺序是「Toast 显示 → `seen` 认领 → 选 7/30 天」，单纯依赖 snooze 到期解除抑制不够：`offered` 会让候选在本 Host 生命周期内永久沉默（需重启/关开关/reset）。改为到期时在内存丢弃该记录并把 keys 从 `offered` 释放；sidecar 不主动写，重启后按到期规则处理。回归：`tests/worktrees-discovery.spec.ts` 覆盖 seen→7d→到期恢复。

4. **sidecar 读回先观察到到期会丢掉释放。** 到期后若先发生一次显式 sidecar 读取（面板 `list` / 命令 `list` → `describeRoots` → `loadSidecar`，或确认/cleanup 的 load），`liveSnooze` 直接把过期记录丢掉，却没有像 `expireSnooze` 那样把 keys 从 `offered` 释放；等下一次自动检查时内存里已没有记录可「到期」，`seen` 的认领便永久压制候选，直到 reset 或 Host 重启。改为统一的 `adoptSnooze`：任何来源（`loadSidecar`/`reconcileSidecar`/snooze 写入回读）在观察到过期记录时，**先释放 `offered` 中的 keys 再丢弃记录**；`expireSnooze` 复用同一释放 helper。回归：`seen` → 7d snooze → 到期 → 先 `describeRoots`（等价面板打开）→ 下一次 fresh 仍能重新提示。

5. **过期记录被重复处理，冲掉新的认领。** 到期后第一次自动检查释放原始 keys 并重新提示；操作者 `seen` 认领新提示后，一次面板 `list`（`describeRoots` → `loadSidecar`）又从 sidecar 读回**同一条**过期记录，`adoptSnooze` 再次释放 keys，把这次新认领一并删掉；下一次 session 激活于是重复提示一个已确认的候选。改为用 workspace 内存的记录指纹（mode/until/at/keys）做「每条过期记录只释放一次」，只有首次观察释放，`expireSnooze` 与 `adoptSnooze` 共用；新写入的延迟 `at` 不同，按新记录处理。回归：到期 → fresh 重新提示 → `seen` → `describeRoots` → 下一次 fresh 保持安静。

6. **后一个 snooze 吞掉先前的定时提醒。** 单条 sidecar 记录模型下，先给 A 选 7 天、之后给新出现的 B 选 7 天，会把记录替换成只含 B 的 keys：A 仍在 `offered`，但它的期限与 keys 已不在任何记录里，于是 A 在本 Host 生命周期内**永远不会**再提醒（从「稍后」退化成永久抑制）。改为 `snoozes` 记录列表 + 合并语义：新记录只**取代 keys 有交集**的旧记录，不相交的记录保留各自期限；`MAX_SNOOZE_RECORDS = 32` 兜底，读取兼容旧单对象 `snooze`。回归：A(7d) → 一天后 B(7d) → A 到期只回 A → `seen(A)` → B 到期只回 B（重启后两条记录仍在 sidecar）。
7. **共享工作区里 fresh 忽略其他 Host 的提醒。** 已激活的 Host 在后续 `fresh` 只重跑 `revalidate`（inventory），不重读 sidecar；另一 Host 新写入的 snooze 又不改变 Registry roots、不触发变更刷新，于是 B 的会话激活仍会提示 A 已选「稍后」的候选。改为每次 `fresh: true` 在过滤前从 owner 重读当前提醒投影（只读 sidecar op，不写、不建 watcher、不调度 reconcile）。回归：Host 先以空投影激活；通过 owner 写入延迟记录；下一次 fresh 必须为空（Dialog 全量列表仍可见）。

8. **部分重叠的提醒被整条删除。** 按记录合并只在「不相交」时正确：两个 Host 的提示覆盖不同候选集合时，B 的提示只含 A、A 的提示含 {A,B}；B 对 A 选「稍后」会把整条 `{A,B}` 记录替换成 `{A}`，B 的期限随之消失（它仍在 A 的 `offered` 里），本 Host 生命周期内不再提醒。改为**按 key** 处理重叠：新选择点名的 key 进入新记录，旧记录未被点名的剩余 keys 拆成一条残余记录并保留原期限/原 `at`；完全覆盖的记录才删除，不相交记录不变。回归：sidecar 部分重叠（until 与 until-new-worktree 两种）保留残余记录与原期限；服务层 A 的 7d 记录 + B 的 2d 记录部分重叠后，B 原期限前保持安静、到期只回 B、A 的新期限到期再回 A。

9. **部分重叠的残余记录被当作新记录重复释放。** 到期处理原先按整条记录指纹（含 keys）去重：共享记录 `{A,B}` 到期释放后，另一 Host 只对 A 再选「稍后」，owner 拆出的 `{B}` 残余记录 `keys` 变了但 `mode/until/at` 不变；下一次显式读取观察到它，指纹不匹配，于是再次释放 B——把操作者在「重新提示」之后的 `seen` 认领删掉，下一次激活重复提示已确认候选。改为按**延迟身份（`mode`/`until`/`at`，不含 keys）+ 单个 discovery key** 去重（`releaseSnoozeOnce`/`releaseSnoozeKeysOnce`）：残余记录不再算新记录，真正的新选择 `at` 不同、照常释放。回归：`tests/worktrees-discovery.spec.ts` 的「到期 → fresh 重提示 → `seen` 两者 → 另一 Host 只对 A 再选 7d → `describeRoots` 读回残余 → 下一次 fresh 保持安静」。
10. **有界列表淘汰记录后没有释放认领。** `MAX_SNOOZE_RECORDS = 32` 淘汰最旧记录后，该记录从后续所有投影中消失；只依赖「到期」的释放路径再也看不到它，于是它覆盖的候选被 `offered` 永久压制到 reset 或 Host 重启。改为 `observeSnoozes` 统一处理三种来源（自动过滤、任何 sidecar 读回、本 Host 的本地合并）：到期记录释放其 keys；本 Host 记得、但新投影不再覆盖其 key 的记录（被上限淘汰）同样释放。本地合并先写回内存，所以淘汰发生在本地 `mergeSnoozeRecords` 时也能立即释放。回归：`tests/worktrees-discovery.spec.ts` 的「`seen` → 7d → 另一 Host 写入 32 条不相交延迟触发淘汰 → 下一次 fresh 重新提示」。
11. **客户端丢弃 `skipped` 响应并关闭 Dialog/Toast。** 候选在渲染后发生变化时，宿主把该行放进**成功**响应的 `skipped` 而不是拒绝请求；客户端 `applyLater`/`snoozeNotice` 原先不检查就直接关闭。对「稍后」这意味着 `seen` 认领没有对应期限（本 Host 生命周期内不再提示），对「永久不再提醒」意味着 ignore 未落盘却已关闭。改为与 `confirmAdd` 一致：检查 `skipped`，Toast 只为未处理行保留提示（刷新后的 id），Dialog 保留刷新后的行 + 行错误 + skipped 计数，供操作者重试；transport/authority 失败仍静默关闭且不自动重试。回归：`tests/client-worktree.spec.tsx` 的 Toast 与 Dialog 两条（7d 与 permanent）。
12. **客户端定时选择的完成路径清掉后续生命周期的提示。** `snoozeNotice` 的失败路径只检查 `mounted`，成功路径只比较 session id：A 会话选择 7 天后切到 B，A 的请求 reject 会清掉 B 刚显示、候选已被 `seen` 认领的 Toast；A→B→A 往返后旧请求成功也会清掉第二次激活的 Toast。改为调用时捕获 `workEpoch`，两个完成路径只在 `mounted && epoch === workEpoch.current`（成功路径仍校验 session）时修改 Toast，生命周期已变的完成一律丢弃；同生命周期的失败仍静默关闭、不重试。回归：`tests/client-worktree.spec.tsx` 的跨会话失败与同会话往返成功两条。
13. **请求批次超过 64 个 id，且响应被同一上限误伤。** `seen`（Toast/Dialog）与 snooze/resolve 一次发送整个可见集合；仓库超过 64 个 worktree 时请求会被 `promptIds` 的 64 上限拒绝，而发现本身不设上限。更早的失败点是响应 schema 同样 `max(64)`：真实客户端会整份拒绝回答，Toast 完全不出现（自动检查静默失败），Dialog 也会关闭——因此 review 描述的「`seen` 被拒后已显示候选不入 `offered`」在旧代码中先被响应解析挡住，但根因相同且影响更糟。修复分两层：响应 schema 不再限制列表长度（请求上限保留 64），`WorktreeClient` 的 `seen`/`resolve`/`snooze` 按 64 个 id 顺序分批并合并答复（`seen` 求和；`resolved`/`skipped` 合并；`viewRevision`/`prompts` 取最后一批）。回归：合同响应 65 项、客户端 65/100/130 个 id 的分批、真实客户端 + 65 候选的 Toast 与两批 `seen`。

同一轮对 `src/client/WorktreePrompt.tsx` 的广泛审查还收紧了异步完成的归属：`confirmAdd`/`applyLater` 也捕获 `workEpoch`，A→B→A 后旧 Dialog 的 resolve 完成不再关闭或改写第二次激活的 Dialog；`openDialog` 与 Toast 的「×」立即递增 epoch，打开 Dialog 或显式关闭 Toast 之后的旧 snooze 完成不能再改 UI。回归：Dialog 的 add/later 往返两条，以及关闭 Toast 后部分 refused 的 snooze 不重新出现。

十三处都不改变授权语义：`addNew` 仍是唯一写路径，owner 复验与 `prompt-stale` 不变，`offered`/snooze 仍只是 UI 状态。

## 来源与验证

迁移自 ADR-0039 原文（2026-11-08 创建，经第十七至第二十六次修订）。验收证据与实施状态以[路线账本](../plans/active/2026-09-12-multi-root-workspace.md)与相关实施计划为准。

## 限制

本文件为历史参考，不替代 ADR-0039 的决策、授权或清理资格判定。
