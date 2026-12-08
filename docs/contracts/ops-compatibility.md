---
schema: 1
id: contract-ops-compatibility
type: contract
status: current
lang: zh
date: 2026-12-08
---

# 合同：OPS 兼容模式

## 范围

本合同法规定可选的 OPS 兼容模式：启用条件、版本范围、开关代次、保守拒绝、执行保护生命周期、结果观察者、关闭后的披露与延后范围。

不覆盖：OPS 自身的业务语义与完整兼容路线、原生 fs/shell/PTY/PTC 围栏（见[本地授权合同](./local-authorization.md)）、Auto Review 的独立联合合同（见[Auto Review 合同](./auto-review.md)）。

本能力是实验性、默认关闭的保守子集；它不声明完整 OPS 兼容，也不把已交付的拒绝能力写成合法操作全部可用。

覆盖需求：PRD-011；FR-LOCAL-015。

## 行为合同

**INV-OPS-001 默认关闭与版本范围。** `multi-root-ops-compatibility.enabled` 缺省 `false`；只有显式 `true` 启用。缺失或已释放的 Settings 服务视为关闭，不隐式开启。适配只对 DSH `0.2.*` 且现代 Settings 可用的宿主开放；`0.1.*` 即使手工写入 `enabled: true` 也不启用执行、活动或 Review 适配，且不发布可编辑字段。

**INV-OPS-002 开关代次与失效。** 每次启用产生新的保护代次 token，关闭或设置变化使旧代次失效。模式或代次变化使待完成的准备与活动候选失效；Review 在构建/复核期间观察到代次变化时以失败/重试结束。已经进入执行域的操作保留其保护直到完成，不因关闭而中途撤掉围栏。

**INV-OPS-003 保守拒绝先于正文副作用。** 适配启用时，带 deny 边界的 `workspace-write` / `read-only` OPS 执行调用在 OPS 工具正文与结果存储副作用之前拒绝；Registry authority 不可用的 OPS 调用在所有模式下拒绝；Full-access 下存在 deny 或加权限时，未知能力、未安装执行保护与后台 Bash 在启动前拒绝。执行保护准备（受限 runner/profile 等）可能先于拒绝发生；代次变化或保护准备失败随后拒绝。本合同不承诺准备阶段零副作用，只承诺 OPS 业务正文不先运行再被改成拒绝。

**INV-OPS-004 原生围栏独立。** 关闭 OPS 适配不得关闭或削弱原生 fs fence、shell、PTC、PTY 或内核沙箱。OPS 适配是附加保护，不是原生围栏的替代；没有适配时原生围栏仍按本地授权合同执行。

**INV-OPS-005 执行保护生命周期与无豁免。** 拒绝 guard 属于 scope 生命周期，不依赖 process-fence 存活；卸载 fence 不能撤掉 scope guard。guard 通过可信 `tools/execute` dispatcher 观察调用（必要时 `global: true`），不根据文件名、目录名、cwd、私有 stdin、过期 launch handoff 或 mint 台账豁免维护/后台启动。marker 只证明保护组件存在，不代替 admission/profile/cap；清理先撤销 token、拒绝新调用，再排空已进入调用。

**INV-OPS-006 结果观察者不改结果。** 实时活动/结果观察者只记录证据，不得改变业务结果。指纹或快照失败时标记该次活动 incomplete 并告警，不把部分活动写成完整；resume 后历史缺少 live 证据时不参与指令投递。

**INV-OPS-007 关闭后的披露。** 关闭适配时保留原生围栏，但 OPS 自身仍可能写入显式只读附加根；该风险必须对用户可见，不得写成“关闭即保护”。启用前必须显示实验性风险与可能的功能/版本/平台限制。

**INV-OPS-008 保守子集与延期。** 当前只接受已交付的 P6 保守子集。P5 剩余能力、WW/RO 固定文件与 PTC 的正常可用性恢复、合法后台 Bash、maintenance/purge、Windows 受保护 Worker 准备与完整 OPS 兼容均无限期延后，不自动启动、不因依赖接口出现而恢复，也不得写成已实现或已稳定。

## 拒绝与失效

| 情形 | 结果 |
| --- | --- |
| 默认或未显式 `true` | 适配不启用；原生围栏保持；设置字段仍可出现，只是开关为关 |
| 缺失/已释放 Settings 服务 | 视为关闭；不隐式启用 |
| DSH `0.1.*` | 即使配置为 `true` 也不启用执行、活动或 Review 适配；不发布可编辑字段 |
| WW/RO 调用带 deny 边界 | 在 OPS 工具正文前拒绝；执行保护准备可能已发生；不通过切换 mode 或 workspaceRoot 恢复 |
| Registry authority 不可用 | 所有模式下在正文前拒绝受影响 OPS 调用 |
| Full-access 有 deny/cap 且保护未就绪 | 拒绝；未知 OPS 能力与后台 Bash 也拒绝 |
| 没有可信 Agent/Session、绕过 dispatch 或调用已过期 | 拒绝；不根据最近 Session 或 argv 补权威 |
| 结果观察者指纹/快照失败 | 业务结果不变；活动标记 incomplete 并告警 |
| 关闭适配 | 保留原生围栏；显式只读根仍可能被 OPS 写入，风险必须披露 |
| 请求 P5 延期能力 | 保守拒绝或明确不可用；不声明完整兼容 |

