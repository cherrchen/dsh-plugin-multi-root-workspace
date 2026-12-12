---
schema: 1
id: ADR-0075
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0070","ADR-0072"]
---

# ADR-0075：机器可读能力注册表与证据支撑认证

状态说明：Accepted（Stage 5D ALIGN OD-10，2026-12-12；维护者采纳「强化后的 J1：Machine-readable Capability Registry + Evidence-backed Certification」）。本决定把 ADR-0070/0072 的能力集与 allowlist 变成可认证、可门禁的注册表。

## 背景

ADR-0072 固定了四值能力矩阵（`SUPPORTED` / `CONDITIONAL` / `UNSUPPORTED` / `UNVERIFIED`）与默认拒绝；ADR-0070 要求 Capability Set 与 Ready 正交。但矩阵的粒度、声明绑定什么身份、如何防止跨平台推断、门禁检查什么，仍未定义。当前平台证据集中在 macOS，多数格 `UNVERIFIED`；文档矩阵与代码声明之间没有一致性检查。

## 决策

1. **唯一 owner 的机器可读注册表。** 能力矩阵以机器可读形式维护，保留四值合同；人类可读矩阵与发布支持声明由同一事实源生成或经一致性校验，不维护多套真源。
2. **声明必须绑定身份。** 至少覆盖 Effective Mode、Host、Platform、Capability，并绑定适用的 DSH/Host 版本、Architecture、制品身份与证据 ID。
3. **分层表达，避免笛卡尔膨胀。** 认证环境、能力声明与具体操作准入条件分开表达；允许公共规则 + 显式差异覆盖；禁止未经证明的跨平台、跨 Host 或跨版本继承。
4. **四值的判据。** `SUPPORTED` 需充分且适用的证据；`CONDITIONAL` 必须定义可验证前置与不满足时的拒绝；`UNSUPPORTED` 需明确依据；缺失声明或证据不足默认 `UNVERIFIED`。
5. **矩阵不是授权。** 静态认证矩阵、Host 实际运行能力、实时操作授权三者分离；`SUPPORTED` 不等于操作已获授权。
6. **运行时只能收窄。** 实际能力可按 Provider Composition、Authority 状态与环境收窄，但不得扩大已认证能力或提升认证状态。
7. **六类门禁。** Schema、Completeness、Evidence、Condition、Consistency、Regression；证据校验必须验证结论与适用范围，不能只检查文件存在。
8. **证据分平台。** 区分平台无关与平台专属证据；安全关键平台行为必须有真实目标平台执行证据，不得以 mock 或其他平台替代。
9. **变更触发影响分析。** 版本、制品或实现变化时做能力影响分析，对受影响能力重新认证；可复用能证明未受影响且身份可追溯的证据，不要求无条件全量重跑。
10. **分期。** Stage 5D 固化治理合同；Stage 5E 定 Registry Schema、规则解析与运行时接口；Stage 5F 定证据合同与 CI 门禁；Stage 6 实施与真实认证。

## 备选方案

- **文档散文矩阵（J2）。** 易漂移、无法门禁、无法阻止跨平台推断。拒绝。
- **仅按发布版本给总表（J3）。** 无法表达单能力在某 Host 被拒绝。拒绝。
- **运行时自检矩阵（J4）。** 探测可能产生副作用，且不能作为发布声明与审计依据。拒绝。
- **用同一张全笛卡尔积表表达所有组合。** 组合爆炸且大量空格无意义。拒绝。
- **只检查证据文件存在。** 会把「有报告」误当「结论适用」。拒绝。
- **能力变化时无条件全量重跑。** 成本过高；本决定允许可追溯的未受影响证据复用。拒绝。

## 后果

- 需要 Capability Registry 的 Schema、规则解析与生成链路；文档与发布声明受生成/校验约束。
- CI 增加六类门禁与证据结论校验，实施成本上升。
- `UNVERIFIED` 默认拒绝意味着新平台/新能力上线前必须有真实证据。
- 版本变更需要影响分析，发布流程增加一步，但避免无意义重跑。
- Stage 5E/5F 需要产出 Schema、证据合同与门禁实现。

## 相关文档

- [ADR-0070](./ADR-0070-runtime-state-orthogonality-and-ready.md)：能力集与 Ready。
- [ADR-0072](./ADR-0072-native-capability-allowlist.md)：四值矩阵与默认拒绝。
- [ADR-0074](./ADR-0074-tui-first-class-and-artifact-certification.md)：TUI 制品级认证。
- [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)：VOR-25。
