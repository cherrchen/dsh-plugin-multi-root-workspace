---
schema: 1
id: dev-stage-6-remediation-ci
type: development
status: current
lang: zh
date: 2026-12-30
---

# Stage 6-R 临时开发检查

## 用途与前提

推送 `develop` 前，按路径过滤条件和末次提交消息选择检查。完整验收须通过同提交的[正式 CI](../../.github/workflows/ci.yml)。候选建立前同步撤下临时工作流、本页和索引引用。

## 操作流程

### 专项回归

用 `[s6r-test]` 或在 Actions 选择 develop 触发[开发检查](../../.github/workflows/s6r-dev.yml)。八个并行作业覆盖 Authority、迁移、Linux 和 macOS 受管启动、Windows 原生 Authority 与受管启动、管理界面和驱动。macOS 启动独占运行器，两台 macOS 均启用原生校验。仅汇总同提交、同次尝试的八份摘要。两个面板套件的四项迟到回执及一项仅移除 SSH 登记须各通过一次。Linux 独立 ext4 卷、macOS 和 `windows-2025` 的 [Owner 登记回归](../../tests/integration/authority-owner.spec.ts)核对同代幸存域及接管后的重新登记，跳过、重复或未通过均阻断作业。

三端[原生激活夹具](../../tests/support/inherited-native.ts)的每次独立面板修改共用一个 20 秒信号完成提交和刷新，回执查证另限 3 秒，整例限 60 秒。`native-fixture` 的 `native-refresh` 记录仅含阶段、固定结果、耗时和检查标志。须注入一次刷新失败，回执关联唯一提交，读回只读状态，拒写且文件不变。取消或超时不能代替验证，缺记录时不能按总耗时推断原因。

三个系统的 Authority 作业逐项核对[Owner 清理](../../tests/integration/owner-cleanup.spec.ts)的十一项和[装配清理](../../tests/integration/authority-host-cleanup.spec.ts)的十七项。Linux 与 macOS 核对[租约竞争](../../tests/integration/platform-lease-contention.spec.ts)四项。Windows 另核对[异常脱敏](../../tests/integration/windows-redaction.spec.ts)三项、[目录固定](../../tests/integration/windows-directory-pin.spec.ts)两项与[释放失败](../../tests/integration/ntfs-release.spec.ts)一项。macOS 的 `native-macos` 作业核对[实时 ACL 观察](../../tests/integration/darwin-acl.spec.ts)四项，须在 arm64 上执行。每项须恰好通过一次，各文件须全部通过。详情见作业回执的 `platformChecks`。模拟回执和平台实测分别记录。

macOS 的激活作业在独占运行器的用户目录新建一个权限为 `0700` 的短路径目录。仅测试进程及其子进程通过 `DSH_AUTHORITY_FIXTURE_ROOT` 使用它，减少重复检查路径祖先的次数。原有路径校验、单 Worker、题目清单与 20 分钟上限不变。退出时先核对用户目录和夹具的身份，再移除空目录。身份变化或目录非空时保留现场并报错。作业被强制终止时不能据此推断清理成功。

上述三个系统还启用严格的本机对端校验，要求[三进程撤权与接管](../../tests/e2e/authority-process.e2e.ts)恰好通过一次。观察顺序可在作业日志按 `authority-recovery` 定位。三平台同时验证[独立子进程及默认严格策略](../../tests/integration/ipc-peer-auth.spec.ts)。各系统的[受管启动测试](../../tests/integration/lifecycle-activation.integration.spec.ts)须分别执行九个共享 Owner 变体，覆盖正常、故障和管理交接。每个指定项均须恰好通过一次。各作业复用 CI 的 rc.5 安装流程，单 worker 执行。漏跑文件、文件无通过项或测试失败均令作业失败。每个作业只归档 `focused.json` 中的提交、树、运行编号与尝试次数、环境、相对文件名、计数及指定回归的结果。Linux 驱动与 Windows 原生作业另核对退出码、子进程退出和测量回收。

