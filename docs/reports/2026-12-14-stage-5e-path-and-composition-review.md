---
schema: 1
id: report-2026-12-14-stage-5e-path-and-composition-review
type: report
status: recorded
lang: zh
date: 2026-12-14
baseline: acc24e137f845e7de09a2360761513915368295f
result: blocked
---

# Stage 5E · RB-022 路径授权、VOR-03 复判与 Stage 5F Readiness

## 范围与结论

维护者已接受 [RB-021](./2026-12-14-stage-5e-reconciliation.md)，正式批准[集中裁决](./2026-12-14-stage-5e-align.md) P1–P3，保留 P4 并明确不得借此恢复普遍 TOCTOU 原子性要求。[ADR-0082](../decisions/ADR-0082-path-based-file-authorization.md) 已记录决定。VOR-18A 不变，18B 与 X03–08 的本地设计问题解除。各端实际效果仍待验。

**全量 5E 由 9/11 到 10/11，仍为 BLOCKED。** 唯一剩余架构义务是 VOR-03。最小 Native 路径可避开长期写根，但已承担的拒写保护在守卫先于服务退役时没有可依赖的持续拒绝点。保留能力分期。原 S01–08 仍为 PASS WITH LIMITATIONS，九份候选内容未变。两个范围都未冻结，5F 均 NOT READY。

## 验证环境

在 develop@acc24e137f845e7de09a2360761513915368295f 上顺序复核两轮未提交草案。该提交对应 RB-020 的签认输入。RB-021 的复判报告与裁决包 SHA-256 分别为 `f0eb0392f966653a7d713669ea9987ab46aae0d06500fb887565bc3c21ec01fe` 与 `681a463481d11ae1a50ad577369f673dccf627c9aa053657e2e5ff53ac4e88a9`。修订前已核对其四组摘要。

