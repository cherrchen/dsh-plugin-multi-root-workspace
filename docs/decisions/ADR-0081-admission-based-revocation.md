---
schema: 1
id: ADR-0081
type: adr
status: accepted
lang: zh
date: 2026-12-14
amended_by: ["ADR-0082"]
supersedes: ["ADR-0078"]
amends: ["ADR-0061","ADR-0068","ADR-0076","ADR-0077","ADR-0079"]
---

# ADR-0081 恢复按操作准入撤权与原生能力边界

## 背景

维护者在 RB-021 正式批准恢复 [0024](./ADR-0024-registry-operation-admission.md) 与 [0025](./ADR-0025-shared-registry-authority.md) 的撤权合同，明确 Native 仅承担宿主可靠提供的能力。原方案将已准入调用的后续效果与另一调用复用旧权一起处理，要求在文件发布、进程创建和终端写端重新排序。前者属于已接受的在途语义，后者才影响新准入。

## 决策

1. 按 [TGT-AUTHORITY / CD-A09](../target/contracts/behavior-v1.md#tgt-authority) 恢复准入即开始。修订 0068 §2–7、9、0076 C1、0077 01A 和 0079 §3。用原调用的准入顺序判断在途效果，恢复既有进程及 PTY 快照。保留 COMMIT、失权停新增、接管恢复确认、确定性正反验证及不自动终止。0061 §3、6、9 的单写 Lease、代际和拒绝边界按此解释。
2. 整体替代 [0078](./ADR-0078-locked-execution-reservation.md)。按原 Host 操作帧和 Owner 队列即可表达该顺序，执行锁、保留槽、跨死亡特许和逐步骤移交不再是设计要求。与该选择无关的 03B、[0080](./ADR-0080-equivalent-file-entry-replacement.md) 和原生错误保持有效。
3. 修订 0079 §2 的 A。保留两模式完整三态数据、原生 Provider、按项可证的 Native 附加写和 Enhanced 完整目标。A 的来源及失效义务以独立新准入为界。具体上游接口按缺口决定。不得以未支持为由让插件增权或放弃已经生效的限制。分期与最终分母不变。

## 备选方案

保留单槽会把接管绑定到执行者暂停，却不能阻止独立调用使用复制的策略。全面代执会改变同步句柄及资源归属。仅注销 Session 登记无法约束已复制策略的新用途。三者均不作为通用方案。

## 后果

撤权回执之后仍可出现原操作的效果。旧终端可继续按原权限运行命令，需结束或重建才能回收。单独提交的 PTC 程序仍有新的公开调用入口。禁止把整个 turn 或缓存当作准入单位。18A 保留，18B 放宽仅进入裁决包。该决定不改变现行实现或证明任何平台已支持。

## 相关文档

[复判与证据](../reports/2026-12-14-stage-5e-reconciliation.md) · [集中 ALIGN](../reports/2026-12-14-stage-5e-align.md) · [执行矩阵](../plans/active/2026-12-13-stage-5e-scope.md)
