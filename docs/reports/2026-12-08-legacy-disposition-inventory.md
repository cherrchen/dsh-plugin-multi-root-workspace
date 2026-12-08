---
schema: 1
id: report-2026-12-08-legacy-disposition-inventory
type: report
status: recorded
lang: zh
date: 2026-12-08
baseline: 66522116a167c97daaf2802f944b4d2fb84397db
result: pass-with-limitations
---

# Legacy 文档处置盘点（阶段 4.5）

## 范围与结论

本报告盘点 `.agent/docs-policy/legacy.json` 的全部 **175** 条历史条目，按用途分类为 Superseded、Historical、Evidence、Residual Knowledge，并给出替代 owner、残余知识、入站引用与建议处置。

结论：54 份已接受 ADR、42 份已完成计划、7 份评审与 46 份原始证据应原样保留；11 份活跃计划需逐项核实，其中 4 份有证据可关闭为 completed with limitations，2 份仍有真实待办；约 10 份旧需求/架构/开发/指南/参考属于 Superseded 或 Residual，必须在残余知识迁移与入站链接改写后，经维护者批准才能删除或归档。本报告正文是**执行前盘点快照（175 条）**；执行后的当前状态见「执行结果」，当前 Ratchet 为 108 条。

## 验证环境

- 仓库：`develop@66522116a167c97daaf2802f944b4d2fb84397db`；工作树干净；`origin/develop` 同 SHA。
- 环境：Darwin arm64；Node `24.18.0` 启动 pnpm；pnpm `11.25.0`。
- 证据来源：`.agent/docs-policy/legacy.json`、`docs/`、`AGENTS.md`、`.agent/note/`、`scripts/`、`tests/` 的只读扫描；当前文档入站引用按 Markdown 链接解析与精确路径匹配统计。
- 远端 CI：`gh run list --commit 66522116` 无记录；workflow 只在 `main` push 与 PR 触发。最近 `main` 成功运行是 `v0.1.26` 发布提交，不是当前 `develop` 的证据。

## 结果与证据

### 分类汇总

| 类别 | 数量 | 处置 | 理由 |
| --- | ---: | --- | --- |
| 已接受 ADR | 54 | Historical，原样保留 | 不可改写正文；`supersedes`/`amends` 是唯一变更机制 |
| 已完成计划 | 42 | Historical/Evidence，原样保留 | 点时间执行与验收记录；结论已迁入当前 owner |
| 活跃计划与总账 | 11 | 逐项核实 | 见“活跃计划核实” |
| 旧需求/架构/开发/指南 | 5 | Superseded 或 Residual | 当前 owner 已建立，但仍有残余知识与入站链接 |
| 技术参考（10 份 Markdown） | 10 | 混合 | 3 份迁移证据保留；7 份需残余知识复核 |
| 原始证据（JSON/TXT/patch/py） | 46 | Evidence，原样保留 | 审计、探针、平台与安全原始记录 |
| Agent Note | 8 | 部分 Residual | 4 对中英文档；AGENTS.md 仍依赖其中两份 |
| 评审 | 7 | Evidence，原样保留 | 安全与外部评审的不可改写记录 |
| 故障排查 | 1 | Historical/Residual | 2026-10-30 依赖告警快照 |

原始证据明细：`docs/reference/` 的 16 个 `.json`、8 个 `.txt`、1 个 `.yml`、2 个 `.mjs`，以及 `remote-f13-probe-20261111/` 的 10 个文件；另有 7 份评审中的 2 个 `.patch`。这些文件不进入当前行为合同，保持原样。

### 逐项处置清单

