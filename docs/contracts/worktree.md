---
schema: 1
id: contract-worktree
type: contract
status: current
lang: zh
date: 2026-12-29
---

# 合同：Worktree 附加根建议

## 范围

本合同法规定可选的 Worktree 感知附加根建议：发现与识别、候选提示、用户确认后的登记、跟踪 sidecar、专用清理与主 checkout 授权。

不覆盖：普通附加根的授权与执行（见[本地授权合同](./local-authorization.md)）、根注册表的持久化与校验（见[根注册表合同](./root-registry.md)）、Git 本身的语义、面板视觉实现。

本能力实验性、默认关闭；关闭时不得产生发现、提示、watcher、sidecar 写入或专用清理。

覆盖需求：PRD-009；FR-LOCAL-013。

## 行为合同

**INV-WORKTREE-001 默认关闭与惰性。** `multi-root-worktrees.enabled` 缺省 `false`；只有显式持久化 `true` 或 loader `true` 才启用。缺失或不可用的 Settings 服务视为关闭，不是隐式开启。关闭时插件行仍可加载，但不发现、不提示、不安装 watcher、不写 sidecar、不提供专用清理；普通根管理不受影响。

**INV-WORKTREE-002 只读发现。** 发现只读取 Git 元数据（`.git` 指针、admin、common 的 config/HEAD/index 与祖先链），通过 trusted-fd 路径打开，不启动 Git 子进程、不解析 commit 对象、不读外部 index/object。遇到无法证明的布局（`include`、非空 `core.worktree`、`extensions.worktreeConfig`、非 0 repository format、相对 worktree、非 sha1、未知 index 版本等）一律 inactive，不猜测、不警告后继续。

**INV-WORKTREE-003 候选归属。** Worktree 候选必须绑定正在枚举的 common 与 admin 条目；仅有 admin 名称相同不足以证明同仓库。主 checkout 候选只适用于 linked primary，且必须能证明 `<main>/.git` 回指 canonical common。跨仓库、submodule、bare 派生、祖先链不可判定的布局不产生候选。`--separate-git-dir` 的主 checkout 本身没有 admin commondir 回指，不产生 A 候选；由它派生的 linked worktree 仍可产生 B 候选，只要 admin commondir 能证明同一 common。

**INV-WORKTREE-004 不自动增删。** 发现与提示不写根注册表。登记只发生在用户确认后，经 Registry `addNew` 在按主根串行的 owner 队列内完成完整复验；等待期间任何变化使该项 `prompt-stale` 并跳过，其余项继续。清理只删除映射匹配、路径确认缺失且身份未变的受跟踪 worktree 根。

**INV-WORKTREE-005 提示生命周期。** 自动检查只在客户端当前 session 从空/其他变为有效 session 时发生一次，纯查询、无副作用；页面重挂、切换设置、面板 `list`、`notify`、`fs.watch` 事件、定时器、focus 与重连都不得发起 fresh 检查或自动打开 Dialog。Toast 非模态；「查看」才打开确认 Dialog；「稍后」的延迟属于 workspace 共享 sidecar，由 Host 时钟换算。

受管 Host 的 `fresh` 不创建目录或文件，也不标记已展示。`seen` 只在当前 Host 内按工作区跨会话去重；普通关闭只影响本次 Host，推迟只过滤自动提示，手动查看仍可确认。永久忽略、推迟和重置由原 Owner 串行复核来源、开关代次、候选证明和 sidecar 版本，沿用同一文件并保留 B 映射。重置清除提醒与本 Host 的展示记录，旧提示 ID 失效。Follower 缺少受信提醒端口时停止提示，不直接读写文件或回退到旧 Registry。提醒操作不产生根授权。

客户端拆批时，只有本次忽略、推迟或 B 映射的已确认连续写入可沿用未处理项的 ID，仍须逐项核对候选与主检出证明。外部版本变化、代次变化和重置使旧 ID 失效。等待中的查询不得覆盖较新的展示记录；关闭开关立即结束等待。已激活但没有提示时，首次等待或视图未变返回超时，已展示的提示消失则返回 `stale`。

**INV-WORKTREE-006 提示与授权的对应。** 候选默认 `inherit`，用户可逐行改为 `read-only` / `read-write`；登记是 workspace 级的，同一 Workspace 的其他可写会话获得相同访问级别。主 checkout 候选的授权范围包含主 checkout 源码树与共享 Git 元数据；`read-only` 会话只出现普通 worktree 候选；`danger-full-access` 会话不出现提示。主 checkout 候选的路径可能只是 store 的父目录而非真正 checkout，确认框必须披露该歧义，用户确认的是所见路径。提示中的 `effectiveAccess` 必须反映当前模式。

