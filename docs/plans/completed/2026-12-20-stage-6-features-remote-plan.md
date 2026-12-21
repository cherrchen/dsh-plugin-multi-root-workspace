---
schema: 1
id: plan-2026-12-20-stage-6-features-remote-plan
type: plan
status: completed
lang: zh
date: 2026-12-20
acceptance: accepted
closure_report: report-2026-12-21-stage-6-features-remote-closure
---

# S6-5 业务与远端实施计划

## 目标与范围

2026-12-21 维护者授权关闭。候选 `6e9312d9` 已以 PASS WITH LIMITATIONS 验收，见[关闭报告](../../reports/2026-12-21-stage-6-features-remote-closure.md)。以下实施范围、授权限制与阻塞记录保留各自时间点的状态。

S6-5 在已验收的 S6-0 至 S6-4 基础上，把 Files/Search/Preview、Agent Context/Instructions/Skills/LSP、Worktree、Auto Review、OPS Compatibility、SSH 个人模式与 Windows 发起端迁入 `packages/features` 的六个私有入口，并接入真实私有适配器、Host、设置、客户端契约、国际化和唯一组合根。范围严格限于 S6-5；不正式关闭 S6-5、不把 S6-5 写入 `accepted`、不合并 `develop`/`main`、不启动 S6-6、不发布、不打 Tag、不改变公开合同、默认关闭、安全策略、存储格式或兼容范围，不修改上游 `deepseek-harness`。

总目标与冻结输入见 [Stage 6 实施计划](../active/2026-12-14-stage-6-implementation-plan.md)、[Stage 5E 运行义务](../active/2026-12-12-stage-5e-obligations.md)和冻结目标 [`features-v1`](../../target/architecture/features-v1.md)、[`integration-v1`](../../target/architecture/integration-v1.md)、[`ports-v1`](../../target/architecture/ports-v1.md)、[`operations-v1`](../../target/architecture/operations-v1.md)、[`operation-capabilities-v1`](../../target/architecture/operation-capabilities-v1.md)、[`capabilities-v1`](../../target/architecture/capabilities-v1.md)、[`lifecycle-v1`](../../target/architecture/lifecycle-v1.md)、[`activation-v1`](../../target/architecture/activation-v1.md)、[`hosts-v1`](../../target/architecture/hosts-v1.md)、[`execution-v1`](../../target/architecture/execution-v1.md)与 [`core-v1`](../../target/architecture/core-v1.md)。合同 owner 为 [Files](../../contracts/files-browsing.md)、[Agent Context](../../contracts/agent-context.md)、[Worktree](../../contracts/worktree.md)、[Auto Review](../../contracts/auto-review.md)、[OPS](../../contracts/ops-compatibility.md)与 [Remote](../../contracts/remote-environments.md)。

## 基线与非目标

- 开发主干与授权起点：`develop@a509363048c8e8b40796496e5f32aaf4ed3c97db`；S6-4 验收提交 `9b7818727ce50b56c65dae78eb882889725c87e8`，S6-4 关闭提交 `a509363048c8e8b40796496e5f32aaf4ed3c97db`。开发分支 `feat/refactor-features-remote` 从该最新 `develop` 建立（工作树基线一致）；未覆盖既有提交或工作区改动。
- 冻结分母：287 验收用例、228 项义务、19 个认证目标、15 份目标合同、25 项 VOR、X01–X13、64 项 RETAIN 产品 INV、12 项 AMEND、1 项 REPLACE 与 15 项分域 AC 保持不变。迁移登记共 1,218 条历史映射；其中 S6-5 到期 175 条（100 个不同用例、60 个历史来源路径），S6-6 仍有 41 条后续映射保持 pending/`NOT_RUN`。已登记 20 条既有 additions（S6-1 至 S6-4）保留不动。
- DSH 重构对照为 `0.2.2-rc.5`，开发 pin 为 `0.2.3-alpha.4`；不改变 allowlist、SSH 精确后缀、Auto Review 联合合同或根包公开入口。正式产品认证保持 `NOT_RUN`，`acceptance:evidence`/`acceptance:matrix` 保持 `NOT_RUN`、`certification: false`。
- 非目标：S6-6 双完整制品、packed 消费者认证、正式能力注册表认证矩阵、CLI/Desktop/TUI 制品级端到端认证与发布；不把本阶段共享逻辑、测试桩或单平台结果外推为完整产品认证。根包 `src/` 旧生产入口继续保留兼容。

