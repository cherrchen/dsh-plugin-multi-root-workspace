---
schema: 1
id: plan-2026-12-12-stage-5d-contract-delta-register
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: accepted
closure_report: report-2026-12-12-stage-5d-acceptance
---

# Stage 5D 合同增量登记表（Contract Delta Register）

## 目标与范围

本登记表把 Stage 5D 的 77 条 AS-IS `INV-*` 逐条映射到目标处置，并索引 Stage 5D 引入的合同增量。它只做追踪与引用：规范性行为由目标合同（Stage 5E 实例化）拥有，理由由 ADR 拥有，本表不复制两者正文。

AS-IS 基线（只读，本阶段不改写）：`docs/contracts/` 的 8 份合同、77 条唯一 INV，以及 `docs/requirements/product-definition.md` 的 PRD-001–012 / NFR-001–008 / AC-001–007。目标合同 ID（`TGT-*`）是 Stage 5E 的占位 owner，不是已存在的文档。

处置词汇（严格按维护者定义）：`RETAIN` 保留原行为合同；`AMEND` 部分修订；`REPLACE` 由新合同替代；`ADD` 新增合同；`RETIRE` 经批准取消；`OPEN` 等待 ALIGN。未明确批准变更的合同默认 `RETAIN`——PoC 未实现某项能力不构成 `RETIRE` 或缩减的理由。

## 基线与非目标

- 交付基线：`develop@38b4aba52f21d5c4280607cf9ed03212b4e4678e`。PoC 证据：`feat/refactor-poc@a484866c829d56931dab13d90a4f36b8a2b3636e`（只读，不合并）。
- 证据代码（下同）：**E1** `feat/refactor-poc@a484866:docs/reports/2026-12-12-stage-5c2-final-closure.md`；**E2** 同分支 `…/2026-12-12-stage-5c2-safety-gate-revalidation.md`；**E3** 同分支 `…/2026-12-11-stage-5c2-production-integration.md`；**E4** `../dsh-multi-root-workspace-lab/reports/round4-final-closure.md`；**E5** 各合同「验证映射」；**E6** 同分支 `evidence/stage5c2/results/inv-dispositions.tsv`；**E7** Lab `reports/round2-closure.md`、`round3-closure.md`、`R3-closeout.md`；**E8** `docs/decisions/`。
- **证据状态与处置不是一回事。** E6 的 `R` / `A` / `N` 是「PoC 是否重新取证」（re-evidenced / as-is suite / not mounted），不是目标处置。77 条中 58 条在 PoC 中未挂载，仍按默认 `RETAIN` 处理，并进入验证义务。
- 非目标：不修改任何 AS-IS 合同、ADR 正文或历史证据；不在本阶段写目标合同正文；不因 PoC 缺口缩窄安全合同。

### 规范性所有权

| 文档 | 角色 | 规范性 |
| --- | --- | --- |
| `docs/requirements/` | 产品需求与 AC | 是（产品层） |
| `docs/contracts/` | AS-IS `INV-*` 与验证映射 | 是（当前行为） |
| `docs/decisions/ADR-*` | 决定、理由与边界 | 是（决定层，不写实现细节） |
| Stage 5E 目标合同（`TGT-*`） | TO-BE 规范正文 | 是（目标行为） |
| 本登记表 / 增量说明 / OD / VOR | 追踪、索引与义务 | 否 |
| `docs/reports/` | 时点证据与结论 | 否 |

`TGT-*` 在 Stage 5E 实例化前没有规范正文；任何 Stage 5D 文档都不得被当作目标合同正文引用。AS-IS 合同正文在本阶段未被修改。

## 任务与依赖

### 1. 77 条 INV 的目标处置

**AS-IS 原文与 TO-BE 语义分开计。** 本阶段未修改任何合同正文，77 条的 AS-IS 原文全部保留；下表「TO-BE 语义」列是目标处置，"AMEND/REPLACE" 只表示目标语义相对原文的部分修订或替代，不表示已经修改合同文档。

#### 本地授权（AS-IS owner `docs/contracts/local-authorization.md`）

