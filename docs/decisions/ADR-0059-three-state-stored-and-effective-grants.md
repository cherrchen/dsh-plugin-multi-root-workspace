---
schema: 1
id: ADR-0059
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0013","ADR-0017"]
amended_by: ["ADR-0072"]
---

# ADR-0059：统一三态 Stored Grant 与双模式 Effective Grant

状态说明：Accepted（Stage 5D 维护者授权，2026-12-12；ALIGN 原文见 Stage 5C.2 Final Closure 计划的 2026-12-12 记录）。本决定修订 ADR-0013 的两档继承语义与 ADR-0017 的三态执行语义，使其在双激活模式下有一致定义。

## 背景

ADR-0017 规定附加根三态（`inherit` / `read-only` / `read-write`）与跨 `SandboxMode` 的一致执行：显式只读不得被 Full-access 绕过，显式读写在只读会话下仍可写。该语义依赖插件自己拥有的 fs fence 与 sandbox 方言拼装，因此只在 Provider 被替换时完整成立。

双模式引入后，Native 保留上游 Provider：上游内核沙箱无法表达「只读 standing session + 固定可写根」，也无法表达「Full-access 下显式只读」。若沿用同一执行承诺，就会出现「文档说拒绝、实际放行」的静默放宽。

维护者批准的统一模型是：Registry 只存三态；Enhanced 保留完整三态语义；Native 在运行时把 `inherit` 映射为 `read-write`，显式 `read-only` 不得扩大；模式切换只改变 Effective Grant，不修改 Stored Grant。

## 决策

1. **Stored Grant 只有三态。** Registry 的每条根记录恰好是 `inherit` / `read-only` / `read-write` 之一；不存在第四态、模式专属字段或第二份授权表。
2. **Enhanced 保持完整三态语义。** `read-only` 根在读写会话中仍拒写；`read-write` 根在只读会话中仍可写；`inherit` 跟随会话模式；Full-access 下显式只读与工具封顶仍生效。
3. **Native 的 inherit 运行时映射为 read-write。** 映射只发生在 Effective 层，仍受上游 Sandbox、Tool Capability、受保护路径与会话模式约束；不因映射而取消上游沙箱。
4. **显式 read-only 永不扩大。** 任何模式、任何 Host、任何提权以外的路径都不得把 `read-only` 变成可写；`drwx`/ACL/方言拼装失败时 fail closed。
5. **模式切换只改 Effective Grant。** 切到 Native 或 Enhanced 不重写 Stored Grant、不产生新 revision 语义的授权变更、不触发迁移；用户看到的是同一份 Stored Grant 在不同模式下的有效投影。
6. **旧 Registry 无损迁移。** `recordedPath` → `inherit`、`readOnlyRecordedPath` → `read-only`、`readWriteRecordedPath` → `read-write`；迁移幂等，不同 source 冲突以 `legacy-conflict` fail closed，中断后保留 pending marker 直到重试完成。
7. **保留全部既有执行合同。** 逐根逐工具封顶、`protectedHome`、单次 `allowed-once` 提权、嵌套 dispatch 只收窄、工具身份来自真实 dispatch 而非模型参数、Registry 失权时只允许主根回退——这些不因双模式或存储迁移而降低。
8. **不可等价实施的合同必须显式拒绝。** Native 必须返回可归因错误并指明所需模式；拒绝集合是一份可执行清单（合同增量 CD-AM-02 与验证义务），不是注释性说明。
9. **本决定不改变 Workspace 成员语义。** 成员资格仍是（存储介质, 主根词法拼写）的投影（INV-LOCAL-011）；独立 Workspace ID 是另一个待批问题（[ADR-0067](./ADR-0067-workspace-identity-extension.md)）。

## 备选方案

- **Registry 按模式存两份 grant（stored-native / stored-enhanced）。** 会产生两份授权真源与模式切换时的合并冲突，直接违反单一真源。拒绝。
- **Native 直接拒绝 inherit 根。** 会让默认模式下的既有用户记录全部不可用，破坏无损迁移与「空根等同未装」的可用性目标。拒绝。
- **Native 把 read-only 也映射为可写以简化实现。** 静默扩权，违反 NFR-002 与安全红线。拒绝。
- **按 Host 分别定义三态。** 会让同一 Profile 在不同 Host 上出现不同授权语义，且无法审计。拒绝。
- **迁移时把 inherit 固化为 read-write。** 会把运行时映射写死成存储事实，模式切换后不可逆。拒绝。

## 后果

- 同一份 Registry 在两种模式下都可读，模式切换不需要数据迁移；代价是 Native 下 `inherit` 的语义比 Enhanced 宽，必须以状态面与文档明示。
- 需要一份「Native 拒绝清单」与对应负路径测试；拒绝必须可区分于普通权限拒绝（`native-contract-unsupported` 与 `FS_SANDBOX_DENIED` 不是同一类信号）。
- 迁移逻辑成为授权路径的一部分：迁移失败必须 fail closed，不能以「读不到旧记录」为由放行。
- 证据面扩大：三态 × 模式 × 工具 × 平台的矩阵义务进入验证义务登记表，不能只以 macOS 单点通过代表全平台。

## 相关文档

- [ADR-0013](./ADR-0013-per-root-and-per-tool-access.md)、[ADR-0017](./ADR-0017-three-state-root-access-and-sandbox-modes.md)：被本决定修订的访问级别与执行一致性。
- [ADR-0027](./ADR-0027-revive-target-and-protected-paths.md)：授予目标与受保护路径。
- [ADR-0036](./ADR-0036-approved-escalation-override.md)：单次 Full-access 提权的边界。
- [本地授权合同](../contracts/local-authorization.md)：INV-LOCAL-001–006 的当前不变量。
- [根注册表合同](../contracts/root-registry.md)：INV-REG-004 的访问级别编码。