## 任务与依赖

### 代码归属与依赖顺序

依赖方向固定为 `distribution → {hosts, features, adapters, execution, authority} → application → domain`。六个 features 子域互不导入实现，跨域只通过 application/domain 公共面、窄端口、只读投影与分布层注入；真实 Node 文件系统、Git 元数据、OpenSSH/SFTP 与 DSH 接缝进入 `packages/adapters`，唯一生产装配留在 `packages/distribution`，Host 只做入口/会话绑定/协议转换/视图贡献，不新增第二 Registry、Authority、Scope 或授权数据源。

1. **S6-5-PRE 工程准备**：核对 S6-0 至 S6-4 提交、基线、检查器与 CI 接线；建立本计划、迁移盘点与 additions 预登记；扩展验收门禁以分别表达六域的 shared-logic 到期断言、真实运行义务、平台观察与覆盖率专项归属。正常实施步骤无需重复等待确认。
2. **S6-5A Files / Search / Preview**：`packages/features/src/files.ts`，注入 LocalTree/Viewer/RemoteFiles 适配器与 `FeatureGate`；实现本地节点身份/根引用/incarnation 键控、本地接管与主根恢复、withheld 边界、规则与容量、远端列举/租约/搜索/下载/预览的独立绑定断言、双准入与迟到丢弃、严格协议和资源回收；真实本地文件适配器进入 `packages/adapters/src/platform/feature-fs.ts`。
3. **S6-5B Agent Context / Instructions / Skills / LSP**：`packages/features/src/context.ts`；拓扑快照与零根安全提示、顶层与触碰驱动指令注入/共享预算/撤销撤回/发现边界、用户上下文身份、Skills 发现/命名空间/开关矩阵、LSP 仓库路由与三类不可证明拒绝；所有投递按根与授权 incarnation 校验，review 可独立收集指令而不写主 delivery 状态。
4. **S6-5C Worktree**：`packages/features/src/worktrees.ts`；默认关闭、只读 Git 元数据发现、A/B 候选归属与歧义披露、提示生命周期与线协议、确认后经 Registry 队列复验、sidecar 归属、B 类专用清理与 fail-closed 开关；真实 Git 元数据解析适配器进入 `packages/adapters/src/git.ts`，真实临时 Git 仓库/Worktree 验证，不以假目录替代 Git 语义。
5. **S6-5D Auto Review**：`packages/features/src/review.ts`；默认关闭与双入口等价、精确发布联合合同/双代际隔离、只读 review 上下文投影与指纹、独立 reviewer 指令收集、失效/预算/非本地/代次失败分支、关闭回退到官方 owner 的选择与配置条件；不授予写权限、不建立第二 reviewer。
6. **S6-5E OPS Compatibility**：`packages/features/src/ops.ts`；实验性默认关闭、仅精确 `0.2.*` + 显式 `true` + 现代 Settings 启用、代次 token 与在飞保护、WW/RO deny 与 Full 未就绪/能力未知的正文前拒绝、结果观察者只记录不改结果、关闭风险披露；原生 fs/shell/PTC/PTY 围栏保持独立。
7. **S6-5F Remote / Windows 发起端**：`packages/features/src/remote.ts` 与 `packages/adapters/src/ssh.ts`；SSH 个人模式默认关闭与挂载五条件、凭据与输出边界、连接/绑定/复验/独立 Files 断言、复制无覆盖逐字节核验、命令最终准入与有界输出/取消/超时/未知、主机密钥扫描保存与注入拒绝、失败分类、Windows B/C 两阶段切换与平台诚实；仅在项目授权的隔离测试资源中验证，不使用真实用户远端或凭据。
8. **S6-5G 统一装配与跨域验证**：扩展 `packages/distribution/src/bootstrap.ts` 唯一组合根与 `packages/hosts` 的 Web/Desktop/TUI/CLI 贡献、设置字段、客户端协议/国际化接线；接入 S6-3 操作帧与 S6-4 生命周期/能力六关，保持 Provider 撤换后的旧调用拒绝、拒绝入口寿命覆盖 HostRun、失效实例不可原地恢复及显式健康冷恢复约束；测试跨域独立失效与并发隔离。