| INV | 处置 | 目标语义 / 义务 |
| --- | --- | --- |
| INV-LOCAL-001 | AMEND `CD-A11` | 授予目标 = canonical 路径 + 可信物理身份；卷暂缺只停 Effective；可信重现只读复原；替换即 `redirected`（ADR-0069） |
| INV-LOCAL-002 | AMEND `CD-AM-01` | Stored 三态不变；Effective 可写集合按模式派生（Native `inherit`→`read-write`） |
| INV-LOCAL-003 | AMEND `CD-AM-02` | 空根直通保留；Native 的 fence 由上游实现 + 原生接缝承担，插件不再拥有进程内 fence |
| INV-LOCAL-004 | AMEND `CD-AM-02` | 同一 `writableRoots` 驱动一致性不变；Native 由上游拼装方言、插件只提供根与能力准入，Enhanced 由品牌 Provider 拼装（ADR-0058/0072） |
| INV-LOCAL-005 | RETAIN | 工具封顶只收窄、身份来自真实 dispatch，不变 |
| INV-LOCAL-006 | RETAIN | `protectedHome` 与单次 `allowed-once` 提权不变；Native 不可表达的拒绝见 `CD-AM-02` |
| INV-LOCAL-007 | REPLACE `CD-RP-01` | 单键品牌门禁 → 组合健康门禁（`TGT-LIFECYCLE`，ADR-0065） |
| INV-LOCAL-008 | AMEND `CD-AM-03` | 精确 allowlist 保留；「两个 provider 行例外」按双模式与 rc.5 基线重述 |
| INV-LOCAL-009 | AMEND `CD-AM-04` | 单 owner 与失权收紧保留；介质、IPC 与 fencing 由 ADR-0061 更新 |
| INV-LOCAL-010 | RETAIN | 受保护路径与 `maxAdditionalRoots` 不变 |
| INV-LOCAL-011 | AMEND `CD-A12` | WorkspaceKey 仍为（StoreId, 拼写）；Root/Membership/Grant 分离，不同 Workspace 可引用同一物理 Root 但授权独立；同 Key 共享不分区（ADR-0067） |

#### 根注册表（AS-IS owner `docs/contracts/root-registry.md`）

| INV | 处置 | 目标语义 / 义务 |
| --- | --- | --- |
| INV-REG-001 | AMEND `CD-AM-05` | 单写路径扩展为「队列 + 事务 + 凭证消费 + revision + receipt」 |
| INV-REG-002 | RETAIN | `refresh()` 只读重校验、不改写 |
| INV-REG-003 | RETAIN | 原始拼写身份键与 v0.1.14 一次性迁移不变；JSON→SQLite 迁移另见 `CD-A02` |
| INV-REG-004 | AMEND `CD-AM-06` | 三态语义不变；存储编码更新，旧版本互读条款由迁移状态机替代 |
| INV-REG-005 | AMEND `CD-AM-07` | mutation 前重分类保留，执行位置改到 owner 事务内 |
| INV-REG-006 | RETAIN | 上限按全部记录计数、只拒新增 |
| INV-REG-007 | AMEND `CD-AM-04` | 唯一 authority 的介质、peer 认证与代际语义更新 |
| INV-REG-008 | AMEND `CD-AM-08` | 面板与命令共享校验保留；端点形状扩展为 Web/TUI/Desktop 三 Host |

#### Agent 上下文（AS-IS owner `docs/contracts/agent-context.md`）

