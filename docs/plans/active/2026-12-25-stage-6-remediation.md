---
schema: 1
id: plan-2026-12-25-stage-6-remediation
type: plan
status: blocked
lang: zh
date: 2026-12-25
acceptance: pending
---

# Stage 6-R 整体验收整改

## 目标与范围

沿用[实施计划](./2026-12-14-stage-6-implementation-plan.md)与[独立运行合同](./2026-12-14-stage-5f-acceptance-model.md)，只处理 Stage 6 整体退出。

## 基线与非目标

A 为[整体审计](../../reports/2026-12-25-stage-6-overall-acceptance.md)的 c466333b，B 为[产品复核](../../reports/2026-12-25-stage-6-product-recheck.md)的 3106e51a。整改工作树独立计量，保留 rc.5、开发 pin 和 TUI 来源。兼容扩展与发布不在本轮。

## 任务与依赖

下表按两份报告的原始证据分派。冻结章节与 ADR 由[目标索引](../../target/README.md)及各目标的依据定位，逐断言与义务关联以[登记](../../../scripts/acceptance/obligations.json)为准。未另记结果的项目均待验证并阻塞签认。

| ID / 来源 | 优先级 | 目标、缺口与入口 | 整改和复验 |
| --- | --- | --- | --- |
| R0 A/B | P0 | 两轮登记可见性不同 | 核对 zip、原始分片及 Tree |
| R1 A | P0 | integration、storage，src/production/runtime.ts 的 Registry 来源 | 追踪组合根及独占写入，核查制品 |
| R2 A/B | P0 | capabilities，acceptance-evidence 汇总无整体裁决 | 分离运行对账与认证，校验历史和导入 |
| R3 B | P1 | ports，RT-SQLITE-01、RT-IPC-02 平台语义漂移 | 比对 e4a9bbe5 并复测 |
| R4 B | P0 | hosts，ACC-HOST-022 以外缺独立接受 | 复查原件，按候选重跑 |
| R5 B | P0 | core、operations，VOR-01 至 25 缺完整观察 | 固化 CORE-002 隔离及逐项验证 |
| R6 A | P0 | execution、operation-capabilities，X01 至 13 | 记录首拒与在途副作用 |
| R7 B | P1 | features，REMOTE-020 等 live 跳过 | 隔离 SSH、Broker、Windows 与 WSL |
| R8 B | P1 | lifecycle、hosts，LIFE-013 等七项 manual | 实机操作并保留独立观察 |
| R9 A | P0 | storage、execution，VOR-06、07、12、21 | 复验本机保护、peer 和创建时序 |
| R10 B | P0 | distribution，PLAT-017、HOST-001、019、023 | 分开认证槽与业务断言，实际替换输入 |
| R11 A/B | P1 | 工程门禁，ENG 与 ART，零命中与警告 | 核查覆盖范围、资源测量及双包 |
| R12 A/B | P0 | 整体候选、复审与同提交 CI 缺失 | 内部整改后申请候选授权，复审四域 |

## 验收与验证

按 5F 分期核算，Stage 6 到期 246 例、917 断言。静态、共享逻辑、制品认证和产品运行分别取证。保留失败与重试关系，禁止以分期通过推断整体通过。

## 收尾

同候选必需组合、跨阶段义务、工程门禁及独立复审全部满足后再申请维护者签认。此前保留冻结正文、阶段签认与整体阻塞状态。

### 协同整改交接

2026-12-26 以 develop 的 `96d0537c577b75f5e7d98b6cbba6bf48dc98a8ab` 为起点。交接包 SHA-256 为 `2a897e290cecd23e5fd142349250fb5365fcce497ad60aac832b264e4fa36f86`。复核交接目录、两份历史归档和逐断言重算后，按交接报告第 5 节分派 17 个工作包。独立工作树只交付分包差异，Lead 复核后在 develop 串行提交和推送。开发工作流按[验证门禁](../../development/verification-gates.md)记录实际作业。正式候选、独立复审与最终签认仍待完成。

