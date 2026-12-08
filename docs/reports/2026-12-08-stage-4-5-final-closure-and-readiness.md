---
schema: 1
id: report-2026-12-08-stage-4-5-final-closure-and-readiness
type: report
status: recorded
lang: zh
date: 2026-12-08
baseline: e06d73b64c748b963df9c5b0ee6b77f1ba9bd7cb
result: pass-with-limitations
---

# Stage 4.5 最终收尾与 Target Architecture Design Readiness

## 范围与结论

本报告是 Stage 4.5「最终收尾与 AS-IS 冻结」的验收记录，覆盖外部审计 F-01–F-15 的有限复核、六份追溯接受 ADR 的范围核实、旧计划生命周期收口、AGENTS Policy Ratchet 补强、最终候选门禁与 Target Architecture Design 输入。

结论：本机文档、AGENTS、覆盖率、架构依赖、浏览器与完整工程门禁全部通过；三份 Stage 4.5 active 计划已按维护者 2026-12-08 验收关闭；AS-IS 基线提交为 `2bca40ecc37eb48478d568f5e5027207caa7256f`。远端 CI 对 `develop@e06d73b6` 仍为 **NOT_RUN**，Linux/Windows/WSL 原生矩阵、Electron/GUI、live SSH 与 Desktop 原生另存为仍未运行；本报告不把这些缺口写成通过。16 条 `partial` 合同不变量、已知技术债与 Worktree 候选作为 Target Architecture Design 输入保留，不在本阶段解决。

## 验证环境

- 仓库基线：`develop@e06d73b64c748b963df9c5b0ee6b77f1ba9bd7cb`，加本阶段收口改动；最终 AS-IS 提交见「AS-IS 基线」。
- 主机：macOS arm64（Darwin 24.6.0）。
- Node `24.22.3`；pnpm `11.25.0`；DSH 开发 pin `0.2.3-alpha.4`。
- 内核：`kernel:probe` 报告 Seatbelt 可用；bwrap 与 Landlock 本机不可用。
- 远端 CI：workflow 只在 `main` push 与 PR 触发；`develop@e06d73b6` 无同提交运行记录。

## 结果与证据

### 审计复核与已接受例外

[外部审计](../reviews/2026-12-08-documentation-rebaseline-external-audit.md) 的 F-01–F-15 已完成有限复核，结论更新为 **通过**：

- F-01 为审计误报；`docs/reviews/dsh-ops-compatibility-audit.md` 的条目与 SHA `82d609…8851` 始终在 Legacy Ratchet 中，未刷新。
- F-02–F-10、F-12–F-15 已修复并由当前 owner、测试与门禁复核。
- F-11 为已接受的 Low 例外：45 KB legacy `docs/reference/dsh-0.2.2-migration.md` 未改；判定由当前 [Files 架构](../architecture/file-browsing-providers.md)承接，例外留痕于[整改记录](./2026-12-08-documentation-rebaseline-audit-remediation.md)。
- 本复核是有限复核，不替代外部审计者对完整范围的再次签收；平台矩阵与 live 证据仍独立记录。

### ADR 追溯接受范围

ADR-0048、ADR-0052–ADR-0056 原为 Proposed，2026-12-08 按实现与发布证据追溯接受；决策正文不改写，范围以各 ADR 状态说明与 [Decision Register](../decisions/README.md) 为准：

| ADR | 实际接受范围 |
| --- | --- |
| ADR-0048 | broker 已实现且有 live 证据；公开构建只提供个人托管，团队/hardened/broker 档位停用且不随包发布 |
| ADR-0052 | Provider 文件树浏览随 PR #80、`v0.1.25-beta.1` 发版 |
| ADR-0053 | Provider 远端预览随 PR #81/#82、`v0.1.25-beta.2/.3` 发版 |
| ADR-0054 | 行菜单、侧栏/浮窗、路径复制、下载与搜索随 PR #84、`v0.1.25` 发版；Desktop 原生另存为未实测 |
| ADR-0055 | 四项 stable-path 断言合并为「工作区文件功能」开关，随 `v0.1.25` 发版 |
| ADR-0056 | Windows B/C 发起端随 PR #88/#91、`v0.1.26` 发版；仍为实验性、默认关闭，平台矩阵 `NOT_RUN` |

