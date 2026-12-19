---
schema: 1
id: review-2026-12-19-stage-6-lifecycle-review
type: review
status: recorded
lang: zh
date: 2026-12-19
baseline: 2543331340b38151f8a150e22d9a021bf9cbc58e
result: blocked
---

# S6-4 生命周期与装配代码复核及阶段验收

## 范围与结论

**BLOCKED，保留 S6-4。** 以 develop 的 `53202fff` 为分支起点，对照[实施计划](../plans/completed/2026-12-19-stage-6-lifecycle-plan.md)、[组合与恢复](../target/architecture/lifecycle-v1.md)、[冷启与拒绝点](../target/architecture/activation-v1.md)和[Host 合同](../target/architecture/hosts-v1.md)。复核对象为上述 baseline，整改结果属于本地工作树。原[候选报告](../reports/2026-12-19-stage-6-lifecycle-composition-implementation.md)的证据不覆盖这些改动。

## 发现

| 编号 | 结论 | 证据与处置 |
| --- | --- | --- |
| R1 | P0，部分修复 | [启动器](../../packages/distribution/src/launcher.ts)原先只在多个 claim 间互斥，取消和过期仍能与启动同时成功。现按 intent 互斥并重读，保留写入失败，generation 分配只对占用重试。重开文件只能查询，不能恢复 boot 引用。仍缺启动器观测前驱进程退出、活动实例登记和新进程私有继承通道，不能用 `cleanExitObserved` 入参代替。 |
| R2 | P0，部分修复 | [组合根](../../packages/distribution/src/bootstrap.ts)原先可自行生成 Enhanced 启动参数。现检查一次性协调器引用、Profile、epoch、HostRun、安装、Core 和代际。直接 Native 写入、Agent PTY、PTC 与封装调用共用执行帧前后检查。仍需提供真实 DSH loader 装配、工具 guard 与 aroundTool 的接入证据，证明在服务替换和最终派发时重新读取宿主事实。当前对 Native 只检查引用和方法结构，操作能力需求仍由调用方可选传入。 |
| R3 | P0，部分修复 | [状态派生](../../packages/adapters/src/dsh.ts)原先可在 assembling、安装连续性未知或 effective 缺失时报告 Ready。现失效后旧实例不能回填恢复；同 Profile、同库的新实例验证独立恢复确认。退役证明仍由调用方提交清理与交接布尔值后计算，未接入完整的卸载记录、确认消费及 Host 清理回执。 |
| R4 | P1，本地修复 | [Host 视图](../../packages/hosts/src/internal/core.ts)的 status、roots、refresh、settings 原先缺少异步交付复核。现校验会话代际、原始工作目录及贡献寿命，未确认 kernel 时组合根不挂载贡献。 |
| R5 | P1，部分修复 | [迁移表](../../scripts/acceptance/entry-migration.json)的 114 行在原候选指向 15 个不同的测试名。整改将 ACC-HOST-009、ACC-CORE-061/062、ACC-EXEC-040/062 和部分 ACC-LIFE 行共 18 条改指实际的 Host、迁移、组合和退役测试。现引用 19 个不同的测试名，新增两组必需入口与测试文件配对，未删除原有要求。仍有 ACC-EXEC-002 指向并发 claim，ACC-HOST-019 的启动映射指向默认偏好，无法由这些测试证明上游工具复用或 CLI 冷启。 |

## 证据与复现

- `pnpm acceptance:stage-exit --stage S6-4` 对应的 `node scripts/check-stage-exit.mjs --stage S6-4 --json` 在本机通过，共享断言 14/14、运行义务 4/4、登记测试 15/15、到期映射 114/114、新增入口 6/6。下游 216 条未运行，正式认证 0/287，`certification=false`。名称匹配不验证每条原用例的断言语义。
- [激活集成](../../tests/integration/lifecycle-activation.integration.spec.ts)在读取 pending 与预留 claim 间插入另一协调器取消或过期，验证只有先完成的转换生效。另测五个子进程竞争、重新打开、启动失败及同一进程中一次性 Enhanced 装配。
- [Host 集成](../../tests/integration/lifecycle-hosts.integration.spec.ts)复现 SG-03 的状态、终端与 PTC 拒绝，验证 guard 失效后旧 Native 方法不能覆写已落盘内容。新 HostRun 首次写入得到 `restore-required`，显式恢复后成功，已撤销成员无法恢复。旧测试在同一实例替换字段后直接调用回调，未经历接管。
- [退役集成](../../tests/integration/lifecycle-retirement.integration.spec.ts)连续三轮关闭并重新创建 Host 与 Authority，保留同一 Profile、Store 和根。每轮未确认写入均被拒绝且无文件落盘。该测试未执行系统安装器。
- [原候选 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50514140308) 的 head 为 `e1dd6a536d2a9089bb06d599f7e851ca3d635286`，41 个作业，gate 成功。其后到复核基线仅两份文档变化。整改工作树的三平台 CI 为 NOT_RUN。

### 本地复核记录

- macOS arm64、Node 24.22.3、pnpm 11.25.0。生命周期合同、集成与覆盖率映射 8 文件 53/53，通过 `pnpm acceptance:test` 94/94。改指测试后的首次验收套件因缺少 requiredEntries 配对失败，补登记后通过。直接视图交付复核也发现重启夹具每次读取都新建 Session epoch，改为每次启动只生成一次后重跑阶段退出通过。
- 8 个私有包构建和类型检查、根类型检查、导入图、验收登记、迁移日常回归、覆盖率映射及资源登记通过。lint 有两条既有 require-yield 警告，资源登记有四条既有警告。首轮覆盖率与源码修改重叠，出现 Host 视图测试失败和 dsh.ts 映射冲突，未采信。
- 固定生产与测试源码后重跑 `node scripts/run-tests.mjs --coverage`，四组均通过。合并门禁全局行、语句、函数、分支依次为 79.65%、75.37%、78.90%、70.99%，core-auth 60 文件依次为 92.53%、88.21%、95.08%、82.63%。已将启动引用表纳入该组，阈值不变。文档检查通过，108 个 legacy 文件保持不变。

## 处置与复核

保持 `current=S6-4`、`acceptance: pending` 和空的 S6-4 migrationCommit。复验须覆盖 R1 的真实受控重启、R2 的真实派发和替换、R3 的卸载与重装记录，并逐条复查 R5 的来源语义。涉及持久化格式或宿主接缝变更时按维护者授权边界处理，不能用测试桩替代。修订候选还需要同提交三平台 CI 和 gate。未合并、未启动 S6-5。