### S6-5-PRE 完成与候选整改记录

- 基线核实：`develop@a509363048c8e8b40796496e5f32aaf4ed3c97db`、S6-4 验收提交 `9b7818727ce50b56c65dae78eb882889725c87e8` 与 `stagePlan.current=S6-5` 一致；开发分支 `feat/refactor-features-remote` 从该提交建立，未覆盖既存工作。验收分母保持 287 用例、228 义务、19 认证目标、15 目标合同、25 VOR、X01–X13、64 RETAIN INV、12 AMEND、1 REPLACE 与 15 分域 AC；迁移登记 1,218 条，其中 S6-5 到期 175 条（100 用例、60 历史来源）、新增入口 8 条，S6-6 后续 41 条保持 pending/`NOT_RUN`。
- 预登记门禁：`scripts/acceptance/stage-6.json` 已表达 S6-5 的 requiredEntries、dueAssertions、runtimeObligations、evidenceRequirements、原生平台观察与覆盖率专项归属；`pnpm acceptance:check`（5 shards/287 用例/228 义务覆盖）、`pnpm acceptance:test`（95/95）、`pnpm acceptance:migration`（1218 映射，日常回归 S6-4、current=S6-5）通过。`pnpm acceptance:stage-exit --stage S6-5` 输出 `shared-logic 62/62`、`runtime-obligations 8/8（32/32 测试）`、`due 175/175`、`additions 8/8`、下游 41 条 `NOT_RUN`、`certification=false`。
- 候选自审整改：两轮独立代码/安全复核发现并已在工作树整改远端 Files 传输键/定时器与取消准入、预览资源归属、远端管理面板伪造标记、Windows 发起端跨会话确认、本地复制拒绝边界/保护 home/工具只读上限、SSH 远端根 canonical 包含与下载上限、适配器能力透传、Worktree 全操作准入与等待器复验、Review/Context 双阶段复验与预算上限、OPS 结果交付前复验、动态 `instructionsBudget` 设置、本地原子写入取消清理及 Git `confirmMissing` 身份校验。整改回归测试通过；最终候选提交与完整 CI 证据见候选报告。

### 历史来源与目标入口映射

175 条 S6-5 到期映射逐条登记到实际新增入口、导出符号、测试文件与测试名称；不机械合并到少数宽泛测试。60 个历史来源归属原则：

| 历史来源组 | 目标入口 | 责任 |
| --- | --- | --- |
| `src/workspace-files.ts`、`src/files-search.ts`、`src/remote/{files-service,files-contract,files-search,panel-contract}.ts`、`src/client/{files-tree/,file-preview/,locales*,panel-client,WorkspaceFoldersAction}` 等 Files 来源 | `packages/features/src/files.ts`（及 Host/客户端接线） | 节点身份、本地/远端 Files、搜索、下载、预览、菜单与协议 |
| `src/instructions.ts`、`src/skills*.ts`、`src/skills/`、`src/lsp.ts` | `packages/features/src/context.ts` | 拓扑、指令、Skills、LSP 与 incarnation 分派 |
| `src/worktrees.ts`、`src/worktrees-contract.ts`、`src/worktrees/*`、`src/client/worktree-client.ts` | `packages/features/src/worktrees.ts` | 发现、提示、归属、清理、协议与开关 |
| `src/review-context.ts`、`src/auto-review/*`、相关客户端入口 | `packages/features/src/review.ts` | 上下文、指纹、双代际加载与关闭回退 |
| `src/ops-compatibility.ts`、`src/client/ops-settings.tsx` | `packages/features/src/ops.ts` | 版本/设置状态机、代次、守卫与观察者 |
| `src/remote/{capabilities,exec*,manifest,personal*,plane,profile-guard,protocol,result-guidance,ssh-*,tools,transfer,initiator/}` | `packages/features/src/remote.ts` 与 `packages/adapters/src/ssh.ts` | SSH 控制面、绑定与 Files 授权、复制/命令、主机密钥、Windows B/C |
| Host/客户端/设置/国际化来源 | `packages/hosts/src/*`、`packages/features/src/*`、`packages/distribution/src/bootstrap.ts` | 活 Session 绑定、贡献、设置/文案与生命周期接线 |

