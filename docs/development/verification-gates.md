---
schema: 1
id: dev-verification-gates
type: development
status: current
lang: zh
date: 2027-01-01
---

# 验证门禁：覆盖率、依赖图与 Agent 输出

## 用途与前提

本文拥有验证门禁的可执行约定：覆盖率阈值、依赖图检查、Agent 测试输出与 CI 的 Node 平台车道。测试清单与逐项证据属于[验证基线报告](../reports/2026-12-08-verification-baseline.md)；具体测试断言归各合同与测试文件。

前提：

- Node `24.22.3`（`0.2.3` 行）或 CI 的 `26.13.1` 兼容车道；pnpm `11.25.0`。
- `pnpm install --frozen-lockfile` 完成；覆盖率与冒烟需要先 `pnpm build`。
- 覆盖率只在 ubuntu-latest 上按下述分支基线执行；其他版本/平台 lane 不重复测量。

## 操作流程

[Windows 2025 专项工作流](../../.github/workflows/s65-windows.yml)仅由 `feat/refactor-features-remote` 的 push 触发。原生作业执行完整 test、测量型 test:coverage 和 [S6-5 已验收回归](../../scripts/ci/s65/regression.mjs)。B 作业用独立 QEMU Debian 目标与回环转发，C 作业要求实际启动 WSL2，使用隔离发行版。portable 作业单独复跑 Authority Owner/Follower、SQLite、命名管道与远端合同，使用受保护的 NTFS 文件和个人配置，远端端点仍为测试夹具，不计入 B/C 实机证据。四个作业各自上传身份、退出状态和脱敏断言。按用例核实执行数，缺失前提或跳过记 NOT_RUN，断言失败记 FAIL。原生制品中的 `coverage-files.json` 和 `uncovered-lines.json` 仅保留仓库相对源码路径、逐文件计数和未命中语句的起始行号，便于定位 Windows 未覆盖分支。专项测量不改变常规 CI 门禁与认证状态。

```sh
pnpm test                 # 四个 Node 分组，默认 2 workers，重分组串行
pnpm test:coverage        # 分组 Istanbul JSON → 有界合并 → 全局门禁 → 分母审计 → 报告
pnpm coverage:denominator # 独立复核合并覆盖率与全部生产文件分母及静态排除
pnpm test:browser         # 两个真实 Chromium 套件（不进入 Node 覆盖率）
pnpm measure:resources -- --scenario coverage   # 重复资源测量
pnpm imports:check        # 源码依赖图：解析、运行时环、静态 SSH、optional peer 隔离
pnpm test:agent           # Agent 输出：退出码、计数、耗时、失败块、跳过原因、完整日志
pnpm test:agent -- --coverage   # 同上，并生成覆盖率
pnpm test:panel-browser   # 真实 Chromium 面板布局
pnpm test:remote-tree-browser   # 真实 Chromium 远端文件树
pnpm compat:check         # 29 本地 / 8 SSH / 14 Auto Review 与安装树一致
pnpm acceptance:check     # Stage 5F 验收登记：分母、覆盖、展开、适用性与追踪投影
pnpm acceptance:test      # 验收门禁自检负例（node --test）
pnpm workspace:check     # 八个私有包、冻结 exports 与依赖方向
pnpm workspace:build     # 各包独立类型检查与声明/模块构建
pnpm coverage:check      # 生产文件分类、具名阈值组和专项覆盖理由，排除另查合并分母
pnpm acceptance:evidence # 独立运行记录身份、证据摘要与复核汇总
pnpm acceptance:migration # 签认 Git 树历史路径与双向入口迁移映射（日常回归，固定最近已验收阶段）
pnpm acceptance:stage-exit --stage "$CANDIDATE_STAGE"  # 候选阶段显式退出：校验到期映射并实际执行 shared-logic 与 runtime 义务
pnpm acceptance:matrix  # 精确版本/能力/Host/平台/制品/模式/后端适用交集
DSH_WINDOWS_CI=1 node scripts/ci/plan.mjs   # 查看包含 Windows 的 CI 计划
pnpm coverage:denominator # 独立复核合并覆盖率分母与静态排除（默认 coverage/coverage-final.json）
```

职责边界：`pnpm verify:all` 是单机完整行为链，不含覆盖率阈值、两个浏览器套件、`compat:check` 或逐版本矩阵；`pnpm test:coverage` 只测量完整套件上的覆盖率；CI `gate` 才是合并/发布的完整验收。三者不能互相替代，发布判断以同一提交的 CI `gate` 成功记录为准。

