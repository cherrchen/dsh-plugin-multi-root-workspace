---
schema: 1
id: report-2026-12-08-documentation-rebaseline
type: report
status: recorded
lang: zh
date: 2026-12-08
baseline: b02b81e82b2b64b65c0a1f4140334a301f0de26b
result: pass-with-limitations
---

# 文档体系重建：批次记录与审计映射

## 范围与结论

本报告记录 2026-12-08 文档体系重建（project-rebaseline）已完成的批次、新旧文档映射、验证结果与未完成项。结论：产品定义、需求、合同、架构、路线图与索引已完成首轮 v2 重建；旧需求/旧架构/旧开发工作流/旧 SSH 指南按维护者决定保留为 legacy 审计基线，正文未迁完的部分仍标记为 legacy。

## 验证环境

- 基线提交：`b02b81e82b2b64b65c0a1f4140334a301f0de26b`（`develop`，2026-12-08）。
- 工具：pnpm `11.25.0`；Node 按 `package.json` 要求。
- 文档门禁：`pnpm docs:check`（`scripts/check-docs.mjs` + `scripts/check-docs-format.mjs`）。
- 测试：本轮文档重建未改生产代码；合同相关测试在批次 2 运行一次（见“结果与证据”）。

## 结果与证据

- `pnpm docs:check`：通过；78 份 schema v1 文档 checked，176 份 legacy skipped。
- `git diff --check`：通过。
- 核心合同测试：9 文件，357 passed / 3 skipped。
- Agent 上下文测试：7 文件，122 passed / 1 skipped。
- 远端单元测试：7 文件，156 passed。
- 未运行：全量 `pnpm test`、live SSH、Windows/WSL 实机、跨进程 e2e。

新旧映射（旧文档保留为 legacy 审计基线；新文档为当前 owner）：

| 旧文档 | 新 owner / 处置 |
| --- | --- |
| `docs/requirements/multi-root-workspace.md` | `requirements/product-definition.md`、`local-workspace.md`、`remote-environments.md`、`contracts/*`；旧文保留 |
| `docs/architecture/multi-root-workspace.md` | `architecture/local-workspace.md`、`agent-context.md`、`remote-environments.md`、`contracts/*`；旧文保留 |
| `docs/architecture/file-browsing-providers.md` | 已迁移为同路径 v2；行为合同见 `contracts/files-browsing.md` |
| `docs/architecture/registry-authority-service.md` | 已迁移为同路径 v2；合同见 `contracts/root-registry.md` |
| `docs/architecture/remote-file-preview.md` | 已迁移为同路径 v2；合同见 `contracts/files-browsing.md` |
| `docs/development/plugin-development-workflow.md` | `development/build-test-release.md`；旧文保留为详细历史/审计基线 |
| `docs/guide/user/workspace-command.md` 等 7 篇 | 已迁移为 v2 guide（中英对） |
| `docs/guide/user/ssh-remote-environments.md` | 拆分为 `ssh-remote-overview.md` 与 `ssh-remote-files.md`；旧文保留为审计基线 |
| `docs/troubleshooting/unsupported-dsh-release.md` | 已迁移为 v2 |
| 其余 `docs/troubleshooting/*` | 已迁移为 v2；`dependency-security-alerts.md` 保留为历史依赖审计 |
| `docs/reference/*` 版本审查与大体积证据 | 保留 legacy；当前支持矩阵见 `guide/installation.md` 与 `src/compat/dsh-version.ts` |
| `docs/plans/active/2026-09-12-multi-root-workspace.md` | 历史进度账本；当前状态见 `roadmap/current.md` |
| `docs/decisions/ADR-*.md` | 历史决策，保持原样；新决策使用 v2 模板 |

### Legacy 清理扫描（2026-12-08）

扫描方法：读取 `.agent/docs-policy/legacy.json` 的全部条目，解析仓库内所有 Markdown 链接并把相对目标解析为仓库路径，排除自引用后统计每个 legacy 文件的 inward link。

- 扫描时 legacy 177 项；其中 7 项零 inward link：`docs/reference/remote-f13-probe-20261111/{audit.jsonl.1,audit.jsonl.2,audit.jsonl.3,broker-output.txt,client.py,orchestrator.py}` 与 `docs/reference/remote-profile-audit-20261111.mjs`。它们都是 live/取证证据，按清理边界保留。
- 其余条目为已接受 ADR、历史计划、评审、当前技术 reference、Agent notes、旧需求/旧架构/旧开发工作流/旧 SSH 指南或历史依赖审计，均在“继续保留/必须保留”范围，或仍有 inbound link。
- 结论：没有同时满足“已迁移”与“无引用且不属于保留范围”的条目；本轮**不删除任何 legacy 条目**。
- 实际清理动作：将 `docs/development/release-workflow.md` 迁移为 v2（同路径，链接不变），legacy 177 → 176；并修正 installation 对旧开发工作流的链接。

## 限制与未验证项

- 旧文档未逐字迁移；外部审计需按上表对比新旧一致性，差异进入后续修订。
- SSH 指南拆分后的新文档是当前 owner，旧详细指南仍可能包含新文档未覆盖的字段级说明。
- `dependency-security-alerts.md` 与 `docs/reference/*` 的版本审查/大体积证据保留为历史参考；引用时须按历史材料对待。
- 代码测试只运行了合同相关子集；平台、live 与全量矩阵未在本轮重跑，不能视为运行时验收。

## 后续事项

1. 外部审计新旧文档一致性，记录差异。
2. 按外部审计结果收敛必要的 reference；历史依赖审计保持原样。
3. 根据审计结果修订新 owner；旧文档保持不改写。
4. 最终基线与提交由维护者另行批准。
