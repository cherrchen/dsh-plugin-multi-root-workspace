---
schema: 1
id: req-product-definition
type: requirement
status: current
lang: zh
date: 2026-12-08
---

# 产品定义：DSH Multi-root Workspace

## 目标与范围

DSH 默认把一个工作区视为一个 canonical 目录，沙箱的读写范围也只覆盖这个目录。本产品把工作区语义扩展为“一个 Primary Root（Session origin，取 `session.header.cwd` 的原始拼写；不是 profile 的 `workspace.path`）+ N 个 Additional Roots”，让同一个 Session 能在由多个独立 Git 仓库组成的项目上工作，而不必反复切换会话或复制文件。身份与成员归属的完整定义见[领域模型](../reference/domain-model.md)与[本地授权合同](../contracts/local-authorization.md) INV-LOCAL-011，本页不复述实现判据。

产品是 out-of-tree 的 DSH 插件 bundle，通过 `dsh plugin add` 或 profile patch 组合安装；不修改上游仓库的任何包。安装后，Agent 继续使用 DSH 原生工具（`read` / `write` / `edit` / `bash` / PTY / LSP 等），插件只回答“哪些目录属于当前 Workspace”，并让文件系统 fence 与内核沙箱按同一份授权执行。

目标用户：

- 主要用户：在 DSH 中处理跨多个本地 Git 仓库的项目的开发者。典型场景是一个应用仓库加一个库仓库、一个服务仓库加一个部署仓库，或同一仓库的多个 worktree。
- 次要用户：需要把远端构建机或测试设备纳入同一会话的高级用户。该能力当前是可选、实验性、默认关闭的 SSH 远端环境，见下方能力分层。

平台范围：macOS（Seatbelt）、Linux（bwrap / Landlock）与 Windows（root-set ACL runner）上的本地发起端。Windows 作为远端目标不受支持；SSH 的 Windows 发起端按实验性能力单独计量。

交付形态：npm 包、GitHub 源、tarball 与本地源码四种安装来源；CLI profile 与 Web / Desktop 的图形界面插件管理均可安装。产品不要求用户具备本地 Node 工具链，只有从源码安装或参与开发时才需要。

能力分层（本产品只有一个产品域，核心承诺与可选能力分层表述）：

| 能力 | 当前状态 | 产品承诺 |
| --- | --- | --- |
| 本地多根工作区（根管理、统一授权、拓扑认知、附加根指令、LSP、Files 浏览、Skills、多 Host 共享 Registry） | 稳定 | 核心承诺；随精确支持矩阵内的宿主提供 |
| Worktree 附加根建议与主 checkout 授权 | 实验性、默认关闭 | 可选能力；不自动增删根 |
| Auto Review 多根上下文 | 实验性、默认关闭 | 可选能力；仅随提供该集成的 DSH 发布生效 |
| OPS 兼容模式 | 实验性、默认关闭、保守子集 | 可选能力；不声明完整 OPS 兼容 |
| SSH 远端环境（个人模式、远端 Files 浏览/预览/下载/搜索） | 实验性、默认关闭 | 可选能力；目标形态是未来稳定发布，但时间、范围与验收门槛未定，当前不构成稳定承诺 |

该分层是产品边界，不是版本号承诺。任何能力是否在某个 DSH 宿主上可用，仍以精确支持矩阵与实际启用状态为准。

## 功能需求

