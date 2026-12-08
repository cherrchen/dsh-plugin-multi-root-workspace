---
schema: 1
id: ref-adr-0039-lifecycle
type: reference
status: historical
lang: zh
date: 2026-11-08
---

# ADR-0039 生命周期与持久化

## 范围与适用版本

本文件是 [ADR-0039](../decisions/ADR-0039-worktree-aware-root-suggestions.md) 的从属参考，收录 激活判据、Inventory/候选身份、宿主持久化（sidecar）与状态机细节。适用版本、授权与生命周期边界与 ADR-0039 相同；本文件不独立表达决策。

## 技术参考

### 2. 激活：路径防护 + Git 自身校验

#### 2.1 入口与 inactive

入口是 `session.header.cwd`（primary root）。非 Git 目录或仅为 Git 仓库子目录时，不执行本功能的发现、提示、清理追踪、sidecar 写入或后台重查；曾 active 后失效同样适用，只做一次旧提示/资源收尾。既有手动 Additional Root 管理不受影响。**不向祖先目录查找 `.git`**；只检查 `<primaryRoot>/.git`。以下一律 inactive，不挂 watcher、不写 sidecar、不产生提示：

- 主仓库子目录、linked worktree 子目录；
- 普通目录、伪 `.git` 目录、伪 admin；
- submodule（`.git` 文件无 `commondir`，或旧式 `.git` 目录 parent index `160000`）、`--separate-git-dir` 主 checkout（`.git` 文件无 `commondir`）、bare 仓库及其派生的 linked worktree；从 `--separate-git-dir` 派生的 linked checkout（`.git` 文件 + `commondir`）不在此列，B 支持；
- Windows 网络/设备路径（UNC、`\\?\`、`\\.\`、映射网络盘 canonical 后为 UNC）以及 POSIX `//server/share`；
- 元数据无法打开/解析、config 含 `include`/非空 `core.worktree`/启用 `extensions.worktreeConfig`、index 格式门禁失败、或指针与磁盘不一致。

#### 2.2 元数据 I/O 防护（P1-4）

在跟随任何指针之前先做路径防护，避免 `stat`/`realpath` 触发 SMB 认证：

1. 对 `<primaryRoot>/.git` 做 `lstat`：指针文件必须是**普通文件**，不得是 symlink；目录形态必须是**目录**，不得是 symlink。
2. 读取 `<primaryRoot>/.git`、`<admin>/gitdir`、`<admin>/commondir` 时：有界读取（4 KiB），拒绝 NUL，按 UTF-8 解码失败即 inactive；只接受普通文件。
3. 对原始 primary 和指针拼写先做词法防护。拒绝 UNC、设备、Windows 非完整盘符路径、POSIX `//` 和 NUL；相对指针以 §2.3 的基准拼接并保留各段。先验证每段再处理其后的 `..`，避免规范化把 Git 实际经过的 symlink 消掉。
4. 指针链上的 admin 目录、common 目录、指针文件都不得是 symlink；这不是 Git 的通用限制，而是本功能的保守边界：宁可 inactive，也不跟随可能指向网络的链接。
5. 通过防护后，才允许在 trusted fd 下读取/解析元数据；admin 必须是目录，common 必须是目录，`commondir` 必须指向目录，`gitdir` 必须指回 `<primaryRoot>/.git`；不启动 Git。

本地挂载的网络盘无法仅凭路径词法证明；Windows UNC/设备路径已拒绝，POSIX 网络挂载仍可能触发内核网络 I/O。这是平台限制，不作为本功能的安全承诺。

#### 2.3 指针解析基准（P2-2）

v1 只支持 `core.repositoryformatversion=0`；`git worktree add --relative-paths` 会生成版本 1 并设置 `extensions.relativeWorktrees=true`，该布局在 v1 直接 inactive。下表的相对基准仅用于版本 0 中出现的相对指针（手工/legacy），不表示支持 `--relative-paths`。

| 指针 | 解析基准 |
| --- | --- |
| `<primaryRoot>/.git` 的 `gitdir:` | 包含 `.git` 的目录，即 primaryRoot |
| `<admin>/gitdir` | admin 目录 |
| `<admin>/commondir` | admin 目录 |