| INV | 处置 | 目标语义 / 义务 |
| --- | --- | --- |
| INV-CTX-001 | RETAIN | 拓扑快照与有效授权陈述不变；新 Core 必须重新路由（VOR-16） |
| INV-CTX-002 | RETAIN | 零根与安全提示不变；重新路由（VOR-16） |
| INV-CTX-003 | RETAIN | 顶层指令在第一步前投递不变；重新路由（VOR-16） |
| INV-CTX-004 | RETAIN | 子目录触碰后投递不变；重新路由（VOR-16） |
| INV-CTX-005 | RETAIN | 指令预算与去重不变；重新路由（VOR-16） |
| INV-CTX-006 | RETAIN | 撤销与撤回走 user 上下文不变；重新路由（VOR-16） |
| INV-CTX-007 | RETAIN | 指令发现边界不变；重新路由（VOR-16） |
| INV-CTX-008 | RETAIN | Skills 命名空间、逐根与全局开关不变；重新路由（VOR-16） |
| INV-CTX-009 | RETAIN | LSP 路由到附加根 workspace root 不变；重新路由（VOR-16） |
| INV-CTX-010 | RETAIN | Resume 限制与失效语义不变；重新路由（VOR-16） |

#### Files 浏览（AS-IS owner `docs/contracts/files-browsing.md`）

| INV | 处置 | 目标语义 / 义务 |
| --- | --- | --- |
| INV-FILES-001 | RETAIN | 节点身份 = 根引用 + 授权世代不变（VOR-16） |
| INV-FILES-002 | RETAIN | 本地接管与打开契约不变（VOR-16） |
| INV-FILES-003 | RETAIN | 远端浏览是部署断言而非本地路径（VOR-16） |
| INV-FILES-004 | RETAIN | 元数据租约与刷新不变（VOR-16） |
| INV-FILES-005 | RETAIN | 失效二分（授权 vs 可用性）不变（VOR-16） |
| INV-FILES-006 | RETAIN | 搜索边界与截断不变（VOR-16） |
| INV-FILES-007 | RETAIN | 下载授权与预算不变（VOR-16） |
| INV-FILES-008 | RETAIN | 预览的独立授权与不透明资源不变（VOR-16） |
| INV-FILES-009 | RETAIN | 行菜单可用性与置灰语义不变（VOR-16） |
| INV-FILES-010 | RETAIN | 线协议形状与运行时校验不变（VOR-16） |
| INV-FILES-011 | RETAIN | 本地 withheld 边界（只读/失效行不可写）不变（VOR-16） |

#### SSH 远端（AS-IS owner `docs/contracts/remote-environments.md`）

| INV | 处置 | 目标语义 / 义务 |
| --- | --- | --- |
| INV-REMOTE-001 | RETAIN | 默认关闭不变（VOR-17） |
| INV-REMOTE-002 | RETAIN | 个人凭据边界与业务输出分离不变（VOR-17） |
| INV-REMOTE-003 | RETAIN | SSH 兼容门禁独立于本地矩阵不变（VOR-17） |
| INV-REMOTE-004 | RETAIN | 远端根挂载条件不变（VOR-17） |
| INV-REMOTE-005 | RETAIN | 逐操作准入不变（VOR-17） |
| INV-REMOTE-006 | RETAIN | `remote_copy` 协议与字节预算不变（VOR-17） |
| INV-REMOTE-007 | RETAIN | `remote_bash` 协议与隔离范围不变（VOR-17） |
| INV-REMOTE-008 | RETAIN | 远端 Files 委托与本地路径禁止不变（VOR-17） |
| INV-REMOTE-009 | RETAIN | Windows 发起端独立与两阶段切换不变（VOR-17） |
| INV-REMOTE-010 | RETAIN | 失败分类与信息最小化不变（VOR-17） |
| INV-REMOTE-011 | RETAIN | 管理主机密钥扫描边界不变（VOR-17） |
| INV-REMOTE-012 | RETAIN | 主机密钥保存与连接绑定不变（VOR-17） |

#### Worktree（AS-IS owner `docs/contracts/worktree.md`）

| INV | 处置 | 目标语义 / 义务 |
| --- | --- | --- |
| INV-WORKTREE-001 | RETAIN | 默认关闭与惰性发现不变（VOR-17） |
| INV-WORKTREE-002 | RETAIN | 只读发现不变（VOR-17） |
| INV-WORKTREE-003 | RETAIN | 候选归属与主 checkout 判定不变（VOR-17） |
| INV-WORKTREE-004 | RETAIN | 不自动增删根或 worktree 不变（VOR-17） |
| INV-WORKTREE-005 | RETAIN | 提示生命周期不变（VOR-17） |
| INV-WORKTREE-006 | RETAIN | 提示与授权的对应（确认才登记）不变（VOR-17） |
| INV-WORKTREE-007 | RETAIN | 清理边界与显式确认不变（VOR-17） |
| INV-WORKTREE-008 | RETAIN | 开关与设置语义不变（VOR-17） |
| INV-WORKTREE-009 | RETAIN | 线协议与端点形状不变（VOR-17） |

