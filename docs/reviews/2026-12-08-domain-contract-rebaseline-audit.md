---
schema: 1
id: review-2026-12-08-domain-contract-rebaseline-audit
type: review
status: recorded
lang: zh
date: 2026-12-08
baseline: 94b5d3fb834465cf390c79c9e3bd05cc5f8d3541
result: fail
---

# 领域与合同重建：外部审计结论

## 范围与结论

外部审计对象为 2026-12-08 Domain & Contract Rebaseline 的文档交付（基线 `develop@94b5d3fb`，工作树变更）。结论：**需修订后再验收**。未发现 Critical / High；15 项 Medium、6 项 Low。主要问题为合同表述强于实现、验证映射不够直接、需求追踪未完全双向，以及个别当前需求与领域模型冲突。

审计为静态审计；未修改文件，未运行全量测试、平台矩阵或 live 验证。本记录列出发现与当前处置；修订后需重新复核。

## 发现

### Medium

| ID | 位置 | 发现 | 处置 |
| --- | --- | --- | --- |
| M-01 | `requirements/product-definition.md` | Primary Root 仍写 `workspace.path` 与 canonical 主根，和 DCR-001/领域模型冲突 | 已改为 Session origin（`session.header.cwd` 原始拼写）；补充无 origin 的兼容回退；链接领域模型与 INV-LOCAL-011 |
| M-02 | `reference/domain-model.md`、`contracts/local-authorization.md` | 未标注 v0.1.14 及更早存储的 canonical-key 一次性迁移窗口 | 领域模型与 INV-REG-003 已注明例外，并说明不是当前身份规则；R-01 又修正空记录 key 语义 |
| M-03 | `requirements/remote-environments.md` | “为远端根设置权限”与远端无逐根三态冲突 | 已改为选择允许动作、传输方向与 Files 断言 |
| M-04 | `contracts/ops-compatibility.md` | “拒绝先于副作用”覆盖了保护准备阶段，强于实现 | 已收窄为 OPS 工具正文/结果存储副作用之前；明确准备可能已发生 |
| M-05 | `contracts/ops-compatibility.md` | 把默认关闭与“不发布可编辑字段”合并 | 默认行改为字段仍可出现；不发布字段仅保留在 `0.1.*` 行 |
| M-06 | `contracts/ops-compatibility.md` | Review 快照失效缺少直接测试映射，措辞过强 | 补充 Review 测试入口；措辞改为构建/复核期间代次变化导致失败 |
| M-07 | `contracts/auto-review.md` | “缺失 live Session 拒绝”强于实现（未查询 live store） | 已收窄为缺失 Agent/session 对象；明确 live-store 成员资格不是当前检查 |
| M-08 | `contracts/worktree.md`、`guide/user/worktree-suggestions.md` | 笼统排除 `--separate-git-dir`，与派生 linked worktree 支持不符 | 已区分主 checkout 本身与派生 B 候选；补充 A 候选路径歧义披露 |
| M-09 | `guide/user/worktree-suggestions.md` | 把普通分支切换写成确认失效条件 | 已按 R-02 收窄为仅主 checkout 的 common HEAD 分支切换不失效；linked primary 或候选 worktree 的绑定 admin HEAD 变化仍失效 |
| M-10 | `reference/domain-model.md` | 把 Host 内存 `seen/offered` 写成 sidecar 持久状态 | 已改为 sidecar 持久化 ignore/snooze/B 映射；seen/offered 为 Host 内存 |
| M-11 | `contracts/worktree.md` | 线协议遗漏 `fresh`、`snooze`、`accesses` 等字段 | 已补全字段与端点适用范围 |
| M-12 | `contracts/worktree.md` | 声称 Host 与浏览器双端校验响应 | 已改为请求双端校验、响应浏览器校验；Host 直接返回服务结果 |
| M-13 | `contracts/worktree.md` | 三条验证映射未指向直接断言 | 已改用 `worktrees-discovery`、`client-worktree`、`worktrees-audit-regressions`、`worktrees-owner` 等直接入口 |
| M-14 | `contracts/worktree.md`、`reference/domain-model.md`、`guide/user/worktree-suggestions.md` | 将 Proposed 的 ADR-0045 与已接受 ADR-0039 并列 | 维护者确认转为 Accepted；ADR-0045 已迁移为 schema v1、从 `legacy.json` 删除条目，引用处的 Proposed 限定已移除 |
| M-15 | 计划、报告 | “双向追踪”覆盖了全部 86 个 ID，实际 AC 未反向进入合同 | 已改为 PRD/FR/NFR 双向、AC 由需求侧验收表链接合同验证/证据；G-DCR-04 措辞同步 |

