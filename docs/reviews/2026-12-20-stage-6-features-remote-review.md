---
schema: 1
id: review-2026-12-20-stage-6-features-remote-review
type: review
status: recorded
lang: zh
date: 2026-12-20
baseline: a509363048c8e8b40796496e5f32aaf4ed3c97db
result: pass-with-limitations
---

# S6-5 业务与远端候选复核及整改

## 范围与结论

**PASS WITH LIMITATIONS（候选自审与整改完成，等待独立复审及完整候选 CI）。** 复核范围覆盖 `packages/features` 六个业务入口、`packages/adapters` 的 Node 文件系统/Git/SSH/Windows 端口、`packages/distribution` 统一组合根与 Host feature 路由，以及 S6-5 测试、迁移登记和验收门禁。基线为 `develop@a509363048c8e8b40796496e5f32aaf4ed3c97db`，未关闭 S6-5、未写入 `accepted`、未启动 S6-6、未修改上游包。

## 发现

| 编号 | 等级 | 问题与证据 | 整改与复核 |
| --- | --- | --- | --- |
| R1 | P1 | 远端 Files 传输表仅以会话/环境/根/授权为键，忽略 `transferId` 与相对路径；并发下载互相覆盖，60 秒定时器可清理新传输，取消/预览释放绕过准入与归属。 | 传输按 `transferId` 与完整上下文绑定，`downloadNext`/`downloadCancel` 校验路径与传输身份并逐块重验当前 `filesEndpoint`；完成/取消清理句柄和定时器；`cancelDownload` 经双阶段 `gate.run`；`disposePreview` 必须携带具体资源并仅释放当前会话拥有的记录。 |
| R2 | P1 | Worktree 公开操作只调用非授权 `probe`，等待器在撤权/换根/incarnation 变化后仍可交付旧提示；`confirmMissing` 把 proof/rootAddedAt 错映为 canonical/dev。 | Worktree 公开入口统一经 `gate.run` 并按准入 scope 执行，变更前后复验；等待器在交付前重验 scope/epoch/mode/sessionMode/authority，失配以 lost 结束。`confirmMissing` 校验收敛身份与 proof 格式，并向 Git 传递 canonical 路径与 proof。 |
| R3 | P1 | OPS 守卫仅集成测试可达，`runGuarded` 在异步正文返回后未再次准入；Host `ops.guard` 面板入口固定拒绝但真实 Host/工具派发未接入 S6-5 之外的旧根包路径。 | `runGuarded` 在正文后第二次 `gate.run` 并以 fresh scope 调用 `beforeResultStore`；面板 `ops.guard` 保持不可信拒绝。旧根包 `src/` 的完整工具派发迁移仍由 S6-6 制品/迁移范围负责，未以伪入口替代。 |
| R4 | P1 | Remote 管理面板路由接受客户端伪造的 `channel/protected` 标记，管理、撤销、列表与 Windows 端点未全部经准入或有跨会话归属漏洞。 | 面板 `remote.manage` 始终拒绝，受保护 Settings 通道只在宿主侧调用解析；`revokeBinding` 与带 origin 的授权列表经 `gate.run`。Windows 操作全部经 live origin 准入，待确认 selection 绑定 `{session, epoch, hostRun}`，仅所属会话可见和确认。 |
| R5 | P1 | 生产组合根默认未注入工具注册表与本地复制适配器，远端工具仅存在于 feature 列表；本地复制忽略 deny boundary、protected home、工具只读上限与 canonical 包含。 | 组合根提供实际注册定义表并用于 `remote.invokeTool` 分发；注入真实 Node 本地复制适配器，feature 校验会话模式/工具上限/目标边界，适配器校验 canonical 根、符号链接逃逸和边界。 |
| R6 | P1 | Review/Context 只比较 origin/session/epoch，异步指令扫描或根变化后可交付旧 scope；路由直接信任客户端 `maxBytes`。 | `reviewSnapshot` 扫描后第二次准入并比较 `sameScopeIdentity`；Review 路由经 `gate.run` 以准入完整 scope 构造并在交付前比较同一投影；`maxBytes` 限制为 0..65536 的整数；`buildReviewContext` 复验完整 scope 字段。 |
| R7 | P2 | SSH 远端根句柄未阻止绝对路径/`..`/中间符号链接逃逸，下载被默认 2 MiB 读取上限截断，传输桥接器自行合成能力标志；Windows 固定路径存在性跟随符号链接；本地原子/无覆盖写入取消残留句柄/临时文件。 | SSH 适配器实施词法及 SFTP `realpath` canonical 包含、缺失目标父目录复核、阶段清理、16 MiB 下载默认上限与显式能力声明；桥接器原样透传能力并校验 stage 路径。Windows 使用 `lstat`/`O_NOFOLLOW`；本地写入在 `finally` 关闭并清理临时/部分路径。 |
| R8 | P2 | `instructionsBudget` 设置已暴露但未接入 Context feature；probe 投影缺 root incarnation/tool caps 且曾被授权路径使用；工作树/Review/OPS 复核发现测试覆盖不足。 | Context 支持动态预算 getter，组合根读取当前 Settings 值，修改后下一次准备生效；授权路径不再使用 probe，Review 路由使用准入完整 scope；补充远端传输、本地边界、Windows 归属、预算更新及 stale scope 回归测试。 |

