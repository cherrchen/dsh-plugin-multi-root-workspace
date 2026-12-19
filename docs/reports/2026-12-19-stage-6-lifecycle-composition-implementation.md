---
schema: 1
id: report-2026-12-19-stage-6-lifecycle-composition-implementation
type: report
status: recorded
lang: zh
date: 2026-12-19
baseline: 53202fff7084a678eef3d1bdb3ab0b324e84d6f6
result: pass-with-limitations
---

# Stage 6 S6-4 生命周期与装配实施及验证报告（候选）

## 范围与结论

**IMPLEMENTED — READY FOR MAINTAINER REVIEW。** 本报告记录 S6-4 候选实现、本地验证、114 条到期迁移映射、6 条新增入口、4 项 host-runtime 运行义务与 SG-03/LC-1–LC-4/三平台证据；它不构成维护者验收、阶段关闭、S6-5 启动、发布或正式产品认证。

入口授权基线为 `feat/refactor-lifecycle-composition@53202fff7084a678eef3d1bdb3ab0b324e84d6f6`，DSH 重构对照保持 `0.2.2-rc.5`，开发 pin 保持 `0.2.3-alpha.4`。分母保持 287 条验收用例、228 项义务、19 个认证目标、15 份冻结目标、25 项 VOR 与 X01–X13；S6-5 175 条与 S6-6 41 条保持 pending/`NOT_RUN`。`scripts/acceptance/stage-6.json` 的 `current` 保持 S6-4，未写入 S6-4 accepted，未伪造 `migrationCommit`，未修改冻结 ADR/目标或 upstream。

本阶段在私有包中交付：

- `packages/adapters/src/dsh.ts`：真实 Provider 事实、组合健康、五类正交状态、运行绑定/stamp 失效、能力六关、能力缓存失效、安装/方言/回滚分类与受管调用门禁。
- `packages/distribution/src/launcher.ts`：激活意图登记/取消/过期、单次 CAS claim 与 boot 引用、迁移状态/一次通知/回滚检查、LC-1–LC-4 退役评估、离线移除、重装 inert 与显式冷恢复。
- `packages/distribution/src/bootstrap.ts`：唯一 `createManagedHost` 组合根，装配 Native 方案 A 或 Enhanced 同代双 Provider、Authority-backed Enforcement、Host 面板入口、进程围栏、调用门禁、退役与恢复；增补命令/设置入口。
- `packages/hosts/src/*` 与 `packages/application/src/views.ts`：Web/Desktop/TUI 一致的服务端生命周期状态与管理请求协议、活 Session 绑定、命令/设置校验与生命周期视图投影。
- `packages/execution/src/internal/brand.ts`：同代 Enhanced Provider 私有 boot/activation/generation/artifact 元数据，供组合核验读取而不产生授权。

## 验证环境

- 本机：macOS arm64（Darwin 24.x）、Node `v24.22.3`、pnpm `11.25.0`；分支 `feat/refactor-lifecycle-composition`，入口基线 `53202fff7084a678eef3d1bdb3ab0b324e84d6f6`。
- 授权与冻结输入：Stage 6 总计划、S6-4 实施计划、S6-3 关闭报告与冻结目标（lifecycle/activation/capabilities/operation-capabilities/hosts/integration/execution/ports/core/storage/distribution 与 contracts）。ADR-0057–0083 有效修订链保持；ADR-0078/0080 保持 superseded，未当作当前合同。
- 版本对照：DSH `0.2.2-rc.5` 为重构对照；现有开发 pin 为 `0.2.3-alpha.4`；未修改兼容矩阵或根包公开面。
- 运行环境分层：本机只代表 macOS；Linux/Windows 真实路径由同一候选提交 CI 覆盖；共享逻辑、真实集成与原生运行分类记录如下。
- 同提交完整 CI：最终候选 `e1dd6a536d2a9089bb06d599f7e851ca3d635286` 的 [CI run 50514140308](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50514140308) attempt 1 全部 41/41 作业成功，`gate` 成功；正式证据登记仍为 `NOT_RUN`。

