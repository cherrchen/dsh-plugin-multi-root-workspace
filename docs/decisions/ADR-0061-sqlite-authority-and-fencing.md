---
schema: 1
id: ADR-0061
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0004","ADR-0007","ADR-0024","ADR-0025"]
amended_by: ["ADR-0078","ADR-0081"]
---

# ADR-0061：SQLite 授权真源、Live Owner、Strict Peer IPC 与事务 Fencing

状态说明：Accepted（Stage 5D 维护者授权，2026-12-12；依据 Round 4 ALIGN D02 与 FR-01/FR-02、SP-27B、Stage 5C.2 SG-01/SG-03 证据）。本决定不规定 SQL schema、表名、列名或 IPC wire protocol；这些属于 Stage 5E 规格。

## 背景

ADR-0004 用 JSON + 原子替换表达根注册表；ADR-0007 引入跨进程 Lease；ADR-0025 引入共享 authority 与逐操作准入。三者共同保证「单一写者、按主根串行、mutation 前重分类」，但无法在一个事务里同时完成授权校验、业务变更、确认凭证消费、revision 与 receipt 落盘；崩溃窗口只能靠事后补偿。

Round 4 与 Stage 5C.2 用 SQLite（`node:sqlite`）验证了可替代路径：单库承载 roots/grants/settings/commits/receipts/projection；Live Owner + 内核 Lease；Strict Peer IPC；事务内一次性 capability 消费；generation fencing 拒绝旧代际入口；DB/WAL/SHM 首次创建即 0600。macOS 与容器受限 Linux 有正负路径证据，Windows 与原生 Linux 未验证。

## 决策

1. **SQLite 是唯一持久授权真源。** Root、Grant、Membership 投影、Commit、Receipt 与 confirmation 消费记录存在同一个 Registry Store；不存在第二份可判定授权的 JSON、缓存或 UI 状态。
2. **单一写路径。** 每次 mutation 的「读取 → 重分类 → 校验 → 持久化」在按主根串行的队列内完成，并且在同一数据库事务里一并完成凭证消费、revision 递增与 receipt 写入；事务外不得读快照再写回。
3. **Live owner-bound executor。** 同一 Store 只有一个持内核 Lease 的 owner 执行用例；owner 自己也不能绕过准入。owner 死亡后由 follower 按代际接管，接管前后不得出现双写。
4. **Follower 不写介质。** follower 只经内核认证 IPC 请求用例；缓存、Projection、UI 状态与 settings 镜像都不具有授权权威，不得作为判定依据。
5. **生产 Strict Peer IPC。** 同 UID、非受限 peer、challenge/HMAC 握手、profile 与 store 绑定；mutation 必须携带与该 Store 绑定的能力；未认证 peer、错误 profile/socket、受限 follower 一律拒绝。
6. **事务 Fencing。** 每次角色或代际变化推进 durable generation；旧 generation 的执行入口返回可归因拒绝（`authority-changed`）且不写入任何记录；接管后同一 Store ID 继续，generation +1。
7. **创建期保护。** DB、`-wal`、`-shm`、lease 文件首次创建即为 0600，authority 目录 0700，不出现 0644 窗口；已存在的危险权限或非预期文件以 `store-file-unsafe` / `store-dir-unsafe` fail closed。
8. **崩溃恢复可判定。** COMMIT 前中断整体回滚且凭证不消费；COMMIT 后、通知前中断重开后 revision/commit/receipt 一致且不重复提交；迁移中断保留 pending marker 并拒绝新准入直到重试完成。
9. **失权只收紧。** authority 不可用、Lease 丢失、IPC 断开或无法证明边界时，停止新的附加授权、保留拒绝边界、只允许主根回退；不得以「读不到状态」为由放行。
10. **平台与驱动可用性是前置条件。** 目标平台必须证明 `node:sqlite`、文件锁与 peer 认证可用；不可用时该平台不得宣称 Ready（见 [ADR-0065](./ADR-0065-composition-health-gate.md) 与能力矩阵）。

## 备选方案

- **继续 JSON + 原子替换。** 无法原子覆盖凭证消费与 receipt，崩溃窗口需要补偿逻辑；已被 FR-02 的原子性要求排除。拒绝。
- **SQLite 之外再加一个内存权威缓存供 follower 判定。** 制造第二真源，follower 可在失权后继续放行。拒绝。
- **多个 Host 都可写同一 Store（WAL 多写者）。** 无法在事务里仲裁「谁是 owner」，且与逐操作准入冲突。拒绝。
- **用宽松 peer 策略（同 UID 即信任）替代 challenge/HMAC。** 同 UID 的任意进程都能提交 mutation，违反威胁模型。拒绝。
- **事务内不消费凭证，改为提交后标记。** 会出现「已提交但凭证可重放」的窗口。拒绝。
- **用版本字符串或文件 mtime 代替 generation。** 无法证明代际前进，旧 owner 可继续写入。拒绝。

## 后果

- 授权路径从「多次文件写 + 补偿」变成「一次事务」，可证明性与恢复语义显著增强；代价是必须处理 SQLite 驱动、WAL 与锁的平台差异。
- follower 的可观测状态必须显式区分「已提交」「未提交」「未知」，不能把 projection 当权威。
- 需要持续验证：创建期权限、崩溃点矩阵、WAL 回滚、旧 generation 存活 owner 的独立负路径、Windows/Linux 原生行为。
- 旧 JSON Writer 必须被隔离；迁移完成后不得回读或双写（[ADR-0060](./ADR-0060-profile-identity-and-workspace-membership.md)）。
- 单文件数据库成为备份、迁移与诊断的对象，需要明确的介质布局与故障处理文档。

## 相关文档

- [ADR-0004](./ADR-0004-root-registry-persistence-and-validation.md)：被修订的持久化决定。
- [ADR-0007](./ADR-0007-registry-authority-lease.md)、[ADR-0025](./ADR-0025-shared-registry-authority.md)：被修订的 Lease 与共享 authority。
- [ADR-0024](./ADR-0024-registry-operation-admission.md)：被修订的操作准入。
- [ADR-0062](./ADR-0062-plan-bound-confirmation-capability.md)：事务内消费的确认凭证。
- [Registry authority 架构](../architecture/registry-authority-service.md)：当前 IPC 与接管结构。
- [根注册表合同](../contracts/root-registry.md)：INV-REG-001/007/008。
