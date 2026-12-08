---
schema: 1
id: ref-domain-model
type: reference
status: current
lang: zh
date: 2026-12-08
---

# 领域模型：工作区、根与授权

## 范围与适用版本

本文件定义本产品当前已确认的领域术语、身份、所有权与生命周期，作为需求、架构与合同的共同词汇。它描述“概念是什么”，不重复行为不变量；可观察行为由 `docs/contracts/` 拥有。

覆盖：Workspace、Session origin 与 effective cwd、Primary Root、本地附加根登记、访问授予、成员资格、拒绝边界、Registry authority、根引用、本地根与远端根绑定的领域边界，以及 Worktree 与 Environment/Connection 的领域语义。

不覆盖：Auto Review、OPS 兼容与客户端交互的领域对象；它们的适用行为由对应合同拥有。本文件不提前定义未确认的产品语义。

适用版本：当前 `develop` 实现与精确支持矩阵内的 DSH 宿主。领域术语不规定模块、文件或包结构；实现可以变化，术语与已确认语义保持。

## 技术参考

### Workspace

Workspace 是“当前属于同一工作区的目录与远端根的成员集合”。它不是一个独立持久实体，也没有单独的 workspace id。

身份是二元组：存储介质（同一 `$DSH_HOME` 下的 Registry 存储）加 Primary Root 的词法拼写（`primaryKey(session.header.cwd)`）。因此：

- 同一拼写的多个 Session，在 Registry authority 可用时看到同一成员集合；
- 共用存储的多个 Host 按同一键共享成员；
- 指向同一 canonical 目录的不同拼写（符号链接拼写与实际路径）是不同的 Workspace，记录不合并；
- 主根改名或换成链接不会把记录迁移到新拼写；新拼写是一个没有登记记录的 Workspace。

例外是一次性升级迁移：v0.1.14 及更早版本写入的 canonical-key 记录，在首次串行访问时复制到原始拼写 key；旧 canonical key 保留不动；原始拼写 key 在记录清空后保留空记录，阻止再次回读 legacy 记录（[根注册表合同](../contracts/root-registry.md) INV-REG-003）。该迁移是历史存储的兼容行为，不构成当前 Workspace 身份的第二来源，也不允许在迁移完成后继续按 canonical key 双读。

canonical 路径用于几何、执行与 `primary-overlap` 判定，不用于合并 Workspace 身份。

### Session、Session origin 与 effective cwd

Session 的身份是 Session id。Session origin 是 `session.header.cwd` 的原始拼写，是 Registry/scope 键、主根与面板权威的唯一来源。effective cwd 是上游 `workingDirectory` 的当前目录，只作显示、相对路径基与上游执行边界。

改 effective cwd 不改变 Session origin、Workspace 身份、成员集合或已发放的授权；已启动进程保留启动时的权限快照。Session 结束后，Workspace 的登记记录继续存在。

### Primary Root

Primary Root 是一个 Workspace 中唯一的本地主根，身份来源是 Session origin。上游 `sandboxPolicy.resolve().workspaceRoot` 是执行边界，可能随 effective cwd 移动；它不是本插件的身份来源。上游 profile 的 `workspace.path` 是本插件之外的配置概念，不参与 Registry 键。

### 本地附加根登记（Local Additional Root Registration）

一条登记是持久记录，包含：稳定 `id`、canonical `path`、恰好一个授予字段、访问级别、可选别名与 Skills 元数据、`addedAt`。

- 身份是 `id`：别名、访问级别、`path` 重记与 revive 都不改变 id；显式移除后再添加会产生新的 id。
- 所有权属于 Workspace 键；存储由 Registry authority 拥有。
- 登记不等于授权：登记存在只说明“用户曾要求这个目录属于工作区”，是否授予由状态与授予目标决定。

### 访问授予（Access Grant）

授予由“授予目标 + 访问级别”组成。授予目标是登记时记录的 canonical 目录（`recordedPath` / `readOnlyRecordedPath` / `readWriteRecordedPath` 之一）；每次解析都要求当前 canonical 路径仍等于它，否则登记为 `redirected` 并撤销授予。

访问级别是 `inherit` / `read-only` / `read-write`。`read-only` 根仍是成员（可读、可路由、可注入指令、可浏览），但任何写入路径都不得获得它；`read-write` 固定在只读会话中仍可写。授予不因 effective cwd 改变而转移。

### 成员资格（Membership）

成员资格是“当前可用的登记”的投影：`available` 记录成为成员，`missing` / `redirected` / 结构性 `invalid` 不成为成员。只读根是成员。成员集合回答“这个目录/远端根是否属于工作区”，不回答“这次调用能不能写”。

有效可写集合在每次调用时派生：成员 ∩（访问级别 × 当前会话模式）∩ 工具上限。`deniedRoots` 是负授权集合，不创造成员或授予。

