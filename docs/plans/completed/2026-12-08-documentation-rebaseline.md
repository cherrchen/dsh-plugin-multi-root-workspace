---
schema: 1
id: plan-2026-12-08-documentation-rebaseline
type: plan
status: completed
lang: zh
date: 2026-12-08
acceptance: accepted
closure_report: report-2026-12-08-documentation-rebaseline
---

# 文档体系重建（project-rebaseline）

## 目标与范围

以当前分支的代码、测试和历史文档为事实基线，从 Product Definition 开始逐项重建产品与工程认知，并按 `.agent/skills/documentation/SKILL.md` 与 `.agent/docs-policy/schema.json`（v2）把确认后的知识落到唯一 owner 文档。

本计划是本次协作的协调记录（决策地图与工作进度）。正式规则只写入对应 owner；本计划不重复承担规范性正文。

范围：

- 产品定义、需求、合同、架构、路线、用户指南、参考与故障排查文档的重建与迁移。
- 现有 legacy 文档按“编辑即迁移”规则逐步转为 schema v1，并从 `.agent/docs-policy/legacy.json` 删除对应条目。
- 文档索引、目录说明与模板使用的一致性修复。

非范围：

- 生产代码、测试行为、配置默认值、依赖与发布产物的变更。
- 提交、推送、打 tag 或冻结最终基线；这些动作须维护者另行批准。

## 基线与非目标

基线提交：`b02b81e82b2b64b65c0a1f4140334a301f0de26b`（2026-12-08，`develop`，工作树干净）。

事实来源与证据限制：

- 当前代码与测试：`src/`、`tests/`、`cordis.patch.yml`、`package.json`。
- 已接受决策：`docs/decisions/ADR-*.md` 原文仍是历史记录，重建中只引用、不改写已接受正文；需要修正时走 `amends`/`supersedes` 机制。
- 历史计划与证据：`docs/plans/**` 是 legacy 历史材料，不在本轮改写为当前事实；其中仍有效的结论迁入新 owner 时须注明来源。
- 文档治理：`.agent/skills/documentation/SKILL.md`、`.agent/docs-policy/schema.json`、`.agent/docs-policy/legacy.json`、`scripts/check-docs.mjs`、`scripts/check-docs-format.mjs`。

非目标：

- 不把历史计划中的点时间证据升级为当前承诺；未运行的行为不标为已验证。
- 不引入新的文档类型或平行治理体系；v2 类型不足以表达时先与维护者对齐。
- 不修改已接受 ADR 的正文，不重编号，不删除历史记录。

## 任务与依赖

决策地图（`RB-NNN` 在本文内单调分配，不复用）：

| ID | 问题 | 类别 | 依赖 | 状态 | 记录 / owner |
| --- | --- | --- | --- | --- | --- |
| RB-001 | 产品身份与边界：本地多根核心与 SSH 远端实验能力的关系 | ALIGN | 无 | verified | 本计划 §RB-001；owner [产品定义](../../requirements/product-definition.md) |
| RB-002 | 目标文档架构与迁移顺序：新 owner 的粒度、历史材料保留方式 | ALIGN | RB-001 | decided | 本计划 §RB-002 |
| RB-003 | Product Definition 的承载文档与验收口径 | ALIGN | RB-001 | closed | [产品定义](../../requirements/product-definition.md) |
| RB-004 | 现有 legacy 文档的迁移清单与批次 | AUTO | RB-002 | closed | 本计划 §RB-004 |
| RB-005 | 索引与目录 README 的 v2 化 | AUTO | RB-002 | closed | 本计划 §RB-005 |
| RB-006 | 路线图记录 SSH 远端环境的未来稳定化方向（不含日期承诺） | AUTO | RB-001 | closed | [当前路线图](../../roadmap/current.md) |
| RB-007 | 文档真源切换：AGENTS.md 与根 README 的入口/进度声明何时更新 | ALIGN | RB-002 | closed | 本计划 §RB-007；AGENTS.md、README*.md |
| RB-008 | 旧需求/旧架构的最终处置与外部一致性审计 | ALIGN | RB-002 | applied | 本计划 §RB-008 |

工作顺序：

1. 恢复现有已确认知识，识别与当前代码/治理冲突的事实。
2. 处理就绪的 ALIGN 节点：每次只提出一个会影响下游规范内容的问题，附证据、选项、建议与影响范围。
3. 决定落实后，立即写入最小 owner 集合；legacy 文件被编辑即迁移并从 `legacy.json` 删除。
4. 每个批次后运行 `pnpm docs:check`，记录实际结果；语义正确性另列为人工复核项。
5. 维护本决策地图与下一步，直到维护者接受或明确暂停。

