---
schema: 1
id: report-2026-12-19-stage-6-execution-adapter-closure
type: report
status: recorded
lang: zh
date: 2026-12-19
baseline: 0c023a574e4e3e8dcf0fb139e53a14b193ac1572
result: pass-with-limitations
---

# S6-3 执行适配复核及关闭

## 范围与结论

S6-3 以 PASS WITH LIMITATIONS 关闭。入口为 `develop@21ee18ee`，验收提交为 `0c023a574e4e3e8dcf0fb139e53a14b193ac1572`。本次复验取代[初审](../reviews/2026-12-19-stage-6-execution-adapter-review.md)对旧候选的阻塞结论。[实施计划](../plans/completed/2026-12-19-stage-6-execution-adapter-plan.md)和[执行适配架构](../architecture/execution-adapter.md)记录实现边界。

## 验证环境

本地 macOS arm64、Node 24.22.3、pnpm 11.25.0。GitHub Actions 使用原生 Windows、Ubuntu、macOS，DSH 对照为 `0.2.2-rc.5`，开发 pin 保持 `0.2.3-alpha.4`。下表链接为同一提交的真实执行日志，版本组内按版本和 `execution observation passed` 检索。

## 结果与证据

| 平台 | rc.5 | 开发 pin | 观察 |
| --- | --- | --- | --- |
| Windows | [3/3](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50473698237/job/155740969321) | [3/3](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50473698237/job/155740969391) | ACL 交集正负、非法 Full 配置拒绝、实际 Full 与 Job 回收 |
| Linux | [4/4](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50473698237/job/155740969255) | [4/4](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50473698237/job/155740969240) | bwrap、bash、Agent PTY、持久 PTC |
| macOS | [3/3](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50473698237/job/155740969361) | [3/3](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50473698237/job/155740969423) | Seatbelt、Agent PTY、持久 PTC |

- R1 / VOR-07 已复验。[平台测试](../../tests/integration/execution-platform.integration.spec.ts)通过 Enhanced 围栏调用独立 runner 和已安装的 broker。后代进程写出允许目录的结果文件，对只读根后代和受保护目录的写入返回 EACCES 或 EPERM。子进程异常退出 23、取消、超时终止 runner 后分别核验后代 PID 已消失。[独立无 broker 作业](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50473698237/job/155740294797)使用合法 Full 配置，核对 broker 缺失诊断、退出 127、标记不存在。此项只在开发 pin 独立执行。
- R2、R3 / VOR-06 已复验。真实 bash 在取消或撤权后不再启动。DSH Agent PTY 按归属接收输入并在退出后解绑，持久 PTC 复用状态、拒绝撤权后调用并在释放后清除状态。Session、准入与基础方言使用夹具。超时及取消的 Windows 观察覆盖 runner 被终止后的 Job 清理，未验证完整产品 UI 的取消链。
- R4、R5 / VOR-01/03/05/23 已复验。Native 核验派发和 Provider、委派前重读会话与策略，文件补丁委派公开算法并保留移动前像，运行围栏核对私有 PTC owner。见[合同测试](../../tests/contracts/execution-native.spec.ts)、[文件集成](../../tests/integration/execution-fs.integration.spec.ts)及[进程集成](../../tests/integration/execution-runtime.integration.spec.ts)。
- 本机 `pnpm acceptance:stage-exit --stage S6-3` 通过，shared-logic 28/28，运行义务 4/4、登记测试 31/31。[macOS 阶段作业](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50473698237/job/155740294706)通过。118 条到期映射和 4 条新增入口固定到验收提交。历史映射为文件级追踪，118 条的 testNameStatus 仍为 unresolved，不能按 118 条独立运行断言计数。
- [完整 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50473698237) 41 个作业含 gate 全部成功。[Linux 开发 pin 覆盖率](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50473698237/job/155740969221)全局行、语句、函数、分支分别为 79.68%、75.40%、78.78%、70.71%。未降低门槛。前一轮 `c2229b81` 漏登无 broker 脚本，资源门禁失败，已补登记。资源治理 97 项，保留 4 条既有警告。

关闭登记另行验证。更新最近验收阶段与测试报告夹具后，验收自检 91/91，日常迁移回归指向 S6-3，独立运行义务 4/4、31/31。文档检查与 lint 通过，保留两条既有 require-yield 警告。

## 限制与未验证项

正式运行登记与产品认证保持 NOT_RUN，0/287、certification=false。保留 228 项义务、19 个认证目标、25 项 VOR、X01–X13。原生结果限于受测环境，未完成 MSI/ZIP、低完整性与全宿主制品矩阵或完整 token、ACE、Job 取证归档。保留预检时序、NTFS 硬链接、低完整性读取的原生限制。执行包计入全局覆盖率，未并入 core-auth 专项组。Enhanced 自管暂存与锁，未声明与上游私有锁逐调用等价。

## 后续事项

S6-4 Readiness 为有条件就绪。[阶段登记](../../scripts/acceptance/stage-6.json)的 current 仅指向下一阶段，S6-4 尚未启动。真实 Host、Session、dispatch、Provider 行门禁、Ready、冷恢复及生产装配须另行授权。下游 330 条映射保持 pending（114/175/41）。生产入口、上游、默认关闭状态与发布范围不变。
