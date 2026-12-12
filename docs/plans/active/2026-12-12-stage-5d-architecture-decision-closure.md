---
schema: 1
id: plan-2026-12-12-stage-5d-architecture-decision-closure
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: accepted
closure_report: report-2026-12-12-stage-5d-acceptance
---

# Stage 5D：架构决策收口与合同增量（Living Plan）

## 目标与范围

本阶段把四轮 Lab、Stage 5C.2 生产集成 PoC、维护者历次 ALIGN 决定与遗留安全约束，固化为：正式 ADR、目标合同增量、开放决定登记与后续验证义务。它是**决策与合同收口**，不是生产重构，也不是实现验收。

范围：

- DC-01 证据与决定盘点（本文件 §任务与依赖 1）。
- DC-02 架构决定收口：ADR-0057–0075（19 accepted，见决策地图）。
- DC-03 合同增量：77 条 INV 处置 + 21 项增量（[登记表](./2026-12-12-stage-5d-contract-delta-register.md)、[执行面说明](./2026-12-12-stage-5d-contract-delta-specifications.md)、[系统面说明](./2026-12-12-stage-5d-contract-delta-specifications-system.md)）。
- DC-04 安全合同与开放决定：[开放决定登记表](./2026-12-12-stage-5d-open-decision-register.md) 的 10 项 OD、3 个 Decision Packet。
- DC-05 后续验证：[验证义务登记表](./2026-12-12-stage-5d-verification-obligation-register.md) 的 25 条义务；架构阻塞项含 Stage 5E 设计关闭条件、5F 验收设计义务与 6 实现条件（AR-05）。
- DC-06 Final Closure Patch（AR-01–07）：状态一致性、ADR 语义继承、INV 复核、VOR-19、阶段条件、SG 证据分类与 5F 全量展开；结果见收口报告。
- 收口：`docs/reports/2026-12-12-stage-5d-closure.md` 与 Stage 5E Readiness。

## 基线与非目标

### 入口门禁核实（2026-12-12）

