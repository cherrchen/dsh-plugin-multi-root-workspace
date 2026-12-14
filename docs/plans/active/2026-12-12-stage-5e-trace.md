---
schema: 1
id: plan-2026-12-12-stage-5e-trace
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: accepted
closure_report: report-2026-12-14-stage-5e-freeze
---

# 设计追踪矩阵

## 目标与范围

按稳定 ID 双向查找模块、行为变化与后续义务。

## 基线与非目标

沿用[设计计划](./2026-12-12-stage-5e-design.md)的输入与权限。仅做追踪，行为归[目标合同](../../target/contracts/behavior-v1.md)，实现归[目标架构](../../target/architecture/README.md)。不提升证据等级。

## 任务与依赖

### 决定 → 增量 → 唯一行为 owner

列中 ADR 与 VOR 省略前缀，模块名依[包图](../../target/architecture/integration-v1.md)。ADR-0057 贯穿全部模块，约束每行依赖方向，经 CD-A05/A06 接至 VOR-08/09/13；不虚构专属增量。ADR-0068 由 0081 修订，AM-02 服从 A09。OD-01 至 10 顺次由 ADR-0067、0066、0068、0069、0071、0072、0070、0073、0074、0075 落实。

| ADR | Delta | INV 后缀或需求 | TGT | 模块 | VOR |
| --- | --- | --- | --- | --- | --- |
| 0059/0079/0081 | CD-AM-01 | LOCAL-002、PRD-003 | TGT-LOCAL-AUTH | execution | 05/23 |
| 0058/0059/0072/0076/0077/0079/0081/0083 | CD-AM-02 | LOCAL-003/004/006、NFR-001 | TGT-LOCAL-AUTH | execution | 01/03/05/23 |
| 0058/0064/0071 | CD-AM-03 | LOCAL-008、NFR-003/004 | TGT-DISTRIBUTION | distribution | 13/14/24 |
| 0061 | CD-AM-04 | LOCAL-009、REG-007、PRD-008 | TGT-AUTHORITY | authority | 11/15/21 |
| 0061 | CD-AM-05 | REG-001 | TGT-AUTHORITY | authority | 11 |
| 0059/0060/0079/0081 | CD-AM-06 | REG-004、PRD-002 | TGT-ROOT-REGISTRY | workspace | 14/24 |
| 0061 | CD-AM-07 | REG-005 | TGT-ROOT-REGISTRY | workspace | 04/18 |
| 0063 | CD-AM-08 | REG-008、PRD-002 | TGT-HOST | hosts | 08/09/15 |
| 0065/0070/0076/0081/0083 | CD-RP-01 | LOCAL-007、NFR-002 | TGT-LIFECYCLE | activation | 03/22 |
| 0058/0059/0070/0071/0076/0077/0081/0083 | CD-A01 | 新模式（PRD-003/008） | TGT-LIFECYCLE | activation | 03/20/22/24 |
| 0060/0071 | CD-A02 | 身份与迁移（PRD-001） | TGT-IDENTITY | identity | 14/15/18 |
| 0061 | CD-A03 | 持久授权（PRD-008） | TGT-AUTHORITY | authority | 11/12 |
| 0062 | CD-A04 | 敏感操作（NFR-001） | TGT-AUTHORITY | authority | 11/15 |
| 0063/0074 | CD-A05 | Host 支持（PRD-001/005） | TGT-HOST | hosts | 08/09/10 |
| 0064/0071 | CD-A06 | 发行（NFR-003/004） | TGT-DISTRIBUTION | distribution | 10/13/14 |
| 0058/0070/0072/0075/0076/0079/0080/0081/0082/0083 | CD-A07 | 能力声明（NFR-008） | TGT-CAPABILITY | capabilities | 23/25 |
| 0073 | CD-A08 | 工程安全（NFR-002） | TGT-ENG | distribution | 13/19 |
| 0024/0025/0061/0068/0076/0077/0078/0079/0081 | CD-A09 | 撤权时序（NFR-001） | TGT-AUTHORITY | authority | 01/11 |
| 0066/0076/0079/0081/0083 | CD-A10 | 混合 Host（NFR-002） | TGT-LIFECYCLE | activation | 02/03/22 |
| 0069/0076/0077/0080/0082 | CD-A11 | LOCAL-001、REG-005；NFR-008 | TGT-IDENTITY | identity | 18 |
| 0067 | CD-A12 | LOCAL-011；PRD-001 | TGT-IDENTITY | identity | 04/15 |

