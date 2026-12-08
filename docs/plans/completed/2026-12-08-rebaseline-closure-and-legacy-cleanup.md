---
schema: 1
id: plan-2026-12-08-rebaseline-closure-and-legacy-cleanup
type: plan
status: completed
lang: zh
date: 2026-12-08
acceptance: accepted
closure_report: report-2026-12-08-stage-4-5-final-closure-and-readiness
---

# Rebaseline 收尾与 Legacy 清理（阶段 4.5）

## 目标与范围

在前四个 Rebaseline 阶段（文档、领域与合同、技术参考、验证）已验收的成果上，完成 Target Architecture Design 之前的有限收尾：修正验证遗留、为 remote-tree 浏览器测试建立可执行入口、盘点并分类全部 legacy 条目、收口当前知识体系、冻结 AS-IS 基线。

本计划是本次协作的协调记录（Living Decision Map 与证据台账）。规范事实仍写入各自 owner：验证门禁属于 `docs/development/`，合同与验证映射属于 `docs/contracts/`，点时间证据属于 `docs/reports/`。本计划只记录为什么、做到哪一步以及证据。

范围：

- `build-test-release.md` 的过时覆盖率阈值与开发索引。
- VR-014 状态、验收报告中的待验收/门禁未批准残留。
- remote-tree 浏览器测试的 package script、CI 接入与实跑。
- `verify:all`、覆盖率门禁与 CI 完整验收的职责边界。
- `.agent/docs-policy/legacy.json` 全部 175 条目的处置清单与残余知识复核。
- 当前 owner 的矛盾、重复、失效链接与 Agent 阅读路径检查。
- 活跃计划完成状态核实、历史归档方案比较、基线冻结与阶段验收报告。

非范围：目标架构设计、生产代码行为、产品语义、安全策略、兼容范围、Monorepo 迁移、未经授权的 commit/push/tag/release。

## 基线与非目标

基线：`develop@66522116a167c97daaf2802f944b4d2fb84397db`；开始时工作树干净，`develop` 与 `origin/develop` 同步。审查参考基线同为 `66522116`。

环境：Darwin arm64；Node `24.18.0` 启动 pnpm，运行时验证使用 `24.22.3`；pnpm `11.25.0`；DSH 开发 pin `0.2.3-alpha.4`。

诚实边界：

- 本阶段已在 macOS arm64 / Node `24.22.3` 运行 `verify:all`、`test:coverage`、`test:panel-browser`、`test:remote-tree-browser` 与 `compat:check`；未运行 Linux/Windows/WSL 原生矩阵、live SSH 或 Electron/GUI。历史绿测不自动代表当前 HEAD。
- `develop` 不是 `main`，CI workflow 只在 `main` push 与 PR 上触发；`66522116` 没有远端 CI 记录。最近一次 `main` CI 是 `v0.1.26` 发布提交的成功运行（37m46s）。不得把该运行当作 `develop` 的证据。
- 16 条 `partial` 合同不变量与平台/live 缺口保留，不因本阶段文档工作升级为 `verified`。
- 未经维护者批准，不删除历史文档、不改变归档机制、不刷新 Legacy 哈希、不扩大白名单。

## 任务与依赖

决策地图（`RC-NNN` 在本计划内单调分配，不复用）：

