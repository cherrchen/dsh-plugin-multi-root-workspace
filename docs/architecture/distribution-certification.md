---
schema: 1
id: arch-distribution-certification
type: architecture
status: current
lang: zh
date: 2026-12-24
---

# 架构：发行认证执行器、封存证据与能力注册表（S6-6E/F/G）

## 职责与边界

本页描述 S6-6E/F/G 当前已实现的认证执行、证据封存、能力注册表六关与正式认证门禁结构；产品运行结构与组合根接线分别由[本地多根工作区](./local-workspace.md)、[生产接线架构](./distribution-production-wiring.md)拥有，冻结验收分母由[Stage 6 实施计划](../plans/active/2026-12-14-stage-6-implementation-plan.md)与验收登记拥有。

边界：

- 认证要求槽位与覆盖以冻结验收矩阵/认证目标为唯一来源；不删减、不合并、不扩大排除。冻结矩阵展开 6,150 项、19 个目标、559 个要求槽位，保留供 main 与历史审计使用；当前重构分支通过 [`scripts/acceptance/certification-profiles.json`](../../scripts/acceptance/certification-profiles.json) 的 `dsh-0.2.2-rc.5` profile 收敛为 11 个目标、215 个要求槽位（8 个 rc.5 Host 目标 + 3 个 pinned TUI 0.20.2 目标）；`CT-desktop-linux-rc5` 因上游不提供官方 Linux Desktop 制品而不在 rc.5 profile 中，仍保留在 `full` 历史矩阵中。profile 固定显式目标列表、期望数量与冻结输入 SHA-256，摘要或目标选择不符时 fail-closed；main/未知 ref 仍选择 `full`。
- 只有通过校验并绑定当前 commit、当前 Git tree 与当前双制品 manifest 的封存 PASS 记录才能成为能力证据或 `SUPPORTED`/`CONDITIONAL` 判定；不从历史绿测、源码夹具、共享逻辑或设计登记推导认证。
- 工作树 dirty 时认证执行器拒绝执行与封存，正式门禁同时拒绝 dirty 树；TUI 默认记录 `SOURCE_MAPPING_UNVERIFIED`，只有 CI 中 [`scripts/ci/verify-tui-provenance.mjs`](../../scripts/ci/verify-tui-provenance.mjs) 用 npm `audit signatures --omit=optional --include-attestations` 验证精确 tarball 的 SLSA attestation 指向 `refs/tags/v0.20.2` / `55b33aea…` 后，驱动才记录 `verified`；任何选项、环境变量或手工字段都不能提升源码映射。
- 本页描述的是“设施现在如何工作”，不声明 S6-6 已关闭。当前真实证据、能力注册表与正式门禁结果以本轮报告和同提交 CI 为准；Linux Desktop 等外部前置缺口仍在“兼容性与限制”中单列。
- TUI 在设置与对话框取得焦点前连续执行拒绝探测。根列表基线和拒绝后的列表均须具有完整计数与对应数量的根条目，缺失或截断不得证明零副作用。
- 每个真实 Host 的 `store.private` 检查先对 home 与 scratch root 执行 `realpathSync.native()`，再按目标平台的路径边界语义比较规范化结果；Windows 识别盘符、分隔符与大小写等价，POSIX 保持大小写敏感。8.3 短名与长名指向同一隔离目录时不会误拒，符号链接逃逸、兄弟前缀和越界路径仍失败；平台专有的权限/DACL 探针继续独立判定。

## 组件与依赖

