---
schema: 1
id: report-2026-12-08-rebaseline-closure-acceptance
type: report
status: recorded
lang: zh
date: 2026-12-08
baseline: 66522116a167c97daaf2802f944b4d2fb84397db
result: pass-with-limitations
---

# Rebaseline 收尾与 Legacy 清理：阶段验收报告

## 范围与结论

本报告记录阶段 4.5 的收尾结果：验证遗留修正、remote-tree 浏览器入口、175 条 legacy 盘点、11 份 Superseded 旧正文归档、4 组计划关闭、Agent Note 迁移、当前知识体系收口与 AS-IS 基线冻结。

结论：本机文档门禁、全量工程验证、覆盖率门禁、两个 Chromium 套件与兼容契约全部通过；`develop@66522116` 没有远端 CI 记录，平台/live 矩阵仍为 `NOT_RUN`。维护者已批准归档、删除、计划关闭与 Note 迁移的决定，本报告作为阶段验收记录提交复核；Target Architecture Design 的准入条件见文末。

本阶段未修改生产行为、产品语义、安全策略或兼容范围；改动集中在文档、测试入口、CI 布线与代码注释。

## 验证环境

- 仓库基线：`develop@66522116a167c97daaf2802f944b4d2fb84397db`；工作树包含本阶段未提交改动。
- 主机：macOS arm64（Darwin 24.6.0）。
- Node：`24.22.3`；pnpm `11.25.0`；DSH 开发 pin `0.2.3-alpha.4`。
- 内核：`kernel:probe` 报告 Seatbelt 可用；bwrap 与 Landlock 不可用。
- 远端 CI：`gh run list --commit 66522116` 无记录；workflow 只在 `main` push 与 PR 触发。最近 `main` 成功运行属于 `v0.1.26`，不是当前树证据。

## 结果与证据

### 交付物

| 交付 | 内容 |
| --- | --- |
| 验证收尾 | `build-test-release.md` 阈值改为链接验证门禁；开发索引中英同步；VR-014 关闭；验收报告残留清理；`verify:all` / `test:coverage` / CI `gate` 职责边界 |
| remote-tree 入口 | `pnpm test:remote-tree-browser`；CI `releases` job 与 panel-browser 并列；`optimizeDeps` 消除运行中 reload；本机 2/2 通过 |
| Legacy 盘点 | [175 条分类、owner、残余知识、入站引用与建议](./2026-12-08-legacy-disposition-inventory.md) |
| 历史归档 | [归档索引](../reference/historical-archive.md)；11 份旧正文改为墓碑重定向；固定提交 `66522116` 可检索完整正文；Legacy 条目 175 → 108 |
| 计划关闭 | [四组计划关闭报告](./2026-12-08-plan-closure-batch.md)；路线图与计划索引标记完成；共享 Registry 与多环境关卡保持 active |
| Agent Note | 新 [DSH 兼容性操作规则](../../.agent/note/dsh-compat-operating-rules.md)；Windows broker 迁入 [故障排查](../troubleshooting/windows-deny-broker-packaged-child.md)；note 索引迁移为 schema v1；AGENTS.md 阅读路径更新 |
| 当前知识 | requirements / architecture / contracts / reference / development / guide / troubleshooting 不再把旧正文当作当前 owner；当前事实指向 v1 owner 或归档索引 |
| 治理收口 | [AGENTS.md 精简与 ADR Schema 统一整改报告](./2026-12-08-agents-adr-governance-consolidation.md)：AGENTS 10,772 bytes / 71 非空行；AGENTS Policy Ratchet 已落地；55 份 ADR schema v1（6 份已实现 ADR 追溯接受）；54 条 ADR Legacy 条目清零 |

### 验证结果

| 命令 | 结果 |
| --- | --- |
| `pnpm docs:check` | 通过：0 errors / 0 warnings；194 份 v2 checked / 108 legacy skipped；AGENTS 预算与 Policy Ratchet 通过 |
| `pnpm agents:test` / `pnpm docs:format:test` | 24/24、9/9 通过 |
| `pnpm lint` | 0 错误；2 条既有 `require-yield` warning（未改动文件） |
| `pnpm imports:check` | 通过；两个已知运行时环不变 |
| `pnpm typecheck` / `pnpm build` | 通过 |
| `pnpm licenses:check` | `THIRD_PARTY_LICENSE is current` |
| `pnpm kernel:probe` | Seatbelt ok；bwrap/Landlock 本机不可用 |
| `pnpm test` | 3,314 passed / 423 skipped / 0 failed（3,737 收集） |
| `pnpm smoke` | compose 58/58、behavior 137/137、journey 98/98，0 skipped |
| `pnpm pack:check` / `pnpm smoke:packed` | 414 members；packed behavior 136 passed / 0 failed |
| `pnpm auto-review:fork` / `pnpm smoke:auto-review` | fork 校验通过；web/headless × 开关四车道通过 |
| `pnpm test:coverage` | 通过：statements 72.02 / branches 66.74 / functions 75.07 / lines 76.15；五个分组达标 |
| `pnpm test:panel-browser` | 1 文件 / 3 用例通过 |
| `pnpm test:remote-tree-browser` | 1 文件 / 2 用例通过 |
| `pnpm compat:check` | 29 本地 / 8 SSH / 14 Auto Review 与安装树一致 |
| 远端 CI | **NOT_RUN**（`develop@66522116` 无记录） |