| ID | 问题 | 类别 | 依赖 | 状态 | 记录 / owner |
| --- | --- | --- | --- | --- | --- |
| RC-001 | 基线、工作树与远端 CI 事实 | AUTO | 无 | applied | §RC-001；阶段报告 |
| RC-002 | `build-test-release.md` 过时阈值与开发索引 | AUTO | RC-001 | applied | §RC-002；[构建测试流程](../../development/build-test-release.md) |
| RC-003 | VR-014 与验收报告残留 | AUTO | RC-001 | applied | §RC-003；验证计划与报告 |
| RC-004 | remote-tree 浏览器测试可执行入口与 CI | AUTO | RC-001 | applied | §RC-004；`package.json`、`ci.yml`、[验证门禁](../../development/verification-gates.md) |
| RC-005 | `verify:all` / 覆盖率 / CI 职责边界 | AUTO | RC-004 | applied | §RC-005；验证门禁与构建测试流程 |
| RC-006 | 175 条 legacy 的处置清单与分类 | AUTO | RC-001 | applied | §RC-006；[盘点报告](../../reports/2026-12-08-legacy-disposition-inventory.md) |
| RC-007 | 残余知识迁移：升级流程与当前 owner 依赖 | AUTO | RC-006 | applied | §RC-007；构建测试流程 |
| RC-008 | 当前知识体系收口：owner、矛盾、链接、阅读路径 | AUTO | RC-006 | applied | §RC-008；盘点报告 |
| RC-009 | 活跃计划的真实完成状态核实 | AUTO | RC-006 | applied | §RC-009；盘点报告 |
| RC-010 | 历史归档方式：Git 快照、独立归档目录或混合 | ALIGN | RC-006、RC-009 | applied | §RC-010；[归档索引](../../reference/historical-archive.md) |
| RC-011 | 已 Superseded legacy 的删除授权与范围 | ALIGN | RC-010 | applied | §RC-011；11 份旧正文改为墓碑重定向 |
| RC-012 | Agent Note 与 AGENTS.md 的历史依赖迁移 | ALIGN | RC-006 | applied | §RC-012；新 note + Windows 故障排查 |
| RC-013 | 已完成活跃计划的正式关闭方式 | ALIGN | RC-009、RC-010 | applied | §RC-013；[计划关闭报告](../../reports/2026-12-08-plan-closure-batch.md) |
| RC-014 | 合同验证映射与兼容矩阵复核 | AUTO | RC-001 | applied | §RC-014 |
| RC-015 | 技术债、运行时环与平台缺口清单 | AUTO | RC-001 | applied | §RC-015 |
| RC-016 | 基线冻结、全量验证与阶段验收报告 | ALIGN | RC-010–RC-015 | applied | §验证结果；[阶段验收报告](../../reports/2026-12-08-rebaseline-closure-acceptance.md) |

### RC-001 — 基线、工作树与远端 CI 事实（applied）

- HEAD `66522116a167c97daaf2802f944b4d2fb84397db`；工作树干净；`origin/develop` 同 SHA。
- `gh run list --commit 66522116` 无记录；workflow 触发条件是 `main` push 与 PR。`develop` 上的四个 Rebaseline 提交从未经过远端 CI。
- 最近 `main` CI 成功运行是 `v0.1.26` 发布提交（37m46s，含 `gate`）；它不是当前 `develop` 树的证据。
- 结论：本阶段必须在本地完成文档、覆盖率、浏览器与完整 `verify:all` 验证，并在阶段报告中把远端 CI 标为 `NOT_RUN`（针对 `develop@66522116`）。

### RC-002 — 过时阈值与开发索引（applied）

- `build-test-release.md` 原写 statements 64 / branches 59 / functions 68 / lines 68，与 `vitest.config.ts` 和[验证门禁](../../development/verification-gates.md)的 74/70/73/64 及五个分组阈值冲突。
- 已改为只链接验证门禁，不复制数值；开发索引补充 `build-test-release.md` 为当前简洁 owner，并把详细工作流明确标为历史参考；英文索引同步并更新 `source_sha256`。

### RC-003 — VR-014 与验收报告残留（applied）

- 验证计划的 VR-014 由 `open` 改为 `closed`，阶段门禁措辞由“建议，待维护者确认”改为“维护者已确认并验收”。
- 验证报告删除“阶段验收待办”和“覆盖率门禁未批准”的残留；新增阶段 4.5 复核补记，保留当天 `NOT_RUN` 与计数为点时间证据。

### RC-004 — remote-tree 浏览器测试入口（applied）

- 新增 `pnpm test:remote-tree-browser`（`vitest.remote-tree-browser.config.ts`）；配置加入 `optimizeDeps.include`，消除 Vite 运行中 reload 警告。
- CI `releases` job 在安装 Chromium 后依次运行 panel-browser 与 remote-tree-browser；`tests/workflows.spec.ts` 钉住命令序列。
- 本机实跑：1 文件 / 2 用例通过。该套件不进入 Node 覆盖率，也不进入 `verify:all`。

### RC-005 — 职责边界（applied）

- `verify:all`：单机完整行为链，不含覆盖率、浏览器、`compat:check` 与逐版本矩阵。
- `test:coverage`：完整套件上的覆盖率阈值。
- CI `gate`：合并/发布的完整验收；发布判断以同一提交的 CI 成功记录为准。
- 已写入[验证门禁](../../development/verification-gates.md)与[构建测试流程](../../development/build-test-release.md)。

### RC-006 — Legacy 盘点（applied）

