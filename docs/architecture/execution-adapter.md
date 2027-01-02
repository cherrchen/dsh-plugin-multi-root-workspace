---
schema: 1
id: arch-execution-adapter
type: architecture
status: current
lang: zh
date: 2026-12-31
---

# 架构：执行适配（S6-3）

## 职责与边界

本页描述 S6-3 实现的私有包 `packages/execution`：Native 方案 A、Enhanced 双 Provider、文件效果、进程/Agent PTY/PTC 围栏与 `withOperation` 操作帧。输入为[执行适配目标](../target/architecture/operations-v1.md)、[执行控制面](../target/architecture/execution-v1.md)、[端口](../target/architecture/ports-v1.md)与 ADR-0077/0079/0081/0082/0083。

边界：

- 本包只消费 Application 的端口与 Domain 的访问判定，不创建第二授权数据源；每次公开调用经 Authority Admission 取得一次冻结 scope。
- [组合根](./lifecycle-composition.md)负责 Host 绑定、组合健康和能力检查。文件与进程的实际接线范围见[受管模式切换](./managed-installation.md#受管模式切换)。本包不实现 Authority、SQLite、远端业务或制品认证。
- 根包公开导出、兼容范围与默认关闭状态保持不变。开发回归不计入正式产品认证。
- Native Plan A 只支持公开可核实的 workspace-write mutation；rc.5 仅登记 `writeText`，需要分步复核的移动与未证明方法明确拒绝，不用 Session 登记、临时根或模式替换补齐。

## 组件与依赖

依赖方向：`packages/execution` → `application` → `domain`；包内仅使用 Node 内置模块与同包相对导入。`packages/execution/package.json` 冻结导出 `./native`、`./enhanced`、`./runtime`。

| 组件 | 源码入口 | 职责 |
| --- | --- | --- |
| 操作帧与 CD-A09 | [`packages/execution/src/runtime.ts`](../../packages/execution/src/runtime.ts) | `withOperation` 单次有序准入、冻结 scope、finally 过期、结果未知/取消/超时不重放；标识句柄只对当前帧有效 |
| Native 方案 A | [`packages/execution/src/native.ts`](../../packages/execution/src/native.ts) | `createNativePlanA`、rc.5/开发版能力表、逐调用验证活 Session/Provider/dispatch，构建私有 policy 副本并单次委派；`nativeVariantVerdict` 不把未知提升为 SUPPORTED |
| Enhanced 文件 Provider | [`packages/execution/src/enhanced.ts`](../../packages/execution/src/enhanced.ts) | 每个公开 mutation 一次 `withOperation`；`writeText`/`writeBytes`/`editText`/`patchText`/`deleteFile`/`moveFile`/`applyPatch`/`observeVersion`；按实例排序目标键串行 |
| 文件效果内核 | [`packages/execution/src/internal/file-effects.ts`](../../packages/execution/src/internal/file-effects.ts) | 建父、私有暂存、同步、排他发布、版本/意图守卫、编辑/补丁、删除/移动分步复核、暂存归属清理与残留报告 |
| 路径与 scope 守卫 | [`packages/execution/src/internal/path.ts`](../../packages/execution/src/internal/path.ts)、[`scope.ts`](../../packages/execution/src/internal/scope.ts) | fresh 路径解析、稳定根与可信父链检查、deny/protectedHome/tool cap/admission 目标匹配与最小拒绝码 |
| Enhanced 方言 | [`packages/execution/src/internal/dialects.ts`](../../packages/execution/src/internal/dialects.ts)、[`windows-profile.ts`](../../packages/execution/src/internal/windows-profile.ts) | Seatbelt/bwrap/Landlock/Windows root-set 的结构识别、widen/graft/deny/restrict 参数改写与 Windows capability SID/路径校验 |
| 进程/PTY/PTC 围栏 | [`packages/execution/src/runtime.ts`](../../packages/execution/src/runtime.ts) | `wrapShell`/`wrapPtcRuntime`/`wrapSubprocess`/`installProcessFence`；进程 profile 记忆与复核；Agent PTY 归属记录；持久 PTC 私有 owner 与启动上界 |
| Windows runner | [`packages/execution/src/windows-runner.ts`](../../packages/execution/src/windows-runner.ts) | Windows root-set ACL 独立入口；workspace-write/read-only 走 root-set，Full ambient deny 经[独立 deny runner](../../packages/execution/src/internal/windows-deny.ts)、broker 与 Job 执行，预检失败时拒绝；通过 `--upstream-runner` 解析宿主已提供的 ACL 包 |
| 内部品牌与错误 | [`packages/execution/src/internal/brand.ts`](../../packages/execution/src/internal/brand.ts)、[`errors.ts`](../../packages/execution/src/internal/errors.ts)、[`frame.ts`](../../packages/execution/src/internal/frame.ts) | 同代 fs/sandbox 配对校验、结构化拒绝码与 AsyncLocalStorage 操作帧 |

## 数据流与生命周期

**操作准入。** `createEnforcement.withOperation(invocation,budget,body)` 先检查取消与截止时间，再向 Authority 调用一次 `admit`；收到结果后核对 invocation call 身份与预算，解析并冻结 ExecutionScope，随后建立操作帧运行 body，finally 移除帧。`operation(handle)` 仅在 body 同步/异步上下文存续期间返回视图；脱离回调、迟到任务、并行/嵌套调用不能复用旧帧，嵌套或后续调用重新进入准入。

**Native 方案 A。** `createNativePlanA` 在调用前读取活 Session 与当前基础策略，要求 workspace-write、Authority 可用；要求可信的 `verifyProvider` 和 `verifyDispatch`。准入前与委派前均向 dispatch 校验器传入本次 mutation 实参，在操作帧内再次核对基础策略、Session 身份、Provider 原型与方法引用、拒绝 Enhanced branded provider、重新解析目标并按 admission/scope 授权；排队前保留目标身份并复制实参，委派前再次核验调用、方法、目标、载荷及版本意图。原生方法收到原目标以及本次保存的私有载荷和条件。将本次所需附加根并入冻结的 policy 副本并只调用已保存的原生方法引用。后续调用、并行调用和嵌套调用重新准入，策略副本和额外根不缓存、不注册到 Session；原生错误码原样保留。

**Enhanced 文件效果。** 内核在排队前保存请求和整批动作的自有数据属性，包含不可枚举的版本条件、端点、嵌套意图与载荷。访问器、代理或自定义原型无法可靠复制时，在准入前返回 `native-contract-unsupported`。

默认按后端规范路径取得实例级锁，源与目的排序去重，持锁至结果确定。macOS 使用父目录名中 ASCII 字母的大小写变体核对目录身份。没有合适字母时继续上查同设备祖先，避免根据任意 Unicode 字母的转换结果判定卷的大小写行为。核实别名后，按 Unicode 分解和大小写折叠补充排队键，涵盖缺失到发布期间的等价拼写。已识别的大小写敏感目录保留独立键，判定不明时保守排队。Windows 对缺失名及已核实的别名保留折叠键。折叠键只用于排队。取得锁后再进入一次 `withOperation` 并复核授权。若目标拼写已变化，需由后端确认原路径实际解析到该文件。宿主自行串行时沿用宿主锁。

`applyPatch` 对每个底层动作独立走公开 mutation 与独立准入。帧内每个实际动作从 displayPath 重新解析 fresh 目标，核验可信父链、稳定根、deny/protectedHome、写集合和 admission 目标（建父目录允许由同一 admission 的已准入后代覆盖）。补丁和带编辑的移动由装配端注入公开的 `@deepseek-ai/dsh-fs-patch` 的 `applyHunks`，缺失时拒绝该变体。补丁计算后，在原生写回步骤核对加载版本。移动在同一步骤还复核原目的意图，不刷新期望值。通过该检查后允许同路径普通换叶。

Native 和 Enhanced 文件调用同时服从调用方与预算的取消信号，使用单调时钟取显式超时和预算中更早的截止时间。批内各项共用原截止时间。每个键分别等待自己的前序操作。双键等待取消或超时时，空闲端立即放行，忙端仍按原顺序排队。移动目的发布后仍完成删源复核和清理。

移动按原生文本规则读取源文件，即使没有补丁也会处理换行和 BOM。源文件为二进制或无法解码时返回 `FS_NOT_TEXT`，保留两端原件。按规范化后的文本字节数判断是否保留 `sourceBefore`，达到基准上限时返回 null。目的端旧内容仅用于差异基准，过大、二进制或不可解码时基准为 null，不据此拒绝覆盖。在 POSIX 上，只对本次创建并核实的私有目录恢复 `0700`。暂存文件排他打开，普通新建保持 `0600`，覆盖沿用旧文件权限，移动沿用源文件权限，写完后同步。按名发布前用原句柄分块核对载荷，并复核目标、原父、暂存目录、文件身份、链接数、属性和取消信号。`createIfAbsent` 用排他链接保留已有目标，独立抢占返回 `FS_NOT_OBSERVED`。排他发布回执丢失且不能确认结果时报告 `outcome-unknown`。版本/编辑/补丁不符返回 `FS_STALE_VERSION` 或原生匹配错误且不重试。

移动在同一操作内先发布目的，再在删源接缝重验源路径/设备/inode/版本；源冲突保留并返回 `sourceDeleted=false` 与 `sourceFailure`，删前已缺源时报告 `unknown` 和 `FS_NOT_FOUND`，无法确认删除结果时报告 `unknown`，不重放或回滚。`applyPatch` 把已发布目的且保留源的效果计入 `completed`，同行保留删源错误码、消息和 `outcome.status=source-kept`。消费端须据此展示部分失败和目的变更，不能仅凭分组判定移动成功。结果不明单列 `unknown`。两者均停止后续准入，余项标记为 `not-attempted`。清理仅处理本次创建的暂存文件和空目录。发现额外条目或归属不符时保留残留，发布成功在 `residue` 返回，失败则保留错误码并在消息中提示暂存名。

**方言与进程围栏。** Enhanced sandbox Provider 在原 Host `base` 之上按当前帧 scope 的同一 `writableRoots`、`deniedRoots` 与 `protectedHome` 改写真名（Seatbelt/bwrap/Landlock/Windows），原方言无法识别或无法减法时返回 `SandboxUnavailable`/`sandbox-unavailable`，不静默放宽。`wrapShell`/`wrapPtcRuntime` 在真实异步入口前走 `withOperation`，同步 confine/spawn 在有效帧内核对本次 profile；Full 分支也进入 fence 并调用受限/收窄前缀。`wrapSubprocess` 与 `installProcessFence` 包装公开入口并可逆恢复。

**Agent PTY 与 PTC。** `spawnTerminalWithFence` 对无 `DSH_PTY_SESSION_ID` 的用户终端原样直通；带标记的 Agent 终端按 `DSH_SESSION_ID` 解析活 Session 并核对标记，启动时准入并重新生成受限 profile，登记终端 ID、session、启动快照与句柄。句柄的 `done` 成功或失败均按记录身份解除关联。后续 `pty.send` 校验会话归属与存活对象，拒绝跨 Session、失效会话或已退出终端，不自动 kill。PTC 每次 `run` 独立准入；持久运行的 `stateOwner` 在真实 runtime 上绑定一个私有内部 owner 与启动上界（来源、环境、授权版本、策略、工具上限、工作区与根集合），仅在上界不变且无在途/未知状态时复用。要求显式私有 owner 隔离能力和 release 接缝，真实 runtime 的 `stateOwner` 使用私有对象；`release` 拒绝在途释放、调用真实 release 并向原 owner 传达一次 state-lost。

### 会话切换到 Full

[生产入口](../../src/production/full-transition.ts)在上游收集会话事件的同步阶段，按活会话对象、HostRun 和会话代次检查预设与直接模式变更。[组合根](../../packages/distribution/src/bootstrap.ts)核对已生效或失证尚未解除的保护，以及仍在执行的拒写操作帧。重叠帧各自保留限制到操作结束。只有新进入 Full 才需核对 `protect.transition` 和 Full 下的拒写与主目录保护能力。无法证明时，首条变更落盘前以 `session-full-veto` 拒绝，保留原预设、审批、保护和授权。Cordis 会聚合监听器错误。未受保护的其他会话不受影响。

[切换回归](../../tests/contracts/managed-full-transition.spec.ts)使用真实会话和预设服务，保护登记与执行准入使用夹具。已处于 Full 时的保护准入与单次提权仍按[本地授权合同](../contracts/local-authorization.md)独立判断。

### 共享进程生命周期

[共享围栏](../../packages/execution/src/runtime.ts)安装失败时逆序撤销已装的包装。撤销只恢复仍由该层占有的方法，跳过已退役的内层，保留外部替换。退役引用拒绝新调用。无 Agent 标记的用户终端仍直接交给原服务。

Agent PTY 在异步限制返回后复核原 Session、标记和预算，关闭时先移除句柄双向关联，再等待传输关闭。旧退出通知不能删除复用编号的新终端。持久 PTC 从首次准入前到调用结束占用原 owner，等待期间不得重提或释放。启动前复核预算与原接收者，取消不创建缓存。释放失败保留不确定状态，成功后等待原 owner 的状态丢失通知结束才允许重绑。

[部署入口](../../src/production/managed-boot.ts)只从原批准对象接收可选的 [toolAccess](../reference/configuration.md)，固定配置及 Scope 实例。[运行期](../../src/production/runtime.ts)从启动回调起持续复核，失证、替换、异常或递归核验即锁定，仍可退役。工具上限只约束附加写，配置非法时全部附加写封顶。主根文件仍须验证路径和拒写边界。

### 受管前台执行

[前台 Bash](../../src/production/managed-bash.ts)限 macOS、DSH `0.2.3-alpha.4`、workspace-write 原目录和无额外 Session 写根。须有持续部署核验、能力证明及同版原装 subprocess、shell-env、沙箱 Bash 与禁用后台的官方工具。只接受命令和描述，拒绝替换、提权、远程、PowerShell、Agent PTY 和持久 PTC。普通终端不变。

[派发](../../packages/distribution/src/internal/managed-dispatch.ts)绑定原调用、会话、策略和预算，保留 OPS 与同步 spawn 围栏。Native 核验零目标和完整原生 Seatbelt 命令。有效准入含附加边界时，启动前返回 `native-contract-unsupported`，不表示内核拒写。Enhanced 从管理视图选可用、已恢复且未封顶的显式读写成员。一次准入核对版本、成员及有序写权。品牌实例将该帧写集与拒绝集应用于同版默认配置，启动前核对完整命令行。退役保留替代方法。

[退役](../../packages/distribution/src/bootstrap.ts)先停新。在途 Bash 保留拒绝钩子并请求取消，等到原 DSH 批次按调用顺序交付成功或错误结果、真实子进程报告结算且所管理的进程范围确认退出，再撤销包装。只有工具体返回或主进程退出，均不足以证明排空。结果缺失、归属不符、终止失败、退出不可确认或等待超过前台预算时，清理失败，不出具干净退役证明。

[私有启动回归](../../tests/integration/managed-boot.integration.spec.ts)和[封顶回归](../../tests/integration/managed-tool-limits.integration.spec.ts)以部署及能力夹具验证真实工具和落盘。准入次数由[派发专测](../../tests/contracts/managed-dispatch-stage6.spec.ts)的内存 Authority 观察。

## 失败与安全边界

- **活句柄隔离。** 只有创建操作帧的 Enforcement 实例能用句柄查询该帧。并行操作若生成已在使用的句柄，在执行回调前拒绝，保留原帧。

- **无准入不执行。** 缺少有效操作帧的 confine、spawn、PTY 启动或 PTC run 在产生副作用前拒绝；取消与截止时间在准入前后与关键写入点检查，失败不补发第二次请求。
- **拒绝优先级。** protectedHome/deny 边界、只读会话、只读根、工具上限与 admission 目标不足按最小范围返回固定拒绝码；Native Full、无法减法方言、未知/未验证变体和提供者品牌不符均显式拒绝，不降级为无约束执行。
- **路径与来源。** 每次实际动作从有效根重验；发现 symlink/重解析点、被替换根、越界目标或不一致只读边界时在写入前停止；暂存/清理按本次 dev/ino 记录归属，不跟随替换路径、不递归删除。
- **结果与重放。** `createIfAbsent` 抢占不覆盖；版本冲突不刷新；移动删源结果未知不报告完整成功、不自动重放/回滚；PRC 启动未知或启动上界收紧返回 `ptc-rebind-required`；`release` 失败保留关联。
- **品牌与隔离。** Enhanced fs/sandbox 必须同代配对，partial/mismatched 组合返回品牌/配对错误；持久 PTC 外部 owner 不能命中内部 owner，缺少私有 owner 隔离时返回 `variant-unsupported`。
- **Windows。** root-set ACL 只授交集并拒绝网络/设备路径与嵌套 deny；Full ambient deny 缺少独立 deny runner 时在创建子进程前拒绝；`windows-runner` 在任何未受限 spawn 前失败闭合。[无 broker 检查](../../scripts/ci/check-execution-no-broker.mjs)在独立 Windows 作业传入合法 Full 配置，断言 broker 缺失诊断、退出码 127 与无子进程标记。

## 兼容性与限制

- [进程围栏回归](../../tests/contracts/process-fence-stage6.spec.ts)使用模拟准入。[平台用例](../../tests/integration/execution-platform.integration.spec.ts)可调用真实 DSH PTY 和 PTC。两者均不能证明已安装 Host 能启动受限进程。
- `createManagedHost` 的受管文件入口另受[安装和委派条件](./managed-installation.md)限制。内核方法的存在不能证明生产入口已接通。
- Native 方案 A 在 DSH `0.2.2-rc.5` 能力表只开放 `writeText`；开发版开放 write/edit/patch/delete；移动和未验证方法返回 `native-contract-unsupported`，不假定上游私有 seam。
- Enhanced 文件 Provider 自管暂存/发布/移动分步路径；未直接包装 DSH rc.5 私有 `withLocks`，不宣称与上游逐调用锁实现完全等价；Windows DACL/权限传播的完整平台认证与卷/后端矩阵保持 `NOT_RUN`。
- Linux bwrap 真实执行依赖 Linux 平台提供的 bwrap 与命名空间能力；Windows ACL runner 的真实执行依赖 Windows ACL 上游包与 Windows CI；本地 Darwin 在 Seatbelt 下另验证真实 DSH PTY 与持久 PTC，不以跨平台结果外推。
- `packages/execution` 正式产品认证仍为 `NOT_RUN`。

## 代码与验证入口

- Native Plan A：[`packages/execution/src/native.ts`](../../packages/execution/src/native.ts)，合同测试 [`tests/contracts/execution-native.spec.ts`](../../tests/contracts/execution-native.spec.ts)，真实文件委派 [`tests/integration/execution-native.integration.spec.ts`](../../tests/integration/execution-native.integration.spec.ts)。
- Enhanced 双 Provider 与方言：[`packages/execution/src/enhanced.ts`](../../packages/execution/src/enhanced.ts)、[`internal/dialects.ts`](../../packages/execution/src/internal/dialects.ts)、[`internal/windows-profile.ts`](../../packages/execution/src/internal/windows-profile.ts)，合同测试 [`tests/contracts/execution-enhanced.spec.ts`](../../tests/contracts/execution-enhanced.spec.ts)。
- 文件效果见[真实效果与并发恢复](../../tests/integration/execution-fs.integration.spec.ts)、[跨发布与撤权](../../tests/contracts/file-effects-stage6.spec.ts)和[原生委派、补丁写回、分步移动与暂存归属](../../tests/integration/file-effects-stage6.integration.spec.ts)。后两项使用模拟准入。
- 操作帧与进程/PTY/PTC：[`tests/contracts/execution-runtime.spec.ts`](../../tests/contracts/execution-runtime.spec.ts)、[`tests/integration/execution-runtime.integration.spec.ts`](../../tests/integration/execution-runtime.integration.spec.ts)、[`tests/integration/execution-authority.integration.spec.ts`](../../tests/integration/execution-authority.integration.spec.ts)。
- 平台原生边界：[`tests/integration/execution-platform.integration.spec.ts`](../../tests/integration/execution-platform.integration.spec.ts)；平台条件用例按实际运行平台执行。
- S6-3 已关闭，证据与限制见[关闭报告](../reports/2026-12-19-stage-6-execution-adapter-closure.md)。日常回归使用 `pnpm acceptance:migration`，macOS CI 另执行运行义务。
