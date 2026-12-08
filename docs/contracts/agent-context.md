---
schema: 1
id: contract-agent-context
type: contract
status: current
lang: zh
date: 2026-12-08
---

# 合同：Agent 上下文（拓扑、指令、Skills、LSP）

## 范围

本合同法规定附加根如何进入模型上下文与语言服务：拓扑快照、附加根指令注入、附加根 Skills 的发现与调用、LSP workspace 路由。

不覆盖：权限与执行（见[本地授权合同](./local-authorization.md)）、Files 页签浏览（见 Files 合同）、Auto Review 与 OPS 的适配细节。

覆盖需求：PRD-004、PRD-006、PRD-007；FR-LOCAL-007–008、FR-LOCAL-010–011；NFR-LOCAL-005、NFR-LOCAL-007。

## 行为合同

**INV-CTX-001 拓扑快照与有效授权陈述。** 附加根拓扑经 `systemPrompt.context` 进入模型；快照只列可用成员，按 `writable` / `read-only` 分组，并必须按当前会话模式、`toolAccess` 封顶与平台陈述有效权限：声明 Session origin 不变、cd/worktree 切换不改变授权、授权变化只约束后续操作与新进程；点名被封顶的工具不能写附加根；Windows 陈述 ACL partial enforcement 与读不受其 confine；Full-access 陈述显式只读根仍拒写、存在拒写边界时的 protected home，以及一次性提权只作用于该次调用。快照随请求落 log，模型可见与已记录一致。

**INV-CTX-002 零根与安全提示。** 健康 authority、无额外 deny 边界且没有附加根时，拓扑贡献与指令注入都不产生 message；行为与未安装插件一致。若 Registry authority 不可用且当前模式不是 `read-only`，即使没有成员也必须提示“仅主根可写”；若 scope 追加了 `protectedHome` 且当前模式是 `danger-full-access`，必须提示“home 被拒”。这两个提示都不在 `read-only`/非 Full-access 下产生；不得按零根静默。

**INV-CTX-003 顶层指令。** 每个附加根顶层的 `AGENTS.md` / `CLAUDE.md` 在模型第一步之前，以 `form: 'instructions'` 的 user 消息注入，并以绝对路径标注来源；不写系统提示词，不通过生命周期事件注入。

**INV-CTX-004 子目录触碰。** 只有成功的 `read` / `write` / `edit` 才使被触碰文件的父目录及其每个祖先（直到附加根）值得考察；失败调用不算。投递发生在该目录被考察之后、下一步之前。

**INV-CTX-005 预算与去重。** 所有附加根共享一份字节预算（默认 64 KiB）；每个文件恰好投递一次，内容变化才重发该文件；投递状态按 Session 与 scope（根 + 相对目录 + 文件名）保存在进程内存。

**INV-CTX-006 撤销与撤回。** 根被移除、消失或 `redirected` 时注入显式撤销文案；已投递文件消失时注入显式撤回文案，并点名绝对路径。沉默不构成撤回。

**INV-CTX-007 发现边界。** 指令发现以附加根为 `projectRoot`，每个候选必须 canonical 位于该根内；`$DSH_HOME`、主根自身与祖先目录的文件不得被二次注入。主根与 user-global 指令链仍由上游负责。

**INV-CTX-008 Skills。** 发现附加根中的 `.dsh/skills` 与 `.agents/skills`；主根用 `/skill-name`，附加根用 `/alias-id:skill-name`。逐根开关与全局开关独立；只读根开启 Skills 后仍无写权限。名称与描述在首个模型步骤可见，正文按需加载。

**INV-CTX-009 LSP 路由。** 附加根内文件路由到该仓库自己的 workspace root，保留相对路径的主根 cwd 语义；跨根文件不得落到错误 workspace。

**INV-CTX-010 Resume 限制。** 指令投递状态是进程内的，resume 后可能重复告知已投递内容；这是已记录限制，不是授权变化。OPS 历史缺 live 证据时不参与投递。

## 拒绝与失效

| 情形 | 结果 |
| --- | --- |
| 零附加根且 authority 健康、无 protected home | 不注入拓扑与指令；不注册附加根 Skills/LSP 资源 |
| 零附加根、authority 不可用且非 read-only | 不授予成员，但必须注入“仅主根可写”提示 |
| 零附加根、protected home 生效且为 Full-access | 不授予成员，但必须注入“home 被拒”提示 |
| 根被移除或 `redirected` | 撤销该根的指令；不继续发现 |
| 已投递文件消失 | 显式撤回并点名绝对路径 |
| 指令文件超出共享预算 | 按预算拒绝或截断；不得无界注入 |
| 触碰失败或工具不在白名单 | 不触发子目录发现 |
| 跨根同名 Skill | 各自命名空间并存，不拒绝 |
| native 内部 ID 被占用 | 只让该模型入口服从 native winner，不拒绝根 |
| alias 非法或重复 | 配置错误，拒绝该根/技能；不影响其他根 |
| LSP 根无法证明 | 不路由；不猜测 workspace |

