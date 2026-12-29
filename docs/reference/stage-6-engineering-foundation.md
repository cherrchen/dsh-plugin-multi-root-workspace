---
schema: 1
id: ref-stage-6-engineering-foundation
type: reference
status: current
lang: zh
date: 2026-12-16
---

# Stage 6 工程基础参考

## 范围与适用版本

本文拥有 S6-0 建立并由 S6-1-PRE 与 S6-2-PRE 修正的 workspace 工程契约、依赖图、验收证据登记、历史树追踪、阶段退出检查与精确矩阵操作入口。适用于 Stage 6 重构分支；行为基线固定为 DSH `0.2.2-rc.5`。产品行为、授权语义与发布支持范围不变。

目标设计见[装配图](../target/architecture/integration-v1.md)与[发行设计](../target/architecture/distribution-v1.md)；阶段边界见[Stage 6 实施计划](../plans/active/2026-12-14-stage-6-implementation-plan.md)与 [S6-2 Authority 与存储实施计划](../plans/completed/2026-12-16-stage-6-authority-storage-plan.md)。本文描述已实现的工程设施；S6-1 的 Domain/Application 实现见[领域与应用核心](../architecture/domain-application-core.md)，已通过验收并由关闭提交 `30325321` 固化；S6-2 已关闭，见[复核及关闭报告](../reports/2026-12-19-stage-6-authority-closure.md)。

## 技术参考

### Workspace 与公共面

`pnpm-workspace.yaml` 同时包含现有发布包与 `packages/*` 私有包。八个私有包为 `domain`、`application`、`authority`、`execution`、`features`、`adapters`、`hosts`、`distribution`，统一使用 `@dsh-plugin-multi-root-workspace/<package>` 命名，只通过各自 `package.json` 的 `exports` 暴露冻结目标入口。现有根包名称、`exports`、`files`、client loader 锚点与 `src/` 实现保持不变；私有包不进入发布 tarball。

S6-1 已实现 `domain` 与 `application` 的纯函数、端口/用例与视图；S6-2 已实现 `authority`、`adapters` 与 `distribution/bootstrap` 的 Authority/存储组合入口；S6-3 已实现 `execution` 的 Native/Enhanced Provider、文件效果、进程/PTY/PTC 围栏与操作帧；S6-4 已在 `adapters/dsh`、`distribution/launcher`、`distribution/bootstrap`、`hosts` 与 `application/views` 中实现组合健康、运行绑定、能力六关、激活协调、Host 接线、退役/恢复和生命周期视图。S6-5 已实现 `features` 的六个冻结业务入口（Files、Context、Worktree、Review、OPS、Remote）、`adapters` 的真实 Node/文件系统/Git/SSH/Windows 端口及 `distribution` 的统一组合根与 Host feature 路由，结构见[业务功能与远端](../architecture/features-remote.md)；`hosts` 继续只做入口、活 Session 绑定、协议转换与视图贡献，不包含业务工作流或占位返回。私有包不得声明 `main` 或 `types`，必须提供非空 `packageDocumentation`，入口仅由 `exports` 决定。静态允许方向为：

```text
distribution → {hosts, features, adapters, execution, authority} → application → domain
```

中间层也可直接依赖 `domain`。跨包导入只允许包名及已声明 exports；禁止相对跨包、`src/` deep import、未导出子路径和反向依赖。node 环境包只能通过 `workspace-boundaries.json` 中显式的 `externalDependencies` 声明已被根清单 pin 住的外部依赖，且版本必须与根清单一致。S6-2 有限 ALIGN 允许 `packages/adapters` 声明 `@deepseek-ai/node-addon-system` `0.1.2`（根 peer/dev pin，宿主随 DSH 提供），用于复用既有 `flock` 原生原语；该声明不新增发布依赖、不改变根包 `exports`、`files` 或任何公共入口。

### 工程入口