## 结果与证据

### 阶段退出与验收门禁

本地显式退出 `node scripts/check-stage-exit.mjs --stage S6-4 --json`（即 `pnpm acceptance:stage-exit --stage S6-4`）返回 `status=PASS`、`stage=S6-4`、`current=S6-4`、`certification=false`：

| 项目 | 结果 |
| --- | --- |
| shared-logic `dueAssertions` | 执行 14，通过 14，失败 0 |
| `runtimeObligations` | 4/4 义务、15/15 登记测试通过（文件内另有 6 条补充共享/集成测试） |
| 到期迁移映射 | 114/114 resolved，pending 0 |
| additions | 6/6 resolved，pending 0 |
| 下游未到期 | 216 条（S6-5 175、S6-6 41）保持 `NOT_RUN` |
| `acceptance:evidence` | `status=NOT_RUN`、`certification=false`、accepted 0/287 |
| `acceptance:matrix` | `status=NOT_RUN`、`certification=false`、287 cases / 6150 expansions |

本地门禁（在最终修改后重跑的结果回填）：

| 检查 | 结果 |
| --- | --- |
| `pnpm acceptance:check` | PASS：287 cases / 228 obligations / 19 targets / 25 VOR / 13 X |
| `pnpm acceptance:test` | PASS：94/94（含 S6-4 additions、到期映射与 evidence 结构断言） |
| `pnpm acceptance:migration` | PASS：daily-regression 指向 S6-3、current=S6-4、candidate-stage-exit=NOT_RUN；1,218 历史映射 |
| `pnpm acceptance:evidence` / `pnpm acceptance:matrix` | PASS（保持 NOT_RUN / certification=false） |
| `pnpm workspace:check` / `pnpm workspace:build` | PASS：8 个私有包冻结 exports、依赖方向、构建与声明通过 |
| `pnpm imports:check` / `pnpm typecheck` / `pnpm compat:check` | PASS（既有 require-yield 警告保留，未新增） |
| `pnpm lint` | PASS（仅保留 2 条既有 require-yield 警告） |
| `pnpm docs:check` | PASS：格式、schema、链接、legacy ratchet、AGENTS 预算 |
| `pnpm resources:check` / `pnpm coverage:check` / `pnpm pack:check` | PASS（资源 97 项 4 条既有 warning；coverage map 381 文件全部分组；制品完整且 288 declarations/20 exports 可解析，既有 YAML tag warning 保留） |
| `pnpm test:coverage`（经 `node scripts/run-tests.mjs --coverage`） | PASS：4/4 测试分组通过，合并门禁与全部分组阈值通过 |
| `pnpm smoke`（经 `node scripts/run-smoke.mjs`） | PASS：compose 58/58、behavior 137/137、journey 98/98；既有初始化/运行时提示非失败 |

### 覆盖率与专项归属

- 保留全局阈值：lines 74%、statements 70%、functions 73%、branches 64%；保留既有 context/workspace-files/remote-core/client/core-auth 等全部分组阈值。新增测试与夹具均纳入既有测试分组/资源治理，无新增排除、阈值降低或分母缩减。
- 将本阶段新增的安全关键共享模块 `packages/adapters/src/dsh.ts` 与 `packages/distribution/src/launcher.ts` 纳入 `core-auth` 专项分组（未合并入全局规避）。`packages/application/src/views.ts` 既有路径本就在该分组。
- 最终一次全量覆盖率（`node scripts/run-tests.mjs --coverage`）4/4 组通过：全局 lines 79.57%、statements 75.29%、functions 78.82%、branches 70.83%；`core-auth` 59 文件 lines 92.51%、statements 88.19%、functions 95.08%、branches 82.60%，不低于既有 90/88/90/78 专项阈值；`packages/adapters/src/dsh.ts` 单独 lines 94.03%、statements 88.61%、branches 84.88%，`packages/distribution/src/launcher.ts` lines 93%、statements 87.87%、branches 82.75%；其余 context/workspace-files/remote-core/client 分组均通过原阈值。首次全量运行因 `tests/engineering/coverage-map.spec.ts` 与新测试分组清单未同步而 unit 组失败；已同步专项 glob 与 integration 测试清单后修复，最终同门禁重跑通过。
- 平台专有 Windows runner 等沿用 S6-3 原生证据规则，未通过新增排除或提高分母规避。