#### Auto Review（AS-IS owner `docs/contracts/auto-review.md`）

| INV | 处置 | 目标语义 / 义务 |
| --- | --- | --- |
| INV-REVIEW-001 | RETAIN | 默认关闭与双入口不变（VOR-17） |
| INV-REVIEW-002 | RETAIN | 精确联合合同（版本/代次）不变（VOR-17） |
| INV-REVIEW-003 | RETAIN | 只读上下文不变（VOR-17） |
| INV-REVIEW-004 | RETAIN | reviewer 指令独立于用户上下文不变（VOR-17） |
| INV-REVIEW-005 | RETAIN | 快照一致性与多基线不变（VOR-17） |
| INV-REVIEW-006 | RETAIN | 关闭与回退语义不变（VOR-17） |
| INV-REVIEW-007 | RETAIN | 会话身份与派生键不变（VOR-17） |
| INV-REVIEW-008 | RETAIN | 实现隔离（不共享可变状态）不变（VOR-17） |

#### OPS 兼容（AS-IS owner `docs/contracts/ops-compatibility.md`）

| INV | 处置 | 目标语义 / 义务 |
| --- | --- | --- |
| INV-OPS-001 | RETAIN | 默认关闭与版本范围不变（VOR-17） |
| INV-OPS-002 | RETAIN | 开关代次与失效语义不变（VOR-17） |
| INV-OPS-003 | RETAIN | 保守拒绝先于正文副作用不变（VOR-17） |
| INV-OPS-004 | RETAIN | 原生围栏独立、不被 OPS 覆盖不变（VOR-17） |
| INV-OPS-005 | RETAIN | 执行保护生命周期与无豁免不变（VOR-17） |
| INV-OPS-006 | RETAIN | 结果观察者不改写结果不变（VOR-17） |
| INV-OPS-007 | RETAIN | 关闭后的披露语义不变（VOR-17） |
| INV-OPS-008 | RETAIN | 保守子集与延期范围不变（VOR-17） |

> 上表逐条列出全部 77 条：LOCAL 11、REG 8、CTX 10、FILES 11、REMOTE 12、WORKTREE 9、REVIEW 8、OPS 8。TO-BE 语义统计：`RETAIN` 64 / `AMEND` 12 / `REPLACE` 1 / `RETIRE` 0；AS-IS 原文修改 0。

### 2. 增量索引（21 项）

ID 约定：`CD-AM-*` = `AMEND`，`CD-RP-*` = `REPLACE`，`CD-A*` = `ADD`。

21 项增量均已在 2026-12-12 ALIGN 后获得批准；`approved` 表示维护者已在 Stage 5D 任务书或 ALIGN 中授权，无待批项。

