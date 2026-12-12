---
schema: 1
id: ADR-0060
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0004","ADR-0028"]
amended_by: ["ADR-0067","ADR-0071"]
---

# ADR-0060：Profile 作用域身份、Workspace 成员与 Rename/Copy/Fork

状态说明：Accepted（Stage 5D 维护者授权，2026-12-12；依据 Round 4 ALIGN D03/D04 与 FR-01–FR-03、SP-27 证据）。Workspace 是否引入独立 ID 不在本决定范围内。

## 背景

ADR-0028 把主根身份固定为上游 `session.header.cwd` 的原始拼写，并让 Registry 只保留共享模式。ADR-0004 规定以 JSON 存储、按主根串行、mutation 前重分类。Stage 5C.2 把存储迁到 SQLite，并引入 Profile 作用域的身份索引与受控 Fork，因此需要明确「谁是授权真源、身份如何复制、迁移如何不越权」。

PoC 证据显示：真实历史 `multi_root_workspace.json` 可无损迁移；Rename 显式 rebind 保持 Store ID；Fork 生成新 Store ID、默认选中有效本地授权、提交期重读源授权并排除撤销/降级记录；并发身份登记成立。物理身份与跨平台细节未验证。

## 决策

1. **Profile 作用域是默认边界。** 每个 Profile 拥有自己的身份记录、Registry Store 与 authority；不同 Profile 不共享授权。Profile 共享一个 Host 或一个 `$DSH_HOME` 不等于共享 Workspace 授权。
2. **SQLite 身份索引只协调身份。** 索引回答「这个 Profile 对应哪个 Store、Store 是否活跃、是否来自 Fork」；它不存 grant、不判断可写性、不被当作授权真源。授权真源唯一是 Registry Store（[ADR-0061](./ADR-0061-sqlite-authority-and-fencing.md)）。
3. **Rename 是显式 rebind。** 用户改名或移动 Profile 后必须显式 rebind 到既有 Store；rebind 保持 Store ID 与 authority，不产生新授权。普通磁盘复制不得冒充 Rename，也不得自动继承身份。
4. **Copy 生成新 Store ID。** 复制出的 Profile 是新的身份；默认选中源中仍然有效的本地授权，但必须经用户一次确认；未确认不授予任何附加根写权限。
5. **受控 Fork 在提交期复核源授权。** Fork 生成新 Store ID；提交事务在源 Store 的串行点重读最新授权，排除已撤销、降级、目标变化、`redirected` 与 `missing` 的记录，并记录 `sourceRevisionAtCommit`；写入目标后源与目标独立演进。stale plan 不能复活已撤销授权。
6. **不复制运行时权威。** Fork/Copy 不携带凭据秘密、活跃连接、Lease、Token、进程或缓存；这些必须在目标 Profile 重新建立。
7. **迁移是无损与 fail-closed 的。** 旧 JSON Registry 一次性迁移到三态模型；不同 source 冲突判 `legacy-conflict`；中断保留 `migration-pending` 并拒绝新准入直到完成；迁移不改变授予目标。
8. **Workspace 成员身份保持现状。** 成员集合仍属于（存储介质, 主根词法拼写）；同一拼写跨 Session/Host 共享，不同拼写分离，主根改名或换链不迁移记录。是否引入独立 Workspace ID 由 [ADR-0067](./ADR-0067-workspace-identity-extension.md) 单独决定（未批准前保持现状）。
9. **威胁模型。** 可信同 UID Host：防止误操作、并发竞态、失权与 Agent 越权；不承诺抵抗任意恶意同 UID 代码直接改写 SQLite 或替换存储介质。该边界必须写入产品文档，不得暗示更强保证。

## 备选方案

- **全局身份索引兼授权真源。** 会让「索引损坏 = 授权丢失或放大」，且引入第二条写路径。拒绝。
- **Rename 自动继承（按路径启发）。** 无法区分改名与复制，等于自动授权；安全红线明确禁止。拒绝。
- **Copy 自动继承全部授权。** 复制的目录可能已不在授权目标上；未复核即授予违反 INV-LOCAL-001。拒绝。
- **Fork 只复制当时快照，不重读源。** 无法排除提交窗口内的撤销与降级；FR-03 已证伪。拒绝。
- **每个 Profile 独立存储但共享一个 authority 进程。** 会把「Profile 隔离」退化为「同 uid 任意 Profile 可互相操作」，且与 Store 绑定、Strict IPC 冲突。拒绝。
- **现在引入独立 Workspace ID。** 会新增第二身份来源与迁移面；没有任何已批准需求要求它。留待 ALIGN。

## 后果

- 身份与授权被清晰分层：身份损坏不会伪造授权，授权损坏不会改写身份；代价是两套存储需要各自的事务与恢复语义。
- Copy/Fork 需要一次用户确认，且确认必须绑定具体计划（[ADR-0062](./ADR-0062-plan-bound-confirmation-capability.md)）。
- 迁移成为一次性的状态机，需要可观测的 pending/conflict 失败面；旧 Writer 必须被隔离，否则会出现双写。
- Workspace 身份仍是词法拼写，意味着「同一目录不同拼写」继续是两个 Workspace；这是当前产品语义，不是缺陷。
- 物理身份（重挂载、reparse、case）与跨平台行为仍需独立决定与验证。

## 相关文档

- [ADR-0004](./ADR-0004-root-registry-persistence-and-validation.md)：被修订的持久化与校验决定。
- [ADR-0028](./ADR-0028-upstream-primary-identity-and-shared-only-registry.md)：被修订的主根身份决定。
- [ADR-0061](./ADR-0061-sqlite-authority-and-fencing.md)：SQLite 真源、Live Authority 与 Fencing。
- [ADR-0062](./ADR-0062-plan-bound-confirmation-capability.md)：确认凭证与计划绑定。
- [ADR-0067](./ADR-0067-workspace-identity-extension.md)：Workspace ID 待批决定。
- [领域模型](../reference/domain-model.md)：Workspace、Session origin 与成员资格定义。