### RB-001 — 产品身份与边界

类别：ALIGN。状态：decided（2026-12-08，维护者答复）。

已知事实：

- 包名与 README 首段把产品定义为“一个主目录 + 多个附加目录”的 DSH 工作区扩展（`README.md` §项目简介）。
- SSH 远端环境是同一插件内的实验性能力，默认关闭（`src/remote/tools.ts` 的 `enabled` 默认 `false`）；团队与 hardened broker 档位未发布（ADR-0049、`AGENTS.md`）。
- 路线图存在“多执行环境模型开放门槛”，模型入口仍默认关闭并等待维护者逐部署签收（`docs/plans/active/2026-09-12-multi-root-workspace.md`）。
- 当前稳定发布为 `v0.1.26`；本地多根是长期稳定承诺，SSH 明确标为实验性。

维护者决定（原文要点）：**核心承诺是本地多根工作区；SSH 远端环境是可选功能，未来也将稳定发布。**

解释与边界：

- 产品是单一插件产品，不拆成两个产品域；本地多根是核心稳定承诺。
- SSH 远端环境是可选能力：当前实验性、默认关闭；其目标形态是未来的稳定发布，但稳定化时间、范围与验收门槛未定，当前不构成稳定承诺。
- 该决定只改变文档的产品边界表述，不改变代码、配置默认值、SSH 实验性标签或当前发布状态。

下游：Product Definition 按此表述；路线图需记录“SSH 未来稳定化”为方向性里程碑（不含日期承诺，见 RB-006）。

### RB-002 — 目标文档架构与迁移顺序

类别：ALIGN。状态：decided（2026-12-08，维护者选择 A：按能力域拆分，历史材料保持 legacy）。

调查证据：

- 初始盘点 178 份 legacy Markdown；8 份 ADR 超过 24 KiB（最大 `ADR-0039` 159 KiB），24 份计划超过 24 KiB（进度总账 633 KiB），旧需求 46 KiB、旧架构 77 KiB、开发工作流 57 KiB。
- 已接受 ADR 不可改写正文；历史计划与评审是点时间证据。全量迁移需要拆分或压缩历史记录。
- legacy ratchet 允许未触碰的旧文件继续留在清单中，且只允许删除条目。

决议与目标 owner 图（按能力域，非最终文件名清单）：

| 能力域 | requirement | architecture | contract |
| --- | --- | --- | --- |
| 本地多根核心 | `docs/requirements/local-workspace.md` | `docs/architecture/local-workspace.md` | `docs/contracts/local-authorization.md`、`docs/contracts/root-registry.md` |
| Agent 上下文（拓扑、指令、Skills、LSP） | 并入本地核心需求 | `docs/architecture/agent-context.md` | `docs/contracts/agent-context.md` |
| Files 浏览（本地与远端） | 并入对应能力需求 | `docs/architecture/file-browsing-providers.md` | `docs/contracts/files-browsing.md` |
| SSH 远端环境 | `docs/requirements/remote-environments.md` | `docs/architecture/remote-environments.md` | `docs/contracts/remote-environments.md` |
| 兼容性与组合 | 并入产品非功能需求 | 由 `src/compat/`、ADR-0009 与参考承载 | 不单设合同；由 INV-LOCAL-008 / INV-REMOTE-003 承载 |
| 进度与发布状态 | — | — | `docs/roadmap/current.md` |

迁移顺序：

1. 索引与路线图（`docs/README.md`、`docs/roadmap/current.md` 及目录索引）。
2. 本地多根核心的合同与架构（最高价值、最多既有断言）。
3. 本地核心需求，随后删除旧需求文档。
4. Agent 上下文、Files、SSH 的合同与架构。
5. 开发工作流、指南与故障排查按被编辑范围迁移。

历史材料处置：已接受 ADR、已完成/进行中的历史计划、历史评审、超过 v2 上限的旧参考与证据文件保持未触碰的 legacy；新文档链接其历史结论，不复制正文，不刷新哈希。旧需求/架构在内容迁移并核对覆盖后删除其 legacy 文件与条目。

下游：RB-004 按此图产出批次清单；RB-005 先迁移索引；RB-006 在路线图中记录 SSH 稳定化方向。

### RB-003 — Product Definition 的承载文档与验收口径