| ID | 处置 | 原 INV / 需求 | 目标 owner | ADR | 批准 | 变化摘要 |
| --- | --- | --- | --- | --- | --- | --- |
| CD-AM-01 | AMEND | LOCAL-002、PRD-003 | TGT-LOCAL-AUTH | 0059 | approved | Effective 可写集合按模式派生；Stored 三态不变 |
| CD-AM-02 | AMEND | LOCAL-003/004/006、NFR-001 | TGT-LOCAL-AUTH | 0058/0059/0072 | approved | 执行点按模式划分；正向能力 allowlist、默认拒绝与最小范围 |
| CD-AM-03 | AMEND | LOCAL-008、NFR-003/004 | TGT-DISTRIBUTION | 0058/0064/0071 | approved | 兼容门禁、迁移默认 Native、Native 兼容检查、四维回滚 |
| CD-AM-04 | AMEND | LOCAL-009、REG-007、PRD-008 | TGT-AUTHORITY | 0061 | approved | SQLite 单 owner、Strict IPC、generation fencing |
| CD-AM-05 | AMEND | REG-001 | TGT-AUTHORITY | 0061 | approved | 单写路径扩展为事务内全序列 |
| CD-AM-06 | AMEND | REG-004、PRD-002 | TGT-ROOT-REGISTRY | 0059/0060 | approved | 三态存储编码与旧版本互读→迁移状态机 |
| CD-AM-07 | AMEND | REG-005 | TGT-ROOT-REGISTRY | 0061 | approved | 重分类在 owner 事务内完成 |
| CD-AM-08 | AMEND | REG-008、PRD-002 | TGT-HOST | 0063 | approved | 三 Host 共享校验与端点形状 |
| CD-RP-01 | REPLACE | LOCAL-007、NFR-002 | TGT-LIFECYCLE | 0065/0070 | approved | 品牌门禁→组合健康；Ready 由五类正交事实派生、非凭证 |
| CD-A01 | ADD | 新模式（PRD-003/008） | TGT-LIFECYCLE | 0058/0059/0070/0071 | approved | 五类正交状态；Pending Restart 与 Ready 并存；迁移默认 Native |
| CD-A02 | ADD | 身份与迁移（PRD-001） | TGT-IDENTITY | 0060/0071 | approved | 身份索引、Rename/Copy/Fork；Desired 保留、旧 Writer 不并存、四维回滚 |
| CD-A03 | ADD | 持久授权（PRD-008） | TGT-AUTHORITY | 0061 | approved | 事务内容、创建期保护、崩溃恢复 |
| CD-A04 | ADD | 敏感操作（NFR-001） | TGT-AUTHORITY | 0062 | approved | 计划绑定凭证、一次性消费、设置不授权 |
| CD-A05 | ADD | Host 支持（PRD-001/005） | TGT-HOST | 0063/0074 | approved | 三 Host 同级；TUI 业务等价、GUI-only 等价入口、制品级认证 |
| CD-A06 | ADD | 发行（NFR-003/004） | TGT-DISTRIBUTION | 0064/0071 | approved | 双完整制品、单 Core、自包含、rc.5；四维回滚 |
| CD-A07 | ADD | 能力声明（NFR-008） | TGT-CAPABILITY | 0058/0070/0072/0075 | approved | 机器可读能力注册表、六门禁与证据认证 |
| CD-A08 | ADD | 工程安全（NFR-002） | TGT-ENG | 0073 | approved | 生产制品隔离、零可达 Hook、覆盖率非回退 |
| CD-A09 | ADD | 撤权时序（NFR-001） | TGT-AUTHORITY | 0068 | approved | 提交点撤权、实时准入、在途重验、已运行快照、PTY 输入重验 |
| CD-A10 | ADD | 混合 Host（NFR-002） | TGT-LIFECYCLE | 0066 | approved | 共享授权合同 + 按 Host 能力准入；不做全局交集 |
| CD-A11 | ADD | LOCAL-001、REG-005；NFR-008 | TGT-IDENTITY | 0069 | approved | 路径 + 可信物理身份；暂缺只停 Effective；可信重现复原 |
| CD-A12 | ADD | LOCAL-011；PRD-001 | TGT-IDENTITY | 0067 | approved | WorkspaceKey=（StoreId, 拼写）；Root/Membership/Grant 分离与授权隔离 |

### 3. 需求覆盖（PRD / NFR / AC）

需求文本全部保留（本阶段未修改需求文档）；下表「TO-BE 语义」表示承载合同与执行点是否被增量修订。