### 114 条映射与 additions

`scripts/acceptance/entry-migration.json` 保持 1,218 条历史映射；S6-4 的 114 条到期映射均已指向真实目标入口、已声明 export、实际测试文件与字面测试名称，`status=migrated`、`migrationCommit=null`（待维护者验收后再固化提交）：

| 历史来源 | 数量 | 目标包与导出 | 目标入口与测试路径 |
| --- | ---: | --- | --- |
| `src/scope.ts` / `src/index.ts` / `src/providers.ts` | 38 / 10 / 10 | `distribution` `./bootstrap` | `packages/distribution/src/bootstrap.ts` → `tests/integration/{lifecycle-composition,lifecycle-activation,lifecycle-retirement}.integration.spec.ts` |
| `src/command.ts` | 16 | `hosts` `./commands` | `packages/hosts/src/commands.ts` → `tests/integration/lifecycle-hosts.integration.spec.ts` |
| `src/contract.ts` | 14 | `application` `./views` | `packages/application/src/views.ts` → `tests/integration/lifecycle-hosts.integration.spec.ts` |
| `src/compat.ts` / `src/compat/dsh-version.ts` | 15 / 11 | `adapters` `./dsh` | `packages/adapters/src/dsh.ts` → `tests/contracts/lifecycle-composition.spec.ts` |

新增入口登记（6 条，均 `dueStage=S6-4`、无历史来源、已有实际导出与测试）：

| 新增入口 | 目标包 / 导出 | 测试路径与已登记名称 |
| --- | --- | --- |
| `packages/adapters/src/dsh.ts` | `adapters` `./dsh` | `tests/contracts/lifecycle-composition.spec.ts`（9 条 due assertion 名称） |
| `packages/distribution/src/launcher.ts` | `distribution` `./launcher` | `tests/contracts/lifecycle-activation.spec.ts`（5 条 due assertion 名称） |
| `packages/hosts/src/web.ts` | `hosts` `./web` | `tests/integration/lifecycle-hosts.integration.spec.ts`（VOR-22 运行名称） |
| `packages/hosts/src/desktop.ts` | `hosts` `./desktop` | 同上 |
| `packages/hosts/src/tui.ts` | `hosts` `./tui` | 同上 |
| `packages/hosts/src/settings.ts` | `hosts` `./settings` | 同上 |

补充测试（不计入最低数量）：`tests/contracts/lifecycle-hosts.spec.ts`（面板/Session/命令/设置/CAS，4 项）、`lifecycle-hosts.integration.spec.ts` 的 Native Plan A 真实 DSH 派发接线（第 5 项）及合同失败分类断言。所有新增入口无空导出或占位实现；`features` 保持空边界。

### CI 验证、三平台证据与失败重试

- 最终候选 `e1dd6a536d2a9089bb06d599f7e851ca3d635286`（`feat/refactor-lifecycle-composition`）的 [CI run 50514140308](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50514140308) attempt 1：41/41 作业成功，含 Node 26、platform safety、Linux/macOS/Windows authority、全部 verify 版本车道与 `gate`。
- 三平台 authority 产物的 `s6-4-stage-exit.json` 均为 PASS（14/14、4/4、15/15、114/114、6/6、216 `NOT_RUN`、certification=false）：[Linux](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50514140308/artifacts/17319724974)、[macOS](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50514140308/artifacts/17320132900)、[Windows](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50514140308/artifacts/17320431068)；基础记录见 [ci-foundation-checks](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50514140308/artifacts/17320296454)。
- 失败轨迹：`4a7c1102` run 50508556505（取消）因 Windows 缺完整历史与旧版本静态 PTC 导入失败；`3b7cb887` run 50510716745（取消）因 Windows 高位 token 对象 owner 触发 `store-path-unsafe`。修复仅涉及 `fetch-depth:0`、PTC 动态导入/版本化测试与测试夹具 owner，未放宽生产 ACL；验收仅以 `e1dd6a53` 绿灯为准。