| ID | 需求 | 当前承载 | 合同 / 证据 |
| --- | --- | --- | --- |
| PRD-001 | 工作区模型：Primary Root 身份取 Session origin（`session.header.cwd` 的原始拼写），不是 profile 的 `workspace.path`；没有 live Session/origin 时按上游 policy root 回退，这是兼容行为，不构成第二身份来源。有效工作目录可移动，但改 cwd 不改变 Registry 身份、授权集合与 transcript 显示。Workspace 不是独立持久实体：附加根成员按存储介质与 Primary Root 的词法拼写归属，同拼写在多 Session 与共用存储的 Host 间共享；同一目录的不同拼写（如符号链接与实际路径）视为不同 Workspace；主根改名或换链不会把记录迁移到新拼写。 | 本地多根核心 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-001/011；[根注册表](../contracts/root-registry.md) INV-REG-003；[领域模型](../reference/domain-model.md) |
| PRD-002 | 根管理：用户可通过 `/workspace-folders` 命令与 Workspace Folders 面板登记、移除、查看、刷新、切换访问级别、编辑别名、逐根开关 Skills 与在文件管理器中显示附加根。 | 本地多根核心 | [根注册表](../contracts/root-registry.md) INV-REG-002/004/005/008 |
| PRD-003 | 授权一致：同一份解析结果同时约束进程内 fs fence 与内核沙箱（文件工具、bash、PTY、PTC 等）；附加根支持 `inherit` / `read-only` / `read-write` 三态，并可按工具封顶写权限。 | 本地多根核心 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-001–006 |
| PRD-004 | 模型认知：附加根拓扑经系统提示词快照进入模型；附加根自己的 `AGENTS.md` / `CLAUDE.md` 以 user 角色指令注入，顶层在第一步之前，子目录在本会话成功触碰之后。 | 本地多根核心 | [Agent 上下文](../contracts/agent-context.md) INV-CTX-001–007 |
| PRD-005 | Files 页签：用户可在主根与附加根之间切换，浏览目录、打开文件、在外部应用打开、使用行右键菜单、watch 自动刷新与工作区搜索；文件预览的目录导航定位到文件所在根。 | 本地多根核心 | [Files 浏览](../contracts/files-browsing.md) INV-FILES-001/002/011 |
| PRD-006 | 附加根 Skills：发现附加根中的 `.dsh/skills` 与 `.agents/skills`，以 `/alias-id:skill-name` 命名空间调用，并支持逐根开关与全局开关。 | 本地多根核心 | [Agent 上下文](../contracts/agent-context.md) INV-CTX-008 |
| PRD-007 | LSP：附加根内的文件路由到该仓库自己的 workspace root，保留相对路径的主根 cwd 语义。 | 本地多根核心 | [Agent 上下文](../contracts/agent-context.md) INV-CTX-009 |
| PRD-008 | 多 Host：同一存储上的多个 DSH Host 由唯一 Registry authority 管理存储，其他 Host 经内核认证的本地 IPC 逐操作准入；失权时安全退化。 | 本地多根核心 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-009；[根注册表](../contracts/root-registry.md) INV-REG-007 |
| PRD-009 | Worktree 建议：主根是 Git worktree 根时，发现同一仓库的其他 worktree 并提示用户确认登记；linked primary 处于 `workspace-write` 时，主 checkout 也可作为候选登记（源码树与共享 Git 元数据）。不自动添加或删除根。 | 可选，实验性 | [Worktree](../contracts/worktree.md) INV-WORKTREE-001–009 |
| PRD-010 | Auto Review 适配：启用后，自动审查可看到附加根的目录结构、访问级别与指令文件。 | 可选，实验性 | [Auto Review](../contracts/auto-review.md) INV-REVIEW-001–008 |
| PRD-011 | OPS 兼容：在显式启用且宿主版本允许时，把只读根、工具写上限与 Registry 失权边界适配到 OPS 执行、活动与 Review；关闭后恢复适配前行为。 | 可选，实验性 | [OPS 兼容](../contracts/ops-compatibility.md) INV-OPS-001–008 |
| PRD-012 | SSH 远端环境：用户可管理个人 SSH 连接与远端根绑定，经 Registry 准入调用 `remote_copy` / `remote_bash`；已登记的远端根可在 Files 页签中只读浏览、预览、下载与搜索（按绑定启用、默认关闭）。 | 可选，实验性 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-001–012；[Files 浏览](../contracts/files-browsing.md) INV-FILES-003–010 |

更细的行为合同、失败语义与版本差异不在此重复：它们分别由具体需求、架构、合同与参考文档拥有。

## 非功能需求

| ID | 需求 |
| --- | --- |
| NFR-001 | 安全由执行层保证：授权必须在 fs fence 与内核沙箱中真实生效，不能只靠提示词、UI 隐藏或模型自律。 |
| NFR-002 | 失败关闭：不支持的宿主、混装的核心包、缺失的 Registry authority、无法证明的边界与未知组合都必须拒绝扩大授权，而不是降级为更宽的权限。 |
| NFR-003 | 空根等同未装：安装但未登记附加根时，行为与未安装插件一致；兼容门禁拒绝时，组合退化为“未装插件”，不得产生死 profile。 |
| NFR-004 | 精确兼容：支持矩阵是精确版本 allowlist，不是 semver 范围；每个支持版本的接口差异集中在 `src/compat/`，并以结构探测而非版本字符串比较。 |
| NFR-005 | 有界资源：根数量、指令注入字节、搜索命中、远端传输与输出都有明确上限；超限拒绝或截断必须在文档与结果中可区分。 |
| NFR-006 | 可诊断：非法配置、provider 冲突、路径冲突、权限失配必须响亮失败，并给出可操作的原因；不得静默授予或静默忽略。 |
| NFR-007 | 最小侵入：不修改上游包，不 append 自有 session 事件类型，不改 `SandboxMode` 三值语义与 approval 流程。 |
| NFR-008 | 平台诚实：Windows partial enforcement、网络/设备路径限制、Landlock Full-access 对 bwrap 的依赖等边界必须如实披露，不把未验证组合记为完整支持。 |

## 约束与非目标

硬约束：

- 不修改上游仓库（deepseek-harness）的任何包，包括 `vendor/`、`apps/` 与 `scripts/`；全部产物是外部插件/bundle。
- 不通过 `danger-full-access`、纯提示词约束、DOM patch、虚拟 cwd 或 fork `dsh-workspace` 实现多根。
- 不实现任何 `workspace_read` / `workspace_write` / `workspace_edit` / `workspace_bash` / `workspace_exec` 工具；Agent 只使用 DSH 原生工具。
- 不 append 自有 session 事件类型；附加根授权按插件存储与原始主根拼写解析，canonical 路径只用于几何与执行判断。