| 项 | 值 | 核实方式 |
| --- | --- | --- |
| 工作分支 / HEAD | `develop` / `38b4aba52f21d5c4280607cf9ed03212b4e4678e` | `git rev-parse HEAD` 与已知基线一致，工作树无未提交改动 |
| PoC 分支 | `feat/refactor-poc@a484866c829d56931dab13d90a4f36b8a2b3636e` | commit 对象存在；只读引用，不合并、不改写 |
| PoC 报告 | 生产集成、Final Closure、Safety Gate Revalidation 三份 | 已在分支上读取（E1/E2/E3） |
| Lab | `../dsh-multi-root-workspace-lab`（Round 1–4 + final evidence ZIP） | 只读；未修改、未纳入运行时 |
| DSH 基线 | `0.2.2-rc.5` | 以既有报告与 pin 记录为准；本阶段未重装/未重跑 DSH |
| TUI | `@deepseek-harness-tui/dsh-tui` `0.20.2`，source pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0` | 同上；npm↔source 映射仍 UNPROVEN（VOR-10） |

门禁结论：基线与任务书一致，无基线冲突；前置证据齐全，未触发 BLOCKED。

### AS-IS 与 TO-BE 边界（D-G07）

- **AS-IS（只读）**：`docs/contracts/` 8 份合同与 77 条 INV、`docs/requirements/`、`docs/architecture/`、`docs/reference/`、已接受 ADR 正文、历史计划/报告/评审、PoC 原始证据（在 PoC 分支）与 Lab 证据（在 Lab 目录）。
- **TO-BE（本阶段新增，仅决策层）**：ADR-0057–0069、三份登记表、本计划、收口报告。`TGT-*` 是 Stage 5E 的占位 owner，不是已存在合同。
- **不变式**：本阶段未修改任何合同、需求、架构、参考或历史证据正文；未修改 PoC 分支与 Lab；未改代码。ADR 只补充 `amended_by` 关系元数据（不改正文）。

### 非目标

- 不开展 Round 5、不重复 PoC、不合并 `feat/refactor-poc`、不实施生产重构。
- 不提前确定完整 Monorepo 包布局、SQL Schema、TypeScript 接口或 IPC Wire Protocol。
- 不把目标架构写成已实现事实；不宣布任何平台/能力已支持。
- 不 commit/push/merge/tag/release、不发布 npm；不进入 Stage 5E/5F/6。

## 任务与依赖

### 1. DC-01 证据与决定盘点

**已获维护者批准的决定**（来源：Round 4 `decisions.md` D01–D06、ALIGN #2 A1–A6、Stage 5C.2 两份计划中的 2026-12-12 ALIGN、Stage 5D 任务书 §3）：

| 决定 | 来源 | 落地 |
| --- | --- | --- |
| D > B > A > C；Single Artifact, Dual Activation Modes；Native 默认、Enhanced 受控冷启动；保留其他插件 HMR | Lab R4 `decisions.md` D01/D05、ALIGN A1–A3 | ADR-0058、CD-A01 |
| 同源码双完整制品；同 Profile 至多一个有效 Core；自包含 | D01/D05、A1 | ADR-0064、CD-A06 |
| SQLite + `node:sqlite` 为授权真源；Live Owner、Strict IPC、事务 Fencing、创建期保护 | D02、A2 | ADR-0061、CD-A03/AM-04/05 |
| Rename 显式 rebind；Copy 新 Store ID + 一次确认；Fork 提交期复核 | D03、A4 | ADR-0060、CD-A02 |
| 可信同 UID 威胁模型（不抵抗任意恶意同 UID 代码） | D04 | ADR-0060 §9 |
| TUI 一等公民；Web/TUI 分离验收；Desktop 共用能力可由 Web 替代 | D06、2026-12-12 SG ALIGN | ADR-0063、CD-A05 |
| 统一三态 Stored Grant；Native `inherit`→`read-write`；模式切换只改 Effective | 2026-12-12 FC ALIGN、§3.C | ADR-0059、CD-AM-01/02/06 |
| Internal Monorepo、Ports & Adapters、环境感知、共享 Core | §3.A | ADR-0057 |
| 不引入独立 Workspace ID；WorkspaceKey=（StoreId, 拼写）；Root/Membership/Grant 分离且授权隔离 | ALIGN OD-01（2026-12-12） | ADR-0067、CD-A12 |
| 共享授权合同 + 按 Host 能力准入；异构 Host 并发不做全局交集 | ALIGN OD-02（2026-12-12） | ADR-0066、CD-A10 |
| 提交点撤权 + 实时准入 + 有界执行快照；PTY 输入重验 | ALIGN OD-03（2026-12-12） | ADR-0068、CD-A09 |
| 路径 + 可信物理身份；暂缺只停 Effective；可信重现复原 | ALIGN OD-04（2026-12-12） | ADR-0069、CD-A11 |
| 组合健康门禁：完整/匹配/可信才 Ready，混合/缺失显式失效 | §3.B、NFR-002 | ADR-0065、CD-RP-01 |
| 五类正交运行状态；Ready 非凭证；Invalid Composition 显式失效 | ALIGN OD-07（2026-12-12） | ADR-0070、CD-A01/A07 |
| 迁移默认 Native、已有选择保留、旧 JSON 只读、回滚四维兼容 | ALIGN OD-05（2026-12-12） | ADR-0071、CD-A02/AM-03 |
| 正向能力矩阵 + 默认拒绝 + 最小必要拒绝范围 | ALIGN OD-06（2026-12-12） | ADR-0072、CD-AM-02/A07 |
| 生产制品零可达 Hook；覆盖率非回退；新增豁免须单独 ALIGN | ALIGN OD-08（2026-12-12） | ADR-0073、CD-A08 |
| TUI 与 Web/Desktop 同级；业务等价与制品级认证 | ALIGN OD-09（2026-12-12） | ADR-0074、CD-A05/A06 |
| 机器可读能力注册表、六门禁与证据认证 | ALIGN OD-10（2026-12-12） | ADR-0075、CD-A07 |
| 固定 rc.5；其他版本独立认证；不继承旧兼容矩阵 | §3.E | ADR-0064、CD-AM-03 |

**原「可行性证据但未批准」的建议**：生产制品隔离（OD-08）与 Native 能力 allowlist（OD-06）均已在 2026-12-12 ALIGN 中决定，分别落在 ADR-0073 与 ADR-0072；本清单不再保留未决项。

**已知限制、反例与未验证事项**（全部进入 VOR）：

| 类别 | 事实 | 义务 |
| --- | --- | --- |
| 平台 | 仅 macOS POSIX 完整；Linux 仅 container-limited；Windows 与真实 Desktop `NOT_RUN` | VOR-06/07/08 |
| TUI | npm↔source 映射 UNPROVEN；清理与非 DSH kernel 未跑；托管 Dialog ceiling 未验 | VOR-09/10 |
| 事务 | WAL 回滚与「旧 generation 存活 owner」独立负路径未注入；完整崩溃矩阵缺失 | VOR-11 |
| 组合 | mixed/partial 只有判定层负路径，未走真实工具 dispatch；恢复旅程未验 | VOR-03 |
| Native | 撤权后的 bash/PTY 负路径缺失；拒绝清单是否穷尽未证 | VOR-01/23 |
| 路由 | Files/Search/Skills/LSP 的 G-R4-01 残留：新 Core 未迁移 | VOR-16 |
| 物理身份 | external volume 重挂载假阳性以 `/tmp` 规避，产品处置未定 | VOR-18 |
| 跨 Profile | 拒绝仍为 Core/Lab 证据，未在真实 Host 重跑 | VOR-15 |
| 兼容 | 旧 Host 写新数据再升级的完整旅程未跑；schema 兼容回滚只部分验证 | VOR-14 |
| 工程 | 生产制品 hook 扫描、覆盖率豁免退出、CI `gate` 未在本轮执行 | VOR-13/19 |

**仍需维护者决定的问题**：无。OD-01 至 OD-10 已全部由维护者决定（2026-12-12），落在 ADR-0066–0075。

**PoC 结果与产品合同的边界（重要）**：E6 的 `R` / `A` / `N` 是证据状态，不是目标处置；PoC PASS 不自动成为产品合同，实验实现限制不自动成为产品限制。77 条 INV 的 TO-BE 语义见登记表：`RETAIN` 64 / `AMEND` 12 / `REPLACE` 1；AS-IS 原文修改 0。

### 2. DC-02 决策地图

| 领域 | ADR | 状态 | 合同增量 | 主验证义务 |
| --- | --- | --- | --- | --- |
| 工程架构、模块边界、环境抽象 | [ADR-0057](../../decisions/ADR-0057-internal-monorepo-and-domain-ports.md) | accepted | — | VOR-13/16 |
| 双模式 Lifecycle 与 Activation | [ADR-0058](../../decisions/ADR-0058-single-artifact-dual-activation.md) | accepted | CD-A01、CD-AM-02 | VOR-22/23 |
| 三态授权与 Enforcement Capability | [ADR-0059](../../decisions/ADR-0059-three-state-stored-and-effective-grants.md) | accepted | CD-AM-01/02/06 | VOR-05/23 |
| Profile 身份、成员与迁移 | [ADR-0060](../../decisions/ADR-0060-profile-identity-and-workspace-membership.md) | accepted | CD-A02、CD-AM-06 | VOR-14/15 |
| SQLite 真源、Live Authority、IPC、Fencing | [ADR-0061](../../decisions/ADR-0061-sqlite-authority-and-fencing.md) | accepted | CD-A03、CD-AM-04/05/07 | VOR-11/12/21 |
| 确认凭证与敏感操作 | [ADR-0062](../../decisions/ADR-0062-plan-bound-confirmation-capability.md) | accepted | CD-A04 | VOR-11 |
| Web/Desktop/TUI Host 集成 | [ADR-0063](../../decisions/ADR-0063-host-integration-and-acceptance-split.md) | accepted | CD-A05、CD-AM-08 | VOR-08/09/10 |
| 双制品发行与版本策略 | [ADR-0064](../../decisions/ADR-0064-dual-complete-artifacts-and-version-certification.md) | accepted | CD-A06、CD-AM-03 | VOR-13/14 |
| 组合健康门禁 | [ADR-0065](../../decisions/ADR-0065-composition-health-gate.md) | accepted | CD-RP-01、CD-A07 | VOR-03/22/25 |
| 运行状态正交化与 Ready 语义 | [ADR-0070](../../decisions/ADR-0070-runtime-state-orthogonality-and-ready.md) | accepted | CD-A01、CD-A07 | VOR-22/25 |
| 迁移默认与显式兼容回滚 | [ADR-0071](../../decisions/ADR-0071-native-safe-migration-and-rollback.md) | accepted | CD-A02、CD-AM-03 | VOR-14/24 |
| Native 能力 allowlist 与最小拒绝 | [ADR-0072](../../decisions/ADR-0072-native-capability-allowlist.md) | accepted | CD-AM-02、CD-A07 | VOR-23/25 |
| 生产制品隔离与覆盖率非回退 | [ADR-0073](../../decisions/ADR-0073-production-artifact-isolation.md) | accepted | CD-A08 | VOR-13/19 |
| TUI 一等公民与制品级认证 | [ADR-0074](../../decisions/ADR-0074-tui-first-class-and-artifact-certification.md) | accepted | CD-A05、CD-A06 | VOR-09/10 |
| 机器可读能力注册表与认证 | [ADR-0075](../../decisions/ADR-0075-machine-readable-capability-registry.md) | accepted | CD-A07 | VOR-25 |
| 同 Profile 混合 Enforcement Host | [ADR-0066](../../decisions/ADR-0066-mixed-enforcement-hosts.md) | accepted | CD-A10 | VOR-02 |
| Workspace ID 与成员扩展 | [ADR-0067](../../decisions/ADR-0067-workspace-identity-extension.md) | accepted | CD-A12 | VOR-04 |
| 撤权与在途时序 | [ADR-0068](../../decisions/ADR-0068-revocation-and-in-flight-timing.md) | accepted | CD-A09 | VOR-01 |
| 物理身份与重挂载 | [ADR-0069](../../decisions/ADR-0069-physical-identity-and-remount.md) | accepted | CD-A11 | VOR-06/07/18 |

历史关系：0058 amends 0001/0014；0059 amends 0013/0017；0060 amends 0004/0028；0061 amends 0004/0007/0024/0025；0062 amends 0024；0063 amends 0005；0064 amends 0002/0009；0065 amends 0014；0066 amends 0025；0067 amends 0060；0068 amends 0024；0069 amends 0027/0067；0070 amends 0065；0071 amends 0058/0060/0064；0072 amends 0058/0059；0073 amends 0064；0074 amends 0063；0075 amends 0070/0072。被修订 ADR 的 `amended_by` 已同步，正文未改。

### 3. DC-03 合同增量

见[登记表](./2026-12-12-stage-5d-contract-delta-register.md)（77 INV 逐条处置、21 项增量索引、PRD/NFR/AC 覆盖）与执行面/系统面说明（每项的允许/拒绝/失效/证据/义务）。统计：`RETAIN` 64、`AMEND` 12、`REPLACE` 1；无 `RETIRE`。

### 4. DC-04 安全合同与开放决定

- 已在 ADR/增量中收口：组合健康门禁（0065/CD-RP-01）、运行状态正交化（0070/CD-A01/A07）、三态与 Native 拒绝（0059/CD-AM-02）、SQLite 与 fencing（0061/CD-A03）、确认凭证（0062/CD-A04）、Host 分层（0063/CD-A05）、发行（0064/CD-A06）。
- Packet A/B/C（OD-01–10）全部已决定；决定正文与理由见开放决定登记表，规范语义见对应 ADR。
- 其他既有功能合同（Files/Search/Preview、Agent Context、Skills/LSP、Worktree、SSH、Auto Review、OPS）逐条复核为 `RETAIN`，并由 VOR-16/17 承担「新 Core 不得遗漏」的验证。

### 5. DC-05 后续验证

见[验证义务登记表](./2026-12-12-stage-5d-verification-obligation-register.md)：25 条，11 架构阻塞 / 10 发布阻塞 / 3 平台阻塞 / 1 常规。架构阻塞项不得作为普通技术债延期。

## 验收与验证

| Gate | 要求 | 本阶段判定 |
| --- | --- | --- |
| D-G01 | AS-IS、PoC、Lab 证据身份明确且可追溯 | 通过：基线/commit/证据代码 E1–E8 固定 |
| D-G02 | 已批准决定全部形成 ADR，历史关系完整，无未授权决策 | 通过：ADR-0057–0075 共 19 份 accepted，无 proposed |
| D-G03 | 77 条 INV 全部有处置，PRD/FR/NFR/AC 不遗漏 | 通过：77 条 INV 逐条 + 12 PRD + 8 NFR + 7 AC + 16 FR-LOCAL + 8 NFR-LOCAL + 13 FR-REMOTE + 7 NFR-REMOTE |
| D-G04 | 新增/变化合同有行为、拒绝、失效与验收语义 | 通过：21 项增量均有允许/拒绝/失效与义务 |
| D-G05 | 影响架构成立的开放问题完成 ALIGN | 通过：OD-01–10 全部决定（ADR-0066–0075），Packet A/B/C 完成 |
| D-G06 | PoC 遗留项全部有义务，无安全关键项被删除/豁免 | 通过：25 条，架构阻塞 11 条显式保留 |
| D-G07 | AS-IS 文档、历史 ADR、PoC 证据与代码边界正确 | 通过：未改合同/需求/架构/历史正文；仅补 ADR 关系元数据 |
| D-G08 | docs lint、ADR 关系、索引、所有权与门禁通过 | 通过：`pnpm docs:check` 0 error / 0 warning；ADR 关系互惠、链接与索引全部校验 |

验证命令：`pnpm docs:check`（含结构、链接、ADR 关系互惠、索引与 AGENTS 预算）。语义正确性由人工复核；本阶段未运行代码测试，因为未改代码。

## 风险与回滚

- **实现漂移**：实现若偏离 ADR 的拒绝/失效语义，会形成「文档已批准、代码更宽」的缺口。缓解：5E 设计关闭条件、5F 验收入口与 6 真实路径按 VOR 执行。
- **基线漂移**：PoC 分支或 Lab 若被改写，证据身份失效。缓解：只读引用 + commit/哈希；不改写、不合并。
- **缩窄风险**：以 PoC 缺口为由缩减安全合同。缓解：默认 `RETAIN` + 架构阻塞义务。
- **回滚**：删除本阶段新增文档与 ADR 关系元数据即可回到 AS-IS；不得回滚任何合同或代码（本阶段未改）。

## 文档影响

新增：本计划、合同增量登记表、执行面/系统面增量说明、开放决定登记表、验证义务登记表、ADR-0057–0075、收口报告；更新：`docs/decisions/README.md`（Register）、`docs/plans/README.md`、`docs/reports/README.md`、`docs/roadmap/current.md`（RM-0016）及其英文对与 `source_sha256`。不修改合同、需求、架构、参考与历史证据。

## 收尾

Stage 5D 已验收归档：维护者于 2026-12-12 接受 `a83a7cd9`，判定 **PASS WITH LIMITATIONS**。因 accepted ADR 正文与历史报告直接链接本文件，计划保留在 `active/` 以避免改写已接受 ADR；完成状态以[验收报告](../../reports/2026-12-12-stage-5d-acceptance.md)为准。未获授权不 commit/push/tag/release；不自动进入 Stage 5E。