### VOR-02 / VOR-20 / VOR-22 / VOR-24

| 义务 | 本阶段落实与证据 | 验证类别 | 结果 |
| --- | --- | --- | --- |
| VOR-02 | 两个共享 Profile/Store 的独立 HostRun 真实接入 Authority、Enforcement 与 DSH 原生世界（独立 binding/compositionHash/持久化根）；owner 子进程真实跨进程启动；closing 期间新准入拒绝、迟到 ACK/接管后拒绝旧注册；重叠风险域封闭而未关联域继续可用；`refresh()` 只重验不写库且 session origin 与 effective cwd 分离。测试：`tests/integration/lifecycle-composition.integration.spec.ts` 4 项。 | host-runtime（真实 SQLite/Authority/进程/IPC + 真实临时文件系统）；共享判定合同另行分类 shared-logic | 本地 4/4 通过；待同一候选三平台 CI 复核 |
| VOR-20 | 真实进程退出与显式卸载区分、窗口退出/HMR 清理所有权、安装连续性未知、清理失败保留可见、离线移除不产生退休证明、重装 inert 不恢复旧 grant/终端/代理/overlay、反复卸载重装无新增授权、真实进程强制撤除与 LC-3/LC-4 边界。测试：`tests/integration/lifecycle-retirement.integration.spec.ts` 4 项 + `tests/contracts/lifecycle-activation.spec.ts` 分类断言。 | host-runtime（真实进程/文件系统/SQLite）；进程围栏恢复使用结构 sandbox 桩（真实平台方言由 S6-3 维护） | 本地 4/4 通过；待三平台 CI 复核 |
| VOR-22 | Web/Desktop/TUI 共享同一服务端生命周期视图、设置视图、会话绑定与选择目录差异；SG-03 `brandedFs=true`/`brandedSandbox=false` 进入 `invalid-composition`/`provider-brand-mismatch`，`runManaged` 返回前拒绝且文件/进程零副作用；撤权后旧视图失效、失联降级、只有显式健康冷启动恢复；六关与最终策略收紧拒绝直接/嵌套/排队/后台迟到调用。测试：`tests/integration/lifecycle-hosts.integration.spec.ts` 4 项登记 + Native Plan A 真实派发补充测试；合同 `tests/contracts/lifecycle-composition.spec.ts`。 | host-runtime（真实 DSH Cordis/Provider/Session、Authority、SQLite 与真实临时文件系统/子进程） | 本地 5/5 通过；待三平台 CI 复核 |
| VOR-24 | 真实文件 activation store + 5 个子进程并发 claim 同一 pending intent，仅 1 个成功；崩溃后 claimed 不回退且失败路径不产生 success marker/grant；无偏好默认 Native、旧显式偏好保留、回滚四维不兼容阻断、等价性检查；迁移限制只通知一次且关闭通知后持续可查询；SQLite Authority store 在迁移前后字节/rev 不变。测试：`tests/integration/lifecycle-activation.integration.spec.ts` 4 项 + 合同 `tests/contracts/lifecycle-activation.spec.ts`。 | host-runtime（真实子进程/文件系统持久化/SQLite Authority） | 本地 4/4 通过；待三平台 CI 复核 |

VOR-01/03/05/06/07/23 的 S6-3 既有原生回归保留并继续由 CI 平台车道执行；S6-4 只将执行适配接入组合健康、能力门禁、Host 入口和生命周期，不重写 S6-3 方言或 Windows runner。

