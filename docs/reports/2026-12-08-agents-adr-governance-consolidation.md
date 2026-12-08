---
schema: 1
id: report-2026-12-08-agents-adr-governance-consolidation
type: report
status: recorded
lang: zh
date: 2026-12-08
baseline: 66522116a167c97daaf2802f944b4d2fb84397db
result: pass-with-limitations
---

# AGENTS.md 精简与 ADR Schema 治理：统一整改报告

## 范围与结论

本报告记录阶段 4.5 的治理收口：`AGENTS.md` 精简与长度门禁、全部 ADR 迁移到 schema v1、Decision Register、关系核实、语义等价性审计与 Legacy 清理。

结论：`AGENTS.md` 从 68,400 bytes / 127 非空行 / 约 17,046 tokens 降至 10,671 bytes / 71 非空行 / 约 2,667 tokens；预算 16,384 bytes / 180 非空行 / 单行 800 bytes 已机器化并由 `docs:check` 与 CI 强制执行。55 份 ADR 全部符合 schema v1，8 份超限 ADR 的核心决策留在 ADR、详细证据拆入 15 份历史参考附录；54 条 ADR Legacy 条目清零。Decision Register 覆盖 55 份 ADR、9 个领域；关系双向，无有向 `amends`/`supersedes` 循环。

本阶段未改变产品语义、安全策略、生产行为或兼容范围；维护者已授权提交，未 push/tag/release。

## 验证环境

- 仓库基线：`develop@66522116a167c97daaf2802f944b4d2fb84397db`，加上 Stage 4.5 的未提交改动。
- 主机：macOS arm64；Node `24.22.3`；pnpm `11.25.0`；DSH 开发 pin `0.2.3-alpha.4`。
- 远端 CI：`develop@66522116` 无记录；最近 `main` 成功运行属于 `v0.1.26`，不是当前树证据。
- 文档门禁：`pnpm docs:check`（含 schema、链接、AGENTS 预算）、`pnpm agents:test`。

## 结果与证据

### AGENTS.md

| 指标 | 精简前 | 精简后 | 变化 |
| --- | ---: | ---: | ---: |
| UTF-8 bytes | 68,400 | 10,772 | -84.3% |
| 非空行 | 127 | 71 | -44.1% |
| 最长行 bytes | 9,580 | 405 | -95.8% |
| 估算 tokens | 17,046 | 2,692 | -84.2% |

预算（`.agent/docs-policy/agents.json`）：16,384 bytes、180 非空行、单行 800 bytes；HTML 注释与嵌套 `AGENTS.md` 禁止；token 估算 4,000 仅警告。选择理由：约为精简后规模的 1.5 倍，留出全局规则余量但不鼓励填满；字节与行数双硬门禁同时覆盖长行与多行膨胀。

`scripts/check-agents.mjs` 读取策略并硬检查 bytes、有效行、最长行、HTML 注释、符号链接与嵌套 AGENTS；token 超限只警告。`pnpm agents:check` 已接入 `pnpm docs:check`；`pnpm agents:test` 覆盖正常、临界、超限、长行、注释、嵌套、符号链接、CR-only、BOM 与 token 警告。CI `releases` job 增加 `pnpm agents:test`，`tests/workflows.spec.ts` 钉住命令序列。

### 策略棘轮补强（2026-12-08 收口）

新增 `.agent/docs-policy/agents-baseline.json` 作为策略下限，并补充 `.agent/docs-policy/agents.json` 的 `scan` 面：

- 预算、`AGENTS.md` 路径、扫描根、`scan.exclude`、符号链接/嵌套/HTML 注释防护与 token 警告阈值都以基线为下限；当前策略只能更严。
- 任何放宽都必须有基线 `authorizations` 记录（`field`、`value`、`approvedBy`、`date`、`reason`），否则 `pnpm agents:check` 失败。
- CI 的 PR-only 步骤把当前基线与 PR base 比较，防止在同一次改动中静默放宽基线。
- `tests/check-agents.test.mjs` 新增 17 条负路径/授权用例（24/24 通过），覆盖预算增长、扫描排除、扫描根、防护开关、缺失/非法基线与 PR base 比较。

基线不改变 2026-12-08 的预算值；AGENTS 因补充棘轮说明增至 10,772 bytes / 71 行，仍远低于 16,384 bytes / 180 行。