ADR-0029 的接受范围限默认关闭、显式启用的实验性兜底与 Phase A live；其正文早期「保持未接受」语句是 Proposed 期历史，不改变 2026-11-05 的限定接受。ADR 正文保持不可改写，范围说明只进入 Register 与报告。

### 计划生命周期

维护者已验收三份 Stage 4.5 计划并关闭：

| 计划 | 关闭后位置 | 关闭证据 |
| --- | --- | --- |
| Rebaseline 收尾与 Legacy 清理 | `docs/plans/completed/2026-12-08-rebaseline-closure-and-legacy-cleanup.md` | 本报告与[阶段验收报告](./2026-12-08-rebaseline-closure-acceptance.md) |
| AGENTS.md 精简与 ADR Schema 治理收口 | `docs/plans/completed/2026-12-08-agents-adr-governance-consolidation.md` | 本报告与[治理报告](./2026-12-08-agents-adr-governance-consolidation.md) |
| 文档重写外部审计：范围与执行计划 | `docs/plans/completed/2026-12-08-documentation-rebaseline-external-audit.md` | 本报告与[审计记录](../reviews/2026-12-08-documentation-rebaseline-external-audit.md) |

四组已发版 legacy 计划仍按 [计划关闭报告](./2026-12-08-plan-closure-batch.md) 保留在 `docs/plans/active/` 作为历史总账；其正文顶部状态可能早于关闭记录，当前生命周期只以计划索引与关闭报告为准。共享 Registry TUI soak 与多环境关卡仍 active。

### AGENTS Policy Ratchet

- 新增 `.agent/docs-policy/agents-baseline.json` 作为策略下限；`agents.json` 增加 `scan` 面。
- `scripts/check-agents.mjs` 拒绝任何弱于基线的预算、路径、扫描根、`scan.exclude`、符号链接/嵌套/HTML 注释防护或 token 警告阈值；放宽必须有基线 `authorizations`。
- CI 新增 PR-only 步骤，把当前基线与 PR base 比较；`tests/check-agents.test.mjs` 24/24 通过，覆盖预算增长、扫描排除、扫描根、防护开关、缺失/非法基线与 PR base 比较。
- AGENTS 当前 10,772 bytes / 71 非空行 / 最长 405 bytes / 约 2,692 tokens，低于 16,384 / 180 / 800 的预算。

### 最终门禁

| 命令 | 结果 |
| --- | --- |
| `pnpm docs:check` | 通过：0 errors / 0 warnings；194 checked / 108 legacy skipped；AGENTS 预算与棘轮通过 |
| `pnpm agents:test` / `pnpm docs:format:test` | 24/24、9/9 通过 |
| `pnpm lint` | 0 错误；2 条既有 `require-yield` warning（未改动文件） |
| `pnpm imports:check` | 通过；两个已知运行时环不变，无新增环/静态 SSH/optional peer 泄漏 |
| `pnpm typecheck` / `pnpm build` | 通过 |
| `pnpm licenses:check` | `THIRD_PARTY_LICENSE is current` |
| `pnpm kernel:probe` | Seatbelt ok；bwrap/Landlock 本机不可用 |
| `pnpm test` | 3,314 passed / 423 skipped / 0 failed（3,737 收集） |
| `pnpm smoke` | compose 58/58、behavior 137/137、journey 98/98，0 skipped |
| `pnpm pack:check` / `pnpm smoke:packed` | 414 members；packed behavior 136 passed / 0 failed |
| `pnpm auto-review:fork` / `pnpm smoke:auto-review` | fork 校验通过；web/headless × 开关四车道通过 |
| `pnpm test:coverage` | statements 72.02 / branches 66.74 / functions 75.07 / lines 76.15；五个分组达标 |
| `pnpm test:panel-browser` / `pnpm test:remote-tree-browser` | 3/3、2/2 通过 |
| `pnpm compat:check` | 29 本地 / 8 SSH / 14 Auto Review 与安装树一致 |
| 远端 CI（`develop@e06d73b6`） | **NOT_RUN**：workflow 不在 `develop` 触发，无同提交记录 |