| 组件 | 源码入口 | 职责 |
| --- | --- | --- |
| 封存记录模型 | [`packages/distribution/src/internal/certification.ts`](../../packages/distribution/src/internal/certification.ts) | 定义记录 schema/类型、精确目标与制品身份字段、检查项形状、规范化摘要与校验规则；供执行器、覆盖与能力输入共用 |
| 认证矩阵 profile | [`scripts/lib/certification-profile.mjs`](../../scripts/lib/certification-profile.mjs)、[`scripts/acceptance/certification-profiles.json`](../../scripts/acceptance/certification-profiles.json) | 固定 `full`（19/559）与 `dsh-0.2.2-rc.5`（11/215）目标集合、期望数量与冻结输入摘要；解析失败或 profile 缺失时 fail-closed；`--profile` 或 `DSH_CERT_MATRIX_PROFILE` 选择，默认 `full` |
| 认证注册表与封存 | [`scripts/lib/certification.mjs`](../../scripts/lib/certification.mjs) | 读取 profile 目标与双制品 manifest、校验封存记录与跨身份拒绝、持久化单用例记录（`persistCertificationRecord`）、计算目标/槽位覆盖与状态报告 |
| 要求槽位派生 | [`scripts/lib/certification-requirements.mjs`](../../scripts/lib/certification-requirements.mjs) | 从冻结验收矩阵、profile 目标、阶段登记与用例条目生成确定性要求槽位并校验 profile 的期望槽位数；矩阵或 profile 错误时 fail-closed |
| 执行器 | [`scripts/lib/certification-execution.mjs`](../../scripts/lib/certification-execution.mjs)、[`scripts/certify-host.mjs`](../../scripts/certify-host.mjs) | `pnpm certification:certify` 入口；执行前置校验、精确目标/提交/树/制品/tarball/运行时校验、短路径 staging、子进程环境脱敏、驱动加载与逐用例运行/封存/覆盖重算 |
| 认证车道 | [`scripts/certification/lanes.json`](../../scripts/certification/lanes.json)、[`scripts/run-certification.mjs`](../../scripts/run-certification.mjs) | 声明 19 条冻结精确目标车道；先对冻结车道文件做结构校验，再按 profile 选择目标运行；`artifact`/`status`/`lanes` 模式只调用精确目标的 `certify-host.mjs`，缺失前置条件诚实报告 BLOCKED/NOT_RUN/UNVERIFIED |
| Host 驱动 | [`scripts/lib/certification-drivers/web.mjs`](../../scripts/lib/certification-drivers/web.mjs)、[`desktop.mjs`](../../scripts/lib/certification-drivers/desktop.mjs)、[`tui.mjs`](../../scripts/lib/certification-drivers/tui.mjs)、[`cli.mjs`](../../scripts/lib/certification-drivers/cli.mjs)、[`remote-fixtures.mjs`](../../scripts/lib/certification-drivers/remote-fixtures.mjs)、[`mandatory-capabilities.mjs`](../../scripts/lib/certification-drivers/mandatory-capabilities.mjs) | 分别支持 Web 27、Desktop 23、TUI 23、CLI 21 个必需用例；真实 packed 安装/内容摘要、精确运行时身份、真实 Host/UI/PTY/CLI 探测、平台探测 `ACC-PLAT-001` 至 `ACC-PLAT-018`、allow/deny/zeroSideEffect 检查与诚实阻断；每个真实 Host 运行输出 6 个强制能力检查（`identity.origin`、`composition.guard`、`authority.live`、`store.private`、`admission.ordered`、`dispatch.bound`），作为 Host 观察保留，不能单独证明受管能力。Web/CLI 共用真实 OpenSSH peer/拒绝与 loopback SFTP、Windows guest SFTP/WSL Bridge 夹具；Web 远程后端分别输出 `web-backend-*` 允许与拒绝检查。Desktop 支持官方 rc.5 制品 provisioning（macOS zip / Windows NSIS，固定 SHA-256）与 Linux headless 前置条件（无官方 Linux 制品时明确失败）；TUI 0.20.2 仅声明 zh/en，Windows 以真实命名管道、受限 token 子进程区分用户终端与 Agent 终端，其余 locale 作为安全降级观察；非 DSH kernel 按命令响应而非输入回显判定缺席 |
| 认证覆盖检查 | [`scripts/check-certification.mjs`](../../scripts/check-certification.mjs) | `pnpm certification:check` 只读核验 profile 目标、槽位覆盖、冲突、陈旧制品记录与 manifest；`--require-certified` 仅在当前 profile 全部目标认证且无缺口时成功 |
| 能力输入 | [`scripts/lib/capability-inputs.mjs`](../../scripts/lib/capability-inputs.mjs) | 从已校验封存 PASS 记录、当前 commit/tree、当前双制品 manifest 与 [`capability-surfaces.json`](../../scripts/certification/capability-surfaces.json) 派生上下文/证据；上下文以冻结字段和来源状态去重，逐项匹配 Host、模式、平台、OS 构建、架构、Node、ABI 及包指纹。TUI 单独核对 npm 前端和封存的 DSH 后端，来源未证实的观察独立保留，同一封存记录须对同一能力单独观测允许、固定码拒绝和零副作用，设计登记与普通状态标签不产生支持声明；docs/UI 矩阵声明 6 个强制能力 `SUPPORTED`、其余 `UNVERIFIED` 并保留 5 个 `knownUnsupported` |
| 能力目录与六关 | [`scripts/lib/capability-catalog.mjs`](../../scripts/lib/capability-catalog.mjs) | 生成能力注册表（`.engineering/certification/capability-registry.json`）；schema、completeness、evidence、condition、consistency、regression 六关与 SUPPORTED/CONDITIONAL/UNSUPPORTED/UNVERIFIED 四判定 |
| 能力命令 | [`scripts/check-capabilities.mjs`](../../scripts/check-capabilities.mjs) | `pnpm capabilities:generate`（支持 `--allow-not-run` 诚实生成）、`capabilities:check`（六关诊断）、`verify` 模式 |
| 正式门禁 | [`scripts/check-formal-certification.mjs`](../../scripts/check-formal-certification.mjs) | `pnpm certification:gate` 严格只读门禁：干净提交/树、当前 manifest、profile 全部目标认证、能力六关绿且声明与封存证据一致 |
| 原生矩阵执行器与 CI 证据 | [`scripts/ci/run-native-certification.mjs`](../../scripts/ci/run-native-certification.mjs)、[`scripts/ci/provision-desktop.mjs`](../../scripts/ci/provision-desktop.mjs)、[`scripts/ci/verify-s66-evidence.mjs`](../../scripts/ci/verify-s66-evidence.mjs)、[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) | 三平台 `s66` 安装精确 rc.5 CLI，运行 CLI 车道、准备 Playwright/TUI/官方 Desktop 制品与 Windows disposable guest，按 profile 逐用例覆盖 case/native/enhanced/双制品/声明后端槽位并封存；同一判定输出能力、认证、正式门禁与阶段退出门禁报告；共享 `gate` 按同一 profile 校验同提交三平台证据、真实封存引用与诚实部分认证，并在重构 profile 上以 `--require-certified` 合并三平台封存记录重算覆盖、能力六关与 aggregate formal certification |