相对路径按上表解析后再做 2.2 的防护；不允许用 `realpath` 结果反推基准。

#### 2.4 结构校验：不启动 Git，只消费元数据快照

v1 **不启动任何 Git 子进程**：`rev-parse`、`config`、`ls-files`、`worktree list` 都不运行。Git 命令会读父配置（`core.fsmonitor`）、展开 sparse index、跟随 pathspec/对象；这些副作用无法在预检与调用之间可靠封住。校验改为插件自己打开、验证、解析元数据快照；快照之后不再读文件，也不启动 Git。

**元数据 I/O（所有指针/config/HEAD/index）**：

- POSIX 从根目录句柄开始，逐级用 `openat` 和 `O_NOFOLLOW` 打开。相对于已打开的父目录检查最后一段的类型，读取和目录枚举使用得到的句柄。Darwin 用 `fstatat`，Linux 用 `statx`，能力缺失时判为 inactive。规范路径从内核句柄取得，再用独立的受控路径遍历核对身份。 [Darwin stat ABI](https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/bsd/sys/stat.h) · [Linux statx ABI](https://raw.githubusercontent.com/torvalds/linux/master/include/uapi/linux/stat.h)
- Windows 只接受可证明是本地卷的盘符。以卷 GUID 为遍历起点，持有每层目录的防重命名句柄，并拒绝同句柄报告的任何 reparse point；对已验证文件使用同一句柄读取。卷身份或句柄无法证明时判为 inactive。 [Windows 文件句柄](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew) · [卷 GUID 路径](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getvolumenameforvolumemountpointw)
- 最终文件用 `O_NOFOLLOW|O_NONBLOCK` 打开（FIFO 不会阻塞），对**同一 fd** `fstat`，确认普通文件后限量读取；不按路径二次打开/复制。
- 任何 symlink、非普通文件、FIFO/设备、读取超限、打开失败 → inactive。
- P0 覆盖：最终文件换链、中间目录换链、FIFO。

**config 快照**：

- 打开 `<common>/config`（主 repo 与 linked worktree 都读 common；同一 trusted fd；`O_NOFOLLOW|O_NONBLOCK`、bounded），解析 section/key；拒绝 `include.*`/`includeIf.*`（不跟随）、`core.worktree` 非空、`extensions.worktreeConfig=true`、`extensions.relativeWorktrees=true`、`core.splitIndex=true`、`core.sparseCheckout=true`、`index.sparse=true`；`core.repositoryformatversion` 必须为 0（**v1 不支持版本 1，包括 `git worktree add --relative-paths`**）；`extensions.objectFormat` 缺省/`sha1`；`core.bare` 从同一快照读；同时记录 `core.precomposeUnicode`/`core.ignorecase` 供祖先索引路径等价使用（不拒绝，只影响比较）。
- 每次校验只解析一份 config 快照，同一次校验内不再按路径重读；owner 提交时重新解析一份快照，仍不启动 Git。预检后替换 config 不会让 Git 打开外部 include；若 owner 的新快照含 include，直接拒绝。
- 无法解析/未知格式 → inactive。

**repository 结构**：

- `.git` 是目录：`HEAD` 通过下面的 HEAD 快照校验；`config`；`objects` 目录；`refs` 目录；否则 inactive。
- `.git` 是文件：`gitdir:` 指向 admin；admin 在 `common/worktrees/<id>` 下；admin `HEAD` 通过 HEAD 快照校验、`gitdir`/`commondir` 普通非 symlink；common 的 `config`/`HEAD`（通过 HEAD 快照校验）/`objects`/`refs` 有效；无 `commondir`（separate-git-dir main / submodule main）→ inactive；有 `commondir`（linked checkout，含 separate 派生）→ B 支持。
- bare：common config `core.bare=true` → inactive。
- submodule：`.git` 文件无 `commondir` → inactive（submodule main / separate main）。**本层 `.git` 门禁通过后，两种 checkout 形态都做祖先 gitlink 检查，并必须走完所有上级仓库，不能停在最近祖先**：`.git` 目录，以及 `.git` 文件 + `commondir` 的 linked worktree，都从 `dirname(root)` 向上逐级找祖先 `.git`；对每个祖先仓库读取 config/index 快照，用该祖先根到 root 的完整相对路径按平台等价规则查 index，解码路径时保留文件名开头的 U+FEFF：
  - 任一祖先的条目 mode `160000` → submodule → inactive；
  - 该层没有匹配 → **继续检查下一层更外层的祖先**，不能因最近祖先阴性就放行（近层独立仓库可能遮住外层真正的 superproject）；
  - 祖先 `.git` 是 symlink、无 `commondir` 的指针文件、config include/core.worktree/extensions、index `link`/`sdir`/`040000`/未知版本、或读取/判定失败 → **无法在读取边界内排除 gitlink → inactive**；
  - 直到没有更外层祖先 `.git` 且所有层都阴性 → 正常 repo。无祖先 → 正常 repo。
  **linked worktree 本身也可以是 submodule**，不能因 `.git` 是文件就跳过；普通仓库子目录仍在第一道 `.git` 门禁直接退出，不进入祖先链。
- A 直接复用 linked primary 的快照证明 common 身份，按 §1 过滤。

**HEAD 快照**：

- primary、common、admin 共用同一个 HEAD 校验器；`<gitdir>/HEAD` 用 trusted fd、`O_NOFOLLOW|O_NONBLOCK`、1 KiB 上限读取。
- 内容必须是单行（可有一个结尾 LF）：要么 `ref: refs/<refname>`，要么 40/64 位十六进制；不允许 CR/NUL/额外行/其他文本。`definitely-not-a-head` 这类内容直接 inactive。
- `ref:` 部分按 Git refname 语法校验（非空、`refs/` 前缀、无控制/空格/`~^:?*[`/反斜杠、无 `..`/`@{`/`//`、组件不以 `.` 开头或以 `.lock`/`.` 结尾）；不解析引用、不读对象。
- 十六进制长度必须匹配 `extensions.objectFormat`：v1 只接受 `core.repositoryformatversion=0` 且 objectFormat 缺省/`sha1`，即 40 位；`sha256`/其他格式 → inactive。hex 只做语法/长度校验，不解析对象。
- 入队和 owner 提交都执行同一校验；primary/common/admin 任一无效 → inactive/`prompt-stale`。

**父 index 快照**：

- index 文件用上面的 trusted fd/O_NOFOLLOW/O_NONBLOCK/bounded 读取；插件解析 v2/v3/v4 header/entries/extensions；拒绝 `link`（split）、`sdir`（sparse）、**任何 `040000` 目录条目**、未知版本/解析失败。
- 由解析器按 Git index 的 `/` 拼写匹配完整相对路径；**不能只做 UTF-8 字节逐字比较**。路径等价规则按平台与仓库 config 定义：
  - Linux：UTF-8 字节精确比较；`core.ignorecase=true` 时再按大小写不敏感比较。
  - macOS：相对路径与 index 路径都做 Unicode 归一化。`core.precomposeUnicode` 缺省为 true（NFC），false 时 NFD；为覆盖索引在另一种设置下写入的情况，同时接受 NFC/NFD 两种形式。`core.ignorecase` 为 true 或文件系统大小写不敏感时再做大小写折叠。
  - Windows：路径按大小写不敏感比较；不做 Unicode 归一化。
  - 索引路径或相对路径不是合法 UTF-8、同一等价键出现冲突 mode、或平台/config 无法可靠判定 → inactive。
- mode `160000` 必须精确；`:lib` 只是路径，无 pathspec magic。
- 不运行 `ls-files`；不读 sharedindex/tree/objects；不执行 `core.fsmonitor`。

**对象与外部程序**：

- v1 不解析 commit 对象、不读 `objects`；`objects/info/alternates`/`http-alternates` 非空仍防御性拒绝；不写 `.pack`。
- 不执行 hooks/fsmonitor/attributes/外部程序；没有 `GIT_*` 子进程环境需要净化。

#### 2.5 验收边界

必须显式断言以下布局**不挂 watcher、不写 sidecar、不产生提示**：普通目录、伪 `.git`（只有 `HEAD`+`config`，无 `objects`/`refs`）、伪 admin（互指但 common 无效）、admin 不在 `common/worktrees/` 下、主仓库子目录、linked worktree 子目录、submodule（`.git` 指针文件与旧式内嵌 `.git` 目录两种形态）、bare 派生的 linked worktree、`include`/非空 `core.worktree`/`extensions.worktreeConfig=true`、UNC/设备、FIFO/非普通文件。

v1 B 的专门验收：

- **不启动 Git**：父仓库设置 `core.fsmonitor` 脚本；v1 不运行任何 Git 子进程，断言脚本未被启动、标记文件不存在。
- **元数据 I/O**：最终 index 换成外部 symlink；中间 `.git` 换成外部 symlink；index 换成 FIFO。三种都必须在 trusted fd 的逐段 `O_NOFOLLOW`/`O_NONBLOCK` 下失败或拒绝，断言外部文件没有被读取、FIFO 没有阻塞。
- **config 快照**：先解析 config，再把同一份 config 换成含外部 `include.path` 的版本；初始快照不受影响；owner 提交时重新解析新快照，看到 include 即拒绝；**不启动 Git**，断言外部 include 没有被打开。
- **HEAD 语法**：primary/common/admin 分别写入 `definitely-not-a-head`、空文件、CR/多行、39/41 位 hex；入队与 owner 提交都拒绝，不提示、不登记。合法 `ref: refs/heads/...` 与 40 位 hex 必须通过；不解析引用/对象。
- **owner primary 祖先索引**：构造一个内嵌 `.git` 的独立仓库作为 primary，先通过发现；在等待 owner 队列期间把它在上级仓库索引中登记为 `160000`，此时 primary `.git`、common 与 B 候选都不变。owner 必须重跑完整 primary 判据（含祖先 index）→ `prompt-stale`，不能只凭 canonical/common 未变写入。
- **同路径删除重建**：删除一个 detached worktree，再用同一提交在原路径重建；canonical、adminId、`.git`/`gitdir`/`commondir`、HEAD 内容都相同，但根目录 inode 改变。owner 必须比对 `rootIdentity`/`adminIdentity` → `prompt-stale`；已登记根的路径级恢复策略不变。
- **`--relative-paths`/版本 1**：`git worktree add --relative-paths` 会把 common 升到 `core.repositoryformatversion=1` 并设置 `extensions.relativeWorktrees=true`；v1 只支持版本 0，断言这种布局不提示、不登记，而不是依赖相对指针解析。
- **伪 `.git`/伪 admin**：只有 `HEAD`+`config`、没有 `objects`/`refs` 的 `.git` → inactive；admin 与外部普通目录 `.git` 互指但 common 的 `HEAD`/`objects`/`refs` 无效 → inactive。
- **submodule 两形态**：`.git` 指针文件（无 `commondir`）直接排除；旧式内嵌 `.git` 目录用 `repo/vendor/lib`：`vendor/.git` 不存在，完整相对路径 `vendor/lib` 在祖先 `repo` index 中为 `160000` → inactive。`vendor/lib` 只是普通嵌套仓库 → active。再用 `:lib` 目录验证字面路径；祖先 config 换成外部 `include.path`、祖先 index 换成 symlink/FIFO、index 含 `link`/`sdir`/`040000` → 都无法判定 → inactive。
- **近层独立仓库遮蔽**：`outer/vendor/lib` 是旧式 submodule，`outer` 索引有 `vendor/lib` 的 `160000`；再在 `outer/vendor` 初始化独立仓库，使最近的 `vendor` 仓库对 `lib` 为阴性。必须继续检查更外层 `outer` 并命中 `160000` → inactive；不能因最近祖先阴性放行。linked worktree 版本同样覆盖；普通仓库子目录仍在第一道门禁直接退出。
- **linked worktree 本身是 submodule**：在 `repo/vendor/lib` 创建 linked worktree（`.git` 文件 + `commondir`），再由上级仓库执行 `git submodule add` 把 `vendor/lib` 登记为 `160000`；此时 `.git` 仍是文件、`commondir` 仍正确。primary 与 B 候选都必须在本地 `.git` 门禁通过后做祖先 gitlink 检查 → 均 inactive；owner 提交也 `prompt-stale`。没有祖先 gitlink 的普通 linked worktree 仍 active。
- **Unicode NFC/NFD**：macOS 上创建分解形式（NFD）的 `café` 内嵌 `.git` 子模块，父索引在 `core.precomposeUnicode=true` 下保存预组合形式（NFC）的 `café`，mode `160000`。按 2.4 的等价规则必须识别为 submodule → inactive；NFC/NFD 拼写不同但指向同一目录的用例不能因字节不同而放行。`core.precomposeUnicode=false`/NFD 形式同样覆盖；同一等价键出现冲突 mode → inactive。
- **对象扇出 symlink**：`objects`/`objects/info` 为真目录、无 alternates，但 `objects/<prefix>` 指向外部目录；v1 不解析 commit 对象，断言外部对象没有被读取。
- **`--separate-git-dir`**：主 checkout 自身的 `.git` 文件没有 `commondir` → inactive；从该仓库派生的两个 linked worktree（`.git` 文件 + `commondir`）→ **B active**，可相互发现/提示；不重新引入 A。
- **首次拒绝不后台重查（P2）**：普通目录、主仓库子目录、linked worktree 子目录在首次门禁失败 → `activation='unactivated'`；断言无 candidates/watcher/sidecar、`worktreePromptWait` 返回 `{ status:'unactivated', viewRevision }`（无 `retryAfterMs`）、客户端不启动后台重查；只有面板/命令 `list` 或用户显式重新检测能再次尝试。
- **wait 结果判别（P2）**：正常超时返回 `{ status:'timeout', viewRevision }` 并立即重挂；`unactivated`/`lost` 返回各自 status 与 viewRevision，停止重挂；`stale` 带 reason，用于 active workspace 的候选变化。所有分支均禁止 `retryAfterMs`；宿主/客户端 schema 同时验收。
- **RegistrySnapshotView 空快照（P2）**：authority 不可用时 `RegistrySnapshotView={available:false, roots:[], epoch, revision}` → 保留 `worktreeRoots` 映射；owner 确认登记为空时 `{available:true, roots:[], epoch, revision}` → 允许删除映射。follower 必须返回 owner 的同一 envelope，不能应用后回退本地 `list()`；`list()` 无缓存为空不参与 prune。验收分别覆盖“不可用返回空，映射保留”和“owner 确认空，映射删除”。
- **并发与跨 epoch 验收（P2）**：两个 Host 同时发起映射新增/删除/修剪，在 owner 队列外用 barrier 同时放行；断言 owner 逐项读取最新状态、无覆盖/复活。旧客户端空快照之后另一个 Host 新增根与映射，再提交 prune，必须在 owner 内重取完整快照并保留新增映射。owner 重启/接管后，旧 epoch 的匹配映射重新绑定，已移除根的映射删除；恢复前 unavailable 保留全部映射；旧 epoch 的在飞写请求拒绝且不自动重放。
- **默认 pool 两场景**：主仓库作为 primary 时，`.agents/worktrees/a`、`b` 都在 primary 内 → 不提示；以 `a` 为 primary 时，`b` 同 common、互不包含 → 进入 B 候选（受 registry/上限/ignore 约束）。没有 pool 特殊排除规则；两个场景分别验收。
- **active → lost（P2）**：移走 primary `.git`、使 workspace 成为仓库子目录或新增祖先 gitlink；复验失败后清空候选，返回 `{ status:'lost', viewRevision }`，关闭提示、释放 watcher、取消在飞等待及定时器。推进测试时钟，断言无自动 wait/recheck/inventory、无 sidecar/Registry 写入。
- **显式恢复（P2）**：primary 恢复后仍无后台动作；用户执行面板/命令 `list` 或显式重新检测才激活。旧 prompt ID 失效；未处理候选以新 ID 出现，明确忽略的候选不出现。
- 主仓库根正常添加 B（`primary.shape='main'`、`candidate.kind='worktree'`）必须 active；真实 linked worktree 根（B）必须 active。

A 的验收在 B 完成后进行：默认 pool 与外部 linked checkout 均可候选；伪指针、反向绑定失败或不可用身份均拒绝；`--separate-git-dir=/unrelated/.git` 加同名源码文件的反例也不得把 `/unrelated` 作为授权目标。

### 3. Inventory、候选身份与事件

#### 3.1 Inventory

workspace 创建/首次查询时做一次全量 inventory：受控枚举 `common/worktrees/*/gitdir`，按 2.2/2.3 解析并双向校验，包含所有已存在、任意创建者的 worktree。对每个候选先做对象库/submodule/index 防护，再做 `admin/HEAD` 与 common 结构校验；失败则跳过。**不启动 Git、不解析 commit 对象；不调用 `git worktree list`**。B 不依赖 A 的候选。

#### 3.2 候选身份与 move/rebuild（P2-2）

候选身份不是单一 `adminId`：

```ts
type CandidateKey = string
// = adminId + '\0' + canonical(worktreeRoot) + '\0' + canonical(adminGitdirTarget)
```

- `evaluated` 使用 `CandidateKey`；`prompted` 使用 discovery key（B 由 `CandidateKey` 派生，A 为 `main-checkout\0<canonical common>`）。A 候选在每次 primary 复验时重算，直接进入共享提示队列。
- 状态转换：

| 之前 | 事件 | 之后 | 动作 |
| --- | --- | --- | --- |
| active | admin dir 消失 | `unregistered` | 丢弃候选；映射保留；徽标；`cleanupEligible=false`（路径仍存在）；普通 Remove |
| active | worktree 根目录消失 | `directory-missing` | 丢弃候选；映射保留；`cleanupEligible=true`（路径确认缺失） |
| active | admin `gitdir` 指向新路径 | `moved` | 旧候选失效；旧路径缺失 → `cleanupEligible=true`；新路径按 B 重新评估 |
| 路径缺失（cleanupEligible） | 同路径同 adminId 重建 | `changed` | **不自动清除警告**；路径存在 → `cleanupEligible=false`；普通 Remove；旧登记仍在则 `addNew` duplicate |
| 路径缺失（cleanupEligible） | 同路径新 adminId 重建 | `changed` | 同上；新候选进入 inventory，但 `addNew` duplicate，直到旧根普通 Remove/清理 |
| 任意 | 无 watcher 时同路径重建 | 不可可靠区分 | 按 active 处理；L4 残余；面板仍提供手动 Remove |

- **删除信号只决定状态/徽标；清理资格只由 §6.1 的 `record.path` 确认缺失 + `addedAt` 决定。** admin 消失但路径仍存在不是 cleanup，只是 `unregistered` 徽标 + 普通 Remove；本表与 §6.1–§6.4 必须一致。（2026-11-16：`cleanupEligible` 行的徽标呈现拟由 [ADR-0045](../decisions/ADR-0045-worktree-cleanup-panel-ui.md)（Proposed）调整；分类与授权不变。）

- 可可靠识别的是：admin 目录增删、根目录删除事件、admin `gitdir` 变更。**不可可靠识别**的是：宿主重启/无 client 期间同路径、同 adminId 的重建；此时 inventory 只看到路径存在，服务无法证明它换过；这是 L4 残余的一部分。

#### 3.3 事件与降级

| 监听点 | 过滤 | 用途 |
| --- | --- | --- |
| `<common>` | `filename === 'worktrees'` 或 `null` | `worktrees/` 出现/消失 |
| `<common>/worktrees` | 非递归；admin 增删；`null` 也 reconcile | 发现/删除信号 |
| 每个 `<admin>` | `gitdir`/`commondir`；忽略 `index`/`logs`/`locked`/`AUTO_MERGE.lock` | move/repair |
| 每个 B 根的父目录 | 过滤 `basename(worktreeRoot)`；`null` 也 reconcile | 手动删除（L8） |
| primary `.git`（dir/file） | 非递归；`null` 也 reconcile | primary 被移走/替换；触发 2.4 完整复验 |
| 祖先 `.git`/index（best-effort） | 祖先目录/index 变化 | 新增 gitlink/祖先索引变化 |
| watcher error/close | — | degraded；长轮询超时 reconcile |

- 去抖 150ms。
- `filename === null` 不是“忽略”，而是“无法定位条目，做一次 debounce reconcile”。
- admin watcher 上限 128；父 watcher 按父目录共享、按 basename 过滤。超过上限时标记 `degraded`，只保留 `worktrees` watcher + 超时/重连 reconcile，**不得声称逐 admin/父目录事件完整**。
- 不使用 `setInterval`，不做周期性 git 扫描。客户端用 `worktreePromptWait` 长轮询（≤20s）；正常路径由 `fs.watch` 事件唤醒；degraded 时才在超时重挂时 reconcile。

### 5. 宿主持久化：按 primaryKey 分文件

```text
$DSH_HOME/storages/multi_root_workspace.worktree-prompts/
  <sha256(primaryKey)>.json
```

```json
{
  "version": 1,
  "revision": 0,
  "primaryKey": "<verbatim primaryKey>",
  "primaryRoot": "<verbatim>",
  "ignored": [
    { "key": "main-checkout\u0000<path>", "kind": "main-checkout", "path": "<path>", "addedAt": "..." }
  ],
  "worktreeRoots": [
    {
      "rootId": "<registry root id>",
      "adminId": "<worktrees/<id>>",
      "common": "<common git dir>",
      "path": "<worktreeRoot>",
      "rootAddedAt": "<registry record addedAt at creation>",
      "addedAt": "<mapping write time>",
      "mapRevision": 0,
      "registryEpoch": "<owner snapshot epoch>",
      "registryRevision": 0
    }
  ]
}
```

- 文件名 `sha256(primaryKey)`；文件内保留 `primaryKey`/`primaryRoot` 便于诊断。不同 workspace 的写隔离，修复单文件跨 Host 丢失其他 workspace 映射的问题。
- `revision` 是 sidecar 文档的单调版本；每次映射新增/删除/修剪都递增。每条 `worktreeRoots` 记录写入时的 `mapRevision`，以及 `addNew` 返回的 owner `registryEpoch`/`registryRevision`。
- **映射修剪的并发边界**：唯一 owner 在既有 Registry 串行队列内读取最新 sidecar 与完整 Registry 快照，再修改并落盘；具体规则唯一见 §6.8。follower 只发操作请求，不提交文件快照或删除清单作为真源。
- `ignored` 只服务于 A/B **发现**；`kind` 覆盖 `main-checkout` 与 `worktree`。清理/删除流程从不读取它。
- `worktreeRoots` 只记录**本功能通过 `addNew` 新建的 B 根**；A 根与用户手动添加/revive 的根不进入。每条含 `rootId`、`adminId`、`common`、`path`、`rootAddedAt`；`common` 用于诊断/展示，清理复验以 `record.path` 的存在性与 `addedAt` 绑定为准。
- **唯一写者**：只有持有既有 store-wide kernel lease 的 Registry owner 能读写 sidecar；owner 本地请求和 follower IPC 请求进入与 Registry mutation 相同的串行队列。队列内读取最新文件 → 应用操作 → 临时文件 + `fsync` + `rename`，完成后才释放队列；rename 只保证完整文件替换，跨 Host 排序由 owner 保证，不依赖文件 CAS。内部使用已持队列的 helper，禁止嵌套排队死锁。
- ignore/reset、映射新增/删除/prune 全部走该 owner 路径。`promptsRoot` 绑定同一 store 的固定 sidecar 目录，不能由 follower 指定；共享握手核对配置，不匹配拒绝。旧 owner 拆除时先 drain sidecar 写入再释放既有 lease；不新增第二把 lease。旧 epoch 请求拒绝，结果不明先对账，不自动重放。
- 写入顺序固定：owner 在同一队列操作内完成 `addNew` 的 Registry 持久化，再写 B 映射，最后返回；不允许 follower 事后补写。不是跨文件事务：崩溃窗口仍是“根已登记但无映射”，按手动根处理、cleanup 拒绝。删除/ignore 清除也在该队列内按顺序执行。
- `promptsRoot` 不可写/损坏：owner memory-only + warning，follower 不另建可写副本；owner 重启/接管后 ignore 与映射可能丢失，根按手动根处理。authority 不可用时保留只读投影，不受理 sidecar mutation；恢复后先对账。
- `workspaceForget` 的未来实现将删除对应文件（v1 延期）；当前文件为空时由 owner 在队列内删除。

## 来源与验证

迁移自 ADR-0039 原文（2026-11-08 创建，经第十七至第二十六次修订）。验收证据与实施状态以[路线账本](../plans/active/2026-09-12-multi-root-workspace.md)与相关实施计划为准。

## 限制

本文件为历史参考，不替代 ADR-0039 的决策、授权或清理资格判定。
