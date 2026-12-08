---
schema: 1
id: ref-historical-archive
type: reference
status: historical
lang: zh
date: 2026-12-08
---

# 历史归档索引

## 范围与适用版本

本文记录 2026-12-08 阶段 4.5 归档的旧文档与历史计划。归档对象是**已 Superseded 的旧正文**，不是当前行为合同；当前事实以各自的 schema v1 owner 为准。

不可变快照：`66522116a167c97daaf2802f944b4d2fb84397db`（归档前最后一个包含完整正文的提交）。检索命令：

```sh
git show 66522116a167c97daaf2802f944b4d2fb84397db:<path>
```

原路径保留一个 schema v1 的简短重定向页，因此历史文档中的入站链接仍可解析；重定向页不承载规范正文。

## 技术参考

### 已归档的旧正文

| 原路径 | 最后完整提交 | 分类 | 当前 owner | 归档说明 |
| --- | --- | --- | --- | --- |
| `docs/requirements/multi-root-workspace.md` | `66522116` | Superseded | [产品定义](../requirements/product-definition.md)、[本地多根需求](../requirements/local-workspace.md)、[SSH 需求](../requirements/remote-environments.md) | MVP/v0.1.1 范围、历史限制与可行性理由；决策见 ADR-0001/0002 |
| `docs/architecture/multi-root-workspace.md` | `66522116` | Superseded | [本地架构](../architecture/local-workspace.md)、[Agent 上下文](../architecture/agent-context.md)、[Files](../architecture/file-browsing-providers.md)、[SSH](../architecture/remote-environments.md) | 历史设计、被否决方案与理想上游 seam；当前结构以上述架构为准 |
| `docs/development/plugin-development-workflow.md` | `66522116` | Residual/Historical | [构建测试流程](../development/build-test-release.md)、[验证门禁](../development/verification-gates.md)、[发版流程](../development/release-workflow.md) | 升级流程、冒烟细节、环境变量、Windows 验证与 TUI soak 已迁移；逐版本矩阵保留为历史 |
| `docs/guide/user/ssh-remote-environments.md` | `66522116` | Superseded | [SSH 概览](../guide/user/ssh-remote-overview.md)、[SSH Files](../guide/user/ssh-remote-files.md) | 旧逐字段指南；用户操作以拆分后的两篇为准 |
| `docs/guide/user/ssh-remote-environments.en.md` | `66522116` | Superseded | 同上 | 英文旧指南；与中文版同时归档 |
| `docs/reference/ssh-remote-environments.md` | `66522116` | Residual | [配置参考](./configuration.md)、[持久化](./persistence-and-migrations.md)、[协议](./protocols-and-interfaces.md)、[SSH 架构](../architecture/remote-environments.md) | 托管 `ssh_config`/Include、依赖修复、清理与传输语义已迁移；更深诊断细节保留在归档快照 |
| `docs/reference/multi-environment-control-plane.md` | `66522116` | Historical/Residual | [SSH 架构](../architecture/remote-environments.md)、[协议](./protocols-and-interfaces.md)、[持久化](./persistence-and-migrations.md) | 部署清单、远端记录域与 remote-2 细节；team/hardened/broker 为历史设计 |
| `docs/reference/multi-root-skills-seams.md` | `66522116` | Historical | [Agent 上下文架构](../architecture/agent-context.md)、[Agent 上下文合同](../contracts/agent-context.md)、[上游接缝](./upstream-integration-seams.md) | 上游 Skills 接缝调研；当前行为以合同与架构为准 |
| `docs/reference/auto-review-compatibility.md` | `66522116` | Historical | [Auto Review 合同](../contracts/auto-review.md)、[Auto Review 迁移](./auto-review-0.2.2-migration.md) | 点时间接缝调研；当前合同与迁移审查为准 |
| `docs/reference/multi-root-workspace-research.md` | `66522116` | Historical | ADR-0001/0002/0003、[上游接缝](./upstream-integration-seams.md) | 官方 Workspace/Sandbox/插件体系历史快照；不作为当前事实 |
| `docs/troubleshooting/dependency-security-alerts.md` | `66522116` | Historical | [依赖安全审计](./dependency-security-audit-2026-10-30.json)、[实现依赖](./implementation-dependencies.md)、`SECURITY.md` | 2026-10-30 的 CVE 与上游 pin 快照；当前安全策略以 SECURITY 与 CHANGELOG 为准 |

### 保留在 `docs/plans/active/` 的历史总账

以下正文体量大、被不可改写的 ADR 与历史计划引用，且 schema v1 的 completed 计划要求 frontmatter、`acceptance`、`closure_report` 与 ≤24 KiB，因此不移动、不改写；路线图与[计划关闭报告](../reports/2026-12-08-plan-closure-batch.md)记录其完成状态：

- `2026-11-25-windows-ssh-initiator.md` 与 `2026-11-25-windows-ssh-initiator-report.md`（含英文对）
- `2026-12-06-windows-personal-store-bootstrap.md` 与 `2026-12-06-windows-personal-store-bootstrap-report.md`
- `2026-12-06-windows-wsl-direct-init.md`
- `2026-11-28-remote-file-browsing-parity.md`
- `2026-09-12-multi-root-workspace.md`（历史进度总账，保持 active/ 作为逐版本证据）
- `2026-10-30-shared-registry-authority.md`（仍有真实 TUI soak 待办）
- `2026-11-06-multi-environment-gates.md`（SSH 稳定化仍未完成）

### 原位置保留、不归档的材料

已接受 ADR、评审、上游迁移审查、原始平台/探针证据与 CHANGELOG 保持在原位置；它们是历史决策与点时间证据，不是当前规范正文。

## 来源与验证

- 归档快照：`66522116a167c97daaf2802f944b4d2fb84397db`。
- 盘点依据：[Legacy 处置盘点](../reports/2026-12-08-legacy-disposition-inventory.md)。
- 当前 owner 链接由 `pnpm docs:check` 校验；重定向页与归档索引本身也参与链接检查。
- Legacy Ratchet：被归档的原条目已从 `.agent/docs-policy/legacy.json` 删除；未刷新任何旧哈希。

## 限制

- 归档正文只能通过 Git 快照读取，不在工作树中直接可读。
- 保留在 `active/` 的历史总账是 provenance，不是可执行计划；其完成状态以路线图与关闭报告为准。
- 本索引不重新解释历史结论；当前事实仍以各 owner 为准。
