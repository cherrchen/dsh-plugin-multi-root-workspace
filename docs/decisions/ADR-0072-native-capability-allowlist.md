---
schema: 1
id: ADR-0072
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0058","ADR-0059"]
amended_by: ["ADR-0075","ADR-0076"]
---

# ADR-0072：Native 能力 Allowlist、默认拒绝与最小必要拒绝范围

状态说明：Accepted（Stage 5D ALIGN OD-06，2026-12-12；维护者采纳「修正后的 G1：Verified Capability Allowlist + Default Denial + Minimum Necessary Denial Scope」）。本决定把「负面拒绝清单」改为「正向能力矩阵 + 默认拒绝」，并限定拒绝的作用范围。

## 背景

ADR-0059 已批准：Native 无法等价实施的合同必须显式拒绝，拒绝集合是一份可执行清单。但负面清单无法穷尽：新工具、新平台、新上游版本都可能引入未列出的组合。Stage 5C.2 只证了两项负路径（只读会话中的固定读写根、Full-access 下显式只读），清单完备性未证明；同时，拒绝粒度若过大，会把无关功能一并禁用。

维护者要求：用正向 allowlist 表达 Native 能做什么；未知一律拒绝；拒绝范围最小化；拒绝可解释；不通过改写用户授权来规避能力不足。

## 决策

1. **正向能力矩阵。** 建立统一的 Enforcement Capability Matrix，状态为 `SUPPORTED` / `CONDITIONAL` / `UNSUPPORTED` / `UNVERIFIED`；不以无法穷尽的负面清单作为唯一依据。
2. **Native 只开放已证明的能力。** 仅当某能力被证明能等价实施相应安全合同时才开放；`CONDITIONAL` 必须在实际操作时验证前置条件；未知或无法证明（`UNVERIFIED`）默认拒绝。
3. **已知不支持至少包括。** 只读 Session 中的固定读写根；Full-access 下无法实施的负授权；无法证明工具身份或目标约束的逐根逐工具限制；无法可靠保护 `protectedHome` 的组合。
4. **最小必要拒绝范围。** 优先限制具体操作、Root 或 Tool；仅在无法证明更小范围足够安全时才扩大到 Session 或 Host。不得禁用无关合法功能。
5. **保留 Stored Grant。** 不通过删除、降权或改写用户授权来规避 Native 能力不足；能力不足只影响 Effective 执行。
6. **结构化拒绝。** 返回原因、受影响合同、缺失能力与解决建议；只有 Enhanced 确实支持该能力时才返回 `requiredMode=enhanced`，不把所有问题笼统归因于模式不足。
7. **禁止近似。** 不允许 best-effort 授权、近似安全实施、警告后放宽或自动切换 Enhanced。
8. **保持原生行为。** Native 正常支持的功能与空根场景保持原生行为，并遵循 ADR-0066/0068/0070 的 Host 能力准入、失权与运行健康合同。
9. **矩阵唯一 owner 与重新认证。** 能力矩阵有唯一文档 owner；后续 DSH 版本与平台必须重新认证，不自动继承旧能力证明。
10. **分期。** Stage 5D 固定合同原则；Stage 5E 设计矩阵、拒绝传播与 Adapter 接口；Stage 6 完成真实工具正负路径与跨平台验收。

## 备选方案

- **负面清单（原 G1 草案）。** 无法穷尽，新增能力默认落入「未列即近似执行」的风险。拒绝。
- **最小清单（G2）。** 未列合同可能被静默近似执行。拒绝。
- **逐能力运行时探测（G3）。** 上游可观测性不足，探测结果可能与实际执行不一致。拒绝。
- **近似执行 + 警告（G4）。** 静默放宽安全边界。拒绝。
- **拒绝时降权或删除 Stored Grant。** 把能力问题变成授权变更，用户难以理解且不可逆。拒绝。
- **把所有拒绝都标为 `requiredMode=enhanced`。** 会误导用户以为开启 Enhanced 就能解决平台/版本问题。拒绝。

## 后果

- 能力矩阵成为 Native 行为的规范来源，需要与平台、版本、工具绑定并持续认证。
- `UNVERIFIED` 默认拒绝意味着新能力上线前必须有证据，开发流程更严格。
- 拒绝粒度细化会增加实现复杂度（按操作/Root/Tool 判定），但避免误伤。
- 结构化拒绝需要稳定的错误码与 UI 呈现约定。
- Stage 5E 需要定义矩阵结构、条件验证与拒绝传播；Stage 6 完成真实路径。

## 相关文档

- [ADR-0058](./ADR-0058-single-artifact-dual-activation.md)：Native 显式拒绝。
- [ADR-0059](./ADR-0059-three-state-stored-and-effective-grants.md)：不可等价实施合同的拒绝义务。
- [ADR-0066](./ADR-0066-mixed-enforcement-hosts.md)：Host 能力准入。
- [ADR-0070](./ADR-0070-runtime-state-orthogonality-and-ready.md)：能力集与 Ready。
- [本地授权合同](../contracts/local-authorization.md)：INV-LOCAL-003/006。
- [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)：VOR-23、VOR-25。