| 文件 | 分类 | 替代 owner | 残余知识 / 入站引用 | 建议 |
| --- | --- | --- | --- | --- |
| `docs/requirements/multi-root-workspace.md` | Superseded（历史审计基线） | `requirements/product-definition.md`、`local-workspace.md`、`remote-environments.md`、`contracts/*` | MVP/v0.1.1 范围、历史限制、可行性理由（ADR-0001/0002）；被 requirements 索引、产品定义、文档重建计划引用 | 保留到旧/新一致性审计完成；之后删除或以固定 commit 归档 |
| `docs/architecture/multi-root-workspace.md` | Historical/Superseded | `architecture/local-workspace.md`、`agent-context.md`、`file-browsing-providers.md`、`remote-environments.md`、`registry-authority-service.md`、`remote-file-preview.md` | 被否决方案、为何不替换 `bash-sandbox`、理想上游 seam（未来设计）；被 architecture 索引、本地架构、需求、合同与 ADR-0045 引用 | 作为历史设计记录保留；若归档，用固定 commit |
| `docs/development/plugin-development-workflow.md` | Residual/Historical | `development/build-test-release.md`、`verification-gates.md`、`release-workflow.md`、`reference/compatibility-matrix.md`、`platform-capabilities.md`、`troubleshooting/*` | 升级流程已迁移；仍含 smoke 机制细节、环境变量、Windows lane、TUI soak、逐版本 CI 矩阵；被 CONTRIBUTING、安装指南、开发索引、验证门禁、构建流程、发版流程、AGENTS.md 与 `scripts/smoke-journey.mjs` 引用 | 先迁移仍属当前操作的细节；其余保留为历史参考，删除前改写全部链接 |
| `docs/guide/user/ssh-remote-environments.md` + `.en.md` | Superseded（旧用户指南） | `guide/user/ssh-remote-overview.md`、`ssh-remote-files.md`、`troubleshooting/ssh-*` | 逐字段步骤与旧流程；被 guide 索引与 SSH 概览标为“历史详细指南” | 经维护者批准后删除中英对；删除前复核字段级差异 |
| `docs/reference/ssh-remote-environments.md` | Residual Knowledge | `reference/configuration.md`、`persistence-and-migrations.md`、`protocols-and-interfaces.md`、`architecture/remote-environments.md`、两份 SSH 指南 | 托管 `ssh_config`/Include 链接、Helper 安装与 Askpass、实时开关/卸载清理、传输截止时间、follower/remote-2、GUI 细节、工具输出预算；被合同、配置、持久化、指南与故障排查直接引用 | 迁移缺失章节后删除/归档；在此之前不得把它当作新规范正文 |
| `docs/reference/multi-environment-control-plane.md` | Historical/Residual | `architecture/remote-environments.md`、`protocols-and-interfaces.md`、`persistence-and-migrations.md`、`contracts/remote-environments.md` | 部署清单、远端记录域、remote-2 细节；team/hardened/broker 为历史设计；被 SSH 合同、需求、架构与 AGENTS.md 引用 | 保留为历史控制面设计；当前协议事实已由 protocols 参考拥有 |
| `docs/reference/multi-environment-baseline.md` | Historical evidence | — | G0 取证入口与工具接缝；被 reference 索引与多环境计划引用 | 保留为证据 |
| `docs/reference/multi-root-skills-seams.md` | Historical/Residual | `architecture/agent-context.md`、`contracts/agent-context.md`、`reference/upstream-integration-seams.md` | Session 绑定、原生 ID、Effective CWD、Settings 与 Web 接缝；被 reference 索引、ADR-0023 与计划引用 | 复核当前合同覆盖后保留为历史接缝调研或迁移 |
| `docs/reference/auto-review-compatibility.md` | Historical/Residual | `contracts/auto-review.md`、`reference/auto-review-0.2.2-migration.md`、ADR-0021/0040 | Auto Review 实际上下文、四个易漏问题；被合同与 reference 索引引用 | 复核合同覆盖后保留为点时间材料 |
| `docs/reference/auto-review-0.2.2-migration.md` | Historical evidence | `reference/auto-review-compatibility.md`、ADR-0040 | 多基线接口审查；被 CHANGELOG 与 reference 索引引用 | 保留为上游迁移证据 |
| `docs/reference/multi-root-workspace-research.md` | Historical evidence | ADR-0001/0002/0003、当前架构 | 上游 Workspace/Sandbox/插件体系历史快照；被 `src/dialects.ts` 与 `tests/dialects.spec.ts` 注释引用 | 保留为调研证据；代码注释在删除前改为 ADR 链接 |
| `.agent/note/dsh-compat-contract.md` + `.en.md` | Residual Knowledge | `reference/compatibility-matrix.md`、`dsh-0.2.1/0.2.2/0.2.3-migration.md`、ADR-0009、`upstream-integration-seams.md` | 0.1.5→0.1.6 实测差异、逐版本接缝、浏览器 DOM 钩子、测试陷阱；AGENTS.md 要求修改兼容契约前阅读，`troubleshooting/files-switcher-degraded.md` 引用 | 抽取当前仍有效的操作规则到 schema v1 note 或当前参考；旧文保留为历史测量证据；更新 AGENTS.md |
| `.agent/note/remote-binding-capability-checklist.md` + `.en.md` | Residual Knowledge | `architecture/remote-environments.md`、`protocols-and-interfaces.md`、`persistence-and-migrations.md`、SSH 指南 | 新增远端绑定能力的全层清单与反复漏改点；被 provider 文件树计划引用 | 迁移为当前 Agent 清单或开发参考；保留旧文为历史 |
| `.agent/note/windows-deny-broker-packaged-child.md` + `.en.md` | Residual Knowledge | `reference/platform-capabilities.md`、`troubleshooting/*`、ADR-0018/0019/0020、`scripts/windows-broker/*` | MSIX 别名 `pwsh.exe` 令牌不一致的诊断与复现；AGENTS.md 的 Windows 验证指引依赖 | 迁移到故障排查或当前 note；更新 AGENTS.md |
| `.agent/note/README.md` + `.en.md` | Superseded（旧索引） | 新的 schema v1 note 索引（待建）或 `docs/README.md` | 目录用途、双语与命名规则；被 `.agent/README` 与 docs 索引引用 | 迁移为 schema v1 index 中英对并移除 legacy 条目 |
| `docs/troubleshooting/dependency-security-alerts.md` | Historical/Residual | `reference/dependency-security-audit-2026-10-30.json`、`reference/implementation-dependencies.md`、SECURITY/CHANGELOG | 2026-10-30 的 CVE 与上游精确 pin 边界；被 troubleshooting 索引与 CHANGELOG 引用 | 保留为点时间安全证据；如需当前指引，另建新条目 |