三平台先构建本次的私有启动器，逐名核验双模式启动、拒绝与回收六项，以及独立确认、取消、换源、迟到答复、原回执查询和修订类型十项。受管启动文件须至少 75 项全过，14 个卸载和重装场景须各通过一次。其中 `native-fixture` 覆盖写入与补丁观察（3 个真实回执），`native-files` 在独立子进程覆盖 Files 正向读取、二进制、列目录与作用域搜索（3 个真实回执），`native-files-revocation` 覆盖拒达、副本与漂移检查、移除竞争及移除后拒绝（3 个真实回执），`native-skills` 在独立子进程核验 Skills（5 个真实回执），`native-worktree` 在独立子进程覆盖私有只读 Git Worktree 发现与候选绑定的一次性 add 守卫接入 Owner，含开关关闭、副本与中止拒绝、准入形状、等待期间禁用重开后不交付、克隆候选与克隆 OriginRef 拒绝、取消不落成员、变更 Git config 后 plan-mismatch 拒绝、主检出 index 漂移后 plan-mismatch 且候选证明不变、current 精确配对核验、新证明提交后精确归因 memberId/path/addedAt/incarnation/access、守卫不可重用及面板移除，并核对守卫式 B 新增的持久 sidecar 跟踪：取消、config 漂移与 index 漂移均不落 sidecar 目录，成功提交后恰好一条映射且 rootId/adminId/common/path/rootAddedAt/mapRevision/registryRevision 与原始提交及实际回执精确一致；普通移除后显式 list 经私有 worktreeSnapshot 剪枝至 revision 2 空映射、重复 list 不再写、第二次真实新增落 revision 3 仅一条新映射、开关关闭时移除与 list 保留 revision 3 映射、通知重开后破坏主检出 include 的显式 list 成功且零根而 revision 3 映射保留（主检出 inactive 不录取证明）、恢复后显式 list 剪至 revision 4 且 linked 检出不被删除，另覆盖受管 worktreePrompt 只读桥：严格 schema 下仅 linked 一行且字段精确、不透明 id 跨读稳定且设置轮转后更新、陈旧会话、中止与注入路径拒绝，fresh 只读与 seen 去重、登记后隐藏且移除后重新提供；再经真实 worktreePromptResolve add 覆盖注入拒绝、未知 id 记 stale 跳过且无评审、read-only 提交后严格应答与 member id 精确归因、read-only 行与 sidecar 第二条映射、已消费 id 重放跳过且无评审、常规移除，以及显式 `worktreeRootsCleanup`：注入路径拒绝、检出仍在时记 `worktree/not-eligible` 跳过且无评审且 list 无徽标零计数、开关关闭对 missing 行直接 `worktree/not-enabled` 且无评审且无徽标、重开后 missing 行在 list 精确徽标 `directory-missing`+cleanupEligible+adminId/path、首轮清理评审中临时恢复检出导致 `revision-conflict` 提交被拒且不落回执、次轮评审中经 writeSidecar 漂移映射 adminId 后 plan-mismatch 记 not-eligible 跳过且成员不变、恢复映射后按显式 id 守卫式 remove 成功且三次评审均核对风险提示文本、最终 list 零根且 sidecar 剪至空映射、linked 检出本身不被删除（9 个真实回执），五者各沿用 60 秒超时。Enhanced 六项逐名核验。`switch-mode`、`files-mode`、`skills-mode` 分别核对写入与编辑、Files、Skills（真实回执各 2、2、4 个）。`continuity-mode` 核对换代锁定、显式恢复换证和撤回后两模式重启均拒读写（3 个回执）。`loss-mode` 和 `mixed-mode` 均须拒绝启动且无写入。各限 60 秒。检查包括持久化失败、原计划续办、重装回执变化和只恢复重新授权的根。受控 CLI 调用与 SQLite 故障注入不能证明外部部署已获批准。

两种模式的 [Skills 旅程](../../tests/support/inherited-skills.ts)还在原会话核对受管 SQLite、Provider、模型调用限制、面板、文件失效、有序交出和一次撤回。测试观察到 pre-step 返回的决定。真实客户端、Host 最终接收和模型可见性仍需独立验证。

Linux 的 Authority 作业逐项核对 [107 项 Authority 合同测试](../../tests/contracts/authority.spec.ts)和 [30 项协议测试](../../tests/contracts/authority-protocol.spec.ts)的完整标题和通过状态。其中 10 项通过内存存储与 Owner、Follower 分派检查远端 Files 的四种意图、独立确认及换绑或撤销后的拒绝。私有 SSH 核验还检查原通道回执、登记、会话和应答复算，以及请求中途失效的拒绝。真实 SSH 连接、端点能力与交付仍需单独验证。

