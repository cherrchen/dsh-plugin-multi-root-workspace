---
schema: 1
id: arch-agent-context
type: architecture
status: current
lang: zh
date: 2026-12-08
---

# 架构：Agent 上下文

## 职责与边界

本架构把附加根的存在与内容接入模型和语言服务，共四项职责：

1. 拓扑快照：把当前 Workspace 的成员、访问级别与平台边界写入系统提示词上下文。
2. 指令注入：把附加根的 `AGENTS.md` / `CLAUDE.md` 以 user 角色 instructions 消息投递，支持增量、预算、撤销与撤回。
3. Skills：发现附加根中的技能目录，按根命名空间调用，并遵守逐根与全局开关。
4. LSP：把附加根内文件路由到该仓库自己的 workspace root。

边界：这些职责只影响模型可见上下文与语言服务，不授予写权限；授权由[本地授权合同](../contracts/local-authorization.md)与 scope 拥有。主根与 user-global 指令链仍由上游 `agent-instructions` 负责。

## 组件与依赖

| 组件 | 源码 | 职责 |
| --- | --- | --- |
| 拓扑贡献 | `src/scope.ts`、`src/instructions.ts` | 从 scope 生成 `systemPrompt.context` 快照 |
| 指令行 | `src/instructions.ts` | 发现、去重、预算、增量投递、撤销/撤回 |
| LLM 消息构造 | `src/compat/llm-message.ts`、`src/compat/agent-instructions.ts` | 按宿主版本构造 instructions 消息；按需加载可选 peer |
| 活动证据 | `src/compat/instruction-activity.ts` | 从持久化 `session/event` 配对 `tool/call` 与 `tool/result` |
| Skills | `src/skills.ts`、`src/skills-contract.ts`、`src/skills/` | 发现、命名空间、设置、调用路由 |
| LSP | `src/lsp.ts` | 按根初始化独立 workspace，路由文件 |

依赖方向：scope → 拓扑与指令；registry 的根状态 → 指令行的撤销判断；`agent/pre-step` 是唯一投递时机。Skills 与 LSP 只消费已授权成员，不自行扩大 scope。

## 数据流与生命周期

**会话开始。** scope 发布当前成员；拓扑贡献生成快照并随下一次模型请求发送。指令行读取每个附加根顶层的指令文件，在第一步之前注入。

**工具结果。** 指令行订阅持久化 `session/event`，用 call id 配对 `tool/call` 与 `tool/result`；只有成功的 `read` / `write` / `edit` 才把被触碰文件的父目录及祖先加入候选。候选文件在下一步之前投递；已投递且内容未变的文件不再发送。

**根变化。** 根被移除、消失或 `redirected` 时，指令行注入显式撤销；已投递文件消失时注入显式撤回。Skills 与 LSP 随根状态停止发现或路由，不保留旧授权。

**预算。** 所有附加根共享同一字节预算（默认 64 KiB）；超预算时按实现策略截断或跳过，并在记录中可见。投递状态按 Session 与（根 + 相对目录 + 文件名）保存在进程内存。

**Resume。** 进程重启后投递状态丢失，可能重复告知已投递内容；这是已知限制，不改变授权。OPS 历史缺少 live 证据时不参与投递。

## 失败与安全边界

- 指令是用户上下文，不是系统权威；不得通过指令文件提升权限或改变沙箱。
- 发现被钉在附加根内：候选必须 canonical 位于该根；不得把 `$DSH_HOME`、主根或祖先目录的文件二次注入。
- 撤销与撤回必须显式；沉默不构成撤回。
- 跨根同名 Skill 各自命名空间并存；native 内部 ID 被占用只让该模型入口服从 native winner；只有 alias 非法/重复才是配置错误，拒绝该根/技能，不影响其他根。只读根开启 Skills 仍无写权限。
- LSP 无法证明根归属时不路由，不猜测 workspace。
- 不记录凭据、文件内容或模型提示词全文；只记录可诊断的元数据与快照标识。

## 兼容性与限制

- 不同 DSH 版本的消息构造与 renderer 名称不同；差异集中在 `src/compat/`，以结构探测适配。
- `agent/pre-step` 是唯一注入时机；不使用生命周期事件或系统提示词写入指令。
- 触碰识别只认 `read` / `write` / `edit`；其他写文件工具不触发子目录发现。
- 投递状态是进程内的；resume 后可能重复。
- 旧宿主可能没有 Skills 或 LSP 所需接缝；缺席时静默不注册，不影响本地多根核心。
- OPS 兼容模式下的活动证据来自 live 索引；resume 后历史缺证据时不投递。

## 代码与验证入口

- 实现：`src/scope.ts`、`src/instructions.ts`、`src/compat/llm-message.ts`、`src/compat/agent-instructions.ts`、`src/compat/instruction-activity.ts`、`src/skills.ts`、`src/skills-contract.ts`、`src/skills/`、`src/lsp.ts`。
- 测试：`tests/instructions.spec.ts`、`tests/instruction-activity.spec.ts`、`tests/llm-message.spec.ts`、`tests/prompt-context.spec.ts`、`tests/skills-discovery.spec.ts`、`tests/skills-invocation.spec.ts`、`tests/skills-settings.spec.ts`、`tests/lsp-workspaces.e2e.ts`。
- 门禁：`pnpm test`、`pnpm typecheck`、`pnpm docs:check`。

相关文档：[产品定义](../requirements/product-definition.md)、[本地多根需求](../requirements/local-workspace.md)、[Agent 上下文合同](../contracts/agent-context.md)、[本地核心架构](./local-workspace.md)、[ADR-0010](../decisions/ADR-0010-additional-root-instruction-scope.md)、[ADR-0023](../decisions/ADR-0023-multi-root-skill-discovery-and-invocation.md)。