### RB-014、016、018、020 修订交叉索引（历史，时序见下节）

[ADR-0076](../../decisions/ADR-0076-host-relative-security.md)、[ADR-0077](../../decisions/ADR-0077-local-execution-boundaries.md) 与 [ADR-0078](../../decisions/ADR-0078-locked-execution-reservation.md)、[ADR-0079](../../decisions/ADR-0079-phased-execution-and-native-grants.md) 和 [ADR-0080](../../decisions/ADR-0080-equivalent-file-entry-replacement.md) 衔接上表，复用原 Delta ID 和唯一行为 owner。表中联动项只引用修订，不改变原决定的授权、事务或身份语义。

| 裁决 | 直接增量 | 联动增量 | 实现入口 | 义务 |
| --- | --- | --- | --- | --- |
| A1 | CD-RP-01、CD-A01 | CD-AM-03/08、CD-A05 | E-06 组合及保护、E-08 各端展示 | 03/08/09/20/22/24 |
| B1、D1 | CD-A10 | CD-AM-04、CD-A03/04 | E-04 登记、E-05 限制提交、E-06 发布 | 02/03/11/15/21/22 |
| C1 | CD-A09、CD-AM-02 | CD-AM-01、CD-A07 | E-01/02 归属、E-03 端口、E-05 执行与快照 | 01/05/11/23 |
| E1 | CD-A11、CD-A07 | CD-AM-07、CD-A02 | E-03 身份、E-04 根与对象、E-07 分项认证 | 05/06/07/18A/18B/23/25 |
| 01A | CD-A09 | CD-AM-02、CD-A10 | E-03 步骤、E-04 任期、E-05 开始排序 | 01/02/11 |
| 03B | CD-AM-02、CD-A01 | CD-RP-01、CD-A07 | E-06 转换、E-07 准入、E-08 提示 | 03/20/22/23/25 |
| 18B-2 | CD-A11 | CD-A07、CD-AM-02 | E-03 意图、E-04 对象、E-07 认证 | 05/18B/25 |
| R1 | CD-A09 | CD-A10、CD-AM-02、CD-A07 | E-03 单槽、E-04 锁域、E-05 顺序、E-07 准入、E-08 诊断 | 01/02/03/11/21/23/25 |
| 分期、Native A | CD-AM-01/02/06、CD-A07 | CD-A09/10 | E-03 授权消费、E-05–08 准入与实效，[S01–08、X01–13](./2026-12-13-stage-5e-scope.md) 逐项关联原义务 | 01/02/03/05/22/23/25 |
| 限定 18B-3 | CD-A11 | CD-A07、CD-AM-02 | E-03 意图、E-04 等价、E-05 发布、E-07 分证，X05 | 01/05/18B/23/25 |

18A、18B 是 VOR-18 内部分项。RB-006 仅留作历史候选。E-09 的执行路径复用上述时序，E-10 的工程资源 Supervisor 与产品执行无关。

### RB-021 覆盖与条款位置（18B 见下节）

[0081](../../decisions/ADR-0081-admission-based-revocation.md) 优先于上表 C1、01A、R1、Native A 的旧时序。按[共享合同](../../target/contracts/behavior-v1.md)查行为。以下明确标出的增补仅归[扩展条款](../../target/contracts/extensions-v1.md)。引用不另建 Delta。

