---
schema: 1
id: report-2026-12-22-stage-6-distribution-certification-execution-capability
type: report
status: recorded
lang: zh
date: 2026-12-22
baseline: f7e1e99e90062709c82f233a5e5871cb3e879d36
result: blocked
---

# S6-6E/F/G 可执行认证与能力注册表收口实施报告（工作树候选，BLOCKED）

## 范围与结论

本轮在分支 `feat/refactor-distribution-certification`、HEAD `f7e1e99e90062709c82f233a5e5871cb3e879d36` 的未提交工作树上，实施 S6-6E（能力注册表生成与六关）、S6-6F（可执行认证执行器与四类真实 Host 驱动）和 S6-6G（正式认证门禁与 S6-6 证据闭环），并修复一处 Registry 操作者诊断中的绝对路径泄漏。未修改上游 deepseek-harness、冻结目标、已接受 ADR、验收分母、历史迁移签认或发布版本；未提交、未推送、未打 Tag、未发布，也未将 S6-6 写入 accepted。

**结论：S6-6E/F/G 的本地可执行实现、驱动、门禁与验证设施已完成本轮范围；S6-6 仍为 BLOCKED。** 当前工作树为 dirty 状态，认证执行器拒绝在 dirty 树上执行或封存记录，因此本轮没有任何正式封存认证记录：`certification:check` 为 0/19 目标、0/559 要求槽位，`acceptance:evidence` 仍为 `NOT_RUN`、`certification=false`；能力注册表因缺少真实已封存证据保持 0 SUPPORTED / 55 UNVERIFIED，`capabilities:check` 预期失败，`certification:gate` 因 dirty 树与 0/19 预期失败。S6-6A 仍为部分完成（见既有 [生产接线报告](./2026-12-22-stage-6-distribution-certification-production-wiring.md)），S6-6B/C/H 已按既有 [双制品报告](./2026-12-22-stage-6-distribution-certification-artifacts-lifecycle.md) 在本地实现，均不改变阶段阻塞结论。

## 验证环境

- 主机：macOS arm64（Darwin 24.6.0），Node `24.22.3`，pnpm `11.25.0`。
- 仓库状态：分支 `feat/refactor-distribution-certification`，HEAD `f7e1e99e90062709c82f233a5e5871cb3e879d36`，工作树未提交且 dirty。
- 运行身份：开发 pin DSH `0.2.3-alpha.4`；对照基线 `0.2.2-rc.5`；TUI 要求精确 `@deepseek-harness-tui/dsh-tui@0.20.2`。
- 未触发同提交 CI；以下全部结果为本机工程验证或驱动抽查，属于工程证据，不是正式产品认证。

## 结果与证据

### 核心记录、需求槽位与执行器

- 封存记录模型与校验位于 [`packages/distribution/src/internal/certification.ts`](../../packages/distribution/src/internal/certification.ts) 与 [`scripts/lib/certification.mjs`](../../scripts/lib/certification.mjs)：记录包含精确目标、Host、平台、模式、DSH 版本、双制品名称/版本/tarball SHA-256/字节数、artifact 与 tarball 的 commit/tree、环境、检查项（allow/deny/state/artifact/protocol/side-effect/absence/sequence，deny 需拒绝码，side-effect 需零副作用断言）、封存摘要与归档引用。
- [`scripts/lib/certification-requirements.mjs`](../../scripts/lib/certification-requirements.mjs) 从冻结验收矩阵派生 **559 个认证要求槽位**；矩阵展开保持 **6,150 项**、19 个目标不变，未删减、合并或扩大排除。
- [`scripts/lib/certification-execution.mjs`](../../scripts/lib/certification-execution.mjs) 与 [`scripts/certify-host.mjs`](../../scripts/certify-host.mjs)（注册为 `pnpm certification:certify`）实现执行器：dirty 树硬阻断；精确目标/提交/树/制品/tarball SHA-256/字节数/运行时校验；短路径 staging；子进程环境删除凭据变量；每个用例在真实运行后经 `persistCertificationRecord` 封存；重新计算覆盖；TUI 的 `SOURCE_MAPPING_UNVERIFIED` 永不计为已认证。
- [`scripts/certification/lanes.json`](../../scripts/certification/lanes.json) 与 [`scripts/run-certification.mjs`](../../scripts/run-certification.mjs) 定义 19 条精确可执行认证车道，支持 `artifact`、`status`、`lanes` 三种模式；每条车道只运行 `scripts/certify-host.mjs` 对应当前精确目标，不能用替代品产出记录。