无历史来源的新增入口（如六个 features 模块、真实 adapters、组合根/宿主接线）登记为 additions，注明关联用例、实际导出的入口、测试路径与名称。任何新增入口必须有非空生产实现和真实调用链，禁止空导出、固定成功、仅测试可达代码。

### 验收追踪与阶段门禁

- VOR-16：Files、agent/pre-step、Skills 与 LSP 查询按 authorization incarnation 分派；换根/重加丢弃旧帧；本地路由不继承远端授权或以远端规则替代本地规则。
- VOR-17：Worktree、Auto Review、OPS 与 Remote 各自独立失效与默认关闭，一个子系统关闭/失效不改写另一个的设置、根或授权，逐项保留 9/8/8/12 的分域证据。
- RETAIN INV：64 项保留产品不变量逐条由合同测试与真实运行证据映射；15 项分域 AC 与 X01–X13 既有回归保持，不以共享逻辑替代真实执行、平台或工作树/进程证据。
- 阶段退出登记 `scripts/acceptance/stage-6.json` 增补 S6-5 的 `requiredEntries`、`dueAssertions`（shared-logic）、`runtimeObligations`（真实 Host/文件系统/Git/进程/SQLite 等）、`evidenceRequirements`（`shared-logic`、`host-runtime` 等，`outputStatus=NOT_RUN`、`certification=false`）、适用的原生平台观察与三平台 CI 显式执行。阶段退出只读，不写 `.engineering/acceptance`，不生成 `SUPPORTED` 或认证。

### 必需私有端口与适配器

- 共用只读 `FeatureScope` 投影与 `FeatureGate`：仅从活 Authority 视图、Domain 投影和 S6-4 组合状态派生；实际调用在操作帧内重新准入，Ready/缓存/投影不成为授权票。
- Files：`LocalFilesPort`、`RemoteFilesIoPort`、`RemoteFilesAuthorizationPort`、ViewerCandidates 与严格面板协议；Node 文件系统、有界搜索、watch 与原子 JSON/sidecar 存储进入 `packages/adapters/src/platform/feature-fs.ts`。
- Context：有界文件读取/realpath/list 端口、Settings/指令候选来源、Skills 读取与 LSP Query 注入；不引入新文件系统授权。
- Worktree：`WorktreeInventoryPort`（`packages/adapters/src/git.ts` 读取 `.git`/common/admin/HEAD/config/index 元数据，禁止启动 git 子进程）、Registry 串行队列命令端口与 sidecar 存储端口。
- Review：Registry refresh/read 端口、独立 instruction 收集端口、loader/implementation 选择端口与 OPS 代次观察；不与主 Agent 共享 delivery 状态。
- OPS：Settings/版本观察、可信 dispatch/准入 ctx、代次 token 与活动观察端口；不替换原生围栏。
- Remote：`SshPort`/传输与有界流端口、主机密钥扫描/known_hosts 解析保存端口、受保护连接/绑定存储与 Windows B/C deploy/prove/record 端口；真实 OpenSSH/SFTP 适配器进入 `packages/adapters/src/ssh.ts`，密钥仅由本机受保护存储持有，不进入项目、日志或模型。

### 测试设施与平台责任