175 条 legacy 的完整分类、替代 owner、残余知识、入站引用与建议处置见[盘点报告](../../reports/2026-12-08-legacy-disposition-inventory.md)。执行后 11 份旧正文改为墓碑重定向、2 份 note 索引迁移，Legacy 条目降为 108。摘要：

| 类别 | 数量 | 主要处置 |
| --- | ---: | --- |
| 已接受 ADR | 54 | Historical，原样保留 |
| 已完成计划 | 42 | Historical/Evidence，原样保留 |
| 活跃计划与总账 | 11 | 逐项核实；见 RC-009 |
| 旧需求/架构/开发/指南 | 5 | Superseded 或 Residual；迁移后待删除授权 |
| 技术参考（当前-ish） | 10 | 迁移残余或保留为点时间参考 |
| 原始证据（JSON/TXT/patch/py） | 46 | Evidence，原样保留 |
| Agent Note | 8 | 部分 Residual；AGENTS.md 依赖待迁移 |
| 评审 | 7 | Evidence，原样保留 |
| 故障排查 | 1 | 待复核是否已被新 owner 取代 |

### RC-007 — 残余知识迁移（applied，限本批）

- 旧开发工作流的“上游升级流程”已迁入 `build-test-release.md`：重指命令、warn 模式完整验证、三文件回退边界、人工提升与 `compat:check`。
- `build-test-release.md` 不再把升级流程指向 legacy 正文；历史工作流仅保留逐版本矩阵与平台细节的点时间价值。
- 其余残余知识已按 RC-012 处理：当前兼容规则抽取为新 note，Windows broker 诊断迁入故障排查；SSH 详细参考的更深诊断细节保留在固定 commit 归档中，当前事实由配置、持久化、协议与架构 owner 承接。

### RC-008 — 当前知识体系收口（applied）

已完成：开发索引、验证门禁、构建测试流程、验证计划与报告的内部一致性；当前 requirements / architecture / contracts / reference / development / guide / troubleshooting 文档不再把旧正文当作当前“详细/完整”来源，而是指向当前 owner 或[历史归档索引](../../reference/historical-archive.md)。Agent 常规阅读路径改指新的兼容操作规则与当前参考；旧 note 只保留为历史测量。

限制：归档正文中的更深诊断细节只能通过固定 commit 读取；本阶段没有逐字迁移全部历史叙述，也没有重跑旧平台矩阵。

### RC-009 — 活跃计划状态（applied）

| 计划 | 声明状态 | 证据 | 建议 |
| --- | --- | --- | --- |
| `2026-09-12-multi-root-workspace.md` | 历史进度总账 | 逐版本发布与平台证据 | 不是可执行任务；归档索引或保留为历史总账 |
| `2026-10-30-shared-registry-authority.md` | 一项未勾选：真实 TUI/报告环境长跑 | v0.1.12 已发布；macOS 已补证；Ubuntu/报告 Node 待复测 | 保持 active（真实待办） |
| `2026-11-06-multi-environment-gates.md` | In Progress | SSH 实验性；W4/W5 PASS，Electron/macOS/ARM64/独立进程 NOT_RUN | 保持 active（RM-0004） |
| `2026-11-25-windows-ssh-initiator.md` + report | W4/W5 PASS；顶部结论早于后续章节 | v0.1.26 已发布；报告后段记录 PASS 与 NOT_RUN 矩阵 | 可关闭为 completed with limitations，需维护者接受 |
| `2026-11-28-remote-file-browsing-parity.md` | active；PASS WITH LIMITATIONS | v0.1.25 已发布；Desktop 原生另存为未实测 | 可关闭为 completed with limitations |
| `2026-12-06-windows-personal-store-bootstrap.md` + report | PASS WITH LIMITATIONS | PR #89 已合入，v0.1.26-beta.2 发版 | 可关闭为 completed with limitations |
| `2026-12-06-windows-wsl-direct-init.md` | 已发版；C8 NOT_RUN 经维护者决定不补 | PR #91 已合入，v0.1.26-beta.3 发版 | 可关闭为 completed with limitations |

不得批量假定完成。维护者已按 RC-013 确认关闭 4 份；正文保留为历史总账，完成状态见[计划关闭报告](../../reports/2026-12-08-plan-closure-batch.md)。

### RC-010 — 归档方式（ALIGN，applied）

维护者 2026-12-08 选择**混合**：已接受 ADR、评审、迁移证据与原始平台证据留在原位置；Superseded 旧正文以固定 commit `66522116` 归档，并在原路径保留 schema v1 墓碑重定向页；历史计划/总账保留为 provenance。实施见[历史归档索引](../../reference/historical-archive.md)。

