---
schema: 1
id: ADR-0070
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0065"]
amended_by: ["ADR-0075","ADR-0076","ADR-0083"]
---

# ADR-0070：运行状态正交化与 Ready 语义

状态说明：Accepted（Stage 5D ALIGN OD-07，2026-12-12；维护者采纳「修正后的 D1：Composition Health Gate + Orthogonal Runtime State」）。本决定补全 ADR-0065 留下的「完整组合如何判定、状态面如何表达」问题；ADR-0065 正文不改。

## 背景

ADR-0065 已批准「完整、匹配、可信的 Provider 组合才允许宣称 Ready；混合或缺失进入明确失效状态」。但「完整」由哪些事实构成、状态面用什么词汇表达、Ready 与授权是什么关系，仍未定义。Stage 5C.2 的 SG-03 证明了 mixed/partial 判定层负路径与状态诚实，但真实工具级拒绝与恢复旅程未测；同时 PoC 用单一 activation status 混合表达多种运行事实，容易把「当前模式可运行」与「请求的模式尚未生效」混为一谈。

维护者要求：不用单一状态枚举表达全部运行事实；Pending Restart 可以与当前模式 Ready 同时成立；Ready 是运行健康事实，不是授权凭证。

## 决策

1. **五类事实分别维护。** Desired Mode、Effective Mode、Activation State、Runtime Health、Verified Capability Set 各自独立表达，不得压缩成一个枚举或一个指示灯。
2. **Profile 意图与 Host 事实分离。** Desired Mode 是 Profile 级意图；其余四类是 Host 级运行事实。Pending Restart 可以与「当前模式 Ready」同时成立。
3. **Native Ready 的条件。** 可信且受支持的原生 Provider 完整组合、合法运行态、兼容制品、实时 Authority、Native 必需能力齐备。
4. **Enhanced Ready 的条件。** 完整匹配的品牌 Provider 配对、相同且有效的 Activation Generation、兼容制品、实时 Authority、Enhanced 必需能力齐备。
5. **不完整组合不得宣称 Ready。** 混合、缺失、未知或身份不匹配 → `Invalid Composition`：停止授权拓宽、保留安全拒绝边界、不写 marker/grant。
6. **Authority 不可用即降级。** 不得继续宣称完整 Ready；进入安全降级或不可用状态，并遵循 ADR-0068 的失权时序。
7. **能力分三类。** `Mandatory` / `Optional` / `Operation-specific`：可选能力缺失不影响核心健康；任何具体操作仍须独立通过实时能力与授权准入。
8. **Ready 不是凭证。** Ready 只描述当前运行健康；状态变化立即失效。不得用缓存的 Ready 绕过操作准入。
9. **不在启动时做真实写入自检。** 生产启动不主动写入用户目录；真实工具正负路径、异常组合与恢复旅程进入强制验收（VOR-03/VOR-22）。
10. **不冻结实现形状。** 具体状态枚举、状态转换表与接口结构留待 Stage 5E 确定；本决定只固定「必须正交、必须可判定、必须不可绕过」。

## 备选方案

- **单一状态枚举。** 无法同时表达「当前模式 Ready」与「请求的模式待重启」，且容易把降级说成失败。拒绝。
- **仅 Provider 配对判定（D2）。** 会放过 Authority 不可用与能力缺失，Ready 可能虚报。拒绝。
- **按能力逐项 liveness（D3）。** 最精确，但探活可能产生副作用，状态面与实现成本高；能力集合仍须声明，只是不以此替代 Ready 判定。拒绝作为 Ready 的唯一依据。
- **启动时端到端自检（D4）。** 证据最强，但每次启动都要真实写入/探测，慢且污染用户目录。拒绝。
- **把 Ready 当授权凭证。** 会让一次健康检查变成长期放行依据。拒绝。

## 后果

- UI/状态面需要按五个维度展示，并解释「Pending Restart 但当前模式 Ready」这类组合。
- 能力需要分类维护（Mandatory/Optional/Operation-specific），与能力矩阵（CD-A07）共享 owner。
- Invalid Composition 成为独立可观测状态；恢复必须走显式冷启动或回到合法 Native 组合。
- Ready 的缓存必须带新鲜度校验；任何状态变化都要使旧 Ready 失效。
- Stage 5E 需要产出状态转换表；本决定不预置枚举值。

## 相关文档

- [ADR-0065](./ADR-0065-composition-health-gate.md)：被本决定补全的组合健康门禁。
- [ADR-0058](./ADR-0058-single-artifact-dual-activation.md)：双模式与五层状态。
- [ADR-0066](./ADR-0066-mixed-enforcement-hosts.md)：Host 能力准入。
- [ADR-0068](./ADR-0068-revocation-and-in-flight-timing.md)：Authority 不可用时的收紧。
- [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)：VOR-03、VOR-22、VOR-25。
