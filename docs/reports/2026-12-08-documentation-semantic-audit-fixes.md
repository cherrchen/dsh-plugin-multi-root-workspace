---
schema: 1
id: report-2026-12-08-documentation-semantic-audit-fixes
type: report
status: recorded
lang: zh
date: 2026-12-08
baseline: b02b81e82b2b64b65c0a1f4140334a301f0de26b
result: pass-with-limitations
---

# 文档语义审计整改记录

## 范围与结论

针对 `docs/reviews/2026-12-08-documentation-semantic-audit.md` 的 48 项差异（高 17、中 30、低 1）逐项核实并修订新 owner 文档。旧需求/旧架构/旧开发工作流/旧 SSH 指南按 RB-008 保持为 legacy 审计基线，未编辑正文。

结论：48 项均已在新文档中修订；`pnpm docs:check` 通过。未运行代码/平台/live SSH 验收，因此本报告是文档整改记录，不是运行时验收。

## 验证环境

- 基线：`b02b81e82b2b64b65c0a1f4140334a301f0de26b`。
- 审计报告：`docs/reviews/2026-12-08-documentation-semantic-audit.md`（result: fail）。
- 文档门禁：`pnpm docs:check`（78 份 v2 checked，176 份 legacy skipped）。
- 核实依据：`src/roots.ts`、`src/scope.ts`、`src/compat/session-directory.ts`、`src/workspace-files.ts`、`src/files-search.ts`、`src/review-context.ts`、`src/instructions.ts`、`src/skills/catalog.ts`、`src/remote/*`、`src/client/files-tree/*`、`package.json`。

## 结果与证据

### 高严重度（17）

| ID | 修订落点 |
| --- | --- |
| AUD-001 | `contracts/local-authorization.md` INV-LOCAL-001、`contracts/root-registry.md` INV-REG-004：三 grant 字段与恰好一个有效 |
| AUD-002 | `requirements/local-workspace.md`、`requirements/product-definition.md` PRD-001、`architecture/local-workspace.md`：origin 与 effective cwd 分列 |
| AUD-003 | `contracts/local-authorization.md` INV-LOCAL-002/005/006：一次性提权的 allowed-once、reason、callId、standing mode 与 dispatch 生命周期 |
| AUD-004 | 同上 INV-LOCAL-001/拒绝表：membership-conflict、存量 protected-path、primary-overlap 的 deny-only |
| AUD-005 | 同上 INV-LOCAL-001：存量 grant 与当前 canonical 主根重叠时保留拒写 |
| AUD-006 | `architecture/local-workspace.md`：补 `multi-root-process-fence` 组件与职责 |
| AUD-013 | `contracts/agent-context.md` INV-CTX-002：零根仅健康时静默，失权/protected home 仍提示 |
| AUD-014 | 同上 INV-CTX-001、`requirements/local-workspace.md` FR-LOCAL-007：模式/capped tools/平台/Full-access 陈述 |
| AUD-016 | `guide/user/auto-review.md` 及英文对：reviewer 独立收集指令链、不写主 Agent delivery |
| AUD-018 | `contracts/files-browsing.md` INV-FILES-011：本地 withheld 读取/list/changes/search 边界 |
| AUD-029 | `contracts/remote-environments.md` INV-REMOTE-002、`architecture/remote-environments.md`、`requirements/remote-environments.md`：凭据与业务输出分开 |
| AUD-030 | `troubleshooting/registry-owned-by-another-process.md`：正常 follower 路径与失败诊断重写 |
| AUD-031 | `guide/user/access-levels.md` 及英文对：`$DSH_HOME` 保护不依赖提权 |
| AUD-032 | 同上与 `guide/installation.md`：Windows broker/Store-MSIX、Linux bwrap 前提 |
| AUD-033 | `requirements/remote-environments.md` FR-REMOTE-012、`contracts/remote-environments.md` INV-REMOTE-009、`architecture/remote-environments.md`、SSH 概览：两阶段切换 |
| AUD-034 | `requirements/remote-environments.md` FR-REMOTE-004、`architecture/remote-environments.md`：普通登记验证与 Files 断言分开 |
| AUD-035 | `guide/installation.md` 及英文对：本地 29 版与 SSH 8 版子集、四包、默认关闭 |

### 中严重度（30）

