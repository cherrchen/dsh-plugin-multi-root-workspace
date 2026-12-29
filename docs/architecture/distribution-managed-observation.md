---
schema: 1
id: arch-distribution-managed-observation
type: architecture
status: current
lang: zh
date: 2026-12-29
---

# 架构：受管观察核验

## 职责与边界

[发行认证](./distribution-certification.md)的只读核验器检查独立来源提供的观察。以下描述核验条件，不代表正式入口已接通或能力已实测。

## 组件与依赖

**受管观测。** [只读核验器](../../scripts/lib/managed-capability-proof.mjs) 在调用方提供独立的 `managedSource` 时读取证明。`inspectManagedEvidence()` 从独立授权渠道取得管理主体、批准依据摘要和原件索引摘要，`readManagedEvidence()` 交付索引原字节。核验器复核授权未变、执行人与观察者独立、同一提交和树、封存记录与事件归档摘要，并按同一 Profile、HostRun、绑定、部署、代次、登记及能力上下文复算正负事实。只读接口不签发授权，也不从候选、环境变量、参数或归档选择信任来源。

## 数据流与生命周期

**受管操作证据。** 同一只读索引的 `denials` 逐项绑定原始记录内单标签的允许和拒绝检查，归档中各有一条独立 `managed-observation`。核验器逐条比对观察者、检查 ID、时间、结果、上下文和拒绝前后副作用摘要。标记为夹具的观察、跨运行复用的操作归档和仅含结论的记录都不能供证。

- `identity.root` 从原登记拼写重新取得授权目录，按[物理锚](../target/architecture/storage-v1.md)的当前实现，分别以 Darwin 卷 UUID、完整 FileID 及卷能力位，Linux 唯一卷映射、挂载命名空间及 ext4 导出句柄，Windows 卷 GUID、完整 FileIdInfo 及 NTFS 日志连续性复算登记摘要。用区分大小写的分段摘要复算路径。正反两次均核对当时的目录、句柄和挂载。Darwin 复算直挂或 firmlink 同一目录，Linux 核对两次挂载号、fd、ext4 设备、受信卷映射与块设备，Windows 从盘根逐段核验拼写、句柄、重解析标签、删除状态和末段完整身份。临时编号不参与持久锚。缺少当次关联的旧观察只保留 `portable`，相互矛盾的观察拒绝。反例分别撤去必要能力位、引入重复卷映射或中断日志连续性，要求 `identity-unverified` 且未发布正授权。该项不证明叶对象或文件写能力。
- `host.confirm` 只核对[受管根变更](../../src/production/managed-change.ts)新增计划的 `ConfirmRoots` 入口。程序、安装回调、实际调用、用户看到的计划、重新取得的计划与[一次确认绑定](../../packages/application/src/use-cases.ts)须对应，签发和唯一消费须在有效期内，交互及 nonce 不得跨记录复用。设置或工具审批替代确认须返回 `confirmation-required`，未调用受信回调，无签发、无提交。交互与凭证标识仅保留摘要。能力规则不区分具体入口，单条新增观察不能覆盖其他敏感操作或签发其凭证。核验后保留原件和 `portable` 记录，`host.confirm` 仍为 `UNVERIFIED`，同条有效的必需能力与目录身份证据分别核算。

## 兼容性与限制

两项按实际模式和上下文独立取证，不计入六项必需能力。其他需要受管证明的操作仍缺独立实证时保持 `UNVERIFIED`。

## 代码与验证入口

**接入与失败。** [能力命令](../../scripts/check-capabilities.mjs)允许调用方向 `check-capabilities.mjs` 的 `main(argv, root, managedSource)` 传入同一来源以生成和核验目录。正式核验与三平台聚合分别可通过 `checkFormalCertification(root, { profile, managedSource })` 与 `verifyS66Evidence(directory, { sha, tree, runId, attempt, profile, aggregate, requireCertified: true, managedSource })` 在原件上重算。普通 Host 观察只可作为 `portable` 保留。两种模式均须具备独立实证才可获得 `native` 证据等级。无独立来源或缺少任一必需实证时不能通过正式门禁。按目标、模式及包分别报告未执行与未验证项，不改变认证分母。

[专项测试](../../tests/engineering/capability-inputs.spec.ts)中的管理来源均为隔离测试替身。