- 纯判定/端口合同测试覆盖共享逻辑与拒绝分支；真实适配器集成测试覆盖临时文件系统、真实 Git 仓库/Worktree、真实 OpenSSH/SFTP（可用隔离 loopback 时）与真实子进程；真实 Host/公开入口测试覆盖 Web/Desktop/TUI/CLI 贡献、设置、国际化与生命周期接线；负向测试证明拒绝、零副作用、撤回/迟到/并发清理；平台条件测试按 `darwin`/`linux`/`win32` 实际运行，不跨平台外推。fake 与测试夹具只证明其逻辑，不替代真实 Host、进程、Git、SSH 或原生平台。
- 新增业务代码纳入覆盖率与资源治理；不为通过放宽 skip/exclude/timeout/阈值或删除分母。保留 S6-2/S6-3/S6-4 原生回归与既有共享契约。
- 真实 SSH/loopback、Windows 发起端与原生平台组合仅使用项目授权的隔离环境与临时资源；未运行组合标记 `NOT_RUN` 并在报告与 CI 产物中保留。

## 验收与验证

- S6-5-PRE：完成基线/迁移/门禁盘点并在本计划记录；`acceptance:check`、`acceptance:test` 与阶段退出结构校验拒绝 S6-5 到期映射缺失、伪造测试名/入口、错误证据类别、分母缩减与未运行组合伪造。
- 实施验收：六域生产实现与真实接线完成后，逐条核对 175 条到期映射、新增入口与测试名称均真实存在并执行；`pnpm acceptance:stage-exit --stage S6-5` 分别执行 shared-logic 到期断言与真实 runtime 义务，输出下游 S6-6 41 条 pending/`NOT_RUN` 与认证 `false`。
- 工程门禁：`pnpm docs:check`、`agents:check`、`lint`、`typecheck`、`workspace:check`、`workspace:build`、`imports:check`、`resources:check`、`test`、`test:coverage`、`smoke`、`pack:check`、`compat:check`、`acceptance:check`、`acceptance:test`、`acceptance:migration`（回归最近已验收 S6-4）、`acceptance:evidence`、`acceptance:matrix`、`test:panel-browser`、`test:remote-tree-browser` 与本阶段专项测试通过。`acceptance:stage-exit --stage S6-5` 必须显式执行，`acceptance:migration` 不替代候选阶段退出。
- 候选提交在同一提交的完整 CI 中验证：核对实际 SHA/树、平台/Node/DSH 版本、三平台阶段退出 JSON、所需作业与最终 gate；失败须修复并在新提交重新验证，基础设施失败保留记录可同提交重跑但不得拼接历史绿测。
- 自审与报告：完成候选代码复核、问题分级与整改回归；产出实施与验证报告、复核记录、必要架构/合同/参考/设置/国际化更新、迁移与门禁登记、路线图/索引/`source_sha256` 更新。最终报告列明分支/SHA、PRE、实现与真实接线、175 条映射、新增入口、VOR-16/17、INV/AC 覆盖、测试与覆盖率、完整 CI 链接/产物、复核整改、未验证组合与遗留风险，并给出阶段验收建议（PASS / PASS WITH LIMITATIONS / BLOCKED）。

## 风险与回滚

- 主要风险：新私有实现与旧 `src/` 语义漂移、跨子域越权/第二授权源、迟到异步结果在撤权/换根后复活、远端凭据/路径泄漏、Windows/Git/SSH 原生差异被单平台外推、以及将共享逻辑或测试夹具误计为运行认证。缓解：唯一投影/门禁、每操作重验证、严格协议/预算、真实适配器集成、平台条件留痕与独立复核。
- 回滚/失效：任一包边界、授权源、Provider 寿命、操作帧、迁移或证据校验失败即拒绝受影响入口并停止本阶段退出；不通过删减分母、降低阈值、静默关闭检查或改用旧引用恢复。代码回滚以分支提交为单位，不回写冻结目标、已接受 ADR 或上游包；保留旧根包生产入口与默认关闭保护。
- 未完成前保持 `stagePlan.current=S6-5`、S6-5 不进入 `accepted`、S6-6 映射 pending/`NOT_RUN`；遇到超出授权的合同/语义变更先完成独立可推进项，再集中说明决策证据。

## 文档影响

