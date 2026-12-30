---
schema: 1
id: dev-stage-6-testing
type: development
status: current
lang: zh
date: 2026-12-30
---

# Stage 6 测试设施

## 用途与前提

本文拥有 Stage 6 的测试设施、平台安全脚手架和同提交证据门禁。基线固定为 DSH `0.2.2-rc.5`；已签名设计提交为 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e`，入口提交为其直接子提交 `d7f94f2740ce29b075cd5be1dcaafa8759240038`，冻结目标基线提交为 `b8b6cc95108d5e6431540e040065c4886e457d2d`。工程入口、workspace、导入、覆盖率和证据语义由[Stage 6 工程基座](../reference/stage-6-engineering-foundation.md)拥有。

## 操作流程

### 命令与门禁

按 [CI](../../.github/workflows/ci.yml) 在仓库外独立临时目录安装精确 Host。只核对顶层 CLI 版本不足以排除混装。还需从 Host 实际入口核对可见的必需包、可选包及启动时兼容报告。遇到 405 或 TUI 命令未注册，先排查父目录依赖，保留原始失败并在独立安装中复跑，保持 enforce。

登记进程排他创建 `.engineering/acceptance/.record-lock`，持有至前序核验、新记录检查、不可变副本写入及索引发布完成。锁已存在时停止登记，不自动抢占。中断时先确认原进程已结束，保留全目录并核验索引与原件，核实无其他写入方后移除遗留的空锁目录。副本已存在但索引未发布时只允许按原输入逐字节相同地续登。拒绝断言须明确记录是否无副作用。实测产生副作用的记录仅能作为失败留档，不得接受为通过。

独立登记通过后运行 `node scripts/transfer-acceptance.mjs export <新目录>`，按平台保存输出目录和独立保管的 indexSha256。在匹配规格且没有活动登记的干净检出执行 `node scripts/transfer-acceptance.mjs import <目录> <摘要>`，可追加目录与摘要对。先校验分片、事件、回执、重试和不可变副本，再发布登记。不得覆盖已有目录。旧规格按原提交单独保存和恢复。每份证据上限 8 MiB，每片索引上限 16 MiB。登记和移交均按紧凑 JSON 的实际 UTF-8 字节依序计量。单片沿用原索引。超过 16 MiB 时，在同目录写入以摘要命名的平面索引，最后原子发布仅含 schema 和有序 parts 摘要列表的根索引。每份根索引绑定 2 至 64 片，不允许嵌套、重片或空片。恢复须校验外部保管的根摘要及每片摘要，再跨片验证重试顺序、原始观察和不可变记录。原始平台归档另留。

每批恢复仅在本次校验内复用已核验的 Git 对象，结束前重新比较规格。每条记录仍须单独校验树、原件、事件及不可变副本。受损前序不能支持重试。产品对账使用同一份已校验记录，所有已接受的 Stage 6 运行都须落到必需组合，不能借其他组合的执行身份自审。CI 回执须有且仅有一个成功的 gate 作业。

产品对账先重算 Host 构建图摘要，再按当前构建键查找双包，核验干净提交、源码树、隔离结果、包内容与构建图来源。认证登记与产品运行只使用这次核验的同一份双包清单，校验构建输入和输出摘要，拒绝并列的包集合或替代构建键。缺件或错代阻断验收，不按修改时间回退到其他清单。通过这些检查仍需真实进程调用及独立复核。

正式候选复核按[独立运行证据](../reference/stage-6-engineering-foundation.md#独立运行证据)核对逐组合清单、同次 CI 和独立身份。旧尝试、已撤销记录与失败分支仍须保留。复核附件由外部保管，另行固定摘要。

### 运行前核对组合与测试位置

现场测试排期与单次报告核对见[外部实证清单](./stage-6-external.md)。

先按[逐例选择表](../../scripts/stage6-trace/product.json)和冻结登记核对适用范围。[追踪模块](../../scripts/lib/stage6-trace.mjs)的 `stage6ProductTrace()` 分别返回设计展开、断言、义务、伴随原件要求和 `scope`。独立复核人核对原始前提和七轴选择，以 `JSON.stringify(scope)` 的 UTF-8 字节保存清单，不追加换行，另行保管摘要。执行方用 `assertStage6Scope(scope)` 比对原件。两包分别取证，无直接 CT 的用例保留空目标。检查清单一致性不能代替逐例的真实观察和独立复核。

`stage6ReferenceTrace()` 按[观察索引](../../scripts/stage6-trace/observations.json)定位新增入口、共享断言、运行义务、原生观察与已定位的历史测试。`assertStage6Declaration(observation)` 可重验声明、条件和选定的断言。检查源代码的结果只用于定位，`partial` 仍需补齐观察，`context-only` 仅提供相邻行为的线索。修改相关测试后运行 `pnpm acceptance:test`。若定位失效，须复查实际行为及平台条件，保留原关联和差异依据。

历史来源核对需要完整 Git 历史。`stage6SourceTrace()` 从原签认树读取入口对象，逐项核对冻结关联和[非测试来源](../../scripts/stage6-trace/sources.json)的当前锚点。保留原路径、对象、断言和当前来源摘要。来源引用不能证明产品行为已执行。

用 `stage6HistoryTrace()` 按原顺序读取所有历史关联。对于原测试名无法解析的条目，[逐项索引](../../scripts/stage6-trace/history.json)给出选定声明、条件和检查位置。以每条关联的 `focus` 和 `relationNow` 判断可对照的断言，索引从零开始。相邻声明可同时出现，不能据同一文件中其他用例的定位推定当前断言已覆盖。原始 `testNameStatus`、跳过和实际运行结论分别保留。

运行 `node scripts/check-stage6-product.mjs` 输出逐例、逐断言的状态与摘要、义务关联和全量设计展开。执行人、复核人、原始描述和本机路径仅供独立管理方在私有环境核对。缺少正式身份或独立复核时以非零退出。命令行可传入独立复核 JSON 路径及从独立可信渠道取得的 SHA-256 检查附件，字段以[核对脚本](../../scripts/check-stage6-product.mjs)的 `readReview`、`verifyScope` 与 `verifyCombinations` 为准。完整对账由独立管理进程按[受管观察核验](../architecture/distribution-managed-observation.md#代码与验证入口)调用 `reconcile`。复核方负责逐组合适用性、原始观察、拒绝副作用、同提交 CI 和四域报告的真实性。不得使用执行者自行生成的摘要充当授权。脚本只做对账，维护者另行签认。

Stage 6 组合裁决要求显式 PASS。必需、可选及排除组合均复用登记的轴、目标与版本校验。冻结矩阵已排除的目标须以 excluded 和原 exclusionCode 对应目标及版本，不可转作运行记录。同一目标及轴下，按已校验的验证类别、运行变体和制品摘要区分双包观察，不得重复同一组合或与可选、排除裁决重叠。逐断言输出运行编号、观察摘要、结果与重试覆盖状态。用例失败只标记实际失败的断言，其他断言必须经过完整复核才能通过。执行者和复核者字段不得带首尾空白。生产图从 registry 入口追踪，其他独立入口不能补足缺失模块。Web HOST-001 校验 HTTP 200、server-response 与请求编号对应，再核对错误与响应数据。

复核目录在 JSON 同级提供 blobs 子目录，以内容 SHA-256 为文件名，存放有界的 UTF-8 复核报告、原始观察、独立副作用检查和排除依据。ci.evidenceSha256 关联同提交 GitHub Actions 导出的 databaseId、headSha、workflowName、conclusion、jobs，必须包含成功的 gate。hostGraphDigest 关联实际构建的 host.json。图中只计生产入口可达且有渲染字节的模块，仍须复核真实调用。平台 CI 存在独立索引时另存 stage6-product 分片，保留运行尝试编号；没有索引时不会生成虚假运行。

Web 的模式往返检查在页面首次导航前注册欢迎对话框处理器，重载沿用同一处理器。选择 Enhanced 和恢复 Native 均须观察到本次保存模式的重启提示。保存偏好不证明已完成激活。

当前双包认证从归一化来源记录读取 Core 指纹，并单独比对构建输入和 `lib` 摘要。三平台重算要求规范、实测提交和制品来源均属于同一候选。来自另一构建的记录不能补足槽位。

TUI 认证槽位继续绑定前端 `0.20.2`。驱动从实际 CLI 入口解析 DSH 包并核对声明的可执行文件，以唯一的 `tui-dsh-backend` 检查封存后端版本。能力目录的 `hostVersion` 取自 TUI 包，`dsh` 取自该检查。登记重算、能力目录生成和三平台聚合均核对后端与所选 profile 的基线。缺失该观察的历史记录须重新采集。

ACC-HOST-023 需要 DSH_CERT_BARE_DSH_TARBALL 指向裸 DSH 基线包。TUI 预检核对冻结 npm 完整性，实际传入替代包、同名改包、错误摘要及来源文件，记录各拒绝结果及配置目录前后摘要。TUI 添加根目录须从最新完整报告读取精确路径、数量和只读状态。命令拒绝比较前后报告，来源探针不能替代命令拒绝。Web 面板对客户端传入 storePath、effectiveCwd 的请求采集拒绝与操作前后状态，链接只记录目标摘要，不跟随。无法读取或截断时不得推断零副作用。

同一目标和七轴组合只登记一种适用性。未审结的重试分支阻止关闭。已经独立接受的重试只结清它所引用的失败链，保留历次运行原件。

Linux CI 的 Authority 正向样本使用新建 ext4 卷，避免将宿主镜像的重复 UUID 当作可信身份。版本组、Node 26 和 S6-4 各自在测试步骤内加载[卷准备脚本](../../scripts/ci/authority-volume.sh)，等待 udev 完成后使用 DSH_AUTHORITY_FIXTURE_ROOT，步骤退出时卸载卷。S6-2 的同 UUID 双卷仍须单独验证拒绝。原生认证跨步骤复用所在作业的独立卷。

`releases` 在同一提交上执行 `acceptance:check`、`acceptance:test`、`acceptance:evidence`、`acceptance:migration`、`acceptance:matrix`、`workspace:check`、`workspace:build` 和 `coverage:check`。每条命令必须先成功退出，随后生成唯一 `ci-foundation-checks` 证据。`gate` 校验每个必需命令的 SHA、平台和成功状态；缺失、失败、重复、额外命令或身份不匹配均拒绝。CI 与 harness 入口统一经 `pnpm ci:platform-lanes`、`pnpm harness:platform-safety` 和 `pnpm ci:platform-evidence` 调用，避免绕过 Task Registry。`platform` 与 `gate` job 都固定安装 pnpm `11.25.0` 和 Node `24.22.3`。

本文用逻辑名指代 CI 工件。实际名称在逻辑名后追加 `-<sha>-<run_id>-<run_attempt>`，各次尝试分别保留。汇总时先按本次尝试下载，逐个目录核对平台、版本组和双制品证据集合，再还原逻辑名。需重跑时完整重跑工作流，禁止把上次成功的分组并入新尝试。

以 `develop` 为目标时，基础命令、平台与版本的结果还须逐条匹配本次提交、运行编号、尝试号和计划镜像。分组测试报告的 `identity.runId` 为 `<sha>-<os>-group-<group>-<run_id>-<run_attempt>`。镜像选择见[兼容矩阵](../reference/compatibility-matrix.md)。

平台安全矩阵只声明 darwin、linux、win32 的源树安全脚手架和对应 POSIX 进程组或 Windows Job Object 后端；制品认证不因源码夹具执行而变为通过。完整认证明确保持 `NOT_RUN`；CI 只运行真实子进程的正常退出、超时回收、crash-point 和 refusal fixture，并上传逐平台证据。身份步骤校验签认设计、入口父提交和到当前提交的祖先关系，不把未配置信任签名人的 `%G?` 状态当作密码学验证。平台证据也由 `gate` 校验，不能用脚手架成功冒充认证通过。

CLI 与 Web 驱动读取 `dsh --version` 时，只采信正常退出且标准输出仅含一个版本号的结果。警告、标准错误中的版本或多行版本不能证明运行时身份。Web 无法取得精确版本时阻断。

### S6-6 双制品与阶段退出车道

[产品对账](../../scripts/check-stage6-product.mjs)先核对裸包、Registry 兼容行和私有启动器各自的输出文件、入口标记与源模块，防止多个入口名指向同一个有效块。随后分别遍历 Host 静态与动态导入，逐入口核对安装桥接、启动器、安装器、组合根、Owner、Follower、IPC 和 SQLite 的非空输出。模块记录必须与所在块的成员清单相符；两处任一列出测试夹具均阻断。图可达不证明实际调用、旧写入方停用或保护交接。

[CLI 驱动](../../scripts/lib/certification-drivers/cli.mjs)在普通安装后解析 `headless --dump-config` 的 YAML 行，按[冷启动组合](../architecture/local-workspace.md#组件与依赖)核对双原生 Provider、当前制品的行序、裸包锚点与禁用的 Auto Review。历史 Registry、混装或重复行均拒绝。这一步只证明普通安装，不为受管命令、迁移、激活或执行准入提供运行证据。

HOST-019 与 HOST-025 用 `runBounded` 执行有限时长的普通配置读取，按[资源合同](../contracts/engineering-resource-governance.md)回收所属进程树。中断、超时、输出溢出或回收异常后仍比较工作区、隔离 DSH 目录（含安装树）、原包与暂存包。快照按相对路径和文件摘要比对，符号链接只比较链接本身。只允许首次生成精确路径 `profiles/headless/cordis.yml` 且内容符合两版 DSH 的空 `PROFILE_ROOT_CONFIG`。超出遍历或读取预算、读取不完整、回收未确认时均不得声称未变。

监督器以 `interrupted`、`timedOut`、`cleanupVerified`、`reclamation` 字段交付首次中断与回收回执；诊断文本不参与停止确认，路径关键字不能改写退出码或首因。[清理回归](../../tests/engineering/certification-cli-cleanup.spec.ts)与[回执分类回归](../../tests/engineering/certification-cli-receipt.spec.ts)核对首因与清理错误分列；仅凭关闭事件或诊断全串相等不能确认停止，未确认时 `cleanup.ok` 与 `processStopped` 为 false、未见写入记 `not-run`，`cleanup.errors` 与观察用固定分类，不带私有路径。普通 `runCase` 缺私有部署交接即 blocked。

HOST-019 在 rc.5 和 alpha.4 各自的专用空 Store、隔离主根与空候选目录运行。受管 POSIX 子进程在 [serveInstalledHost](../../src/production/launcher.ts) 捕获部署方法前绑定[取消探针](../../scripts/lib/certification-drivers/cli-plan.mjs)的 `confirmRoots`，保留部署方的 `lookupApproved`。在 `start` 内用同一会话调用 `run`。探针只发起一次 `/add-dirs`，核对挂起的计划、请求与初始视图，再通过 `planPending` 通知隔离终端发送 Ctrl-C。未到挂起就退出时通知为 false。子进程收到 SIGINT 后用同一命令服务取消原计划。核对确认信号中止、取消应答、原命令错误码、目录戳及其直接条目和前后视图。用独立时限查原请求回执，迟答无效，丢失答复且查不到回执时仍为未知，禁止重交。后读失败须保留已见提交、矛盾应答或目录变更。管理进程确认退役后用 `inspectRetiredCliStore` 只读检查修订、提交、回执、消费、授权与成员。独立复核仍需实际终端中断、退出码和副作用原件。Windows 控制台另验。

`CT-cli-linux-alpha4` 的两个用例各按 scoped 和 alias 分开核验。Enhanced 先检查普通冷安装，再由独立管理方提供双模式批准、期望版本和重启确认。[管理入口](../../scripts/lib/managed-installation.mjs)的 `manageCertifiedProfile` 目前只接受 rc.5，不能据此给 alpha.4 调用 [activateEnhanced](../../packages/distribution/src/internal/supervisor.ts)。运行 `pnpm exec vitest run tests/engineering/certification-cli-cases.spec.ts tests/engineering/certification-cli-plan.spec.ts` 核对路由、错误分类及取消协议。夹具不计入正式认证。

`releases` 在干净的 Linux 检出上用 `build-artifacts.mjs --fresh` 构建一次，封存两个原包、清单、构建输出、`builder.json` 与 metafile。三个 `s66` 作业下载同一尝试的 `s66-candidate`，由 [shared-pair.mjs](../../scripts/ci/shared-pair.mjs) 核对提交、树和包字节后在本机暂存。

`s66` 在 darwin、linux、win32 原生 runner 上使用 Node `24.22.3`，运行 `workspace:build`、`check:artifact-parity`、`check:production-isolation`、`smoke:packed:dual`、`smoke:packed:dual:behavior`、`verify:packed:lifecycle`、`certification:run --lane artifact`、`certification:run --lane lanes`、`verify-tui-provenance.mjs`、`run-native-certification.mjs`（重构分支 dispatch：Playwright、pinned TUI、官方 Desktop rc.5 制品与 Windows disposable guest 下的 Web/Desktop/TUI 真实 Host native/Enhanced 证据）、`check-capabilities.mjs generate --allow-not-run`、`capabilities:check`、`certification:check`、`certification:gate` 与 `acceptance:stage-exit --stage S6-6`，并把真实 tgz、归一清单、溯源/隔离报告、packed 行为与生命周期报告、阶段退出、可执行认证车道、能力生成/六关与正式门禁报告写入 `s66-evidence-<platform>`。共享 `gate` 将 `s66` 纳入 `needs`，下载三份证据后执行 `node scripts/ci/verify-s66-evidence.mjs s66-evidence --aggregate s66-coverage.json`：校验同一 `GITHUB_SHA`/Git tree、三平台齐全、41/41 迁移与真实运行义务通过、双制品摘要/归一清单/provenance/隔离摘要/三平台依赖图一致、artifact-parity/packed-dual/production-isolation/packed-dual-behavior/packed-lifecycle 报告与必需 artifact checks 全部通过、认证车道/覆盖/能力/正式门禁报告诚实一致；main/未知 ref 允许带真实封存记录引用的部分认证目标，重构 profile 传入 `--require-certified` 并合并三平台封存记录重算能力六关与 aggregate formal certification，拒绝伪造 `certification=true`、跨提交/缺失/过期证据或能力门禁失败时声明 `SUPPORTED`。

三平台报告的原件复算、失败归档和上传条件见[聚合与归档](../architecture/distribution-managed-observation.md#聚合与归档)。

`certification:run --lane lanes` 从 `scripts/certification/lanes.json` 枚举冻结 19 条精确可执行车道并按 profile 选择（重构分支 `dsh-0.2.2-rc.5` 为 11 目标/215 槽位，main 默认 full 19/559），每条调用 `node scripts/certify-host.mjs` 对应当前目标；dirty 树硬阻断，缺少真实 Host/制品/平台前置条件时逐目标诚实返回 `BLOCKED`/`NOT_RUN`/`UNVERIFIED`（退出码 0 仅表示诚实报告完成），不把空组合、替代品或源码测试升级为认证。`certification:certify` 对单个精确目标执行并逐用例经 `persistCertificationRecord` 封存记录；`certification:check` 单独核验当前 profile 的目标与要求槽位覆盖；`capabilities:generate`/`capabilities:check` 只从绑定当前 commit/tree 与当前双制品 manifest 的封存 PASS 记录生成/核验六关，缺少真实上下文/证据时诚实失败并保持 0 SUPPORTED / 55 UNVERIFIED；`certification:gate` 是严格只读正式门禁，要求干净树、当前 profile 全部目标认证与能力六关通过，当前预期失败（rc.5 profile 的 Enhanced 激活与真实 Desktop/平台证据仍未全部取得；Linux Desktop 因上游无官方制品已从 rc.5 profile 排除）。TUI 精确 `0.20.2` 源码映射默认 `SOURCE_MAPPING_UNVERIFIED`，仅当 CI 通过 `scripts/ci/verify-tui-provenance.mjs` 验证 tarball 的 npm SLSA provenance 后才记录 `verified`，否则永不计为认证。S6-6A 的完整生产入口切换仍未完成，因此 `stage-exit` 成功只证明登记、共享逻辑与指定运行义务，不证明完整 Host 制品认证。

```sh
pnpm exec vitest run tests/workflows.spec.ts tests/engineering/process-harness.spec.ts tests/engineering/port-contract-harness.spec.ts tests/engineering/gate-foundation.spec.ts
node scripts/ci/platform-lanes.mjs
node scripts/harness/platform-safety.mjs
```

### 可复用设施

- `tests/support/process-harness.ts` 通过 `runCommand` / Supervisor 拥有真实子进程，限制 stdout/stderr 内存并处理超时、取消与清理。
- `runCrashPoint` 和 `runRefusalProbe` 执行独立 fixture，要求对应标记和非零拒绝退出码。
- `assertPortContract` 的 fake 模式返回 `NOT_RUN`；real 模式在子进程绑定指定 loopback 端口并校验观测值。
- fixture 位于 `tests/fixtures/`，只验证设施本身，不实现 Authority、Registry 或产品业务。

## 检查与预期结果

[能力六关专项](../../tests/engineering/capability-gates.spec.ts)通过显式输入检查原始 JSON、全目录冲突、证据、条件、支持面和回归依赖。静态检查可以省略事实快照。给出快照时须核对条件实际使用的事实，显式过期不能视为省略快照。输入或任一门禁失败时不得返回可用能力。原始分布保留在 `rejectedInput` 供定位，不能计为受管实证。

- CI 与门禁：`.github/workflows/ci.yml`、`scripts/ci/gate.mjs`、`scripts/ci/platform-lanes.mjs`、`scripts/ci/check-foundation.mjs`、`scripts/ci/check-platform-evidence.mjs`。
- 真实平台 fixture：`scripts/harness/platform-safety.mjs`。
- 设施测试：`tests/engineering/process-harness.spec.ts`、`tests/engineering/port-contract-harness.spec.ts`、`tests/engineering/gate-foundation.spec.ts`。
- S6-6 设施：`scripts/build-artifacts.mjs`、`scripts/check-artifact-parity.mjs`、`scripts/check-production-isolation.mjs`、`scripts/lib/build-metafile.mjs`、`scripts/lib/production-isolation.mjs`、`scripts/lib/packed-lifecycle.mjs`、`scripts/verify-packed-lifecycle.mjs`、`scripts/smoke-packed-dual-behavior.mjs`、`scripts/lib/coverage-denominator.mjs`、`scripts/check-coverage-denominator.mjs`、`scripts/check-capabilities.mjs`、`scripts/lib/capability-inputs.mjs`、`scripts/lib/capability-catalog.mjs`、`scripts/run-certification.mjs`、`scripts/certify-host.mjs`、`scripts/check-certification.mjs`、`scripts/check-formal-certification.mjs`、`scripts/lib/certification.mjs`、`scripts/lib/certification-requirements.mjs`、`scripts/lib/certification-execution.mjs`、`scripts/lib/certification-drivers/{web,desktop,tui,cli}.mjs`、`scripts/certification/{lanes.json,capability-surfaces.json}`、`scripts/ci/verify-s66-evidence.mjs`；测试见 `tests/engineering/artifact-parity.spec.ts`、`packed-consumer.spec.ts`、`production-isolation.spec.ts`、`packed-lifecycle.spec.ts`、`coverage-denominator.spec.ts`、`coverage-map.spec.ts`、`capability-catalog.spec.ts`、`capability-inputs.spec.ts`、`certification.spec.ts`、`certification-execution.spec.ts`、`certification-coverage.spec.ts`、`certification-{web,desktop,tui,cli}-cases.spec.ts`、`s66-evidence.spec.ts`。

Web 认证在隔离的 en-US 浏览器中先暂缓同源 `/api/session/create`，记录等待请求数，要求面板显示精确的无会话文案且根列表不存在。关闭面板后放行原请求，等待路由处理完成，再通过 Host API 创建测试会话。不得伪造响应或用已选中的默认会话替代无会话观察。活会话列表等待浏览器实际发出的 list 和根列表可见，核对会话、请求与响应 RPC ID、完整主根及面板显示的路径。

HOST-018 的安装面检查从唯一的 `runtime-*.js` 沿平铺目录中的静态 ESM 导入和转出解析标识符。缺件、越界、链接、歧义入口或解析失败均拒绝。该检查仅补充冷启动、偏好保存、重启提示及伪造请求拒绝的真实观察。

Desktop 在独立用户目录中按实际语言查找插件入口与设置卡片。按 CDP 调用预算等待控件可用，核验本次从 Native 选择 Enhanced 触发的重启提示标题和说明，并在关闭后重验选择未回滚。空态只能证明展示，来源和在线读取能力要求真实会话的成功列表响应及请求关联。提示不证明 Enhanced 已经生效。

## 失败处理

本机目标测试只证明当前主机上的设施行为；Windows Job Object 和另外两个平台仍须由对应 CI 实跑。平台矩阵不运行昂贵的完整认证，也不改变产品版本矩阵或覆盖率阈值。