依赖方向：执行器与检查脚本依赖共享记录模型、冻结验收矩阵与认证目标；驱动依赖执行器提供的短路径 staging 与运行时上下文；能力输入依赖认证注册表校验结果；正式门禁依赖认证覆盖、能力目录与双制品 manifest。不引入第二套记录格式或替代目标来源。

## 数据流与生命周期

**手动 CI 专项。** 手动调度 CI 时，三平台 `s66` 在隔离目录安装精确 DSH 0.2.2-rc.5，分别执行 Darwin Seatbelt（ACC-PLAT-010）、Linux bwrap（ACC-PLAT-001）、Windows ACL（ACC-PLAT-004）。每个平台的两种包名均须有封存 PASS，单项结果写入 `cli-rc5.json`。证据包随附存在的认证索引和逐例归档。汇总时另从完整 lane 核对两个包名各自的 ACC-HOST-005 封存记录，防止隔离预检全部阻塞时仅靠单项冒烟通过。Linux 使用真实 HOME 外且祖先目录受保护的临时目录。逐例验证清理后，由普通用户清除该临时目录中的工具缓存，最后以父目录权限移除空目录。Windows 的 rc.5 CLI 按包名串行执行两个完整计划，各自遵守单命令时限并共享追加式注册表。任一命令失败即失败，只有两个计划全部封存通过且联合复算完成才能认证。单项成功不代表整个目标通过。

**要求与执行。** `resolveCertificationProfile` 读取显式 `--profile`、`DSH_CERT_MATRIX_PROFILE` 或默认 `full`，校验冻结输入摘要、显式目标集合与期望数量；`scopeCertificationInputs` 在内存中按 profile 过滤目标、阶段分母与验收用例，不写回冻结文件。`buildCertificationRequirements` 据此从冻结矩阵、`scripts/acceptance/certification.json`、`scripts/acceptance/stage-6.json` 与验收用例生成确定性要求槽位，并校验 profile 的期望槽位数（full 559、rc.5 215）。`runCertifyHost` 校验目标、当前 commit/tree（dirty 即拒绝）、当前双制品 manifest 中两个制品的 tarball SHA-256/字节数/source commit/tree、精确 DSH 运行时、驱动导出（`HOST`、`SUPPORTED_CASES`、`preflight`、`runCase`）与要求覆盖。每个用例在隔离短路径 staging 中安装真实 packed 制品并执行真实探测，得到 allow/deny/zeroSideEffect 等检查项后经 `persistCertificationRecord` 逐例封存到 `.engineering/certification/`；覆盖按当前封存记录与 profile 要求槽位重新计算。

