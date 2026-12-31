---
schema: 1
id: arch-distribution-managed-observation
type: architecture
status: current
lang: zh
date: 2026-12-31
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

### 聚合与归档

三平台聚合写入前复核原件目录和输出父目录的真实位置。原件树拒绝链接，输出不能落在其中或覆盖已有文件。认证检查及正式门禁的覆盖报告必须包含当前 profile、各目标的应覆盖和已覆盖槽位数及合计。两份报告须按目标 ID 对齐，逐项核对状态、认证结论和槽位数，并核对原始、当前及过期记录数。聚合按封存记录复算，旧报告省略 profile 时须重新生成。报告层在索引存在时核对其摘要，封存聚合还要求原索引、记录和事件归档齐全。

公开聚合仅保留规定的身份、摘要、状态、槽位、门禁代码和计数。系统构建号须符合版本格式。异常文本及未识别字段不得进入上传文件或命令日志。写入器独占创建同目录临时文件，复读比对后以硬链接原子发布。CI 以检出提交和树、GitHub 运行号及尝试号和所选 profile 核对候选，重新读取同次三平台原件、清单、双包和封存索引，复算聚合并比对完整文件字节。仅在候选和原件一致时输出上传路径。完整失败报告按原退出码归档，缺身份、缺分片、摘要不符或截断时均不上传。失败命令仍失败，报告不能代替独立签认。

## 兼容性与限制

两项按实际模式和上下文独立取证，不计入六项必需能力。其他需要受管证明的操作仍缺独立实证时保持 `UNVERIFIED`。

## 代码与验证入口

封存前须由独立观察者记录当次操作的允许、拒绝和副作用事实。[执行器](../../scripts/lib/certification-execution.mjs)拒收驱动自报的受管事件。当前未接入独立运行期采集端口。CLI 驱动直接报告缺少独立观察或执行器在封存前因同一原因阻断通过时，保留原拒绝说明。`missingManagedCapabilities` 只列冻结登记中需要原生证明的能力，空数组仍可能有命令或实测检查需要独立证明。Linux 与 Windows 的[手动 CI 首探针](./distribution-certification.md)均缺 `grant.scoped` 和 `process.confine` 的独立观察与核验，不能封存通过。

首探针和聚合共用 [assertCliProbe](../../scripts/ci/verify-s66-evidence.mjs)。首探针重读当前尝试的暂存双包，按干净检出和运行器提交核验清单及包字节。聚合重读三个分片的同源双包。两处都按清单核对预检提交、树、干净状态和双包名称、版本、大小及摘要，要求基础与实际运行时、两包执行的 `version` 和 `envVersion` 均为精确 rc.5。首探针取当前运行器环境，聚合取各分片的 `s66-meta.json`。预检的 `baseRuntime` 和 `runtime` 均按 `platform`、`arch`、`nodeVersion` 匹配该平台、架构和 Node 版本。封存记录的 `node` 保存版本，预检的 `node` 是可执行文件路径。两包封存环境还须匹配原平台的 ABI 和系统构建号。逐包核对一次 Native 执行、封存引用和原记录的运行号、目标、用例、后端、版本、摘要与来源。单例未覆盖整个目标时允许目标仍为 BLOCKED，两个包的探针都须封存 PASS。

封存后，独立管理进程通过以下入口交付只读来源。批准索引引用已封存的记录和事件摘要，不能补写先前缺失的观察或把阻塞改成通过。检查期间固定来源对象、两个方法及首次取得的批准。换源、换方法、批准漂移或拿分片元数据、双包清单、认证索引的摘要充当批准依据时拒绝。

独立管理进程从[产品对账模块](../../scripts/check-stage6-product.mjs)导入 `certifyManagedStage6`。管理方对象 `management` 自身提供 `managedSource` 和 `evidenceDirectory`。原件目录仅含 `s66-evidence-darwin`、`s66-evidence-linux` 和 `s66-evidence-win32`。先在同一干净检出恢复封存记录、事件归档和双包，使用[能力命令](../../scripts/check-capabilities.mjs)的 `main(argv, root, management.managedSource)` 生成并核验 rc.5 目录。

```js
const checked = await certifyManagedStage6(root, management, { runId, attempt, aggregate })
// 待同次 gate 及独立复核完成后，再交付复核文件和由独立渠道取得的摘要。
const product = await checked.reconcileProduct(file, digest)
```

管理进程必须从候选检出本身导入核验模块。两步都将候选根解析为真实目录，拒绝异根，检查工作树干净且提交和树与第一步一致。第一步要求显式运行号、尝试号及原件目录外的新聚合文件路径。[三平台聚合](../../scripts/ci/verify-s66-evidence.mjs)调用 `verifyS66Evidence` 且要求 `requireCertified: true`，核对分片目录、元数据与报告声明的 profile 和槽位数。[正式核验](../../scripts/check-formal-certification.mjs)调用 `checkFormalCertification`，拒绝调用方另传身份、目标、用例或记录集合。本机选中的双包须与三个分片逐一匹配构建键、输入和库摘要、包名、版本、字节数、原包摘要、Core 与各包指纹。对齐独立批准、全部封存记录与能力结果后返回 `formal` 和 `coverageSha256`。

第二步要求复核文件的 `ci.coverageSha256` 等于第一步的聚合原件摘要。沿用同一来源和目录调用 `reconcile`，重算本机与三平台结果，另验同提交成功 gate 和独立复核。以 `product.status` 判定对账结果。两步之间如需重启管理进程，须重新取得批准，用新的输出路径对同次原件重算，不能从留存摘要恢复信任。

在 GitHub Actions 中调用第一步时，管理进程还将已绑定的只读端口交给 `verifyAggregateUpload`。上传前按运行器的提交、树、运行号、尝试号和 profile 再读三平台原件，复算正式通过结果并比对完整字节。管理对象缺少端口时拒绝，不能回退到普通失败报告的上传路径。

[正式 CI](../../.github/workflows/ci.yml) 直接启动命令行，未接入获授权的独立管理进程。重构门禁缺证仍失败。失败报告的公开字段和发布检查见[Stage 6 测试设施](../development/stage-6-testing.md)。归档和离线重算均不能补签 CI。

普通 Host 观察只可作为 `portable` 保留。两种模式均须具备独立实证才可获得 `native` 证据等级。无独立来源或缺少任一必需实证时不能通过正式门禁。按目标、模式及包分别报告未执行与未验证项，不改变认证分母。

[专项测试](../../tests/engineering/capability-inputs.spec.ts)中的管理来源均为隔离测试替身。
