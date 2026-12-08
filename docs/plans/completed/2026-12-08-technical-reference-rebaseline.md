---
schema: 1
id: plan-2026-12-08-technical-reference-rebaseline
type: plan
status: completed
lang: zh
date: 2026-12-08
acceptance: accepted
closure_report: report-2026-12-08-technical-reference-rebaseline
---

# 技术参考基线重建（project-rebaseline）

## 目标与范围

在 Product & Documentation Rebaseline 与 Domain & Contract Rebaseline 已验收的成果上，建立可追溯的当前技术事实基线，使后续 Target Architecture Design 与 Monorepo 重构不必再从历史计划、ADR 与旧参考文档中拼装结论。

本计划是本次协作的协调记录（Living Decision Map 与调查证据）。正式事实只写入对应的 `docs/reference/`、`docs/architecture/`、`docs/contracts/` owner；本计划不复制规范正文。

调查与写入方向：

- **Upstream Integration Seams（P0）**：DSH/Cordis 扩展点、Service 生命周期、Provider 替换、正式 API、内部接口、fork 与兼容 workaround。
- **Compatibility Matrix（P0）**：精确 DSH 版本、开发 pin、各功能支持子集、接口差异与准入条件。
- **Platform Capabilities（P0）**：macOS / Linux / Windows / WSL、内核沙箱、SSH 发起端与目标端的能力及验证边界。
- **Data Model & Persistence**：Registry、sidecar、远端记录域、存储格式、版本与迁移机制。
- **Protocols & Interfaces**：Registry IPC、Client RPC、SSH Helper、SFTP、Manifest、错误码与协议生命周期。
- **Configuration Reference**：配置字段、默认值、功能开关、适用版本与限制。
- **Implementation Dependencies**：模块职责、依赖方向、上游耦合、安全关键路径、循环依赖与技术债务。

上述是调查方向，不是强制文件清单；最终按知识归属新增、合并或修订 owner，避免重复真源。

非范围：

- 生产代码、测试断言、兼容范围、安全策略、默认行为与配置默认值。
- 目标架构设计、Monorepo package 边界、Registry 新存储实现、Worktree 监控方案、SSH 传输层重构、客户端 UI 重构。
- 修改合同语义、Schema、Lint 或文档治理规则。
- 提交、推送、合并、打 tag、release 或 npm publish。

## 基线与非目标

基线：

- 仓库：`develop@22c16446e2e035ce163dd754d851f39d20faa505`（Domain & Contract Rebaseline 验收提交），开始时工作树干净。
- 上一阶段验收参考：`develop@22c16446`；外部审计记录为 [`docs/reviews/2026-12-08-domain-contract-rebaseline-audit.md`](../../reviews/2026-12-08-domain-contract-rebaseline-audit.md)。
- 上游源码：本机只读 checkout `/Volumes/西数2T/Chen/deepseek-harness/deepseek-harness`，可解析全部受支持 tag；技术事实必须绑定 tag、commit 与路径。
- 本地环境：Darwin arm64，Node `v24.18.0`，pnpm `11.25.0`。该 Node 低于 `0.2.3` 行上游 `engines`，本轮不据此声明运行时或平台覆盖。

事实来源与证据限制：

- 当前实现：`src/`、`tests/`、`cordis.patch.yml`、`package.json`、`scripts/`、CI 配置。
- 已接受决策：`docs/decisions/ADR-*.md` 原文是历史记录；只核实是否仍有效，不改写正文。
- 历史计划、评审与证据：`docs/plans/**`、`docs/reviews/**`、旧 `docs/reference/**` 是点时间材料；引用结论时注明历史属性。
- 文档治理：`.agent/skills/documentation/SKILL.md`、`.agent/docs-policy/schema.json`、`.agent/docs-policy/legacy.json`、`scripts/check-docs*.mjs`。

诚实边界：

- 不把当前实现中的偶然行为提升为永久产品承诺。
- 不把历史计划中的点时间断言升级为当前事实。
- 不把单平台、mock 或测试文件存在写成跨平台、真实环境验证。
- 不为了结构完整创建空壳文档；没有足够证据的主题保留为缺口。

知识性质标签：`Current Fact`、`Existing Commitment`、`Implementation Detail`、`Technical Debt`、`Historical Constraint`、`Unknown`。标签只用于分析与协调，不新增文档状态枚举。

## 任务与依赖