Linux、macOS 和 Windows 的受管装配作业还核对[开关来源](../../tests/managed-worktree-settings.spec.ts)、[受管加载](../../tests/integration/managed-worktree-settings.integration.spec.ts)和[诊断计数](../../tests/integration/native-worktree-trace.spec.ts)，各至少 19、15、6 项。清单中的每项须恰好通过一次，三个文件均须全部通过。受管加载包含 14 个 Native 场景和一个 Enhanced 继任场景。部署夹具使用临时 Profile，外部安装方仍须独立提供实际装配记录。

Windows 九回执旅程用 `DSH_WORKTREE_TRACE=time` 记录分段同步栈采样分类与计数，不含路径或原始帧。仍限 60 秒，采样不能证明异步等待的成因。

`[s6r-timing]` 在 Windows 串行诊断 `native-worktree`、`native-skills` 和 `skills-mode`。九回执旅程用 `DSH_WORKTREE_TRACE=sites` 输出各段前二十项的固定分类、行号和微秒数。原时限不变，八作业仍须独立运行。

Linux 的 Authority 作业另核对受管 Worktree 提醒的完整测试路径和通过状态，覆盖[面板与共享记录](../../tests/managed-worktree-reminders.spec.ts)、[提交前重置](../../tests/integration/managed-worktree-reminder-admission.spec.ts)、[会话与回执](../../tests/integration/worktree-reminder-session.spec.ts)和[跨进程分派](../../tests/integration/worktree-reminders.spec.ts)。[持久化测试](../../tests/integration/worktree-reminder-persistence.spec.ts)另用真实消费者核对首次读取无写入、换代后读回和 B 映射保留。监督登记、开关和既存 B 映射使用夹具，双 Host 的真实安装和交互仍需另行验收。

Linux Authority 逐文件检查下表十五组。低于下限、漏跑、跳过或失败均阻断。调用与派发、Host 与调度还核对完整套件路径、标题和通过状态，仅覆盖实装版本。

Linux、macOS 和 Windows 分别由 `authority`、`native-macos` 和 `authority-windows` 核对受管装配的模式、套件和标题。Native、Enhanced 各 42 项，另验真实 DSH guard 拒绝及从临时 SQLite Owner 读取视图后缺受信票据的拒绝。每项须恰好通过一次，顺序不限。按提交和尝试号分存首次失败及重试。

私有 SSH 核验使用模拟监督端口。Native 的品牌夹具只验证接口行为。未提供实际后端证明时，Windows 检查应当拒绝。这些结果不能证明 SSH 连接成功或受管部署可用。

以上三个作业还逐项核对已安装的会话、调用身份、私有 SSH 核验入口和 OPS 原工具守卫。macOS 另核对[两项安装集成测试](../../tests/integration/installed-session-ids-stage6.integration.spec.ts)。两端通过本机 IPC 共用 SQLite，检查独立映射及回执读取。模拟提案端口不可写时，原 Owner 必须退出并释放锁。这些测试不提供受管部署证明。

