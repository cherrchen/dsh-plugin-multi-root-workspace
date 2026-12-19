---
schema: 1
id: review-2026-12-19-stage-6-execution-adapter-review
type: review
status: recorded
lang: zh
date: 2026-12-19
baseline: 0c93d0df2b9014934ddf688771cd34b4b3224d4d
result: blocked
---

# S6-3 执行适配代码复核与阶段验收

## 范围与结论

**BLOCKED。S6-3 保持开放，S6-4 未就绪。** 从 `develop@21ee18ee` 对照候选 `0c93d0df`，复核[阶段计划](../plans/completed/2026-12-19-stage-6-execution-adapter-plan.md)、[冻结执行合同](../target/architecture/operations-v1.md)、[平台登记](../../scripts/acceptance/cases/5f-d-host.json)与[候选验收报告](../reports/2026-12-19-stage-6-execution-adapter-acceptance.md)。下列整改证据属于本次工作树。旧报告中的方法清单、真实 PTY/PTC 描述和阶段通过结论不能用于签认修订版。

## 发现

| 编号 | 优先级与状态 | 复核结果 |
| --- | --- | --- |
| R1 | P0，待 ALIGN | [Windows runner](../../packages/execution/src/windows-runner.ts) 对 Full 一律在启动前抛错。[平台测试](../../tests/integration/execution-platform.integration.spec.ts)覆盖 ACL 写入与缺少独立 runner 时的拒绝，满足 ACC-EXEC-052 的部分路径。ACC-PLAT-005 另要求有 broker 时的受限启动、拒写与 Job 回收。[迁移登记](../../scripts/acceptance/entry-migration.json)将原 deny 与预检入口标成 migrated，但目标没有执行这条成功路径。 |
| R2 | P0，缺真实运行证据 | ACC-PLAT-003 要求 Linux bash、Agent PTY、PTC 真实调用与失权、取消、回收观察。[平台用例](../../tests/integration/execution-platform.integration.spec.ts)在操作帧返回后直接 spawn 生成的 bwrap 命令。[运行用例](../../tests/integration/execution-runtime.integration.spec.ts)有真实 Node 子进程，PTY 使用对象句柄和数组记录输入，PTC 使用测试 Host。原候选没有真实 PTY transcript、持久 worker 复用与清理证据。修订版已加入两条平台测试，macOS 已通过，Linux 仍待实测。 |
| R3 | P0，已修本地逻辑 | [PTC 围栏](../../packages/execution/src/runtime.ts)原先把私有对象写入额外的 internalOwner 字段，实际 runtime 按 stateOwner 缓存。现传入私有 stateOwner，按来源、环境、授权代次、策略和上限核对复用，要求明确隔离和释放能力。公开 release 映射到同一内部对象，释放在途拒绝重复操作。[回归](../../tests/integration/execution-runtime.integration.spec.ts)覆盖 epoch 变化和重复 release。真实后端取证见下文。 |
| R4 | P0，已修本地逻辑 | [Native](../../packages/execution/src/native.ts)原先允许省略 dispatch 和 Provider 核验，重读 Session 后未比较基础策略。现强制核验，向可信校验器交付最终请求，委派前比较策略和 Session。rc.5 的 SandboxedFileSystem 没有 writeBytes，已从该候选清单删除。真实工具派发及生命周期归 S6-4。 |
| R5 | P1，已修本地逻辑 | [文件效果](../../packages/execution/src/internal/file-effects.ts)原先按首个子串应用补丁，遗漏锚点和 EOF，移动没有 sourceBefore，取消仅检查 hooks。现注入公开 applyHunks，保留源基准，在发布前检查调用信号、目标与暂存身份。[文件测试](../../tests/integration/execution-fs.integration.spec.ts)覆盖重复行、上下文失配、移动取消和清理。另用 4 字节差异上限复现 5 字节源文件移动失败，已将基准上限与操作分离，并验证二进制覆盖和大小临界点。 |

## 证据与复现