本计划与 PRE 记录进入 `docs/plans/active/`；六域实现结构与当前边界补充 `docs/architecture/`（新增/更新索引并保持事实单一 owner）；若合同/参考/设置/i18n 行为有当前事实更新，更新对应 owner 文件与中英文对照、`source_sha256` 和索引；点时间验证结果进入 `docs/reports/`，复核记录进入 `docs/reviews/`；`docs/roadmap/current.md` 反映 S6-5 进行中但未关闭；更新迁移登记、阶段门禁与覆盖率归属文档。保持中文规范源、Legacy Ratchet、AGENTS 预算与既有 ADR 正文不变。

## 收尾

S6-5-PRE 完成后进入正式开发，不中途等待重复确认。全部实现、测试、登记、文档、自审和同提交完整 CI 验证完成后，停留在 `feat/refactor-features-remote` 等待独立复审及正式关闭授权；不合并 `develop`/`main`，不启动 S6-6，不发布、不打 Tag，不把 S6-5 写入 `accepted`。

2026-12-20 [独立复审与整改记录](../../reviews/2026-12-20-stage-6-features-remote-acceptance.md)判定 BLOCKED。按维护者确认的冻结设计调整私有授权存储和跨进程接口。当前仍需完成受信 Host 接线、原生后端与迁移证据核对，并对整改后的同一提交重新验证。保持 S6-5 pending。
2026-12-20 本地整改已补受保护 Host/Settings 通道、生产 Helper 与 WSL 端口接线、Authority 摘要与目标校验、Windows 部署记录 CAS 与活动代次绑定、真实 OPS dispatch 守卫及对应回归；原生 Windows、真实远端资源与三平台 CI 仍为 `NOT_RUN`，需整改后同一 SHA 的独立复审与阶段验收，保持 S6-5 pending。

2026-12-20 [整改候选复审](../../reviews/2026-12-20-stage-6-features-remote-recheck.md)核实了候选的三平台 CI，发现 Windows 后端分流和迁移证据仍有缺口。工作树已修正未选择、证明漂移和跨后端回退风险。WSL2 来宾传输、原生复验和新候选完整 CI 尚未完成，保持 BLOCKED。

2026-12-20 工作树已接入来宾扫描、文件、受限 Helper 和独立 Desktop 能力探测，补上旧代次拒绝与受信行覆盖测试。隔离 Windows 运行入口见[复验记录](../../reviews/2026-12-20-stage-6-features-remote-recheck.md)。等待原生 B/C、真实 SSH 与同提交 CI 证据，维持 S6-5 pending。

2026-12-20 按[Windows 专项记录](../../reports/2026-12-20-stage-6-features-remote-windows-verification.md)关闭 B 本机部署与重载、未选择时挂载与主机密钥 I/O 守卫、Desktop 独立探测与 Web 隔离子项。新候选仍须复验重建测试、真实 B 远端与 WSL2 C、双向切换和旧代退役，补齐 Windows 全测、覆盖率、阶段退出与同提交 CI。S6-5 维持 BLOCKED。

2026-12-21 [最终候选复审](../../reviews/2026-12-21-stage-6-features-remote-final-review.md)核实 e4a9bbe5 的同提交工程证据并发现三项 P1。整改将确认归属、工作区授权范围和 ACC-REMOTE-019 三处投影回归纳入阶段退出。原有子进程输出观察保留并关联 ACC-REMOTE-002 第 2 条断言。新候选需独立复核同提交三平台 JSON、Windows 专项和完整 CI，保持 pending。

2026-12-21 扩展复核按来源和行为检查 175 条登记，校正 LSP、开关、Host 退役、连接、复制、输出、Worktree 和 Review 等关联。与 e4a9bbe5 相比，86 条仅调整测试文件或名称，分母及来源未变。113 个不同测试组合中，本地执行覆盖 174 条映射，Windows 枚举须核验同提交 native 产物。新增 ACC-REMOTE-022 回归先复现移除后按旧标识重建导致授权恢复，再验证重建和配置改回均须重新确认。阶段退出运行测试共 35 项。真实制品交互与认证仍按 S6-6 边界单列。
