---
schema: 1
id: ADR-0083
type: adr
status: accepted
lang: zh
date: 2026-12-14
amends: ["ADR-0065","ADR-0066","ADR-0070","ADR-0076"]
---

# ADR-0083 本 Host 保护的生效、退役与强制撤除

## 背景

维护者在 RB-025 正式批准 [RB-024 的 LC-1 至 LC-4](../reports/2026-12-14-stage-5e-protection-lifecycle-align.md#集中-align)。[EXP-03B](../reports/2026-12-14-stage-5e-vor-03-final-poc.md) 的异常撤除样本中，请求退出后守卫已不再拒绝。它否定了通过退出请求保持守卫的假设。没有观察到新的工具调用，也没有证明所有执行控制已经消失。

## 决策

1. LC-1、LC-2 细化 [0076 A1](./ADR-0076-host-relative-security.md) 对 [0065](./ADR-0065-composition-health-gate.md) §3、7 及 [0070](./ADR-0070-runtime-state-orthogonality-and-ready.md) §3–6 的解释。明确结束本端保护与更改偏好分离。更新、部分装配、异常卸载中仍受控的入口继续履约，状态按实际覆盖产生。
2. LC-3 仅改变 L2 在宿主不可阻止地撤走相关全部执行控制后的终点。维护者明确接受此后该 Host 的独立原生 Full 可能写入共享登记仍为只读的目录。其他 Host 的有效保护保持。受管转交、主动撤守、插件增权及已发生的空窗均不能引用这项例外。
3. LC-4 细化 0076 B1、D1 对 [0066](./ADR-0066-mixed-enforcement-hosts.md) §2、6–7 的解释。停止承诺与风险登记清退分别判定。L1、L3、[0081](./ADR-0081-admission-based-revocation.md) 的准入快照、Native 与 Enhanced 的职责仍有效。完整行为唯一归 [TGT-LIFECYCLE](../target/contracts/behavior-v1.md#tgt-lifecycle)。

## 备选方案

永久守卫或所有宿主一律先提供局部退役接口，会把插件彻底缺席后的独立原生行为纳入承诺。反之，见到注销、配置变化或断连就视为用户同意，会使仍可控制的故障路径放弃拒绝。两者均不采用。

## 后果

只对具体必需入口保留依赖。可控期间无法履约时先在真实调用前核验或推迟该变化，仍不可行才要求该域解绑前停接。原生下限无法保持须阻止不安全替换。可复用增量无法失效则须解决实际消费点。任一必需路径确有此缺口都须重新阻塞并裁决，不能改为可选项。原实验失败和运行认证门槛完整保留。

## 相关文档

[威胁模型](./ADR-0060-profile-identity-and-workspace-membership.md) · [组合与控制点](../target/architecture/activation-v1.md) · [VOR-03](../plans/active/2026-12-12-stage-5e-obligations.md)
