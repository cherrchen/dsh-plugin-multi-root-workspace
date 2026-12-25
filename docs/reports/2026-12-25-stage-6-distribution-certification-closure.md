---
schema: 1
id: report-2026-12-25-stage-6-distribution-certification-closure
type: report
status: recorded
lang: zh
date: 2026-12-25
baseline: 3106e51af72ade97fe92b66d70d39627fcd36181
result: pass-with-limitations
---

# S6-6 制品与认证关闭复核

## 范围与结论

按维护者授权，接受候选 `3106e51a` 并关闭 [S6-6](../plans/completed/2026-12-21-stage-6-distribution-certification-plan.md)。依据为重构分支 [rc.5 认证范围](../../scripts/acceptance/certification-profiles.json) 和该候选的 [CI gate](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51635291883)。未发现该范围内的剩余阻塞。

## 验证环境

核对 GitHub 运行的 head SHA 和成功结论，确认后续 `ba83a957` 仅改文档。在 macOS 和 Node 24.22.3 上使用[复验报告](./2026-12-25-stage-6-distribution-certification-recheck.md)所列的三个平台归档、候选双包和上游汇总，在写入验收登记前按报告步骤重算。

## 结果与证据

- `verify-s66-evidence.mjs --profile dsh-0.2.2-rc.5 --require-certified` 通过，11/11 目标、215/215 槽位。汇总与 CI 逐字节一致，三平台的两个包分别与候选一致。指纹、各宿主计数和 TUI 来源证明见复验报告。
- [验收登记](../../scripts/acceptance/stage-6.json)仅新增末阶段 accepted SHA。同步更新包含该文件的摘要与测试，未改冻结用例、义务、目标或 profile 选择。41 条映射和 1 个新增入口均固定到受测提交。
- 本机显式阶段退出通过，共享断言 3/3、运行义务 5/5、测试 8/8。日常回归仍与显式退出分开，见[验证门禁](../development/verification-gates.md)。

## 限制与未验证项

独立产品验收登记仍为 NOT_RUN（0/287、certification=false）。未执行 full 19/559，Linux Desktop 不在 rc.5 范围。本次只关闭 S6-6，未批准整体发布、扩大兼容范围或退役冻结目标。候选认证不转移到后续提交。

## 后续事项

复现候选认证时检出上述 baseline，使用对应归档。后续候选须按其自身提交、树与制品重新取证。