### X01–X13 真实装配责任核对

| 项 | S6-4 承担内容 | 证据与未覆盖边界 |
| --- | --- | --- |
| X01 受管入口与保护 | `createManagedHost` 先验 Provider/组合健康，`gateManagedCall`/`runManaged` 逐调用复核并保持 Authority Admission 单源；LC-1–LC-4 退役判定和宿主强制移除边界 | `lifecycle-hosts`、`lifecycle-retirement`、合同测试；不声明上游守卫全面覆盖 |
| X02 Native 附加写 | 组合根按 mode/native 选项装配 `createNativePlanA`，经真实 DSH 派发接入；不清除 Session 原 Provider，不自动登记根 | 第 5 项 host 集成测试触发真实 SandboxedFileSystem 写入；v1 受控切换与完整真实上游工具覆盖仍按 S6-3 限制 |
| X03 建父/暂存/同步 | 组合根装配 Enhanced 文件 Provider，逐 mutation 经 `runManaged`/操作帧与 scope resolver | S6-3 文件效果原生回归保留；S6-4 不重复实现 |
| X04 排他新建 | 同上，拒绝组合异常时不产生文件副作用 | `lifecycle-hosts` SG-03 零文件副作用；S6-3 `execution-fs` 原有断言保留 |
| X05 整份覆盖 | Enhanced 文件 Provider 经统一门禁；`Ready` 不授权、版本/scope 复核在 S6-3 内 | 共享/集成证据，不替代正式认证 |
| X06 编辑/补丁 | 逐操作/逐动作经 `runManaged` 与 Authority admission；组合失效拒绝后续准入 | 合同测试“direct/nested calls under current composition stamps” |
| X07 删除/移动 | 组合健康与能力门禁阻断异常组合；S6-3 分步移动/删源重验保持 | 不把组合成功视作文件效果可重放 |
| X08 清理/并发 | 退役清理顺序、暂存/overlay 归属与释放、进程围栏清理、重复装卸无残留增权 | `lifecycle-retirement`；进程围栏恢复与 S6-3 清理路径联动 |
| X09 bash/pwsh/Job | `createProcessFence`/`installProcessFence` 接入组合根、finally 恢复；调用门禁与 Authority Admission 统一；Windows broker/Full 回归保留 | S6-3 `execution-platform` 与 CI 无 broker 检查保留；S6-4 退役增量不扩大 kill |
| X10 Agent PTY 启动 | `createProcessFence` 包装 `spawnTerminalWithFence`，无标记用户终端透传；组合 health/授权变化影响后续准入 | S6-3 平台原生 Agent PTY 回归保留；不以 stub 冒充原生 |
| X11 后续 PTY 输入 | `installProcessFence` 恢复所有权与 dispose 顺序；失活会话/终端归属由 S6-3 会话校验与组合门禁拒绝 | S6-4 不新增 PTY 命令协议；原生 PTY 输入证据沿用 S6-3 |
| X12 PTC 首次启动 | 组合根包装 `ptcRuntime.run` 入口并接入操作帧/Authority admission；组合/权限变化返回拒绝而非静默复用 | S6-3 PTC 原生回归保留；S6-4 不改变持久 PTC 上界合同 |
| X13 PTC 复用 | 组合健康/能力/epoch 失效后不接受旧 stamp；`dispose` 恢复包装；拒绝跨 Host/旧引用准入 | 不把复制策略或宿主强制移除转为放行；持久复用独立证据保留于 S6-3 与后续正式认证 |

### LC-1 至 LC-4 退役与恢复矩阵

