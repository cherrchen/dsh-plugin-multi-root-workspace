---
schema: 1
id: dev-resource-measurement
type: development
lang: zh
status: current
date: 2026-12-12
---

# 工程资源测量指南

## 用途与前提

本指南拥有资源测量入口、指标口径与基线解释。任务清单和预算 owner 是[工程资源治理参考](../reference/engineering-resource-governance.md)，硬不变量见[工程资源治理合同](../contracts/engineering-resource-governance.md)。测量会执行真实工程任务；`install`、发布、交互式和外部环境任务不得由批量测量隐式触发。

## 操作流程

```sh
pnpm resources:inventory
pnpm resources:check
pnpm resources:measure -- --scenario docs --repeat 3 --out /tmp/docs.json
pnpm resources:gate -- --scenario docs --measurement /tmp/docs.json
```

场景由 `scripts/engineering/task-registry.json` 解析；包括 build-cold、build-incremental、build-types、typecheck、bundle、test、test-agent、test-group、test-browser、coverage、coverage-merge、coverage-report、docs 及三个子检查、imports、lint、licenses、compat、kernel-probe、registry-probe、pack、packed-types、smoke 及子任务、package-manager-startup、install、verify、ci-version-lane。未知场景直接失败。冷构建会清理工程构建状态，必须在独占工作树执行。

每个报告记录 Commit、Task ID、OS/架构、Node/pnpm/TypeScript、lockfile 摘要、Host 资源、Cold/Warm、策略、输入规模与测量口径。`--repeat` 保留逐次样本和 min/max，不用自动更新的单次峰值替代统计。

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
- `resources:gate` 验证历史 ratchet、默认策略、测量身份和候选预算；没有 `--measurement` 时只做静态治理检查。
- `acceptedBudgets` 为空时报告明确标注 candidate 尚未接受；只有维护者授权记录才能提升为正式门禁。
- 正式验收不能以资源测量代替 `verify:all`、覆盖率、浏览器与 CI 平台矩阵。

## 失败处理

- 平台或策略身份不匹配：重新测量，不修改历史样本。
- 波动：增加 `--repeat`，报告逐次值和统计口径，不自动放宽。
- 残留进程：保留失败证据，修复 Supervisor 所有权与回收，不直接杀用户进程。
- 基线超限：先确认输入规模与重复调用；不得通过自动刷新 baseline 或提高容忍度转绿。
- 指标缺失：记录 `null` 与原因；只有实际运行过的平台才能标记通过。

## 相关文档

- [构建、测试与发版门禁](./build-test-release.md)
- [验证门禁](./verification-gates.md)
- [工程资源治理参考](../reference/engineering-resource-governance.md)