AGENTS 保留：目的与项目一句话、Start Here、不可协商约束、15 条安全红线（带 owner 链接）、任务路由表、文档与验证、历史与发布状态、提交约束。迁移映射见[治理计划](../plans/completed/2026-12-08-agents-adr-governance-consolidation.md#gc-003--agents-精简与迁移applied)。

### ADR Schema 迁移

| 项 | 结果 |
| --- | --- |
| ADR 总数 | 55（54 份 legacy + ADR-0045 已迁移） |
| schema v1 | 55/55 |
| 超限 ADR | 8 份：0009、0017、0023、0029、0039、0043、0044、0056 |
| 历史附录 | 15 份，均为 schema v1 `reference`、`status: historical`、≤32,768 bytes |
| ADR 大小 | 最大 ADR-0043 24,447 bytes、ADR-0044 24,191、ADR-0020 23,521、ADR-0039 22,490；均 ≤24,576 |
| 关系 | 35 份 ADR 带 `supersedes`/`amends` 关系；双向校验通过；有向 `amends`/`supersedes` 循环 0 |
| Decision Register | 9 个领域，55 份 ADR 全覆盖；状态与 frontmatter 一致 |
| ADR Legacy 条目 | 54 → 0；Legacy 总数 162 → 108 |

迁移只改变 frontmatter、H2 结构与 H3 层级；决策、背景、备选、拒绝理由、后果与修订历史保留。超限 ADR 只把详细证据/实现/历史移入附录，核心决策与关键约束留在 ADR。

### 状态修正（2026-12-08）

ADR-0048 与 ADR-0052–ADR-0056 在实现/发版后仍标为 `proposed`。本轮按实现与发布证据追溯接受为 `accepted`，并在每份 ADR 的状态说明中保留原 Proposed 日期：

- ADR-0048：broker 实现与 live 证据已存在；公开构建仍只提供个人托管，团队/hardened/broker 档位保持停用。
- ADR-0052：PR #80，`v0.1.25-beta.1`。
- ADR-0053：PR #81/#82，`v0.1.25-beta.2/.3`。
- ADR-0054：PR #84，`v0.1.25-beta.4` / `v0.1.25`；P8 PASS WITH LIMITATIONS。
- ADR-0055：PR #85，`v0.1.25`。
- ADR-0056：PR #88/#91，`v0.1.26-beta.1/.3` / `v0.1.26`；仍为实验性、默认关闭，平台矩阵 `NOT_RUN` 保留。

这次修正是状态补记，不改变任何决策内容、关系或历史正文。

### 语义等价性审计

- 逐份对比迁移前后非标题、非空行：绝大多数差异仅为 `Status`/`Date` 行进入 frontmatter。
- 交叉引用改写（如 `见文末修订节` → `见“决策”中的修订节`、`见 Context` → `见“背景”`）不改变语义。
- ADR-0056 的 `背景与决定` 按指南拆分为背景与决策；两段内容均保留。
- ADR-0015/0016 的 `Context` 引用改为 `背景`；内容保留。
- 超限 ADR 的附录保留被移动段落原文；ADR 保留摘要与链接。
- 关系以正文显式“取代/修订/承接”语句为准；修订链允许（A 修订 B、C 再修订 A），但有向 `amends`/`supersedes` 无循环。

### 验证结果

| 命令 | 结果 |
| --- | --- |
| `pnpm docs:check` | 通过：0 errors / 0 warnings；194 checked / 108 legacy skipped；AGENTS 10,772/16,384 bytes、71/180 lines |
| `pnpm agents:test` | 24/24 通过（含策略棘轮负路径与授权用例） |
| `pnpm lint` | 0 错误；2 条既有 `require-yield` warning |
| `pnpm typecheck` | 通过 |
| `pnpm test` | 3,314 passed / 423 skipped / 0 failed |
| `pnpm test:coverage` | statements 72.02 / branches 66.74 / functions 75.07 / lines 76.15；分组达标 |
| `pnpm test:panel-browser` | 3/3 |
| `pnpm test:remote-tree-browser` | 2/2 |
| `pnpm compat:check` | 29/8/14 与安装树一致 |
| `pnpm verify:all` | 通过；smoke 58/137/98、pack 414、packed 136 |
| 远端 CI | **NOT_RUN**（`develop@66522116` 无记录） |

## 限制与未验证项

- 未运行 Linux/Windows/WSL 原生矩阵、live SSH、Electron/GUI 或独立 OS 进程矩阵；历史绿测不自动代表当前 HEAD。
- `develop@66522116` 没有远端 CI 记录；本机通过不等于 CI `gate` 通过。
- 旧需求/旧架构与当前 owner 的外部一致性审计仍未完成；本轮只做 AGENTS/ADR 治理收口。
- ADR-0029 原文 `后果` 仍保留“本 ADR 保持未接受”的 Proposed 期历史表述，与其最终 `accepted` 状态并存；最终接受范围以 ADR 前置说明、合同与 [Decision Register](../decisions/README.md) 的追溯接受范围说明为准，未改写 ADR 正文。
- ADR-0039 的详细生命周期/安全/UI/证据已拆入 5 份附录；ADR 核心保留决策、边界与链接，但完整论证需读附录。
- ADR-0043（24,447）、ADR-0044（24,191）接近 24,576 上限；后续新增内容必须先迁移到附录或改写。
- 16 条合同不变量仍为 `partial`；两个运行时环、manifest 无字节上限、`single` backend 的 `backup-and-skip` 差异与面板弱校验仍是已知技术债。
- 本报告不构成平台矩阵运行时通过、生产缺陷修复授权或 Target Architecture Design 启动授权。

## 后续事项

1. 维护者已接受本报告、[治理计划](../plans/completed/2026-12-08-agents-adr-governance-consolidation.md)与[Stage 4.5 验收报告](./2026-12-08-rebaseline-closure-acceptance.md)（2026-12-08）；治理计划已关闭为 `completed`。
2. 按维护者授权提交；AS-IS 收口 commit、最终门禁与剩余输入见[Stage 4.5 最终收尾与 Readiness](./2026-12-08-stage-4-5-final-closure-and-readiness.md)。
3. 目标架构讨论不得把 16 条 `partial`、平台 `NOT_RUN` 或历史绿测当作当前运行时通过。
4. 后续 ADR 新增内容必须优先迁移、去重或替换已有内容；不得提高 AGENTS 预算、增加豁免或弱化检查，除非维护者明确批准。
