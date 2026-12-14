---
schema: 1
id: index-docs-decisions
type: index
status: current
lang: zh
date: 2026-12-13
---

# 决策记录（Architecture Decision Records）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存架构与工程决策的历史记录：背景、决策、备选方案与后果。ADR 记录“为什么这样选”，不描述当前实现的完整结构；当前行为以需求、架构与合同为准。已接受的 ADR 正文是历史记录，不因代码演进被改写；后续变化用 `amends` / `supersedes` 表达。

本页同时是按领域组织的 Decision Register：它只做导航与关系索引，状态与关系以各 ADR frontmatter 为准，不复制决策正文。

## 文档索引

### 授权、根与 Registry

| ADR | 状态 | 关系 | 决策 |
| --- | --- | --- | --- |
| [ADR-0001](./ADR-0001-provider-replacement-scope.md) | accepted | amended_by 0017,0058 | 只替换 `fs-sandbox` 与 `sandbox` 两个 provider 行，bash/PTY 经 `ctx.sandbox` 取根 |
| [ADR-0002](./ADR-0002-upstream-coupling-policy.md) | accepted | amended_by 0009,0064 | 只允许包入口导入、精确 pin 与升级 smoke；拒绝深导入与范围承诺 |
| [ADR-0004](./ADR-0004-root-registry-persistence-and-validation.md) | accepted | amended_by 0014,0027,0028,0060,0061 | Root 注册表的持久化形态、校验语义与 mutation 前重新分类 |
| [ADR-0007](./ADR-0007-registry-authority-lease.md) | accepted | amended_by 0025,0028,0061 | 跨进程 Registry Authority Lease：唯一存储管理者、内核 lease、拆除顺序 |
| [ADR-0008](./ADR-0008-panel-session-derived-authority.md) | accepted | amends 0005 | Panel RPC 的主根由 live host session 推导，不接受客户端指名 |
| [ADR-0012](./ADR-0012-session-origin-and-effective-cwd.md) | accepted | amended_by 0017 | Session 原始项目与当前执行目录分离 |
| [ADR-0013](./ADR-0013-per-root-and-per-tool-access.md) | accepted | amended_by 0017,0036,0059 | Per-Root 访问级别与 Per-Tool 写权限封顶 |
| [ADR-0014](./ADR-0014-root-limit-and-provider-conflict.md) | accepted | amends 0004; amended_by 0027,0058,0065 | 附加根数量上限、provider 品牌门禁与冲突 fail-closed |
| [ADR-0017](./ADR-0017-three-state-root-access-and-sandbox-modes.md) | accepted | amends 0001,0003,0012,0013; amended_by 0027,0036,0059 | 三态根权限与跨 SandboxMode 执行一致性 |
| [ADR-0024](./ADR-0024-registry-operation-admission.md) | accepted | amended_by 0025,0035,0061,0062 | Registry 操作准入与撤权顺序 |
| [ADR-0025](./ADR-0025-shared-registry-authority.md) | accepted | amends 0007,0024; amended_by 0026,0035,0061 | 多 Host 共享 Registry 权威服务 |
| [ADR-0026](./ADR-0026-registry-background-recovery.md) | accepted | amends 0025 | Registry 权威后台恢复与故障诊断 |
| [ADR-0027](./ADR-0027-revive-target-and-protected-paths.md) | accepted | amends 0004,0014,0017; amended_by 0028 | revive 不改变授权目标；受保护目录登记边界 |
| [ADR-0028](./ADR-0028-upstream-primary-identity-and-shared-only-registry.md) | accepted | amends 0004,0007,0027; amended_by 0060 | 主根身份以上游拼写为准；Registry 只保留共享模式 |
| [ADR-0035](./ADR-0035-unadmitted-confined-spawn.md) | accepted | amends 0024,0025 | 准入外受限 spawn 的铸造台账与外部服务准入 |
| [ADR-0036](./ADR-0036-approved-escalation-override.md) | accepted | amends 0013,0017 | 已批准的一次性 Full-access 提权覆盖只读根与 per-tool 封顶 |

### 兼容性与适配

| ADR | 状态 | 关系 | 决策 |
| --- | --- | --- | --- |
| [ADR-0003](./ADR-0003-dialect-grant-widening.md) | accepted | amended_by 0017 | 方言 grant 用观测克隆、结构识别、识别失败即抛错 |
| [ADR-0009](./ADR-0009-dsh-compat-contract.md) | accepted | amends 0002; amended_by 0064 | DSH 兼容性从文档约定变成代码契约：精确 allowlist、启动门禁、`src/compat/` 适配层 |

### Agent 上下文