### Low

| ID | 位置 | 发现 | 处置 |
| --- | --- | --- | --- |
| L-01 | 报告、计划 | 文档计数漂移（83 vs 84） | 最终计数改为 86 checked / 175 legacy skipped |
| L-02 | `requirements/remote-environments.md` | FR-REMOTE-003 映射到不相关合同 | 已补 `ssh-dependency-operation` 源码与测试入口 |
| L-03 | SSH 合同、需求 | 连接/密钥管理缺少直接不变量 | 已新增 INV-REMOTE-011/012：扫描返回 1–16 个候选；保存/连接要求唯一密钥；R-03 关闭 |
| L-04 | 11 份英文索引 | 删除重复选择行后留下双空行 | 已统一为一个空行 |
| L-05 | 上一阶段计划 | RB-008 表格仍为 decided，正文为 applied | 表格改为 applied |
| L-06 | `requirements/product-definition.md` | 旧架构链接仍标为“当前” | 改为本地核心架构；旧架构标注历史审计基线 |

### 复核轮次（2026-12-08）

| ID | 位置 | 发现 | 处置 |
| --- | --- | --- | --- |
| R-01 | `reference/domain-model.md`、`contracts/root-registry.md` | legacy 迁移的空记录 key 写反：实际旧 canonical key 保留，原始拼写 key 清空后保留空记录 | 两处已改为“旧 canonical key 保留不动；原始拼写 key 清空后保留空记录”；M-02 随 R-01 关闭 |
| R-02 | `guide/user/worktree-suggestions.md` 及英文对 | 把 common HEAD 特例扩大为所有分支切换 | 已收窄：仅主 checkout 的 common HEAD 分支切换不失效；linked primary 或候选 worktree 的绑定 admin HEAD 变化仍失效；M-09 随 R-02 关闭 |
| R-03 | `contracts/remote-environments.md` | 扫描被错误要求“恰好一个密钥” | 已拆分：INV-REMOTE-011 扫描返回 1–16 个候选；INV-REMOTE-012 保存/连接要求唯一可解析密钥且指纹一致；L-03 随 R-03 关闭 |
| R-04 | `requirements/product-definition.md`、`reference/domain-model.md` | 新 SSH 不变量未进入反向链接 | PRD-012 与领域模型来源改为 INV-REMOTE-001–012；FR-REMOTE-002 明确链接 INV-REMOTE-011/012 |

## 证据与复现

- 审计基线：`develop@94b5d3fb834465cf390c79c9e3bd05cc5f8d3541`；工作树变更。
- 审计证据：`src/roots.ts`、`src/compat/session-directory.ts`、`src/registry.ts`、`src/process-fence.ts`、`src/compat/ops-settings.ts`、`src/review-context.ts`、`src/worktrees*`、`src/remote/personal-*`、相关测试；逐项行号见审计原文。
- 修订后检查：`pnpm docs:check`、`pnpm docs:format:test`、`git diff --check`；必要时复核精确行与直接测试入口。文档修复不需要平台矩阵或全量测试。
- 本轮未运行全量测试、平台矩阵或 live 验证；本记录不是运行时验收。

## 处置与复核

- M-01–M-13、M-15、L-01–L-06 已按上表修订；R-01–R-04 已按复核表修订。
- M-14 已由维护者确认为 Accepted；ADR-0045 迁移为 schema v1、状态改为 accepted，并从 `.agent/docs-policy/legacy.json` 删除条目；合同、领域模型与指南中的 Proposed 限定已移除。
- 修订后已执行 `pnpm docs:check`（86 checked / 175 legacy skipped）、`pnpm docs:format:test`（8/8）、`git diff --check`（通过）；聚焦复核 `tests/ssh-environment.spec.ts`、`tests/worktrees-discovery.spec.ts`、`tests/auto-review/ops-context.spec.ts`：3 文件、68 passed；`tests/windows-openssh-runtime.spec.ts`：3 passed / 35 skipped（平台 lane 跳过）。
- 外部复核完成；R-01–R-04 已修复。维护者已于 2026-12-08 验收当前整改；计划移入 `completed/`，闭包报告为 `report-2026-12-08-domain-contract-rebaseline`。