决策地图（`TCR-NNN` 在本计划内单调分配，不复用）：

| ID | 问题 | 类别 | 依赖 | 状态 | 记录 / owner |
| --- | --- | --- | --- | --- | --- |
| TCR-001 | 修正上一阶段验收报告中过时的待验收描述，明确外部审计的完成范围 | AUTO | 无 | applied | [报告](../../reports/2026-12-08-domain-contract-rebaseline.md) |
| TCR-002 | 识别合同中可能被固化的实现策略（重点 Worktree 发现、监控与触发），区分安全不变量与可重新设计的策略 | AUTO | 无 | applied | 本计划 §TCR-002；候选移交 Target Architecture Design |
| TCR-003 | 把仍为 `partial` 的合同不变量、Node 版本限制与缺失的平台/live 证据纳入 Verification Rebaseline 待验证事项 | AUTO | 无 | applied | 本计划 §TCR-003；阶段报告 |
| TCR-004 | 上游集成接缝清单与分类：正式 API、内部接口、fork、版本适配与 workaround | AUTO | 无 | applied | [上游集成接缝](../../reference/upstream-integration-seams.md) |
| TCR-005 | 精确兼容矩阵：受支持版本、开发 pin、各能力子集与准入条件 | AUTO | TCR-004 | applied | [兼容矩阵](../../reference/compatibility-matrix.md) |
| TCR-006 | 平台能力矩阵：内核沙箱、发起端/目标端、验证边界 | AUTO | TCR-004 | applied | [平台能力](../../reference/platform-capabilities.md) |
| TCR-007 | 持久化与迁移：存储域、sidecar、远端记录、版本与迁移 | AUTO | 无 | applied | [持久化与迁移](../../reference/persistence-and-migrations.md) |
| TCR-008 | 协议与接口：Registry IPC、Client RPC、SSH Helper、SFTP、Manifest 与错误码 | AUTO | TCR-007 | applied | [协议与接口](../../reference/protocols-and-interfaces.md) |
| TCR-009 | 配置参考：字段、默认值、开关、适用版本与限制 | AUTO | 无 | applied | [配置参考](../../reference/configuration.md) |
| TCR-010 | 实现依赖图、安全关键路径、循环依赖与技术债务 | AUTO | TCR-004 | applied | [实现依赖](../../reference/implementation-dependencies.md) |
| TCR-011 | Reference 索引与 legacy 处置：当前技术事实不再只由 legacy 文档承载 | AUTO | TCR-004–010 | applied | `docs/reference/README.md` / `.en.md` |
| TCR-012 | 阶段验收报告与维护者确认 | ALIGN | TCR-001–011、TCR-013 | closed | 本计划与 `docs/reports/` |
| TCR-013 | 外部审计整改（H-01、M-01–M-11、L-01–L-07、R-L-01–R-L-03） | AUTO | TCR-004–011 | closed | 本计划 §TCR-013；[审计记录](../../reviews/2026-12-08-technical-reference-rebaseline-audit.md) |

工作顺序：先完成 TCR-001–003 的有限收尾；P0 接缝调查与兼容矩阵先行；其余主题按就绪状态调查。AUTO 结论直接写入最小 owner；涉及合同语义、兼容范围、安全边界或产品承诺的选择停在 ALIGN，不在本计划中替代维护者决定。

### TCR-002 — 合同中的实现策略固化审查（applied）

只读复核[Worktree 合同](../../contracts/worktree.md)与当前实现，区分“安全/产品不变量”和“可重新设计的实现策略”。本阶段**不修改合同语义**；下表是移交 Target Architecture Design 的讨论清单。

