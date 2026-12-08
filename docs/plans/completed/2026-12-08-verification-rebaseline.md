---
schema: 1
id: plan-2026-12-08-verification-rebaseline
type: plan
status: completed
lang: zh
date: 2026-12-08
acceptance: accepted
closure_report: report-2026-12-08-verification-baseline
---

# 验证基线重建（Verification Rebaseline）

## 目标与范围

在 Product & Documentation、Domain & Contract、Technical Reference 三个阶段已验收的成果上，建立可复现、可追溯、能够约束后续全仓重构的验证基线；不以提高覆盖率数字为目标。

本计划是本次协作的协调记录（Living Decision Map 与证据台账）。规范事实仍写入各自 owner：合同验证映射属于 `docs/contracts/`，开发流程属于 `docs/development/`，点时间证据属于 `docs/reports/`，架构与依赖事实属于 `docs/architecture/` / `docs/reference/`。本计划只记录为什么、做到哪一步以及证据。

调查方向（按就绪状态推进，不是固定顺序）：

- 全仓测试盘点、分类、重复职责与覆盖缺口。
- 每个 `INV-*` 与实际测试断言的对应关系；识别无效或间接验证。
- 授权、拒绝、失权、隔离、并发、竞态与失败关闭的安全回归。
- 全仓与按模块覆盖率基线；关键分支与未覆盖代码。
- 29/8/14 精确版本支持矩阵及各能力的实际验证强度。
- 内核沙箱、Windows、WSL、SSH 的真实环境证据。
- 构建、打包、安装、真实 Host 与 Browser 端到端。
- 依赖图、循环依赖、禁止导入与可选依赖隔离检查。
- Fixture、Harness、Reporter、测试隔离、运行效率与 CI 门禁。

非范围：目标架构设计、生产代码重构、产品语义/安全策略/兼容范围变更、覆盖率门禁的最终数值（须维护者对齐）、未经授权的提交、推送、打 tag、发布。

## 基线与非目标

基线：

- 仓库：`develop@ce24ea23b8a235c68c17fc39c1fcc0e3710fb300`（Technical Reference Rebaseline 验收提交）；开始时工作树干净，`develop` 与 `origin/develop` 同步。
- 受审依据：[产品定义](../../requirements/product-definition.md)、[领域模型](../../reference/domain-model.md)、八份[合同](../../contracts/README.md)、[技术参考](../../reference/README.md)。
- 环境：Darwin arm64；本阶段使用 Node `24.22.3`（满足 `0.2.3` 行上游 `engines: ^24.22.3 || >=26.13.1`）与 pnpm `11.25.0`。默认 shell 的 Node 为 `24.18.0`，低于该行要求，只用于文档检查。
- 事实来源：`src/`、`tests/`、`scripts/`、CI 配置、`docs/`；历史计划、评审与证据只作点时间材料。

诚实边界：

- 存在测试文件、历史绿测、文档 Lint 都不等于当前运行时通过。
- 单平台通过不等于跨平台通过；mock 不等于真实 SSH/SFTP/Windows/WSL。
- 未运行的矩阵标为 `NOT_RUN` / `BLOCKED`，不得写成已验证。
- 发现生产代码缺陷只记录证据与影响，修复须另行授权。

## 任务与依赖

决策地图（`VR-NNN` 在本计划内单调分配，不复用）：

