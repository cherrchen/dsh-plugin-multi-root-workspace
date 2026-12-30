---
schema: 1
id: contract-root-registry
type: contract
status: current
lang: zh
date: 2026-12-08
---

# 合同：根注册表

## 范围

本合同法规定附加根登记的持久化、校验、状态分类、生命周期与多 Host 访问。授权的执行侧语义由[本地授权合同](./local-authorization.md)拥有；本文件只规定“登记如何被读写与判定”。

适用范围：发布的默认组合是冷 Native（行清单见[本地多根架构](../architecture/local-workspace.md#组件与依赖)），不装载 `multi-root-registry`，普通安装无注册表服务、无自动迁移；旧 `multi_root_workspace*.json` 仅作为只读迁移资产。本合同描述的是历史加宽组合（非默认，仅以隔离测试夹具保留参考）与受管私有入口下的登记行为；导出代码行未退役，受管运行进程保留 LC1-4 下的既有控制。冷默认只影响全新启动：升级不得在已运行的受保护组合内热替换图，必须等待经过验证的交接或冷退出，不宣称热保护已获证明。

覆盖需求：PRD-002、PRD-008；FR-LOCAL-001–002、FR-LOCAL-012、FR-LOCAL-016；NFR-LOCAL-005、NFR-LOCAL-007；NFR-005–006。

## 行为合同

**INV-REG-001 单一写路径。** 同一主根的每次 mutation 在按主根串行的队列内完成完整的“读取 → 重分类 → 校验 → 持久化”序列；storage domain 只保证单次写入串行，不能替代队列。不得在队列之外读取快照再写回。

**INV-REG-002 刷新不改写。** `refresh()` 重新 stat、重新解析、重新裁决、发布 scope，但不写存储。命令的 `list` 与面板的刷新都走同一条路径；仅凭列表刷新就必须能发现目录消失并撤销授予。

**INV-REG-003 身份键与迁移。** 存储域按主根的原始拼写键控（上游 primary spelling），不对主根重新 realpath；canonical 路径只用于几何判断与授予目标校验。主根被改名并换成链接后，原记录集与拒写边界仍按原键生效。该键同时是 Workspace 成员归属身份（见[本地授权合同](./local-authorization.md) INV-LOCAL-011）：同拼写跨 Session/Host 共享，不同拼写各自维护。

v0.1.14 及更早版本写入的 canonical-key 记录，在首次串行访问时复制到原始拼写 key；旧 canonical key 保留不动；原始拼写 key 在记录清空后保留一条空记录，阻止再次回读 legacy 记录。迁移只发生一次，且不改变授予目标或 access。这是历史存储的一次性升级行为，不是当前身份规则；迁移完成后不得继续按 canonical key 双读。

**INV-REG-004 访问级别编码。** 恰好一个 grant 字段有效：`recordedPath` = `inherit`、`readOnlyRecordedPath` = `read-only`、`readWriteRecordedPath` = `read-write`。域版本保持兼容；旧版本读到只读/固定读写记录必须判 `invalid`，不得升级为可写。降级到只读永远允许；扩权要求该根此刻 `available`，且不重新记录路径。

**INV-REG-005 mutation 前重分类。** 每个 mutation 先以存储记录重分类，再校验候选；缓存的 `missing` / `redirected` 不得让 `add` 之后立刻误判。revive 只能回到该记录原有的唯一授权目标；`redirected` 或没有唯一 grant 的记录以 `revive-target-changed` 拒绝。

**INV-REG-006 记录上限。** `maxAdditionalRoots` 按主根下全部存储记录计数，覆盖所有状态；达到上限只拒绝新增，既有记录继续分类与授予。非法配置使注册表 `config-invalid` fail closed。

**INV-REG-007 唯一 authority。** 同一存储仅持 store-wide 内核 lease 的 owner 打开域；follower 经内核认证 IPC 访问，每个新操作与 mutation 在 owner 排序。owner 自己也不能绕过准入。拆除顺序为：排空 mutation → 关闭域 → 释放 lease。

**INV-REG-008 面板与命令共享校验。** 命令与面板的 root 管理端点调用同一注册表与同一次重新校验；每个面板端点有唯一响应形状，两端在运行时校验线形状。面板主根由 live session 推导，不接受客户端指名。

## 拒绝与失效

| 情形 | 结果 |
| --- | --- |
| 候选非绝对、不存在、非目录 | 拒绝新增；启动时降级为“保留登记 + 不授予 + 用户可见通知” |
| 候选等于主根、与主根双向重叠、与附加根重复或互相包含 | 拒绝，错误码区分 `equals-primary` / `primary-overlap` / `duplicate` / `nested` |
| 候选位于受保护路径 | 新增拒绝为 `protected-path`；保护集合无法证明时 `protected-boundary-unknown`。存量受保护记录保留登记、withheld，但可信 deny 继续生效 |
| 记录缺少授予字段或声明多个 grant | 读取时判 `invalid`；无关写操作不得扩散损坏 |
| 同主根下重复 id | 所有该 id 记录判 `invalid`，不授予，可逐条移除 |
| 根引用不唯一 | 按路径拼写命中多条记录拒绝为 `ambiguous-target`；id/entry 引用多命中仍为 `invalid-ref`，零命中 `not-found`；均在任何写入之前拒绝 |
| 根数量超限 | `root-limit-reached`，只拒新增 |
| 存储域打开/写入失败 | authority 不可用；保留拒绝边界，只允许主根回退 |
| 并发 mutation | 队列串行；不得丢操作或复活已删除记录 |

## 验证映射

| ID | 行为断言 | 实现入口 | 测试入口 | 证据状态 |
| --- | --- | --- | --- | --- |
| INV-REG-001 | mutation 全序列在按主根队列内完成 | [src/registry.ts](../../src/registry.ts) | [tests/registry.spec.ts](../../tests/registry.spec.ts)、[tests/registry-operation.spec.ts](../../tests/registry-operation.spec.ts) | verified |
| INV-REG-002 | refresh 只读重校验并发布 scope | [src/registry.ts](../../src/registry.ts)、[src/scope.ts](../../src/scope.ts) | [tests/registry.spec.ts](../../tests/registry.spec.ts)、[tests/command.spec.ts](../../tests/command.spec.ts) | verified |
| INV-REG-003 | 主根按原始拼写键控，不重新 realpath | [src/roots.ts](../../src/roots.ts)、[src/registry.ts](../../src/registry.ts) | [tests/roots.spec.ts](../../tests/roots.spec.ts)、[tests/registry.spec.ts](../../tests/registry.spec.ts) | verified |
| INV-REG-004 | 只读记录不会被旧版本升级为可写 | [src/registry.ts](../../src/registry.ts) | [tests/registry.spec.ts](../../tests/registry.spec.ts)、[tests/baseline-identity.spec.ts](../../tests/baseline-identity.spec.ts) | verified |
| INV-REG-005 | mutation 前重分类；revive 保留唯一目标 | [src/registry.ts](../../src/registry.ts) | [tests/registry.spec.ts](../../tests/registry.spec.ts)、[tests/b9-review-regressions.spec.ts](../../tests/b9-review-regressions.spec.ts) | verified |
| INV-REG-006 | 上限按全部记录计数，只拒新增 | [src/registry.ts](../../src/registry.ts) | [tests/registry.spec.ts](../../tests/registry.spec.ts) | verified |
| INV-REG-007 | 单 owner 打开域；follower 逐操作准入 | [src/registry.ts](../../src/registry.ts)、[src/registry-lease.ts](../../src/registry-lease.ts)、[src/authority/protocol.ts](../../src/authority/protocol.ts) | [tests/registry-lease.spec.ts](../../tests/registry-lease.spec.ts)、[tests/shared-registry-multiprocess.e2e.ts](../../tests/shared-registry-multiprocess.e2e.ts)、[tests/registry-multiprocess.e2e.ts](../../tests/registry-multiprocess.e2e.ts)、[tests/authority-native.spec.ts](../../tests/authority-native.spec.ts) | partial |
| INV-REG-008 | 命令与面板共享校验；端点形状唯一 | [src/registry.ts](../../src/registry.ts)、[src/command.ts](../../src/command.ts)、[src/contract.ts](../../src/contract.ts) | [tests/command.spec.ts](../../tests/command.spec.ts)、[tests/contract.spec.ts](../../tests/contract.spec.ts)、[tests/client-panel.spec.tsx](../../tests/client-panel.spec.tsx) | verified |

证据状态说明：`partial` 表示该不变量的跨进程 e2e 覆盖依赖平台与运行环境；其余行存在直接断言入口。

## 相关文档

- [本地授权合同](./local-authorization.md)：执行侧授权语义。
- [产品定义](../requirements/product-definition.md)：根管理与多 Host 的产品承诺。
- [Registry authority 架构](../architecture/registry-authority-service.md)：介质、IPC、接管与故障。
- [ADR-0004](../decisions/ADR-0004-root-registry-persistence-and-validation.md)：持久化与校验决策。
- [ADR-0007](../decisions/ADR-0007-registry-authority-lease.md)：单写者 lease。
- [ADR-0024](../decisions/ADR-0024-registry-operation-admission.md)：逐操作准入。
- [ADR-0025](../decisions/ADR-0025-shared-registry-authority.md)：共享 authority 与 follower。
- [ADR-0027](../decisions/ADR-0027-revive-target-and-protected-paths.md)：revive 目标与受保护路径。
- [ADR-0028](../decisions/ADR-0028-upstream-primary-identity-and-shared-only-registry.md)：主根身份与仅共享模式。
