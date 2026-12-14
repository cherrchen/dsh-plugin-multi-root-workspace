---
schema: 1
id: ADR-0079
type: adr
status: accepted
lang: zh
date: 2026-12-13
amended_by: ["ADR-0081"]
---

# ADR-0079 按能力分期并保留 Native 附加写

## 背景

维护者于 2026-12-13 接受 [RB-019](../reports/2026-12-13-stage-5e-upstream-scope-review.md)，批准书面限定 Stage 5E 验收范围。普通异步工具可以跨撤权使用已解析策略，持久运行时可以接收下一条程序。这个缺口影响执行授权，不妨碍定义如何保存授权、判断成员身份或报告未生效状态。[5D 义务表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)允许限定设计范围。

## 决策

1. 保留 11 项架构义务和完整产品目标。按[分期清单](../plans/active/2026-12-13-stage-5e-scope.md)的真实依赖分别申请验收、冻结和后续阶段。跨范围共享的授权、失败关闭和保护责任随消费路径进入，不得用拆分转移责任。
2. VOR-03 选 A。沿用 [0058](./ADR-0058-single-artifact-dual-activation.md)、[0059](./ADR-0059-three-state-stored-and-effective-grants.md) 和 [0072](./ADR-0072-native-capability-allowlist.md)。两模式完整保留三态数据操作，Native 依靠原生实际消费时可失效的增量，按可证范围执行。Enhanced 可独立提供等价的自有执行路径，保留完整执行目标。两者不互相借证。
3. VOR-01 沿用 [0078](./ADR-0078-locked-execution-reservation.md) 的 R1 和 [V1 证据](../reports/2026-12-13-stage-5e-reservation-validation.md)，不再重复锁验证。按文件、进程、PTY、PTC 分别决定可行性。保留 [0077](./ADR-0077-local-execution-boundaries.md) 的 03B 会话切换规则。文件覆盖另见 [0080](./ADR-0080-equivalent-file-entry-replacement.md)。

## 备选方案

等待所有上游入口会搁置不产生附加写权限的工作。B 的局部冷启动仍是待验证后备，不能独立封闭意外失权，未获启用。C 会损失默认模式中的跨仓写入，未批准。按能力暂拒不得转为永久删除。

## 后果

同一 Stored Grant 可以有不同的本端实效，界面须能解释不支持的操作。任何已承诺保护仍须持续执行。分期不创建第二个授权源，不新增支持版本，不授予冻结、5F、6、实施或发布权限。

## 相关文档

[目标合同](../target/contracts/behavior-v1.md) · [执行依赖](../plans/active/2026-12-13-stage-5e-scope.md) · [设计义务](../plans/active/2026-12-12-stage-5e-obligations.md)
