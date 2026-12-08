---
schema: 1
id: req-local-workspace
type: requirement
status: current
lang: zh
date: 2026-12-08
---

# 需求：本地多根工作区

## 目标与范围

本需求定义本地多根工作区的用户可见能力与验收边界。产品身份与能力分层见[产品定义](./product-definition.md)；执行侧不变量见[本地授权合同](../contracts/local-authorization.md)与[根注册表合同](../contracts/root-registry.md)。

范围内的用户旅程：

- 用户在一个 Session 中登记另一个本地 Git 仓库，随后用原生 `read` / `write` / `edit` / `bash` 跨仓库工作。Session origin 固定在 `session.header.cwd`；有效工作目录（effective cwd）可以移动，但改 cwd 不改变身份与授权。
- 用户为附加根选择 `inherit` / `read-only` / `read-write`，并在会话模式变化时得到与之相符的写权限。
- 用户在 Files 页签切换主根与附加根，浏览、打开、搜索与预览附加根中的文件。
- 用户在附加根中放置 Skills 与 `AGENTS.md` / `CLAUDE.md`，让模型按命名空间调用技能并看到该根的指令。
- 多个 DSH Host 共用同一 `$DSH_HOME` 时，用户仍只看到一个权威的根登记，授权按当前状态逐操作生效。
- 可选实验能力（Worktree 建议、Auto Review、OPS）由用户显式开启；关闭时不影响本地多根核心。

范围外：SSH 远端环境（见远端需求）、安装与发布流程、开发工具链、UI 视觉规范的具体实现。

## 功能需求

