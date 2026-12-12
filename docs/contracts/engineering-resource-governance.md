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

## 拒绝与失效

未登记任务、资源策略旁路、硬编码 CI 并发、缺失或身份不匹配的测试证据、基线身份不符、基线放宽、残留进程、缓存损坏和超出已接受预算均使资源门禁失败。候选预算超限是诊断失败，不伪装为维护者已接受的正式门禁。交互式、发布和外部环境任务必须显式选择，不得由默认验收入口触发。

## 验证映射

| ID | 行为断言 | 实现入口 | 测试入口 | 证据状态 |
| --- | --- | --- | --- | --- |
| INV-ENGINEERING-RESOURCE-001 | 工程入口完整登记且默认低并发不被旁路 | [`check-engineering-registry.mjs`](../../scripts/check-engineering-registry.mjs) | [`resource-governance.spec.ts`](../../tests/engineering/resource-governance.spec.ts) | partial |
| INV-ENGINEERING-RESOURCE-002 | 历史基线与候选预算分离，放宽需维护者授权 | [`check-resource-baseline.mjs`](../../scripts/check-resource-baseline.mjs) | [`resource-governance.spec.ts`](../../tests/engineering/resource-governance.spec.ts) | verified |
| INV-ENGINEERING-RESOURCE-003 | 所属进程树在异常、取消与超时后回收 | [`process-supervisor.mjs`](../../scripts/lib/process-supervisor.mjs) | [`process-lifecycle.spec.ts`](../../tests/engineering/process-lifecycle.spec.ts) | partial |
| INV-ENGINEERING-RESOURCE-004 | 大型文档、源码、日志、覆盖率与制品不进行无界全量持有 | [`check-docs-format.mjs`](../../scripts/check-docs-format.mjs)、[`check-import-graph.mjs`](../../scripts/check-import-graph.mjs)、[`coverage-records.mjs`](../../scripts/lib/coverage-records.mjs)、[`tar.mjs`](../../scripts/lib/tar.mjs) | 各处理模块回归测试 | partial |
| INV-ENGINEERING-RESOURCE-005 | 测试与制品证据身份完整，缺失或过期证据不得通过 | [`test-evidence.mjs`](../../scripts/lib/test-evidence.mjs)、[`artifact-store.mjs`](../../scripts/lib/artifact-store.mjs) | Agent Test 与 Artifact 回归测试 | partial |

## 相关文档

- [验证门禁](../development/verification-gates.md)：覆盖率、测试与 CI 功能阈值。
- [资源测量指南](../development/resource-measurement.md)：场景、身份、采样限制与结果解释。
- [工程资源治理参考](../reference/engineering-resource-governance.md)：Task Registry、策略、生命周期与缓存身份。