**车道与状态。** `scripts/run-certification.mjs` 的 `artifact` 模式只运行双制品静态/一致性检查；`status` 输出当前覆盖与阻塞；`lanes` 先校验冻结 19 条车道结构，再按 profile 选择目标运行并汇总。缺少真实前置条件的车道返回 `BLOCKED`/`NOT_RUN`/`UNVERIFIED`，无替代品；TUI 记录默认 `SOURCE_MAPPING_UNVERIFIED`，只有在 CI 通过 [`scripts/lib/tui-provenance.mjs`](../../scripts/lib/tui-provenance.mjs) 验证精确 tarball 的 npm provenance 后才记录 `verified`，否则永不生成认证能力证据。

**后端证据。** 执行器在清理隔离目录前对 SQLite WAL、flock、Unix socket、Windows 命名管道复用平台探针，独立要求允许、拒绝和无副作用断言，探针不替代 Host 自身的断言。请求参数不能充当后端证据。CLI 与 Web 共用真实 OpenSSH peer/连接拒绝、loopback `sshd` 只读 SFTP 和 Windows disposable guest 的 SFTP/WSL Bridge 夹具；Web 远程后端在所选用例自身检查之外输出固定 `web-backend-openssh-*`、`web-backend-ssh-sftp-*` 与 `web-backend-wsl-bridge-*` 检查，执行器只接受全部 allow/deny/零副作用检查均通过的组合。仅有 peer 解析或 OpenSSH 拒绝记录不能计为 SFTP 传输或 WSL Bridge，也不能替代 Windows、Web 或远端工具授权证据。

**Web 认证。** ACC-HOST-018 在 Chromium 中打开实际安装包的设置卡，选择 Enhanced、重载、确认偏好保留，再切回 Native，并核对实效标记。ACC-PLAT-016 在混装和不支持版本的 Web 子进程结束、输出流关闭后读取拒绝诊断。启动 URL 先到不代表诊断已输出，输出溢出或清理超时不能判为成功。

**受管观测。** [只读核验器](../../scripts/lib/managed-capability-proof.mjs) 从隔离管理进程附着的 `managedSource` 读取证明。`inspectManagedEvidence()` 从独立授权渠道取得管理主体、批准依据摘要和原件索引摘要，`readManagedEvidence()` 交付索引原字节。核验器复核授权未变、执行人与观察者独立、同一提交和树、封存记录与事件归档摘要，并按同一 Profile、HostRun、绑定、部署、代次、登记及能力上下文复算正负事实。只读接口不签发授权，也不从候选、环境变量、参数或归档选择信任来源。

**受管操作证据。** 同一只读索引的 `denials` 逐项绑定原始记录内单标签的允许和拒绝检查，归档中各有一条独立 `managed-observation`。核验器逐条比对观察者、检查 ID、时间、结果、上下文和拒绝前后副作用摘要。标记为夹具的观察、跨运行复用的操作归档和仅含结论的记录都不能供证。

- `identity.root` 从原登记拼写重新取得授权目录，按[物理锚](../target/architecture/storage-v1.md)的当前实现，分别以 Darwin 卷 UUID、完整 FileID 及卷能力位，Linux 唯一卷映射、挂载命名空间及 ext4 导出句柄，Windows 卷 GUID、完整 FileIdInfo 及 NTFS 日志连续性复算登记摘要。用区分大小写的分段摘要复算路径。正反两次均核对当时的目录、句柄和挂载。Darwin 复算直挂或 firmlink 同一目录，Linux 核对两次挂载号、fd、ext4 设备、受信卷映射与块设备，Windows 从盘根逐段核验拼写、句柄、重解析标签、删除状态和末段完整身份。临时编号不参与持久锚。缺少当次关联的旧观察只保留 `portable`，相互矛盾的观察拒绝。反例分别撤去必要能力位、引入重复卷映射或中断日志连续性，要求 `identity-unverified` 且未发布正授权。该项不证明叶对象或文件写能力。
- `host.confirm` 只核对[受管根变更](../../src/production/managed-change.ts)新增计划的 `ConfirmRoots` 入口。程序、安装回调、实际调用、用户看到的计划、重新取得的计划与[一次确认绑定](../../packages/application/src/use-cases.ts)须对应，签发和唯一消费须在有效期内，交互及 nonce 不得跨记录复用。设置或工具审批替代确认须返回 `confirmation-required`，未调用受信回调，无签发、无提交。交互与凭证标识仅保留摘要。能力规则不区分具体入口，单条新增观察不能覆盖其他敏感操作或签发其凭证。核验后保留原件和 `portable` 记录，`host.confirm` 仍为 `UNVERIFIED`，同条有效的必需能力与目录身份证据分别核算。
- 两项按实际模式和上下文独立取证，不计入六项必需能力。其他需要受管证明的操作仍缺独立实证时保持 `UNVERIFIED`。[专项测试](../../tests/engineering/capability-inputs.spec.ts)中的管理来源均为隔离测试替身。