### 拒绝边界（Deny Boundary）

拒绝边界来自仍然存在的登记的授予目标：它声明“这个目录不得写”，即使该登记当前 withheld。它不创造任何正向授权。

拒绝边界在 `missing`、`redirected`、`membership-conflict`、存量 `protected-path` 与 `primary-overlap` 下保留；结构性 `invalid` 不发布边界。显式移除登记是撤回该边界的唯一用户操作。主根改名、换链、列表顺序、move 与重启都不能撤销它。

### 根状态与生命周期

| 状态 | 含义 | 成员 | 拒绝边界 |
| --- | --- | --- | --- |
| `available` | 目录存在且 resolution 等于授予目标 | 是 | 按访问级别保留 |
| `missing` | 目录当前不存在 | 否 | 保留 |
| `redirected` | resolution 不再等于授予目标 | 否 | 保留 |
| `invalid`（结构性） | 缺少/多重授予、非绝对路径、重复 id | 否 | 不发布 |
| `invalid`（membership-conflict / protected-path / primary-overlap） | 授予目标完整可信，但与其他边界冲突或落入保护区 | 否 | 保留 |

生命周期转换：

- 新增：创建新 id，记录 canonical 路径与授予目标。
- 重新登记同一目录：若匹配到 withheld 记录，则 revive 原 id；只能回到原授予目标，访问级别可显式改变。若记录已被移除，则创建新 id。
- 目录消失/恢复：由一次 `refresh()` / `list` 重新分类，不写存储。
- 更改访问级别：钉到 `read-only` 永远允许；其他目标要求记录此刻 `available`。
- 移除：删除记录，同时结束成员资格与拒绝边界。

### Registry 与 Registry Authority

Registry 是 Workspace 成员与本地根授权的持久权威。Registry authority 是同一存储上的唯一写者：持 store-wide 内核 lease 的进程打开域并排序 mutation 与新操作准入；其他 Host 作为 follower 经内核认证 IPC 访问。

authority 不可用不等于“没有限制”：无法读取的记录可能携带只读边界，因此两个可写模式都只允许主根回退，不把空表当作已证明的空授权。

### 根引用（Root Reference）

“根引用”是寻址，不是身份。本地 Registry 的引用可以是 id、path、ordinal 或带校验字段的 entry；Files 页签的 `RootRef` 是 `primary` / `additional` / `remote` 的界面寻址联合。两者都不改变根的身份，也不得把显示路径或远端拼写当作授权依据。

### 本地根与远端根绑定

两者共享“属于哪个 Workspace”的键与用户词汇，但不是同一领域对象：

| 维度 | 本地附加根 | 远端根绑定 |
| --- | --- | --- |
| 所属域 | 本地 Registry v1 | 独立的远端记录域 |
| 身份 | `id` + 授予目标 | Workspace 键 + `environmentId` + `rootId` + binding digest/incarnation |
| 访问模型 | `inherit` / `read-only` / `read-write` | 跟随当前 Session 模式，最高 workspace-write；绑定声明 `actions` 与传输方向，无逐根三态 |
| 成员资格 | 进入 scope、指令、LSP、Skills | 不进入 `setAdditionalRoots`、scope、指令、LSP 或 Skills；是显式工具与 Files 的授权端点 |
| 状态 | `available` / `missing` / `redirected` / `invalid` | `registered` / `withheld` / `revoked` |
| 失效依据 | canonical resolution 与记录边界 | 当前 manifest 的绑定身份与 digest |
| 连接依赖 | 本地文件系统 | 远端连接；连接不可用不撤销 grant，但阻止新操作 |

环境切换不改变 Session 或 Workspace 身份；远端绑定仍按同一 Workspace 键归属。远端连接失效不改变本地根成员资格，也不把远端根变成本地根。

### Worktree 与 Git 仓库

Worktree 是一个 Git checkout，与同一仓库共享 common 对象库与 admin 元数据。它不是本插件的持久领域实体，也没有独立授权；插件只在发现时读取其元数据，用于判断“这个 checkout 是否值得建议登记为附加根”。

- **Git Repository（common）**：共享的 Git 元数据与对象库。身份由 common/admin 的文件系统身份与指针关系证明，不由目录名推断。
- **Worktree checkout**：主 checkout 或 linked checkout；由 checkout 路径 + common/admin 关系识别。checkout 本身不是成员，也不携带授予。
- **候选（Candidate）**：只读发现的建议项，不是成员、没有授予。只有用户在确认框中选择后才经正常根登记成为附加根。
- **A / B 两类候选**：B 是同一仓库的其他 worktree，登记后是普通附加根；A 是 linked primary 的主 checkout 根，仅在 `workspace-write` 下出现，授权范围包含主 checkout 源码树与共享 Git 元数据。
- **Sidecar**：按 Workspace 持久化 B 根映射、忽略与 snooze 记录。它不是授权数据；`seen` / `offered` 是当前 Host 的内存提示状态，不持久化、不跨 Host 共享。Sidecar 丢失或损坏只影响提示与清理追踪，相关根退化为手动根。
- **清理**：只针对 B 类受跟踪根，且要求登记路径确认缺失、登记身份未变、用户显式确认。发现与提示都不自动删除根。
- **激活状态**：`unactivated` / `active` / `lost`。首次判据失败或曾激活后失去证据都停止后台动作；只有显式操作重新检测。
- **非 Git、未知布局或无法证明的元数据**：inactive，不产生候选；不启动 Git 子进程、不猜测。