### 合同与兼容矩阵

- 8 份合同、77 条 `INV-*`：61 `verified` / 16 `partial` / 0 `unverified`。
- 16 条 `partial` 仍受真实 SSH/SFTP、Windows/WSL 实机、Linux 内核方言、OPS 宿主或生产语言服务器限制；本阶段没有把它们升级为 `verified`。
- 兼容矩阵仍为 29/8/14；开发 pin `0.2.3-alpha.4`；未改变支持范围。

### AS-IS 基线入口

- 代码与工作树：`develop@e06d73b64c748b963df9c5b0ee6b77f1ba9bd7cb` 加阶段 4.5 收口改动；AS-IS 收口提交为 `2bca40ecc37eb48478d568f5e5027207caa7256f`。
- 产品定义：[product-definition.md](../requirements/product-definition.md)。
- 领域模型：[domain-model.md](../reference/domain-model.md)。
- 合同：[contracts/README.md](../contracts/README.md)。
- 技术参考：[reference/README.md](../reference/README.md)。
- 兼容矩阵：[compatibility-matrix.md](../reference/compatibility-matrix.md)。
- 验证证据：[verification-baseline.md](./2026-12-08-verification-baseline.md)、本报告与[Stage 4.5 最终收尾与 Readiness](./2026-12-08-stage-4-5-final-closure-and-readiness.md)。
- Legacy 处置：[legacy-disposition-inventory.md](./2026-12-08-legacy-disposition-inventory.md) 与[归档索引](../reference/historical-archive.md)。

### 2026-12-08 收口补记

维护者已验收 Stage 4.5 并授权提交；三份 Stage 4.5 计划关闭为 `completed`，RM-0009 更新为 `completed`。最终门禁在同一候选上全部通过：`verify:all`、覆盖率、两个 Chromium 套件与 `compat:check`。AGENTS Policy Ratchet 与审计 F-01–F-15 有限复核见[Stage 4.5 最终收尾与 Readiness](./2026-12-08-stage-4-5-final-closure-and-readiness.md)。平台矩阵、live SSH、Electron/GUI 与远端 CI 仍为 `NOT_RUN`。

## 限制与未验证项

- 未运行 Linux/Windows/WSL 原生矩阵、live SSH、Electron/GUI、Desktop 原生保存对话框或独立 OS 进程矩阵；历史绿测不自动代表当前 HEAD。
- `develop@66522116` 没有远端 CI 记录；本机通过不等于 CI `gate` 通过。
- 旧需求/旧架构与当前 owner 的外部一致性审计仍未完成；本阶段只做归档、替代关系与链接收口，没有逐条重审历史语义。
- 归档正文的更深诊断细节只能通过固定 commit 读取；墓碑重定向页不承载规范正文。
- 16 条 `partial` 合同不变量、两个运行时环、manifest 无字节上限、`single` backend 的 `backup-and-skip` 差异、面板响应弱校验与 TUI soak 暂缓仍是已知技术债。
- ADR 迁移的语义审计、ADR-0029 历史状态表述、ADR-0039 附录拆分与 ADR-0043/0044 接近上限等细节见[治理报告](./2026-12-08-agents-adr-governance-consolidation.md)。
- 维护者已授权提交本阶段收尾；未授权 push、tag 或 release，未启动 Target Architecture Design。

## 后续事项

### Target Architecture Design 准入条件

1. 维护者已接受本报告、[阶段计划](../plans/completed/2026-12-08-rebaseline-closure-and-legacy-cleanup.md)、[Legacy 盘点](./2026-12-08-legacy-disposition-inventory.md)与[计划关闭报告](./2026-12-08-plan-closure-batch.md)（2026-12-08）。
2. 本阶段改动按维护者授权提交；AS-IS 收口 commit 写入[最终收尾与 Readiness](./2026-12-08-stage-4-5-final-closure-and-readiness.md)与路线图。
3. 目标架构讨论不得把 16 条 `partial`、平台 `NOT_RUN` 或历史绿测当作当前运行时通过。
4. 目标架构不得静默改变授权、安全边界、默认关闭状态或精确支持矩阵；涉及这些内容的提案走 ADR 与维护者对齐。
5. 未解决的旧/新一致性审计、Agent Note 历史测量、平台矩阵与 CI 覆盖作为输入，不作为已完成的承诺。

### 未关闭事项

- 共享 Registry 的真实 TUI/报告环境长跑仍待复测。
- SSH 稳定化（RM-0005）与 Windows/WSL 平台矩阵仍按既有门槛推进。
- 旧/新文档外部一致性审计仍待维护者安排。