| 合同/实现表述 | 分类 | 理由 | 留给目标架构的问题 |
| --- | --- | --- | --- |
| INV-WORKTREE-002 “只读发现……不启动 Git 子进程、不解析 commit 对象、不读外部 index/object” | **混合**：安全不变量 + 实现策略 | 安全不变量是“不执行仓库控制的 Git 扩展/钩子、不跟随外部 alternates/objects、不因读取触发网络或写盘”；“绝不启动 Git”是当前选择的实现策略。ADR-0039 记录了 `git worktree list` 跟随外部 symlink、`rev-parse` 读 alternates/按需 fetch 等真实风险 | 是否允许一个硬化、只读、无仓库代码执行的 Git 适配器？若允许，必须重新定义“可证明的只读”证据与测试 |
| INV-WORKTREE-005 “自动检查只在 session 从空/其他变为有效时发生一次；禁止 fs.watch、定时器、focus、重连、面板 list 触发 fresh” | **混合**：产品不变量 + 客户端触发策略 | 产品不变量是“建议不是实时通知，不产生后台惊喜、无隐式重试、无自动打开 Dialog”；“客户端一个 effect + ref 只跑一次”是可替换的触发实现 | 是否允许有界、可观测、用户可关闭的事件驱动重检？必须保留“无自动登记/无自动清理/无隐式重试” |
| 架构 §3.3 的 `fs.watch` + debounce + `maxAdminWatchers` 降级 | 实现策略 | 合同/架构已声明事件只是提示，任何变化都重跑完整判据；降级后不声称完整覆盖。观察机制本身可换 | 是否改用轮询、OS 事件或按需检查？必须保留“事件不授予、发现失败不猜测、降级可见” |
| Inventory 通过 `<common>/worktrees/*/gitdir` 枚举并重跑完整快照 | 实现策略 | 安全不变量是候选必须绑定同一 common/admin、canonical 路径与目录身份，不能仅凭 admin 名称；磁盘布局枚举是当前实现 | 是否保留磁盘布局发现，或改为受控 Git 查询？跨仓库/伪造指针的拒绝必须保留 |
| Sidecar 路径、schema、owner-only 写入、epoch/revision 重绑 | 实现策略 | 不变量是 sidecar 从不参与授权；损坏只退化为 memory-only；只有 owner 在串行队列写。格式与路径可重设计 | 是否改变存储位置/格式？需要迁移与多 Host 兼容方案，但不得让 sidecar 变成授权源 |
| `WORKTREE_ENDPOINTS` 的字段集合、单候选 `prompt` vs 多候选 `prompts` 判别联合 | 线协议 | 端点/字段是可版本化的接口，不是安全不变量；双端严格校验与“无歧义形状”才是当前约束 | 是否把 Worktree 线协议独立版本化？如何兼容旧客户端？ |
| A（主 checkout）/ B（linked worktree）分类、`--separate-git-dir` 披露、清理只针对 B | 产品/授权语义 | 候选范围、授权范围与清理边界是用户可见承诺，不是内部实现 | 是否保留 A？若改变，需要新的授权范围与披露设计 |
| 不自动增删、清理要求缺失且身份未变、默认关闭、关闭即停止发现/watcher/sidecar | 安全/产品不变量 | 这些是防止静默扩大授权与意外清理的边界 | 不应重新设计；任何变更需单独安全评审 |
| 候选默认 `inherit`、逐行访问级别、workspace 级登记 | 产品语义 | 与本地授权合同的三态访问和 workspace 身份一致 | 若要改变，属于产品/授权语义变更，不是实现重构 |

结论：Worktree 的**授权、清理、默认关闭、不自动增删**应视为不可随意重设计的边界；“不启动 Git”“一次会话激活”“fs.watch + debounce + admin 上限”“sidecar 路径/格式”“线协议字段”属于可讨论的实现策略。上述候选只记录，不在本阶段改写合同。

### TCR-003 — Verification Rebaseline 待验证事项（applied）

上一阶段报告列出 14 条 `partial` 不变量；按当前合同实际盘点为 **17 条**。差额是 `INV-CTX-009`、`INV-REG-007`、`INV-REMOTE-011`。以下全部移交后续 Verification Rebaseline，不在本阶段用文档检查代替运行时验收。

