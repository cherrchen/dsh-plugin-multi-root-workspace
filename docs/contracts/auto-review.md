---
schema: 1
id: contract-auto-review
type: contract
status: current
lang: zh
date: 2026-12-08
---

# 合同：Auto Review 多根审查

## 范围

本合同法规定可选 Auto Review 集成对多根工作区的适配：启用与关闭、精确联合支持集合、审查上下文、reviewer 指令隔离、快照一致性、无写授权与回退。

不覆盖：上游 Auto Review 自身的审查协议与 UI、普通本地授权（见[本地授权合同](./local-authorization.md)）、Agent 指令投递的一般规则（见[Agent 上下文合同](./agent-context.md)）、OPS 适配（见[OPS 合同](./ops-compatibility.md)）。

本能力实验性、默认关闭；关闭时不得自动启用或选择审查器。

覆盖需求：PRD-010；FR-LOCAL-014。

## 行为合同

**INV-REVIEW-001 默认关闭与双入口。** 集成默认关闭。插件详情页的组件行与设置卡开关是等价入口；只有显式启用才生效。缺失 Settings 服务、未选择 bundle 或 loader 未启用时视为关闭，不隐式选择或启用官方审查器。

**INV-REVIEW-002 精确联合合同。** 集成只在 `src/compat/auto-review-contract.ts` 声明的精确 DSH 发布集合内可用；该集合必须是普通 `SUPPORTED_DSH_RELEASES` 的子集，每个发布恰好映射到一个冻结的 reviewer 源码代际，并各有唯一编译 pin。声明单位是精确发布，不是 semver 范围；未知或未列出的发布不得加载 reviewer，也不得回退到相邻版本。

**INV-REVIEW-003 只读上下文。** 审查上下文只投影当前 Session 的环境与授权事实：Session origin、effective cwd、sandbox mode、Registry authority、成员与访问级别、有效可写集合、`deniedRoots`、`protectedHome`、写边界与只读约束。它不授予写权限；实际工具调用仍由 Registry/scope 按当次 dispatch 授权。`readConfinement` 恒为 `false`，不得把审查上下文写成读隔离。

**INV-REVIEW-004 reviewer 指令独立。** reviewer 独立收集顶层、活动链、待审目标链与适用的 effective-cwd 链指令；首次操作即使没有主 Agent 的成功 touch 也会考察这些目录。它不得写入主 Agent 的 delivery 状态，也不得把主 Agent 的已投递集合当作授权或遗漏依据。

**INV-REVIEW-005 快照一致性。** 上下文带单调指纹；`assertCurrent` 重建并比较指纹，变化时以技术失败/重试结束，不得静默接受旧快照。构建期间 OPS 兼容代次变化、Session 无法解析、环境为远端非本地目标、或上下文超过共享字节预算时，构建失败而不是伪造 `complete`。

**INV-REVIEW-006 关闭与回退。** 关闭后，官方 owner 只有在 bundle 仍被选择且原配置允许时才恢复；未选择或原本 disabled 的 profile 不得因此自动启用。存活的 Auto Session 按官方语义迁移 Full access，不延续插件的临时适配。关闭或卸载不得留下接管中的半状态。

**INV-REVIEW-007 会话身份。** 审查上下文以 Session origin（`session.header.cwd`）为 Registry 键，effective cwd 只作路径基；构建前 `refresh` Registry，移动过的 Session 仍按原身份构建。缺失 Agent/session 对象、无法解析 policy 或有效 cwd、或无法证明环境时拒绝构建；当前不查询 live Session store 的成员资格，“持有 Session 对象”不等于“已证明 Session 仍存活”。

**INV-REVIEW-008 实现隔离。** Loader entry 只在确认发布属于联合合同后，按基线动态加载对应实现；同一宿主不得静态导入另一代际的实现。两个冻结代际各有逐字节上游副本、受审阅的 fork patch、编译 pin 与差分门禁；未通过门禁的 fork 不得发布。

## 拒绝与失效

| 情形 | 结果 |
| --- | --- |
| 默认或未显式启用 | 不加载 reviewer、不增强审查；普通安装不受影响 |
| 宿主发布不在联合合同 | 集成缺席；设置入口不可用；不回退到相邻版本 |
| 缺失 Agent/session 对象、policy 或有效 cwd | 上下文构建技术失败；不伪造 `complete` |
| 构建期间 OPS 兼容代次变化 | 构建失败并重试；不混合两代上下文 |
| 快照指纹变化 | 技术失败/重试；不使用旧快照审查 |
| 环境为远端非本地目标 | 在收集本地约束前拒绝 |
| 上下文超过预算 | 构建失败；不截断后声称完整 |
| 关闭时 bundle 未被选择或原配置 disabled | 不自动恢复官方审查器 |
| 关闭时 bundle 仍被选择且原配置允许 | 恢复官方 owner；存活 Auto Session 按官方语义迁移 |
| 未能通过 fork 差分门禁 | 不发布该实现；不静默放宽基线 |