**接入与失败。** 获准管理进程向 `check-capabilities.mjs` 的 `main(argv, root, managedSource)` 传入同一来源以生成和核验目录。正式核验与三平台聚合分别通过 `checkFormalCertification(root, { profile, managedSource })` 与 `verifyS66Evidence(directory, { sha, tree, runId, attempt, profile, aggregate, requireCertified: true, managedSource })` 在原件上重算。普通 Host 观察只可作为 `portable` 保留。两种模式均须具备独立实证才可获得 `native` 证据等级。无独立来源或缺少任一必需实证时不能通过正式门禁。按目标、模式及包分别报告未执行与未验证项，不改变认证分母。

**能力注册表。** 默认生成器以 `checkCertificationRegistry` 的逐目标裁定为准。未认证目标的部分 PASS 保留上下文、原始证据和链接，规则仍为 UNVERIFIED。只有正式分母全部通过且输入无错误时，才从同一已认证目标的证据生成正向规则。单平台可保留已认证目标的裁定和证据链接，不能发布全局支持声明。 `capability-inputs.mjs` 读取已校验封存记录，仅接受绑定当前 commit/tree 与当前 manifest 的 PASS，并映射到目标上下文/证据；TUI `SOURCE_MAPPING_UNVERIFIED` 记录保持未验证上下文，npm-provenance `verified` 记录可参与认证。`capability-catalog.mjs` 的 `generateCatalog` 生成注册表，`runSixGates` 依次执行 schema、completeness、evidence、condition、consistency、regression；`check-capabilities.mjs generate --allow-not-run` 在缺少真实运行证据时诚实生成含 UNVERIFIED 的目录，`check` 报告缺口并失败。

脚本 `requireCapabilities` 对代理 PTY 启动要求 `pty.snapshot`。持久 PTC 再提交另需 `run.covered` 为真，执行端仍须独立验证。

**Darwin 和 Linux CLI。** 手动 CI 对两个已安装包执行 Native 案例和实际后端检查，完整执行计划和独立复算均须通过该平台的 CLI 目标。选择 OpenSSH 或 ssh-sftp 时，各案例先独立验证自身允许、拒绝与零副作用，再验证本机 OpenSSH、四个精确版本 SSH peer 及连接拒绝。ACC-PLAT-018 的 Seatbelt 检查仍只在 Darwin 执行。ssh-sftp 观察在私有临时目录中创建一次性密钥，仅允许本机回环、固定主机密钥和只读 SFTP 子系统。由已安装包的客户端读取随机内容、验证摘要，拒绝删除后复验文件，停止子进程并清理目录。仅有 peer 解析或 OpenSSH 拒绝记录不能计为 SFTP 传输，也不能替代 Windows、Web 或远端工具授权证据。

**正式门禁与 CI 证据。** `check-formal-certification.mjs` 重新校验 Git 身份、双制品 manifest、当前 profile 的全部目标认证覆盖与能力六关/证据链接，不写任何文件。CI 的 `releases` 在 Linux 只构建一次双制品。构建与工具链平台保留 Linux，执行平台由运行进程和封存记录分别核验。三平台 `s66` 在校验提交、树、字节数与 SHA-256 后重定位制品路径，复验隔离、安装、真实生产组合与卸载。重构分支 dispatch 在 `s66` 同一作业内先运行 CLI 车道，再准备 Playwright、pinned TUI tarball、npm provenance 验证、官方 Desktop rc.5 制品（macOS/Windows）和 Windows disposable guest，执行 `run-native-certification.mjs` 收集 Web/Desktop/TUI native 与 Enhanced 证据；`gate` 在合并三平台封存记录后重算能力目录与 aggregate formal certification，重构 profile 必须全部认证通过，不能以普通工程 CI 成功冒充发行认证。Linux Desktop 无官方制品时不进入 rc.5 profile 并在 `full` 中保留 BLOCKED。汇总时还要逐包比对三平台原始字节摘要。总门禁的 `--aggregate` 逐条复验索引、不可变记录、事件归档、构建摘要及 CLI 探测引用，按 profile 槽位重算各分片裁定与联合覆盖，上传 `s66-coverage`。按[分支基线](../development/verification-gates.md)运行，重构分支以 `dsh-0.2.2-rc.5` profile 覆盖 11 个目标；main 与未知 ref 保持 `full` 19 目标。执行认证车道后生成诚实能力目录与门禁报告，再由 `verify-s66-evidence.mjs` 校验三平台同提交证据：main/未知 ref 只接受带真实封存记录引用的诚实部分认证，重构 profile 要求完整认证，拒绝伪造认证、跨提交/树、缺失或过期证据及能力门禁失败时的 `SUPPORTED` 声明。

