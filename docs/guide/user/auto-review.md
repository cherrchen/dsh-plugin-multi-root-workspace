---
schema: 1
id: guide-auto-review
type: guide
status: current
lang: zh
date: 2026-12-08
---

# Auto Review 多根审查

[中文](./auto-review.md) ｜ [English](./auto-review.en.md)

## 用途与前提

开启后，Auto Review 也会看到附加根的目录结构、访问级别和指令文件，把附加根一并纳入审查。该能力是可选、实验性、默认关闭的；它只影响审查能看到的内容，不改变沙箱写权限。

## 使用方法

侧栏「插件」→ Multi-root Workspace 详情页：

- 在组件列表中启用默认关闭的 Auto Review 行；或
- 在设置卡中打开 **多根 Auto Review（实验性）**。

两个入口等价，默认都关闭。普通安装不会自动启用或选择 Auto Review。

## 行为与限制

- 该集成只随提供它的 DSH 精确发布生效。不在范围内时，普通安装和原有功能不受影响，只是没有这个审查增强。
- 附加根能否被写仍由访问级别和当前会话模式决定；审查增强不会授予写权限。
- reviewer 独立收集顶层、活动链、待审目标链与适用的 effective-cwd 链指令；首次操作即使没有主 Agent 的成功 touch 也会考察这些目录，且不写主 Agent 的 delivery 状态。
- 关闭后，官方 owner 只有在 bundle 仍被选择且原配置允许时才恢复；未选择或原本 disabled 的 profile 不会因此自动启用。存活的 Auto Session 按官方语义迁移 Full access，不沿用插件的临时适配。

## 故障排查

- 详情页没有 Auto Review 开关：当前 DSH 发布不在该集成的联合合同内，或插件详情页未加载。
- 开启后审查仍看不到附加根：确认附加根已登记且可用，并检查 Auto Review 行是否实际启用。
- 审查结果与本地权限不一致：审查只读上下文；写权限以实际工具调用时的授权为准。

## 相关文档

- [模型上下文](./model-context.md)：拓扑与指令的模型可见内容。
- [本地多根需求](../../requirements/local-workspace.md)：FR-LOCAL-014。
- [ADR-0021](../../decisions/ADR-0021-auto-review-context-companion.md)、[ADR-0040](../../decisions/ADR-0040-auto-review-multi-baseline.md)。