| ID | 问题 | 类别 | 依赖 | 状态 | 记录 / owner |
| --- | --- | --- | --- | --- | --- |
| VR-001 | 基线身份、Node 环境与工作树核对 | AUTO | 无 | applied | 本计划§基线；证据台账 |
| VR-002 | 全仓测试盘点：文件、用例、平台门禁、live 门禁、重复职责 | AUTO | VR-001 | applied | §VR-002；阶段报告 |
| VR-003 | `INV-*` 与测试断言的逐条对应；17 条 `partial` 的当前证据 | AUTO | VR-002 | applied | 合同验证映射；§VR-003 |
| VR-004 | `INV-REVIEW-007` 移交口径修正（origin 与拒绝语义，而非未实现的 live-store 成员资格） | AUTO | 无 | applied | §VR-004；本计划 |
| VR-005 | 安全回归缺口：授权、拒绝、失权、隔离、并发、竞态、失败关闭 | AUTO | VR-003 | applied | §VR-005 |
| VR-006 | 覆盖率基线（语句/行/分支/函数、按模块与关键路径） | AUTO | VR-002 | applied | §VR-006；`coverage-baseline/` |
| VR-007 | 覆盖率目标与安全关键模块门禁 | ALIGN | VR-003、VR-006 | applied | §VR-007；[验证门禁](../../development/verification-gates.md) |
| VR-008 | 29/8/14 兼容矩阵的实际验证强度与 CI 证据 | AUTO | VR-001 | applied | §VR-008；[兼容矩阵](../../reference/compatibility-matrix.md) |
| VR-009 | 平台矩阵：macOS/Linux/Windows/WSL 真实环境证据 | AUTO/BLOCKED | VR-002 | applied | §VR-009；阶段报告 |
| VR-010 | 制品验证：build、pack、install、真实 Host 与 Browser | AUTO | VR-001 | applied | §VR-010 |
| VR-011 | 架构验证：依赖图、循环、禁止导入、可选依赖隔离 | AUTO | VR-001 | applied | §VR-011；[实现依赖](../../reference/implementation-dependencies.md) |
| VR-012 | 测试基础设施：Fixture、Reporter、隔离、并行、资源释放、flaky、Agent 输出 | AUTO | VR-002 | applied | §VR-012 |
| VR-013 | 技术债特征测试：`single` JSON backend、POSIX 凭据、manifest 大小、Panel 响应校验、非法配置、Worktree sidecar revision | AUTO | VR-003 | applied | §VR-013 |
| VR-014 | 阶段验收报告、剩余风险与下一阶段移交 | ALIGN | VR-001–013 | closed | 阶段报告 |

工作顺序：先完成盘点、合同映射、覆盖率与安全缺口，再按风险补齐测试；覆盖率门禁、重大基础设施变更与生产缺陷修复停在 ALIGN。AUTO 结论直接写入最小 owner。

### VR-002 — 全仓测试盘点（applied）

- 测试文件：物理 227 个（225 个 spec/e2e + 2 个 `.browser.tsx`）；当前开发 pin lane 收集 223 个（排除 `tests/auto-review/legacy/` 两文件）。`test:panel-browser` 只收 `tests/client-panel.browser.tsx`；`vitest.remote-tree-browser.config.ts` 是独立配置，尚未接入 package script 或 CI。
- 用例：最终 lane（Node 24.22.3）收集 3,737 条；3,314 passed、423 skipped、0 failed；223 个收集文件中 196 passed、27 skipped。跳过分类：Windows/WSL 294、live/external 77、kernel/platform 23（本机无 bwrap/Landlock）、OPS/platform 9、其他环境探针 20。
- 重复职责：Auto Review 两个冻结代际共用大量同名用例，这是基线映射，不是重复测试；两代不会在同一 lane 同时收集。
- 未被任何合同验证映射直接引用的测试文件：143 个。它们多数是基础设施、兼容矩阵、历史 broker、平台专项与客户端呈现测试；VR-003 已把直接断言合同语义的关键入口补入 owner 表，其余保留为“测试存在但不单独拥有合同不变量”。
- 重复职责仅确认两类：Auto Review 两个冻结代际的同名用例（同一 lane 不会同时收集）与 `check-docs-format` 的结构镜像（`docs:format:test` 与 `docs:check` 调用同一检查器）；未发现同一行为在两个测试文件中无意义重复。

### VR-003 — 合同验证映射结果（applied）