### AS-IS 基线

- 代码基线：`develop@e06d73b64c748b963df9c5b0ee6b77f1ba9bd7cb`。
- AS-IS 收口提交：`2bca40ecc37eb48478d568f5e5027207caa7256f`。
- 产品定义：[product-definition.md](../requirements/product-definition.md)。
- 领域模型：[domain-model.md](../reference/domain-model.md)。
- 行为合同：[contracts/README.md](../contracts/README.md)（8 份，77 条 `INV-*`，61 verified / 16 partial）。
- 技术参考：[reference/README.md](../reference/README.md)。
- 兼容矩阵：[compatibility-matrix.md](../reference/compatibility-matrix.md)（29/8/14）。
- 验证证据：[verification-baseline.md](./2026-12-08-verification-baseline.md)、[阶段验收报告](./2026-12-08-rebaseline-closure-acceptance.md)与本报告。
- Legacy 处置：[legacy-disposition-inventory.md](./2026-12-08-legacy-disposition-inventory.md)、[historical-archive.md](../reference/historical-archive.md)。

## 限制与未验证项

- 远端 CI 没有 `develop@e06d73b6` 的同提交记录；本机全绿不等于 CI `gate` 通过。
- 未运行 Linux（bwrap/Landlock）、Windows（ACL/WSL）、Electron/GUI、macOS/ARM64 完整 SSH 发起端矩阵、独立安装 OS 进程、live SSH/SFTP 或 Desktop 原生另存为。
- 16 条合同不变量仍为 `partial`；本报告不把它们升级为 `verified`。
- F-11 是已接受的 Low 例外；legacy 文件未迁移。
- 四组已关闭 legacy 计划的正文保留原路径；正文内状态可能早于关闭记录，需按计划索引与关闭报告阅读。
- ADR-0029 的正文历史语句未被改写；接受范围由 ADR 前置说明、合同与 Register 共同限定。

## 后续事项

### 16 条 partial 合同

| 合同不变量 | 仍缺的证据 |
| --- | --- |
| INV-CTX-009 | LSP 路由使用真实 provider，但语言服务器是测试夹具，不是生产实现 |
| INV-FILES-003 | 远端浏览双准入与有界列举依赖真实 SSH 路径 |
| INV-FILES-007 | 下载独立断言与不可逆移交依赖真实 SSH 与宿主原生保存对话框 |
| INV-LOCAL-004 | 方言授权一致性仅在本机 macOS Seatbelt 执行；Windows/Linux 内核 lane 未运行 |
| INV-LOCAL-006 | Full-access 拒写与提权边界缺 Windows/Linux 平台矩阵 |
| INV-LOCAL-009 | 单 owner 写介质与 follower 准入的 Windows lease/authority lane 未运行 |
| INV-OPS-003 | OPS deny/失权与 Full-access 保护依赖 OPS 宿主、真实 Worker/内核与 Windows 准备 |
| INV-OPS-005 | scope-owned guard 的 OPS 组合与 live 平台未覆盖 |
| INV-OPS-008 | 保守子集与延期项依赖具体 OPS 宿主版本 |
| INV-REMOTE-005 | 逐操作准入与撤权/失联/超时依赖真实 SSH |
| INV-REMOTE-006 | 复制无覆盖发布与逐字节核验依赖真实 SFTP |
| INV-REMOTE-007 | 命令只在最终准入连接上 spawn 的 live 路径未覆盖 |
| INV-REMOTE-009 | Windows B/C 独立证明缺 Windows/WSL 实机矩阵 |
| INV-REMOTE-011 | 主机密钥扫描缺 Windows 发起端真实环境证据 |
| INV-REG-007 | 单 owner/follower 逐操作准入的跨进程 e2e 依赖平台与运行环境 |
| INV-WORKTREE-006 | 访问级别、workspace 级登记与主 checkout 范围缺 Windows/其他平台 lane |