### RC-011 — 删除授权（ALIGN，applied）

维护者批准删除旧需求、旧架构、旧开发工作流、旧 SSH 用户指南中英对，以及旧 SSH 参考、旧控制面参考、旧 Skills 接缝、旧 Auto Review 兼容性、旧上游调研、旧依赖告警条目。实施：11 份正文改为墓碑重定向，完整正文由固定 commit 追溯；Legacy 条目已从 `.agent/docs-policy/legacy.json` 删除（175 → 108，未刷新哈希）。

### RC-012 — Agent Note 与 AGENTS.md（ALIGN，applied）

维护者选择抽取当前规则为新 note。已新增 `.agent/note/dsh-compat-operating-rules.md` 与英文对，旧 `dsh-compat-contract.md` 保留为历史测量；Windows deny broker 诊断迁入 `docs/troubleshooting/windows-deny-broker-packaged-child.md`；`.agent/note/README` 迁移为 schema v1 索引；`AGENTS.md` 的常规阅读路径已改指新 note 与当前参考。

### RC-013 — 活跃计划关闭方式（ALIGN，applied）

维护者选择“关闭 4 份并把长正文移入归档/固定 commit”，但发现 schema 与 legacy 入站链接约束后，改为：4 份计划/报告的正文保留在 `docs/plans/active/` 作为历史总账，由[计划关闭报告](../../reports/2026-12-08-plan-closure-batch.md)记录完成状态与限制；路线图与计划索引标记为已关闭。共享 Registry 与多环境关卡仍保持 active。

### RC-014 — 合同映射与兼容矩阵（applied）

- 8 份合同共 77 条 `INV-*`：61 `verified` / 16 `partial` / 0 `unverified`，与验证基线报告一致；16 条仍受真实 SSH、Windows/WSL、Linux 内核方言、OPS 宿主或生产语言服务器限制。
- `pnpm compat:check` 通过：29 个本地精确发布、8 个 SSH 后缀发布、14 个 Auto Review 联合发布；allowlist、全部 peer、开发 pin `0.2.3-alpha.4` 与安装树一致。
- 本阶段未新增、删除或改写合同不变量；`docs:check` 对合同验证映射的链接与状态校验通过。

### RC-015 — 技术债与缺口（applied）

沿用验证基线报告并复核当前树：两个源码级运行时环（`ssh-panel → wizard/add-binding → add-connection → add-remote → ssh-panel`；`windows-openssh-runtime ↔ windows-credentials`）、`loadDeploymentManifest` 无字节上限、`single` JSON backend 无法 backup-and-skip、面板响应只做格式校验、Windows CI 依赖仓库变量、真实 TUI soak 暂缓、Electron/macOS/ARM64/独立进程矩阵 `NOT_RUN`。本阶段未修改生产代码，也未把这些缺口写成已解决。

未来语义变更候选（均未接受，不得写成当前承诺）：Workspace 身份 B（canonical 目录/持久实体）与 C（会话作用域）；统一本地/远端根模型；Registry 新存储与 `backup-and-skip`；Worktree 发现/触发/观察模型；SSH 稳定化（RM-0005）；原生透明远端执行（G6/RM-0008）；SDK 与上游通用 Filesystem Scope seam（RM-0012）。

### 验证结果（2026-12-08，macOS arm64 / Node 24.22.3）

| 命令 | 结果 |
| --- | --- |
| `pnpm docs:check` | 通过：0 errors / 0 warnings；194 份 v2 checked / 108 legacy skipped |
| `pnpm lint` | 0 错误；2 条既有 `require-yield` warning（未改动文件） |
| `pnpm imports:check` | 通过；已知两个运行时环不变 |
| `pnpm typecheck` / `pnpm build` | 通过 |
| `pnpm licenses:check` | `THIRD_PARTY_LICENSE is current` |
| `pnpm kernel:probe` | Seatbelt ok；bwrap/Landlock 本机不可用 |
| `pnpm test` | 3,314 passed / 423 skipped / 0 failed（3,737 收集） |
| `pnpm smoke` | compose 58/58、behavior 137/137、journey 98/98，0 skipped |
| `pnpm pack:check` / `pnpm smoke:packed` | 414 members；packed behavior 136 passed / 0 failed |
| `pnpm auto-review:fork` / `pnpm smoke:auto-review` | fork 校验通过；web/headless × 开关四车道通过 |
| `pnpm test:coverage` | 通过：statements 72.02 / branches 66.74 / functions 75.07 / lines 76.15；五个分组达标 |
| `pnpm test:panel-browser` | 1 文件 / 3 用例通过 |
| `pnpm test:remote-tree-browser` | 1 文件 / 2 用例通过 |
| `pnpm compat:check` | 29/8/14 与安装树一致 |
| 远端 CI（`develop@66522116`） | **NOT_RUN**：workflow 不在 `develop` 触发；最近 `main` 成功运行属于 `v0.1.26`，不是当前树证据 |