| 不变量 | 缺口类别 | 需要的证据 |
| --- | --- | --- |
| INV-LOCAL-004 | 平台方言 | macOS/Linux/Windows 真实内核执行下各方言与 fs fence 的写行为一致 |
| INV-LOCAL-006 | 平台/组合 | Full-access 只读根、工具上限、`protectedHome` 与一次性提权在真实平台矩阵上成立 |
| INV-LOCAL-009 | 多进程/平台 | 单 owner、follower 准入、失权退化在多 Host 与真实内核 lease 上成立 |
| INV-CTX-009 | 真实 LSP | 附加根 LSP workspace root 在真实 LSP server 上成立 |
| INV-FILES-003 | live SSH | 远端浏览双准入与有界列举在真实 SFTP/连接上成立 |
| INV-FILES-007 | live SSH/浏览器 | 下载独立断言、分帧、sha256 与不可逆移交端到端成立 |
| INV-REMOTE-005 | live SSH | 逐操作准入、撤权/失联/超时可区分 |
| INV-REMOTE-006 | live SSH | 复制无覆盖、逐字节核验与拒绝边界 |
| INV-REMOTE-007 | live SSH | 命令只在已打开且最终准入的连接上 spawn |
| INV-REMOTE-009 | Windows/WSL | B/C 独立证明、不互相回退 |
| INV-REMOTE-011 | Windows/真实账户 | 扫描 1–16 候选、类型/指纹、拒绝注入与非目标 |
| INV-REVIEW-007 | live session/真实工作目录 | origin 键控与 live-store 成员资格在真实 Session 上成立 |
| INV-OPS-003 | 平台/真实 OPS | deny/失权在 OPS 正文前拒绝；Full-access 保护未就绪在启动前拒绝 |
| INV-OPS-005 | 平台/真实 OPS | scope-owned guard 存活；不按名称/cwd/stdin/台账豁免 |
| INV-OPS-008 | 版本/延期项 | 仅保守子集；延期项不自动启动 |
| INV-WORKTREE-006 | 真实 Git | 访问级别、workspace 级登记、主 checkout 范围与路径歧义披露 |
| INV-REG-007 | 多进程/平台 | 单 owner 打开域、follower 逐操作准入 |

Node 与平台限制：

- 插件 `engines.node` 为 `^22.19.0 || >=24.0.0`；`0.2.3` 行上游为 `^24.22.3 || >=26.13.1`。本阶段本地 Node `24.18.0` 低于 `24.22.3`，只用于文档与源码核对，不声明运行时覆盖。
- CI 路线：`0.1.*`/`0.2.0`/`0.2.1` → Node 22.19.0；`0.2.2` → 24.9.0；`0.2.3+` → 24.22.3。没有 Node 26 lane。
- Windows CI 由仓库变量 `DSH_WINDOWS_CI=1` 控制，不是无条件覆盖。

缺失的平台/live 证据（沿用现有记录，不在本阶段重跑）：

- Electron Windows OpenSSH B、WSL C；macOS/ARM64 完整 SSH 发起端矩阵；独立安装 OS 进程的 B/C 旅程；Windows B/C → macOS 目标。
- GUI 人工 i18n/Electron GUI；Desktop 原生 Save As/远端 Files GUI；WSL Ubuntu terminate、WSL 全局关闭；Windows 第二块盘/外部 owner 原生用例、MSIX PowerShell ACL runner。
- 远端 SFTP TOCTOU 仍为 `partial`：SFTP v3 缺少 inode/link-count 证明，`stable-path` 是部署断言。
- 历史 broker/team/hardened custody 仅历史，不随包发布。

移交要求：Verification Rebaseline 应按“平台 × 版本 × 证据类型”编排，优先覆盖授权与拒绝路径；不得把测试文件存在、历史绿测或文档 Lint 当作运行时通过。

### TCR-013 — 外部审计整改（applied）

外部审计结论为**需修订后再验收**：0 Critical、1 High、11 Medium、8 Low；详见[审计记录](../../reviews/2026-12-08-technical-reference-rebaseline-audit.md)。已按源码核实并修订：

- **H-01**：修正 Windows OpenSSH B 的认证表述（key-only 普通会话保留 agent/identity 配置；访问密钥安装支持一次性密码 bootstrap；禁用 agent forwarding、其他 forwarding 与 multiplexing）。
- **M-01**：拆分 `fs/observed` 与三个 intent 事件；`fs/observed` 是真实生产依赖。
- **M-02**：补齐 6 个 Worktree 端点与 3 个 Skills 端点、请求/响应与错误 owner。
- **M-03**：补 `readAll`/`readRelated`，范围改为 `0.1.5-rc.2`–`0.1.6-alpha.2`，`0.1.7-alpha.1` 起由 `readBytes` 取代。
- **M-04**：按构建面拆分 barrel 规则；承认 `index.ts` → `registry.ts` → `remote/plane.ts` 的静态依赖与 Auto Review bundle 的静态 `dsh-llm`。
- **M-05**：`readConfinement` 只归 `review-context.ts`；`scope.ts` 只表达写限制。
- **M-06**：区分 POSIX 凭据的非数组 JSON（读为空）与语法损坏（抛错）。
- **M-07**：区分 Registry 身份键（cwd 原始拼写）与 `RootsView.primaryRoot` 的 canonical 投影。
- **M-08**：分开 `compat:check`、CI 计划/工作流测试与 gate。
- **M-09/M-10/M-11**：修正 `0.2.1-rc.5`、`packages/subprocess/subprocess/src/index.ts`、Document actions `0.1.7-alpha.1+`。
- **L-01–L-07**：修正 sidecar 临时文件、remote-2 错误码、上一阶段 M-14/标题/索引、release 触发、SSH peer 集合、开发 pin install 行为；L-08 无需整改。