| ID | 修订落点 |
| --- | --- |
| AUD-007 | `architecture/registry-authority-service.md`：mint 台账形态、cap、戳记、过期帧、ambient/OPS 排除 |
| AUD-008 | `contracts/root-registry.md` INV-REG-003：canonical-key 迁移与空记录标记 |
| AUD-009 | `architecture/registry-authority-service.md`：hello 的 `promptsRoot` 协商与旧 peer 降级 |
| AUD-010 | `roadmap/current.md`：补 Registry observer、TOCTOU、SDK/Scope Seam 方向 |
| AUD-011 | `requirements/product-definition.md` PRD-009、`requirements/local-workspace.md` FR-LOCAL-013：主 checkout A 与限制 |
| AUD-012 | `requirements/local-workspace.md` FR-LOCAL-002：`isolate-profiles` 仅命令 |
| AUD-015 | `contracts/agent-context.md`、`architecture/agent-context.md`、Skills 指南：跨根同名/native ID/alias 四情形 |
| AUD-017 | `guide/user/auto-review.md`、`requirements/local-workspace.md` FR-LOCAL-014：关闭后的官方 owner 与 Session 迁移 |
| AUD-019 | `contracts/files-browsing.md` INV-FILES-002：本地地址、菜单 target、Viewer candidates |
| AUD-020 | `architecture/file-browsing-providers.md`：本地 search 端点、rootId、状态归属 |
| AUD-021 | `guide/user/ui-entries.md`：预览 Folder 自动定位所属根 |
| AUD-022 | `architecture/file-browsing-providers.md`：Cmd+P、刷新快捷键与第三方接管 Toast |
| AUD-023 | `guide/user/ssh-remote-files.md`：旧绑定回填与重新保存 |
| AUD-024 | 同上与 Files 架构：断言保护对象映射/祖先/挂载/链接，SFTP v3 无 ABA |
| AUD-025 | `contracts/files-browsing.md` INV-FILES-008、SSH Files 指南：侧栏/浮窗入口 |
| AUD-026 | 合同 INV-FILES-006、SSH Files 指南：incomplete 含不可读子树/漂移 |
| AUD-027 | SSH Files 指南：Desktop/Web 标签、目录行、移交与落盘限定 |
| AUD-028 | `contracts/files-browsing.md` 验证映射：修正 test 路径 |
| AUD-036 | SSH 概览：Windows 在线/离线管理与 Settings/Panel 分工 |
| AUD-037 | SSH 概览：Windows 个人存储首次初始化与 legacy 迁移 |
| AUD-038 | SSH 概览：四种依赖结果与重启接缝 |
| AUD-039 | SSH 概览：旧 team/broker 配置停用与迁移 |
| AUD-040 | SSH 概览：Helper 远端前提 |
| AUD-041 | `guide/installation.md`：Desktop 立即启用/冷启动/热启用冲突 |
| AUD-042 | 同上：源码安装 `CI=true`/build/`pnpm dsh` |
| AUD-043 | `guide/user/workspace-command.md`：INCOMPLETE 结论无效 |
| AUD-044 | 同上：redirected 仅恢复原 canonical 目标，改目标需 remove+add |
| AUD-045 | `development/build-test-release.md`：`verify:all` 含 Auto Review 门禁 |
| AUD-046 | `guide/README.md`：OPS 范围与无限期延后清单入口 |
| AUD-048 | 本报告与计划：统一 78/176 计数，修正不存在的 owner 路径 |

### 低严重度（1）

| ID | 修订落点 |
| --- | --- |
| AUD-047 | `guide/user/worktree-suggestions.md`：专用清理仅限 B 类受跟踪根 |

### 复核补正（2026-12-08）

第二轮复核发现 6 项部分完成与两项清理问题，已补正：

| 项目 | 补正 |
| --- | --- |
| AUD-033 | 拒绝表拆成“未确认切换失败”与“确认切换后证明失败”两行，与正文两阶段语义一致 |
| AUD-013 | INV-CTX-002 明确 authority 提示只在非 `read-only` 产生，home 提示只在 Full-access 产生 |
| AUD-027 | 下载故障排查改为“不产出已核验本地文件；已移交字节不可召回；Web 开始下载不等于落盘” |
| AUD-020 | Files 架构补本地 `search` 面板端点、Registry `rootId`、Session 派生主根、Registry 刷新、有序准入与 `(tab,root)`/`(pane,root)` 状态归属 |
| AUD-044 | 命令正文改为只有恢复原 canonical 目标才自动恢复；改目标必须先 remove 再 add |
| AUD-041 | 安装指南补 Web/CLI 安装或启用后必须重启 DSH 进程，刷新浏览器不够 |
| 清理 | Files 合同与 SSH 故障排查改为链接新的 SSH 概览/Files 指南；英文 Files 指南移除旧 SSH 指南的功能性链接；旧文仅保留为显式审计基线 |
| 计数 | 计划与报告统一为 78 checked / 176 legacy skipped；AUD-048 行同步 |

## 限制与未验证项

- 只做了文档修订与静态核实；未运行 `pnpm test`、smoke、live SSH、Windows/WSL 或浏览器验收。
- 旧文档按 RB-008 不改写；如需对比，使用 `docs/reviews/2026-12-08-documentation-semantic-audit.md` 与本文映射。
- 英文对已同步本轮涉及的行为差异，但未做全库语言学审校。
- 本报告不授权删除、提交、打 tag 或冻结基线。

## 后续事项

1. 外部审计按本映射复核 48 项。
2. 若有新差异，继续修订新 owner；旧文保持审计基线。
3. 需要运行时证据的项另行运行对应测试与平台矩阵。