**INV-WORKTREE-007 清理边界。** 专用清理只针对 B 类受跟踪 worktree 根；手动根与 A 类主 checkout 根走普通 Remove。清理要求登记路径被确认缺失且登记身份未变，由 owner 在队列内用 sidecar 映射的 `path`/`rootAddedAt` 复验；不可访问不等于已删除。清理前必须披露同路径新目录可能继承旧授权的风险。

**INV-WORKTREE-008 开关与设置。** 关闭立即停止当前 Host 的发现、watcher、重查与专用清理，唤醒 waiter、关闭提示并作废旧 ID；已确认的普通根与 sidecar 决定保留。重新开启后按当前 live session 重新探测并使用新 ID。owner 的开关门禁 fail closed：provider 缺失按关闭处理，只有显式 `true` 允许 `addNew`、删除与 sidecar mutation。

**INV-WORKTREE-009 线协议。** 客户端按端点发送 `sessionId`、`fresh`、`promptIds`、`action`、`dontRemind`、`snooze`、`accesses`、`rootIds` 与 `seenViewRevision`；不发送路径。`fresh` 用于 `worktreePrompt`，`snooze`/`accesses` 用于 `worktreePromptResolve`，`rootIds` 用于清理；具体端点集合由 `WORKTREE_ENDPOINTS` 与请求 schema 限定。请求在 Host 与浏览器严格校验；响应在浏览器校验，Host 直接返回服务结果，不做第二次响应 schema 校验。`worktreePromptWait` 是判别联合，`unactivated`/`lost` 表示停止，`timeout` 表示重挂，任何分支都不得携带重试提示或歧义形状。

## 拒绝与失效

| 情形 | 结果 |
| --- | --- |
| 开关关闭 / owner 门禁缺失 | 不发现、不提示、不清理；新请求返回 `worktree/not-enabled`；既有根保持普通根 |
| 主根本身不是可证明的 Git worktree 根 | inactive；无候选、无 watcher、无 sidecar 写入，不后台重查 |
| 元数据布局无法证明 | inactive；不启动 Git、不猜测 |
| 候选属于不同 common/admin、submodule、bare 或未知布局 | 不产生候选 |
| 确认等待期间 primary/candidate 变化 | 该项 `prompt-stale`，不登记；其余项继续 |
| 路径在确认时已缺失或无法访问 | 不登记；清理时标记 not-eligible，不删除 |
| 清理对象不是 B 类受跟踪根、映射不匹配或身份变化 | `worktree/not-eligible`；不删除 |
| 客户端把 `unactivated`/`lost` 当作 timeout | 双端 schema 拒绝歧义形状；不得进入后台重试 |
| 关闭设置 | 停止新动作、作废旧 ID；不回滚已提交确认，不改其他 profile |

拒绝必须可诊断且不扩大授权；不得以自动登记、自动清理或后台重试作为降级。

## 验证映射