拒绝必须可诊断并发生在 OPS 工具正文副作用之前；保护准备本身可能已发生。不得以静默卸载 OPS、关闭整个 profile、裸启动 Worker 或临时改 mode 作为降级。

## 验证映射

| ID | 行为断言 | 实现入口 | 测试入口 | 证据状态 |
| --- | --- | --- | --- | --- |
| INV-OPS-001 | 默认关闭；仅 0.2.* 与现代 Settings 启用 | [src/ops-compatibility.ts](../../src/ops-compatibility.ts)、[src/compat/ops-settings.ts](../../src/compat/ops-settings.ts) | [tests/ops-settings.spec.ts](../../tests/ops-settings.spec.ts)、[tests/client-ops-settings.spec.tsx](../../tests/client-ops-settings.spec.tsx) | verified |
| INV-OPS-002 | 启用/关闭产生代次；模式或代次变化使待处理状态失效；Review 构建/复核失败 | [src/ops-compatibility.ts](../../src/ops-compatibility.ts)、[src/scope.ts](../../src/scope.ts)、[src/review-context.ts](../../src/review-context.ts) | [tests/ops-settings.spec.ts](../../tests/ops-settings.spec.ts)、[tests/ops-compat.spec.ts](../../tests/ops-compat.spec.ts)、[tests/auto-review/current/context.spec.ts](../../tests/auto-review/current/context.spec.ts)、[tests/auto-review/ops-context.spec.ts](../../tests/auto-review/ops-context.spec.ts) | verified |
| INV-OPS-003 | deny/失权在 OPS 正文前拒绝；Full-access 保护未就绪在启动前拒绝；准备可能已发生 | [src/compat/ops-tools.ts](../../src/compat/ops-tools.ts)、[src/scope.ts](../../src/scope.ts)、[src/process-fence.ts](../../src/process-fence.ts) | [tests/ops-compat.spec.ts](../../tests/ops-compat.spec.ts)、[tests/process-fence.spec.ts](../../tests/process-fence.spec.ts) | partial |
| INV-OPS-004 | 关闭 OPS 不影响原生围栏 | [src/ops-compatibility.ts](../../src/ops-compatibility.ts)、[src/fs.ts](../../src/fs.ts)、[src/process-fence.ts](../../src/process-fence.ts) | [tests/ops-compat.spec.ts](../../tests/ops-compat.spec.ts)、[tests/fs-parity.spec.ts](../../tests/fs-parity.spec.ts) | verified |
| INV-OPS-005 | scope-owned guard 存活；不按名称/cwd/stdin/台账豁免 | [src/scope.ts](../../src/scope.ts)、[src/process-fence.ts](../../src/process-fence.ts)、[src/compat/ops-tools.ts](../../src/compat/ops-tools.ts) | [tests/ops-compat.spec.ts](../../tests/ops-compat.spec.ts)、[tests/process-fence.spec.ts](../../tests/process-fence.spec.ts)、[tests/b9-review-regressions.spec.ts](../../tests/b9-review-regressions.spec.ts) | partial |
| INV-OPS-006 | 观察者不改结果；失败标 incomplete 并告警 | [src/instructions.ts](../../src/instructions.ts)、[src/compat/instruction-activity.ts](../../src/compat/instruction-activity.ts) | [tests/ops-activity.spec.ts](../../tests/ops-activity.spec.ts)、[tests/ops-instruction-activity.spec.ts](../../tests/ops-instruction-activity.spec.ts) | verified |
| INV-OPS-007 | 关闭风险对用户可见；启用前显示实验性风险 | [src/client/ops-settings.tsx](../../src/client/ops-settings.tsx)、[src/ops-compatibility.ts](../../src/ops-compatibility.ts) | [tests/client-ops-settings.spec.tsx](../../tests/client-ops-settings.spec.tsx) | verified |
| INV-OPS-008 | 仅保守子集；延期项不自动启动 | [src/compat/ops-tools.ts](../../src/compat/ops-tools.ts)、[ADR-0029](../decisions/ADR-0029-ops-file-authorization-and-activity-adapter.md) | [tests/ops-compat.spec.ts](../../tests/ops-compat.spec.ts) | partial |

证据状态说明：`verified` 表示存在直接断言入口；`partial` 表示覆盖依赖 OPS 宿主、真实 Worker/内核、Windows 准备或 live 平台组合。路线账本的 P6 证据是点时间记录；本表不把其升级为完整兼容或所有平台的永久承诺。

## 相关文档

- [产品定义](../requirements/product-definition.md)：能力分层。
- [本地多根需求](../requirements/local-workspace.md)：FR-LOCAL-015。
- [本地授权合同](./local-authorization.md)：scope、deny 与工具上限。
- [Agent 上下文合同](./agent-context.md)：活动证据与 resume 限制。
- [ADR-0029](../decisions/ADR-0029-ops-file-authorization-and-activity-adapter.md)：最终范围、设计理由与无限期延后清单。
- [OPS 兼容性审计](../reviews/dsh-ops-compatibility-audit.md)：点时间证据与限制。
