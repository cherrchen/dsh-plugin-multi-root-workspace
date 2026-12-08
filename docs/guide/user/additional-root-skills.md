---
schema: 1
id: guide-additional-root-skills
type: guide
status: current
lang: zh
date: 2026-12-08
---

# 附属根 Skills

[中文](./additional-root-skills.md) ｜ [English](./additional-root-skills.en.md)

## 用途与前提

插件会发现每个附加根里的 Skills，并把它们加上命名空间，避免与主根或其他附加根重名。本指南假设附加根已登记；Skills 开关与访问级别相互独立。

## 使用方法

在每个附加根的以下目录中放置 Skill：

- `.dsh/skills`
- `.agents/skills`

Skill 的名称和描述在会话的第一个模型步骤可见；正文在真正调用时才加载，不会一开始就占用上下文。

调用方式：

- 主根的 Skill：`/skill-name`
- 附加根的 Skill：`/alias-id:skill-name`，例如 `/payments:deploy`
- 可以在 Slash 菜单中补全，也可以手动输入。
- 模型通过原生 `skill` 工具调用。工具日志中可能出现内部 ID，这是正常的；人类菜单只显示命名空间引用。

## 行为与限制

- 新登记的 `inherit` / `read-write` 根默认开启 Skills；`read-only` 根默认关闭。
- 在「工作区目录」对话框里，每行右侧的技能按钮可以单独开关该根；保存成功后才更新状态。
- 全局开关在侧栏「插件」→ Multi-root Workspace 详情页 → 设置卡 → **启用附属根 Skills**，默认开启。关闭后停止新的发现与调用，但保留每个根自己的选择；重新开启后按原选择恢复。
- 主根 Skills、指令、LSP、文件浏览和沙箱权限不受这个全局开关影响。
- 显示 Alias 只用于列表展示；修改它不会改变 `aliasId`。`aliasId` 是稳定的调用前缀，用 `/workspace-folders alias-id <序号|路径> <kebab-case>` 修改，必须唯一、最长 48 字符。
- 只读根即使开启 Skills，也不会因此获得写权限。

## 故障排查

- Skill 不出现在 Slash 菜单：确认它位于 `.dsh/skills` 或 `.agents/skills`，且该根与全局开关都开启。
- 调用报命名空间冲突：只有 `aliasId` 非法或重复才是配置错误；跨根同名 Skill 本应各自命名空间并存，native 内部 ID 被占用时以 native winner 为准。
- Skill 正文没有加载：正文按需加载；确认模型实际调用了原生 `skill` 工具。
- 只读根上的 Skill 写入失败：这是预期行为，Skills 不改变访问级别。

## 相关文档

- [Agent 上下文合同](../../contracts/agent-context.md)：Skills 发现、命名空间与开关。
- [本地多根需求](../../requirements/local-workspace.md)：FR-LOCAL-010。
- [ADR-0023](../../decisions/ADR-0023-multi-root-skill-discovery-and-invocation.md)。
