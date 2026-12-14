---
schema: 1
id: ADR-0082
type: adr
status: accepted
lang: zh
date: 2026-12-14
supersedes: ["ADR-0080"]
amends: ["ADR-0069","ADR-0076","ADR-0077","ADR-0081"]
---

# ADR-0082 普通文件按路径授权与合理重验

## 背景

维护者接受 RB-021，批准[集中裁决包](../reports/2026-12-14-stage-5e-align.md)的 P1、P2、P3，保留 P4 并明确其上限。[现行需求](../requirements/local-workspace.md)与 DSH 原生操作允许检查后发生文件并发。将根身份连续性扩展到每个普通叶，或要求在效果处证明整段窗口等价，都会阻断原有的按名操作，也无法单独解决插件引入的权限转移。

## 决策

1. P1 修订 [0069](./ADR-0069-physical-identity-and-remount.md) §8 经 [0076](./ADR-0076-host-relative-security.md) E1 细化后的文件部分。18A 完整保留。18B 对本地普通文件采用路径与操作授权，在可信检查点重验。权限时序仍依 [0081](./ADR-0081-admission-based-revocation.md)。
2. P2、P3 修订 [0077](./ADR-0077-local-execution-boundaries.md) 的 18B-2，整体替代 [0080](./ADR-0080-equivalent-file-entry-replacement.md) 及 0081 §2 对它的保留。按原生意图验收写、编辑、补丁、删除与移动。接受检查后同一路径普通内容或叶对象变化产生的原生结果，保留分步移动的删源前复核。无普遍叶身份、条件 inode 操作或跨端事务要求。
3. P4 保留原有操作专属保证和受管 Agent 越权防护。审查具体权限差异和可达控制点。既有检查到使用间隙不单独构成架构阻塞，不能用 P4 恢复全窗口原子性要求。适用范围、错误和停止条件唯一见 [CD-A11 文件效果](../target/contracts/extensions-v1.md#tgt-identity-的文件效果约束)。

## 备选方案

仅扩大整份覆盖的等价例外仍会把原生编辑和删除绑在对象条件上。仅凭早期解析放行会遗漏改派、暂存来源及两端变化。统一锁或新执行服务也不能约束独立的外部修改。选择复用原准入、路径检查和原生冲突机制。

## 后果

同期保存可能丢失，按名删除可能删掉已换入的普通文件，移动可能仅发布目的端。不得以重试消除冲突或隐瞒部分结果。变更保证的能力需重新分证。根、对象专属授权、远端、内部存储和其他域不获放宽。此项仅修订目标设计。

## 相关文档

[复判与后续](../reports/2026-12-14-stage-5e-path-and-composition-review.md) · [X03–08](../plans/active/2026-12-13-stage-5e-scope.md#执行依赖矩阵)