| 事件/分类 | 触发与判定 | 验证结果 |
| --- | --- | --- |
| LC-1 用户可信明确结束 | `uninstall`/显式确认且管理入口可信、清理完整、旧引用关闭、组合/进程事实齐备；先停新准入再清理；批准后才产生 uninstalled marker | `lifecycle-retirement` 第 1/3/4 项：retired、proof/marker 仅齐全时生成；离线移除返回 incomplete 且无 proof/marker；真实 SQLite rev/rows 不变 |
| LC-2 正常窗口退出、服务 dispose、HMR、禁用、显式托管结束 | `window-exit`/`hmr` 走旧实例清理与交接，保持旧操作 CD-A09；只结束受管域，不扩大 kill；安装/会话清理所有权可逆 | 第 1/2 项：窗口退出要求进程已退出证据、HMR 清理顺序、局部 host dispose 不影响其他 host；受控 handoff 阻止新调用但让已准入操作完成；未生成卸载证明 |
| LC-3 宿主强制撤除控制、进程崩溃、安装替换未知 | 记录 uncertain/incomplete，不自动回退、不伪造 successful retirement；缺失 guard 明确 blocked；进程崩溃不自动重放 claim | 第 2 项：真实子进程 SIGKILL 后强制移除评估为 LC-3/uncertain；`missingGuard` blocked；`pluginSelfRelease` 被拒绝；不产生授权/成功 marker |
| LC-4 持续义务、遗留能力、交付前无残留 | 风险域封闭、清理失败保持可见、安装连续性未知拒绝恢复、重装 inert 只保留待确认，不恢复旧 grant/终端/代理/overlay | 第 3/4 项：清理失败保留 overlay 并返回 incomplete；未验证卸载记录即使 confirmation consumed 仍 inert；已验证记录确认后 activation=pending 但 restored 数组为空；重复 3 轮卸载重装 SQLite 行完全不变且临时目录无 success/grant/ready marker |

另：`evaluateColdRecovery` 只接受 `explicit=true`、干净装配、新配对与旧引用关闭；非显式热恢复与异常组合均拒绝，SG-03 恢复须重新健康装配并刷新 binding。

### SG-03 反例修复与真实运行证据

- 合同测试 `tests/contracts/lifecycle-composition.spec.ts` 的“classifies a partial SG-03 pair as invalid even during a pending restart” 验证 branded fs + unbranded/native sandbox 得出 `invalid-composition`/`provider-brand-mismatch`、`ready=false`、`effective=null`、`protection` 非 effective。
- 真实 Host 集成测试 `tests/integration/lifecycle-hosts.integration.spec.ts` 的“denies mixed providers before file process PTY and PTC effects and reports invalid composition” 通过 `createManagedHost` 替换为 branded fs + native sandbox，断言 `health=invalid-composition`、`ready=false`、`effective=null`、`refusal.code=provider-brand-mismatch`，随后 `runManaged` 在写文件与拉起子进程前拒绝（body 调用计数 0、两个 marker 均不存在、SQLite Authority rev 未变化）；非显式冷恢复与不完整恢复均拒绝，只有显式健康冷恢复并重新装配配对后恢复 Ready 且旧 stamp 失效。
- 同一测试验证状态视图（`lifecycleView()`）、调用门禁（`gateCall()`/`precheck()`）与实际文件/进程/Authority 效果可由同一事实链复核。

### 三平台原生路径证据索引

| 平台 | 本地/CI 原生路径 | 证据位置与判定 |
| --- | --- | --- |
| macOS（darwin arm64） | S6-4 双 Host/生命周期真实进程、SQLite、平台文件系统；保留 S6-3 Seatbelt/PTY/PTC 回归 | 本机与 `e1dd6a53` CI `authority-runtime`（PASS）、verify 车道及 [artifact](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50514140308/artifacts/17320132900) |
| Linux（ubuntu） | S6-4 同一阶段退出；保留 S6-3 bwrap/shell/PTY/PTC 回归 | `e1dd6a53` CI `authority-runtime`（PASS）、verify 车道及 [artifact](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50514140308/artifacts/17319724974) |
| Windows（win32） | S6-4 同一阶段退出（NTFS/SQLite/进程）；保留 S6-3 ACL/Full/无 broker/Job 回归 | `e1dd6a53` CI `authority-runtime`（PASS）及 [artifact](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50514140308/artifacts/17320431068) |