| 命令 | 职责 | 失败条件 |
| --- | --- | --- |
| `pnpm workspace:check` | 校验私有包、非空描述、禁止 `main`/`types`、exports、依赖方向、构建配置与根发布面隔离 | 包缺失、非私有、无效声明、入口或方向不符、根公共面漂移 |
| `pnpm workspace:build` | 清空 `lib/` 后按依赖层级先构建各私有包声明与模块，再执行 `--noEmit` 类型检查 | 任一包构建、类型或声明生成失败 |
| `pnpm imports:check` | 扫描 `src/` 与 workspace 生产根，解析静态、动态、type 与 typeof 边，重算文件/包 SCC、入口可达和禁止边 | 新环、悬空导入、深导入、反向依赖、平台或 peer 边界违规 |
| `pnpm coverage:check` | 将全部生产源文件映射到既有覆盖分组或明确平台专有分组 | 新生产文件未归组；不改变既有阈值 |
| `pnpm resources:check` | 覆盖根与包脚本、verify 子任务和 CI 工程入口 | 未登记入口、依赖无效、策略旁路 |
| `pnpm acceptance:check` | 校验 287 条用例、228 项义务、19 个认证目标及冻结设计投影 | 分母、引用、展开、证据类别或追踪投影不符 |
| `pnpm acceptance:evidence` | 校验独立运行登记并生成汇总；绑定真实提交/树或制品身份、认证目标与精确轴组合，保留失败历史与最终接受状态，并按 `verificationClass` 分离共享逻辑与运行证据 | 错身份、缺证、错树、跨提交拼接、目标或轴不符、重复 accepted 组合、未复核、静态证据冒充运行证据或缺失 `verificationClass` |
| `pnpm acceptance:migration` | 日常回归：校验签认 Git 树历史路径、双向入口映射与最近已验收阶段的到期/退出检查 | 历史树不可读、来源丢失、到期目标缺失、阶段前置/必需入口/测试名或到期项阻塞 |
| `pnpm acceptance:stage-exit --stage <S6-x>` | 候选阶段退出：只接受显式 `--stage` 且目标必须等于当前阶段；校验迁移与阶段退出，并分别执行 shared-logic `dueAssertions` 与真实 `runtimeObligations` | 缺少阶段参数、使用已验收/未来阶段、pending 到期映射、缺失入口/测试、due 断言或运行义务失败、证据要求不符 |
| `pnpm acceptance:matrix` | 展开精确版本、能力子集、平台、Host、制品、模式和后端的适用交集 | 漏项、重复、跨轴外推或未声明排除 |
| `pnpm acceptance:test` | 运行验收门禁正负夹具 | 任一夹具失败 |

导入图缓存只保存解析记录；包方向、exports、SCC、可达性与禁止边在每次命中时重算。缓存身份包含 workspace 清单、规则、解析器与 TypeScript 版本。源文件读取按实际文件大小有界分配，不使用固定最大缓冲逐个文件复制。

覆盖率映射不降低阈值、不排除既有文件，也不把未执行文件当作已覆盖。迁移时按来源路径保留安全、上下文、Files、远端与客户端分母；平台专有文件必须具有明确替代证据类别。

### 独立运行证据

运行登记保存在被忽略的 `.engineering/acceptance/runs/`，与 `scripts/acceptance/` 中的规格分开。`specCommit` 须匹配当前模型、用例、认证目标、义务和已有的 `stage-6.json`。`testedCommit` 须为 40 位小写 SHA，且指向仓库中真实、无歧义的 commit 对象。`runtime.testedTree` 等于该提交的树。制品运行记录 `artifactSha256`，并要求 `artifactSourceCommit` 和 `artifactSourceTree` 分别等于受测提交与树。无制品运行须说明依据且不能带制品来源字段。

每条运行记录 HostRun、CPU 架构、系统构建、变体、逐断言预期与实际、独立观察、拒绝副作用、证据包摘要、复现步骤和复核结论。运行阶段不得早于用例的 `implementation_stage`。每轴填一个实际值，DSH 或 TUI 版本须精确到矩阵展开的版本。声明 CT 时核对目标、Host、平台、制品、模式与后端。无 CT 时显式填 `targetId: null`。验证类别允许 `shared-logic`、`authority-runtime`、`execution-runtime`、`host-runtime`、`artifact-runtime`。共享逻辑与内存端口不证明真实运行。

#### 追加、更正与恢复

