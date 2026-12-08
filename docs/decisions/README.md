---
schema: 1
id: index-docs-decisions
type: index
status: current
lang: zh
date: 2026-12-08
---

# 决策记录（Architecture Decision Records）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存架构与工程决策的历史记录：背景、决策、备选方案与后果。ADR 记录“为什么这样选”，不描述当前实现的完整结构；当前行为以需求、架构与合同为准。已接受的 ADR 正文是历史记录，不因代码演进被改写；后续变化用 `amends` / `supersedes` 表达。

## 文档索引

| ADR | 主题 |
| --- | --- |
| [ADR-0001](./ADR-0001-provider-replacement-scope.md) | 只替换 `fs-sandbox` 与 `sandbox` 两个 provider 行 |
| [ADR-0002](./ADR-0002-upstream-coupling-policy.md) | 上游耦合策略（入口导入、精确 pin、升级 smoke） |
| [ADR-0003](./ADR-0003-dialect-grant-widening.md) | 方言 grant 拼接策略（观测克隆、结构识别、失败即抛错） |
| [ADR-0004](./ADR-0004-root-registry-persistence-and-validation.md) | Root 注册表的持久化形态与校验语义 |
| [ADR-0005](./ADR-0005-out-of-tree-client-transport.md) | 出树 client 半部的通道与落点 |
| [ADR-0006](./ADR-0006-client-ui-host-tokens.md) | 客户端 UI 复刻宿主原生样式（宿主 token，插件零硬编码颜色） |
| [ADR-0007](./ADR-0007-registry-authority-lease.md) | 跨进程 Registry Authority Lease |
| [ADR-0008](./ADR-0008-panel-session-derived-authority.md) | Panel RPC 的主根由 host session 推导 |
| [ADR-0009](./ADR-0009-dsh-compat-contract.md) | DSH 兼容性从文档约定变成代码契约（显式 allowlist + 启动门禁 + 适配层） |
| [ADR-0010](./ADR-0010-additional-root-instruction-scope.md) | 附加根指令注入的范围与分期 |
| [ADR-0011](./ADR-0011-multi-root-workspace-consumers.md) | LSP、Windows ACL 与文件树共享多根 scope |
| [ADR-0012](./ADR-0012-session-origin-and-effective-cwd.md) | Session 原始项目与当前执行目录分离 |
| [ADR-0013](./ADR-0013-per-root-and-per-tool-access.md) | Per-Root 访问级别与 Per-Tool 写权限封顶 |
| [ADR-0014](./ADR-0014-root-limit-and-provider-conflict.md) | 附加根数量上限与 Provider 冲突检测 |
| [ADR-0015](./ADR-0015-files-tab-plugin-owned-browsing.md) | Files 页签根选择器与插件自有 portal 渲染 |
| [ADR-0016](./ADR-0016-files-tab-native-tree-fork.md) | 附加根树逐字节复刻上游 Files 树 |
| [ADR-0017](./ADR-0017-three-state-root-access-and-sandbox-modes.md) | 附加根三态权限与跨 SandboxMode 执行一致性（B9） |
| [ADR-0018](./ADR-0018-windows-ambient-write-denial.md) | Windows Full-access 的局部写拒绝（B9） |
| [ADR-0019](./ADR-0019-windows-token-attributes-and-conditional-acls.md) | Windows token 安全属性与条件 deny ACL（B9） |
| [ADR-0020](./ADR-0020-windows-normal-deny-groups.md) | Windows 普通 deny-only 组与局部拒写 |
| [ADR-0021](./ADR-0021-auto-review-context-companion.md) | 可选 Auto Review fork 与当前多根上下文 |
| [ADR-0022](./ADR-0022-auto-review-loader-entry.md) | 主包内可选 Auto Review loader entry |
| [ADR-0023](./ADR-0023-multi-root-skill-discovery-and-invocation.md) | 附加根 Skill 发现、命名空间与按需调用 |
| [ADR-0024](./ADR-0024-registry-operation-admission.md) | Registry 操作准入与撤权顺序 |
| [ADR-0025](./ADR-0025-shared-registry-authority.md) | 多 Host 共享 Registry 权威服务 |
| [ADR-0026](./ADR-0026-registry-background-recovery.md) | Registry 权威后台恢复与故障诊断 |
| [ADR-0027](./ADR-0027-revive-target-and-protected-paths.md) | revive 不改变授权目标与受保护目录登记边界 |
| [ADR-0028](./ADR-0028-upstream-primary-identity-and-shared-only-registry.md) | 主根身份以上游拼写为准，Registry 只保留共享模式 |
| [ADR-0029](./ADR-0029-ops-file-authorization-and-activity-adapter.md) | OPS 文件写入兜底、统一授权桥与附属根文件活动适配 |
| [ADR-0030](./ADR-0030-environment-and-root-identity.md) | 一个 Session 内的本地根与远端根 |
| [ADR-0031](./ADR-0031-filesystem-routing.md) | 单一文件系统入口与环境内分派 |
| [ADR-0032](./ADR-0032-upstream-ssh-backend.md) | 将 DSH 官方 SSH 组合用作每个 POSIX 环境的后端 |
| [ADR-0033](./ADR-0033-remote-command-and-sandbox.md) | 显式选择远端构建环境及可承诺的隔离范围 |
| [ADR-0034](./ADR-0034-binary-transfer.md) | 源码和二进制产物的跨环境复制 |
| [ADR-0035](./ADR-0035-unadmitted-confined-spawn.md) | 准入外受限 spawn——铸造台账与外部服务准入 |
| [ADR-0036](./ADR-0036-approved-escalation-override.md) | 已批准的一次性 Full-access 提权覆盖只读根与 per-tool 封顶 |
| [ADR-0037](./ADR-0037-conversation-hero-workspace-folders-entry.md) | 新会话 Hero 行的 Workspace Folders 入口 |
| [ADR-0038](./ADR-0038-workspace-menu-folders-dialog.md) | 工作区右键菜单复用 Workspace Folders 对话框 |
| [ADR-0039](./ADR-0039-worktree-aware-root-suggestions.md) | Worktree 感知的附加根建议、Git 元数据授权与删除生命周期 |
| [ADR-0040](./ADR-0040-auto-review-multi-baseline.md) | Auto Review 多基线支持合同 |
| [ADR-0041](./ADR-0041-additional-root-workspace-search.md) | 附加根工作区搜索：插件通道端点与结构门控 |
| [ADR-0042](./ADR-0042-additional-root-row-context-menus.md) | 附加根 Files 行右键菜单与 viewer 置灰 |
| [ADR-0043](./ADR-0043-additional-root-preview-navigator-search.md) | 附加根文件预览导航树的工作区搜索 |
| [ADR-0044](./ADR-0044-sidebar-footer-row-alignment-and-coexistence.md) | 侧栏 footer 入口的宿主行几何对齐与槽位共存 |
| [ADR-0045](./ADR-0045-worktree-cleanup-panel-ui.md) | Workspace Folders 面板的 Worktree 清理 UI 与失效行收敛 |
| [ADR-0046](./ADR-0046-files-header-rootswitch-shrink-priority.md) | Files 页头 RootSwitcher 的窄宽让位优先级 |
| [ADR-0048](./ADR-0048-credential-broker.md) | 以独立 OS 账户托管 SSH 连接的本机凭据代理 |
| [ADR-0049](./ADR-0049-ssh-custody-modes.md) | SSH 远端环境的三档凭据托管模式 |
| [ADR-0050](./ADR-0050-add-affordance-and-wizard-kit.md) | 工作区面板「添加」收口为单一按钮，并以向导设计套件承载远端登记 |
| [ADR-0051](./ADR-0051-ssh-stream-psk-boringssl-fallback.md) | SSH 转发流的 BoringSSL PSK 套件回退 |
| [ADR-0052](./ADR-0052-provider-file-browsing.md) | 按 Provider 分派的文件树浏览 |
| [ADR-0053](./ADR-0053-provider-remote-file-preview.md) | 按 Provider 分派的远端文件预览 |
| [ADR-0054](./ADR-0054-remote-file-browsing-parity.md) | SSH 远端 Files 浏览功能对齐 |
| [ADR-0055](./ADR-0055-merged-workspace-file-opt-ins.md) | SSH 绑定把四项 stable-path 断言合并为一个「工作区文件功能」开关 |
| [ADR-0056](./ADR-0056-windows-ssh-initiator.md) | 原生 Windows Host 的 SSH 发起端 |

状态与取代关系以各 ADR 正文的 Status 节为准；编号缺口表示该编号未被使用，不复用。历史计划、评审与大体积证据中的决策讨论保留原样，不迁入 ADR 正文。

## 维护规则

- 新决策使用 `.agent/templates/adr.md`，遵循 schema v1；已接受 ADR 不改正文，用 `amends` / `superseded_by` 建立关系。
- 一个决策一个文件；ADR 不承担当前实现说明，实施细节链接到计划、架构或合同。
- 中文是 canonical；ADR 不要求英文对。
- 修改后运行 `pnpm docs:check`。
