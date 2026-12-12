---
schema: 1
id: report-2026-12-12-stage-5d-closure
type: report
status: recorded
lang: zh
date: 2026-12-12
baseline: 38b4aba52f21d5c4280607cf9ed03212b4e4678e
result: pass-with-limitations
---

# Stage 5D 收口报告：架构决策与合同增量

## 范围与结论

本报告记录 Stage 5D「架构决策收口与合同增量」的执行结果：19 份 ADR（accepted）、21 项合同增量、77 条 INV 逐条处置、10 项 ALIGN 决定与 25 条验证义务。ALIGN（2026-12-12）新增 ADR-0070–0075，原 proposed 的 ADR-0066–0069 转 accepted。本阶段不实施生产重构，不合并 PoC，不进入 Stage 5E/6。

结论：**DC-01 至 DC-05 全部完成。** OD-01 至 OD-10 全部由维护者决定，D-G01–D-G08 全部通过。维护者已接受 `a83a7cd9`，判定 **PASS WITH LIMITATIONS**；Stage 5E Readiness 为 **READY WITH CONDITIONS**，实现与验证按 VOR 执行。

## 验证环境

| 项 | 值 |
| --- | --- |
| 仓库 / 分支 / HEAD | `dsh-plugin-multi-root-workspace-develop` / `develop` / `38b4aba52f21d5c4280607cf9ed03212b4e4678e` |
| PoC 证据分支 | `feat/refactor-poc@a484866c829d56931dab13d90a4f36b8a2b3636e`（只读，未合并） |
| Lab | `../dsh-multi-root-workspace-lab`（Round 1–4；只读） |
| DSH / TUI | `0.2.2-rc.5`；TUI `0.20.2`，source pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0`（本阶段未重装或重跑） |
| 工作树 | 仅本阶段文档新增与索引/关系元数据更新；无代码改动 |
| 门禁 | `pnpm docs:check` |

## 结果与证据

### 交付物与落点

| 交付物 | 位置 | 规模 |
| --- | --- | --- |
| Stage 5D Living Plan / Decision Map | [主计划](../plans/active/2026-12-12-stage-5d-architecture-decision-closure.md) | DC-01–05、19 决策地图、D-G01–08 自检 |
| 正式 ADR | `docs/decisions/ADR-0057`–`ADR-0075` | 19 accepted（含 ALIGN 新增 0070–0075） |
| Contract Delta Register | [登记表](../plans/active/2026-12-12-stage-5d-contract-delta-register.md) | 77 INV + 21 增量 + PRD/NFR/AC 覆盖 |
| Contract Delta Specifications | [执行面](../plans/active/2026-12-12-stage-5d-contract-delta-specifications.md) / [系统面](../plans/active/2026-12-12-stage-5d-contract-delta-specifications-system.md) | 9 + 12 项语义画像 |
| Open Decision Register | [开放决定登记表](../plans/active/2026-12-12-stage-5d-open-decision-register.md) | 10 OD / 3 Packet |
| Verification Obligation Register | [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md) | 25 条（11 架构 / 10 发布 / 3 平台 / 1 常规） |

### 证据身份（D-G01）

| 层 | 身份 |
| --- | --- |
| AS-IS | `develop@38b4aba` 的 8 份合同、77 条 INV、PRD/NFR/AC、已接受 ADR |
| PoC | `feat/refactor-poc@a484866`：E1 Final Closure、E2 Safety Gate Revalidation、E3 Production Integration、E6 INV dispositions |
| Lab | Round 4 `reports/round4-final-closure.md`（E4）、Round 2/3 收口（E7）、final evidence ZIP + `.sha256` |
| 合同 | `docs/contracts/`（E5） |
| 决定 | `docs/decisions/`（E8） |

PoC 与 Lab 正文件未复制进本仓库，避免第二份证据源；引用以 commit + 路径 + 现有 SHA-256 记录为准。

### 逐 Gate 判定

| Gate | 判定 | 依据 |
| --- | --- | --- |
| D-G01 AS-IS/PoC/Lab 证据身份明确可追溯 | 通过 | 基线 commit、PoC commit、E1–E8 证据代码、Lab 报告路径与哈希 |
| D-G02 已批准决定形成 ADR，关系完整，无未授权决策 | 通过 | ADR-0057–0075 共 19 份 accepted；`amends`/`amended_by` 双向互惠 |
| D-G03 77 INV 全部有处置，需求不遗漏 | 通过 | 77 条逐条：TO-BE `RETAIN` 64 / `AMEND` 12 / `REPLACE` 1，AS-IS 原文修改 0；PRD-001–012、NFR-001–008、AC-001–007 与 44 条 FR/NFR-LOCAL/REMOTE 全覆盖 |
| D-G04 新增/变化合同有行为、拒绝、失效、验收语义 | 通过 | 21 项增量均有允许/拒绝/失效/证据/义务；无未决增量 |
| D-G05 影响架构成立的开放问题完成 ALIGN | 通过 | OD-01–10 全部决定（ADR-0066–0075），Packet A/B/C 完成 |
| D-G06 PoC 遗留项全部有义务，无安全关键项被删除 | 通过 | 25 条义务覆盖平台、TUI、事务、组合、Native、路由、物理身份、跨 Profile、兼容与工程安全 |
| D-G07 AS-IS/历史 ADR/PoC/生产代码边界正确 | 通过 | 未改合同/需求/架构/参考/历史正文；仅新增文档与 ADR 关系元数据 |
| D-G08 docs lint、ADR 关系、索引与治理门禁 | 通过 | `pnpm docs:check` 0 error / 0 warning；227 份受管文档（108 legacy skipped），含链接与 ADR 关系互惠 |

### Stage 5E Readiness 与输入索引

结论：**Stage 5D CLOSED（PASS WITH LIMITATIONS）**；Stage 5E 为 **READY WITH CONDITIONS**，按 ADR 与 VOR 的阶段条件启动规格工作。验收记录见[Stage 5D 验收报告](./2026-12-12-stage-5d-acceptance.md)。

| 输入 | 内容 | 状态 |
| --- | --- | --- |
| [决策地图](../plans/active/2026-12-12-stage-5d-architecture-decision-closure.md) | 领域 → ADR → 增量 → 义务的映射 | 可直接使用 |
| ADR-0057–0075 | 19 项已批准目标架构决定 | accepted |
| [合同增量登记表](../plans/active/2026-12-12-stage-5d-contract-delta-register.md) | 77 INV 处置（64 RETAIN / 12 AMEND / 1 REPLACE）、21 项增量、PRD/NFR/AC 覆盖 | 可直接使用 |
| [执行面说明](../plans/active/2026-12-12-stage-5d-contract-delta-specifications.md) / [系统面说明](../plans/active/2026-12-12-stage-5d-contract-delta-specifications-system.md) | 每项的允许/拒绝/失效/证据/义务 | 21 项 approved |
| [开放决定登记表](../plans/active/2026-12-12-stage-5d-open-decision-register.md) | 10 项 OD 的决定与 ALIGN 记录 | 全部决定 |
| [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md) | 25 条义务与阻塞级别 | 待执行 |
| AS-IS 基线 | 8 份合同、77 条 INV、PRD/NFR/AC | 只读引用 |
| 证据身份 | PoC `a484866`（E1–E3/E6）、Lab R4 `round4-final-closure`（E4）、R2/R3 收口（E7） | 只读引用 |

明确**不是** Stage 5E 输入：PoC 的 `src/stage5c2/` 目录结构（实验切口，不是目标布局）、Lab 运行时（不是依赖）、PoC 的 52 项 IP 结论（证据，不是合同）、TUI 代表性切片（不是全功能承诺）。

### 决策收口统计

| 分类 | 数量 | 说明 |
| --- | ---: | --- |
| accepted ADR | 19 | 0057–0075（含 ALIGN 新增 0070–0075） |
| 合同增量 | 21 | 8 AMEND、1 REPLACE、12 ADD；全部 approved |
| 开放决定 | 10 | 3 个 Decision Packet，全部已决定 |
| 验证义务 | 25 | 架构阻塞 11，均含 5E/5F/6 阶段条件 |
| `RETIRE` | 0 | 无经批准的合同取消 |

### ALIGN 结果（2026-12-12）

| OD | ADR | 决定要点 |
| --- | --- | --- |
| OD-01 | 0067 | 不引入独立 Workspace ID；WorkspaceKey=（StoreId, 拼写）；Root/Membership/Grant 分离且授权隔离 |
| OD-02 | 0066 | 共享授权合同 + 按 Host 能力准入；不做全局交集 |
| OD-03 | 0068 | 提交点撤权 + 实时准入 + 有界执行快照；PTY 输入重验 |
| OD-04 | 0069 | 路径 + 可信物理身份；暂缺只停 Effective；可信重现复原 |
| OD-05 | 0071 | 迁移默认 Native；已有选择保留；旧 JSON 只读；回滚四维兼容 |
| OD-06 | 0072 | 正向能力 allowlist + 默认拒绝 + 最小必要范围 |
| OD-07 | 0070 | 五类正交运行状态；Ready 非凭证；Invalid Composition |
| OD-08 | 0073 | 生产制品零可达 Hook；覆盖率非回退 |
| OD-09 | 0074 | TUI 同级；业务等价；制品级认证 |
| OD-10 | 0075 | 机器可读能力注册表 + 六门禁 |

## 限制与未验证项

- **ALIGN 已完成**：OD-01–10 于 2026-12-12 决定；规范语义见 ADR-0066–0075 与开放决定登记表，本报告只记要点。
- **平台**：本阶段未运行任何平台验证；Linux/Windows/Desktop 仍为 `NOT_RUN` 或 container-limited，来自既有证据，不是本阶段结论。
- **SG-03 状态**：冻结证据中 mixed/partial 判定层拒绝 PASS，但 `status` 仍报 `ready`；状态失效、真实工具、marker 扫描与自动安全恢复未证（VOR-03/22）。
- **双 Host 证据**：E1/E2 的「双 Host」为同模式 takeover 与 Web/TUI 分离 profile；同一 Profile 并发 Native Host 与 Workspace 级隔离未证（VOR-02/04）。
- **TUI 来源**：npm tarball ↔ source pin 映射仍 UNPROVEN；不得据此宣称发布就绪。
- **语义复核**：`pnpm docs:check` 只验证结构、链接与关系；增量语义与 ADR 论证需人工复核。
- **引用的外部证据**：PoC 与 Lab 不在本仓库；若其分支或目录被改写，本报告的追溯性依赖 commit/哈希而非文件复制。
- **未运行代码测试**：本阶段无代码改动，故未运行测试、构建或冒烟；这不构成对当前实现的验证。

## 后续事项

1. Stage 5D 已归档；Stage 5E 按 ADR-0057–0075 与 21 项增量产出目标合同与实现规格，入口见[验收报告](./2026-12-12-stage-5d-acceptance.md)。
2. 5E/5F：预置 VOR-01/04/18/19 的规格条款与 VOR-25 的注册表 Schema 与六门禁；跟踪 11 条架构阻塞义务。
3. CI `gate` 对同一提交给出最终验收；本机 `docs:check` 通过不替代 CI。
4. 未获授权不 commit/push/tag/release、不发布 npm、不合并 `feat/refactor-poc`、不进入 Stage 5E/5F/6。