[登记工具](../../scripts/lib/acceptance-evidence.mjs)核对每条不可变副本，并按[登记、移交和恢复流程](../development/stage-6-testing.md)发布有序索引。首次登记前允许没有索引，已发布的空索引无效。核对已登记副本时，索引行和副本各自解析后再以 `JSON.stringify` 紧凑序列化，结果须一致。缩进可以不同，嵌套字段的顺序也须保留。追加读取固定旧尾片，发布后复读新索引并重算全历史摘要。只有刚被替换且摘要仍匹配、没有别名的派生尾片可回收。不得清理原件、旧归档、未完成写入或其他孤立分片。移交与正式复核拒绝活动锁和遗漏的不可变记录。

同一组合最多一条有效的 accepted。`retryOf` 指向原记录，除 HostRun 可变外须保持用例、提交、规格、目标、验证类别、实际轴和运行身份。只有同一链上的已接受重试可解决前序失败。旁支的未决或失败记录继续阻断。

按 RDR-04 撤销错误 accepted 时，追加带新 UUID 的 `schema: 1` 记录。字段包括 `runId`、原运行的 `revokes`、原记录紧凑 JSON 的 `originalSha256`、理由 `reason`、原执行者 `executor` 和 `review`。复核状态为 revoked，记录独立 reviewer 与 time。独立说明保存在同目录 `<runId>-revocation.json`，包含上述全部字段及非空 `finding`，其摘要为撤销记录的 `reportSha256`。撤销不覆盖原 accepted 与原件。重采须使用新运行 ID、新观察和独立复核，`retryOf` 指原运行，`correctionOf` 指撤销记录，时间晚于撤销。重采失败后继续按原链重试。

#### 候选与独立复核

正式运行的 `specCommit` 等于 `testedCommit`。运行、证据包及每个事件共同绑定 `executor`、验证类别、重试与更正关系、实际轴和 runtime。其 `ciRunId` 为正十进制字符串，`ciAttempt` 为正安全整数。一次[移交](../../scripts/transfer-acceptance.mjs)只接收同提交同次尝试，CI 导出另核 GitHub 环境身份。旧候选和其他尝试另存，其历史不替代或阻断本次结果。旧格式缺执行者或尝试身份时不能用于正式接受。

[产品对账](../../scripts/check-stage6-product.mjs)要求外部可信渠道提供复核 JSON 的摘要。历史中须有匹配候选提交、CI 运行和尝试编号的记录，否则拒绝复核。附件存为复核目录下的 `blobs/<sha256>`。运行者或工具自行声明的身份、摘要及测试夹具均不能提供独立授权。

