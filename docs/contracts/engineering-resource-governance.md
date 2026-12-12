---
schema: 1
id: contract-engineering-resource-governance
type: contract
status: current
lang: zh
date: 2026-12-12
---

# 工程资源治理合同

## 范围

本合同拥有工程任务的登记、资源预算、进程与证据生命周期不变量；适用于本机、Agent 与 CI 的工程入口，不改变产品运行时、安全合同或验证标准。技术实现与命令见[工程资源治理参考](../reference/engineering-resource-governance.md)。

## 行为合同

- 每个 package script、`verify:all` 子任务和 CI 工程入口必须在 Task Registry 中有唯一声明；新增入口不能绕过覆盖检查。
- 本地、Agent、CI 入口从同一 Resource Policy 解析并发、超时、日志、文件读取与缓存预算；重型编译、浏览器与 version lane 的乘数必须计入。
- 工程生成目录不属于文档扫描面；受治理文档、符号链接、Legacy Ratchet 与 AGENTS Policy Ratchet 的检查范围不得缩小。
- 大型文件、制品与覆盖率数据必须有界处理；不得以全仓长期 Buffer、完整 AST、全量日志或完整分组 Coverage Map 换取局部速度。
- 长生命周期进程由统一 Supervisor 拥有；退出、失败、取消、超时与父进程信号都必须回收所属后代，禁止按 PID 误杀其他 Session。
- 测试证据以 Run、Group、Platform、Version Lane 隔离；正式汇总必须验证身份、完整性和必需分组，不能覆盖或拼接旧证据。
- 类型检查复用仅限编译器、项目、配置、输入和诊断义务完全相同且输出有效的证据；声明生成与 Packed Consumer Verification 保持独立。
- 资源基线分为 historical、previous-recorded 与 candidate；candidate 不自动成为 accepted，历史记录和默认策略受 deletion-only ratchet 保护。
- 资源门禁分为 Static Governance Gate 与 Resource Evidence Gate。前者只验证登记、预算、锚点、授权与 PR Base Ratchet；后者还必须验证测量报告的场景、任务、Commit 或可验证源码快照、依赖与编译器、平台、Resource Policy、执行退出码、资源指标、Build/Pack 次数、残留进程与重复样本。静态通过不得表述为动态资源验收通过。
- Accepted Budget 只存在于 `resource-ratchet.json`，每项必须有 accept、tighten 或 loosen 授权记录；一次性例外必须有 exception 授权与到期日。Candidate Budget 相对 PR Base 只能收紧或新增，不能放宽或删除。CI 当前只执行静态资源治理检查与 PR Base Ratchet；正式动态资源门禁在维护者接受预算后接入。

## 拒绝与失效

未登记任务、资源策略旁路、硬编码 CI 并发、缺失或身份不匹配的测试证据、基线身份不符、基线放宽、残留进程、缓存损坏和超出已接受预算均使资源门禁失败。资源证据缺失、无效、过期、场景或任务不符、Commit 或源码快照不符、依赖或编译器不符、平台或策略不符、退出码非零、Build/Pack 次数超限均使 Resource Evidence Gate 失败。未经授权的 Accepted Budget 接受、收紧、放宽、删除或例外，以及 baseline 与 ratchet 同步篡改，均使静态门禁或 PR Base Ratchet 失败。候选预算超限是诊断失败，不伪装为维护者已接受的正式门禁。交互式、发布和外部环境任务必须显式选择，不得由默认验收入口触发。

## 验证映射

| ID | 行为断言 | 实现入口 | 测试入口 | 证据状态 |
| --- | --- | --- | --- | --- |
| INV-ENGINEERING-RESOURCE-001 | 工程入口完整登记且默认低并发不被旁路 | [`check-engineering-registry.mjs`](../../scripts/check-engineering-registry.mjs) | [`resource-governance.spec.ts`](../../tests/engineering/resource-governance.spec.ts) | partial |
| INV-ENGINEERING-RESOURCE-002 | 历史基线与候选预算分离，放宽需维护者授权 | [`check-resource-baseline.mjs`](../../scripts/check-resource-baseline.mjs) | [`resource-governance.spec.ts`](../../tests/engineering/resource-governance.spec.ts) | verified |
| INV-ENGINEERING-RESOURCE-003 | 所属进程树在异常、取消与超时后回收 | [`process-supervisor.mjs`](../../scripts/lib/process-supervisor.mjs) | [`process-lifecycle.spec.ts`](../../tests/engineering/process-lifecycle.spec.ts) | partial |
| INV-ENGINEERING-RESOURCE-004 | 大型文档、源码、日志、覆盖率与制品不进行无界全量持有 | [`check-docs-format.mjs`](../../scripts/check-docs-format.mjs)、[`check-import-graph.mjs`](../../scripts/check-import-graph.mjs)、[`coverage-records.mjs`](../../scripts/lib/coverage-records.mjs)、[`tar.mjs`](../../scripts/lib/tar.mjs) | 各处理模块回归测试 | partial |
| INV-ENGINEERING-RESOURCE-005 | 测试与制品证据身份完整，缺失或过期证据不得通过 | [`test-evidence.mjs`](../../scripts/lib/test-evidence.mjs)、[`artifact-store.mjs`](../../scripts/lib/artifact-store.mjs) | Agent Test 与 Artifact 回归测试 | partial |
| INV-ENGINEERING-RESOURCE-006 | 资源证据门禁 fail-closed；静态通过不等同动态验收；预算变更受授权与 PR Base Ratchet 约束 | [`check-resource-baseline.mjs`](../../scripts/check-resource-baseline.mjs)、[`resource-evidence.mjs`](../../scripts/lib/resource-evidence.mjs)、[`source-identity.mjs`](../../scripts/lib/source-identity.mjs) | [`resource-governance.spec.ts`](../../tests/engineering/resource-governance.spec.ts)、[`import-graph.spec.ts`](../../tests/import-graph.spec.ts) | verified |

## 相关文档

- [验证门禁](../development/verification-gates.md)：覆盖率、测试与 CI 功能阈值。
- [资源测量指南](../development/resource-measurement.md)：场景、身份、采样限制与结果解释。
- [工程资源治理参考](../reference/engineering-resource-governance.md)：Task Registry、策略、生命周期与缓存身份。