证据类别分离：本报告共享逻辑合同与内存端口证据仅归 `shared-logic`；真实 Authority/SQLite 进程/文件系统集成归 host/authority-runtime；S6-3 平台原生套件归 execution-runtime；尚无制品运行与正式产品认证（`artifact-runtime`/正式认证 `NOT_RUN`）。CI 绿灯只证明实际执行的同提交车道，不外推为平台全矩阵或产品认证。

## 限制与未验证项

- **未正式验收**：`scripts/acceptance/stage-6.json` 保持 `current=S6-4`，`accepted` 不写入 S6-4；未合并 develop/main、未发布、未启动 S6-5；正式认证 `NOT_RUN` / `certification: false`，`acceptance:evidence` 0/287。
- **CI 范围**：三平台阶段退出与同提交 41/41 CI `gate` 已通过；正式 `acceptance:evidence`/`acceptance:matrix` 与制品认证仍为 `NOT_RUN`，CI 结果不外推为正式认证。
- **覆盖范围**：`bootstrap.ts`、`hosts/commands.ts`、`hosts/settings.ts` 等 I/O/装配面计入全局覆盖率；安全关键判定/激活/退役共享模块（`adapters/dsh.ts`、`distribution/launcher.ts`）归入 core-auth，未新增排除、降阈值或缩分母。`views.ts` 既有 statements 低于单项阈值但组聚合门禁通过，如实记录。
- **真实上游集成边界**：Native Plan A 真实 DSH 写入补充测试按开发 pin/rc.5 选择 profile；v1 双登记切换、持久 PTC 原生输入/恢复、Windows DACL 传播与严格 peer 人工路径沿用 S6-3 及冻结设计限制，不宣称完全认证。
- **清理与凭证**：退休证明与 uninstalled marker 是评估输出，不替代真实 Authority 记录；不写新 grant、不放宽默认关闭状态、不创建第二授权来源，离线卸载不伪造已完成证明。
- **平台测试夹具**：VOR-20 进程围栏恢复使用结构 sandbox 桩验证所有权/恢复顺序；真实平台方言执行由 S6-3 execution-platform 原生套件与 CI 提供。VOR-22/VOR-24 的本地进程/SQLite/文件系统结果为 macOS 证据，不外推到 Linux/Windows。
- **未纳入本阶段**：`packages/features` 业务域、远端工作流、双完整制品、MSI/ZIP/TUI 制品认证、TUI/Desktop 真实交互制品、Auto Review/OPS/SSH 产品功能均保持后续阶段责任；S6-5 175 条与 S6-6 41 条仍为 pending/NOT_RUN。
- **无未决 ALIGN 请求**：本阶段未修改冻结目标/ADR/兼容范围；若维护者在独立复核中发现宿主强撤除、持久 PTC 复用或 Native 直调线存在不可兑现义务，应按冻结流程提交 ALIGN，不在实现中自行放宽。

## 后续事项

1. 维护者独立 Code Review 与 S6-4 阶段验收；确认本候选的 114 条映射、6 条 additions、14 条共享断言与 4 项 host-runtime 运行义务后，再按流程决定是否关闭 S6-4、固化 `migrationCommit`、更新 accepted/current 与正式证据登记。
2. S6-5 Readiness：**有条件就绪（待维护者复核）**。S6-4 为业务/远端阶段提供组合健康、能力六关、Host 命令/设置/视图协议、运行绑定与生命周期服务，但 S6-5 不得消费未验收的 S6-4 状态；S6-5 责任、175 条映射与正式认证仍为 `NOT_RUN`，须另行授权启动。
3. 同提交 CI 记录、失败尝试与重跑原因见本报告；不同提交绿灯不得拼接。