| 需求 | 承载合同 | TO-BE 语义 | 说明 |
| --- | --- | --- | --- |
| PRD-001 工作区模型 | LOCAL-011、REG-003 | AMEND + ADD | CD-A12（WorkspaceKey 与隔离）、CD-A11（物理身份） |
| PRD-002 根管理 | REG-002/004/005/006/008 | RETAIN + AMEND | AM-06/07/08 |
| PRD-003 授权一致 | LOCAL-001–006 | AMEND | AM-01/02、A11；LOCAL-005/006 承载保留 |
| PRD-004 模型认知 | CTX-001–007 | RETAIN | 新 Core 重路由义务 VOR-16 |
| PRD-005 Files | FILES-001/002/011 | RETAIN | VOR-16 |
| PRD-006 Skills | CTX-008 | RETAIN | VOR-16 |
| PRD-007 LSP | CTX-009 | RETAIN | VOR-16 |
| PRD-008 多 Host | LOCAL-009、REG-007 | AMEND + ADD | AM-04、A03、A10 |
| PRD-009 Worktree | WORKTREE-001–009 | RETAIN | VOR-17 |
| PRD-010 Auto Review | REVIEW-001–008 | RETAIN | VOR-17 |
| PRD-011 OPS | OPS-001–008 | RETAIN | VOR-17 |
| PRD-012 SSH | REMOTE-001–012、FILES-003–010 | RETAIN | VOR-17 |
| NFR-001 执行层保证 | LOCAL-004/006/007 | AMEND | AM-02、RP-01、A01/A09 |
| NFR-002 失败关闭 | LOCAL-007/009 | REPLACE + AMEND | RP-01、AM-04、A07、A08 |
| NFR-003 空根等同未装 | LOCAL-003/008 | AMEND | AM-02/03 |
| NFR-004 精确兼容 | LOCAL-008 | AMEND | AM-03、A06 |
| NFR-005 有界资源 | 各合同上限条款 | RETAIN | A03 的有界 IPC/队列义务 |
| NFR-006 可诊断 | 拒绝语义 | RETAIN + ADD | A01/A03 的状态与错误分类 |
| NFR-007 最小侵入 | 约束 | RETAIN | A05/A06 不得改上游、不得新增 session 事件 |
| NFR-008 平台诚实 | 平台边界 | AMEND + ADD | A07 矩阵、A11 物理身份 |
| AC-001–AC-004 | LOCAL-002/003/004/006/008 | RETAIN + AMEND | 见对应 INV |
| AC-005 | WORKTREE/REVIEW/OPS/REMOTE 默认值 | RETAIN | 默认关闭不变 |
| AC-006 | 文档与证据治理 | RETAIN | A07 + `pnpm docs:check` |
| AC-007 | 打包与启动 | AMEND | A06 双制品、`pack:check`/`smoke:packed` |

### 4. 功能与非功能需求覆盖（FR / NFR）

要求原文由 `docs/requirements/local-workspace.md` 与 `remote-environments.md` 拥有。**需求文本全部保留**；TO-BE 语义列区分「纯保留」与「文本保留、承载合同被 δ 修订」。

