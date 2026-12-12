---
schema: 1
id: report-2026-12-12-stage-5d-acceptance
type: report
status: recorded
lang: zh
date: 2026-12-12
baseline: a83a7cd9d00fb11c41b45f7730028fb2644f92dc
result: pass-with-limitations
---

# Stage 5D 验收与归档报告（PASS WITH LIMITATIONS）

## 范围与结论

维护者接受 Stage 5D 成果（`a83a7cd9d00fb11c41b45f7730028fb2644f92dc`），最终判定 **PASS WITH LIMITATIONS**。本报告记录验收前的有限收尾、归档决定与 Stage 5E Entry Baseline；不开展新 PoC、不重新 ALIGN、不实施生产代码，保留全部 19 份 accepted ADR、21 项 Delta 与 25 条 VOR。

验收前的有限收尾：

1. **SG-03**：以冻结 `composition-summary.json` 与 `composition-lane.mjs` 纠正证据表述；判定层拒绝 PASS，但 mixed/partial 虚报 `status=ready`；真实工具、marker 扫描与自动安全恢复未证。
2. **SG-02**：纠正「双 Native Host」与「Workspace 隔离」的证据范围。
3. **CD-AM-02 / CD-A01**：按 ADR-0065/0068/0070 修正撤权生效点与 Native 恢复前提。
4. **治理**：统一 Readiness、清理过时描述、明确规范 owner、把 15 条 AC 纳入 Stage 5F 追踪。

## 验证环境

| 项 | 值 |
| --- | --- |
| 仓库基线 | `develop@a83a7cd9d00fb11c41b45f7730028fb2644f92dc` |
| 冻结 PoC | `feat/refactor-poc@a484866c829d56931dab13d90a4f36b8a2b3636e`（只读） |
| DSH / TUI | `0.2.2-rc.5`；TUI `0.20.2` / pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0` |
| 本阶段改动 | 仅 `docs/plans/`、`docs/reports/`、索引与 roadmap；无代码、合同、需求或 ADR 正文改动 |
| 门禁 | `pnpm docs:check`（0 error / 0 warning）、`docs:format:test`、`agents:test`、`resources:check`、跨文档审计 |

## 结果与证据

### SG-03 证据纠正（冻结证据，未重跑）

| 事实 | 冻结证据 |
| --- | --- |
| 判定层拒绝 | `mixed_extra_fence_not_allowed`、`partial_extra_fence_not_allowed` 均 `allowed=false`，`code=provider-brand-mismatch` |
| 双品牌否定 | `mixed_not_both_providers_branded`、`partial_not_both_providers_branded` 均 `brandedFs=true`、`brandedSandbox=false` |
| 状态虚报 | 两场景 `status.status="ready"`、`statusDetail="live owner"`，`ready=true` |
| 未证明 | 无真实工具调用、`markers=[]`、无自动安全恢复断言 |

结论：SG-03 只支持「判定层拒绝」；`status=ready` 是不符合 ADR-0070 的虚报，VOR-03/VOR-22 仍为架构阻塞。

### SG-02 证据范围

| 断言 | 实际覆盖 | 不覆盖 |
| --- | --- | --- |
| 确定性屏障 / 过期授权 | 单 Host Native，fs 级写拒绝 | bash/PTY |
| Enhanced 异常 | 真实 `write`/`bash`/`terminal_open`+`send` | Native、其他平台 |
| 混合/部分初始化 | 单 Host 判定层拒绝 | 真实工具、恢复 |
| 双 Host | 同模式 owner/follower takeover；Web/TUI 为分离 profile | 同一 Profile 并发 Native Host、Native+Enhanced 并存 |
| 跨 Workspace | 不同 primary 的 lane 级隔离 | 同 primary 下 Workspace 级隔离 |

### 合同修正

- **CD-AM-02**：grant/revoke 在 Store COMMIT 生效；已准入操作保留快照，进行中进程不自动终止，后续操作按新授权重新准入（ADR-0068）。
- **CD-A01**：Enhanced 失败不自动改写 Desired；可显式切回 Native 冷启动，前提是 Native 组合健康、无残留 activation intent、artifact/generation 匹配；恢复是显式动作（ADR-0065/0070/0071）。
- **CD-RP-01**：Ready 非凭证；mixed/partial 不得报告 `status=ready`；当前 SG-03 虚报列为待修复缺口（ADR-0065/0070）。

### 治理收口

- Readiness 统一：Stage 5D **CLOSED（PASS WITH LIMITATIONS）**；Stage 5E **READY WITH CONDITIONS**。
- 规范 owner 明确：需求/合同/ADR 为规范层；`TGT-*` 在 5E 实例化前无正文；登记表/说明/OD/VOR/report 只做追踪。
- Stage 5F 必须把 64 条 `RETAIN` INV 与 15 条 AC（AC-LOCAL-001–008、AC-REMOTE-001–007）逐条展开为验收入口。

### D-G01–D-G08

| Gate | 判定 |
| --- | --- |
| D-G01–D-G08 | 全部通过（证据身份、ADR 关系、77 INV、21 Delta、ALIGN、VOR、边界、门禁） |

### 归档决定

6 份 Stage 5D 计划文档标记 `acceptance: accepted`，`closure_report` 指向本报告。因 accepted ADR 正文与历史报告直接链接这些文件，且不得改写已接受 ADR，文件保留在 `docs/plans/active/`，`status` 保持 `active` 以符合目录门禁；完成状态以本报告与计划索引为准。

## 限制与未验证项

- Linux/Windows/Desktop 未验证；TUI npm↔source 映射 `SOURCE_MAPPING_UNVERIFIED`。
- SG-03 状态失效、真实工具拒绝、marker 扫描、自动安全恢复未证；SG-02 双 Native Host 与 Workspace 级隔离未证。
- 11 条架构阻塞义务的 5E 设计关闭条件尚未在目标合同中实例化。
- `pnpm docs:check` 只验证结构、链接与关系；语义由人工复核。

## 后续事项

### Stage 5E Entry Baseline

| 输入 | 内容 |
| --- | --- |
| 基线 | `develop@a83a7cd9`（验收）；AS-IS 合同/需求只读 |
| 决定 | ADR-0057–0075（19 accepted）；OD-01–10 全部决定 |
| 合同增量 | 21 项（8 AMEND、1 REPLACE、12 ADD）；77 INV（64/12/1） |
| 义务 | 25 条 VOR；11 条架构阻塞含 5E/5F/6 条件；15 条 AC 纳入 5F |
| 证据 | PoC `a484866`（E1–E3/E6）、Lab R4（E4）、R2/R3（E7） |
| 进入条件 | 11 条架构阻塞项在 5E 收口前满足设计关闭条件；VOR-19/25 门禁定稿 |

1. Stage 5E 按 ADR 与 Delta 产出目标合同与实现规格；不改变已批准决定。
2. Stage 5F 展开 64 条 RETAIN INV 与 15 条 AC 的验收入口；不得以代表性切片替代。
3. 未获授权不 commit/push/tag/release、不发布 npm、不合并 `feat/refactor-poc`、不自动进入 Stage 5E。