Worktree 发现与登记不改变“授权必须由用户确认”的边界；它只是把候选交给正常根登记流程。

### Environment 与 Connection

Environment 是部署清单声明的远端目标身份；Connection 是 Host 到该目标的运行时通道。两者不是同一对象，也不互相替代授权。

- **Environment**：由 `environmentId`、主机密钥、账户、平台、传输方式、命名空间、Helper/执行/传输/配额配置与凭据隔离声明定义。`environmentId` 不可复用；配置 digest 绑定环境与绑定身份。Environment 不是运行时连接，也不保存凭据。
- **本地环境**：Host 自身的本地执行；Primary Root 属于本地环境。远端准入中的 `local` 端点没有 `environmentId`。
- **Connection**：Host 持有的 helper 或 SFTP 通道。它是运行时资源，不是 grant；连接可用性不构成授权，连接失败也不撤销已有 grant。
- **远端根绑定**：Workspace 键 + `environmentId` + `rootId` + binding digest/incarnation。状态为 `registered` / `withheld` / `revoked`，由当前 manifest 决定；每次操作仍需 Registry 有序准入。
- **权限**：远端根没有逐根三态；权限跟随当前 Session 模式、最高 workspace-write，并受绑定声明的 `actions`、传输方向与已验证能力约束。
- **切换**：环境/后端切换不改变 Session 或 Workspace 身份。切换分两阶段：尚未确认时失败不写新记录，旧代次继续；确认切换后旧代次立即退役，新代次证明失败保持不可用，不回退。
- **连接失效**：grant 保留，但新操作被拒绝；不自动 revive，也不把远端根变成本地根。
- **托管档位**：当前只开放个人模式；团队与 hardened broker 未发布，未开放时不得降级为个人模式。

## 来源与验证

- 身份与 origin：`src/compat/session-directory.ts`、`src/roots.ts`（`primaryKey`）、ADR-0012、ADR-0028。
- 本地根、授予与状态：`src/roots.ts`（`RegisteredRoot`、`RootStatus`、`classifyStoredRoots`）、`src/registry.ts`（`add`、`setAccess`、`remove`）、`src/scope.ts`（`project`）、合同 INV-LOCAL-001/002/010/011 与 INV-REG-003/004/005。
- 远端边界：`src/remote/records.ts`、`src/remote/contract.ts`、`src/remote/manifest.ts`、ADR-0030、合同 INV-REMOTE-002/005/008/009。
- Worktree：`src/worktrees.ts`、`src/worktrees/repository.ts`、`src/worktrees/common.ts`、`src/worktrees/sidecar.ts`、ADR-0039、ADR-0045、合同 INV-WORKTREE-001–009。
- Environment/Connection：`src/remote/manifest.ts`、`src/remote/plane.ts`、`src/remote/ssh-environment.ts`、`src/remote/personal/`、ADR-0030、ADR-0032、ADR-0049、ADR-0056、合同 INV-REMOTE-001–012。
- 直接测试入口：`tests/scope.spec.ts`、`tests/registry.spec.ts`、`tests/roots.spec.ts`、`tests/shared-registry.spec.ts`、`tests/remote-registry.spec.ts`、`tests/worktrees-contract.spec.ts`、`tests/worktrees-owner.spec.ts`、`tests/worktrees-discovery.spec.ts`。
- 2026-12-08 已运行 `tests/scope.spec.ts`、`tests/registry.spec.ts`、`tests/shared-registry.spec.ts`：3 文件、149 passed（Darwin arm64，Node 24.18.0）。未运行平台矩阵与 live 环境。

## 限制

- 本文件只覆盖已由当前合同或已接受 ADR 决定的语义；未决主题保持在协调计划中，不在此提前定义。
- 它是领域词汇参考，不是行为合同；具体拒绝码、并发顺序、平台矩阵与验证状态由合同拥有。
- Auto Review、OPS 兼容与客户端交互的领域对象尚未纳入本模型；它们的行为由对应合同拥有。
- Worktree 与 Environment/Connection 只定义领域语义；具体发现算法、清单格式、凭据存储与平台矩阵由合同、reference 与指南拥有。
- 领域概念的统一不意味着运行时接口、存储表或模块结构的统一。
