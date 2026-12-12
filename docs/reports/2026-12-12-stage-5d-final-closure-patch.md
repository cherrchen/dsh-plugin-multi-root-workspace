---
schema: 1
id: report-2026-12-12-stage-5d-final-closure-patch
type: report
status: recorded
lang: zh
date: 2026-12-12
baseline: 24f4db17b0a6eb5ce6f330078802529f2a31c52a
result: pass-with-limitations
---

# Stage 5D Final Closure Patch 报告（AR-01–07）

## 范围与结论

本报告记录基于 `develop@24f4db17` 的有限文档语义收口，不重新选型、不改变已批准决定、不实施生产代码。范围是 AR-01–07：状态一致性、21 项 Contract Delta 对 ADR 的语义继承、77 条 INV 与需求/AC 处置复核、VOR-19 修正、架构阻塞义务的阶段条件、SG-01/02/03 证据分类、VOR-16/17 的 5F 全量展开。

结论：**AR-01–07 全部关闭；D-G01–D-G08 全部通过；维护者验收判定 PASS WITH LIMITATIONS（accepted at `a83a7cd9`）**。未修改 AS-IS 合同、历史证据与 accepted ADR 的规范性决定；未发现需要新 ALIGN 的实质冲突。

## 验证环境

| 项 | 值 |
| --- | --- |
| 仓库 / 分支 / HEAD | 本仓库 / `develop` / `24f4db17b0a6eb5ce6f330078802529f2a31c52a`（patch 基线） |
| 证据基线 | `feat/refactor-poc@a484866c829d56931dab13d90a4f36b8a2b3636e`（只读，未重跑） |
| Lab | `../dsh-multi-root-workspace-lab`（只读） |
| DSH / TUI | `0.2.2-rc.5`；TUI `0.20.2` / pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0`（未重装） |
| 变更面 | 仅 Stage 5D 文档与索引；无代码、合同、需求、ADR 正文改动 |
| 门禁 | `pnpm docs:check`；跨文档一致性脚本（ADR/Delta/OD/VOR/Report/Roadmap） |

## 结果与证据

### AR-01–07 整改结果

| 项 | 动作 | 结果 | 落点 |
| --- | --- | --- | --- |
| AR-01 | 清除 ALIGN 前的 `proposed` / `open` / `pending` / 「待 ALIGN」事实；统一 19 accepted、21 approved、OD 全部决定；拆分执行面/系统面规格以消除超限 | 完成 | Living Plan、OD Register、Report、Delta Register、Roadmap、索引 |
| AR-02 | 逐项复核 21 项 Delta 对 ADR 的语义继承；修正组合健康、撤权快照、失败恢复、TUI、四维回滚 | 完成 | 执行面/系统面说明 |
| AR-03 | 77 条 INV 区分 AS-IS 原文与 TO-BE 语义；实质变化补 Delta；需求表区分文本保留与承载修订 | 完成 | Delta Register |
| AR-04 | VOR-19 改为「发布前豁免必须为 0」；继承 ADR-0073 双制品隔离门禁 | 完成 | VOR Register |
| AR-05 | 11 条架构阻塞义务给出 5E 设计关闭、5F 验收设计、6 实现验证条件 | 完成 | VOR Register |
| AR-06 | SG-01/02/03 证据分类复核；区分单 Host/异构 Host、判定层/真实工具、Enhanced 异常/Native 撤权 | 完成 | VOR Register |
| AR-07 | VOR-16/17 升为顶层义务；5F 必须展开全部 64 条 RETAIN INV 的验收入口 | 完成 | VOR Register |

### AR-02 关键语义修正

- **组合健康**：`CD-RP-01` 不再由「一组要素共同决定 Ready」，改为 Ready 由五类正交事实派生、不是凭证；`Invalid Composition` 显式失效（ADR-0065 + ADR-0070）。
- **撤权快照**：`CD-A09`/`CD-AM-04` 明确 COMMIT 生效、执行边界重验、已运行 bash/PTY 保留快照、PTY 后续输入必须重验、调用须证明 revision/generation 当前（ADR-0068）。
- **失败恢复**：`CD-A02`/`CD-AM-03` 明确旧 Writer 不并存、迁移期单一真源、四维兼容回滚、不承诺回退到旧 JSON 版本（ADR-0071）。
- **TUI 支持**：`CD-A05` 补 GUI-only 等价入口、不得自行缩减、Artifact Identity/Source Provenance/Runtime Compatibility 分记、不得以源码测试替代 npm 验证（ADR-0074）。
- **四维回滚**：`CD-A02`/`CD-A06`/`CD-AM-03` 统一为 Storage Schema、Authorization Semantics、Authority Protocol、Activation Contract 四维兼容。

### AR-03 处置统计（实测，非预设）

| 维度 | 结果 |
| --- | --- |
| AS-IS 合同原文修改 | 0（77/77 保留） |
| TO-BE 语义 `RETAIN` | 64 |
| TO-BE 语义 `AMEND` | 12（LOCAL-001/002/003/004/008/009/011、REG-001/004/005/007/008） |
| TO-BE 语义 `REPLACE` | 1（LOCAL-007） |
| TO-BE 语义 `RETIRE` | 0 |
| 需求文本修改 | 0（PRD 12 / NFR 8 / AC 7 / FR 29 / NFR 15 全部保留） |
| 承载语义修订 | 10 条 FR/NFR 标注 `AMEND（承载）` 或 `AMEND + ADD（承载）` |

### AR-06 证据分类结论

| 证据组 | 允许的结论 | 不允许的推广 |
| --- | --- | --- |
| SG-01 | 单 Host、POSIX 的事务/凭证/generation/权限/迁移正确性 | 异构 Host、Windows/Linux、真实工具 |
| SG-02 屏障 | 单 Host Native 的 fs 级过期授权不可用 | bash/PTY、异构 Host |
| SG-02 Enhanced 异常 | Enhanced 真实 `write`/`bash`/`terminal_open`+`send` fail-closed | Native、其他平台 |
| SG-02 混合/部分初始化 | 单 Host 混合 Provider 的判定层拒绝 | 真实工具、异构 Host、恢复旅程 |
| SG-02 双 Host | 同模式 owner/follower takeover；Web/TUI 分离 profile | 同一 Profile 并发 Native Host、Native+Enhanced 并存 |
| SG-02 跨 Workspace | 不同 primary 的 lane 级隔离 | 同 primary 下 Workspace 级隔离 |
| SG-03 | 单 Host mixed/partial 判定层拒绝 PASS；status 仍报 `ready`（虚报） | 状态诚实、真实工具 dispatch、marker 扫描、自动安全恢复、异构 Host |

结论：

- SG-02/03 的 mixed/partial 拒绝是**判定层**，不是真实工具拒绝；VOR-03 仍为架构阻塞。
- SG-03 的冻结 summary 显示 mixed/partial 均 `status=ready`/`live owner`；ADR-0070 的失效语义未实现，VOR-22 仍为架构阻塞。
- 「双 Host」证据是同模式 takeover 与 Web/TUI 分离 profile，不是同一 Profile 并发 Native Host；SG-02 不能证明双 Native Host 共存或 Workspace 级隔离。

### 跨文档一致性检查

- ADR：19 accepted；`amends`/`amended_by` 双向互惠由 `pnpm docs:check` 校验。
- Delta：21 项全部 approved；每条非 `RETAIN` 的 INV 均引用存在的 `CD-*`；TO-BE 统计为 64/12/1。
- OD：10 项均有 ALIGN 段与对应 ADR；无 `open`/`pending` 状态。
- VOR：25 条；11 条架构阻塞项均有 5E/5F/6 阶段条件；VOR-16/17 为顶层义务。
- Report/Roadmap/索引：19 accepted、21 approved、10 decided、25 VOR 四处一致；无旧 `9 accepted`/`4 proposed`/`待批` 残留。

### D-G01–D-G08 判定

| Gate | 判定 | 依据 |
| --- | --- | --- |
| D-G01 证据身份明确可追溯 | 通过 | 38b4aba AS-IS、a484866 PoC、Lab R4、E1–E8 |
| D-G02 已批准决定形成 ADR，关系完整 | 通过 | 19 accepted；正文未改；修订关系互惠 |
| D-G03 77 INV 与需求/AC 全处置 | 通过 | 77 条：64/12/1；PRD/NFR/AC/FR 全覆盖；原文修改 0 |
| D-G04 新增/变化合同有行为、拒绝、失效、验收语义 | 通过 | 21 项均含允许/拒绝/失效/证据/义务 |
| D-G05 架构成形问题完成 ALIGN | 通过 | OD-01–10 全部决定 |
| D-G06 PoC 遗留项全部有义务 | 通过 | 25 条；架构阻塞 11；证据分类已纠正 |
| D-G07 AS-IS/历史/证据/代码边界正确 | 通过 | 未改合同、需求、历史证据、ADR 正文；无代码改动 |
| D-G08 docs lint、ADR 关系、索引与门禁 | 通过 | `pnpm docs:check` 0 error / 0 warning |

### Stage 5D Closure Readiness

**CLOSED（PASS WITH LIMITATIONS，accepted at `a83a7cd9`）**。AR-01–07 关闭；验收记录见[Stage 5D 验收报告](./2026-12-12-stage-5d-acceptance.md)。

… [12 lines omitted]

### Stage 5E Readiness

**READY WITH CONDITIONS**：

1. 11 条架构阻塞项必须在 Stage 5E 收口前满足各自的「设计关闭条件」（VOR Register）。
2. 5F 必须按 AR-07 展开 64 条 `RETAIN` INV 与 15 条 AC（AC-LOCAL-001–008、AC-REMOTE-001–007）的验收入口；不得以代表性切片替代。
3. VOR-25 的注册表 Schema 与六门禁、VOR-19 的制品隔离门禁须在 5E/5F 定稿。

### 完整输入索引

| 输入 | 位置 | 状态 |
| --- | --- | --- |
| 决策地图 | [Living Plan](../plans/active/2026-12-12-stage-5d-architecture-decision-closure.md) | 19 accepted / 21 approved / 25 VOR |
| ADR | `docs/decisions/ADR-0057`–`ADR-0075` | accepted |
| Contract Delta Register | [登记表](../plans/active/2026-12-12-stage-5d-contract-delta-register.md) | 77 INV + 21 增量 |
| Delta 说明 | [执行面](../plans/active/2026-12-12-stage-5d-contract-delta-specifications.md) / [系统面](../plans/active/2026-12-12-stage-5d-contract-delta-specifications-system.md) | 9 + 12 |
| OD / ALIGN | [开放决定登记表](../plans/active/2026-12-12-stage-5d-open-decision-register.md) | 10 决定 |
| VOR | [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md) | 25 条 |
| AS-IS | `docs/contracts/`、`docs/requirements/` | 只读 |
| 证据 | PoC `a484866`（E1–E3/E6）、Lab R4（E4）、R2/R3（E7） | 只读 |
| 验收记录 | [Stage 5D 验收报告](./2026-12-12-stage-5d-acceptance.md) | PASS WITH LIMITATIONS |

## 限制与未验证项

- 本 patch 未重跑 PoC、未运行任何平台验证；AR-06 只做证据分类复核。
- SG-03 只证明判定层拒绝；mixed/partial 的 `status=ready` 是冻结证据中的虚报，状态失效、真实工具、marker 扫描与自动恢复均未证。
- TUI npm↔source 映射仍 `SOURCE_MAPPING_UNVERIFIED`；Windows/Linux/Desktop 仍 `NOT_RUN`。
- 5E 设计关闭条件与 5F 验收入口尚未产出；本报告只固定义务。
- `pnpm docs:check` 只验证结构、链接与关系；语义由人工复核。

## 后续事项

1. 维护者验收本 patch；未获授权不 commit/push/tag/release、不进入 Stage 5E、不合并 PoC。
2. Stage 5E：按 11 条设计关闭条件产出目标合同与实现规格，并冻结 VOR-25 注册表 Schema。
3. Stage 5F：展开 64 条 `RETAIN` INV 的逐条验收入口与门禁。
4. Stage 6：执行实现验证与跨平台真实路径。