U 的第一项整改按[登记与接管](../../architecture/authority-storage.md)区分行版本、域版本和授权修订。K 恢复双制品与能力证据，E 处理独立接受、纠错历史和候选隔离。各包原始观察及依赖状态随交接件中的 `coordinated-96d0537c/ledger.json` 单独保存。开发复验不产生正式产品通过数。

### 本轮环境裁决

维护者补充批准用 `windows-2025` 执行[Host 与平台登记](../../../scripts/acceptance/cases/5f-d-host.json)中 PLAT-004、012、017 的 Windows 11 责任。记录实际映像、系统构建、后端和能力。缺少的运行条件仍须单独列出。

当精确版本没有官方 Linux Desktop 制品时，本轮不执行对应组合。记录制品缺失依据和后续兼容验证责任，未执行的观察保持 NOT_RUN。HOST-012 依 RDR-01 单列限制。HOST-002、014 继续核对可用桌面平台，其他 Linux Host 的责任不变。保留 246 例、917 条断言、11 个认证目标与 215 个槽位，以及 19 个设计目标与 559 个槽位。

### 历史交接 Prompt

以下内容保留前轮交接时的执行背景。当前工作按上述检查点和维护者已批准的裁决推进。

```text
# Stage 6-R 续作开发 Prompt

请接管 develop 工作树，继续 Stage 6-R，唯一交付目标为 Stage 6 整体关闭。直接实施、测试、取证、独立复核和复验。一个工作包受阻时继续其他可执行项。禁止仅交计划、清单、文档或静态扫描结果。

## 先恢复上下文

1. 遵守 AGENTS.md、.agent/skills/documentation/SKILL.md、.agent/docs-policy/schema.json、docs/README.md 和 .agent/note/README.md。先看 git status、差异与未跟踪文件，保留已有变更。不得重置工作树。
2. 完整阅读 docs/reports/ 下 2026-12-25-stage-6-overall-acceptance.md、2026-12-25-stage-6-product-recheck.md、2026-12-25-stage-6-remediation.md，以及 docs/plans/active/ 下 2026-12-25-stage-6-remediation.md 和 2026-12-14-stage-6-implementation-plan.md。检查最新工作树及本地证据，按事实更新差异。
3. 重读 docs/target 下 13 份架构、2 份合同、ADR-0057 至 0083 的有效修订、5E 冻结与全验报告、5D VOR、5F 验收模型及全部专项、追踪与签认、S6-0 至 S6-6 的实施、整改、复审和关闭报告。核对当前 requirements、architecture、contracts、reference、development、roadmap 及实际代码。禁止改写已接受 ADR 或冻结设计。
4. 基线 c466333ba9d0692c03c98514f0698b03f9bee1a7。历史候选 3106e51af72ade97fe92b66d70d39627fcd36181 和 CI 51635291883 仅供历史复核。核对 .engineering/s6r/ 下归档、历史目录 history-c466、export-c466 和最新诊断。目录缺失先查临时归档与对应 CI artifacts。旧规格只在对应干净检出恢复，禁止转签。
5. 保持 out-of-tree、DSH 0.2.2-rc.5 重构基线、0.2.3-alpha.4 开发 pin、TUI 0.20.2、既有默认关闭和安全策略。不得查询、获取、比较或迁移 main 增量，不碰 Delta Register 与 MD-01 至 07，不升级依赖、不做 0.3.x、发布或 Stage 7。未经维护者明确授权不得 commit、push、合并、打 tag、发布或代签。
6. 本轮未提交诊断包在仓库外 Web 的 17 项驱动检查通过，不能外推到完整 HOST-001、Desktop、TUI 或正式候选。维护者已裁决 HOST-001 按冻结要求执行。list 的空 sessionId 和客户端指定授权来源按 invalid-arguments 拒绝。核对 src/command.ts、src/contract.ts、Web 与 Desktop 驱动及 protocols-and-interfaces。保留其他端点合同，不恢复旧的四项错误码预期。此裁决不构成其他合同变更授权。

## 按依赖顺序执行

### 一、生产架构与存储，优先消除 P0

逐章节建立目标、有效 ADR、现行合同、实现符号、生产入口、测试、运行观察和复核关系。复核 domain、application、authority、execution、features、adapters、hosts、distribution 八包。先追 src/production/runtime.ts、identity.ts、root-gate.ts、src/registry.ts、distribution/bootstrap、authority/migration 和各安装入口。确认固定 Web/Native、不可用门面、旧 JSON 写入和缺少 Identity Index 的实际范围。

按冻结设计实现唯一组合根及唯一授权真源。解决原始主根、WorkspaceKey、Store/Profile、HostRun、session、epoch、incarnation、串行 mutation、受控旧域同锁迁移、旧写入方排除、显式 Profile 认领、摘要、sealed、高水位、崩溃恢复及回滚拒绝。缺少迁移前置时安全拒绝，不能自动认领或双写。先在隔离的新装、旧装和故障环境验证，禁止操作用户数据。落地 Owner/Follower、严格双向 IPC、SQLite WAL 和 DB/WAL/SHM 创建期保护。通过源码、Host metafile、packed 成员和真实进程调用证明接线。仅导入模块或命中渲染字节不得通过。

### 二、跨阶段安全与产品行为

逐项复核 25 VOR 和 X01–X13。覆盖受管入口与冷恢复、Native 文件增量、建父暂存同步、排他新建、全部文件效果、编辑补丁、删除移动、并发清理、bash/pwsh/Job、Agent PTY 启动和输入、PTC 首启与复用。验证 Native 方案 A、Enhanced 双 Provider、品牌、writableRoots、根替换、撤权、断连、接管、旧引用、在途交错、后台任务和用户终端隔离。每例记录首拒、错误码、引擎进入、文件、进程、临时资源、DB、grant、marker、receipt 和泄漏。正向可用和负向零副作用分别取证。

将 VOR-04 现有严格 peer、SQLite 和写入回归扩展到真实 Host、会话和工具。复核 LC-1 至 LC-4、Ready、模式切换、卸载重装、恢复、Files、Search、Preview、Download、Instructions、Skills、LSP、Worktree、Auto Review、OPS、SSH、Remote、CLI、Web、Desktop 和 TUI。补完 HOST-001 的命令与面板同一 RootsView、跨端点解码、本地化错误及授权副作用独立观察。HOST-019 验证 pending plan 取消，HOST-023 保留正式 npm 来源、五类替换拒绝、PTY 原始记录、退出和重开。PLAT-017 验证 Windows B/C 独立发起、OpenSSH、WSL2、未 ACK、发行版消失、目标拒绝、模式 CAS、旧代退役和副作用。

### 三、验收设施与逐断言证据

以 scripts/acceptance 的 model、obligations、cases、certification、profiles、stage-6、entry-migration 为唯一登记，审计 check-stage6-product、transfer-acceptance、acceptance-evidence、acceptance-matrix、migration、stage-exit、各认证 driver、CI 及负向测试。保留已有命令语义。复核 21 Delta、77 INV、86 需求与 AC、6 工程义务、228 登记义务、287 例和 1,030 断言、19 目标和 6,150 条设计展开。5F 为 12/26，Stage 6 为 246/917，CI 为 22/66，Release 为 7/21。不得机械扩跑全部展开或把 Release 专属责任提前。

逐项完成治理 1/2、核心安全 109/427、业务 88/343、Host 平台 39/118、工程 9/27。以真实前置、操作、逐断言观察、原件摘要和独立复核裁决。复核历史 HOST-022 的 34 条登记与原始观察。校验每个必需组合及 optional/excluded 依据，防止遗漏、重复、混装、假观察、错误继承、自审、未决失败与错误豁免。完善多分片有界导入、不可变更正、重试链、独立可信复核来源、候选变更失效、CI 上传与干净检出重算。保留 8 MiB 单证据、16 MiB 索引保护。实际执行破坏性输入负测和完整规模恢复测试。检查整体门禁能否在真实合格条件下通过，不能靠固定失败或空集通过。

逐条复核 1,218 历史映射、29 新增入口、137 共享关联、33 运行义务。复查 RT-SQLITE-01、RT-IPC-02 拆分后的 251 条引用。处置 774 条 unresolved 和三项 OS 跳过，逐条保留依据。名称或文件命中不能替代断言验证。

### 四、真实环境、制品与工程门禁

按现有 CI 在仓库外临时目录安装精确 Host，确认没有从工程父目录解析开发版 LSP，保持 enforce。原生 macOS 验 Seatbelt、APFS、audit token 和受限 peer，Linux 验 bwrap、Landlock、handle、mount、lease、IPC 与双进程，Windows 验 SID、Token、DACL、Job、NTFS、FileIdInfo、reparse、低完整性、取消回收、Named Pipe、临时目录及 missing broker。复核 80 项 live，重跑已有三项，完成其余 34 项 SSH/Broker 与 43 项 Windows/WSL。只用专用测试环境，不修改日常 SSH、账户、服务或安全设置。

逐例完成 LIFE-013、HOST-011 至 014、020、021 的真实人工责任。观察失控、后端退出、重启、单实例、托盘、窗口、原生选择器、Web、键盘、八语言、窄屏、空态、卸载重装和恢复。认证仅按批准的 11 目标、215 槽位执行，完整保留 19/559 设计。区分 Linux Desktop、HOST-025 及 HOST-019 双版本的产品义务与认证范围。依据明确签认判定适用性，未决冲突单列 ALIGN，不擅自扩围或豁免。

复核最新零命中、七项排除、execution 与 core-auth 边界及资源警告。按工程预算串行执行 pnpm docs:check、agents:check、lint、typecheck、workspace:check、workspace:build、imports:check、resources:check、coverage:check、acceptance:check、acceptance:test、acceptance:evidence、acceptance:migration、acceptance:matrix、acceptance:stage-exit --stage S6-6、test、test:coverage、test:browser、smoke、pack:check、compat:check、licenses:check、verify:all，并运行 node scripts/check-stage6-product.mjs。所有结果绑定实际身份，代码变更后重跑受影响链。

### 五、正式候选与关闭治理

本地可独立整改完成后，一次性向维护者汇报差异、剩余证据并申请创建候选、推送和同提交 CI 的明确授权。未经授权不得执行。正式候选上运行 build:artifacts、check:artifact-parity、check:production-isolation、smoke:packed:dual、smoke:packed:dual:behavior、verify:packed:lifecycle、capabilities:check、certification:check 和既有真实认证车道。核对双包逐字节一致、Core fingerprint、exports、声明、负向消费、冷恢复、升级回滚、能力六关、三平台归档和同提交 gate。

组织真正独立的 A 架构、B 授权执行、C 业务 Host、D 证据 CI 四域复审，逐条修复复验。输出问题登记、15 目标矩阵、逐断言与适用性明细、VOR/X、live/manual、工程质量、双包和认证、独立复核以及带 SHA-256 和恢复步骤的证据包。区分基线、旧候选、工作树、正式候选与签认提交。坚持 PASS、FAIL、PARTIAL、BLOCKED、NOT_RUN、UNVERIFIED 的实际语义。全部条件满足后申请维护者签认，再按治理更新状态、closure_report、RM-0021、索引、双语配对和冻结目标归属。未满足时保留 blocked，并报告真实外部依赖、具体未完成代码与最小裁决请求。

全程中文分批汇报实际修复、失败重试、证明范围、覆盖变化及阻塞。不得记录凭证、用户绝对路径，不得伪造观察或复核者。最终按执行摘要、整改前后、实际修复、证据复现、P0/P1/P2、关闭裁决六节交付。现在直接执行。
```