Stage 6-R 迭代按[临时开发检查](./stage-6-remediation-ci.md)选择专项回归、双包、工程门禁和环境清单。

[原生 Authority 作业](../../.github/workflows/authority-runtime.yml)除核对原有登记项，还[逐项检查](../../scripts/ci/check-authority-runtime.mjs)三进程撤权与接管。一个 Follower 撤权后，旁观的 Follower 不刷新列表即再次请求准入。检查首个拒绝、换代前后的风险域、提交与消费记录、回执、高水位及选择性恢复。旧连接不能恢复准入，原撤权请求在接管后只查询一次回执。

Darwin 在同一作业中用独立短目录和 `DSH_NATIVE_AUTHORITY=1` 运行四项补充回归。[重开测试](../../tests/engineering/authority-recovery/reopen.e2e.ts)覆盖 Owner 正常停机和强制终止。[WAL 测试](../../tests/engineering/authority-recovery/wal.e2e.ts)分别在业务库和身份库提交后、回执送达前终止 Owner，核对目标帧尚未回填及原请求的唯一回执。`runtime-results/darwin-recovery.json` 中每个文件必须出现一次，四个完整标题在各自文件中必须各有且仅有一次 `passed`。缺项、重复或跳过均阻断作业。补充结果不改变冻结的原生观察登记或认证状态。

扩展这四项前，Linux 需在独立 ext4 卷上复验短套接字路径、终止信号、租约释放和 WAL 回读。Windows 需在私有 NTFS 目录验证进程退出状态、命名管道关闭顺序、SQLite 文件路径匹配和 WAL/SHM 共享句柄清退。两平台均需独立核实提交时点及恢复结果，不能由 Darwin 的 `SIGKILL` 结果推定。

[Authority 原生作业](../../.github/workflows/authority-runtime.yml)的 Linux S6-4 和 S6-5 回归步骤各自在执行测试的 Bash 进程中加载[临时卷脚本](../../scripts/ci/authority-volume.sh)。脚本通过 `DSH_AUTHORITY_FIXTURE_ROOT` 指向独立 ext4 卷，步骤退出时卸载。后续步骤不能沿用前一步的挂载或环境变量。

S6-5 的 [Windows 跨进程夹具](../../tests/support/remote-binding-child.ts)保留安装环境的默认平台列表，验证平台拒绝后独立 Authority 进程读回空授权。[离线组合测试](../../tests/contracts/features-remote.spec.ts)另用显式支持 `win32` 的模拟环境验证缺少发起端证据时拒绝挂载。模拟结果不计为 Windows 实机证据。

Linux 完整覆盖率车道为 Authority 夹具单独挂载具有唯一 UUID 的临时 ext4 卷，运行真实 Owner、Facade 和物理身份用例。在 CI 的 `/var/tmp` 下为该卷创建独立挂载点，避免经过账户主目录的继承 ACL，受管 Native 的主根与附加根都使用此卷，且附加根必须位于 DSH 自动临时写权限之外。该子进程只预加载 tsx/esm，避免 CommonJS 转译器为同一 Provider 建立不同构造器。其他测试沿用原临时目录。Windows CI 的受管写入夹具将主根和附加根放到同一专用目录，避免把工作区临时盘当作具备连续 USN 日志的卷。两者仍须独立通过物理身份核验。Windows 夹具先拒绝默认组所有者生成的 sidecar，再以隔离测试进程的实际用户作为新对象默认所有者验证正例，结束时恢复。工程资源测试的 Git 夹具准备使用与用例相同的 30 秒预算，进程回收和超时断言保持原值。Windows [进程回收](../../scripts/lib/process-supervisor.mjs)在根 PID 探测明确返回 ESRCH 时直接结束，避免对已退出的根重新枚举进程树。权限不足或探测结果不明仍走原有进程快照核验。

覆盖率阈值（唯一 owner：`scripts/lib/coverage-thresholds.mjs`；直接单进程 Vitest 与合并门禁读取同一对象）：