### 技术债

- 两个源码级运行时环：`ssh-panel → wizard/add-binding → add-connection → add-remote → ssh-panel`；`windows-openssh-runtime ↔ windows-credentials`。
- `loadDeploymentManifest` 没有字节上限。
- `single` JSON backend 无法 backup-and-skip。
- 面板响应只做格式校验，缺少更深的 schema/语义校验。
- Windows CI 依赖仓库变量 `DSH_WINDOWS_CI`；未无条件覆盖 Windows。
- 真实 TUI/报告环境长跑（共享 Registry soak）仍 deferred。
- `Folder.tsx` 等浏览器专属文件不在 Node 覆盖率内；panel-browser 目前只覆盖单个面板文件。

### 平台缺口

- Linux：本机无 bwrap/Landlock；依赖 CI 的 ubuntu-22.04/latest lane。
- Windows：ACL/WSL 实机、Windows 远端目标与 Windows→macOS 目标未覆盖；Windows 远端目标不支持。
- Electron/GUI：未运行。
- macOS/ARM64：完整 SSH 发起端矩阵未运行。
- Desktop 原生保存对话框：未实测。
- 独立 OS 进程入口与 Auto Review entry：不进入 Node 覆盖率。

### 待重新评估 ADR

- ADR-0029：OPS 接受范围为默认关闭、实验性；若 OPS 宿主或合同变化，需重新评估范围与历史状态表述。
- ADR-0039：Worktree 核心决策依赖多份附录；下一次 Worktree 语义变更前需连同附录复核。
- ADR-0043 / ADR-0044：接近 24 KiB 上限；任何新增内容必须先迁移到附录或改写，不能提高 schema 上限。
- ADR-0017 / ADR-0056：核心决策与附录的分工已收口；下一次修订应继续把可执行约束留在核心。

### Worktree 策略候选

以下均为候选，不是当前承诺或已接受决策：

- Worktree 身份：canonical 目录/持久实体（身份 B）与会话作用域（身份 C）之间的取舍。
- 发现/触发/观察模型：当前为会话激活时一次 passive 检查；是否引入 watcher、定时刷新或显式刷新需要单独决策。
- 清理所有权：sidecar 生命周期、缺失路径与同路径新目录的授权继承风险。
- 跨平台：Windows/其他平台的 Worktree 发现、授权与清理 lane。
- 主 checkout 路径歧义：确认框披露与授权范围是否需要在领域模型中进一步统一。

### 其他 Target Architecture 输入

- Workspace 身份 B/C 与统一本地/远端根模型。
- Registry 新存储与 `backup-and-skip` 能力。
- SSH 稳定化（RM-0005）与原生透明远端执行（G6/RM-0008）。
- SDK 与上游通用 Filesystem Scope seam（RM-0012）。
- 16 条 partial 合同、平台缺口与上述技术债的关闭顺序。

### Target Architecture Design 准入

1. 目标架构讨论不得把 16 条 `partial`、平台 `NOT_RUN` 或历史绿测当成当前运行时通过。
2. 不得静默改变授权、安全边界、默认关闭状态或精确支持矩阵；涉及这些内容的提案走 ADR 与维护者对齐。
3. 以本报告的 AS-IS 基线、合同与验证证据为输入；新设计先形成候选，不直接改写当前 owner。
4. 本报告不授权 commit、push、tag、release 或启动 Target Architecture Design；提交与下一阶段由维护者单独授权。
