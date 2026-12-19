---
schema: 1
id: report-2026-12-20-stage-6-lifecycle-closure
type: report
status: recorded
lang: zh
date: 2026-12-20
baseline: 9b7818727ce50b56c65dae78eb882889725c87e8
result: pass-with-limitations
---

# S6-4 生命周期与装配复核及关闭

## 范围与结论

**PASS WITH LIMITATIONS，关闭 S6-4。** 从 develop 的 `53202fff` 复核至候选 `9b7818727ce50b56c65dae78eb882889725c87e8`。维护者授权扩展私有激活记录与启动器接口，并授权通过阶段验收后合并至 develop。本次复核取代[初审](../reviews/2026-12-19-stage-6-lifecycle-review.md)对旧候选的阻断结论。范围见[实施计划](../plans/completed/2026-12-19-stage-6-lifecycle-plan.md)和[装配架构](../architecture/lifecycle-composition.md)。

## 验证环境

本地 macOS arm64、Node 24.22.3、pnpm 11.25.0。开发 pin 为 DSH 0.2.3-alpha.4，另在独立目录重定向至 0.2.2-rc.5。三平台阶段产物为 Linux x64、Windows x64、macOS arm64，Node 24.22.3，identity.txt 均匹配候选及树 `d6f7de1f3ca4e2d635d89e53f9e9a02a033216ea`。

## 结果与证据

| 初审项 | 复核结果 |
| --- | --- |
| R1 | [激活集成](../../tests/integration/lifecycle-activation.integration.spec.ts)验证取消、过期与并发 claim 互斥。启动器观测清理回执与进程关闭，在独立 SQLite 域消费意图。CLI 子进程重启验证禁止抢跑、重放、替换安装快照及本地 claim 装配。 |
| R2 | [Host 集成](../../tests/integration/lifecycle-hosts.integration.spec.ts)使用上游 write 与真实执行器，验证正常落盘、准入期间能力收紧、服务撤换后拒绝与文件内容不变。另核对 Native 直调、混合组合、Agent PTY 与 PTC 拒绝。 |
| R3 | 实例失效后不可原地恢复。[退役集成](../../tests/integration/lifecycle-retirement.integration.spec.ts)验证新实例无旧授权。CLI 路径另验证持久关闭记录、清理失败无回执、重开数据库与一次性重装确认。 |
| R4 | [Host 合同](../../tests/contracts/lifecycle-hosts.spec.ts)与集成验证 Session、原始 cwd、贡献有效期及过期投影，旧实例不能交付新视图。 |
| R5 | 对照初审基线，30 条映射调整测试名。114 条来源映射关联 20 个不同测试名，包括 ACC-EXEC-002 的上游工具复用和 ACC-HOST-019 的 CLI 冷启。逐来源按装配、会话、能力、执行和退役职责复核，跨域行仅覆盖本阶段对应入口，不代表整个业务用例通过。 |

[首轮](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50528143945) Windows 并发 claim 失败，产物未记录具体断言。保留终态锁，读取前后查 claim，并检查五个进程的关闭码。核心授权组覆盖率曾为 87.99%，补充子进程协议测试后本地 88.22%，门槛保持 88%。[第二轮](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50528756084)三平台阶段退出通过，但 rc.5 撤换文件服务时工具守卫也被移除，另有历史 Registry 测试失败。两轮均取消剩余作业。独立 rc.5 环境复现派发问题，将拒绝入口绑定到 HostRun 后，两版本本地显式阶段退出均通过。

[最终 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50531155722) attempt 1 全部 41 个作业成功，含[汇总 gate](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50531155722/job/155935490766)。三份 authority-runtime 制品中的 s6-4-stage-exit.json 均 PASS，shared-logic 14/14、host-runtime 4/4、登记测试 20/20、到期映射 114/114、新增入口 6/6。可在候选提交运行 `pnpm acceptance:stage-exit --stage S6-4` 复现。关闭后固定 120 条 migrationCommit，三平台保留迁移检查、共享断言和 Host 回归。

## 限制与未验证项

受控 CLI 采用测试安装探针与临时环境。真实工具派发与子进程冷启分别验证，未对完整发行包做端到端系统安装、卸载和恢复认证。保留原有产品入口、兼容范围及默认关闭策略。正式证据 0/287，certification=false。S6-5 的 175 条与 S6-6 的 41 条仍为 NOT_RUN。

## 后续事项

阶段指针移至 S6-5，未启动其实施。制品和完整产品认证仍按总计划独立验收。