### 活跃计划核实

| 计划 | 真实状态 | 证据 | 建议 |
| --- | --- | --- | --- |
| `2026-09-12-multi-root-workspace.md` | 历史进度总账 | 逐版本发布、平台与评审记录 | 不是可执行任务；保留为历史总账或用固定 commit 归档 |
| `2026-10-30-shared-registry-authority.md` | 一项真实待办 | 真实 TUI/报告环境长跑：macOS 已补证，Ubuntu/报告 Node 待复测 | 保持 active |
| `2026-11-06-multi-environment-gates.md` | In Progress | SSH 实验性；W4/W5 PASS；Electron/macOS/ARM64/独立进程 NOT_RUN | 保持 active（RM-0004） |
| `2026-11-25-windows-ssh-initiator.md` + report | 已交付并随 v0.1.26 发版；顶部结论早于后续章节 | 报告后段记录 W4/W5 PASS、CI 34/34 与 NOT_RUN 矩阵 | 可关闭为 completed with limitations；需维护者接受 |
| `2026-11-28-remote-file-browsing-parity.md` | PASS WITH LIMITATIONS | v0.1.25 发版；Desktop 原生另存为未实测 | 可关闭为 completed with limitations |
| `2026-12-06-windows-personal-store-bootstrap.md` + report | PASS WITH LIMITATIONS | PR #89 合入，v0.1.26-beta.2 发版 | 可关闭为 completed with limitations |
| `2026-12-06-windows-wsl-direct-init.md` | 已发版；C8 NOT_RUN 经维护者决定不补 | PR #91 合入，v0.1.26-beta.3 发版 | 可关闭为 completed with limitations |

关闭方式受 schema 约束：`completed` 计划必须有 frontmatter、`acceptance: accepted`、`closure_report` 且 ≤24 KiB。上述 legacy 计划没有 frontmatter，部分远超上限（总账 633 KiB、Windows 报告 231 KiB），因此不能只移动目录；需要 RC-010/RC-013 的归档或摘要方案。

### 当前知识依赖