整改后经维护者复核：实质整改通过；复核轮 R-L-01–R-L-03 编辑性修正完成，G-TCR-08 通过。

## 验收与验证

G-TCR 自检口径：

| Gate | 通过条件 |
| --- | --- |
| G-TCR-01 | 每个当前技术事实有明确 owner；旧参考文档只作为历史证据链接，不再冒充当前真源 |
| G-TCR-02 | 上游接缝分类有版本、commit、路径/符号证据；区分正式 API、内部接口、fork 与 workaround |
| G-TCR-03 | 兼容矩阵与 `SUPPORTED_DSH_RELEASES`、peer/dev pin、静态检查、CI 矩阵一致；能力子集逐项标注 |
| G-TCR-04 | 平台能力区分“代码已实现 / 测试已覆盖 / 真实环境已验证 / 产品承诺”；未验证项明确 |
| G-TCR-05 | 持久化、协议、配置与实现依赖有源码、测试或脚本入口；错误码与上限可追溯 |
| G-TCR-06 | 上一阶段遗留：报告状态修正、策略固化候选、Verification Rebaseline 待办均已记录 |
| G-TCR-07 | `pnpm docs:check`、`pnpm docs:format:test`、`git diff --check` 通过 |
| G-TCR-08 | 维护者复核与验收通过，计划移入 `completed/` 并以本报告作为 `closure_report` |

每批写入后执行 `pnpm docs:check`、`pnpm docs:format:test`、`git diff --check`。Lint 通过不等于语义批准或运行时证据；需要运行聚焦测试时记录实际命令与结果，不宣称未运行的平台矩阵。

## 风险与回滚

- **把实现细节写成产品承诺**：接缝与策略文档必须标注 `Current Fact` / `Implementation Detail`，合同语义仍只在合同 owner。
- **历史材料改写**：legacy 文档不编辑、不刷新哈希；需要迁移时按 Documentation Skill 改为 schema v1 并从 `legacy.json` 删除条目。
- **重复真源**：同一事实只写一个 owner，其他文档链接；Reference 不复制合同正文或架构叙述。
- **证据夸大**：存在测试文件不等于已运行；单平台不等于全平台；历史绿测不等于当前版本。
- **提前设计目标架构**：本阶段只记录现状、债务与候选策略，不提出 package 边界或重构方案。
- 回滚：本阶段只改文档；按文件还原即可，不涉及提交或发布。

## 文档影响

预计 owner：

- 新增 `docs/reference/` 下的技术事实文档（按 TCR-004–010 的最终归属决定，可能合并）。
- `docs/reference/README.md` / `README.en.md`：索引与 legacy 标记。
- `docs/plans/completed/2026-12-08-technical-reference-rebaseline.md`：本协调记录。
- `docs/reports/2026-12-08-technical-reference-rebaseline.md`：阶段交付与验收报告。
- `docs/reports/2026-12-08-domain-contract-rebaseline.md`：修正过时的待验收描述（TCR-001）。
- `docs/roadmap/current.md`：阶段状态。
- 必要时的 `docs/architecture/` 交叉引用；不复制事实正文。

## 收尾

当前状态：已验收并关闭（2026-12-08）。TCR-001–011、TCR-013 已落实；外部审计初轮 1 High / 11 Medium / 8 Low 已修订，复核轮 R-L-01–R-L-03 编辑性修正完成，维护者复核结论为“实质整改通过”。本计划已移入 `docs/plans/completed/`，`acceptance: accepted`，闭包报告为[技术参考基线重建交付记录](../../reports/2026-12-08-technical-reference-rebaseline.md)。

移交事项：17 条 `partial` 不变量、Node/平台/live 缺口进入 Verification Rebaseline；Worktree 实现策略候选与目标架构问题进入 Target Architecture Design。未修改合同语义、生产代码、兼容范围或默认行为。