沿用[原输入](../plans/active/2026-12-12-stage-5e-design.md#基线与非目标)。下文上游行号相对 DSH 0.2.2-rc.5@9c2670d3bce5275e0d1610272958121af87787bb 的 packages/。0.2.3-alpha.4@da0d9842537f4ce472691d53ad9467eaa5a0b0a8 仅作开发对照。只读源码、历史记录与用例，未复跑任何实验。

## 结果与证据

### 18B 按权限差异复判

对照[原有需求](../requirements/local-workspace.md)、[本地合同](../contracts/local-authorization.md)、[平台限制](../reference/platform-capabilities.md)和[原文件实现](../../src/fs.ts#L107)。原路径从 displayPath 重解，拒写先于包含检查，传递 fresh target，移动验两端。[原有用例](../../tests/fs-parity.spec.ts#L429)覆盖消失、重定向、两端与原生差分。这些材料能定位原有保证，不能签发目标证书。

- **原合同。** 根及代次、实际工具和写集合、路径重验、原生意图及结果均保留。[18A 样本](./2026-12-13-stage-5e-vor-18a.md)只支持所测目录识别。原生版本和叶身份是不同断言。
- **重构增量。** 新的 Host 交接、迟到回调、共享可改写来源或跨域重选若能让另一主体代写，必须消除该差异。核对输入由谁控制、谁有权限、原生基准能做什么、当前承诺禁止什么、第一处可停止的位置。原生 Full 能写也不能抵消已承担的拒绝。
- **既有限制与强化。** fs/fs-local/src/index.ts:124–145 只有实例内按键串行。检查后同名普通换叶、合法旧进程用自己的快照写入以及[独立祖先外移](./2026-12-13-stage-5e-vor-18b.md)分开记录。[external-swap](./2026-12-13-stage-5e-vor-01.md)证明普通按名操作不会固定原对象，未证明特定插件新增权限。无须以普遍 inode 条件、跨进程锁、全窗口线性化或零竞态证明换取设计关闭。

| 入口 | 原生机制与可行性 | 复判及剩余验证 |
| --- | --- | --- |
| X03 建父和暂存 | fs/fs-local/src/fsio.ts:616–650 创建私有随机目录，wx 打开后经句柄写入和同步，按平台处理权限 | P1/P4 复用原生路径。新增转交必须核父、来源与属性。仅有随机名不能证明跨权限来源可信 |
| X04 新建 | 同文件 :650–658 排他 link，冲突映射保留。临时文件 wx 不能证明最后发布排他 | P4 保留 FS_NOT_OBSERVED。既有新建对照不覆盖未跑的源替换、目的抢占或其他卷 |
| X05 覆盖 | :658–669 有 rename、Windows replaceFile 及目标消失后的回退。index.ts:348–375 保留原意图和类型检查 | P2 接受普通同路径竞争，保留 FS_STALE_VERSION。验证回退及 DACL 来源，不能把受保护属性变化当内容竞争 |
| X06 编辑与补丁 | index.ts:222–305 保留匹配、版本、原文与编辑结果。[适配面](../../src/compat/fs-patch.ts)按真实方法展开 | P2 不增加末次 CAS。apply_patch 逐实际 mutation 取 A。分别验部分成功、失败、未知和未执行项 |
| X07 删除和移动 | index.ts:299–346 非递归删除，移动先验证两端并发布，再删源。目的已发布时出现可识别的删源错误，可返回 sourceDeleted=false 和 sourceFailure | P3 允许按名删除。分步移动在 [Enhanced 文件适配](../target/architecture/operations-v1.md#e-04-文件效果)内复核，保留原期望值及最后取消点。仅包原生 moveFile 的分步增量不合格 |
| X08 清理与并发 | fsio.ts:628–694 以 stagingCreated 辨别本次创建，原生按名清理目录，提交后清理失败不撤销发布 | P4 保留清理归属。插件新增清理不继承通用递归权限。分别核对并行工具、另一 Workspace、旧进程与可改写来源，已知受管越权不得按外部竞争放行 |

**X07 的实现边界。** rc.5 的锁为私有，internals 标注为测试用途，:338 前无公开删源回调。不能用事后复核、直接读私有字段或拆成两次授权补缺。Enhanced 自有 Provider 可在实例内保持所有相关 mutation 的同一键序，在本地文件分步实现中把复核放到非递归删除前。原生工具、审批和调用帧沿用，文件步骤须逐版本做原生差分。开发对照 util/file-operations/src/index.ts:47–80、533–552、756–776 提供 FileOperationEnv.fs，实际删除可经 fs.rm 委派。仅 canWrite 检查仍早于发布，错误还会被映射，故此对照不能替 rc.5 提供接缝或证明版本冲突保真。

以上结论依 [AR-05](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md) 区分本地设计与运行验收。存在正向实现、停止点和部分结果，未把整类文件操作拒绝作为通过依据。若实际适配遗漏强制检查或引入可达越权，阻止该组合交付。若必需路径无等价实现，重开相应设计项。

### VOR-03 集中复核

**最小正向方案。** 按 [0081](../decisions/ADR-0081-admission-based-revocation.md) 只在真实新调用准入。两模式完整保存、读取和迁移三态。干净 Native 正常保留原生权限、管理与读取，显示未生效原因。仅对可可靠委派的 workspace-write 文件方法尝试一次调用内的附加写。Enhanced 完整执行目标独立保留。

1. **X02，排除 Session 临时登记。** sandbox/sandbox-policy/src/index.ts:208–219、232–260 的登记影响同一 Session 的后续解析。撤销不会回收副本。[V3](./2026-12-13-stage-5e-reservation-validation.md) 中观察者用旧方法与策略新写成功，未证明真实 Agent 已复用。准入合同允许原调用完成，不能授权另一调用。即使 finally 注销，也存在并发借权窗口。
2. **X02，单次委派待证。** fs/tool-fs/src/write.ts:112–124 在解析策略后仍等待路径和意图。fs/fs-sandbox/src/index.ts:80–177 的 writeText、editText、patchText、moveFile 第五参及 deleteFile 第四参接收本次策略。sandbox/sandbox/src/roots.ts:85–112 在工作区写模式消费额外根。故可在[实际 mutation](../target/architecture/operations-v1.md#e-05-调用链与拒绝点)按 A 给已核实的原生方法传私有副本，避免通过 resolve 提前交付。旧原生引用拿不到本方增量。保留原先授予的独立权限，不能由调用者指定新增根。
3. **可用性判据。** [aroundTool](../../src/compat/tool-context.ts)能关联派发，[现有方法适配](../../src/method-wrapper.ts)提供实例级先例。二者都不能证明内置工具在保持 Native Provider 的条件下有独占委派点。须排除旧登记、第三方再包装、共享数组、并行借用与改派。无法接入的内置方法只缺本项增量，需精确的本次策略消费位置。只读会话固定写、Full 减权或保护 home、Windows 进程扩根分别见[操作矩阵](../target/architecture/operation-capabilities-v1.md)。不以文件形参外推进程。
4. **X13，保持原运行时。** ptc-runtime/ptc-runtime-node/src/execution.ts:84–123 以 stateOwner 对象关联 worker，原生只比较模式、主根和 Session，已复制的额外根仍由旧进程持有。使用原 runtime 与 owner 对象在本地保守记录首次可能保留的权限。新 run 重新准入，覆盖才可复用，释放完成前不遗忘。原程序和原 PTY 输入仍按快照。无需 worker 握手，未知存量、旧入口与并发释放仍需分证。
5. **X01，正常与异常路径。** [装配设计](../target/architecture/activation-v1.md#逐入口拒绝与恢复)用首次可达即检查的 Enhanced 方法、审批后 guard、执行前复核及[公开进程入口](../../src/process-fence.ts)覆盖正常派发。部分、混合、缺失、错代和坏 schema 不能产生 Ready、marker 或 grant。SG-03 仍是状态反例。03B 仅保护已覆盖的 Session 转换，不能消除已处于 Full、直接服务或守卫退出的风险。

**守卫退出顺序。** [process-fence.ts:364–401](../../src/process-fence.ts#L364) 在注入作用域内安装 shell 与 PTC 方法包装。[method-wrapper.ts:37–43](../../src/method-wrapper.ts#L37) 清理会恢复前一层或删除自有属性。即使给旧包装闭包加失效检查，也覆盖不到清理后重新取得的原生方法。反之，仅保护新方法也无法证明旧引用已经停用。这解释了为何需要逐入口检查寿命。

**全量停止点。** 取已实际承担 L2 拒写的实例，受管调用仍在等待，尚未取得 A。boot/hmr/src/index.ts:264–281、696–746 的串行化和事后事件不能保证首次卸载前可拒绝，boot/app-boot/src/index.ts:369–395 可先移除旧行。core/tools/src/index.ts:384–400 的 guard 随作用域释放。pipeline.ts:200–214、277–280、306–309 的默认路径可继续到工具体。若 Full shell 服务或旧入口仍可接收新调用，shell/bash-sandbox/src/index.ts:89–103 又会跳过 confine。此时单次附加根已完全移除仍不足以执行已承诺的拒绝。这是[现有接缝](./2026-12-13-stage-5e-vor-03-entry-review.md)缺少持续拒绝依据的具体顺序，非新实验结果。未激活且无遗权的原生 Full 与合法在途调用均不属于此例。

优先证明相关调用者与守卫同寿命，或在既有且能存续的入口按失效绑定拒绝，包括排队、直调、旧引用和新子树。若均不成立，最小上游需求仅为**受影响组合首次撤防前可阻止变更或安全停接**。事后通知、状态纠错、未授权的 B 冷启后备、取消 Native 写目标或禁用全局 HMR 均不解决本项。没有要求接管未受管工具或新增执行基础设施。

**按实际 Host 缩小核验范围。** 依据[启动与服务调查](./2026-12-13-stage-5e-vor-03-entry-review.md#哪些入口实际等待了什么)和[宿主适配](../target/architecture/integration-v1.md)，只对确实交付增量或承担限制的入口展开。下列候选均未取得运行证据。

| 入口 | 可复用的位置 | 必须补足的退役条件 |
| --- | --- | --- |
| CLI、Web | runProfile 与 appReady 可定位启动次序，后端按实际活 Session 关联 | 网关等待不封闭进程内服务。后端停止或在撤防前切断恢复、排队及直调。刷新页面无效 |
| Desktop | 独立 desktop-host 后端沿用相同检查 | 关闭窗口、退出命令或传给 CLI 的参数不足。须核实后台实例与旧服务都已停接 |
| dsh-TUI | 子进程和进程内 kernel 分开绑定 | Loader 等待和根命令守卫不覆盖文件调用。切 kernel 时先停受管请求再解除绑定，保留来源映射缺口 |
| 子任务、恢复任务与其他实际消费者 | 在公共文件、shell、PTC、Agent PTY 入口按实际来源复核 | 新子树和延迟回调不继承父调用的 A。未受管的独立 DSH 入口不由此新增接管要求 |

**可解除的标准。** 同一组合须能解释正常 write/edit、bash 与 Agent PTY 的准入，分别定位异常组合及失联时仍存在的最早拒绝点，并证明不会产生新 grant 或实际效果。还须保留另一 Session 的合法操作与显式恢复正路径。若某端只有单次文件增量且从未承担独立拒写，证明副本不逸出及新入口无法复用即可处理该增量，不以 Full 保护缺口一概阻塞。其余已承担保护的组合仍逐项核验。这些是设计可行性条件，实际运行证据仍交后续阶段。

### S01–S08 与冻结候选

[原签认清单](../plans/active/2026-12-13-stage-5e-scope.md#本期限定设计清单)的八行逐字保留。只复判以下依赖，不将 X 的本地设计解除计入 S。

| 范围 | 影响与边界 |
| --- | --- |
| S01、S02、S05 | 身份、事务与确认不变。活保护域收紧仍以封闭证明为前置，X01 未解不能提交冲突变更 |
| S03、S07 | 三态保存与保护实效继续分列。单次文件增量不产生全 Session 保护，异常组合不报健康 |
| S04 | 根锚、替换与补录不变。普通叶放宽只在 18B |
| S06 | 共享四值与六关不变。文件能力退役与新增变体只在扩展表，旧 0080 引用按替代链解释 |
| S08 | 本地读取、投影、路由不变。实际写入、启动或清理仍按真实 X 项验收 |

沿用[九份清单与摘要算法](./2026-12-14-stage-5e-reconciliation.md#独立冻结准备)。逐文件核对九份及其内部 target 引用。六份扩展中仅 extensions、operations、operation-capabilities、activation 改动。integration、distribution 不变。裁决及追踪依据须按本轮版本随候选保存，旧治理摘要不能继续标作当前。摘要只标识工作树输入，不构成冻结基线。

| 集合 | SHA-256 |
| --- | --- |
| S01–08 九份完整候选 | `987b55c1cdd0d08e16ed3cf4c20c5493488f980818d366f36193f57a137df709` |
| 另留六份 | `8f64e3f44dbfaf6da7412248944fb24b04f3d89835420312533f15cf52bdeab2` |
| 全部十五份 target | `3021a60b6358ec4cad7cbff3b18f72fa04deb3f347ae01ff5ce3023a9d9a4690` |
| ADR-0082、[trace](../plans/active/2026-12-12-stage-5e-trace.md)、[scope](../plans/active/2026-12-13-stage-5e-scope.md)、[obligations](../plans/active/2026-12-12-stage-5e-obligations.md) | `2e9d9f346837f66da23a11fc5cdd453a750ce4db2ea641a88d8ed68fc234a662` |

### 全量门禁与 Stage 5F Readiness

| 门禁 | 复判 |
| --- | --- |
| E-G01/02/03 | PASS 设计输入、行为归属、接口与责任。0082 已取代待定提案 |
| E-G04 | BLOCKED，仅余 VOR-03 持续拒绝与实际入口问题 |
| E-G05 | PARTIAL，状态判定与执行拒绝仍须分证 |
| E-G06/08/09 | PASS 映射、追踪、草案治理。原 ADR 正文未改 |
| E-G07 | BLOCKED，10/11。保留 25 项，19、25 的设计单列 |
| E-G10 | PARTIAL，签认与候选边界已核对，未形成正式冻结基线 |

限定 5F 尚缺独立版本基线、冻结与阶段授权。全量另缺 VOR-03 收口和全量验收。沿用[原入口要求](./2026-12-12-stage-5e-readiness.md)。21 项 Delta、77 条产品 INV（64/12/1）、6 条工程 INV、86 条需求与验收 ID（含 22 条 AC）及全量 25 项 VOR 均保留。

### 静态校验

Node 24.22.3、pnpm 11.25.0，沿用单次参数 `--config.verify-deps-before-run=false`。docs:check 通过，280 份受检、108 份 legacy 跳过，0 错误、0 警告，AGENTS 预算通过。docs:format:test 13/13、agents:test 24/24、resources:check 80 项、静态资源门禁、lint 和 git diff --check 通过。保留 4 项手动测量适用性警告及 2 项既有 require-yield 警告。

复核前后 ADR 正文、签认输入、S/X、Delta、产品 INV、需求及 AC、VOR 的 ID 与顺序。十五份 target 均为 draft，没有 freeze_base。已逐组重算摘要，九份共享文档无指向其余六份 target 的直接链接。

## 限制与未验证项

新增运行、真实工具、HMR、平台与卷、迁移、双包、动态资源和 CI 矩阵均为 NOT_RUN。没有提升历史证据、认证或发布状态。未实施生产改动、未冻结、未进入 5F/6、未提交或推送。

## 后续事项

优先核实 X01 的 shell 与 Agent PTY 守卫在首次撤防前能否安全停接，再逐方法确认 X02 单次委派与 X13 关联覆盖。保留正常执行、异常拒绝无副作用、另一 Session 不受影响及显式恢复四类对照。未解前维持分期。达到原门禁时优先恢复全量复核，另请验收与阶段授权。