- 盘点时 `AGENTS.md` 仍把 `.agent/note/dsh-compat-contract.md` 与 `.agent/note/windows-deny-broker-packaged-child.md` 作为必读；执行后已改指 `.agent/note/dsh-compat-operating-rules.md` 与 `docs/troubleshooting/windows-deny-broker-packaged-child.md`。
- 盘点时当前文档仍把旧 SSH 参考、旧控制面参考、旧需求/架构作为“详细/完整”来源：`reference/configuration.md`、`reference/persistence-and-migrations.md`、`contracts/remote-environments.md`、`guide/user/ssh-remote-overview.md`、`troubleshooting/ssh-*`；执行后已改指当前 owner 或[历史归档索引](../reference/historical-archive.md)。
- `scripts/smoke-journey.mjs` 注释、`src/dialects.ts` 与 `tests/dialects.spec.ts` 注释已改为当前开发流程或 ADR-0003。
- 旧需求/架构被当前 requirements/architecture/contracts 索引明确标为“历史/审计基线”，属于可接受的显式历史引用，不是当前事实依赖。

### 执行结果（2026-12-08）

维护者批准后已执行（RC-010–RC-013）：

- 11 份 Superseded 旧正文改为 schema v1 墓碑重定向（`status: tombstone`），完整正文由固定提交 `66522116` 追溯；原路径仍可解析历史入站链接。
- 2 份 Agent note 索引迁移为 schema v1；新增当前兼容操作规则 note 与 Windows broker 故障排查条目。
- 54 份已接受 ADR 迁移为 schema v1；54 条 ADR Legacy 条目删除。
- 4 组已发版计划由[计划关闭报告](./2026-12-08-plan-closure-batch.md)关闭；正文保留在 `docs/plans/active/` 作为历史总账。
- `.agent/docs-policy/legacy.json` 从 175 条降为 108 条；只删除已归档/已迁移条目，未刷新任何旧哈希。`docs/reviews/dsh-ops-compatibility-audit.md` 的条目与 SHA `82d609…8851` 仍在清单中，受 deletion-only 保护。
- 归档入口：[历史归档索引](../reference/historical-archive.md)；执行后的统一证据见[阶段验收报告](./2026-12-08-rebaseline-closure-acceptance.md)。

### 已完成的残余迁移

- 旧开发工作流的“上游升级流程”已迁入 `docs/development/build-test-release.md`：重指命令、warn 模式完整验证、三文件回退边界、人工提升与 `compat:check`。
- 覆盖率阈值唯一 owner 已明确为 `docs/development/verification-gates.md`；`build-test-release.md` 不再复制数值。
- `verify:all`、`test:coverage` 与 CI `gate` 的职责差异已写入两份开发文档。
- remote-tree 浏览器测试已接入 `test:remote-tree-browser` 与 CI；本机实跑 1 文件 / 2 用例通过。

## 限制与未验证项

- 本报告正文是执行前快照；执行前 175 条均与清单哈希一致，执行后 108 条仍匹配，未刷新任何旧哈希。
- 旧需求/旧架构与当前 owner 的外部一致性审计已由 2026-12-08 外部审计覆盖；本报告仍不宣称其语义已完全覆盖。
- Agent Note 当前规则已迁移；SSH 参考缺失章节与旧指南字段级差异已按审计 F-04–F-06/F-09 补入当前 owner。
- `develop@66522116` 没有远端 CI 记录；本报告不把 `main@v0.1.26` 的运行当作当前树的证据。
- 16 条 `partial` 合同不变量与平台/live 缺口保持不变；本报告不把它们升级为 `verified`。
- 本报告是执行前盘点记录；删除、归档与 RC-010–RC-013 已获维护者批准并记录在「执行结果」与阶段验收报告。

## 后续事项

1. **归档方式（已应用 RC-010–RC-013）**：采用混合方案；ADR、评审、迁移证据与原始平台证据留原位置，11 份 Superseded 旧正文改为墓碑并以固定 commit 追溯。
2. **删除授权（已应用）**：维护者已批准本次删除与迁移；后续删除仍需新的明确授权，且不得刷新旧哈希或扩大白名单。
3. **Agent Note 迁移（已应用）**：当前操作规则已抽取，`AGENTS.md` 阅读路径已更新。
4. **计划关闭（已应用）**：4 组计划已由[计划关闭报告](./2026-12-08-plan-closure-batch.md)关闭；2 份真实待办保持 active。
5. **阶段报告（已完成）**：[阶段验收报告](./2026-12-08-rebaseline-closure-acceptance.md)已建立；外部审计与修复见[审计记录](../reviews/2026-12-08-documentation-rebaseline-external-audit.md)。
