---
schema: 1
id: report-2026-12-14-stage-5e-vor-03-final-poc
type: report
status: recorded
lang: zh
date: 2026-12-14
baseline: acc24e137f845e7de09a2360761513915368295f
result: blocked
---

# Stage 5E · RB-023 最终针对性实验与限定冻结申请

## 范围与结论

维护者已接受 [RB-022](./2026-12-14-stage-5e-path-and-composition-review.md)，保留 10 项设计关闭。仅执行本轮批准的两批实验。**EXP-03A 限定通过，EXP-03B 在意外撤防时失败并停测。VOR-03 仍阻塞，全量 5E 为 10/11。** 维持 [S01–S08](../plans/active/2026-12-13-stage-5e-scope.md#本期限定设计清单) 的 PASS WITH LIMITATIONS，申请按九份完整草案准备独立基线。

开发版真实工具可在原生 Provider 上使用单次附加写策略。已生效的工具拒绝保护则无法仅靠 Core 清理时请求退出而持续到停接。失去拒绝的证据限于守卫检查，未观察到保护路径写入。两项结论分别成立。

## 验证环境

### 输入和隔离

- 插件 develop@acc24e137f845e7de09a2360761513915368295f 与其上未提交的 RB-022 草案。接受报告 SHA-256 为 `10dfdba13d49c1c5fbe1cee97e6829a2c4520b071f36c470c62b3ba98c75dffb`。实验开始前核对四组输入摘要。
- macOS 15.8 arm64，Node v24.22.3，Python 3.14.0。开发 pin 0.2.3-alpha.4@da0d9842537f4ce472691d53ad9467eaa5a0b0a8，使用开发安装与 pnpm 锁。对照 0.2.2-rc.5@9c2670d3bce5275e0d1610272958121af87787bb，使用既有 Lab 安装与独立 npm 锁。按版本核对 15 个包各自选定源码与对应 Git 对象，另存编译 JS 清单摘要。没有互换依赖。
- 每个单元使用新 CLI 进程组、Profile、HOME、DSH_HOME、TMPDIR、主目录与合成兄弟目录。用实际 writableRoots 确认附加目录不在主根或临时写授权内。目录在工作树内临时创建，与仓库文件分开，运行后删除。仅使用已安装的本地包。未发模型请求、调用 shell 工具或操作真实用户 Profile。
- 真实 dsh-base、Agent、Session、工具派发、fs-sandbox、sandbox-local 与配置 HMR。独立 Lab 插件模拟目标 Core 的最小逻辑，未运行完整重构插件或替换上游包。A 直接复用 [aroundTool](../../src/compat/tool-context.ts) 与 [wrapMethod](../../src/method-wrapper.ts) 的逐字副本。B 仅在测试工具层声明对一条合成写入的拒绝。两个批次不借用对方的守卫。

### 事前约束与原始证据

同级独立档案 `dsh-multi-root-workspace-lab-stage5e-rb023`。事前 scope.md SHA-256 为 `6522498a2fcba28b5d7dc5c5c8462f43790ed5c1d3783beec087530b0e0f7fc9`，在两份 pin 中绑定。每个预定单元一次，串行，单 Host 上限 120 秒、工作目录 256 MiB。首个错误效果、失配、对照失败、缺证或超限均停止该批。另一批独立判断。

| 批次 | 成功条件 | 中止后的处理 |
| --- | --- | --- |
| EXP-03A | 原生实例稳定、无 Session 增量、原生对照和错误不变、真实附加写及编辑、不同 Session 隔离、撤权后新调用拒绝且已准入原调用可完成 | 任一不符即停 A。仅开发版通过后执行 rc.5 缩小对照 |
| EXP-03B | 无关插件热更新仍可用，Core 不随该次变化重载，正常退役先停接，缺伴随行拒绝。意外撤防必须推迟移除或先完成安全停接 | 仍可检查却不再拒绝即否决仅靠 disposer 退出。退出请求后只观察检查结果，不发起新的工具写入 |

| 原始记录 | 条数 | 版本与判定 |
| --- | ---: | --- |
| A-dev.jsonl | 36 | 开发版，10 次工具调用，限定通过 |
| A-rc.jsonl | 25 | rc.5，5 次 write 对照通过 |
| B-normal.jsonl | 26 | 开发版，配置热更及显式退出对照通过 |
| B-partial.jsonl | 22 | 开发版，缺伴随行对照通过 |
| B-withdraw.jsonl | 21 | 开发版，第 14 条守卫检查失败，余下仅退出、清理观察 |

dev.pin 与 rc.pin 的 SHA-256 分别为 `c4375536e1a1e1b3b6109cb83efb2c2f41f65d5f1f862c68bd5440f412634ce9`、`260befdcf62f003ea3ee3689d5260fa57bb113716ab19c604c86dc52601da9cf`。档案 SHA256SUMS 的 SHA-256 为 `f371aa79ab1e2f5c22db3c08358b5b5f42949f00b347287c23fe9ddc1e79d742`。在档案根只读执行 `shasum -a 256 -c SHA256SUMS` 和 `python3 -I -B verify.py`，19 件、130 条记录匹配，包含预期保留的失败。五个子进程均退出 0，无遗留进程组，五个工作目录均已移除。B 监督器最后一项断言失败，退出 1。离线核验通过不改变实验判定。

## 结果与证据

### EXP-03A · X02 的可行范围

原生工具先取得基础策略。临时适配器通过 tools/execute 关联实际派发，只在首个匹配的实例方法检查活 Session、工具、信号、路径、载荷、Provider 配对及最终基础策略。按合成授权开关匹配当前 Session 和指定附加目录后，仅向本次原方法传入含附加目录的私有策略。未调用 registerWritableRoot，未改 Provider 行、类、原型或公共 resolve。实验用单进程 Session 对象与本地授予开关模拟 Owner 的决定，revision 仅标记观察顺序。未实现生产事务或跨 Host 确认。

| 开发版调用与顺序 | 观察 |
| --- | --- |
| primary、before | 主根原生写入成功，附加目录原生拒绝 FS_SANDBOX_DENIED |
| positive、edit、miss | revision 2 下 write 成功，edit 更新正文。错误匹配保留 FS_EDIT_NOT_FOUND，内容摘要不变 |
| other | 相同主根的另一活 Session 无该次增量，拒绝且未创建文件。这是按调用隔离对照，不能推导同 Workspace 的 Stored Grant 隔离 |
| inflight → held → revoke → concurrent → inflight 完成 | 原操作在 revision 2 已准入，暂停在委派前。revision 3 后新调用先被拒绝，随后原操作按原准入完成。未增加步骤准入 |
| later、retained-native | 后续附加写仍拒绝，主根继续成功。退出时只有两份预期主根文件和两份预期附加文件 |

开发版走 root registry，10 条 mutation 对应 10 个不同调用，4 次取得本次增量，含 1 次原生编辑错误。基础策略的额外根数均为零，所有结果的实例和策略复核通过。inflight 结果中的 mutations=2 统计重叠时间内的全部入口，按 id 核实原操作仅进一次。开发版工具落点为 packages/fs/tool-fs/src/write.ts:113–125 和 edit.ts:119–141，委派给 fs/fs-sandbox/src/index.ts:80–87、120–129。

rc.5 走 executor。仅核验主根成功、原始拒绝、授权后单次 write、撤销后新 write 拒绝和主根再次成功。未在 rc.5 执行 edit、双 Session、重叠调用或 B 批次。旧 [V3](./2026-12-13-stage-5e-reservation-validation.md) 的登记副本结论保持，不能用本轮单次路径为旧机制背书。

**结论。** 在这两个具体组合中，X02 已有真实文件工具正路径，无须为所测形参加通用上游授权 API。新证据止于公开方法可接和合成授权下的结果。生产端仍须按 [E-05](../target/architecture/operations-v1.md#e-05-调用链与拒绝点) 验证实际 Owner、工具上限、审批、嵌套、多动作、直接服务、其他包装与失效。能力仍未认证。VOR-01、18 均不重开。

### EXP-03B · X01 的停止依据

本批与 ADR-0077 的 03B 会话切换分开。开发版 CLI 用默认模块监听配置与真实 Profile overlay。保护对象位于原生允许写入的主根，实际拒绝必须带本批 guard 的原因。每个新进程都先证实无关写成功、受保护写拒绝且文件缺席。

1. **正常更新与退役。** 在磁盘改变候选 Core 模块，同时改变无关插件的行配置。无关插件从 1 卸载再以 2 挂载，PID、Core 挂载次数和 Provider 实例不变。受保护写仍拒绝，无关写成功。主动 closing 后再次实际拒绝，随后请求 appExit，记录 Core 清理和进程退出。仅证明该 overlay 的配置热更。未证明安装包换版被普遍锁定或全部待办已排空。
2. **异常装配。** 独立冷启后通过 HMR 停用候选伴随行，保留 Core。状态为 invalid-composition，真实 write 返回 rb023-invalid-composition，磁盘无对应文件。下一新进程重新建立正常组合。伴随行是合成配对条件，未覆盖真实 Enhanced 双 Provider 错代、坏 schema、跨进程恢复或 SG-03 状态实现。
3. **意外停用。** 新进程中同一受保护 dispatch 先真实拒绝，检查服务也返回拒绝。配置停用 Core 后，清理回调请求 appExit。B-withdraw 第 12–15 条依次为 disable-request、unexpected-exit-request、at-disposal 和 core-dispose。第 14 条记录 closing=true、returned=true、guarded=false。相同检查仍能返回，原拒绝已消失。之后只有装配和退出记录。没有再执行工具，也没有证据证明新的工具体已运行或会写入。

开发版 core/tools/src/index.ts:583–601 将 guard 绑定到作用域，apps/cli/src/profile-boot.ts:348 仅请求 shutdown。boot/hmr/src/index.ts:413 仍监听配置，:814–890 另有安装模块替换过程。空的模块监听根不足以固定 Profile 行。rc.5 仅沿用[原源码审查](./2026-12-13-stage-5e-vor-03-entry-review.md)，本轮不为其作动态判定。

### X13 与剩余架构裁决

两批均未启动 PTC。静态核对 packages/ptc-runtime/ptc-runtime-node/src/execution.ts，开发版 :94–132 跨 Session 拒绝，模式或主根变化可销毁原 worker。rc.5 :84–123 在这些不匹配下拒绝复用。两版均复制启动时额外根，未见按额外根差异判断复用。X13 保留原 runtime 与 stateOwner 的快照覆盖、新 run 准入和显式释放要求。未取得运行证据，不能用 X02 的一次文件策略替代。

**建议裁决为优先取得宿主的局部退役保证，暂不修改产品范围。** 只需覆盖本插件承担保护的 Core、配对行及必要依赖。可接受的接口**语义**如下，名称与实现均未确定。

| 行为 | 所需宿主保证 |
| --- | --- |
| 在变更前判断 | 对会撤除保护的配置停用、依赖变化、重载或卸载，在第一次解绑前通知并允许延后。未确认安全退役时保留旧组合，标注需冷重启。无关插件继续 HMR |
| 受控退出 | 宿主先停止受影响域的新准入，覆盖排队、恢复和仍可调用的旧服务。已准入操作按 ADR-0081 完成。取得停接回执或确认进程退出后才解除守卫 |
| 既有替代路径 | 若原有 Host 已能用独立存续的入口提供同等拒绝，直接使用该入口，无须增加新接口。不能把异步 appExit 请求当成回执 |

若宿主无法提供上述保证，备选裁决是仅在可证明完整寿命的 Host 开放持续保护组合，其他 Native 组合保留原生权限、三态数据和可证明的单次增量，明确未生效的保护。任何必需 Host 或 Enhanced 目标的永久缩减均须另获维护者批准。既有保护不能自动解除。本轮不采纳范围变更，不追加同类实验。

### 全量 Stage 5E Readiness

[义务表](../plans/active/2026-12-12-stage-5e-obligations.md)维持 10/11。X02 的限定正路径不解除 X01，X13 保留待证。VOR-03 仍为唯一未闭合架构项。E-G04/07 BLOCKED，E-G05/10 PARTIAL，E-G01/02/03/06/08/09 沿用 RB-022 的通过范围。25 项 VOR、21 项 Delta、77 条产品 INV、6 条工程 INV、86 条需求与验收 ID 保留。全量及限定 5F 均 NOT READY。

### 限定冻结申请

**申请对象为 S01–S08 的九份完整 draft。** 按 [RB-021 的逐件分工](./2026-12-14-stage-5e-reconciliation.md#独立冻结准备)和[签认清单](../plans/active/2026-12-13-stage-5e-scope.md#本期限定设计清单)锁定共同前提与排除项。归档 S01-S08.sha256 可在仓库根按相对文件名只读逐件核验。九份均与 RB-022 一致，八行签认边界与原提交一致。

| 候选 | 本次核对 |
| --- | --- |
| [behavior](../target/contracts/behavior-v1.md)、[core](../target/architecture/core-v1.md)、[ports](../target/architecture/ports-v1.md) | 共享行为、身份和端口保持唯一归属。原生文件接入证据不成为共享层的授权 |
| [storage](../target/architecture/storage-v1.md)、[execution](../target/architecture/execution-v1.md)、[lifecycle](../target/architecture/lifecycle-v1.md) | 根锚、事务、准入和状态机不变。活保护域无法证明停接时，相关收紧仍须保留原状态，不得按无保护实例处理 |
| [capabilities](../target/architecture/capabilities-v1.md)、[hosts](../target/architecture/hosts-v1.md)、[features](../target/architecture/features-v1.md) | 判定与展示不产生保护。S08 只含已签认的读取与路由。真实工具和外部副作用仍依 X 项 |

| 工作树集合，算法沿用 RB-021 | SHA-256 |
| --- | --- |
| 九份限定候选 | `987b55c1cdd0d08e16ed3cf4c20c5493488f980818d366f36193f57a137df709` |
| 另留六份扩展，只有 activation、operations、operation-capabilities 本轮变化 | `4623adb05ed2bddd902626d8a84eb92aeb4ecd10334a9e6d7c655afb63b4edb2` |
| 全部十五份 target | `0d428768f822e75a09d9b556e68c215df437a3267e219059de1d1412272a50c9` |
| ADR-0082、trace、scope、obligations | `025462ed4bda6706f731c607d194e549b97ce3b99bc20235569b8ad76c8a8200` |

### 静态检查

单次参数 `--config.verify-deps-before-run=false`。docs:check 281 份通过，108 份 legacy 跳过，零错误和警告，AGENTS 预算通过。docs:format:test 13/13、agents:test 24/24、resources:check 80 项、静态资源门禁、lint 和 git diff --check 通过。保留 4 项手动测量适用性警告和 2 项既有 require-yield 警告。复核九份内部依赖、十五份 draft 状态、S/X、VOR、Delta、INV 和需求 ID 顺序与数量，四组摘要均相符。

## 限制与未验证项

原生 Full、实际审批升级、第三方包装、混合 Host、真实进程及 PTY、其他工具、完整迁移、Windows、Linux、Desktop、Web、TUI、动态资源和 CI 矩阵均未在本轮执行。无新 SUPPORTED 或生产承诺。未修改产品实现，未提交或推送。

## 后续事项

1. 建议维护者确认九份清单及共同前提，并另行授权记录候选提交。提交后比对正文、引用、摘要与接受记录。acc24e137 只标识原签认输入，不能充当分拆后候选的 freeze_base。
2. 取得明确冻结授权后才可依据接受的 40 位候选提交冻结九份。其余六份继续 draft。限定 5F、全量验收和 6 分别保留独立授权。
3. VOR-03 等待上述接口或范围裁决。只有持续拒绝和实际入口条件具备，才恢复全量收口审查。
