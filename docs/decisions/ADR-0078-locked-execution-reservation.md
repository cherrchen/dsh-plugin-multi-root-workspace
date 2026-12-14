---
schema: 1
id: ADR-0078
type: adr
status: superseded
superseded_by: ["ADR-0081"]
lang: zh
date: 2026-12-13
amends: ["ADR-0061","ADR-0068","ADR-0076","ADR-0077"]
amended_by: ["ADR-0080"]
---

# ADR-0078 每个 Store 的单步执行保留权

## 背景

维护者确认 [RB-017 的 R1](../reports/2026-12-13-stage-5e-bounded-closure-align.md)。原 Host 可在最后一次核验后暂停，Registry Owner 的意外死亡不受 Host 本地顺序器控制。选择 F2，接受必要的接管等待，保留实际执行者与 DSH 接口，限制可能跨越死亡的工作量。

## 决策

1. 局部修订 [0061 §3、6、9](./ADR-0061-sqlite-authority-and-fencing.md)、[0068 §3、7](./ADR-0068-revocation-and-in-flight-timing.md)、[0076 C1](./ADR-0076-host-relative-security.md) 与 [0077 01A](./ADR-0077-local-execution-boundaries.md)。单一 Registry 写权威不变。另允许在任 Owner 为连续独占同一 Store 执行锁的原 Host 绑定一次固定有界步骤。每 Store 跨所有 Host 至多一槽，含 Owner 自用端。无派生、转让、续领或重放。
2. 唯一新增例外为有效绑定已完成，Owner 随后意外死亡，原 Host 未观察到断连或其他失效，且仍在原锁和原代内。仅该步可开始至多一次，包含生前已完整交给原通道、死亡后才收到的绑定答复。绑定、ALLOW、消费标记及普通入队均不等于开始。已知断连、失效或取消即废弃尚未开始的工作。
3. 主动撤权 COMMIT 与新代提交均不得被旧步骤越过。不能靠超时、通知、缓存、ACK 或删除锁推进。主动退位先排空。结果未知不重放。保留权只到本步已真实移交且无独立待启动能力，或可证作废。不得覆盖进程寿命、长期 PTY 会话或后续输入。
4. 要求评估正常竞争，提供可辨认的等待状态、影响范围与安全退出、恢复路径。保持普通撤权不终止既有进程。03B 不变。R2 暂缓，继续执行 18B-2，待其他阻塞解决后再审产品必要性。

## 备选方案

末次查活与计时不能排除暂停，跨 Host 通用代执增加句柄和终端归属成本。保留原 Host，仅在需要协调的具体开始点引入单槽。能直接证明严格排序的路径沿用原机制。

## 后果

接管等待可能无上限，锁内暂停也可能推迟关联撤权并使同 Store 其他保留请求遇忙。需把准备和等待结果移至锁外。实际链路中断与本地观察之间仍有这一固定步骤的风险。意外死亡不产生新的准入权。单槽无法收回逃逸的策略副本，也不证明异步接口的有界性或文件对象安全。

## 相关文档

- [CD-A09 行为合同](../target/contracts/behavior-v1.md)
- [执行协议](../target/architecture/execution-v1.md)
- [RB-018 验证与范围决策](../reports/2026-12-13-stage-5e-reservation-validation.md)