- 八份合同共 77 条 `INV-*`；修改前 60 `verified` / 17 `partial`。逐条核对测试入口与断言后：`INV-REVIEW-007` 按修正后的口径改为 `verified`，其余 `partial` 保持；最终 61 `verified` / 16 `partial`。
- 验证映射共引用 103 个唯一测试入口（175 条链接）；所有被引用路径存在。新增引用包括 `tests/parity-matrix.spec.ts`、`tests/authority-boundaries.spec.ts`、`tests/process-fence.spec.ts`、`tests/registry-multiprocess.e2e.ts`、`tests/remote-files-service.spec.ts` 的预览/租约用例、`tests/windows-ssh-host-key-scan.spec.ts`、`tests/import-graph.spec.ts` 等直接断言入口。
- `partial` 的剩余原因只有平台或真实环境：真实 SSH/SFTP、Windows/WSL 实机、Linux 内核方言、OPS 宿主与生产语言服务器；没有一条 `partial` 是因为缺少单元级断言。
- 验证状态调整只依据实际运行的断言，不把测试文件存在或历史绿测升级为当前证据。

### VR-004 — INV-REVIEW-007 移交口径修正（applied）

TCR-003 把 `INV-REVIEW-007` 的待验证项写成“origin 键控与 live-store 成员资格在真实 Session 上成立”。当前合同明确规定：构建前 `refresh` Registry，以 Session origin 为键；缺失 Agent/session、policy 或有效 cwd 时拒绝；“持有 Session 对象”不等于已证明 Session 存活，且当前**不**查询 live Session store 的成员资格。因此本阶段的验收口径是：

- Session origin 与 effective cwd 分离，Registry 键不随移动的 cwd 改变；
- 缺失/不可解析对象与远端非本地目标拒绝构建；
- live-store 成员资格检查不是当前验收条件，也不得作为缺陷记录。

### VR-005 — 安全回归与负路径（applied）

- 新增 `tests/registry.spec.ts` 的 `single` JSON backend 特征测试：域声明 `invalidRecords: 'backup-and-skip'`，但 single unit 没有 `backupRecord`，一条 schema 损坏记录会使整个域不可用；测试固定当前行为、断言损坏字节未被移走，并在上游提供 `backupRecord` 后要求替换。
- 新增 `tests/remote-personal.spec.ts` 的 POSIX `CredentialStore` 根保护测试：缺失根创建为 0700（含 `keys`/`secrets`），拒绝 group/other 可访问目录、符号链接与非目录根。
- 复核已有负路径：`roots.spec`（redirected/duplicate/nested/protected/primary-overlap/limit）、`registry.spec`（并发 burst、恢复、损坏存储、配置非法）、`scope.spec`/`tool-access.spec`（可写集合与工具封顶）、`process-fence.spec`/`b9-review-regressions.spec`（Full-access 与提权边界）、`shared-registry-multiprocess.e2e`（单 owner/follower）、`remote-files-service.spec`（失权二分与预算）均存在直接断言。
- 未修复的生产缺陷候选：`single` 后端无法 backup-and-skip（可用性，fail-closed）；`loadDeploymentManifest` 读取整个 manifest 无字节上限（资源耗尽风险）；Panel 响应只做格式校验、不做语义权威校验（已在协议参考中列为弱校验）；两个源码级运行时环（见 VR-011）。均未修改生产代码。

### VR-006 — 覆盖率基线（applied）

Node 24.22.3 全量运行（V8，`src/**`，排除 vendored upstream、独立进程入口与另一 Auto Review 代际）：

| 指标 | 数值 |
| --- | --- |
| Statements | 72.02%（22,210 / 30,836） |
| Branches | 66.74%（15,582 / 23,346） |
| Functions | 75.07%（4,277 / 5,697） |
| Lines | 76.15%（18,832 / 24,730） |

