---
schema: 1
id: arch-domain-application-core
type: architecture
status: current
lang: zh
date: 2026-12-15
---

# 架构：领域与应用核心（S6-1）

## 职责与边界

本页描述 S6-1 已实现的无 I/O 内核，代码位于 `packages/domain/` 与 `packages/application/`。它拥有共享身份、路径几何、根状态分类、三态访问、工具上限、提权、能力规则、根管理用例、确认绑定与视图投影；具体的 DSH、Host UI、SQLite Authority、文件系统、时钟、IPC 与平台执行适配不在本层，留待后续阶段。

边界：

- 领域包只含纯函数与数据类型，不依赖 `node:*`、DSH、Cordis、SQLite、UI 或外部包。
- 应用包通过端口与领域函数组织用例，不直接执行 I/O；内存端口实现只存在于测试支撑。
- `src/` 现有运行时仍是当前生产入口，直到后续阶段的适配器与组合根切换；S6-1 不修改根发布 exports、DSH 兼容范围或默认关闭状态。
- 本层只实现冻结目标的设计条款，不产生平台认证或 `SUPPORTED` 声明。

## 组件与依赖

依赖方向：`packages/application` → `packages/domain`；领域包无运行时依赖。

| 组件 | 源码入口 | 职责 |
| --- | --- | --- |
| 身份与键 | [`packages/domain/src/identity.ts`](../../packages/domain/src/identity.ts) | `WorkspaceKey`、`StoreId`、`Profile`、`Store`、`SessionOrigin`，UUID/SHA-256/canonical U64 与无损拼写校验 |
| 路径几何 | [`packages/domain/src/geometry.ts`](../../packages/domain/src/geometry.ts) | 平台路径解析、相对路径校验、父子/同级/重叠判断、受保护目录边界与 Windows 网络/设备路径拒绝 |
| 根模型 | [`packages/domain/src/model.ts`](../../packages/domain/src/model.ts) | `Root`、`Membership`、`Grant`、`StoredRootRecord`、授权代次、`classifyRoots`、状态与拒绝边界投影 |
| 访问与范围 | [`packages/domain/src/access.ts`](../../packages/domain/src/access.ts) | 三态访问到有效访问、工具上限、单次提权校验、写访问裁决与 `EffectiveScope` 投影 |
| 能力规则 | [`packages/domain/src/capabilities.ts`](../../packages/domain/src/capabilities.ts) | 条件树校验与三态求值、规则编译/替换、能力解析与缺证拒绝 |
| 应用端口 | [`packages/application/src/ports.ts`](../../packages/application/src/ports.ts) | `Result`/`Denial`、端口类型、确认/视图/存储/时钟/选择器接口及 `RootEdit` 引用 |
| 用例与约束 | [`packages/application/src/use-cases.ts`](../../packages/application/src/use-cases.ts) | 配置约束、根命令校验、计划构造与绑定确认、通过 Authority Facade 查询和办理根变更 |
| 视图 | [`packages/application/src/views.ts`](../../packages/application/src/views.ts) | 分类根到 `MemberView`、`View`、`RootsView` 的确定性投影 |

## 数据流与生命周期

**身份与记录。** `createWorkspaceKey` 固定 `StoreId + primarySpelling` 的精确拼写，不做大小写折叠、Unicode 归一或 realpath。`Root` 的物理锚不可变；成员登记拼写与 root 引用分离。`classifyRoots` 接收 `RootAggregate`，逐项核对 WorkspaceKey、成员、根引用、Grant 的 canonical、锚与代次，并与历史路径复用同一元数据归一、路径校验和平台等价判定。只有 Grant 提供访问级别。同一物理根可由不同 Workspace 独立授权。历史 `StoredRootRecord` 仅经 `classifyLegacyRoots` 解码，作为迁移/兼容入口，不发布可写授权；当前授权事实只来自 `Root`/`Membership`/`Grant` 聚合。

**根分类。** `classifyRoots` 先校验存储路径与绝对性，再检查结构与授权一致性，然后根据观察结果判定不可用、重定向或锚是否可核验，最后处理受保护路径、主根重叠和成员冲突。结构性无效不发布成员投影，也不保留拒绝边界；受保护/主根重叠与可信任的只读边界仍保留拒绝面。

**访问与范围。** `effectiveAccess` 把 stored 访问与 Session 模式组合为有效访问；`narrowToolCap` 把工具上限收窄为永不扩大限权；`evaluateWriteAccess` 依次处理可用性/authority、工具上限与父级收窄、受保护 home、三态授权语义与当前调用提权，返回可审计的拒绝码；`projectEffectiveScope` 生成 `writableRoots`、`deniedRoots`、成员投影与 `protectedHome`，且 `canWriteInScope` 不把拒绝边界让给写授权。`protectedHome` 只在 canonical 配置有效、`danger-full-access` 且存在提权前拒写边界或 authority 不可用时追加；非法或缺失的 scope 配置被忽略，新增/revive 的 `protected-boundary-unknown` 由 Registry 判定。一次性提权不解除受保护 home、失权或祖先/非法工具上限。