| 专项 | 最少用例数 | 观察范围 |
|---|---:|---|
| [分步文件效果](../../tests/contracts/file-effects-stage6.spec.ts) | 4 | 私有临时文件与模拟准入 |
| [进程准入与复用](../../tests/contracts/process-fence-stage6.spec.ts) | 4 | 模拟准入和进程句柄 |
| [安装操作要求](../../tests/contracts/managed-operation-needs-stage6.spec.ts) | 60 | 49 条操作、缺少可选项、附加约束、旧表、无效标识、未知项与不可变快照，逐项匹配完整标题 |
| [调用与派发](../../tests/contracts/managed-dispatch-stage6.spec.ts) | 118 | 分别核对原 103 项和全部 118 项摘要。原有调用、嵌套、参数、信号、操作要求及 OPS 复核不变。新增前台 Bash 模拟准入各模式 4 项、退役 7 项 |
| [Host 与调度](../../tests/integration/lifecycle-hosts.integration.spec.ts) | 9 | Host 夹具、实际 DSH 写工具与 guard 接缝、过期投影、能力条件与混合 Provider 拒绝 |
| [已安装的会话身份](../../tests/contracts/managed-session-ids-stage6.spec.ts) | 36 | 两种模式下的原始标识、连接内映射、提案来源和过期拒绝，使用模拟端口 |
| [已安装的调用身份](../../tests/contracts/managed-call-ids-stage6.spec.ts) | 69 | 两种模式下的原始标识、重复调用、父子关系、单次消费和失效拒绝，使用模拟端口 |
| [私有 SSH 核验](../../tests/contracts/managed-ssh-stage6.spec.ts) | 121 | 按原主机核对跨入口调用标识、父操作预算、Windows 缺证拒绝和本地执行隔离 |
| [OPS 原工具守卫](../../tests/contracts/managed-ops-stage6.spec.ts) | 176 | 设置来源、工具准入和交付前复核，使用模拟端口 |
| [受管装配](../../tests/contracts/managed-composition-stage6.spec.ts) | 86 | 两模式投影、登记域、连接和执行核对，以及两项缺证拒绝 |
| [文件与上下文](../../tests/contracts/files-context-stage6.spec.ts) | 6 | 搜索、预览、下载、指令、Skills 和 LSP 的模拟端口 |
| [业务读取范围](../../tests/contracts/files-service-scope-stage6.spec.ts) | 10 | 模拟文件读取、监听、指令、LSP 和 Skills 的准入、取消与交付 |
| [受管 Skills Provider](../../tests/managed-skills-provider.spec.ts) | 60 | 两种启动模式下的环境隔离、模型调用、面板、批量交出和撤回，使用受管端口替身 |
| [Skills 批次](../../tests/contracts/managed-skills-batch-stage6.spec.ts) | 12 | 逐文件预算、原始回执、交出前复核和交出后的审计异常 |
| [本地业务](../../tests/contracts/local-features-stage6.spec.ts) | 5 | Worktree、Auto Review 与 OPS 的模拟端口 |

Windows 作业逐标题核对[两项 Win64 绑定回归](../../tests/integration/windows-bindings.spec.ts)，各须恰好通过一次，整份套件须全部通过。模拟调用只检查绑定复用、令牌复查和失败重试。实际耗时以同提交原生旅程为准。

Windows 作业还运行[现有 OPS 兼容测试](../../tests/ops-compat.spec.ts)，单列准备阶段的九项拒绝。每项按完整标题核对且须通过，其他平台的条件跳过另列。

Linux 驱动作业构建后运行[资源策略回归](../../tests/engineering/engineering-resource-policy.spec.ts)，复核制品复用和测试分组。至少 18 项全过，分组清单恰好通过一次。

[能力输入](../../tests/engineering/capability-inputs.spec.ts)至少 29 项、[认证覆盖](../../tests/engineering/certification-coverage.spec.ts)至少 17 项，均须全过。构建键冲突、原始拒绝码、跨能力对照和跨运行配对共七项各须恰好通过一次。

同一作业按完整标题摘要核对 `certification-cli-cases` 43 项和 `certification-cli-plan` 28 项，各须恰好通过一次。保留逐项结果。rc.5 上的双版本夹具仅验证所测交错，真实安装、受管 Host、平台执行与独立证明另按[受管观察核验](../architecture/distribution-managed-observation.md)取证。

#### 安装与退役

下列文件须全部通过，逐项核对的标题各须恰好通过一次。Linux 迁移、macOS 原生和 Windows 原生三个作业共同检查以下两组。

- [安装与中断恢复](../../tests/integration/installation-recovery.integration.spec.ts)至少 27 项。逐项核对 10 项初始场景和 17 项连续性场景，包括核验时登记或回调变化，以及安装、Profile、Index 与清理同时失败时保留首因。最终复查拒绝或抛错，须关闭 Owner 后才能按原预约恢复。旧锁须持有至 Owner 关闭。
- [冷交接](../../tests/integration/installation-continuity.integration.spec.ts)逐项核对改名、实例退役、释放结果未知、打开和释放均失败四例。NTFS 用 `profile-rename` 核对系统拒绝与实际移动，用 `profile-recheck` 独立核对对象和复用证据。拒绝改名不能证明锚点失效。关闭后改名再复原仍须拒绝已变化的旧锚点。

