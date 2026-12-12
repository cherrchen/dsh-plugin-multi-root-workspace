---
schema: 1
id: ADR-0071
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0058","ADR-0060","ADR-0064"]
---

# ADR-0071：Native-safe Migration 与显式兼容回滚

状态说明：Accepted（Stage 5D ALIGN OD-05，2026-12-12；维护者采纳「修正后的 F1：Native-safe Migration + Explicit Compatibility Rollback」）。本决定补全迁移默认模式、迁移期单一真源与回滚边界；ADR-0058/0060/0064 正文不改。

## 背景

旧版默认替换 Provider 行；新版 Native 为默认。迁移后的默认模式没有成文规则：如果沿用旧语义自动开启 Enhanced，会强制重启并扩大 Provider 替换面；如果一律 Native，则部分旧授权（如只读会话中的固定读写根）在 Native 无法等价实施。回滚承诺此前只有「schema 兼容」一句，未定义兼容维度，也未禁止复活已撤销授权。

Stage 5C.2 证明三态无损迁移与升级保留 Store/grant，但没有跑「旧 Host 写新数据再升级」的完整旅程，schema 兼容回滚也只部分验证。

## 决策

1. **默认 Native，不阻塞。** 全新安装与尚无模式偏好的旧版迁移用户默认 Native；不强制开启 Enhanced，不阻塞 Host 启动。
2. **已有选择不被覆盖。** 升级保留用户既有的显式 Desired Mode；Native 默认值不得覆盖。Enhanced 的 Effective Mode 必须重新满足合法激活与组合健康门禁（ADR-0058/0065/0070）。
3. **迁移无损且单一真源。** 旧 Registry 迁移保留三态 Stored Grant、Workspace 归属与授权限制；迁移期间不得出现两个有效授权真源。
4. **迁移后做 Native 兼容性检查。** 无法在 Native 等价实施的授权必须显式拒绝（`native-contract-unsupported` + `requiredMode`），不得为兼容默认模式而放宽限制。
5. **一次性非阻塞通知 + 可持续查询。** 提供迁移通知、受影响能力说明与 Enhanced 入口；不兼容状态必须可随时查询，不能因用户关闭通知而消失。
6. **旧 JSON 只是只读迁移资产。** 不双写、不双读、不作为自动 fallback；旧 Writer 与新 Authority 不得同时生效。
7. **自动回滚要求四维兼容。** 仅当 Storage Schema、Authorization Semantics、Authority Protocol、Activation Contract 全部兼容时才允许自动回滚。
8. **不承诺回退到旧 JSON 版本。** 此类回滚需要独立、显式确认且经过安全验证的反向迁移；绝不得复活已撤销授权或恢复过期授权快照。
9. **强制验收。** 真实旧版 Host → 新版迁移 → 授权变更 → 兼容回滚，以及不兼容回滚被拒绝，均须验证（VOR-14/VOR-24）。

## 备选方案

- **旧 Provider 替换用户默认 Enhanced（F2）。** 保留原语义，但强制重启、与 Native 默认方向冲突，且“谁是旧用户”难以可靠判定。拒绝。
- **迁移时询问模式（F3）。** 无法保证每个 Host 都有询问入口，可能阻塞启动。拒绝。
- **全部默认 Enhanced（F4）。** 对所有用户强制重启与 Provider 替换，最大化 HMR 冲突面。拒绝。
- **自动 fallback 到旧 JSON。** 制造双真源与旧 Writer 复活窗口。拒绝。
- **回滚到任意旧版本。** 会让新数据被旧代码误读或丢弃。拒绝。
- **迁移时把不兼容授权静默降级为可实施形态。** 等于放宽安全限制。拒绝。

## 后果

- 迁移后部分旧授权会在 Native 下被显式拒绝，用户必须选择开启 Enhanced 或调整访问级别；这是刻意取舍。
- 需要可查询的「迁移不兼容」状态与一次性通知，且通知关闭后状态仍可见。
- 回滚矩阵从一维（schema）变成四维，需要版本兼容判据与拒绝路径。
- 旧 JSON 的生命周期结束：只读、可审计、不参与运行。
- Stage 5E/5F 需要定义迁移状态机、备份/恢复与兼容判据。

## 相关文档

- [ADR-0058](./ADR-0058-single-artifact-dual-activation.md)：Native 默认与激活。
- [ADR-0060](./ADR-0060-profile-identity-and-workspace-membership.md)：迁移与身份。
- [ADR-0064](./ADR-0064-dual-complete-artifacts-and-version-certification.md)：升级、回滚与版本认证。
- [ADR-0070](./ADR-0070-runtime-state-orthogonality-and-ready.md)：迁移后 Enhanced 必须重新满足 Ready。
- [本地授权合同](../contracts/local-authorization.md)：INV-LOCAL-008。
- [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)：VOR-14、VOR-24。
