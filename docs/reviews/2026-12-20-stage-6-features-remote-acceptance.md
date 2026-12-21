---
schema: 1
id: review-2026-12-20-stage-6-features-remote-acceptance
type: review
status: recorded
lang: zh
date: 2026-12-20
baseline: 8c307f119fb63babd2b38226076a2eaaf9c41d32
result: blocked
---

# S6-5 独立代码复审与阶段验收

## 范围与结论

对照[阶段计划](../plans/completed/2026-12-20-stage-6-features-remote-plan.md)、[冻结集成设计](../target/architecture/integration-v1.md)与[存储设计](../target/architecture/storage-v1.md)，重点追踪六域组合根、远端授权、复制与执行、Windows 发起端和到期映射。结论为 **BLOCKED**。整改在候选基线之后的工作区，保留原候选报告的历史结论。S6-5 仍待验收，不合并。

## 发现

| 优先级 | 复审发现 | 整改后状态 |
| --- | --- | --- |
| P0 | 组合根从设置 JSON 恢复授权，Owner 缺少远端写入路径，SQLite 更新还会按字节数组对象身份误拒相同路径 | 改为 Owner 事务写入、按工作区投影并比较摘要。真实 SQLite 回归覆盖撤销、旧 JSON 回放和过期替换。旧候选授权须重新确认 |
| P0 | SSH 执行可另起未受限连接，WSL 探测用固定回显充当部署证明 | 移除两条路径，证据不足时拒绝。受限执行及 WSL2 正向部署仍阻塞 |
| P1 | 复制发布与启动前未完整重验会话写权限、实际句柄能力和绑定代次 | 补充复验、根路径一致性与取消回归。真实远端在飞行为未验证 |
| P1 | Windows 选择文件依赖实例内缓存和队列，多个实例可覆盖新版本 | 增加独占租约和锁内重读，macOS 双实例竞争回归通过。原生 Windows 仍待验证 |
| P1 | 组合根无法独立提供受信绑定确认、Helper 和 WSL2 验证，Windows 活动后端与传输代次缺少闭环 | 仍阻塞。普通面板不能代替受保护 Settings。OPS 守卫也须核实真实调用入口 |
| P1 | 迁移登记的测试名称存在，但部分断言未覆盖源行为 | 仍阻塞。不能据此认定全部 175 条等价迁移 |

## 证据与复现

- 检查 [组合根](../../packages/distribution/src/internal/feature-composition.ts)、[传输桥接](../../packages/distribution/src/internal/feature-adapters.ts)及 [Windows 端口](../../packages/adapters/src/internal/windows-initiator-ports.ts)。在私有包查找 `confirmBinding`、`openHelper`、`verifyWslDeployment` 和 `runGuardedOps`，区分声明、注入、测试替身与生产调用。
- 对照[映射](../../scripts/acceptance/entry-migration.json)与[远端契约测试](../../tests/contracts/features-remote.spec.ts)。ACC-PLAT-017 把 WSL 部署映射到不支持时延后部署的测试。ACC-REMOTE-007 与 ACC-REMOTE-026 分别检查连接前授权和输出截断，不能单独证明原有执行后端完成受限启动。
- 运行 `pnpm acceptance:stage-exit --stage S6-5`，并检查[组合根集成测试](../../tests/integration/features-composition.integration.spec.ts)和[桥接测试](../../tests/contracts/features-remote-bridge.spec.ts)中实际使用的端口。回归结果仅适用于所执行的测试范围。

整改工作区的 macOS 复验结果如下。

| 检查 | 结果 |
| --- | --- |
| Authority、SSH、远端和组合根定向回归 | 7 个套件，133 项通过 |
| test:coverage | 首轮因运行期间源码变动导致映射冲突。固定源码后重新执行，4 组及合并门禁通过。features-s65 行 82.02%，语句 74.09%，函数 87.70%，分支 66.08% |
| S6-5 显式阶段退出 | 共享断言 62/62，运行义务 8/8，运行测试 32/32，映射 175/175，新增 8/8 |
| 验收工具 | 95 项自测通过，check、migration、evidence、matrix 命令通过。正式证据仍为 0/287 |
| 工程检查 | workspace:build、workspace:check、typecheck、imports:check、docs:check、pack:check、compat:check 通过。lint 有 2 条既有警告，resources:check 有 4 条警告 |
| 浏览器 | panel-browser、remote-tree-browser 通过 |
| smoke | 原环境两次 Web 差异断言失败。夹具中 Git 报缺少 GIT_CONFIG_KEY_0，退出码 128。仅对子进程执行 `env -u GIT_CONFIG_COUNT pnpm smoke`，原断言 58 + 137 + 98 项全部通过 |

## 限制

macOS 本地未运行 Windows B/C、真实受保护 SSH Helper 或完整三平台矩阵。未使用个人远端或用户凭据。[历史 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50584748953)对应 `629806b78636b4655193323a2580c3441b49609d`，不覆盖本次整改。S6-6 的 41 条映射仍为 NOT_RUN，认证为 false。

## 处置与复核

保留[当前架构边界](../architecture/features-remote.md)。补齐真实 Host 与隔离部署资源，验证撤权、重连、切换退役和失败不回退，重新逐条核实迁移证据。整改完成后在同一提交收齐三平台阶段退出 JSON 和完整 CI gate，再决定关闭。