| 范围 | Lines | Statements | Functions | Branches |
| --- | ---: | ---: | ---: | ---: |
| 全局 | 74 | 70 | 73 | 64 |
| core-auth（roots/scope/fs/sandbox/dialects/providers/registry/operation/lease/process-fence、私有 domain/application/authority、execution 共享模块、SQLite、IPC 通道/协议/认证/传输、平台 Lease/介质/ACL 与共享校验） | 90 | 88 | 90 | 78 |
| context（instructions/skills/lsp/review-context） | 90 | 86 | 90 | 75 |
| workspace-files（workspace-files/files-search/contract/command） | 88 | 86 | 93 | 78 |
| remote-core（files-service/files-contract/transfer/exec/tools/manifest/protocol/plane/records） | 75 | 73 | 72 | 60 |
| client（Node 可观测部分） | 85 | 82 | 78 | 72 |
| features-s65（S6-5 `packages/features/src/**/*.ts` 六域私有实现与内部协议） | 80 | 72 | 85 | 63 |

S6-5 的六个 features 私有入口与内部协议进入 features-s65；真实 Node 文件系统、Git 元数据、OpenSSH/SFTP、Windows 发起端端口与唯一组合根仍计入全局分母，并由对应适配器集成、Host 运行与三平台阶段退出证据覆盖；POSIX 覆盖率车道不把 Windows 端口记为已测。
execution 的 Native、Enhanced、runtime 及共享内部实现进入 core-auth，包括可跨平台验证的 windows-profile。在 `packages/execution/src` 内，Windows 专有 broker、deny、预检、原生绑定和路径守卫仍计入全局分母。独立进程入口 `windows-runner.ts` 按[既有排除清单](../../scripts/lib/coverage-denominator.mjs)单独核算。这些文件的专项执行证据来自 Windows 原生车道及独立无 broker 作业。

阈值是 2026-12-08 基线向下约 1–2 个百分点的下限，不是目标值。平台专有文件（Windows personal/initiator/ACL、`registry-lease-win32`、`wsl-bridge-entry`）与独立进程入口不进入分组阈值；它们由条件 Windows CI、浏览器配置或冒烟覆盖，不能被 Linux 覆盖率 lane 伪造为已测。

`pnpm test:coverage` 不使用单进程全量运行：`scripts/run-tests.mjs` 让 `unit`、`integration`、`e2e`、`runtime` 各自在独立 Vitest 进程中写 Istanbul `coverage-final.json`（不是原始 V8 执行数据）。`scripts/merge-coverage.mjs` 流式按源文件累加命中次数，执行一次全局门禁，再生成报告；合并前不评估分组阈值。缺文件或组失败即失败，映射冲突报组名及首差位置并失败。`--no-report` 与 `--report-only` 分离渲染阶段，正式验收仍保留 HTML/JSON/summary/LCOV。`DSH_COVERAGE_MERGE=0` 只保留用于调试的单进程模式，不是验收路径。`DSH_TEST_MAX_WORKERS` 默认 `2`，`DSH_HEAVY_CONCURRENCY` 默认 `1`；提高并发不改变阈值。

CI：

- [矩阵计划](../../scripts/ci/plan.mjs)按 PR 目标分支或 push、手动运行所在分支选择。develop 和 `feat/refactor-*` 仅测 DSH `0.2.2-rc.5`。main、指向 main 的 PR、其他分支和未知来源保持 29 个精确版本。两者均覆盖 ubuntu-latest、ubuntu-22.04、macos-latest，Windows 由 `DSH_WINDOWS_CI=1` 追加。触发条件见 [CI](../../.github/workflows/ci.yml)。
- [逐版本车道](../../scripts/ci/run-group.mjs)在每个版本的 42 分钟预算内[从本地工作区检出](../../scripts/ci/version-checkout.mjs)目标提交及其祖先。Windows 非覆盖率测试按版本临时缓存 Node 编译结果。源与副本须初始干净、提交与树一致。副本独立 Git 目录、分离 HEAD，不继承源配置或远端。重定向版本后的修改保留为真实工作区差异，不得用作干净候选认证。
- 重构分支的覆盖率、浏览器、Authority 和 Node 26 使用 rc.5，其他分支使用开发 pin。构建工具、锁文件、许可清单和唯一候选双包仍按开发 pin 校验。运行时在临时 checkout 中按精确版本安装并复核解析结果，不改发布支持表。各重构镜像须执行生产组合集成套件，实际安装的行为冒烟还要确认 Worktrees 行接入共享组合。
- `releases` job 在安装 Playwright Chromium 后依次运行 `pnpm test:panel-browser` 与 `pnpm test:remote-tree-browser`；两者都是真实浏览器证据，不进入 Node 覆盖率。
- `releases` job 还运行 `pnpm resources:check`、静态 `pnpm resources:gate -- --static`，并在 PR 上用 PR Base 做独立资源 Ratchet 比较。该步骤只证明静态资源治理；动态资源证据门禁要等维护者接受预算后由 Development Pin 车道接入，不能用 CI 绿灯替代资源验收。
- `node26` job 在 `ubuntu-latest` / Node `26.13.1` 上运行分支基线的 `compat:check`、`imports:check`、`typecheck`、`build`、`test` 与 `smoke`；`pnpm test` 使用同一分组运行器，不复制 29 版本矩阵。Node 26 只做 type stripping，子进程 fixture 的参数属性由 dev-only `tsx` loader 转换（见 `tests/support/node-ts.ts`）；该 lane 设置 `NODE_OPTIONS=--no-experimental-webstorage`，避免 Node 26 的实验性全局 WebStorage 遮蔽 jsdom 的 `window.localStorage`。`tests/helper-entry-integrity.spec.ts` 在两条 Node lane 都运行：fixture 保留 pnpm 依赖链接并复制真实 dsh-ssh，Node 26 不再按版本跳过。
- `kernel:probe`、三个 smoke、`pack:check` 与 `smoke:packed` 是每个 OS 的强制门禁；Windows 通过 pwsh 原生运行它们，不以 POSIX 结果替代。
- 最终 `gate` 重算分支计划，核对逐版本报告及 `releases`、`verify`、`node26`、`platform`、`authority`、`s66`。重构回归通过不产生全版本支持声明，发布仍须同提交 main 全量门禁。