### Host 驱动、能力注册表与证据闭环

- 四个 Host 驱动：Web `27` 个必需用例（[`web.mjs`](../../scripts/lib/certification-drivers/web.mjs)）、Desktop `23` 个（[`desktop.mjs`](../../scripts/lib/certification-drivers/desktop.mjs)）、TUI `23` 个（[`tui.mjs`](../../scripts/lib/certification-drivers/tui.mjs)）、CLI `21` 个（[`cli.mjs`](../../scripts/lib/certification-drivers/cli.mjs)）。四者支持用例并集与 `buildCertificationRequirements` 的要求精确一致。驱动执行真实 packed 安装与内容摘要、精确运行时身份、真实 Host/UI/PTY/CLI 探测、`ACC-PLAT-001` 至 `ACC-PLAT-018` 平台探测、allow + deny + zeroSideEffect 检查；缺少前置条件时诚实返回 `BLOCKED`/`NOT_RUN`/`UNVERIFIED`。TUI 在 win32 缺少 PTY bridge 前置条件时保持 blocked。
- 能力注册表： [`scripts/lib/capability-inputs.mjs`](../../scripts/lib/capability-inputs.mjs) 只从经过校验、绑定当前 commit/tree 与当前双制品 manifest 的封存 PASS 记录派生上下文与证据；[`scripts/lib/capability-catalog.mjs`](../../scripts/lib/capability-catalog.mjs) 实现六关（schema、completeness、evidence、condition、consistency、regression）与四判定（SUPPORTED、CONDITIONAL、UNSUPPORTED、UNVERIFIED）；[`scripts/check-capabilities.mjs`](../../scripts/check-capabilities.mjs) 提供 `generate`/`check`/`verify`（注册为 `capabilities:generate`、`capabilities:check`）。[`scripts/certification/capability-surfaces.json`](../../scripts/certification/capability-surfaces.json) 的 docs/UI 矩阵全部为 `UNVERIFIED`，并声明 5 个 `knownUnsupported`。当前无真实封存上下文/证据，故保持 0 SUPPORTED / 55 UNVERIFIED。
- 正式门禁：[`scripts/check-formal-certification.mjs`](../../scripts/check-formal-certification.mjs)（注册为 `certification:gate`）是严格只读门禁，要求干净提交/树、当前双制品 manifest、19/19 精确目标全部认证、能力六关全部通过且认证链接可回溯到封存记录；禁止把未验证来源或跨目标/制品记录声明为 SUPPORTED/CONDITIONAL。
- 证据闭环：[`scripts/ci/verify-s66-evidence.mjs`](../../scripts/ci/verify-s66-evidence.mjs) 校验 `certification-lanes`、`certification-check`、能力 generate/check、正式门禁与阶段退出报告；仅允许带真实封存记录引用的诚实部分认证目标，拒绝伪造、跨提交、缺失或过期证据。`.github/workflows/ci.yml` 的 `s66` 作业已改为执行可执行认证车道、允许未运行的诚实能力生成、能力/认证/正式门禁报告与阶段退出，并由共享 `gate` 调用验证器。
- 核心产品修复：[`src/registry.ts`](../../src/registry.ts) 对操作者可见的 storage/contended 诊断中的绝对 store 与 endpoint 路径做脱敏；[`tests/registry.spec.ts`](../../tests/registry.spec.ts) 增加回归断言。