## 证据与复现

- 代码与测试改动覆盖：`packages/features/src/{files,remote,worktrees,review,ops}.ts` 及 `internal/*`、`packages/adapters/src/{ssh,git}.ts` 与 `platform/feature-fs.ts`、`internal/windows-initiator-ports.ts`、`packages/distribution/src/internal/{feature-adapters,feature-composition,feature-gate}.ts`。
- 新增/更新的针对性复现：`tests/contracts/features-remote-bridge.spec.ts`（并发传输隔离、错误 transferId/路径拒绝、定时器清理）、`tests/integration/features-remote.integration.spec.ts`（远端复制拒绝边界/保护 home/工具只读上限、生产本地适配器 canonical 包含与符号链接逃逸、Windows 选择按 origin 隔离）、`tests/integration/features-composition.integration.spec.ts`（review 预算上限、伪造管理通道拒绝、`instructionsBudget` 动态生效、真实组合根），以及 Worktree/Context/Review/OPS/Adapter 各域回归测试。
- 本地验证：`pnpm workspace:build`、`pnpm typecheck`、`pnpm lint`（仅有两条既有 `require-yield` 警告）、`pnpm acceptance:stage-exit --stage S6-5`（shared-logic 62/62、runtime 8/8、due 175/175、additions 8/8）、`pnpm acceptance:check`、`pnpm acceptance:test`（95/95）、`pnpm acceptance:migration`、`pnpm acceptance:evidence`、`pnpm acceptance:matrix` 已执行并通过或按预期输出 `NOT_RUN`。专项测试同时覆盖 S6-2/S6-3/S6-4 既有回归；完整候选 CI 与最终证据见候选实施报告。

## 限制

本次复核为候选自审；S6-5 尚未正式关闭，`acceptance:evidence`/`acceptance:matrix` 与正式产品认证保持 `NOT_RUN`/`certification: false`，S6-6 的 41 条后续映射继续 pending。真实用户凭据、未授权的远端环境及 Windows 原生 B/C 部署未使用；Linux/Windows 组合与完整发行包认证须由同提交完整 CI 及后续独立验收覆盖。

## 处置与复核

所有可在本授权范围内修复的 P1/P2 发现均在当前候选工作树整改并补充回归测试；未发现未解决的本阶段阻断项。旧根包完整工具派发与 S6-5 之外的制品/认证责任明确保留在 S6-6。候选提交 `629806b78636b4655193323a2580c3441b49609d` 已通过 [ci.yml run 50584748953](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50584748953) attempt 1 全部 41/41 作业及 gate；Linux、Windows、macOS 三份 authority-runtime 阶段退出产物均 PASS（62/62、8/8、32/32、175/175、8/8），identity 匹配该提交及树 `cd1e4ddb2384cca78dd0121758101066f711ee46`。结果与限制记录见 [候选实施与验证报告](../reports/2026-12-20-stage-6-features-remote-implementation.md)。本复核不替代独立维护者复审或正式阶段关闭。
