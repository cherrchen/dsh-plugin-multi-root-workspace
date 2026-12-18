---
schema: 1
id: report-2026-12-19-stage-6-authority-closure
type: report
status: recorded
lang: zh
date: 2026-12-19
baseline: 0b97afcc6b300f0377278c05cb56b294e7b99dd2
result: pass-with-limitations
---

# S6-2 Authority 与存储复核及关闭

## 范围与结论

S6-2 以 PASS WITH LIMITATIONS 关闭。复核从[最终整改报告](./2026-12-18-stage-6-authority-final-remediation.md)的候选继续，补查成员顺序、事务回滚、回执、重启恢复与阶段登记。验收基线为修复提交 `0b97afcc6b300f0377278c05cb56b294e7b99dd2`。关闭登记与文档在该提交之后单独核验。

## 验证环境

本地 macOS arm64、Node 24.22.3、pnpm 11.25.0。GitHub Actions 运行 Linux、macOS 与 Windows 车道。

## 结果与证据

- 在 `84b5ee8e` 上移除首项后再追加，SQLite 拒绝重复位置。新增[集成测试](../../tests/integration/authority-owner.spec.ts)分别覆盖删除首项、撤销中间项，两例修复前均失败。修复后独立读库确认剩余成员顺序、授权代次、位置、修订及提交次数。实现见[成员顺序](../architecture/authority-storage.md)。
- 本地 Owner 集成 12 项通过、1 项跳过。显式 `pnpm acceptance:stage-exit --stage S6-2` 通过 18 条共享断言和 12 项运行义务的 156 个登记测试。新增两例由集成套件独立执行。
- 本地 `pnpm verify:all` 首次因 journey 子进程缺失 Git 配置键失败。仅对验证进程移除残留的 `GIT_CONFIG_COUNT` 后重跑全链通过，journey 98 项通过，断言及门槛未改。
- [全量 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50346220382) 的 41 个作业含 `gate` 全部通过。[Authority Runtime](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50346220124) 三平台通过。两次运行均指向上述基线。
- [迁移登记](../../scripts/acceptance/entry-migration.json)固定 96 条到期映射及 6 条新增入口的迁移提交。阶段切换后 `pnpm acceptance:test` 91 项通过，`acceptance:check` 与 `acceptance:migration` 通过，日常回归指向 S6-2。

## 限制与未验证项

正式运行证据仍为 NOT_RUN，覆盖 0/287，certification 为 false。源码及原生车道结果仅限受测范围。保留 448 条后续迁移义务，未切换产品入口、变更兼容矩阵或发布制品。

## 后续事项

[阶段登记](../../scripts/acceptance/stage-6.json)的 current 指向 S6-3。执行适配尚未启动，须另行授权。