| ADR | 状态 | 关系 | 决策 |
| --- | --- | --- | --- |
| [ADR-0010](./ADR-0010-additional-root-instruction-scope.md) | accepted | none | 附加根指令以 user message 注入，顶层与 nested 分期，共享预算，显式撤销 |
| [ADR-0011](./ADR-0011-multi-root-workspace-consumers.md) | accepted | amended_by 0015,0016 | LSP、Windows ACL 与文件树共享多根 scope |
| [ADR-0023](./ADR-0023-multi-root-skill-discovery-and-invocation.md) | accepted | none | 附加根 Skill 发现、命名空间与按需调用 |

### Files 与客户端 UI

| ADR | 状态 | 关系 | 决策 |
| --- | --- | --- | --- |
| [ADR-0005](./ADR-0005-out-of-tree-client-transport.md) | accepted | amended_by 0006,0008,0063 | 出树 client 半部的通道与落点：Connection RPC + `sidebar.footer.action` |
| [ADR-0006](./ADR-0006-client-ui-host-tokens.md) | accepted | amends 0005; amended_by 0044 | 客户端 UI 复刻宿主原生样式，使用宿主 token，零硬编码颜色 |
| [ADR-0015](./ADR-0015-files-tab-plugin-owned-browsing.md) | accepted | amends 0011; amended_by 0016 | Files 页签根选择器与插件自有 portal 渲染 |
| [ADR-0016](./ADR-0016-files-tab-native-tree-fork.md) | accepted | amends 0011,0015 | 附加根树逐字节复刻上游 Files 树 |
| [ADR-0037](./ADR-0037-conversation-hero-workspace-folders-entry.md) | accepted | none | 新会话 Hero 行的 Workspace Folders 入口 |
| [ADR-0038](./ADR-0038-workspace-menu-folders-dialog.md) | accepted | none | 工作区右键菜单复用 Workspace Folders 对话框 |
| [ADR-0041](./ADR-0041-additional-root-workspace-search.md) | accepted | amended_by 0043 | 附加根工作区搜索：插件通道端点与结构门控 |
| [ADR-0042](./ADR-0042-additional-root-row-context-menus.md) | accepted | none | 附加根 Files 行右键菜单与 viewer 置灰 |
| [ADR-0043](./ADR-0043-additional-root-preview-navigator-search.md) | accepted | amends 0041 | 附加根文件预览导航树的工作区搜索 |
| [ADR-0044](./ADR-0044-sidebar-footer-row-alignment-and-coexistence.md) | accepted | amends 0006 | 侧栏 footer 入口的宿主行几何对齐与槽位共存 |
| [ADR-0046](./ADR-0046-files-header-rootswitch-shrink-priority.md) | accepted | none | Files 页头 RootSwitcher 的窄宽让位优先级 |
| [ADR-0050](./ADR-0050-add-affordance-and-wizard-kit.md) | accepted | none | 工作区面板「添加」收口为单一按钮，以向导套件承载远端登记 |

### Worktree

| ADR | 状态 | 关系 | 决策 |
| --- | --- | --- | --- |
| [ADR-0039](./ADR-0039-worktree-aware-root-suggestions.md) | accepted | amended_by 0045 | Worktree 感知的附加根建议、Git 元数据授权与删除生命周期 |
| [ADR-0045](./ADR-0045-worktree-cleanup-panel-ui.md) | accepted | amends 0039 | Workspace Folders 面板的 Worktree 清理 UI 与失效行收敛 |

### SSH 与远端

| ADR | 状态 | 关系 | 决策 |
| --- | --- | --- | --- |
| [ADR-0030](./ADR-0030-environment-and-root-identity.md) | accepted | none | 一个 Session 内的本地根与远端根 |
| [ADR-0031](./ADR-0031-filesystem-routing.md) | accepted | none | 单一文件系统入口与环境内分派 |
| [ADR-0032](./ADR-0032-upstream-ssh-backend.md) | accepted | none | 将 DSH 官方 SSH 组合用作每个 POSIX 环境的后端 |
| [ADR-0033](./ADR-0033-remote-command-and-sandbox.md) | accepted | none | 显式选择远端构建环境及可承诺的隔离范围 |
| [ADR-0034](./ADR-0034-binary-transfer.md) | accepted | none | 源码和二进制产物的跨环境复制 |
| [ADR-0048](./ADR-0048-credential-broker.md) | accepted | none | 以独立 OS 账户托管 SSH 连接的本机凭据代理 |
| [ADR-0049](./ADR-0049-ssh-custody-modes.md) | accepted | none | SSH 远端环境的三档凭据托管模式 |
| [ADR-0051](./ADR-0051-ssh-stream-psk-boringssl-fallback.md) | accepted | none | SSH 转发流的 BoringSSL PSK 套件回退 |
| [ADR-0052](./ADR-0052-provider-file-browsing.md) | accepted | amended_by 0054 | 按 Provider 分派的文件树浏览 |
| [ADR-0053](./ADR-0053-provider-remote-file-preview.md) | accepted | amended_by 0054 | 按 Provider 分派的远端文件预览 |
| [ADR-0054](./ADR-0054-remote-file-browsing-parity.md) | accepted | amends 0052, 0053 | SSH 远端 Files 浏览功能对齐 |
| [ADR-0055](./ADR-0055-merged-workspace-file-opt-ins.md) | accepted | none | SSH 绑定把四项 stable-path 断言合并为「工作区文件功能」开关 |
| [ADR-0056](./ADR-0056-windows-ssh-initiator.md) | accepted | none | 原生 Windows Host 的 SSH 发起端 |