## 检查与预期结果

联合激活使用两次独立安装。context-joint-mode 验证跨功能目录与撤销，context-activity-mode 在连续会话中验证 Review 重放、迟到结果与授权代次变化。两例分别核验 21 和 7 次变更，不合并为一次运行证据。Linux 每例限 60 秒。macOS 和 Windows 每段限 60 秒。目录旅程分为审查、目录、请求和撤销清退四段，活动旅程分为审查、工具派发、重新授权、同号冲突和重放清退五段。父进程按序核对同一 Host 的完成标记，缺失即失败。每例外层上限分别为 240 和 300 秒，单操作期限和 CI 作业预算不变。Windows 双包冒烟使用运行器临时目录部署 CLI 和配置，避免短路径别名影响模块身份。CLI 缺少独立受管观察时，认证仍阻塞。

- `pnpm test:coverage` 在四个分组全部通过后合并结果，打印全局与分组摘要。低于任一阈值、分组失败或原始文件缺失时退出 1，错误行点名具体 glob。
- 合并门禁通过后执行 `coverage:denominator`。以当前检出的 `analyzeCoverageMap()` 生产文件清单为准，按开发 pin 的静态排除规则划分 `required` 和 `excluded`，两者之和须等于 `total`。每个必需文件都须在合并后的 Istanbul 报告中有记录，零命中也计入分母。静态排除项（独立进程入口、上游副本、当前 pin 非活跃的 Auto Review 代际）须对应真实生产文件，即使出现在报告中也不计入分母。缺少必需文件、出现清单外记录、排除项过期或临时豁免非空均失败。`vitest.config.ts` 与审计共用 [覆盖率分母规则](../../scripts/lib/coverage-denominator.mjs)。
- `pnpm imports:check` 输出源文件数、可达模块数与已知运行时环；出现新的运行时环、未解析相对导入、Host barrel 静态 optional peer（含子路径）、runner 非 Node builtin 静态导入（`isBuiltin`，裸名与 `node:` 均识别）或浏览器 Node builtin 静态导入时退出 1。
- `pnpm test:agent` 退出码与 Vitest 一致；成功时只打印退出码、files/tests、duration、跳过原因与日志路径，失败时额外打印 `Failed Tests` 块（最多 160 行），完整输出在 `.test-logs/`。
- `pnpm test:panel-browser` 与 `pnpm test:remote-tree-browser` 各退出 0；前者覆盖面板对话框布局与滚动，后者覆盖远端根菜单、远端树绘制、展开 RPC 与 withheld 行禁用态。
- `compat:check` 打印 29/8/14 与 pin；不一致时退出 1。
- `acceptance:check` 校验 `scripts/acceptance/` 的冻结分母、228 条义务 owner 覆盖、64 条 RETAIN INV / 15 条分域 AC / 6 条工程 INV 展开、能力与合同引用、适用性单值约束、认证目标与用例的 Host、平台、版本、制品匹配及模式交集、认证目标覆盖与两份追踪投影的新鲜度；任一失败退出 1 并点名 ID。`--shard <5F-X>` 只校验单个工作包。`--write-trace` 和 `--render-trace` 只接受通过登记校验的全量输入。设计登记始终保留 `pending`。Stage 6 的独立运行记录与迁包追踪见[验收模型](../plans/active/2026-12-14-stage-5f-acceptance-model.md#4-证据合同)。
- `pnpm acceptance:migration` 是日常回归门禁：只校验最近已验收阶段（当前 S6-6），输出 `mode=daily-regression`、`current=S6-6` 与 `candidate-stage-exit=NOT_RUN`，并拒绝 `--stage`，不得用于宣告当前阶段完成。候选阶段退出必须显式运行 `pnpm acceptance:stage-exit --stage <S6-x>`：目标必须等于 `stage-6.json` 的 `current`，先校验迁移/阶段退出，再分别实际执行 `dueAssertions`（仅 `shared-logic` 范围）与 `runtimeObligations`（真实 SQLite/进程/IPC/平台测试），并核对每个新增入口的测试名由到期断言或运行义务覆盖。该检查只读，不写运行登记、不生成 `SUPPORTED` 或认证；shared-logic 通过不得升级为 Authority/IPC/平台运行证据。运行证据登记必须声明 `verificationClass`；`acceptedCases`、`coveredCases` 与组合覆盖只统计非 `shared-logic` 的 accepted 运行，共享逻辑单列。详见[工程基础参考](../reference/stage-6-engineering-foundation.md)。
- S6-4 生命周期回归在同一个 120 秒预算内按 `runtimeObligations` 的登记标题筛选 Vitest 用例。每个登记文件和标题组合必须恰有一条通过结果，缺失、重复或跳过均失败。完整测试套件独立执行。
- 本地 `verify:all` 依次执行 `acceptance:check`、`acceptance:test`、`acceptance:evidence`、`acceptance:migration`、`acceptance:matrix`、`coverage:check`、`workspace:check` 与 `workspace:build`。`acceptance:test` 以复制登记并注入单一缺陷的方式验证门禁会拒绝：删义务/删用例、篡改分母、悬空引用、缺失路径、跨轴推断、缺证据类别、deny 无 effect、target_status 非 pending、投影过期。Stage 6 的独立运行记录、历史树和精确矩阵规则见[工程基础参考](../reference/stage-6-engineering-foundation.md)，不得把静态检查写成运行认证。
- `pack:check` 在打包产物上复查静态 SSH/optional peer 隔离与 chunk 完整性；`check:production-isolation` 进一步核对真实 packed 成员、可达图、隐藏 hook/条件导出、环境读取白名单、动态目标与三面 metafile 的生产/测试图隔离；`smoke:packed:dual:behavior` 与 `verify:packed:lifecycle` 在两份真实 tgz 上分别完成行为 battery 和真实安装/升级/回滚/卸载/重装/失败恢复/残留验证。
- `certification:certify` 在干净 worktree 上对精确目标执行真实 packed 安装/运行时/Host 探测并逐用例封存记录；dirty 树、提交/tree/制品/tarball SHA-256/字节数/运行时身份不匹配或跨身份记录均拒绝。认证范围由 `scripts/acceptance/certification-profiles.json` 固定：`full` 为冻结 19 目标/559 槽位（main 与历史审计默认），`dsh-0.2.2-rc.5` 为重构分支 11 目标/215 槽位；`--profile` 或 `DSH_CERT_MATRIX_PROFILE` 选择，CI 对重构分支自动设置后者，冻结输入摘要或期望数量不符时 fail-closed。`certification:run --lane artifact|status|lanes` 分别运行双制品检查、状态报告或 `scripts/certification/lanes.json` 的冻结 19 条车道（按 profile 选择目标）；缺少真实前置条件时诚实输出 `BLOCKED`/`NOT_RUN`/`UNVERIFIED`，不得外推为 PASS。`certification:check` 核验当前 profile 的目标与要求槽位覆盖；`--require-certified` 仅在当前 profile 全部目标认证时成功。
- `capabilities:generate` / `capabilities:check` 只从绑定当前 commit/tree 与当前双制品 manifest 的封存 PASS 记录派生上下文/证据，运行 schema/completeness/evidence/condition/consistency/regression 六关并保持四判定；无真实证据时 `capabilities:generate --allow-not-run` 诚实生成 0 SUPPORTED / UNVERIFIED 目录，`capabilities:check` 预期失败。TUI `SOURCE_MAPPING_UNVERIFIED` 上下文永不生成 `SUPPORTED`/`CONDITIONAL`；只有 CI 通过 `scripts/ci/verify-tui-provenance.mjs` 验证精确 tarball 的 npm provenance 后，TUI 记录才可标记 `verified` 并参与认证。
- TUI 认证驱动按 PTY 会话连续解码 UTF-8，保留跨帧的未完整字节，退出时收尾一次。回归覆盖提示符和多语言文本的逐字节输入、会话隔离与退出事件。
- `certification:gate`（`scripts/check-formal-certification.mjs`）是严格只读正式门禁：要求干净提交/树、当前双制品 manifest、当前 profile 全部目标认证、能力六关全部通过且证据链接可回溯到封存记录；dirty 树、缺失 manifest、部分目标认证、伪造来源或已知 `UNSUPPORTED` 被无证据提升均失败。CI `s66` 证据由 `scripts/ci/verify-s66-evidence.mjs` 按同一 profile 校验：要求三平台同提交、必需 artifact 报告通过、认证车道/覆盖/能力/正式门禁报告诚实一致，仅允许带真实封存记录引用的部分认证目标，拒绝伪造 `certification=true`、跨提交/缺失/过期证据或能力门禁失败时的 `SUPPORTED` 声明；`--aggregate` 合并三平台封存记录重算覆盖、能力六关与 aggregate formal certification，重构 profile 的 `gate` 传入 `--require-certified`，未全部认证时失败。在 develop 或 feat/refactor-distribution-certification 上手动触发 CI 时，按 rc.5 profile 在 `s66` 作业内同时执行 `run-native-certification.mjs`（Web/Desktop/TUI 真实 Host、Enhanced、双制品、声明后端与 Windows guest）并把全部封存记录并入同一平台 shard；独立 smoke/artifact 门禁拒绝与当前 clean checkout 身份不一致的保留双制品清单。

## 失败处理

- 验收登记失败：按错误指向修正登记或投影；不得通过删除用例、合并 ID、放宽 `model.json` 枚举或跳过 `--shard` 检查来通过。分母与证据合同只能由维护者授权的 ALIGN 变更。
- 候选阶段退出失败：不得改用日常 `acceptance:migration`、已验收阶段、未来阶段或省略 `--stage` 绕过；必须补齐到期映射/新增入口/测试并让 `dueAssertions` 与 `runtimeObligations` 实际执行通过。不得把共享逻辑、内存端口或模拟平台结果列入运行义务，不得把受限宿主下无法执行的严格路径伪造成通过；无法在本机运行的项如实保留 `NOT_RUN` 并在阶段报告单列。
- 覆盖率下降：先补测试或确认是否为平台专有路径；不得为了数字降低阈值、排除文件或扩大 mock。确需排除时，在本文件与 `scripts/lib/coverage-thresholds.mjs`/`vitest.config.ts` 同时写明理由和替代证据。
- 分组集合变化：必须保持 `scripts/lib/test-groups.mjs` 对默认 include 的完全、互斥划分；新增 `.integration.spec.ts` 或 `.live.e2e.ts` 后缀会被现有分组自动吸收。
- 新运行时环：默认视为回归；确属必要的环必须更新 `scripts/check-import-graph.mjs` 的 `KNOWN_RUNTIME_CYCLES` 并在[实现依赖](../reference/implementation-dependencies.md)记录，不得静默通过。
- optional peer 进入静态图：视为最小组合可加载性回归；改为动态 `import()` 或把该代码移到独立构建面。
- Node 26 lane 失败：先确认是上游 `engines`/API 变化还是插件代码；不得通过放宽 `engines` 或跳过测试解决。
- 被中断的测试留下的 `.dsh-smoke` 目录可安全删除；`.test-logs/` 已被忽略，可作为失败证据保留。

## 相关文档

- [验证基线报告](../reports/2026-12-08-verification-baseline.md)：测试盘点、覆盖率基线、平台缺口与剩余风险。
- [实现依赖](../reference/implementation-dependencies.md)：模块图、已知运行时环与禁止导入。
- [兼容矩阵](../reference/compatibility-matrix.md)：29/8/14 与 CI 车道。
- [历史归档索引](../reference/historical-archive.md)：旧开发工作流的固定提交入口；其旧覆盖率阈值不再有效。