类别：ALIGN。状态：closed（2026-12-08）。

决议：产品定义独立成 `docs/requirements/product-definition.md`（`req-product-definition`），采用 requirement 类型；现有 `docs/requirements/multi-root-workspace.md` 继续作为详细开发需求的历史承载，待后续批次迁移或收敛。维护者已接受草稿作为当前产品定义。

验收口径：产品身份、目标用户、能力分层、非目标与产品级验收标准可被当前代码/测试证据支持；具体行为合同与测试映射由 `docs/contracts/` 拥有，不在产品定义中重复。

应用：已写入产品定义并更新本计划；`pnpm docs:check` 通过（2 份 checked，225 份 legacy skipped）。

### RB-004 — legacy 迁移清单与批次

类别：AUTO。状态：closed（2026-12-08；依赖 RB-002）。

迁移分类（按目录，具体文件在被编辑时逐项处理）：

| 范围 | 处置 |
| --- | --- |
| `docs/requirements/multi-root-workspace.md` | 历史详细需求；新需求已建立后保留为历史，最终删除或归档 |
| `docs/architecture/multi-root-workspace.md` | 历史详细设计；新架构已建立后保留为历史参考，不再作为当前依据 |
| `docs/architecture/file-browsing-providers.md`、`registry-authority-service.md`、`remote-file-preview.md` | 当前事实，后续批次迁移为 v2 架构 |
| `docs/decisions/ADR-*.md` | 已接受历史记录，保持 legacy；新决策使用 v2 模板 |
| `docs/plans/**` | 历史计划与证据，保持 legacy；新计划使用 v2 |
| `docs/reviews/**` | 历史评审，保持 legacy；新评审使用 v2 |
| `docs/reference/**` 中超限的迁移审查与大体积证据 | 历史参考，保持 legacy；当前支持矩阵另建简洁参考 |
| `docs/development/**` | 当前流程，后续拆分迁移 |
| `docs/guide/**` | 当前用户指南，按功能逐项迁移（需英文对） |
| `docs/troubleshooting/**` | 当前故障排查，按需逐项迁移 |

批次记录：

1. 批次 1（2026-12-08）：产品定义、本地授权合同、根注册表合同、Agent 上下文合同、本地核心架构、Agent 上下文架构、本地多根需求、文档/合同/路线图/报告索引导航、当前路线图。
2. 批次 2（2026-12-08）：Files 浏览合同、SSH 远端需求/合同/架构、Agent 上下文架构；开发/技术参考/故障排查索引。
3. 批次 3（2026-12-08）：决策/计划索引、开发/参考/故障排查索引、用户指南索引与安装指南拆分、AGENTS.md 与八语言 README 真源切换。
4. 批次 4（2026-12-08）：Files 浏览、远端预览、Registry authority 三份当前架构迁移为 schema v1。
5. 批次 5（2026-12-08，已完成）：新增 `docs/development/build-test-release.md`；迁移 `guide/user` 的 workspace-command、access-levels、additional-root-skills、ui-entries、worktree-suggestions、auto-review、model-context 及索引；拆分 SSH 指南为 `ssh-remote-overview` 与 `ssh-remote-files`（旧 `ssh-remote-environments` 保留为审计基线）；迁移 `unsupported-dsh-release` 故障条目；新增 `docs/reports/2026-12-08-documentation-rebaseline.md` 审计映射报告。

批次完成后进行内部语义审计，记录 `docs/reviews/2026-12-08-documentation-semantic-audit.md`（48 项差异）与整改 `docs/reports/2026-12-08-documentation-semantic-audit-fixes.md`；旧需求、旧架构、旧开发工作流、旧 SSH 指南与历史依赖审计按 RB-008 保留为 legacy 审计基线。

只迁移被本轮实际编辑或确认需要的文档；未触碰的历史文件保留原哈希与 legacy 条目。

完成情况：`guide/user` 的 7 篇功能页与 SSH 拆分页已迁移；`troubleshooting` 除 `dependency-security-alerts.md`（历史依赖审计，非症状→修复条目）外全部迁移；旧需求/旧架构/旧开发工作流/旧 SSH 指南按 RB-008 保留为审计基线；`docs/reference/*` 的版本审查与大体积证据保留为历史参考。

### RB-005 — 索引与目录 README 的 v2 化

类别：AUTO。状态：closed（2026-12-08；依赖 RB-002）。