### Auto Review

| ADR | 状态 | 关系 | 决策 |
| --- | --- | --- | --- |
| [ADR-0021](./ADR-0021-auto-review-context-companion.md) | accepted | amended_by 0022,0040 | 可选 Auto Review fork 与当前多根上下文 |
| [ADR-0022](./ADR-0022-auto-review-loader-entry.md) | accepted | amends 0021; amended_by 0040 | 主包内可选 Auto Review loader entry |
| [ADR-0040](./ADR-0040-auto-review-multi-baseline.md) | accepted | amends 0021,0022 | Auto Review 多基线支持合同 |

### OPS

| ADR | 状态 | 关系 | 决策 |
| --- | --- | --- | --- |
| [ADR-0029](./ADR-0029-ops-file-authorization-and-activity-adapter.md) | accepted | none | OPS 文件写入兜底、统一授权桥与附属根文件活动适配；默认关闭、版本范围受限 |

### 平台与 Windows 安全

| ADR | 状态 | 关系 | 决策 |
| --- | --- | --- | --- |
| [ADR-0018](./ADR-0018-windows-ambient-write-denial.md) | rejected | none | Windows Full-access 的局部写拒绝（原生回归证伪） |
| [ADR-0019](./ADR-0019-windows-token-attributes-and-conditional-acls.md) | superseded | superseded_by 0020 | Windows token 安全属性与条件 deny ACL（未兑现拒写） |
| [ADR-0020](./ADR-0020-windows-normal-deny-groups.md) | accepted | supersedes 0019 | Windows 普通 deny-only 组与局部拒写 |

### 阶段 5E 范围与合同裁决

- [ADR-0083 本 Host 保护的生效、退役与强制撤除](./ADR-0083-protection-lifecycle.md) (accepted)
- [ADR-0082 普通文件按路径授权与合理重验](./ADR-0082-path-based-file-authorization.md) (accepted)
- [ADR-0081 按操作准入撤权与原生能力边界](./ADR-0081-admission-based-revocation.md) (accepted)
- [ADR-0080 普通整文件覆盖的目录项授权等价](./ADR-0080-equivalent-file-entry-replacement.md)（由 0082 替代）
- [ADR-0079 按能力分期并保留 Native 附加写](./ADR-0079-phased-execution-and-native-grants.md)（accepted）
- [ADR-0078 每个 Store 的单步执行保留权](./ADR-0078-locked-execution-reservation.md) (superseded by 0081)
- [ADR-0077 失权、会话切换与普通文件冲突边界](./ADR-0077-local-execution-boundaries.md)（accepted，amends 0076）
- [ADR-0076 相对于宿主权限的插件安全责任](./ADR-0076-host-relative-security.md)（accepted，amends 0065、0066、0068、0069、0070、0072）

### 阶段 5D 目标架构（2026-12-12）

ADR-0057–0075（19 accepted）的领域映射、状态与历史关系由 [Stage 5D 决策地图](../plans/active/2026-12-12-stage-5d-architecture-decision-closure.md) 拥有；本页不重复。

**追溯接受范围（2026-12-08）。** ADR-0048、ADR-0052–0056 按实现与发布证据追溯接受，不改正文。范围以各 ADR 状态说明为准：ADR-0048 公开构建只提供个人托管，团队/hardened/broker 档位停用且不随包发布；ADR-0052–0055 随 `v0.1.25` 发版，ADR-0054 的 Desktop 原生另存为未实测；ADR-0056 随 `v0.1.26` 发版，仍实验性、默认关闭，平台矩阵 `NOT_RUN`。ADR-0029 的接受限默认关闭、显式启用的实验性兜底与 Phase A live；正文早期“保持未接受”是 Proposed 期历史，不改变 2026-11-05 的限定接受。

## 维护规则

- 新决策使用 schema v1 与 `.agent/templates/adr.md`，一个决策一个文件。
- 实施细节链接到计划、架构或合同。状态与关系以 ADR 元数据为准。
- 追溯接受的状态说明保留原提案日期与实现或发布证据。
- 中文为准，ADR 不要求英文对。
- 修改后运行 `pnpm docs:check`。