## 失败与安全边界

- **构建键。** 本机从 `.engineering/build.json` 定位双制品。只有 CI 的 `s66` 作业使用[重定位记录](../../scripts/ci/shared-pair.mjs)，该记录按运行号及尝试号隔离，绑定共享 Linux 构建键和重定位后的清单摘要。两种路径均按构建输入、平台、架构和 Node 主次版本复算构建键，核对构建工具链及其运行标志。缺件或失配不按文件时间改选。
- **身份与工作树。** dirty 树、提交/tree 不匹配、过期或缺失双制品 manifest、tarball SHA-256/字节数/来源不匹配、运行时身份不符均前置拒绝；封存前与重开时复核双包原件及构建输入。Core 仅取 `normalized.coreDigest`，各包的 Provider 仅取 `normalized.scopedDigest` 或 `normalized.aliasDigest`，不能用构建输入或库摘要替代。构建标志按构建机计算，每条运行记录的标志另按同一构建键及实际 Node、ABI、平台和 CPU 架构重算。独立 smoke/artifact 门禁同样拒绝与当前 checkout 提交、树不一致或 dirty 的保留双制品清单，要求重新运行 `build:artifacts`，不再用旧字节通过。
- **Desktop 单实例。** 比较两次启动前后的进程、监听端口和配置摘要。仅计入实例进程树和 POSIX 启动进程组的 TCP 监听端点。两次均须观察到原实例的 CDP 监听，进程号不作为端口。
- **子进程隔离。** 制品 staging 使用短路径临时目录；子进程环境删除凭据/令牌变量并禁止重新引入；驱动在缺少真实 Desktop/TUI/平台/制品前置条件时返回 blocked/not-run/UNVERIFIED，不伪造 PASS。
- **记录与覆盖真实性。** 记录摘要规范化并校验检查项形状（deny 需拒绝码、side-effect 需零副作用）；跨目标、跨 commit/tree、跨制品或陈旧记录被拒绝；覆盖从槽位重新计算，不允许部分记录外推为整个目标认证。
- **能力声明约束。** 无封存 PASS 证据时所有能力保持 UNVERIFIED；6 个强制能力由每个真实 Host 运行的封存检查逐项证明，`capability-surfaces.json` 的 docs/UI 矩阵与编译状态一致；`SOURCE_MAPPING_UNVERIFIED` 上下文永不 SUPPORTED/CONDITIONAL；已知 UNSUPPORTED 不能被无证据规则覆盖；正式门禁拒绝 dirty 树、当前 profile 未全部认证、能力门禁失败或证据链接不匹配的声明。
- **证据校验。** `verify-s66-evidence.mjs` 要求三平台齐全、同一 `GITHUB_SHA`/Git tree、`runId`（规范正十进制字符串）和 `attempt`（正安全整数）、摘要/依赖图一致及必需报告通过；重算并核验隔离摘要、隔离报告零测试模块、独立 npm 安装记录与 artifact parity；拒绝伪造 `certification=true`，部分认证目标必须携带真实封存记录引用。`s66-meta.json` 按平台独立记录 runner 的 `platform/arch/node/abi/osBuild`，聚合保留这些字段与工作流身份。离线复核显式提供已核实的 `GITHUB_RUN_ID` 与 `GITHUB_RUN_ATTEMPT`，不能从分片反推。正式模式同时要求 `--aggregate` 与 `--require-certified`，禁止覆盖已有元数据或聚合文件。
- **分片重算。** 每个平台在传输前绑定 `dual-manifest.json` 与 `certification/index.json` 的原始字节摘要。聚合时逐分片复验原件、封存记录与归档，按实际 tar 成员复算 Core 及各包指纹。`s66-coverage.json` 保留 profile、各分片元数据与清单、索引摘要、构建键、输入和库摘要、双包身份及各强制能力的逐项结果。
- **记录与能力目录完整性。** 封存记录按归档路径重新读取并核对 SHA-256；能力目录 schema 拒绝未知/重复定义，正式门禁在非 schema 诊断时补全 schema 失败信息；TUI 源码映射未验证目标永不写成已认证。