已完成：`docs/README.md`、`docs/requirements/README.md`、`docs/architecture/README.md`、`docs/contracts/README.md`、`docs/roadmap/README.md`、`docs/reports/README.md` 及各自英文对；旧条目已从 `legacy.json` 删除。

已完成：`docs/development/README.md`、`docs/reference/README.md`、`docs/troubleshooting/README.md` 及英文对。

`docs/decisions/README.md`、`docs/plans/README.md`、`docs/guide/README.md` 已完成 v2 化；指南正文拆出 `docs/guide/installation.md`（中英对）。

### RB-008 — 旧文档处置与外部一致性审计

类别：ALIGN。状态：applied（2026-12-08，维护者决定；旧文档保持 legacy，索引与 `legacy.json` 未刷新哈希）。

维护者决定：旧需求 `docs/requirements/multi-root-workspace.md` 与旧架构 `docs/architecture/multi-root-workspace.md` **保留为 legacy 历史材料**；维护者将安排外部审计，对比新旧文档是否一致。

边界与执行：

- 新文档是当前 owner；旧文档是不可改写的审计基线，不从 `legacy.json` 删除，不刷新哈希，不因新结论而编辑正文。
- 新旧差异必须可追溯：索引明确标注旧文档为“历史/审计基线”，新文档在相关处链接旧文档；审计发现的不一致进入后续修订，不静默改旧文。
- 旧开发工作流 `docs/development/plugin-development-workflow.md` 同样保留为详细历史参考；当前 owner 是 `build-test-release.md`。
- 其他已被新 owner 覆盖的旧文档按同一原则保留为 legacy，除非维护者另行批准删除。

应用：`docs/requirements/README.md`、`docs/architecture/README.md`、`docs/development/README.md` 已标注历史/审计基线；本计划记录审计前置状态。

### RB-007 — 文档真源切换声明

类别：ALIGN。状态：closed（2026-12-08，维护者选择 B：同时更新 AGENTS.md 与八语言 README）。

决议：`AGENTS.md` 的 Documentation Locations 与 Source of Truth 已改为 v2 owner 图；当前进度/发布状态指向 `docs/roadmap/current.md`，历史进度账本保留为逐版本证据与编号参考。八语言根 README 的文档入口已同步：中文版分别链接产品定义、需求、架构、合同、路线图、决策、计划、开发、参考与故障排查；非中文版在没有对应翻译时链接英文索引。根 README 的“进度与发布状态”句已改为当前路线图 + 历史账本。

应用：`AGENTS.md`、`README.md`、`README.en.md`、`README.ja.md`、`README.es.md`、`README.fr.md`、`README.de.md`、`README.ru.md`、`README.pt.md`。

验证：`pnpm docs:check` 通过（39 份 v2 checked，207 份 legacy skipped）；八语言 README 标题与代码块结构一致。

背景：新路线图、合同与产品定义已成为当前 owner；但 `AGENTS.md` 仍把旧进度账本称为“进度与发布状态的唯一真源”，根 `README.md` 仍链接旧需求/架构文档。两者若不更新，读者会在新旧 owner 之间得到冲突指示。

待决定：何时、以何种范围更新 `AGENTS.md` 与八语言根 README 的文档入口/真源声明。该决定影响仓库级 Agent 规则与用户可见 README，不改变代码。

### RB-006 — SSH 未来稳定化的路线记录

类别：AUTO。状态：closed（2026-12-08）。

已在[当前路线图](../../roadmap/current.md)记录 RM-0005“SSH 稳定化”（状态 `planned`、优先级 `P2`、计划“另行立项”）；明确时间、范围与验收门槛未定，当前仍为实验性、默认关闭。路线图不虚构日期或版本承诺。

### Legacy 清理扫描（2026-12-08）

按“已迁移且无引用”边界扫描 177 项 legacy：7 项零 inbound link，全部是 `docs/reference/` 下的 live/取证证据，按边界保留；其余为 ADR、历史计划、评审、当前 reference、Agent notes、旧需求/旧架构/旧开发工作流/旧 SSH 指南或历史依赖审计，均在保留范围或仍有 inbound link。因此本轮删除 0 项。

实际减少 legacy 的动作是把 `docs/development/release-workflow.md` 迁移为 v2（同路径，链接不变），并把安装指南的旧开发工作流链接改到 `build-test-release.md`（旧文保留为审计基线）。legacy 由 177 降为 176。

## 验收与验证

每个批次：