| 需求 | 文本 | TO-BE 语义 | 承载 / 增量 |
| --- | --- | --- | --- |
| FR-LOCAL-001 | 保留 | RETAIN | REG-001/005 |
| FR-LOCAL-002 | 保留 | RETAIN | REG-002/004/005/006/008 |
| FR-LOCAL-003 | 保留 | AMEND（承载） | LOCAL-002/006、REG-004；AM-01/02/06 |
| FR-LOCAL-004 | 保留 | AMEND（承载） | LOCAL-003/004；AM-02 |
| FR-LOCAL-005 | 保留 | AMEND（承载） | LOCAL-002/004/005；AM-01/02 |
| FR-LOCAL-006 | 保留 | AMEND（承载） | LOCAL-003/008；AM-02/03 |
| FR-LOCAL-007 | 保留 | RETAIN | CTX-001/002 |
| FR-LOCAL-008 | 保留 | RETAIN | CTX-003–007 |
| FR-LOCAL-009 | 保留 | RETAIN | FILES-001/002/011 |
| FR-LOCAL-010 | 保留 | RETAIN | CTX-008 |
| FR-LOCAL-011 | 保留 | RETAIN | CTX-009 |
| FR-LOCAL-012 | 保留 | AMEND（承载） | LOCAL-009、REG-007；AM-04、A03 |
| FR-LOCAL-013 | 保留 | RETAIN | WORKTREE-001–009 |
| FR-LOCAL-014 | 保留 | RETAIN | REVIEW-001–008 |
| FR-LOCAL-015 | 保留 | RETAIN | OPS-001–008 |
| FR-LOCAL-016 | 保留 | AMEND（承载） | REG-008、LOCAL-008；AM-03/08 |
| NFR-LOCAL-001 | 保留 | AMEND（承载） | LOCAL-004/006/007；AM-02、RP-01 |
| NFR-LOCAL-002 | 保留 | REPLACE + AMEND（承载） | LOCAL-007/009；RP-01、AM-04 |
| NFR-LOCAL-003 | 保留 | AMEND（承载） | LOCAL-008；AM-03 |
| NFR-LOCAL-004 | 保留 | AMEND + ADD（承载） | 平台边界；A07 注册表 |
| NFR-LOCAL-005 | 保留 | RETAIN | 各合同上限条款 |
| NFR-LOCAL-006 | 保留 | RETAIN | 面板文案与空态 |
| NFR-LOCAL-007 | 保留 | RETAIN | 状态/日志；A01/A03 增加状态面 |
| NFR-LOCAL-008 | 保留 | RETAIN | 最小侵入约束 |
| FR-REMOTE-001–013 | 保留 | RETAIN | REMOTE-001–012、FILES-003–010 |
| NFR-REMOTE-001–007 | 保留 | RETAIN | REMOTE-001–012 |

FR-REMOTE 与 NFR-REMOTE 区间内每条文本与语义均为 `RETAIN`：SSH 远端合同未被本阶段任何决定修改；新组合下的行为保持由 VOR-17 全量验证。

## 验收与验证

- 覆盖判定：77 条 INV 全部逐条处置；PRD-001–012、NFR-001–008、AC-001–007 全部出现；FR-LOCAL-001–016、NFR-LOCAL-001–008、FR-REMOTE-001–013、NFR-REMOTE-001–007 全部有处置。
- 一致性判定：每条非 `RETAIN` 的 INV 必须引用存在的 `CD-*`；每个 `approved` 增量必须引用既有 ADR 与维护者授权来源（ALIGN 记录在开放决定登记表）。
- 语义判定：`docs:check` 通过只证明结构与链接；行为语义需人工复核，并且不得把本表当规范正文引用。
- 增量正文与字段完整度：[执行面说明](./2026-12-12-stage-5d-contract-delta-specifications.md)（9 项）与[系统面说明](./2026-12-12-stage-5d-contract-delta-specifications-system.md)（12 项）。

## 风险与回滚

- **误用风险**：`TGT-*` 是占位 ID，若被当作已发布合同引用会造成假承诺；Stage 5E 必须以其正式文档替换引用。
- **缩窄风险**：把 PoC 未实现的能力写成 `RETIRE` 是最主要的失败模式；本表以默认 `RETAIN` 与显式义务阻止它。
- **回溯改写风险**：本表任何改动都不得修改 AS-IS 合同正文；若发现合同与证据冲突，记录为 OD 或义务，不改写历史。
- **回滚**：本表为 Stage 5D 过程记录；若阶段未被验收，删除增量索引不影响 AS-IS；不得据此提交任何合同修订。

## 文档影响

新增本登记表与增量说明；不修改 `docs/contracts/`、`docs/requirements/`、已接受 ADR 正文与历史报告。索引更新见决策、计划与报告 README。AS-IS 原文修改数为 0；TO-BE 语义统计为 `RETAIN` 64 / `AMEND` 12 / `REPLACE` 1。

## 收尾

已验收归档（PASS WITH LIMITATIONS，`a83a7cd9`）；验收记录见[验收报告](../../reports/2026-12-12-stage-5d-acceptance.md)。未获授权不 commit/push/tag/release；不自动进入 Stage 5E。本表已按 AR-03 复核 AS-IS 原文与 TO-BE 语义，并同步实际统计。