| ID | 行为断言 | 实现入口 | 测试入口 | 证据状态 |
| --- | --- | --- | --- | --- |
| INV-WORKTREE-001 | 默认关闭；缺失设置不启用；关闭时零发现/零 sidecar | [src/worktrees.ts](../../src/worktrees.ts)、[src/compat/worktree-settings.ts](../../src/compat/worktree-settings.ts) | [tests/worktrees-discovery.spec.ts](../../tests/worktrees-discovery.spec.ts)、[tests/worktrees-write.spec.ts](../../tests/worktrees-write.spec.ts)、[tests/client-worktree.spec.tsx](../../tests/client-worktree.spec.tsx) | verified |
| INV-WORKTREE-002 | 只读 Git 元数据、不启动 Git；不可证明布局 inactive | [src/worktrees/repository.ts](../../src/worktrees/repository.ts)、[src/worktrees/fs-safe.ts](../../src/worktrees/fs-safe.ts)、[src/worktrees/config.ts](../../src/worktrees/config.ts) | [tests/worktrees-metadata.spec.ts](../../tests/worktrees-metadata.spec.ts)、[tests/worktrees-discovery.spec.ts](../../tests/worktrees-discovery.spec.ts) | verified |
| INV-WORKTREE-003 | 候选绑定 common/admin；主 checkout 需回指证明；separate-git-dir 派生 B 候选 | [src/worktrees/common.ts](../../src/worktrees/common.ts)、[src/worktrees/inventory.ts](../../src/worktrees/inventory.ts) | [tests/worktrees-common.spec.ts](../../tests/worktrees-common.spec.ts)、[tests/worktrees-common-owner.spec.ts](../../tests/worktrees-common-owner.spec.ts)、[tests/worktrees-metadata.spec.ts](../../tests/worktrees-metadata.spec.ts) | verified |
| INV-WORKTREE-004 | 不自动增删；owner 队列复验；stale 项跳过 | [src/worktrees.ts](../../src/worktrees.ts)、[src/worktrees/owner.ts](../../src/worktrees/owner.ts)、[src/registry.ts](../../src/registry.ts)、[受管新增](../../src/production/managed-change.ts) | [提交准入](../../tests/integration/managed-worktree-reminder-admission.spec.ts)、[tests/worktrees-owner.spec.ts](../../tests/worktrees-owner.spec.ts)、[tests/worktrees-write.spec.ts](../../tests/worktrees-write.spec.ts) | verified |
| INV-WORKTREE-005 | 每次激活一次 passive 检查；无定时/事件 fresh | [src/worktrees.ts](../../src/worktrees.ts)、[src/worktrees-contract.ts](../../src/worktrees-contract.ts)、[受管面板](../../src/production/managed-worktree-panel.ts)、[提醒状态](../../src/production/managed-worktree-reminders.ts) | [tests/managed-worktree-reminders.spec.ts](../../tests/managed-worktree-reminders.spec.ts)、[tests/worktrees-discovery.spec.ts](../../tests/worktrees-discovery.spec.ts)、[tests/client-worktree.spec.tsx](../../tests/client-worktree.spec.tsx) | verified |
| INV-WORKTREE-006 | 访问级别、workspace 级登记、主 checkout 范围与路径歧义披露 | [src/worktrees.ts](../../src/worktrees.ts)、[src/contract.ts](../../src/contract.ts) | [tests/worktrees-write.spec.ts](../../tests/worktrees-write.spec.ts)、[tests/worktrees-owner.spec.ts](../../tests/worktrees-owner.spec.ts)、[tests/worktrees-git.e2e.ts](../../tests/worktrees-git.e2e.ts) | partial |
| INV-WORKTREE-007 | 只清理 B 类受跟踪根；缺失且身份匹配才删除 | [src/registry.ts](../../src/registry.ts)、[src/worktrees/sidecar.ts](../../src/worktrees/sidecar.ts) | [tests/worktrees-sidecar.spec.ts](../../tests/worktrees-sidecar.spec.ts)、[tests/worktrees-owner.spec.ts](../../tests/worktrees-owner.spec.ts) | verified |
| INV-WORKTREE-008 | 关闭停止动作、作废旧 ID；owner 门禁 fail closed | [src/worktrees.ts](../../src/worktrees.ts)、[src/worktrees/watch.ts](../../src/worktrees/watch.ts) | [tests/worktrees-audit-regressions.spec.ts](../../tests/worktrees-audit-regressions.spec.ts)、[tests/worktrees-owner.spec.ts](../../tests/worktrees-owner.spec.ts) | verified |
| INV-WORKTREE-009 | 客户端只发 id/模式字段；请求双端校验、响应浏览器校验；无重试提示 | [src/worktrees-contract.ts](../../src/worktrees-contract.ts)、[src/contract.ts](../../src/contract.ts)、[src/client/worktree-client.ts](../../src/client/worktree-client.ts) | [tests/worktrees-contract.spec.ts](../../tests/worktrees-contract.spec.ts)、[tests/client-worktree.spec.tsx](../../tests/client-worktree.spec.tsx) | verified |

证据状态说明：`verified` 表示存在直接断言入口；`partial` 表示覆盖依赖真实 Git 工作树、平台或端到端组合。INV-WORKTREE-006 的 macOS Seatbelt lane 已用真实 Git 工作树、真实受限 shell 与真实登记队列验证；Windows 与其他平台 lane 仍未在本机运行，因此保留 `partial`。本表不把一次历史通过升级为所有平台与版本的永久证据。

## 相关文档

- [产品定义](../requirements/product-definition.md)：PRD-009。
- [本地多根需求](../requirements/local-workspace.md)：FR-LOCAL-013。
- [本地授权合同](./local-authorization.md)：登记后的授权语义。
- [根注册表合同](./root-registry.md)：`addNew`、串行复验与持久化。
- [Worktree 指南](../guide/user/worktree-suggestions.md)：用户操作与可见限制。
- [ADR-0039](../decisions/ADR-0039-worktree-aware-root-suggestions.md)、[ADR-0045](../decisions/ADR-0045-worktree-cleanup-panel-ui.md)。