**能力。** 条件树有深度与节点上限，任一子树含未知事实时整式拒绝，即便同级已有决定性真值或假值；未知条件不进入 `available`，也不据此建议切换模式。仅当授权成立且同平台、版本和 Host 的已认证 Enhanced 能补齐全部缺项，拒绝才可附带 `requiredMode`；祖先上限、非法工具配置和失权不因切换模式获得豁免。规则编译拒绝重复 base、悬空/链式替换、跨能力替换、多个替换及已退役能力 ID；条件在求值时逐项证明，缺少证据或未知条件不加入 `available`。`evaluateCapabilityNeed` 在基础需求与匹配的附加需求合并后统一检查缺失能力，并返回带 `contract`、`missing`、`scope`、`remedy`、`correlation` 的拒绝。

**应用用例。** Host 从 live Session 提供身份，查询和确认经同一绑定的 `AuthorityFacade` 进入；每次请求在派发前和返回前重新解析 live Session，发现 Host、epoch、Profile、Workspace 或策略身份漂移即拒绝。选主器负责取得 `AuthorityLease`。Owner 在整个任期持有租约，关库后释放，Follower 只经 Facade 请求 Owner。Application 不按查询选主、开库或释放租约。生命周期约束见[执行设计](../target/architecture/execution-v1.md)，本阶段仅以内存端口验证边界。

**计划与预算。** 内部草稿将操作目标、展示摘要、身份与版本纳入规范编码和 SHA-256。确认与提交复核原计划，成功消费一次。用例通过注入的单调时钟检查 `deadlineMonoMs`，取消与超时分别返回 `cancelled` 和 `timeout`。提交后保留已知结果，禁止按超时推断回滚。具体端口见[控制面](../target/architecture/ports-v1.md)。

## 失败与安全边界

- 字符串无法无损编码（孤立代理项）、非法 UUID/SHA-256、非法 U64 或相对路径直接拒绝，不尝试规范化替代。
- 结构损坏、跨代锚、授权路径与记录路径不一致、未验证目录、重定向、缺失和成员冲突分别产生拒绝码；不可证明时不扩大写集合。
- 预算在每步前按注入的单调时钟与 AbortSignal 检查；超时和取消分别返回 `timeout`/`cancelled`，已提交的已知结果不被迟到取消推断为回滚。SQLite/存储异常不作为可用授权回退。
- 工具上限只能收窄；提权必须与单次调用身份、原因前缀和 Session 模式匹配，不解除祖先限制、非法工具配置、失权或受保护 home。
- 计划摘要与确认绑定覆盖目标、Profile、Store、代际、操作、计划和展示摘要；提交拒绝未知/过期/已使用/被篡改的绑定、摘要不符、计划漂移、请求重复或预算耗尽，不把客户端提供的 store/root 当作授权事实。
- 能力条件未知、证据缺失、未支持或未验证均不进入可用集合；不得通过降级模式或全拒绝伪装能力。
- 视图投影不改变权限，按工作区和成员身份关联当前视图；`EffectiveScope` 键不匹配视为不可用投影，不伪装为健康空范围；失权时拒绝写入并保留已有拒绝面。
- 领域与应用层不负责 provider 品牌、兼容门禁或真实文件系统隔离；这些仍由后续适配器/组合根按冻结合同实现，不能把本层的“可判定”写成运行认证。

## 兼容性与限制

- 当前仅完成 S6-1 领域与应用实现及合同测试；没有 DSH 运行时入口替换、Authority SQLite 存储、进程内 IPC 或 Host 集成。
- `packages/domain/src/index.ts` 与 `packages/application/src/{ports,use-cases,views}.ts` 是新增私有包入口；根包发布的 `exports` 与 `main/types` 保持既有冻结面。
- 任务级入口追踪与后续阶段到期项记录在 [`scripts/acceptance/entry-migration.json`](../../scripts/acceptance/entry-migration.json)；S6-1 只在纯函数与内存端口测试范围内取证，不改变平台矩阵的 `NOT_RUN` 状态。
- 现有 `src/` 生产路径和兼容矩阵未被本层替换；S6-2 的存储与 Authority 适配仍须单独验收。测试支撑 `tests/support/application-memory.ts` 只验证共享逻辑边界，不构成 SQLite、跨进程或平台认证。

## 代码与验证入口

- 领域入口：[`packages/domain/src/index.ts`](../../packages/domain/src/index.ts)。
- 应用入口：[`packages/application/src/ports.ts`](../../packages/application/src/ports.ts)、[`use-cases.ts`](../../packages/application/src/use-cases.ts)、[`views.ts`](../../packages/application/src/views.ts)。
- 合同测试：[`tests/contracts/domain.spec.ts`](../../tests/contracts/domain.spec.ts)、[`tests/contracts/application.spec.ts`](../../tests/contracts/application.spec.ts)；内存端口支持：[`tests/support/application-memory.ts`](../../tests/support/application-memory.ts)。
- 构建与类型检查：`pnpm workspace:build`（`scripts/build-workspace.mjs` 按依赖层级先构建声明与模块，再对同一层级执行 `--noEmit`）。
- 专项验证：`pnpm exec vitest run tests/contracts/domain.spec.ts tests/contracts/application.spec.ts`；覆盖率分组见 [`scripts/lib/coverage-thresholds.mjs`](../../scripts/lib/coverage-thresholds.mjs)。
- 阶段门禁：`pnpm workspace:check`、`pnpm coverage:check`、`pnpm acceptance:check`、`pnpm acceptance:migration`、`pnpm acceptance:evidence`。