Linux 迁移作业还检查以下两组。

- [迁移](../../tests/integration/migration.spec.ts)至少 53 项，逐项核对九条路径，涵盖取消时丢失排他证明、提交后释放失败、批准或查询时会话重入、查询时失去来源及最终核验时换源、文档变化或租约结束。旧锁、登记服务和 SQLite 均为实物，模拟批准不能证明部署获批或旧写入方永久停写。
- [安装前证明](../../tests/engineering/managed-installation.spec.ts)至少 70 项，覆盖首次检查换源、缺批准、参数注入来源、目录变化、索引失配及安装、恢复、冷交接时失效。真实入口缺证拒绝与模拟批准后失效分别核算。[受管证明](../architecture/managed-installation.md)由独立部署方提供。

### 双包检查

改制品工作流、清单、分片复算、产品对账、受管启动管理、Windows 介质或 SQLite 身份检查时，用 `[s6r-media]` 触发[双包检查](../../.github/workflows/s6r-media.yml)。Linux 按开发 pin 干净构建一次。三端复核同一对归档、来源、环境、隔离、声明和安装消费。逐次留存构建与分步结果，缺失或失败不计通过，不登记认证。

三端以本机 DSH 和[夹具](../../tests/support/managed-boot-media.ts)按 `DSH_TEST_BOOT_MEDIA` 选择 `scoped` 或 `alias`，核对检出、安装目录与子入口字节。每包逐名查 16 项。十项端口经 `manageInstalledProfile` 启动同包父子进程，六项用源码监督器。重启确认、批准、回执索引和旧写入方排除均为模拟。

### 工程门禁和环境清单

改动工程脚本、工程测试、客户端或两个面板套件时，可在 develop 推送消息中选择[临时工程检查](../../.github/workflows/s6r-engineering.yml)。`[s6r-baseline]` 使用开发 pin 复测资源治理、进程回收、能力六关、Skills 和八个隔离的 G0 配置。能力专项逐项要求通过，另存数量和测试标题清单的摘要。Linux 必须执行进程归属、命名空间、启动时刻、记录完整性和退出清理的指定回归。基线和 Linux 驱动作业都单独核对进程退出与状态读取同时发生时的处理，缺少独立退出事实、同号进程仍在或读取权限不明时均不得认定清理完成。`[s6r-ubuntu]` 独立复现 Ubuntu 第 1 组，使用 rc.5、Node 24.9.0 与原覆盖率和清理门禁。两项均按运行和尝试号保存摘要、计数及失败进度。配置文件和运行目录不随摘要上传。两项只提供开发验证，正式候选前撤下。

使用 `[s6r-capabilities]` 在 Linux、macOS 与 `windows-2025` 三台独立运行器上检查[能力六关](../../tests/engineering/capability-gates.spec.ts)、[目录](../../tests/engineering/capability-catalog.spec.ts)与[证据输入](../../tests/engineering/capability-inputs.spec.ts)。固定开发 pin、Node 和锁文件。按文件核对所有测试的标题摘要、唯一性和逐项结果。修改测试清单时须复核对应摘要和数量，跳过、缺失或替换均阻断。基线作业同时核对六关的同一清单。

每个平台只上传本次独占写入的 `capability.json`，记录提交、树、运行与尝试号、运行环境、原报告摘要和检查进度。失败时按本次作业的原始日志核对，不能将重试或其他系统的结果补入。同一轮三份记录均完整才可汇总。测试中的模拟报告不能证明部署方已提供受管实证。

同一临时工作流的 `[s6r-platform]` 选项在三台托管运行器单独记录源码、系统、架构、Node、镜像和卷信息。Linux 另核实夹具盘，macOS 记录卷类型码。Windows 记录实际 Server 版本、系统 OpenSSH 客户端版本和 WSL 组件安装状态，不启动子系统。清单只用于安排后续实测，不能证明 WSL2、远端连接、内核隔离或任何认证用例已运行。