| 增量与归属 | 实现位置与影响 | 义务与入口 |
| --- | --- | --- |
| CD-A09 → AUTHORITY，AM-02 消费 | E-03 withOperation、E-04 单 Lease、E-05 admit、E-07 admission.ordered、E-08 既有进程提示。替换 5D AR-05 中在途与 PTY 的判据，保留原验证场景 | 01/02/05/11/21/23，S02/05/06/07，X03–13 |
| CD-AM-01/02 → LOCAL-AUTH，AM-06 → ROOT-REGISTRY | E-03 仅验新准入来源与失效，E-04 三态迁移，E-07 grant.scoped。Stored 与实效分开 | 03/05/14/23/24/25，S03/06，X01–02/13 |
| CD-RP-01、A01/10 → LIFECYCLE，A07 → CAPABILITY | E-05 先封冲突新准入，E-06 按实效投影，E-07 分项、旧证书退役。真实持续拒绝另验 | 02/03/20/22/23/25，S02/06/07，X01–02 |
| CD-A11 → IDENTITY | 18A 留 E-04；18B 只在扩展合同，E-03/04 文件效果和 E-07 执行项。当时未采用待决放宽 | 05/06/07/18/23/25，S04 不变，X03–08 |

CD-A02 的跨 Store 变更、AM-03/A06、A08 及各 RETAIN 业务的非限定部分由扩展合同承接。S08 只在共享合同定义读取与路由的继承边界，后续调用再接 X。完整文件去向和固定输入见[冻结准备清单](../../reports/2026-12-14-stage-5e-reconciliation.md#独立冻结准备)。

### RB-022 文件合同差异

[0082](../../decisions/ADR-0082-path-based-file-authorization.md) 替代 0080。共享层引用的 0080 仅作历史索引，文件行为以[扩展合同](../../target/contracts/extensions-v1.md)为准。[复判](../../reports/2026-12-14-stage-5e-path-and-composition-review.md)不改变 CD-A09、18A、共享能力算法与签认边界。

| 决定与 Delta | 消费方与证据 | 入口与 VOR |
| --- | --- | --- |
| P1、P4 → CD-A11 / IDENTITY | E-03 意图、E-04 父链与来源、E-05 文件和进程交接、E-07 实际变体 | X03–08，涉及进程叠加 X09–13。01/05/06/07/18 |
| P2、P3 → CD-A11，CD-A07 消费 | E-04 原生冲突、两端与部分结果，E-07 分项退役和重新认证 | X05–07。05/18/23/25 |
| 0081 既有 CD-AM-02、A01/07/09 | E-05 单次原生策略、持久快照，E-06 持续拒绝，E-07 按方法分证 | X01/02/13。01/02/03/05/22/23/25 |

### RB-023 验证差异

[EXP-03A/B](../../reports/2026-12-14-stage-5e-vor-03-final-poc.md) 不改变 Delta、行为 owner 或 S01–08。CD-AM-01/02、A09 → E-05 单次策略 → X02 的公开方法接入已有分版样本。CD-RP-01、A01/07 → E-06 退役与 E-07 证据 → X01 在开发版意外撤防失败。X13 仅源码。关联 VOR-03/05/20/22/23/25。01、18 不重开，旧 03B 会话切换与本轮 EXP-03B 分列。

### RB-025 保护生命周期

[LC-1 至 LC-4](../../reports/2026-12-14-stage-5e-protection-lifecycle-align.md#集中-align) 已由 [0083](../../decisions/ADR-0083-protection-lifecycle.md) 正式细化 CD-RP-01、A01、A10 → TGT-LIFECYCLE。E-04/05 保留登记与封闭证明，E-06 区分保护结束和失控，E-07/08 按生效范围判定与展示。A07、AM-02 仅消费，CD-A09、A11 不调整。关联 X01 与 VOR-03，交叉检查 02/20/22/23/25 和 S02/05/06/07。X02 仅限单次消费，X13 按启动上界和新 run 分证。原反例及验收分母保留。

### 产品不变量逐项转接

TGT 列省略前缀；按[5D 处置](./2026-12-12-stage-5d-contract-delta-register.md)连接原文验证入口。RETAIN 无独立变化时经原合同继承，CD-A05/A07/A08 的 Host、认证与构建约束横切全部行。

| INV | 处置 | TGT | 模块 | VOR |
| --- | --- | --- | --- | --- |
| INV-LOCAL-001 | AMEND `CD-A11` | IDENTITY | identity | 18 |
| INV-LOCAL-002 | AMEND `CD-AM-01` | LOCAL-AUTH | execution | 05/23 |
| INV-LOCAL-003 | AMEND `CD-AM-02` | LOCAL-AUTH | execution | 01/05 |
| INV-LOCAL-004 | AMEND `CD-AM-02` | LOCAL-AUTH | execution | 05/06/07 |
| INV-LOCAL-005 | RETAIN | LOCAL-AUTH | execution | 05/23 |
| INV-LOCAL-006 | RETAIN | LOCAL-AUTH | execution | 01/03/05/23 |
| INV-LOCAL-007 | REPLACE `CD-RP-01` | LIFECYCLE | activation | 03/22 |
| INV-LOCAL-008 | AMEND `CD-AM-03` | DISTRIBUTION | distribution | 13/24 |
| INV-LOCAL-009 | AMEND `CD-AM-04` | AUTHORITY | authority | 02/11/21 |
| INV-LOCAL-010 | RETAIN | LOCAL-AUTH | execution | 05/18 |
| INV-LOCAL-011 | AMEND `CD-A12` | IDENTITY | identity | 04/15 |
| INV-REG-001 | AMEND `CD-AM-05` | AUTHORITY | authority | 11 |
| INV-REG-002 | RETAIN | ROOT-REGISTRY | workspace | 18 |
| INV-REG-003 | RETAIN | ROOT-REGISTRY | workspace | 04/14 |
| INV-REG-004 | AMEND `CD-AM-06` | ROOT-REGISTRY | workspace | 14/24 |
| INV-REG-005 | AMEND `CD-AM-07` | ROOT-REGISTRY | workspace | 11/18 |
| INV-REG-006 | RETAIN | ROOT-REGISTRY | workspace | 05/13 |
| INV-REG-007 | AMEND `CD-AM-04` | AUTHORITY | authority | 02/11/15 |
| INV-REG-008 | AMEND `CD-AM-08` | HOST | hosts | 08/09/15 |
| INV-CTX-001 | RETAIN | AGENT-CTX | context | 16 |
| INV-CTX-002 | RETAIN | AGENT-CTX | context | 16 |
| INV-CTX-003 | RETAIN | AGENT-CTX | context | 16 |
| INV-CTX-004 | RETAIN | AGENT-CTX | context | 16 |
| INV-CTX-005 | RETAIN | AGENT-CTX | context | 16 |
| INV-CTX-006 | RETAIN | AGENT-CTX | context | 16 |
| INV-CTX-007 | RETAIN | AGENT-CTX | context | 16 |
| INV-CTX-008 | RETAIN | AGENT-CTX | context | 16 |
| INV-CTX-009 | RETAIN | AGENT-CTX | context | 16 |
| INV-CTX-010 | RETAIN | AGENT-CTX | context | 16 |
| INV-FILES-001 | RETAIN | FILES | files | 16 |
| INV-FILES-002 | RETAIN | FILES | files | 16 |
| INV-FILES-003 | RETAIN | FILES | files | 16/17 |
| INV-FILES-004 | RETAIN | FILES | files | 16/17 |
| INV-FILES-005 | RETAIN | FILES | files | 16/17 |
| INV-FILES-006 | RETAIN | FILES | files | 16/17 |
| INV-FILES-007 | RETAIN | FILES | files | 16/17 |
| INV-FILES-008 | RETAIN | FILES | files | 16/17 |
| INV-FILES-009 | RETAIN | FILES | files | 16/17 |
| INV-FILES-010 | RETAIN | FILES | files | 16/17 |
| INV-FILES-011 | RETAIN | FILES | files | 16 |
| INV-REMOTE-001 | RETAIN | REMOTE | remote | 17 |
| INV-REMOTE-002 | RETAIN | REMOTE | remote | 17 |
| INV-REMOTE-003 | RETAIN | REMOTE | remote | 17 |
| INV-REMOTE-004 | RETAIN | REMOTE | remote | 17 |
| INV-REMOTE-005 | RETAIN | REMOTE | remote | 17 |
| INV-REMOTE-006 | RETAIN | REMOTE | remote | 17 |
| INV-REMOTE-007 | RETAIN | REMOTE | remote | 17 |
| INV-REMOTE-008 | RETAIN | REMOTE | remote | 17 |
| INV-REMOTE-009 | RETAIN | REMOTE | remote | 17 |
| INV-REMOTE-010 | RETAIN | REMOTE | remote | 17 |
| INV-REMOTE-011 | RETAIN | REMOTE | remote | 17 |
| INV-REMOTE-012 | RETAIN | REMOTE | remote | 17 |
| INV-WORKTREE-001 | RETAIN | WORKTREE | worktrees | 17 |
| INV-WORKTREE-002 | RETAIN | WORKTREE | worktrees | 17 |
| INV-WORKTREE-003 | RETAIN | WORKTREE | worktrees | 17 |
| INV-WORKTREE-004 | RETAIN | WORKTREE | worktrees | 17 |
| INV-WORKTREE-005 | RETAIN | WORKTREE | worktrees | 17 |
| INV-WORKTREE-006 | RETAIN | WORKTREE | worktrees | 17 |
| INV-WORKTREE-007 | RETAIN | WORKTREE | worktrees | 17 |
| INV-WORKTREE-008 | RETAIN | WORKTREE | worktrees | 17 |
| INV-WORKTREE-009 | RETAIN | WORKTREE | worktrees | 17 |
| INV-REVIEW-001 | RETAIN | REVIEW | review | 17 |
| INV-REVIEW-002 | RETAIN | REVIEW | review | 17 |
| INV-REVIEW-003 | RETAIN | REVIEW | review | 17 |
| INV-REVIEW-004 | RETAIN | REVIEW | review | 17 |
| INV-REVIEW-005 | RETAIN | REVIEW | review | 17 |
| INV-REVIEW-006 | RETAIN | REVIEW | review | 17 |
| INV-REVIEW-007 | RETAIN | REVIEW | review | 17 |
| INV-REVIEW-008 | RETAIN | REVIEW | review | 17 |
| INV-OPS-001 | RETAIN | OPS | ops | 17 |
| INV-OPS-002 | RETAIN | OPS | ops | 17 |
| INV-OPS-003 | RETAIN | OPS | ops | 17 |
| INV-OPS-004 | RETAIN | OPS | ops | 17 |
| INV-OPS-005 | RETAIN | OPS | ops | 17 |
| INV-OPS-006 | RETAIN | OPS | ops | 17 |
| INV-OPS-007 | RETAIN | OPS | ops | 17 |
| INV-OPS-008 | RETAIN | OPS | ops | 17 |

### 需求与验收逐项转接

[产品](../../requirements/product-definition.md)、[本地](../../requirements/local-workspace.md)、[远端](../../requirements/remote-environments.md)各行保留原断言；此处列主责，联合验收依原文关联 INV 与上述增量。每项另继承 VOR-13 双包回归。

| 需求或 AC | TGT | 模块 | VOR | 关联 INV（省略前缀）或新增 Delta |
| --- | --- | --- | --- | --- |
| PRD-001 | IDENTITY | identity | 04/15 | LOCAL-011 REG-003 |
| PRD-002 | ROOT-REGISTRY | workspace | 11/18 | REG-001/002/004/005/006/008 |
| PRD-003 | LOCAL-AUTH | execution | 01/03/05/23 | LOCAL-001–006 |
| PRD-004 | AGENT-CTX | context | 16 | CTX-001–007/010 |
| PRD-005 | FILES | files | 16 | FILES-001/002/011 |
| PRD-006 | AGENT-CTX | context | 16 | CTX-008 |
| PRD-007 | AGENT-CTX | context | 16 | CTX-009 |
| PRD-008 | AUTHORITY | authority | 02/11/21 | LOCAL-009 REG-007 |
| PRD-009 | WORKTREE | worktrees | 17 | WORKTREE-001–009 |
| PRD-010 | REVIEW | review | 17 | REVIEW-001–008 |
| PRD-011 | OPS | ops | 17 | OPS-001–008 |
| PRD-012 | REMOTE | remote | 17 | REMOTE-001–012 FILES-003–010 |
| NFR-001 | LOCAL-AUTH | execution | 01/05 | LOCAL-003–006 CD-A09 |
| NFR-002 | LIFECYCLE | activation | 03/22 | LOCAL-007/009 CD-A10 |
| NFR-003 | LOCAL-AUTH | execution | 05/13 | LOCAL-003/008 |
| NFR-004 | DISTRIBUTION | distribution | 13/14 | LOCAL-008 REVIEW-002 REMOTE-003 |
| NFR-005 | ENG | distribution | 13/19 | REG-006 CTX-005 FILES-003–008 REMOTE-006/007 |
| NFR-006 | HOST | hosts | 08/09/23 | REG-008 REMOTE-010 CD-A01 |
| NFR-007 | HOST | hosts | 08/09/13 | CD-A05/A06 |
| NFR-008 | CAPABILITY | capabilities | 06/07/25 | LOCAL-004 REMOTE-009 CD-A07/A11 |
| AC-001 | LOCAL-AUTH | execution | 05/13 | LOCAL-003/008 |
| AC-002 | LOCAL-AUTH | execution | 05 | LOCAL-002–004 |
| AC-003 | LOCAL-AUTH | execution | 01/05 | LOCAL-004–006 |
| AC-004 | DISTRIBUTION | distribution | 03/13 | LOCAL-008 |
| AC-005 | HOST | hosts | 16/17 | WORKTREE-001 REVIEW-001 OPS-001 REMOTE-001 |
| AC-006 | CAPABILITY | capabilities | 25 | CD-A07/A08 |
| AC-007 | DISTRIBUTION | distribution | 13 | LOCAL-008 CD-A06 |
| FR-LOCAL-001 | ROOT-REGISTRY | workspace | 04/11 | REG-001/004/005 LOCAL-011 |
| FR-LOCAL-002 | ROOT-REGISTRY | workspace | 08/09/18 | REG-002/008 |
| FR-LOCAL-003 | LOCAL-AUTH | execution | 05/23 | LOCAL-001/002 REG-004 |
| FR-LOCAL-004 | LOCAL-AUTH | execution | 01/05 | LOCAL-003/004 |
| FR-LOCAL-005 | LOCAL-AUTH | execution | 05 | LOCAL-002/004/005 |
| FR-LOCAL-006 | LOCAL-AUTH | execution | 05/13 | LOCAL-003/008 |
| FR-LOCAL-007 | AGENT-CTX | context | 16 | CTX-001/002 |
| FR-LOCAL-008 | AGENT-CTX | context | 16 | CTX-003–007/010 |
| FR-LOCAL-009 | FILES | files | 16 | FILES-001/002/011 |
| FR-LOCAL-010 | AGENT-CTX | context | 16 | CTX-008 |
| FR-LOCAL-011 | AGENT-CTX | context | 16 | CTX-009 |
| FR-LOCAL-012 | AUTHORITY | authority | 02/15/21 | LOCAL-009 REG-007 |
| FR-LOCAL-013 | WORKTREE | worktrees | 17 | WORKTREE-001–009 |
| FR-LOCAL-014 | REVIEW | review | 17 | REVIEW-001–008 |
| FR-LOCAL-015 | OPS | ops | 17 | OPS-001–008 |
| FR-LOCAL-016 | HOST | hosts | 22/23 | REG-008 LOCAL-008 |
| NFR-LOCAL-001 | LOCAL-AUTH | execution | 01/05 | LOCAL-002/004 |
| NFR-LOCAL-002 | LIFECYCLE | activation | 03/22 | LOCAL-007–009 |
| NFR-LOCAL-003 | DISTRIBUTION | distribution | 13 | LOCAL-008 |
| NFR-LOCAL-004 | CAPABILITY | capabilities | 06/07 | LOCAL-004 |
| NFR-LOCAL-005 | ENG | distribution | 13/16 | REG-006 CTX-005 |
| NFR-LOCAL-006 | HOST | hosts | 08/09 | REG-008 CD-AM-08 |
| NFR-LOCAL-007 | HOST | hosts | 16/22 | CTX-001/005 REG-002 |
| NFR-LOCAL-008 | HOST | hosts | 13/16 | LOCAL-003/008 |
| AC-LOCAL-001 | LOCAL-AUTH | execution | 05/13 | LOCAL-003/008 CTX-002 |
| AC-LOCAL-002 | LOCAL-AUTH | execution | 05 | LOCAL-002–004 |
| AC-LOCAL-003 | LOCAL-AUTH | execution | 01/05 | LOCAL-004–006 |
| AC-LOCAL-004 | IDENTITY | identity | 18 | LOCAL-001 REG-002/005 |
| AC-LOCAL-005 | AUTHORITY | authority | 02/11/21 | LOCAL-009 REG-007 |
| AC-LOCAL-006 | DISTRIBUTION | distribution | 03/13 | LOCAL-008 |
| AC-LOCAL-007 | HOST | hosts | 16/17 | WORKTREE-001 REVIEW-001 OPS-001 |
| AC-LOCAL-008 | HOST | hosts | 08/09 | REG-008 CD-A05 |
| FR-REMOTE-001 | REMOTE | remote | 17 | REMOTE-001/004 |
| FR-REMOTE-002 | REMOTE | remote | 17 | REMOTE-011/012 |
| FR-REMOTE-003 | REMOTE | remote | 17 | REMOTE-002/010 |
| FR-REMOTE-004 | REMOTE | remote | 17 | REMOTE-004/005/009 FILES-003 |
| FR-REMOTE-005 | REMOTE | remote | 17 | REMOTE-004 |
| FR-REMOTE-006 | REMOTE | remote | 17 | REMOTE-005 |
| FR-REMOTE-007 | REMOTE | remote | 17 | REMOTE-006 |
| FR-REMOTE-008 | REMOTE | remote | 17 | REMOTE-007 |
| FR-REMOTE-009 | FILES | files | 16/17 | FILES-003–005 REMOTE-008 |
| FR-REMOTE-010 | FILES | files | 16/17 | FILES-008 |
| FR-REMOTE-011 | FILES | files | 16/17 | FILES-006/007 |
| FR-REMOTE-012 | REMOTE | remote | 07/17 | REMOTE-009 |
| FR-REMOTE-013 | REMOTE | remote | 17/25 | REMOTE-003/010 |
| NFR-REMOTE-001 | REMOTE | remote | 17 | REMOTE-002 |
| NFR-REMOTE-002 | REMOTE | remote | 17 | REMOTE-001/003/004/009/010 |
| NFR-REMOTE-003 | REMOTE | remote | 16/17 | FILES-003/006–008 REMOTE-006/007 |
| NFR-REMOTE-004 | DISTRIBUTION | distribution | 13/17 | REMOTE-003 |
| NFR-REMOTE-005 | CAPABILITY | capabilities | 07/17 | REMOTE-009/010 |
| NFR-REMOTE-006 | REMOTE | remote | 17 | REMOTE-001/004 |
| NFR-REMOTE-007 | REMOTE | remote | 17 | REMOTE-010 |
| AC-REMOTE-001 | REMOTE | remote | 17 | REMOTE-001/004 |
| AC-REMOTE-002 | DISTRIBUTION | distribution | 13/17 | REMOTE-003 |
| AC-REMOTE-003 | REMOTE | remote | 17 | REMOTE-004–006 |
| AC-REMOTE-004 | REMOTE | remote | 17 | REMOTE-006 |
| AC-REMOTE-005 | FILES | files | 16/17 | FILES-003–010 |
| AC-REMOTE-006 | REMOTE | remote | 07/17 | REMOTE-009 |
| AC-REMOTE-007 | REMOTE | remote | 17 | REMOTE-002/010–012 |

## 验收与验证

核对 5D 的 19 份 accepted ADR 与 5E 的 8 份 ADR（6 accepted，0078、0080 superseded）、21 approved Delta、77 产品 INV（64/12/1）及 86 条产品和分域 ID（12 PRD、29 FR、23 NFR、22 AC）。另有 [INV-ENGINEERING-RESOURCE-001 至 006](../../contracts/engineering-resource-governance.md) 全部接 TGT-ENG → distribution → VOR-13/19，不混入 77。

## 收尾

5F 逐 ID 绑定验收用例与平台，包含所有 RETAIN 与 15 条分域 AC；[职责登记](./2026-12-12-stage-5e-obligations.md)不替代验收。
