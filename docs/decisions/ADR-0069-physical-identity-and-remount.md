---
schema: 1
id: ADR-0069
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0027","ADR-0067"]
amended_by: ["ADR-0076","ADR-0082"]
---

# ADR-0069：Canonical Path + Verified Physical Identity

状态说明：Accepted（Stage 5D ALIGN OD-04，2026-12-12；维护者采纳「修正后的 E1」）。物理身份只用于授权目标校验，不用于 Workspace 自动归组或迁移；重挂载的可信复原是「只读重校验」，不是重新授权。

## 背景

INV-LOCAL-001 要求每次解析都重新校验当前 canonical 路径等于登记时的授予目标，不等即 `redirected` 并撤销授予。该判定只看路径拼写与目录解析结果，不看物理介质身份。Stage 5C.2 实测到两个后果：

- macOS 上 external volume 重挂载会改变 `dev`（设备号），触发 `*-replaced` 假阳性；PoC 用 `/tmp` 规避，产品处置未定。
- Windows reparse point、case-only rename 与卷序列号语义未验证（IP-02-08 = NOT_RUN）。

安全红线要求：不得为了消除误判而自动重新授权。但「卷暂时卸载又重新出现」与「目标被替换」必须区分：前者应恢复原授权，后者必须撤销。

## 决策

1. **Workspace 身份规则不变。** 物理身份仅用于授权目标校验，不作为 Workspace 自动归组、合并或迁移依据（WorkspaceKey 见 ADR-0067）。
2. **登记时记录路径与稳定物理身份。** canonical 路径 + 平台可可信获得的稳定物理身份；不得只依赖卷名称、临时设备号或路径字符串证明对象一致。
3. **暂不可用只停 Effective。** 卷卸载、目录暂时缺失或身份无法验证时，保留 Stored Grant，停止对应 Effective Grant。
4. **可信重现恢复原授权。** 目标重新出现且能可信证明 canonical 路径与原授权物理身份一致、原授权未撤销时，允许通过只读重校验恢复原有 Effective Grant。这不是重新授权，不修改登记目标、不产生新 grant。
5. **不一致或不可证明即 fail closed。** 路径改变、物理身份不一致或无法可信证明对象一致 → `redirected`/拒绝；不得自动更新授权身份来消除误判。
6. **实质变化需显式 re-grant。** 目标被替换属实质变化，必须由用户显式 re-grant；Profile 物理身份变化走独立 rebind 合同；确认凭证绑定具体操作计划（ADR-0062）。
7. **历史记录不得假装已验证。** 纯路径旧记录不得被静默宣称具有已验证物理身份；首次身份补录与迁移可信性策略必须单独定义并留痕。
8. **平台义务保留。** 路径重解析、物理身份复用、TOCTOU、macOS 重挂载、Linux mount namespace、Windows reparse/case 都要有独立正负路径（VOR-06/07/18）。

## 备选方案

- **纯路径判定（原 E2）。** 重挂载假阳性继续，且「同路径换介质」会被误判为同一目标。拒绝。
- **物理身份 + 重挂载自动恢复为重新授权（原 E3）。** 无法区分重挂载与替换，违反安全红线。拒绝；本决定只允许「只读重校验复原」。
- **仅设备/卷标识（原 E4）。** 同卷内目录替换仍会通过，等于放宽 INV-LOCAL-001。拒绝。
- **用卷名称或临时设备号作身份。** 不稳定、可被替换，不能证明对象一致。拒绝。
- **旧记录自动标记为「已验证物理身份」。** 制造未经验证的安全声明。拒绝。

## 后果

- 需要为每个平台实现身份采集与可信性判据；无法提供的平台必须标为不可用，而不是近似成立。
- 旧记录需要一次身份补录；补录失败按 fail closed 处理，并保留可审计痕迹。
- 「卷卸载再出现」不再误判为替换，但真实替换仍需显式恢复；这是刻意的安全取舍。
- 状态面需要区分 `missing`（保留 Stored、停 Effective）与 `redirected`（目标变化）。
- Stage 5E 需要定义 Identity Provider、字段、可信性判据与状态转换。

## 相关文档

- [ADR-0027](./ADR-0027-revive-target-and-protected-paths.md)：被本决定补全的授权目标与 revive 语义。
- [ADR-0067](./ADR-0067-workspace-identity-extension.md)：WorkspaceKey 与成员/授权隔离。
- [ADR-0062](./ADR-0062-plan-bound-confirmation-capability.md)：显式 re-grant 的确认凭证。
- [本地授权合同](../contracts/local-authorization.md)：INV-LOCAL-001。
- [根注册表合同](../contracts/root-registry.md)：INV-REG-005。
- [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)：VOR-06/07/18。