明确非目标：

- 不把附加根实现为读隔离边界。只读根拒写，但读范围仍遵循 DSH 原生 fs 语义。
- 不承诺消除 `stat` 与内核执行之间的 TOCTOU 窗口；本产品保证“按当前可见的解析结果授权”，与 DSH 本地 path-based sandbox 保持同一 threat model。
- 不发布团队托管与 hardened broker 档位的产品承诺；当前只开放个人 SSH。团队与 hardened 设计保留在 ADR 中，但不属于本产品当前交付。
- 不支持 Windows 作为 SSH 远端目标；Windows 上的网络/设备路径（UNC、`\\?\`、`\\.\`、映射网络盘）不能成为附加根。
- 不自动添加、删除或清理用户的根或 worktree；worktree 清理必须由用户显式确认。
- 不在当前版本实现 `*.dsh-workspace.json` 工作区文件导入/导出；Registry 存储是唯一数据源。

## 验收标准

产品级验收以“可观察行为 + 实际执行的检查”为准；具体测试入口由合同与计划拥有。

| ID | 验收断言 | 证据状态 | 合同 / 证据 |
| --- | --- | --- | --- |
| AC-001 | 未安装插件，或安装但零附加根时，组合与行为与未安装一致；`dsh --dump-config` 只显示预期的行替换。 | 已验证（M1/M2 与既有冒烟） | [本地授权](../contracts/local-authorization.md) INV-LOCAL-003/008 |
| AC-002 | 登记附加根后，同一 Session 可通过原生 `read` / `write` / `edit` / `bash` 跨仓库读写；附加根外写入仍被拒绝。 | 已验证（M2/M3、`smoke:journey`） | [本地授权](../contracts/local-authorization.md) INV-LOCAL-002/004 |
| AC-003 | 文件工具与受限 shell 对同一附加根的写行为一致；只读根、工具封顶与 Full-access 边界按合同执行。 | 已验证（parity、工具与沙箱矩阵） | [本地授权](../contracts/local-authorization.md) INV-LOCAL-004–006 |
| AC-004 | 宿主版本不在 allowlist 或核心包混装时，安全相关行不启动，行为退化为未装插件，且不破坏 `ctx.fs` / `ctx.sandbox` / `permissionPresets`。 | 已验证（compat 门禁与回归） | [本地授权](../contracts/local-authorization.md) INV-LOCAL-008 |
| AC-005 | 可选与实验能力默认关闭；启用需要显式操作，关闭后停止新动作且不追溯抹除已投递内容。 | 已验证（设置默认值与开关测试） | [Worktree](../contracts/worktree.md) INV-WORKTREE-001；[Auto Review](../contracts/auto-review.md) INV-REVIEW-001；[OPS](../contracts/ops-compatibility.md) INV-OPS-001；[SSH 远端](../contracts/remote-environments.md) INV-REMOTE-001 |
| AC-006 | 文档中的稳定承诺、平台范围与实验性标签都能对应到代码、测试或已记录证据；未验证组合不记为完整支持。 | 持续维护（文档检查与人工复核） | 各合同验证映射；`pnpm docs:check` |
| AC-007 | 打包产物可安装并在受支持平台上启动；不包含对上游仓库的修改，也不静态导入可选 SSH 包。 | 已验证（`pack:check` / `smoke:packed`） | [本地授权](../contracts/local-authorization.md) INV-LOCAL-003/008；`pack:check` / `smoke:packed` |

验收不因“阶段完成”或“已发版”自动成立；运行时证据必须与所声明的平台、版本和组合一致。SSH 远端环境的未来稳定化需要另行满足既有关卡、评审与维护者签收，不能引用本产品定义作为已稳定化的证据。

## 相关文档

- [项目 README](../../README.md)：用户视角的产品简介、安装与使用入口。
- [版本变更记录](../../CHANGELOG.md)：每个发布版本的用户可见变更。
- [详细开发需求](./multi-root-workspace.md)：逐条需求、范围与已知限制的历史承载文档。
- [本地核心架构](../architecture/local-workspace.md)：provider 替换、scope 与消费方结构。
- [领域模型](../reference/domain-model.md)：Workspace、根、授权、Worktree 与环境的领域语义。
- [历史架构（审计基线）](../architecture/multi-root-workspace.md)：MVP 时代的详细设计，不再作为当前行为依据。
- [Files 浏览提供方架构](../architecture/file-browsing-providers.md)：本地与 SSH 远端文件浏览。
- [多 Host Registry 权威服务](../architecture/registry-authority-service.md)：共享存储与准入。
- [决策记录索引](../decisions/README.md)：产品边界背后的架构决策。
- [开发计划索引](../plans/README.md)：进行中与已完成的工作。
- [用户指南索引](../guide/README.md)：按功能的操作说明。