拒绝必须表现为可诊断的技术失败或明确的集成缺席；不得以扩大权限、静默截断或错配基线作为降级。

## 验证映射

| ID | 行为断言 | 实现入口 | 测试入口 | 证据状态 |
| --- | --- | --- | --- | --- |
| INV-REVIEW-001 | 默认关闭；双入口等价；缺失设置不启用 | [src/compat/auto-review-loader.ts](../../src/compat/auto-review-loader.ts)、[src/auto-review/entry.ts](../../src/auto-review/entry.ts) | [tests/auto-review/loader.spec.ts](../../tests/auto-review/loader.spec.ts)、[tests/client-auto-review-settings.spec.tsx](../../tests/client-auto-review-settings.spec.tsx) | verified |
| INV-REVIEW-002 | 精确发布子集、基线映射与编译 pin | [src/compat/auto-review-contract.ts](../../src/compat/auto-review-contract.ts)、[src/compat/dsh-version.ts](../../src/compat/dsh-version.ts) | [tests/auto-review/loader.spec.ts](../../tests/auto-review/loader.spec.ts)、[scripts/check-auto-review-fork.mjs](../../scripts/check-auto-review-fork.mjs) | verified |
| INV-REVIEW-003 | 只读上下文投影，无写授权 | [src/review-context.ts](../../src/review-context.ts) | [tests/auto-review/current/context.spec.ts](../../tests/auto-review/current/context.spec.ts)、[tests/auto-review/legacy/context.spec.ts](../../tests/auto-review/legacy/context.spec.ts) | verified |
| INV-REVIEW-004 | reviewer 独立收集指令，不写主 delivery | [src/instructions.ts](../../src/instructions.ts)、[src/review-context.ts](../../src/review-context.ts) | [tests/auto-review/current/context.spec.ts](../../tests/auto-review/current/context.spec.ts)、[tests/instruction-activity.spec.ts](../../tests/instruction-activity.spec.ts) | verified |
| INV-REVIEW-005 | 指纹复核；代次/身份/预算失败 | [src/review-context.ts](../../src/review-context.ts) | [tests/auto-review/current/context.spec.ts](../../tests/auto-review/current/context.spec.ts)、[tests/auto-review/ops-context.spec.ts](../../tests/auto-review/ops-context.spec.ts) | verified |
| INV-REVIEW-006 | 关闭仅按选择与原配置恢复官方 owner | [src/compat/auto-review-loader.ts](../../src/compat/auto-review-loader.ts)、[src/auto-review/entry.ts](../../src/auto-review/entry.ts) | [tests/auto-review/loader.spec.ts](../../tests/auto-review/loader.spec.ts)、[tests/auto-review/overlap.spec.ts](../../tests/auto-review/overlap.spec.ts) | verified |
| INV-REVIEW-007 | origin 键控；缺失 Agent/session 对象拒绝；live-store 成员资格未检查 | [src/review-context.ts](../../src/review-context.ts)、[src/compat/session-directory.ts](../../src/compat/session-directory.ts) | [tests/auto-review/current/context.spec.ts](../../tests/auto-review/current/context.spec.ts)、[tests/working-directory.e2e.ts](../../tests/working-directory.e2e.ts) | verified |
| INV-REVIEW-008 | 按基线加载单一实现；fork 差分门禁 | [src/auto-review/entry.ts](../../src/auto-review/entry.ts)、[src/auto-review/partition.ts](../../src/auto-review/partition.ts)、[scripts/check-auto-review-fork.mjs](../../scripts/check-auto-review-fork.mjs) | [tests/auto-review/loader.spec.ts](../../tests/auto-review/loader.spec.ts)、[tests/auto-review/overlap.spec.ts](../../tests/auto-review/overlap.spec.ts) | verified |

证据状态说明：`verified` 表示存在直接断言入口；`partial` 表示覆盖依赖真实移动目录、OPS 组合或特定发布车道。INV-REVIEW-007 的当前验收口径是 Session origin 键控、移动目录后的身份保持与缺失对象拒绝；live Session store 的成员资格检查**不是**当前验收条件，也不得据此记为缺口。联合发布车道的运行时证据以路线账本为准；本表不把历史绿测升级为所有发布的永久证据。

## 相关文档

- [产品定义](../requirements/product-definition.md)：能力分层。
- [本地多根需求](../requirements/local-workspace.md)：FR-LOCAL-014。
- [Agent 上下文合同](./agent-context.md)：指令投递与隔离。
- [Auto Review 指南](../guide/user/auto-review.md)：用户操作与可见限制。
- [Auto Review 0.2.2 迁移](../reference/auto-review-0.2.2-migration.md)与[历史归档索引](../reference/historical-archive.md)。
- [ADR-0021](../decisions/ADR-0021-auto-review-context-companion.md)、[ADR-0022](../decisions/ADR-0022-auto-review-loader-entry.md)、[ADR-0040](../decisions/ADR-0040-auto-review-multi-baseline.md)。
