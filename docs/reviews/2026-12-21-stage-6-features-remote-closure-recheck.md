---
schema: 1
id: review-2026-12-21-stage-6-features-remote-closure-recheck
type: review
status: recorded
lang: zh
date: 2026-12-21
baseline: 6e9312d94b1e544afd364a3f5be9c5fe948e76cf
result: pass-with-limitations
---

# S6-5 整改候选关闭复审

## 范围与结论

按[阶段计划](../plans/completed/2026-12-20-stage-6-features-remote-plan.md)复核[上一轮三项 P1](./2026-12-21-stage-6-features-remote-final-review.md)、扩展迁移核对发现的连接失效问题和[六域组合](../architecture/features-remote.md)。结论为 **PASS WITH LIMITATIONS**。本轮未发现剩余阶段阻塞，建议维护者授权正式关闭 S6-5。保留当前 pending 登记，不据此激活 S6-6 或授予产品认证。

候选为 feat/refactor-features-remote 的 `6e9312d94b1e544afd364a3f5be9c5fe948e76cf`，树 `5afbca1da0fe521bdad76cc5d8f9183e92bee315`。首次整改 `5f7f26c8` 的两条工作流在追加修复后取消，旧树与新树交叉采集造成的本地覆盖率映射冲突已由固定源码全量重跑排除。以下结果仅计入最终 SHA。

## 发现

| 核查项 | 复核依据及结论 |
| --- | --- |
| P1 确认归属 | [组合根](../../packages/distribution/src/internal/feature-composition.ts)删除全局首个回调选择，按请求保存发起贡献。受保护 Settings 计划由同一贡献展示、确认或取消。覆盖不同贡献共享同一会话、关闭后的迟到答复、无 provider、交互、取消、重放、拒绝、过期和会话替换。失败前后检查真实 Authority 无新增授权。通过 |
| P1 授权范围 | 计划披露跨会话持久性、失效和逐会话准入。[组合测试](../../tests/integration/features-composition.integration.spec.ts)验证同主根新会话可读、异主根不可见、撤销后同主根重读为 revoked。通过 |
| P1 ACC-REMOTE-019 | 三条来源均指向实际注册工具、Host 面板和固定失败日志的敏感标记回归。模型侧捕获工具定义及结果组成的工具消息，面板侧检查状态、授权列表及调用失败，日志侧核对两次固定错误事件。原有真实子进程截断测试保留，关联 ACC-REMOTE-002 第 2 条。新增[登记自检](../../tests/entry-migration.test.mjs)检查三条来源与运行观察一致。通过 |
| 扩展发现 ACC-REMOTE-022 | 先复现以相同参数和旧标识重建后授权意外恢复。[连接保存](../../packages/features/src/remote.ts)在 Authority 模式下由 Host 分配新标识，幂等保存保留旧记录。重建或配置改回仍 withheld，复制在打开句柄前被拒绝，重新确认后才恢复。通过 |

## 证据与复现

- [完整 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50805690830) attempt 1，41/41 成功，唯一 [gate](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50805690830/job/156851953687) 成功。包括 releases、Node 26.13.1、两个浏览器套件、平台安全和 Authority 作业。
- 用 `gh run download 50805690830 -p 'authority-runtime-*'` 核对 Linux、macOS、Windows 的 s6-5-stage-exit.json。各自 PASS，共享 62/62、运行义务 8/8、运行测试 35/35、到期 175/175、新增 8/8。VOR-16 覆盖 Host、Files 与授权代次，VOR-17 覆盖 OPS 和 Review 独立失效，并核查 Context、Worktree、Remote、文件系统、Git、SSH 六组运行义务。
- 用 `gh run download 50805690830 -p 'ci-group-*'` 核对 32 组中的 result.json 和 vitest-cases.json。按 SHA、镜像、组、版本及测试身份核查。ubuntu-latest、ubuntu-22.04、macos-latest、windows-latest 各 29 个不同版本，版本集合相同，116 个组合均成功。Node 22.19.0、24.9.0、24.22.3 分别为 76、28、12 条。每份实际通过全部 35 项运行测试和 62 项新增入口测试。
- 对比 e4a9bbe5 的[迁移登记](../../scripts/acceptance/entry-migration.json)，86 条校正目标测试路径或名称，未改变历史来源、用例和分母。175 条对应 100 个用例、113 个不同测试组合。按文件及测试名匹配通过记录，每版本 ubuntu-latest 命中 174 条、Windows 171 条、另两镜像各 170 条。差异为原生 Windows 枚举 1 条及完整车道的八语键检查 4 条。每版本跨适用车道合计覆盖全部 175 条。执行身份与行为匹配分别核查，保留原始用例的负路径和后续制品责任。
- [Windows 专项](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50805689122) attempt 1，4/4 成功。用 `gh run download 50805689122` 比较四份 identity.json 的 SHA 与树。Windows Server 2025、Node 24.22.3、DSH 0.2.3-alpha.4。native 全测和覆盖率各 4395 通过、554 跳过、0 失败，单独阶段退出 35/35。reconstructed.json 中三个新增回归和 WSL 枚举均实际通过。
- Windows 的 openssh-live、password-live、bridge-live 分别通过 8、7、22 项。s65-live 1 通过、9 跳过，实际部署 WSL2 Bridge 并退役本机后端。switch-live 4 通过、2 跳过，实际覆盖单字节下载、B→C→B 旧句柄退役、确认后证明漂移及 Helper 单次票据。
- 本地固定 SHA 执行 `pnpm acceptance:stage-exit --stage S6-5`、定向 Vitest（299 通过、4 跳过）、验收自检（96/96）、登记、日常迁移、证据、矩阵、类型、私有包构建与检查、导入、兼容、文档、资源和打包检查。lint 2 条既有警告，资源检查 4 条警告。完整覆盖率合并通过，features-s65 行 82.90%、语句 74.89%、函数 88.63%、分支 66.98%。仅对 smoke 子进程去除不完整的 GIT_CONFIG_COUNT，三组通过 58、137、98 项。

## 限制

模型侧观察到私有工具边界，未向外部模型发送请求。Windows 使用隔离测试资源，跳过项未计为通过。迁移登记可追踪至已执行回归，不能据此推断所有平台均执行了全部交互。真实 Desktop/TUI 制品、双制品一致性与认证矩阵仍属[下一阶段](../plans/active/2026-12-14-stage-6-implementation-plan.md)。41 条下游映射 NOT_RUN，正式证据 0/287，certification=false。

## 处置与复核

以本页候选 SHA 为关闭审批对象，保留[上轮复审](./2026-12-21-stage-6-features-remote-final-review.md)的历史结论。本页是验证后新增的记录，未纳入被测提交。若候选实现、测试或登记再次变化，须对新 SHA 重取完整证据。