- `pnpm docs:check` 通过（含 `scripts/check-docs.mjs` 与 `scripts/check-docs-format.mjs`）。
- 被编辑的 legacy 文件已迁移为 schema v1，且其 `legacy.json` 条目已删除；不得刷新旧哈希或放宽规则。
- 中文 canonical 与英文对（`index`、`guide`）的 `source_sha256` 一致；其余文档按治理要求判断是否需要英文对。
- 新文档的 H2 顺序、必填节、ID、状态与链接符合 schema；引用的源码/测试路径真实存在。
- 语义复核：当前行为、未来设计、历史证据分离；未验证项明确标注。

本轮整体完成条件（待维护者确认）：RB-001 至 RB-003 已决定并落实，RB-004/RB-005 的首批迁移完成且检查通过。最终基线冻结须另行批准。

## 风险与回滚

- **事实漂移**：代码仍在演进，文档可能落后于 `develop`。以基线提交 + 引用具体符号/测试定位；基线变化时重跑受影响检查。
- **历史改写**：把历史计划中的断言当成当前事实会制造虚假承诺。迁移时保留来源与证据状态。
- **过度拆分**：一次性重构全部初始 178 份文档会放大错误与评审成本。按依赖逐批迁移，只处理已确认 owner。
- **治理冲突**：v2 类型可能无法容纳既有内容（例如巨型进度账本）。先对齐 RB-002，不擅自新增类型。
- 回滚：本计划与已迁移文档均为工作树改动，可按文件还原；不涉及提交或发布。

## 文档影响

本计划自身为新增协调记录。后续批次会修改：`docs/README.md`、各目录 README、产品定义/需求/合同/架构/指南/参考文档，以及 `.agent/docs-policy/legacy.json` 的删除项。

## 收尾

当前状态：批次 1–5 已完成，RB-001 至 RB-008 均已落实；内部语义审计（48 项）与整改记录见 `docs/reviews/2026-12-08-documentation-semantic-audit.md` 与 `docs/reports/2026-12-08-documentation-semantic-audit-fixes.md`；`pnpm docs:check` 通过（78 份 v2 checked，176 份 legacy skipped）。旧需求/旧架构/旧开发工作流/旧 SSH 指南/历史依赖审计/版本参考按 RB-008 保留为审计基线。

验收结果：维护者已验收（2026-12-08）；本计划移入 `completed/`，`closure_report` 为 `report-2026-12-08-documentation-rebaseline`。外部审计可作为后续复核；领域模型与行为合同重建见 `docs/plans/completed/2026-12-08-domain-contract-rebaseline.md`。

### 验证记录（2026-12-08）

- 核心合同测试：`tests/roots.spec.ts`、`scope.spec.ts`、`tool-access.spec.ts`、`fs-parity.spec.ts`、`provider-conflict.spec.ts`、`compat.spec.ts`、`registry.spec.ts`、`contract.spec.ts`、`command.spec.ts` — 9 文件，357 passed / 3 skipped。
- Agent 上下文测试：`instructions.spec.ts`、`instruction-activity.spec.ts`、`llm-message.spec.ts`、`prompt-context.spec.ts`、`skills-discovery.spec.ts`、`skills-invocation.spec.ts`、`skills-settings.spec.ts` — 7 文件，122 passed / 1 skipped。
- 远端单元测试：`remote-tools.spec.ts`、`remote-tools-switch.spec.ts`、`ssh-compat.spec.ts`、`remote-protocol.spec.ts`、`remote-files-service.spec.ts`、`remote-files-search.spec.ts`、`static-ssh-imports.spec.ts` — 7 文件，156 passed。
- 未运行：live SSH、Windows/WSL 实机、跨进程 e2e、全量 `pnpm test`；相关合同行保持 `partial`。
- `pnpm docs:check` 最终：78 份 v2 checked，176 份 legacy skipped。
- 仍为 legacy 的文档：旧需求/旧架构（审计基线，RB-008 决定保留）、`plugin-development-workflow.md`（详细历史/审计基线）、`ssh-remote-environments.md`（拆分后的审计基线）、`dependency-security-alerts.md`（历史依赖审计）、`docs/reference/*` 的版本审查与大体积证据、历史 ADR/计划/评审。它们已被新 owner 索引链接，按决定保留、不删除。

完成时：维护者已验收（2026-12-08）；本计划移入 `docs/plans/completed/`，`acceptance: accepted`，`closure_report` 为 `report-2026-12-08-documentation-rebaseline`。最终基线按维护者确认冻结。