同一临时工作流的 `[s6r-remote]` 在独立的 `windows-2025` 托管运行器执行[远端环境清单](../../scripts/ci/s6r/remote-preflight.mjs)。只读取系统 OpenSSH 客户端、WSL 版本和默认配置、按版本统计的发行版数量及夹具工具的文件状态。工具非零退出记录为 `FAILED`，缺失记 `NOT_RUN`，采集错误使作业失败。清单完成只代表完成查询。未启动发行版、SSH 连接或 Broker，不能据此推断 B/C 后端可用。只有本次执行独占写入后才上传清单。已写入但采集不完整的记录随失败作业保留。

系统客户端首次运行 `ssh.exe -V` 退出码为 255 时，在同一台运行器上再做三次版本查询，分别使用空输入管道、补充 Windows 环境变量和两者并用。补充变量仅供该次本地查询使用。首次失败始终保留。仅三次均取得相同版本时标记版本一致，结果冲突、输出夹杂诊断或缺少对照环境均使清单不完整。

临时工程检查的 `[s6r-wsl]` 在独立的 `windows-2025` GitHub 托管运行器执行 [WSL 前置清单](../../scripts/ci/s6r/wsl-preflight.mjs)。同一检出中只读系统组件、虚拟化标志、默认版本及登记数量。清单仅包含汇总信息，省略发行版名称。列表非零仍记 `FAILED`。仅当列表明确报告无发行版、登记计数为零且登记和状态均无默认发行版时，才可记录 `empty`。缺少交叉证据时记 `unknown`，结果冲突或采集错误时保留失败记录。清单完成仅表示已记录查询结果。它无法证明 WSL2 能启动或 Windows B/C 可用。此步骤不安装或运行发行版。

系统查询按顺序记录登记、主机、处理器和两项可选组件。登记后使用系统盘固定目录下的 PowerShell 7 及其 CIM 模块，禁用自动发现。首次读取前中断时，`cimStage` 标明装入进度，`cimPoint` 进一步区分主机及清单检查、导入和命令核对。超时前已收到查询起始标记但缺少该项完整结果时，`queryPoint` 指出对应来源。阶段标记不证明读取成功。进程正常退出并交回完整失败标记时记 `module-load`，后四项缺测。工具非零退出记 `FAILED`，工具缺失记 `NOT_RUN`。两者均不采纳模块标记，清单完整也不代表查询成功。只用内存中的名称键查询组件。超时仍令作业失败，仅保留有效输出中已完整换行的分项。读取出错的分项记 `ERROR`，值为 `unknown`。缺少完整记录的尾部记 `UNRECORDED`。部分结果只能揭示矛盾。

### 原生平台回归

在临时工程检查中选择 `[s6r-native]`，可在托管 Ubuntu 与 `windows-2025` 上用 rc.5 运行原生平台专项回归。Linux 核对独立 ext4 卷、私有创建、跨进程租约及私有挂载命名空间的重挂载，另起启用 NoNewPrivs 的用例检查严格对端拒绝。Windows 核对本地固定 NTFS 卷、受限令牌、私有介质、未受保护目录拒绝和缺 Broker 时的启动拒绝。旧管理协议和当前 Authority IPC 分别核对。当前协议的 Windows 专项用同用户子进程的受限线程连接管道，要求监听端在第一帧前拒绝，随后在同一监听端完成正常回显并核对清理结果。每个必需标题只能通过一次。缺项、跳过、重复或无法核实前置条件均阻断对应作业。

按平台、提交、运行编号和尝试号归档 `native.json`。核对作业结论、`complete`、各步骤和逐标题状态。失败时先查 `issues` 及失败类型，不上传原始测试报告、命令输出或本机路径。缺少本次独占写入的摘要时不上传同名旧文件。该检查不覆盖 Windows 进程主令牌受限的完整场景、实际 Broker 正例、人工终端或正式产品验收。

## 检查与预期结果

按提交、工作流、运行编号和尝试次数查找作业与归档。先核对实际运行的系统、版本和源码树，再逐项检查必需测试的结果。对照[验证门禁](./verification-gates.md)判定哪些检查仍须在完整 CI 重跑。

## 失败处理

缺失、跳过、取消或失败的必需项均保留原始状态。重试时另存运行编号和尝试次数，不合并不同尝试的结果。先按作业和步骤定位首个失败，再复跑相应检查。