拒绝与撤回必须对模型可见；不得静默改变授权或上下文。

## 验证映射

| ID | 行为断言 | 实现入口 | 测试入口 | 证据状态 |
| --- | --- | --- | --- | --- |
| INV-CTX-001 | 拓扑快照进入请求并可回放 | [src/scope.ts](../../src/scope.ts)、[src/instructions.ts](../../src/instructions.ts) | [tests/prompt-context.spec.ts](../../tests/prompt-context.spec.ts)、[tests/instructions.spec.ts](../../tests/instructions.spec.ts) | verified |
| INV-CTX-002 | 零附加根不产生注入 | [src/instructions.ts](../../src/instructions.ts) | [tests/instructions.spec.ts](../../tests/instructions.spec.ts) | verified |
| INV-CTX-003 | 顶层指令在第一步前以 user 消息注入 | [src/instructions.ts](../../src/instructions.ts)、[src/compat/llm-message.ts](../../src/compat/llm-message.ts) | [tests/instructions.spec.ts](../../tests/instructions.spec.ts)、[tests/llm-message.spec.ts](../../tests/llm-message.spec.ts) | verified |
| INV-CTX-004 | 仅成功 read/write/edit 触发父目录与祖先发现 | [src/instructions.ts](../../src/instructions.ts)、[src/compat/instruction-activity.ts](../../src/compat/instruction-activity.ts) | [tests/instruction-activity.spec.ts](../../tests/instruction-activity.spec.ts)、[tests/instructions.spec.ts](../../tests/instructions.spec.ts) | verified |
| INV-CTX-005 | 共享预算、每文件一次、变化才重发 | [src/instructions.ts](../../src/instructions.ts) | [tests/instructions.spec.ts](../../tests/instructions.spec.ts) | verified |
| INV-CTX-006 | 根离场显式撤销，文件消失显式撤回 | [src/instructions.ts](../../src/instructions.ts) | [tests/instructions.spec.ts](../../tests/instructions.spec.ts) | verified |
| INV-CTX-007 | 发现被钉在附加根内，主根/DSH_HOME/祖先不重复 | [src/instructions.ts](../../src/instructions.ts) | [tests/instructions.spec.ts](../../tests/instructions.spec.ts) | verified |
| INV-CTX-008 | Skills 发现、命名空间与开关独立 | [src/skills.ts](../../src/skills.ts)、[src/skills-contract.ts](../../src/skills-contract.ts)、[src/skills/](../../src/skills/) | [tests/skills-discovery.spec.ts](../../tests/skills-discovery.spec.ts)、[tests/skills-invocation.spec.ts](../../tests/skills-invocation.spec.ts)、[tests/skills-settings.spec.ts](../../tests/skills-settings.spec.ts) | verified |
| INV-CTX-009 | 附加根 LSP 使用该仓库的 workspace root | [src/lsp.ts](../../src/lsp.ts) | [tests/lsp-workspaces.e2e.ts](../../tests/lsp-workspaces.e2e.ts) | partial |
| INV-CTX-010 | Resume 后投递状态可能重复，但不改变授权 | [src/instructions.ts](../../src/instructions.ts) | [tests/instructions.spec.ts](../../tests/instructions.spec.ts) | verified |

证据状态说明：INV-CTX-009 的 `partial` 表示路由测试使用真实的 `dsh-lsp`/`dsh-lsp-stdio` 提供方与一个最小 LSP 协议子进程，但该子进程是测试夹具，不是生产语言服务器；其余行存在直接断言入口。本表不把历史通过升级为所有版本与平台的永久证据。

## 相关文档

- [产品定义](../requirements/product-definition.md)：Agent 上下文的产品承诺。
- [本地多根需求](../requirements/local-workspace.md)：FR-LOCAL-007/008/010/011。
- [本地授权合同](./local-authorization.md)：写权限与根状态。
- [本地核心架构](../architecture/local-workspace.md)：组件与数据流。
- [ADR-0010](../decisions/ADR-0010-additional-root-instruction-scope.md)：附加根指令范围。
- [ADR-0023](../decisions/ADR-0023-multi-root-skill-discovery-and-invocation.md)：附加根 Skills 发现与调用。
- [ADR-0011](../decisions/ADR-0011-multi-root-workspace-consumers.md)：LSP 等消费方。