## 兼容性与限制

- 未修改上游 deepseek-harness、公开 exports、默认关闭状态、兼容 allowlist、授权模型、存储格式或冻结验收分母；认证设施不进入产品运行授权路径。
- 2026-12-24 的 rc.5 profile 收敛与真实 Host 驱动整改（候选提交见 [本轮报告](../reports/2026-12-24-stage-6-distribution-certification-rc5-convergence.md)）补齐了版本化 profile、Web 远程后端真实验证、Windows TUI 平台专项、官方 Desktop rc.5 provisioning、macOS/Windows Desktop 与 macOS native CI、以及 stale 双制品拒绝。当前真实证据、能力目录与正式门禁结果以该报告与同提交 CI 证据为准，不在此页复制运行数字。
- **Enhanced 激活**按维护者决定不自动重启：Web/Desktop 的设置卡选择 Enhanced 后显示重启提示弹窗，TUI 设置面展示 Desired Mode 与重启指引，驱动在真实 Host 上验证提示与偏好持久化，不以环境变量、磁盘文件或伪造 claim 充当激活。**Linux Desktop** 没有上游官方制品或打包目标（同一 `desktop-publish-targets.ts`/`desktop-build-paths.mjs` 拒绝 Linux target），`CT-desktop-linux-rc5` 保持 BLOCKED，并且已按维护者授权从 rc.5 profile 排除（不删除 `full` 中的历史目标，也不伪造 Linux Desktop 证据）。
- TUI 源码映射不再固定为未验证：npm [发布证明](https://registry.npmjs.org/-/npm/v1/attestations/@deepseek-harness-tui%2fdsh-tui@0.20.2)指向 `refs/tags/v0.20.2` / `55b33aea793f34e3cab48a5579f3e7595031e72e`，与 ACC-HOST-017 的开发适配基线 `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0` [相差 82 个提交](https://github.com/ccch1mneyyy/dsh-TUI/compare/55b33aea793f34e3cab48a5579f3e7595031e72e...cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0)；CI 通过 `npm audit signatures --omit=optional --include-attestations` 验证 tarball 的 SLSA attestation 后，驱动记录 `source: verified` 与 provenance 摘要，开发适配基线只作为独立字段保留，不替代 npm 包。若 CI 无法验证 provenance，记录保持 `SOURCE_MAPPING_UNVERIFIED` 且不计认证。S6-6 的正式关闭仍受 Enhanced 激活、Linux Desktop 等外部前置与同提交三平台 CI 约束，需维护者复审。TUI 0.20.2 的八语面板责任不等同于要求宿主产生八种语言的完整界面：`zh`/`en` 必须显示本地化文案，其他 locale 必须安全降级且无裸键或崩溃。

### 重构分支手动取证

手动 CI 对三平台 CLI 逐一复算双包覆盖。Windows 只在 GitHub 托管的临时 runner 上准备 WSL2 和只读 SFTP 样本。正式包和别名包都从当前模块所属的安装目录读取 Bridge 启动脚本与部署文件，禁止从相邻包回退加载。原生 OpenSSH 与已安装 Bridge 分别读取、尝试删除并重读校验；Bridge 还必须拒绝过期绑定。缺少后端或没有实际拒绝证据时不得通过。

重构分支的独立任务从冻结需求读取 Linux、Windows Web 和 TUI 的 Native 用例，使用同一候选双包、rc.5 CLI、Chromium 与摘要固定的 TUI 发布包。Windows 通过 ConPTY 运行 TUI，在同一临时虚拟机上按包摘要关联 B9 安装前的启动拒绝和安装后的受限写入。Linux 取证目录在 /tmp 以外，避免被 bwrap 隐藏或被 Landlock 临时写权限覆盖。Web 先验证无会话界面，再创建会话验证授权。任务保存逐例结果与封存记录，BLOCKED 不计覆盖，FAIL 阻止 gate。独立任务的结果需另行合并复算，不改变 TUI 源码映射、Enhanced 激活及正式认证条件。

## 代码与验证入口

- 核心实现：[`packages/distribution/src/internal/certification.ts`](../../packages/distribution/src/internal/certification.ts)、[`scripts/lib/certification.mjs`](../../scripts/lib/certification.mjs)、[`scripts/lib/certification-requirements.mjs`](../../scripts/lib/certification-requirements.mjs)、[`scripts/lib/certification-execution.mjs`](../../scripts/lib/certification-execution.mjs)、[`scripts/certify-host.mjs`](../../scripts/certify-host.mjs)、[`scripts/run-certification.mjs`](../../scripts/run-certification.mjs)、[`scripts/check-certification.mjs`](../../scripts/check-certification.mjs)、[`scripts/lib/tui-provenance.mjs`](../../scripts/lib/tui-provenance.mjs)、[`scripts/ci/verify-tui-provenance.mjs`](../../scripts/ci/verify-tui-provenance.mjs)、[`scripts/lib/capability-inputs.mjs`](../../scripts/lib/capability-inputs.mjs)、[`scripts/lib/capability-catalog.mjs`](../../scripts/lib/capability-catalog.mjs)、[`scripts/check-capabilities.mjs`](../../scripts/check-capabilities.mjs)、[`scripts/check-formal-certification.mjs`](../../scripts/check-formal-certification.mjs)、[`scripts/ci/verify-s66-evidence.mjs`](../../scripts/ci/verify-s66-evidence.mjs).
- 配置与声明：[`scripts/acceptance/certification-profiles.json`](../../scripts/acceptance/certification-profiles.json)、[`scripts/certification/lanes.json`](../../scripts/certification/lanes.json)、[`scripts/certification/capability-surfaces.json`](../../scripts/certification/capability-surfaces.json)、[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)。
- 驱动：[`scripts/lib/certification-drivers/web.mjs`](../../scripts/lib/certification-drivers/web.mjs)、[`desktop.mjs`](../../scripts/lib/certification-drivers/desktop.mjs)、[`tui.mjs`](../../scripts/lib/certification-drivers/tui.mjs)、[`cli.mjs`](../../scripts/lib/certification-drivers/cli.mjs)、[`remote-fixtures.mjs`](../../scripts/lib/certification-drivers/remote-fixtures.mjs)。
- 工程测试：[`tests/engineering/certification-profile.spec.ts`](../../tests/engineering/certification-profile.spec.ts)、[`artifact-parity.spec.ts`](../../tests/engineering/artifact-parity.spec.ts)、[`certification.spec.ts`](../../tests/engineering/certification.spec.ts)、[`certification-execution.spec.ts`](../../tests/engineering/certification-execution.spec.ts)、[`certification-coverage.spec.ts`](../../tests/engineering/certification-coverage.spec.ts)、[`certification-web-cases.spec.ts`](../../tests/engineering/certification-web-cases.spec.ts)、[`certification-desktop-cases.spec.ts`](../../tests/engineering/certification-desktop-cases.spec.ts)、[`certification-tui-cases.spec.ts`](../../tests/engineering/certification-tui-cases.spec.ts)、[`certification-cli-cases.spec.ts`](../../tests/engineering/certification-cli-cases.spec.ts)、[`capability-catalog.spec.ts`](../../tests/engineering/capability-catalog.spec.ts)、[`capability-inputs.spec.ts`](../../tests/engineering/capability-inputs.spec.ts)、[`s66-evidence.spec.ts`](../../tests/engineering/s66-evidence.spec.ts)；Registry 脱敏回归 [`tests/registry.spec.ts`](../../tests/registry.spec.ts)。
- 本轮独立审计：见 [最终审计报告](../reports/2026-12-22-stage-6-distribution-certification-final-audit.md) 与 [自审记录](../reviews/2026-12-22-stage-6-distribution-certification-final-audit-review.md)。
- 命令入口：`pnpm certification:certify`、`pnpm certification:run --lane artifact|status|lanes`、`pnpm certification:check`、`pnpm capabilities:generate`、`pnpm capabilities:check`、`pnpm certification:gate`、`pnpm acceptance:stage-exit --stage S6-6`；候选验证记录见 [S6-6E/F/G 实施报告](../reports/2026-12-22-stage-6-distribution-certification-execution-capability.md) 与 [自审记录](../reviews/2026-12-22-stage-6-distribution-certification-execution-capability-review.md)。