分组（行/分支/函数）：core-auth 92.1 / 80.9 / 93.5；context 92.1 / 77.9 / 94.0；workspace-files 90.7 / 80.8 / 97.2；remote-core 78.7 / 63.9 / 77.1；client 87.5 / 76.7 / 80.7；remote-all 62.3 / 52.3 / 60.4（含 Windows 专有文件）；auto-review 90.3 / 91.2 / 88.7（排除 vendored）。

低覆盖集中在平台专有代码：Windows personal/initiator/ACL（本机 0–20%，由条件 Windows CI lane 覆盖）、`registry-lease-win32`（19%）、浏览器专属 `Folder.tsx`（Node 覆盖率为 0；panel-browser 配置只覆盖 `tests/client-panel.browser.tsx`，未覆盖该文件）与独立进程入口（`windows-runner`、`wsl-bridge-entry`、`auto-review/entry`，Vitest 不可观测）。这些不是同一类的“未测”，门禁设计必须区别对待。

### VR-007 — 覆盖率、CI 与 Agent 输出（维护者已对齐）

维护者于 2026-12-08 选择：全局阈值上调并增加安全关键分组；新增一个 Node 26.13.1 开发 pin lane；新增 `test:agent` 而不改默认 `test`。已写入 `vitest.config.ts`、`.github/workflows/ci.yml`、`scripts/ci/gate.mjs`、`scripts/test-agent.mjs` 与[验证门禁](../../development/verification-gates.md)。

- 具体数值与 glob 只由[验证门禁](../../development/verification-gates.md)拥有；本计划只记录“全局上调 + 五个安全关键分组”的决定，避免双份规范。
- CI：`node26` job 运行开发 pin 的 compat/imports/typecheck/build/test/smoke；最终 `gate` 要求 releases、verify、node26 全部成功。
- Agent 输出：`pnpm test:agent` 打印退出码、files/tests、duration、前 5 条跳过原因与失败块，完整日志写入 `.test-logs/`。

### VR-008 — 兼容矩阵验证强度（applied）

- `pnpm compat:check` 在当前树通过：29 个本地精确发布、8 个 SSH 后缀发布、14 个 Auto Review 联合发布；allowlist / 全部 peer / 开发 pin（`0.2.3-alpha.4`）/ 安装树一致。
- CI 计划为 24 个分组 × 3 个无条件镜像（ubuntu-latest、ubuntu-22.04、macos-latest）= 每次 29 个版本 × 3；Windows 由仓库变量 `DSH_WINDOWS_CI=1` 追加 8 个分组，不是无条件覆盖。
- Node 分桶：0.1.*/0.2.0/0.2.1 → 22.19.0；0.2.2 → 24.9.0；0.2.3+ → 24.22.3。上游 `engines` 允许 `>=26.13.1`；本轮新增 Node 26.13.1 开发 pin lane，并在本机验证全量 3,314 passed / 423 skipped / 0 failed。
- 逐版本运行时证据属于 CI 记录，不在本机重跑；本轮只验证静态计划与当前 pin 车道。历史逐版本绿测不自动代表当前 HEAD。

### VR-009 — 平台矩阵（applied / BLOCKED）

- macOS arm64：全量 Vitest + 真实 Seatbelt 内核子集（`DSH_PROBE_VERIFIED_DIALECTS=seatbelt` 下 127 passed / 15 skipped）+ Chromium 面板 3 passed；`kernel:probe` 报告 seatbelt ok、bwrap/landlock 不可用。
- Linux：本机未运行；CI 的 ubuntu-latest/22.04 lane 是记录中的证据来源，不在本轮重跑。
- Windows/WSL：本机未运行；423 个跳过中 294 个是 Windows/WSL 专有用例，依赖 `DSH_WINDOWS_CI` 与真实 Windows runner。
- Live SSH：缺少 `DSH_MULTI_ROOT_SSH_LIVE`/broker 配置与目标主机，77 个 live/external 用例跳过；不得以 fake remote 测试代替真实 SFTP/Helper 证据。
- OPS：POSIX 用例已运行；9 个 Windows 准备拒绝用例跳过。