- `ci.evidenceSha256` 固定 GitHub CI 的 databaseId、attempt、headSha、headBranch、event、workflowName、url、status、conclusion 和 jobs。`ci.jobsSha256` 固定对应尝试的完整作业 API 原件，按作业 ID、提交、运行、尝试、名称和镜像核对。只接受 develop 上手动触发的正式 CI，所有必需作业及唯一 gate 均须实际成功。可选 Windows 版本车道不取代三条必需 Windows 作业。
- `ci.coverageSha256` 固定同次 CI 的 `s66-coverage.json`。每个平台的 `metaSha256` 指向 `s66-meta.json` 原件，须与本次运行、系统、架构、Node、ABI、制品清单和认证登记摘要逐项相符。逐平台核对独立封存的 `dual-manifest.json` 与本地已核验候选的构建、输入、输出和两个包的身份，另核对 11 个认证目标、215 个槽位、六道能力门禁和每项必需能力。制品运行、声明制品或以任一双包名为 `variant` 的运行都须有精确包名与 SHA-256。真正的无包运行保留实际 `variant` 和 `nonArtifactReason`。平台实测的 `runtime.cpuArch` 和 `runtime.build` 分别等于对应平台的 `arch` 和 `osBuild`，DSH 或 TUI 版本另按 `axes.versions` 逐项核对。候选双包来源以 `candidatePair` 返回的完整清单为准，认证汇总的裁剪清单另作一致性核验。`s66` 作业按 `currentDualManifest` 只选本次运行和尝试的 `s66-<runId>-<attempt>.json`，缺件即拒绝。其他作业与离线复算按 `.engineering/build.json` 选择。独立恢复须保留对应 Linux 构建记录、双包及元文件。原始清单及其他人工附件只存于仓库外的私有审查目录。
- `scopeSha256` 固定独立复核的 T 清单。正式对账从原件重读清单，按[运行前核对程序](../development/stage-6-testing.md#运行前核对组合与测试位置)比对完整投影和 UTF-8 字节。局部附件核对不能代替全量对账。清单含 schema 1 和 246 个用例的 `cases`。每例含 level、combinations，每项含 kind、basis、targetId、axes。mandatory 另含 verificationClass 和实际 variant，两包分别列项。冻结排除另含 exclusionCode。实际决定须完整匹配清单，必需组合另以 runId、executor、reviewer、适用的 artifactSha256 和逐断言 observations 关联原件。每项观察须有 index、actualSha256、rawSha256，deny 另有 absenceSha256。optional 和 excluded 提供适用性原件 basisSha256，不附运行。
- `identitySha256` 固定外部身份清单。清单含 source、finalSigner、scope 和按历史顺序列出的本次 executions，每行有 runId、executor、reviewer、recordSha256 及外部可核验的 provenance。scope 绑定 candidate、historySha256、ciRunId、ciAttempt、scopeSha256、coverageSha256。四域报告分别绑定 scope、domain、reviewer、status、identitySha256、decisionsSha256 和 finding。决定摘要按 Host 图摘要、用例、义务三项组成的紧凑 JSON 数组计算。四域复核者须相互独立且不得执行对应工作。finalSigner 只指定独立的最终签认人，不代表已签认。

#### 实际运行附证

T 清单要求的 Windows 替代环境及 TUI 运行须保存 `slot.receiptSha256`。附证以 scope、caseId、runId、targetId、axes、executor、reviewer、hostRun 和 recordSha256 定位记录，并含 source、finding、rawSha256。最后一项必须指回本次运行的 JSONL 证据。身份事件以 `kind=identity` 及 `expect` 定位，每种观察恰有一条通过记录。观察者须独立，事件介于运行和复核之间。

- PLAT-004、012、017 用 `Windows runner` 核对当次 s66 作业、运行编号、尝试、平台、架构、实际系统名与构建号。附证含 runner、jobId、jobName、platform、cpuArch、osBuild、system，与 jobs API 的 `s66 distribution certification (win32)` 和分片逐项对应。限已批准的 `windows-2025`，如实记录 Windows Server 2025 和 `Windows_NT` 构建号。
- PLAT-017 再按 lane 核对 `Windows initiator`。B 要求 `openssh` 与 `System32/OpenSSH/ssh.exe`，C 要求 `wsl-bridge`、wslVersion 2 与实际以 `-microsoft-standard-WSL2` 结尾的内核版本。两条路径不能复用运行身份或观察原件。
- TUI 附证含 hostVersion、dshVersion、packageName、integrity、entry 和 backend。用 `exact TUI npm tarball identity` 核对前端版本、npm 完整性、已验证的来源映射及候选工作流 `jobs.s66.env.DSH_CERT_TUI_SHA256`。另核对 `TUI entry` 为 `bin/dsh-tui.js` 及 `DSH backend package version` 与 `tui-dsh-backend` 的实际结果。

另有对照义务的用例以 `companionSha256` 关联主记录的 runId、recordSha256 和独立的 hostRun、执行者、复核者及观察。外部身份清单的 `companions` 按 caseId 核对这些执行、附证摘要与外部来源 provenance。桌面手工对照要有八种语言的实际结果，拒绝对照要有首拒和未产生效果的原件。同次桌面执行可用一段连续录像覆盖多种语言。不同执行不可共用原件。HOST-019、025 跨目标的运行标识与 B、C 及对照执行按同一身份规则去重，改变大小写、兼容字符或外层空白不产生独立运行。

#### 独立复算

在受信管理环境调用 `await reconcile(root, file, digest, { managedSource, evidenceDirectory })`。复核文件与其摘要由独立渠道保管。按[工件身份规则](../development/stage-6-testing.md)先核对原始名称与完整集合，再把同次三份原件分别置于 `evidenceDirectory` 下的 `s66-evidence-darwin`、`s66-evidence-linux` 和 `s66-evidence-win32`。该目录不混放其他材料。

受信部署方附着可重复读取的 `managedSource`。每次读取都要核实同一授权主体、依据和原始索引摘要。管理执行者即使没有出现在产品运行清单中，也不得参与复核或最终签认。独立重开三平台原件与本地干净检出的认证登记，逐记录比对，再分别重算本地门禁和三平台聚合。两者都须与同一候选的外部覆盖报告一致。缺少来源时拒绝，`readReview` 仅供结构及局部附证检查。

#### 适用性与计数

RDR-01 只允许 HOST-012 的 Linux Desktop rc.5 在无官方制品原件、独立复核和后续验证责任齐全时登记 LIMITED。保留完整适用范围与三条 NOT_RUN。相关 VOR-08、CD-A05 仍须独立核算其他到期责任，不能因此判 PASS。HOST-019 两个精确版本与 HOST-025 开发 pin 逐目标保留独立产品实测，不改变正式认证分母。

维护者另准跳过确无官方制品的 Linux Desktop 组合。HOST-002 与 HOST-014 各自将 `CT-desktop-linux-rc5` 的 Native、Enhanced 分开登记为 excluded，依据为 `no-official-linux-desktop-artifact`。各槽保留 NOT_RUN、独立 reviewer、followUp 的 owner 和 action。basisSha256 对应原件须给出 source 与 finding，同时绑定 scope、caseId、targetId、axes、basis、reviewer、followUp 和 status。这些槽不计实测，其他 Desktop 组合仍须分别完成。

RDR-02 仅适用于 GOV-008。它按原 unit 和 shared-logic 验收，axes 为空对象。用 `node --test --test-reporter=tap tests/check-acceptance.test.mjs` 保存合法登记和十项独立负例的实际诊断。两条治理断言均须关联完整原件与独立复核，不得外推为运行认证。

登记汇总始终为 `status: NOT_RUN`、`certification: false`。按验证类别列出有效接受、撤销、失败断言及逐组合历史。`acceptedCases`、`coveredCases` 与 `coveredCombinations` 只统计非共享逻辑的有效接受，共享逻辑单列。单条通过不代表整例、目标或支持矩阵通过。

### 历史树与入口迁移

入口拆分由映射的 testRevision 保留历史与修订提交、原测试及后继测试。终阶段日常静态校验回查此前阶段到期的共享断言及具名运行引用。AST 匹配仅证明入口仍可定位，不提升 unresolved 映射或运行状态。

历史 `implementation` / `tests` 路径以维护者签认提交 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e` 的 Git 树对象校验；当前工作树继续校验 AS-IS 路径。`scripts/acceptance/entry-migration.json` 按用例 ID、入口类型与原路径关联目标包、入口、符号、测试路径/名称、迁移提交和状态。阶段计划中的 `dueAssertions` 逐项核对用例断言摘要、`shared-logic` 范围、目标新增入口与测试名称；`dueAssertions[].entry` 必须指向已迁移且 `dueStage` 不晚于目标阶段的新增入口，每个新增入口的 `targetTestName` 须由一条 `dueAssertion` 行或同测试文件的 `runtimeObligation` 覆盖，未覆盖即拒绝。`acceptance:check` 执行日常静态阶段退出校验，`acceptance:migration` 另执行最近已验收阶段的合同测试并核对每个到期断言唯一匹配通过的测试结果。

映射允许拆分与合并，但每个历史来源与义务关联必须保留。未到期入口显式 pending 并登记 `dueStage`；S6-1 的 4 条 additions 已将 `migrationCommit` 固定为 `297a9d99da0cc2caa03e295a3e721a48c7216aa2`。S6-2 到期责任修正：`src/registry-operation.ts` 与 `src/profile-isolation.ts` 的 pending 映射归 S6-3，`src/remote/{plane,manifest,capabilities,ssh-environment}.ts` 归 S6-5；`src/registry.ts`、`src/registry-lease*.ts`、`src/authority/*` 与 `src/compat/authority-storage.ts` 保留 S6-2；S6-2 登记了 96 条到期映射（全部迁移至 Authority/Storage 目标入口）、6 条新增入口、18 条 shared-logic due 断言与 12 项 runtime 义务，全部 1218 条历史映射、用例与义务不减少。S6-3 登记了 118 条到期映射（全部迁移至 `packages/execution` 目标入口）、4 条新增入口（`native.ts`、`enhanced.ts`、`runtime.ts`、`windows-runner.ts`）、28 条 shared-logic due 断言、4 项 runtime 义务（31 条测试）与 8 条平台原生观察。迁移门禁按 Linux/macOS/Windows 至少 4/3/3 条检查登记、关联义务、测试标题与冻结断言摘要，实际执行另看平台结果。S6-3 到期映射和新增入口的 `migrationCommit` 固定为 `0c023a574e4e3e8dcf0fb139e53a14b193ac1572`。S6-2 阶段计划必须声明 `requiredEntries`、`dueAssertions`、`runtimeObligations` 与 `evidenceRequirements`：`dueAssertions` 仅允许 `shared-logic`；`runtimeObligations` 列为 `{id, area, description, testFile, testNames[], requires[]}`，测试文件必须真实存在且不得是 shared-logic 到期断言的测试文件，`requires` 非空且取自 `sqlite`、`real-process`、`ipc`、`flock`、`platform-fs`、`legacy-json`、`physical-identity`，其测试由阶段退出实际执行并逐个核对通过结果；`evidenceRequirements` 声明 `verificationClasses`、与 runtime 义务并集一致的 `requires`、`requiredEvidence`（须含六类基础证据）、`outputStatus: NOT_RUN` 与 `certification: false`。到期目标必须存在于受测提交且测试可发现；新增入口必须说明无历史来源、声明目标包导出并关联目标测试。CI 获取签认树，不得用浅克隆缺失或当前文件存在替代历史校验。

仅末阶段可在验收后保留为 `current`，以便显式重跑。此时必须已验收全部前序阶段，末阶段迁移与新增入口须绑定其验收提交，并检查 S6-1 至 S6-6 的必需入口和测试文件。

`acceptance:migration` 是日常回归门禁：默认检查最近已验收阶段（当前为 S6-6），输出 `mode=daily-regression`、`current=S6-6`、`candidate-stage-exit=NOT_RUN`，并拒绝 `--stage`，不得用于宣告当前阶段完成。候选阶段退出必须显式运行 `acceptance:stage-exit --stage <S6-x>`；该命令没有默认阶段，目标阶段必须等于 `stagePlan.current`，校验迁移与阶段退出后分别执行 shared-logic `dueAssertions` 与真实 `runtimeObligations` 测试，并分别输出共享逻辑断言（执行数/通过数）、运行义务（总数/通过数/测试数）、未到期 pending（`NOT_RUN`）与运行证据登记（`NOT_RUN`、`certification: false`）。阶段退出只读，不写 `.engineering/acceptance/`，不生成 `SUPPORTED` 或平台认证；任一失败测试或缺失义务均阻断。候选阶段实现或测试未落地时，显式退出检查会失败。

### 精确矩阵与平台车道

矩阵以 DSH `0.2.2-rc.5` 为重构对照，`support-matrix` 展开为当前 allowlist 的精确版本，并按 SSH、Auto Review、OPS 等能力子集过滤。每条展开记录保留 Host、平台、架构、制品、模式、后端、认证目标与用例交集；无 CT 的必需用例单列。未声明组合保持 `NOT_RUN`，排除项必须附维护者裁决。

Darwin、Linux、Windows 车道独立计划、执行与归档。平台 harness 通过统一 Supervisor 拥有子进程、超时与清理；fake 端口只证明契约，不为平台签证。崩溃点、拒绝点和物理身份设施只提供可执行测试基础，不在 S6-0 实现 Authority 或执行行为。

## 来源与验证

- workspace 与图：`scripts/check-workspace.mjs`、`scripts/build-workspace.mjs`、`scripts/check-import-graph.mjs`、`scripts/lib/workspace-graph.mjs`、`workspace-boundaries.json`。
- 覆盖与治理：`scripts/check-coverage-map.mjs`、`scripts/lib/coverage-map.mjs`、`scripts/check-engineering-registry.mjs`。
- 验收：`scripts/check-acceptance*.mjs`、`scripts/check-entry-migration.mjs`、`scripts/check-stage-exit.mjs`、`scripts/lib/acceptance-evidence.mjs`、`scripts/lib/acceptance-migration.mjs`、`scripts/lib/acceptance-matrix.mjs`、`scripts/acceptance/stage-6.json`；门禁夹具在 `tests/acceptance-evidence.test.mjs`、`tests/entry-migration.test.mjs`、`tests/check-acceptance.test.mjs`。
- 阶段到期断言、运行义务与测试证据：`scripts/acceptance/stage-6.json` 的 `dueAssertions`、`runtimeObligations` 与 `evidenceRequirements`、`scripts/acceptance/entry-migration.json` 的 additions、`tests/contracts/domain.spec.ts`、`tests/contracts/application.spec.ts` 及 S6-2 到期测试。
- CI 与设施：`scripts/ci/check-foundation.mjs`、`scripts/ci/platform-lanes.mjs`、`tests/support/` 与 `tests/engineering/` 的 S6-0 harness 测试。
- 领域与应用实现：`docs/architecture/domain-application-core.md`、`packages/domain/src/`、`packages/application/src/`、`tests/contracts/`。
- 点时间结果：`docs/reports/2026-12-14-stage-6-foundation-acceptance.md`、`docs/reports/2026-12-15-stage-6-domain-application-acceptance.md`、`docs/reports/2026-12-15-stage-6-remediation.md`。
- S6-2 前置与责任边界：`docs/plans/completed/2026-12-16-stage-6-authority-storage-plan.md`。
- S6-3 执行适配：`docs/architecture/execution-adapter.md`、`docs/plans/completed/2026-12-19-stage-6-execution-adapter-plan.md`、`docs/reports/2026-12-19-stage-6-execution-adapter-acceptance.md`、`packages/execution/src/` 与 `tests/{contracts,integration}/execution-*`。
- S6-4 生命周期与装配：`docs/architecture/lifecycle-composition.md`、`docs/plans/completed/2026-12-19-stage-6-lifecycle-plan.md`、`docs/reports/2026-12-19-stage-6-lifecycle-composition-implementation.md`、`packages/adapters/src/dsh.ts`、`packages/distribution/src/{bootstrap,launcher}.ts`、`packages/hosts/src/` 与 `tests/{contracts,integration}/lifecycle-*.spec.ts`。

## 限制

S6-1 只实现纯 Domain 与 Application 及内存端口合同测试，已通过验收并关闭；S6-2 Authority 与存储已验收关闭，S6-2-PRE 建立证据身份绑定、`verificationClass` 责任分离、显式阶段退出与到期责任修正，并登记 S6-2 的 96 条到期映射、6 条新增入口、18 条 shared-logic due 断言与 12 项 runtime 义务；S6-3 实现 `packages/execution` 并登记 118 条到期映射、4 条新增入口、28 条 shared-logic 断言、4 项 runtime 义务与 8 条平台观察，在本地 `acceptance:stage-exit --stage S6-3` 通过，以 PASS WITH LIMITATIONS 关闭，见[关闭报告](../reports/2026-12-19-stage-6-execution-adapter-closure.md)。S6-5 已通过[关闭复核](../reports/2026-12-21-stage-6-features-remote-closure.md)，正式产品认证保持 `NOT_RUN`。受限宿主下的 strict-peer 正例与 Linux/Windows 平台条件测试等未列入运行义务或本机不可执行的项按 `NOT_RUN` 单列，不计入通过数。S6-4 已在私有包装配真实 Host 组合与生命周期，S6-5 已实现六个 `features` 私有入口与真实适配/组合根接线（双完整制品仍不属于本阶段）；根包 `src/` 生产入口与正式认证保持未替换/`NOT_RUN`。`acceptance:evidence` 与 `acceptance:matrix` 的登记继续为 `NOT_RUN` 与 `certification: false`，共享逻辑、内存端口与阶段退出通过不得作为平台认证或支持声明。本地单平台结果不代表 Darwin/Linux/Windows 全矩阵通过；CI 绿灯只证明其实际执行的同提交车道，不补造未运行证据。资源静态门禁不等同动态预算验收。`packages/adapters` 的 `@deepseek-ai/node-addon-system` 声明是根 pin 的有限依赖对齐，不表示 Windows/Linux 平台验收完成。S6-4-PRE 已将 execution 共享模块纳入 [core-auth 专项门禁](../development/verification-gates.md)；S6-4 又将其新增的 `adapters/dsh` 、`distribution/launcher`、`internal/boot` 与 `internal/supervisor` 安全关键共享逻辑纳入同一专项分组。[S6-4 实施计划](../plans/completed/2026-12-19-stage-6-lifecycle-plan.md)追踪 114 条到期映射、6 条 additions、14 条 shared-logic 断言与 4 项 host-runtime 运行义务；已以 PASS WITH LIMITATIONS 关闭，见[关闭报告](../reports/2026-12-20-stage-6-lifecycle-closure.md)。