- 在开发 pin `0.2.3-alpha.4` 运行 `pnpm acceptance:stage-exit --stage S6-3`，共享逻辑 28/28，运行义务 4/4、测试从 26 增至 31 条并全部通过。到期 118/118、新增 4/4 是登记检查，118 条的 testNameStatus 均为 unresolved。本次把 nativeObservations 的关联、冻结摘要和登记数量检查扩展到 S6-3（6 条，覆盖 Linux/macOS/Windows 各 3/3/2 条），阶段命令仍不代跑平台车道。下游 330 条仍 pending，正式认证 `NOT_RUN`、0/287。
- macOS 运行 `pnpm exec vitest run tests/contracts/execution-* tests/integration/execution-*`，8 文件、62 通过、3 条异平台跳过，包含真实 Seatbelt 正负写入。[Native 集成用例](../../tests/integration/execution-native.integration.spec.ts)在临时授权区外挂载 Cordis 和真实 DSH 文件 Provider，独立写入前后均拒绝，中间单次委派成功。Session、dispatch 与 Authority 由夹具提供。
- 隔离安装 rc.5 的 fs-sandbox、sandbox-policy、session-projection、fs-patch、subprocess-local 和 ptc-runtime-node，复用同一工作树执行包和两份文件集成测试，将测试用补丁依赖解析到 rc.5 公开包，文件用例 21/21 通过，与下列 3 条平台用例合计 24 通过、3 条异平台跳过。两套版本的结果均限于上述样本。开发 pin 的测试通过根包开发别名 `execution-patch-reference` 加载公开补丁算法，发布依赖与兼容范围未变。
- macOS 的 rc.5 与开发 pin 均在 Seatbelt 下运行[原生用例](../../tests/integration/execution-platform.integration.spec.ts)。真实 DSH PTY 读取所属 Session 输入，附加根落盘、只读根无文件，输出 PTY_OK，退出后按句柄 done 解除关联。真实 Node PTC 环境先后求值 41、42，夹具 Authority 撤权后新调用得到 admission-denied，释放后原变量消失。测试提供基础方言、Session 和准入夹具，未覆盖完整工具派发或 Linux 失权与进程回收矩阵。
- `pnpm acceptance:test` 91/91。类型检查、工作区构建和检查、导入、兼容、资源、覆盖率映射及验收登记通过。lint 有两条既有 require-yield 警告，资源检查有四条警告。287 用例、228 义务、19 认证目标、25 VOR 和 X01–X13 未缩减。
- 最终工作树 `pnpm test:coverage` 四组均通过，全局行、语句、函数、分支为 79.85%、75.56%、78.49%、70.52%，分组阈值未调整。前两轮分别出现构建复用失败和差异上限复现失败，期间代码变化造成覆盖率映射冲突，均未采信。最终重跑使用同一版本的执行代码。`pnpm docs:check` 通过，108 个 legacy 文件未迁移。
- 旧候选 `b167b9e9` 的 [CI gate](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50455693153) 成功。开发 pin 的 [macOS](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50455693153/job/155701855825)、[Linux](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50455693153/job/155701854461)、[Windows](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50455693153/job/155701856227) 日志分别执行 1、1、2 条平台用例。分支头 `0c93d0df` 是后续文档提交。本次修订的 Linux、Windows 和同提交 CI 为 `NOT_RUN`。

## 处置与复核

**ALIGN 请求（VOR-07）。** 请维护者确认现有独立 deny runner 与 broker 在新包中的接入和交付责任。建议保留 S6-3 的执行与正负验证责任，S6-4 只负责 Host 接线。未获决定前保留缺失能力的拒绝路径，不将其记成 ACC-PLAT-005 完成，不变更冻结合同或下移验收义务。

VOR-01/03 的准入和拒绝、VOR-05 文件效果、VOR-23 单次委派已有局部证据。VOR-06/07 仍需补 R1、R2 的实现及原生证据，逐条复核迁移语义，再对同一修订提交执行三平台门禁和完整 CI。未关闭、未启动 S6-4、未合并或发布。

### 整改候选

维护者已明确要求 S6-3 兑现 ACC-PLAT-005 正向合同。执行包沿用既有独立 deny runner、broker 客户端与 Job 回收，S6-4 保留 Host 装配责任。新增 Windows Full 正向和 POSIX shell 观察，连同 PTY、PTC 等共登记 8 条（Linux/macOS/Windows 各 4/3/3）。CI 在开发 pin 与 rc.5 核对原生用例通过状态。初审结论保留至同提交证据完成复核。
