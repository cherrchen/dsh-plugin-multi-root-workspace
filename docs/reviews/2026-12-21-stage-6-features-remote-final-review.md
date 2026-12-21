---
schema: 1
id: review-2026-12-21-stage-6-features-remote-final-review
type: review
status: recorded
lang: zh
date: 2026-12-21
baseline: e4a9bbe5050cf5a41af108894bdb03ebd0fc9d92
result: blocked
---

# S6-5 最终候选独立复审

## 范围与结论

对照[阶段计划](../plans/completed/2026-12-20-stage-6-features-remote-plan.md)、[六域装配](../architecture/features-remote.md)、[Host 冻结设计](../target/architecture/hosts-v1.md)和[上轮复审](./2026-12-20-stage-6-features-remote-recheck.md)，核查 feat/refactor-features-remote 的候选树 `ecfc7d920c4eab30b4a2e6262097f7af7497c550`。同提交工程门禁通过，Windows 原生及隔离远端正向证据已补齐至下述范围。正式关闭建议 **BLOCKED**，保留 S6-5 pending。

## 发现

1. **P1，确认回调缺少发起端归属。** [组合根](../../packages/distribution/src/internal/feature-composition.ts#L1757)将每个 Host 贡献的确认函数追加到同一数组，[绑定时](../../packages/distribution/src/internal/feature-composition.ts#L736)永远取第一项。先后挂载 A、B 后，B 发起绑定会把计划和决定权交给 A 的回调。数组没有按贡献注销的路径。提交前复核 B 的 origin 仍然存活，无法证明 A 的回调属于 B。该结论来自控制流，未观察到实际越权写入。另一个分支中，标准 [ManagedHost](../../packages/distribution/src/bootstrap.ts#L1023) 始终提供方法，缺少底层 provider 时返回 confirmation-required，因此不会进入 waitForProtectedBindConfirmation，受保护的 remote.bind.confirm 也没有待确认项。缺通道拒绝符合安全要求，不能据此宣称备用通道已走通。[组合测试](../../tests/integration/features-composition.integration.spec.ts#L756)直接注入 confirmBinding，绕过了上述选择逻辑。
2. **P1，确认描述缩小了授权范围。** [确认后果](../../packages/distribution/src/internal/feature-composition.ts#L753)声称动作仅授权给当前会话。实际 [saveGrant](../../packages/features/src/remote.ts#L1339) 持久化工作区记录，[Owner](../../packages/authority/src/owner.ts#L1183)按工作区筛选，[读取投影](../../packages/features/src/remote.ts#L1312)填入本次请求的 origin。同工作区其他合格会话能重新取得该投影，仍须通过各自准入。应按实际范围说明持久性、失效与撤销，保留工作区语义。用同主根新会话、不同主根、撤销后重读核实。
3. **P1，迁移证据存在明确错配。** [ACC-REMOTE-019](../../scripts/acceptance/cases/5f-c-feature.json#L49)要求在模型请求、面板投影、日志三个观察点检查敏感标记。[三条到期映射](../../scripts/acceptance/entry-migration.json#L11094)均指向[子进程输出测试](../../tests/integration/features-remote.integration.spec.ts#L802)，仅检查正常退出及标准流。[诊断净化单测](../../tests/contracts/features-remote.spec.ts#L2225)覆盖固定错误映射，仍缺三个观察点与对应断言的可追踪关系。此发现涉及证明充分性，未发现凭据实际泄漏。

## 证据与复现

- [完整 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50756464795) 41/41 成功，含 [gate](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50756464795/job/156676973444)。用 `gh run download 50756464795 -p 'authority-runtime-*'` 分别读取 Linux、macOS、Windows 的 s6-5-stage-exit.json。三份均为 PASS，共享断言 62/62、运行义务 8/8、测试 32/32、到期 175/175、新增 8/8。VOR-16 覆盖 Files 与 Host 路由，VOR-17 覆盖 OPS 与 Review 独立失效，另含 Context、Worktree、Remote 及文件系统、Git、SSH 适配器。
- [Windows 专项](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50756434250)四份 identity.json 与候选 SHA、树一致。Windows Server 2025、Node 24.22.3、DSH 0.2.3-alpha.4，native 全测及覆盖率各 4392 通过、554 跳过、0 失败。openssh-live 8 项、password-live 7 项、bridge-live 22 项通过。s65-live 实跑 WSL2 部署与退役 1 项、跳过 9 项，switch-live 实跑单字节下载、B→C→B 活动句柄、确认后漂移、单次票据 4 项、跳过 2 项。既有后端与私有组合根的证据分别计入。
- 本机 `pnpm acceptance:stage-exit --stage S6-5` 沙箱内首次因监听 EMFILE、回环 SFTP 通道关闭失败，沙箱外同命令通过。用 Vitest JSON 按文件和测试名比对[登记](../../scripts/acceptance/entry-migration.json)，175 条涉及 100 个用例、91 个不同文件与测试名组合。本地定向运行 277 通过、4 跳过，命中 90 个组合，余下 Windows 发行版枚举与缺失拒绝在 native 的 reconstructed.json 中通过。新增入口六域各 10 个名称均命中，另跑 [适配器合同](../../tests/contracts/adapters-feature-ports.spec.ts) 8/8 通过。

## 限制

逐项核对了测试执行身份，语义复核重点为历史阻塞项和高风险路径。未逐条证明所有历史行为等价。Windows 证据来自同提交产物，本机未独立搭建 Windows 或远端。S6-6 的 41 条后续映射及正式认证 0/287、certification=false 符合阶段边界，不构成本次阻塞。

## 处置与复核

绑定确认应由发起贡献持有或由明确的受信 Host 统一处理。补测双贡献、关闭与迟到确认、无 provider、拒绝和过期，检查失败时无授权写入。修正确认范围及迁移关联，核对复用同一测试的其他映射。按[验证门禁](../development/verification-gates.md)在整改后同一 SHA 重验三平台退出、Windows 专项和完整 CI，并补齐候选报告后再决定关闭。
