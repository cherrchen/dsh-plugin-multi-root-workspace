---
schema: 1
id: ADR-0067
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0060"]
amended_by: ["ADR-0069"]
---

# ADR-0067：WorkspaceKey 与 Workspace 级成员/授权隔离

状态说明：Accepted（Stage 5D ALIGN OD-01，2026-12-12；维护者采纳「修正后的 A1」）。不引入具有独立产品语义的持久 Workspace ID，但显式保留 Workspace 级成员与授权隔离。

## 背景

现状（INV-LOCAL-011、领域模型）把 Workspace 定义为「（存储介质, 主根词法拼写）」的成员投影，没有独立持久实体或 ID：

- 同一拼写的 Session 共享成员；
- 不同拼写（符号链接 vs 实际路径）是两个 Workspace；
- 主根改名或换链不迁移记录；
- Profile 共享不等于 Workspace 授权共享。

Stage 5C.2 的跨 Workspace 隔离证据只在「不同 primary」粒度上成立（`safety-workspace`：n1/n2 互写对方 primary 被拒），没有「同一 primary 下 Workspace 级独立授权」。ALIGN 要求同时回答两件事：是否引入独立 ID，以及「Profile 共享不等于 Workspace 共享」在成员与授权上如何落实。

维护者决定：不引入具有独立产品语义的持久 Workspace ID；保留 `(StoreId, Primary Root 词法拼写)` 作为唯一逻辑 WorkspaceKey；但不得把「没有 ID」表述成「没有 Workspace 级授权隔离」。

## 决策

1. **唯一逻辑身份是 WorkspaceKey。** `WorkspaceKey = (StoreId, Primary Root 词法拼写)`。不引入具有独立产品语义的持久 Workspace ID，也不存在第二种授权身份。
2. **领域模型分离 Root、Membership、Grant。** Root 是物理目录引用（可被多个 Workspace 引用）；Membership 是「该 WorkspaceKey 下当前可用的登记」；Grant 是「该 WorkspaceKey 对该登记的访问级别与授予目标」。三者不得合并为同一对象或同一行判定。
3. **成员与授权属于 WorkspaceKey，不属于 Root 或 Session。** Session 只提供 origin；Host 只是投影；Root 的物理身份相同不产生任何共享授权。
4. **同 Profile 不同 Workspace 可引用同一物理 Root，但授权独立。** 同一目录在两个 WorkspaceKey 下各自登记时，两边的 Membership 与 Grant 互不影响：一侧撤销、降权或 `redirected` 不得改变另一侧。
5. **同一 WorkspaceKey 内共享、且不分区。** 多个 Session/Host 在同一 Key 下共享成员与授权；不支持在同一 Key 下建立多个独立授权分区，也不支持跨拼写自动归组或多 Primary Root。
6. **SQLite 内部代理键不是身份。** 允许使用自增/内部键作存储实现，但不得用于授权判定、跨 Workspace 合并或对外身份；对外与判定只认 WorkspaceKey。
7. **不自动迁移、不自动扩权。** 主根 Rename、符号链接变化、effective cwd 变化都不得迁移 Workspace 归属或扩大授权；新拼写是新的 Workspace，需另行登记。
8. **旧记录迁移保语义。** 迁移到 Profile-scoped Registry 时，必须保留原有主根词法归属与授权语义；不得因迁移把记录并入其他 Key 或提升访问级别。
9. **Workspace 级隔离是强制验收项。** 真实验证必须覆盖「同 Profile、同物理 Root、不同 WorkspaceKey 的授权互不影响」，不得以 PoC 的 Primary Root 隔离（不同 primary 互写被拒）替代（VOR-04）。
10. **本决定不改变威胁模型与物理身份。** 恶意同 UID 代码改写存储仍不在威胁模型内；物理身份与重挂载判定仍待 OD-04。

## 备选方案

- **引入持久 Workspace ID（原 A2）。** 可支持跨拼写归组、多主根与 Workspace 级分区，但新增第二身份来源、迁移与 rebind 攻击面，且没有已批准需求要求它。拒绝。
- **用 Profile ID 兼作 Workspace ID（原 A3）。** 会让「一个 Profile 多主根」或「一个主根多 Profile」语义坍塌，并让 Profile Rename/Copy 变成授权迁移。拒绝。
- **引入 ID 但只用于新登记。** 同一 Workspace 两种身份并存，判定歧义。拒绝。
- **原样保持现状且不写隔离语义（原 A1 的笼统表述）。** 会让「没有 ID」被误读为「没有 Workspace 级授权隔离」，把安全边界留在实现细节里。拒绝。
- **用 canonical 路径或 Root 物理身份作 Key。** 会把符号链接与实际路径合并，并让物理 Root 相同就共享授权。拒绝。

## 后果

- 身份保持零迁移成本，但「同一目录不同拼写是两个 Workspace」「改名后需重新登记」继续作为产品语义暴露。
- 领域模型必须显式拆开 Root / Membership / Grant；存储可以共用 Root 表，但 Membership/Grant 必须带 WorkspaceKey。
- 同一物理目录被两个 Workspace 引用时，会出现两条独立登记；UI 必须能解释「同一目录在两个工作区各自授权」。
- Workspace 级隔离成为强制验收项：同 Profile、同物理 Root、不同 Key 的正负路径都要测，不能只测 primary 互斥。
- SQLite 代理键的使用受限：可用于关联，不可用于判定或对外。

## 相关文档

- [ADR-0060](./ADR-0060-profile-identity-and-workspace-membership.md)：Profile 身份与成员语义（本决定补全其第 8 条留下的问题）。
- [本地授权合同](../contracts/local-authorization.md)：INV-LOCAL-011。
- [根注册表合同](../contracts/root-registry.md)：INV-REG-003。
- [领域模型](../reference/domain-model.md)：Workspace / Membership 定义（AS-IS，目标模型见 CD-A12）。
- [开放决定登记表](../plans/active/2026-12-12-stage-5d-open-decision-register.md)：OD-01 ALIGN 记录。
- [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)：VOR-04。