### 本轮实际观察到结果

| 检查 | 结果 |
| --- | --- |
| 13 个工程/Registry/命令测试文件 | **300 passed / 2 skipped**（工程验证，非正式认证） |
| `pnpm lint` | PASS（0 error；仅 2 条既有 `src/client` require-yield warning） |
| `pnpm typecheck` / `workspace:check` / `workspace:build` / `imports:check` | PASS |
| `pnpm test` | PASS；4/4 分组通过（5,201 cases：4,752 passed / 449 platform-conditional skipped） |
| `pnpm test:coverage` | PASS；4/4 分组；merged global lines 79.76% / statements 74.89% / functions 79.74% / branches 69.77%；分母 424 files = 417 required / 25 zero-hit / 7 excluded / 0 unaccounted / 0 extra |
| `pnpm smoke` | PASS；compose 58/58、behavior 137/137、journey 98/98 |
| `pnpm test:panel-browser` / `pnpm test:remote-tree-browser` | PASS（真实 Chromium，各 1 组） |
| `pnpm pack:check` / `pnpm smoke:packed:dual` | PASS；293 declarations、20 public exports；两个隔离消费者通过 |
| `pnpm acceptance:check` | PASS（287 用例 / 228 义务） |
| `pnpm acceptance:test` / `acceptance:migration` / `acceptance:evidence` | PASS；acceptance:test 99/99；migration 1,218 映射 / 29 新增；evidence `NOT_RUN`、`certification=false` |
| `pnpm acceptance:matrix` | 保持 6,150 项展开 / 19 个目标 |
| `pnpm acceptance:stage-exit --stage S6-6` | 本地 PASS，`certification=false`（41/41 到期映射、1/1 新增、5/5 运行义务、8/8 运行测试） |
| `pnpm certification:check` | 0/19 目标已认证，0/559 要求槽位覆盖 |
| `pnpm capabilities:generate --allow-not-run` | PASS；诚实空注册表 0 contexts / 0 rules / 0 evidence，0 SUPPORTED / 0 CONDITIONAL / 0 UNSUPPORTED / 55 UNVERIFIED，missingTargets=19 |
| `pnpm capabilities:check` | 预期 FAIL；schema/condition/consistency/regression 通过，completeness/evidence 失败（19 个缺失目标、无证据记录） |
| `pnpm certification:gate` | 预期 FAIL：dirty 工作树且 0/19、能力门禁未通过 |
| dirty 树下 `pnpm certification:run --lane lanes` | 19 个目标全部 `BLOCKED`/`NOT_RUN`，退出码 0（诚实报告） |
| `pnpm certification:run --lane artifact` | PASS（final ae315c 双制品）；5 项 artifact checks 全 pass，`status=NOT_RUN`、`certification=false`、0/559 |
| `pnpm resources:check` / `resources:gate -- --static` | PASS（113 个任务 0 error；4 条既有 manual applicability warning） |
| `pnpm compat:check` / `pnpm agents:test` / `pnpm docs:check` / `pnpm docs:format:test` | PASS；docs 343 份受检 0 error；agents:test 24/24；format 13/13 |
| `node scripts/ci/s65/regression.mjs` | PASS（`certification=false`） |
| `pnpm verify:all` | PASS；27/27 阶段全部通过，582s，`builds=0/7`、`packs=0/4`、`testGroups=4`、`coverageMerges=0`；最终 build `ae315c509a3a` / lib `4489e8065eb4`、scoped tgz `af5bc42ad741`。首次尝试在 `acceptance:test` 全部通过后因既有本地 process-supervisor PID 复用清理误报（`[process] cleanup failed for pid 97350: 6284, 25458`）退出 1；同树重跑 27/27 通过，未修改/弱化清理门禁 |

