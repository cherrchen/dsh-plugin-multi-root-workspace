---
schema: 1
id: dev-resource-measurement
type: development
lang: zh
status: current
date: 2026-12-27
---

# 工程资源测量指南

## 用途与前提

本指南拥有资源测量入口、指标口径与基线解释。任务清单和预算 owner 是[工程资源治理参考](../reference/engineering-resource-governance.md)，硬不变量见[工程资源治理合同](../contracts/engineering-resource-governance.md)。测量会执行真实工程任务；`install`、发布、交互式和外部环境任务不得由批量测量隐式触发。

## 操作流程

```sh
pnpm resources:inventory
pnpm resources:check
pnpm resources:measure --scenario docs --repeat 3 --out /tmp/docs.json
pnpm resources:gate -- --static                     # Windows/CI：只做静态治理检查
pnpm resources:gate -- --scenario docs --measurement /tmp/docs.json
pnpm resources:gate -- --static --base origin/develop   # PR：独立 Ratchet 比较
```

把 `--scenario`、`--repeat` 和 `--out` 直接放在 `pnpm resources:measure` 后。测量脚本会将独立的 `--` 之后的参数全部转交给被测任务。

场景由 `scripts/engineering/task-registry.json` 解析；包括 build-cold、build-incremental、build-types、typecheck、bundle、test、test-agent、test-group、test-browser、coverage、coverage-merge、coverage-report、docs 及三个子检查、imports、lint、licenses、compat、kernel-probe、registry-probe、pack、packed-types、smoke 及子任务、package-manager-startup、install、verify、ci-version-lane。未知场景直接失败。冷构建会清理工程构建状态，必须在独占工作树执行。

每个报告版本为 2，记录 canonical 场景、Task ID、OS/架构、Node、TypeScript、lockfile 摘要、Host 资源、Cold/Warm、策略、输入规模与测量口径。源码身份另记 Commit、Git tree、tracked diff 与未跟踪文件内容摘要；测量前后不一致时 `stable=false`，该证据不能通过。默认证据年龄上限来自 `resource-baseline.json` 的 `maxEvidenceAgeHours`（当前 168 小时）。

`--repeat` 保留逐次样本，统计判定口径固定为 **所有样本的最大值（max）**；`statistics` 记录 min/max/median/mean、退出码与残留进程，门禁会重新计算并拒绝被篡改的统计。单次与重复报告共用同一证据合同，单次峰值不能替代统计口径。

| 指标 | 口径 |
| --- | --- |
| Peak Process-tree RSS | POSIX 每 250 ms、Windows 每 500 ms 采样；共享页可能重复计数，短峰值可能漏采 |
| Peak Individual Process RSS | 同一采样中的最大单进程，不代表流水线峰值 |
| Heap Used/Total、External、ArrayBuffer | Node 退出钩子可获取时记录；不可获得为 `null`，不伪造零值 |
| Wall-clock / CPU | 墙钟包含进程树；CPU 为已采集 Node 进程退出时累计值 |
| Worker/Child Count | 采样观察值，不是调度配置的替代 |
| Build/Pack/Test Invocation | 当前 Run 的工程 ledger；复用与真实执行分开 |
| Cache Hit/Miss、Artifact/Temp Size | 输入、制品摘要与目录实测；身份不匹配不得复用 |
| Residual Process | Supervisor 实际回收检查；Windows 未运行不得标为通过 |

## 检查与预期结果

- `resources:check` 无 error；新增 package/CI/verify 入口未登记时退出非零。
- `resources:gate -- --static` 只验证任务/预算/锚点/授权/PR Base Ratchet 与不变量，输出明确标注“未评估测量证据”；CI 当前执行这一模式。
- `resources:gate --scenario <name> --measurement <file>` 才验证资源证据：报告 schema、场景/任务、证据年龄、Commit/tree/sourceDigest、lockfile/compiler/Node、平台/架构、Resource Policy、退出码、峰值/采样、残留进程、Build/Pack 次数、适用证据完整性和重复统计。
- 预算判定：Accepted Budget 是正式上限；只有 candidate 时仍是诊断上限。相对阈值以 previous-recorded 同场景峰值为基准。授权未过期的 exception 可把超限转成带授权信息的 warning；其余超限、缺失或失败均退出 1。
- `acceptedBudgets` 只存在于 `resource-ratchet.json`；接受、收紧、放宽和例外都必须有 `approvedBy`、`date`、`reason` 与匹配的 `from`。Candidate Budget 相对 PR Base 只能收紧或新增，CI 的独立 Ratchet 步骤会发现 baseline/ratchet 同步篡改。
- 正式验收不能以资源测量代替 `verify:all`、覆盖率、浏览器与 CI 平台矩阵。

## 失败处理

- 平台、策略、Commit、源码摘要、lockfile 或编译器身份不匹配：重新测量；不得修改历史样本或把旧证据标为通过。
- 证据过期或测量期间源码变化（`stable=false`）：重新测量；不得延长年龄上限或伪造摘要。
- 波动：增加 `--repeat`，报告逐次值和 max 统计口径，不自动放宽。
- 残留进程：保留失败证据，修复 Supervisor 所有权与回收，不直接杀用户进程。
- 基线超限：先确认输入规模与重复调用；不得通过自动刷新 baseline、提高容忍度或删除 accepted 预算转绿。需要放宽时，先取得维护者授权并写入 ratchet 的 authority 记录。
- 指标缺失：记录 `null` 与原因；只有实际运行过的平台才能标记通过。
- 未登记场景或没有预算：先登记任务/场景并取得 candidate 或 accepted 预算；不要用默认预算假装通过。

## 相关文档

- [构建、测试与发版门禁](./build-test-release.md)
- [验证门禁](./verification-gates.md)
- [工程资源治理参考](../reference/engineering-resource-governance.md)
- [工程资源治理合同](../contracts/engineering-resource-governance.md)