| ID | 需求 | 验收要点 | 合同 / 证据 |
| --- | --- | --- | --- |
| FR-LOCAL-001 | 根登记：用户可通过 `/workspace-folders add`（及 `/add-dirs` 别名）或 Workspace Folders 面板登记附加根；无路径时打开宿主目录选择器。 | 登记后同一主根拼写的 Session（含共用存储的其他 Host）scope 包含该根；不同拼写是不同 Workspace；非法候选被明确拒绝 | [根注册表](../contracts/root-registry.md) INV-REG-001/004/005；[本地授权](../contracts/local-authorization.md) INV-LOCAL-011 |
| FR-LOCAL-002 | 根管理：`list`、`remove`、`access`、`alias`、`alias-id`、`reveal`、`skills` 与 `isolate-profiles` 按命令语义工作；面板覆盖根管理动作，但 `isolate-profiles` 是宿主侧维护命令，不在面板 RPC 集合中。 | 命令与面板的共享动作结果一致；刷新能发现目录消失并撤销授予 | [根注册表](../contracts/root-registry.md) INV-REG-002/008 |
| FR-LOCAL-003 | 三态访问：新登记默认 `inherit`；`read-only` 在任何会话模式下拒写；`read-write` 固定在只读会话中仍可写。降级永远允许，扩权要求根此刻可用。 | 三态矩阵与[本地授权合同](../contracts/local-authorization.md)一致 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-001/002 |
| FR-LOCAL-004 | 原生工具：不新增 `workspace_*` 工具；文件、bash、PTY、LSP 继续使用 DSH 原生工具与服务。 | 工具清单中不出现插件自有读写工具 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-003/004 |
| FR-LOCAL-005 | 统一授权：文件工具与受限进程对同一附加根使用同一份可写集合；`toolAccess` 可按工具封顶附加根写权限。 | fs 与内核 runner 的写/拒写结果一致 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-002/004/005 |
| FR-LOCAL-006 | 空根直通：安装但未登记附加根时，fs、sandbox、bash 与相关消费者行为与未安装插件一致。 | 差分 parity 与冒烟通过 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-003/008 |
| FR-LOCAL-007 | 模型拓扑：附加根拓扑经 `systemPrompt.context` 快照进入模型，授权变化时更新；声明 session origin 不变、改 cwd 不改变授权、访问级别、capped tools 与平台边界（含 Windows partial/读边界、Full-access 只读拒写与 protected home）。 | 请求体包含拓扑；快照可回放 | [Agent 上下文](../contracts/agent-context.md) INV-CTX-001 |
| FR-LOCAL-008 | 附加根指令：顶层 `AGENTS.md` / `CLAUDE.md` 在第一步前注入；本会话成功触碰的子目录指令在下一步前补投；根移除或文件消失时显式撤销/撤回。 | 零附加根零注入；预算共享；失败调用不触发 | [Agent 上下文](../contracts/agent-context.md) INV-CTX-003–007 |
| FR-LOCAL-009 | Files 浏览：Files 页签根选择器可切换主根与附加根；附加根树、打开文件、在应用中打开、行右键菜单、watch 刷新与工作区搜索按选中根工作。 | 切回主根恢复原生视图；旧宿主按能力降级 | [Files 浏览](../contracts/files-browsing.md) INV-FILES-001/002/011 |
| FR-LOCAL-010 | 附加根 Skills：发现 `.dsh/skills` 与 `.agents/skills`，以 `/alias-id:skill-name` 调用；逐根开关与全局开关生效。 | 主根 `/<skill>` 语义不受影响 | [Agent 上下文](../contracts/agent-context.md) INV-CTX-008 |
| FR-LOCAL-011 | LSP：附加根内文件路由到该仓库自己的 workspace root，保留相对路径的主根 cwd 语义。 | 跨根文件不会落到错误 workspace | [Agent 上下文](../contracts/agent-context.md) INV-CTX-009 |
| FR-LOCAL-012 | 多 Host：同一存储只有一个 Registry authority；follower 经内核认证 IPC 逐操作准入；失权时停止新附加授权并保留拒绝边界。 | 两 Host 不各自授予过期快照 | [根注册表](../contracts/root-registry.md) INV-REG-007；[本地授权](../contracts/local-authorization.md) INV-LOCAL-009 |
| FR-LOCAL-013 | Worktree 建议（可选，默认关闭）：主根是 Git worktree 根时提示同一仓库的其他 worktree；linked primary 处于 `workspace-write` 时，主 checkout 也可作为候选登记（授权源码树与共享 Git 元数据；默认 pool 因 `primary-overlap` 不出现 A）。不自动添加或删除根，清理须用户显式确认。 | 非 Git 根不动作；只读/Full-access 不提示主 checkout；关闭后停止提示 | [Worktree](../contracts/worktree.md) INV-WORKTREE-001–009 |
| FR-LOCAL-014 | Auto Review 适配（可选，默认关闭）：开启后审查上下文包含附加根结构、访问级别与指令；reviewer 独立收集指令链，不写主 Agent delivery 状态。关闭时仅在 bundle 仍被选择且原配置允许时恢复官方 owner；未选择/原 disabled 不自动启用。 | 仅随提供该集成的精确 DSH 发布生效；存活 Auto Session 按官方语义迁移 Full access | [Auto Review](../contracts/auto-review.md) INV-REVIEW-001–008 |
| FR-LOCAL-015 | OPS 兼容（可选，默认关闭）：显式开启且宿主版本允许时，适配只读根、工具上限与失权边界到 OPS 执行；关闭后恢复适配前行为。 | 不声明完整 OPS 兼容；保守拒绝可诊断 | [OPS 兼容](../contracts/ops-compatibility.md) INV-OPS-001–008 |
| FR-LOCAL-016 | 诊断：非法配置、provider 冲突、根冲突、权限失配与不支持宿主必须响亮失败并给出原因；面板与命令共享同一校验路径。 | 不静默授予、不静默忽略 | [本地授权](../contracts/local-authorization.md) 拒绝表；[根注册表](../contracts/root-registry.md) 拒绝表 |

## 非功能需求

| ID | 需求 | 合同 / 证据 |
| --- | --- | --- |
| NFR-LOCAL-001 | 安全执行：授权必须在 fs fence 与内核沙箱中真实生效；不得以提示词、UI 隐藏或模型自律替代。 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-002/004 |
| NFR-LOCAL-002 | 失败关闭：不支持宿主、混装核心包、外来 provider、失权 Registry 与无法证明的边界都不得扩大授权。 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-007–009；[根注册表](../contracts/root-registry.md) INV-REG-007 |
| NFR-LOCAL-003 | 兼容：精确版本 allowlist；版本差异集中在 `src/compat/`；空根与拒绝启动都退化为“未装插件”。 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-008 |
| NFR-LOCAL-004 | 平台诚实：macOS/Linux 全量；Windows 内核执行是 partial enforcement，网络/设备路径不能成为根，已启动进程保留启动时快照。 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-004（partial） |
| NFR-LOCAL-005 | 有界资源：每主根默认 16、最多 64 个附加根；指令预算 64 KiB；面板与命令输出有界。 | [根注册表](../contracts/root-registry.md) INV-REG-006；[Agent 上下文](../contracts/agent-context.md) INV-CTX-005 |
| NFR-LOCAL-006 | 可用性：支持 DSH 内置 8 种界面语言的面板文案；命令输出为英文；无当前 Session 时面板显示空态。 | AC-LOCAL-008；[用户指南](../guide/README.md) |
| NFR-LOCAL-007 | 可观测：拓扑快照随请求落 log；根状态、拒绝原因与失权状态可诊断，不泄露凭据或文件内容。 | [Agent 上下文](../contracts/agent-context.md) INV-CTX-001/005；[根注册表](../contracts/root-registry.md) INV-REG-002 |
| NFR-LOCAL-008 | 最小侵入：不修改上游包，不 append 自有 session 事件类型，不改 `SandboxMode` 与 approval 语义。 | [本地授权](../contracts/local-authorization.md) INV-LOCAL-003/008 |

