---
schema: 1
id: ADR-0076
type: adr
status: accepted
lang: zh
date: 2026-12-13
amends: ["ADR-0065","ADR-0066","ADR-0068","ADR-0069","ADR-0070","ADR-0072"]
amended_by: ["ADR-0077","ADR-0078","ADR-0080","ADR-0081","ADR-0082","ADR-0083"]
---

# ADR-0076 相对于宿主权限的插件安全责任

## 背景

维护者于 2026-12-13 正式采纳[集中决策包](../reports/2026-12-13-stage-5e-security-align.md)的 A1、B1、C1、D1、E1 及所列前提、限制和残余风险，见 [RB-014](../plans/active/2026-12-12-stage-5e-design.md)。[复核](../reports/2026-12-13-stage-5e-security-contract-proportionality.md)区分原生已有权限、插件增量与已声明的保护。此前从管理行 PENDING 推导的全启动隔离，以及从一次祖先移动推导的全局拓扑保证，都超出外置工作区插件的责任。

## 决策

接受 Host-relative Security Model，继承 [D04](./ADR-0060-profile-identity-and-workspace-membership.md) 正常同 UID Host 假设。防止 Agent 越权、误操作、授权泄漏及合理竞态，不对抗任意恶意同 UID 本地程序。L1 不产生未授权增量、L2 兑现生效限制是强制责任。L3 保持原生安全边界、工具行为和兼容性。L4 额外强化按产品必要性单独决定。

| 裁决 | 局部修订与保留理由 |
| --- | --- |
| A1 | [0065](./ADR-0065-composition-health-gate.md) §3、7 与 [0070](./ADR-0070-runtime-state-orthogonality-and-ready.md) §3–6 的受管范围从插件贡献和实际承诺判断。干净 Native 未生效时存在明确的只读保护缺口。Enhanced 替换一旦可达即承担原生下限，异常组合与已生效保护不得借此免责 |
| B1、D1 | [0066](./ADR-0066-mixed-enforcement-hosts.md) §2、6–7 的相关实例按持有、使用或承诺登记，包含仅实施只读者。依消费路径选最小屏障。保留唯一授权、按端准入及接管后的新确认。安全退役只结束本实例责任 |
| C1 | [0068](./ADR-0068-revocation-and-in-flight-timing.md) §3–7 的开始点允许逐接口证明可信有界移交。COMMIT、失权、启动快照与独立输入重验仍有效。RB-006 的局部代执只是候选 |
| E1 | [0069](./ADR-0069-physical-identity-and-remount.md) §8 的并发验证排除已接受的独立外部移动情形，保留 §1–7。[0072](./ADR-0072-native-capability-allowlist.md) §1–4、8–10 依实际生效范围和平台、操作分项判定。缺证拒绝不能改变必需能力分类 |

## 备选方案

拒绝 A2 对未激活实例的普遍预先隔离、B2 放弃只读保护、C2 对全部接口固定内核时刻、D2 对同一受序入口重复索取逐端证明及 E2 将全部变体集中前置。它们分别扩大宿主管辖、损失用例或增加未解决实际反例的成本。保留在具体接口无法证明可信移交时使用更晚的可证开始点。

## 后果

启动前的原生进程可能存续，在途效果可能晚于撤权，未能封闭的受管路径可能阻止相关变更。具体义务由[目标合同](../target/contracts/behavior-v1.md)拥有。该决定授权修订合同和简化设计，不提升任何认证、冻结或发布状态。

## 相关文档

[Delta 追踪](../plans/active/2026-12-12-stage-5e-trace.md)与[分阶段义务](../plans/active/2026-12-12-stage-5e-obligations.md)。