### VR-010 — 制品与真实 Host（applied）

`pnpm verify:all` 通过（Node 24.18 启动 pnpm，子进程与最终重跑使用 24.22.3）：docs、lint、typecheck、build（69 个 ESM 文件）、licenses、kernel probe、全量测试、三个 smoke、`pack:check`（414 个成员）、`smoke:packed`（从 tarball 安装后 136 项 behavior 通过）、`auto-review:fork`、`smoke:auto-review`（web/headless × 开关四车道）全部成功。`smoke:compose` 58/58、`smoke:behavior` 137/137、`smoke:journey` 98/98，均无跳过。

### VR-011 — 架构验证（applied）

新增 `scripts/check-import-graph.mjs` 与 `tests/import-graph.spec.ts`，并接入 `imports:check` / `verify:all`；`pack:check` 增加打包产物的 optional peer 静态导入检查。测得：

- 两个**真实源码级运行时环**：`ssh-panel → wizard/add-binding → add-connection → add-remote → ssh-panel`，以及 `windows-openssh-runtime ↔ windows-credentials`。它们是特征化基线，门禁只允许这两个；无已观察到的初始化失败，但依赖参考原先“运行时循环：无”的结论不成立，已更正。
- 三个 type-only SCC；`typeof import()` 与 `import type` 不计运行时边。
- Host barrel 静态图无 optional peer；WSL Bridge 单独构建面允许内联 `@deepseek-ai/dsh-ssh/protocol`；Windows runner 静态图只含 `node:`；浏览器入口无 `node:` 静态导入。

### VR-012 — 测试基础设施（applied）

- `pool: forks`，无自定义 `maxWorkers`；初始基线全量 60.9s（transform 9.1s、import 54.3s、tests 306.0s、environment 15.9s）；整改后耗时在 60.7s（空载）到 101.8s（并发）之间变化，不作为门禁。机器可复现命令与日志见阶段报告。
- 现有 `CaseReporter` 只在 CI 参数下启用；默认 `dot` 输出缺少跳过原因，`test.skipIf` 不产生 note。建议在 Agent 默认命令中同时输出退出码、通过/失败/跳过、耗时，并把完整日志写入文件；本轮未改默认命令（属测试策略）。
- 浏览器：`test:panel-browser` 只覆盖 `tests/client-panel.browser.tsx`（1 文件/3 用例）；`vitest.remote-tree-browser.config.ts` 是独立配置，未接入 package script 或 CI，本轮 **NOT_RUN**。
- 测试隔离：Fixture 默认落在仓库内 `.dsh-smoke`，正常结束由 `afterEach` 清理；被中断或强杀的 run 会留下目录（本轮发现 14 个历史残留），不影响新 run 的正确性，但需要清理脚本或在 teardown 中按年龄清理。
- 本轮没有足够证据排除 flaky；曾有一次全量运行因新建 helper fixture 的 `cpSync` EEXIST 失败，已定位为确定性的测试基础设施缺陷并修复，随后重跑 0 failed。`require-yield` 两条 lint warning 是既有代码，未改动。

### VR-013 — 技术债验证缺口（applied）

- `single` JSON backend：新增特征测试（见 VR-005），当前行为是整域不可用而非 backup-and-skip。
- POSIX 凭据：新增根保护负路径（0700/uid/symlink/非目录）；`credentials.json` 非数组按空处理、语法损坏抛错的差异仍只有源码与参考记录，未新增测试。
- Manifest 大小：`loadDeploymentManifest` 直接 `readFileSync`，无字节上限；本轮只记录，不把无界读取固定为期望行为。
- Panel RPC 响应：`parseRootsView`/`parseSearchView` 覆盖格式与类型；语义权威仍依赖 Host 端每次准入，弱校验清单已在协议参考。
- 非法配置：`maxAdditionalRoots`、`sharedStorageRoot`、remote personal manifest 等已有 `config-invalid` 负路径；Worktree sidecar revision/epoch 由 `worktrees-sidecar.spec.ts` 直接覆盖。