### AS-IS 基线入口

- 代码与工作树基线：`develop@66522116a167c97daaf2802f944b4d2fb84397db` 加本阶段未提交的文档、测试入口与 CI 布线变更；最终冻结 commit 在维护者授权提交后另行记录。
- 产品定义：[product-definition.md](../../requirements/product-definition.md)。
- 领域模型：[domain-model.md](../../reference/domain-model.md)。
- 行为合同：[contracts/README.md](../../contracts/README.md)（8 份，77 条 `INV-*`，61 verified / 16 partial）。
- 技术参考：[reference/README.md](../../reference/README.md)（8 份当前 owner）。
- 兼容矩阵：[compatibility-matrix.md](../../reference/compatibility-matrix.md)（29/8/14）。
- 验证证据：[2026-12-08-verification-baseline.md](../../reports/2026-12-08-verification-baseline.md) 与本文“验证结果”。
- Legacy 处置：[2026-12-08-legacy-disposition-inventory.md](../../reports/2026-12-08-legacy-disposition-inventory.md)。

## 验收与验证

阶段门禁：

| Gate | 通过条件 |
| --- | --- |
| G-RC-01 | 基线、工作树、远端 CI 事实有可复现记录 |
| G-RC-02 | 开发阈值与索引不再与验证门禁冲突 |
| G-RC-03 | VR-014 与验收残留清零 |
| G-RC-04 | remote-tree 浏览器套件有脚本、CI 入口与实跑结果 |
| G-RC-05 | 175 条 legacy 全部有分类、owner、残余知识与建议处置 |
| G-RC-06 | 当前 owner 无失效链接；已知残余依赖显式列出 |
| G-RC-07 | 活跃计划完成状态逐项核实，不批量假定 |
| G-RC-08 | 维护者对归档、删除、Note 迁移与计划关闭作出决定 |
| G-RC-09 | 文档门禁、全量工程验证、覆盖率与浏览器套件记录真实结果 |
| G-RC-10 | 阶段验收报告列出 AS-IS 基线、入口、债务与 Target Architecture 准入条件 |

## 风险与回滚

- 删除历史正文导致证据丢失：只允许在固定 commit 或归档目录可追溯后删除；ADR、评审、迁移证据与原始平台证据不删除。
- 归档目录绕过治理：若采用独立目录，必须在 Documentation Skill 与索引中写明其非规范地位，并保持 Legacy Ratchet 删除-only。
- 文档迁移把点时间断言升级为当前承诺：禁止；未运行项继续标 `NOT_RUN` / `partial`。
- 回滚：本阶段以文档、测试入口与 CI 布线为主；按文件还原即可，不涉及生产行为或发布。

## 文档影响

- 本计划：协调记录与决策地图。
- `docs/development/`：阈值 owner、门禁职责、升级流程、浏览器套件。
- `docs/plans/completed/2026-12-08-verification-rebaseline.md` 与验证报告：状态与补记。
- `docs/reports/`：legacy 盘点报告与最终阶段报告。
- `docs/roadmap/current.md`：RM-0009 与本阶段状态。
- `AGENTS.md`、`.agent/note/`：待 RC-012 决定后更新。
- `CHANGELOG.md` / `CHANGELOG.en.md`：本阶段无用户可见变化，不更新。

## 收尾

当前状态：维护者已验收（2026-12-08），本计划关闭为 `completed`。RC-001–RC-016 已落实；阶段验收报告、AGENTS Policy Ratchet、审计复核与最终门禁见[Stage 4.5 最终收尾与 Readiness](../../reports/2026-12-08-stage-4-5-final-closure-and-readiness.md)。11 份 Superseded 旧正文已改为墓碑重定向并由固定 commit 追溯，4 组计划已关闭，Agent Note 已迁移；Legacy 条目 175 → 108，未刷新任何旧哈希。未 push/tag/release，未启动 Target Architecture Design。