本地重建的双制品（仅绑定当前 dirty 工作树，非正式认证证据）：buildKey `ae315c509a3a148474bc74c107a52aeeffd3889c9eb36b0e6fa0b0bf65823ee2`；scoped tgz sha256 `af5bc42ad7416e4e2100f2bd32bbb3e08ff30d226c42cf86c8807601105d4f01`、1,905,173 bytes；alias tgz sha256 `a1031901ae83f123be0093bdcda4b9c1870bd38c3b4520ca28c5b02d81850ccb`、1,905,157 bytes。

真实驱动抽查（Darwin arm64、DSH `0.2.3-alpha.4`、上述重建 scoped tgz；仅为工程抽查，不是正式认证）：CLI `ACC-HOST-005/019/022/025` 均 PASS；Web `ACC-HOST-025` PASS（真实 Chromium）；Desktop 因缺少真实 `dsh-electron` 应用/profile 而 blocked；TUI 因缺少精确 TUI `0.20.2` npm tarball/PTY 前置条件而 blocked。`0.2.2-rc.5`、29 版本 support-matrix、Windows/Linux/SSH 真实主机在本机不可用。

## 限制与未验证项

- **无正式认证**：dirty 工作树不能封存记录；`certification:check` 为 0/19、0/559，`acceptance:evidence` 为 `NOT_RUN`、`certification=false`；本报告的驱动抽查不能替代任何认证目标。
- **真实 Host 缺失**：无真实 Desktop `dsh-electron` 应用/profile、精确 TUI `0.20.2` npm 制品与 PTY（含 win32 PTY bridge）、`0.2.2-rc.5`、29 版本 support-matrix、Windows/Linux/SSH 真实主机的认证证据；19 个目标均未认证。
- **TUI 身份**：`SOURCE_MAPPING_UNVERIFIED` 按设计锁定，不能通过参数、环境变量或记录提升；维护者决策仍待提供。
- **能力注册表与正式门禁**：无真实封存 PASS 记录时能力注册表保持 0 SUPPORTED / 55 UNVERIFIED，六关不通过；正式门禁因 dirty 树、缺 19/19 与能力门禁预期失败。不得从历史绿测、共享逻辑或设计登记生成 SUPPORTED。
- **阶段依赖**：S6-6A 仍为部分完成（部分根包公开入口与客户端装配仍保留根侧实现）；S6-6B/C/H 的本地实现与最终同提交 CI 复核尚未完成；S6-6 未满足关闭条件。
- 本轮未触发同提交 CI；全部验证只绑定当前工作树，任何代码/脚本/测试变化须重建并重取。
- 已知本地验证环境问题：`verify:all` 首次运行可能受既有 `process-supervisor` PID 复用误判影响而清理失败（如本次 `pid 97350: 6284, 25458`）；该问题不在本轮认证代码范围，未修改进程监督实现，重跑同一树通过。CI 非沙箱 runner 与最终同提交 `gate` 仍是正式验收信号。

## 后续事项

1. 完成 S6-6A 剩余生产入口切换并复核 41 条迁移的真实生产可达性。
2. 在干净提交上准备真实 Host 环境（Desktop 应用/profile、TUI `0.20.2` 制品与 PTY、`0.2.2-rc.5`、29 版本 support-matrix、Darwin/Linux/Windows 与 SSH 主机），执行 19 条精确认证车道并逐例封存记录。
3. 以封存的 PASS 记录重新生成能力注册表，使六关通过且 `SUPPORTED`/`CONDITIONAL` 与证据一致；在此之前保持 0 SUPPORTED。
4. 在干净提交上运行严格正式门禁 `pnpm certification:gate` 与同提交三平台 CI `gate`，由 `verify-s66-evidence.mjs` 校验完整证据。
5. 等待维护者独立复审与正式关闭授权；不将 S6-6 写入 accepted，不发布、不打 Tag。