## 验收与验证

阶段门禁（维护者已确认并验收）：

| Gate | 通过条件 |
| --- | --- |
| G-VR-01 | 测试盘点有文件、用例、平台/live 跳过与重复职责的可复现统计 |
| G-VR-02 | 每条 `INV-*` 有真实测试入口；`partial`/`unverified` 明确限制 |
| G-VR-03 | 安全关键路径（授权、拒绝、失权、并发、失败关闭）有回归断言 |
| G-VR-04 | 覆盖率基线按全仓与模块记录；门禁数值经维护者对齐 |
| G-VR-05 | 29/8/14 矩阵与 CI 车道一致；未运行组合明确标注 |
| G-VR-06 | 构建/打包/安装/真实 Host 与 Browser 证据可复现 |
| G-VR-07 | 依赖图与禁止导入检查可执行，不靠人工声明 |
| G-VR-08 | 测试输出包含退出码、通过/失败/跳过、耗时与关键失败；完整日志可追溯 |
| G-VR-09 | 阶段报告列出剩余风险、阻塞原因与后续处置；维护者验收 |

每个验证命令记录实际命令、环境与结果；未运行项标 `NOT_RUN` / `BLOCKED`。

## 风险与回滚

- 把覆盖率当作唯一质量指标：禁止；同时评估合同覆盖、负路径、平台、制品与证据新鲜度。
- 为数字添加无意义测试、扩大 mock、排除文件或降低断言：禁止。
- 把平台/ live 跳过写成通过：禁止；跳过必须可归因。
- 测试改动掩盖生产缺陷：合同语义冲突交维护者裁决，不静默改合同。
- 回滚：本阶段以测试、脚本与文档为主；按文件还原即可，不涉及发布。

## 文档影响

- 本计划：协调记录与证据台账。
- `docs/contracts/`：仅在证据核实后更新验证映射与证据状态；不修改行为语义。
- `docs/development/`：覆盖率目标、质量门禁与 Agent 测试输出约定（已落地，见[验证门禁](../../development/verification-gates.md)）。
- `docs/reports/`：阶段验证明细与最终闭包报告。
- `docs/roadmap/current.md`：阶段状态。
- `CHANGELOG.md` / `CHANGELOG.en.md`：本阶段若无用户可见变化则不更新。

## 收尾

当前状态：维护者于 2026-12-08 复核 P3 修正后通过并验收；VR-001–014 已关闭。

阶段 4.5 补记（2026-12-08）：本阶段记录的 remote-tree 浏览器配置缺口已由 `test:remote-tree-browser` 与 CI `releases` job 承接，覆盖率阈值唯一 owner 明确为[验证门禁](../../development/verification-gates.md)，`verify:all` / `test:coverage` / CI 完整验收的职责差异已写入该门禁与[构建测试流程](../../development/build-test-release.md)。本阶段的历史 `NOT_RUN` 与计数保留为点时间证据，不因补记改写。

最终证据：Node 24.22.3 全量 3,314 passed / 423 skipped / 0 failed；覆盖率门禁通过（global 72.02/66.74/75.07/76.15，五个分组均达标）；Node 26.13.1 全量 3,314 passed / 423 skipped / 0 failed，三个 smoke 58/137/98；`imports:check`、`pack:check`、`compat:check`、双端 typecheck、lint（0 错误）、docs check 与面板浏览 3/3 通过。未修改生产代码、产品语义、安全策略、兼容范围或默认行为；验收后按维护者指示提交并推送到 `develop`；未打 tag 或发布。