## 约束与非目标

- 硬约束：不修改上游仓库任何包；全部能力经 out-of-tree bundle 提供。
- 不实现插件自有的工作区读写工具；不虚拟 cwd；不以 `danger-full-access` 作为多根实现机制。
- 只读根拒写，但不是读隔离；不承诺消除 path-based sandbox 的 TOCTOU 窗口。
- Windows 远端目标、团队/hardened broker 不属于本地多根范围。
- 不自动迁移、删除或清理用户的根与 worktree；`*.dsh-workspace.json` 导入/导出不在当前范围。
- 主根与 user-global 指令链由上游负责；插件只补齐附加根。

## 验收标准

| ID | 验收断言 | 主要证据 |
| --- | --- | --- |
| AC-LOCAL-001 | 未安装，或零附加根且 authority 健康、无额外 deny 边界时，组合与行为等同未安装；失权或 protected home 生效时只降级主根并给出安全提示。配置只显示预期行替换。 | M1/M2 差分 parity、冒烟 |
| AC-LOCAL-002 | 登记附加根后，同一 Session 可跨仓库读写；附加根外写入仍被拒。 | [本地授权合同](../contracts/local-authorization.md)的验证映射、`smoke:journey` |
| AC-LOCAL-003 | 文件工具与受限进程对同一根写行为一致；只读根、工具上限与 Full-access 边界成立。 | INV-LOCAL-002/004/005/006 |
| AC-LOCAL-004 | 根状态在 `available` / `missing` / `redirected` / `invalid` 间按合同转换；刷新即重新校验。 | [根注册表合同](../contracts/root-registry.md)的验证映射 |
| AC-LOCAL-005 | 多 Host 只产生一个 authority；follower 不直接写介质；失权安全退化。 | INV-LOCAL-009、跨进程 e2e |
| AC-LOCAL-006 | 不支持或混装安装不启动安全相关行，且不破坏 `ctx.fs` / `ctx.sandbox` / `permissionPresets`。 | INV-LOCAL-008、兼容回归 |
| AC-LOCAL-007 | 可选实验能力默认关闭；开启与关闭行为符合各自合同。 | 设置默认值、开关测试、用户指南 |
| AC-LOCAL-008 | 用户可见文案覆盖 8 种语言；面板空态、窄宽与旧宿主降级可诊断。 | locale parity、client 测试 |

验收不因“已发版”自动成立；平台与版本证据必须与声明一致。未运行或仅单平台覆盖的项在合同中标为 `partial`，不得写成完整支持。

## 相关文档

- [产品定义](./product-definition.md)：产品身份、能力分层与非目标。
- [本地授权合同](../contracts/local-authorization.md)：执行侧不变量与验证映射。
- [根注册表合同](../contracts/root-registry.md)：持久化、校验与多 Host。
- [本地核心架构](../architecture/local-workspace.md)：provider 替换、scope 与消费方；旧 [历史架构](../architecture/multi-root-workspace.md) 保留为审计基线。
- [Files 浏览架构](../architecture/file-browsing-providers.md)：本地与远端文件浏览。
- [用户指南](../guide/README.md)：命令、访问级别、Skills、Worktree 与界面入口。
- [ADR-0013](../decisions/ADR-0013-per-root-and-per-tool-access.md)、[ADR-0017](../decisions/ADR-0017-three-state-root-access-and-sandbox-modes.md)：根访问与跨模式语义。
