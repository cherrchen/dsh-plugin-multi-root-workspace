---
schema: 1
id: plan-2026-12-12-stage-5e-design
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: accepted
closure_report: report-2026-12-14-stage-5e-freeze
---

# Stage 5E 目标架构详细设计

## 目标与范围

维护者于 2026-12-12 批准启动详细设计。交付 [TO-BE 规格](../../target/README.md)、[追踪矩阵](./2026-12-12-stage-5e-trace.md)、[设计义务登记表](./2026-12-12-stage-5e-obligations.md)及检查点报告。范围包括工程设计、已批准的文档治理、RB-008–012、018、023 限定验证及 RB-014、016、018、020–022、025 正式修订。

## 基线与非目标

- 初始工作树干净，develop@8da32aefef6d024a356bf44e512e7ffaeb2da3ed，直接父提交 a83a7cd9d00fb11c41b45f7730028fb2644f92dc。沿用 [5D 验收](../../reports/2026-12-12-stage-5d-acceptance.md) CLOSED / PASS WITH LIMITATIONS。其六份 [active 原位历史](../README.md) 只读，目录状态不表示重新打开。
- [5D 计划](./2026-12-12-stage-5d-architecture-decision-closure.md)、[OD](./2026-12-12-stage-5d-open-decision-register.md)、[Delta](./2026-12-12-stage-5d-contract-delta-register.md)、[执行面](./2026-12-12-stage-5d-contract-delta-specifications.md)、[系统面](./2026-12-12-stage-5d-contract-delta-specifications-system.md)、[VOR](./2026-12-12-stage-5d-verification-obligation-register.md) 用于追踪；语义按需求、合同与 [ADR](../../decisions/README.md)。
- feat/refactor-poc@a484866c829d56931dab13d90a4f36b8a2b3636e 只读 Git 对象；邻仓 dsh-multi-root-workspace-lab Round 1–4 仅读。DSH dsh-v0.2.2-rc.5 对应 9c2670d3bce5275e0d1610272958121af87787bb；@deepseek-harness-tui/dsh-tui@0.20.2，source pin cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0，SOURCE_MAPPING_UNVERIFIED。
- 不迁包、不改生产、上游、历史或现行行为，除 RB-008–012、018、023 外不运行新实验，RB-025 仅准提交推送 develop，不冻结、发布或启动 5F/6。

### 输入复核

冻结树 evidence/stage5c2/harness/takeover-lane.mjs:45–153 与 results/safety-takeover/takeover-summary.json（相对同一 stage5c2 目录）显示 p 下两个独立 PID、相同 storeId、原生 Provider，Owner grant/revoke 后 Follower 真实 write、SIGKILL 屏障拒写、升主及新写撤销。SG-02 包含该双 Native 路径，未覆盖完整并发、异构与全工具。不同 primary 互写不能证明共享物理目录的独立登记。SG-03 判定拒绝与 status 虚报同时成立。

CD-AM-02 原按 ADR-0068 解释。RB-021 起按 ADR-0081 与 CD-A09 解释。跨域 CD-A09 唯一行为 owner 为 TGT-AUTHORITY，CD-A11 为 TGT-IDENTITY，消费方引用。以上均不追改 5D。

## 任务与依赖

### Design Decision Map

分类记录首次判定，状态列记录处理结果。以下各轮的阻塞与授权以当时为准，当前结论见收尾。

| ID | 分类 | 前置 | 记录与去向 | 状态 |
| --- | --- | --- | --- | --- |
| RB-001 | ALIGN | schema v1 无 design 类型 | 维护者本轮明确批准新增 target 类型、配套治理与测试，未授权冻结；[规则](../../../.agent/skills/documentation/SKILL.md) | verified |
| RB-002 | AUTO | 5D 原始证据 | 上述输入复核，保留 77 产品 INV 与另列的 6 工程 INV | verified |
| RB-003 | AUTO | 001、002 | A，E-01/02 的身份、合同、依赖及 E-03 接口方向 | applied |
| RB-004 | BLOCKED | 003、006 | B，E-04–06，阻塞经 RB-025 解除 | applied |
| RB-005 | AUTO | 003、004 | C，E-07–10 的认证、Host、能力、双发行与全链追踪 | applied |
| RB-006 | ALIGN | 002、003 | 维护者本轮有条件批准 Live Owner Execution 方向，适用条件见下；[协议](../../target/architecture/execution-v1.md) | applied |
| RB-007 | BLOCKED | 004 | [设计义务](./2026-12-12-stage-5e-obligations.md) 11/11 | verified |
| RB-008 | ALIGN | 004、006、007 | ALIGN-01 选择 A，仅限独立 Lab 的 VOR-01 最小验证。[ALIGN-01 分项证据](../../reports/2026-12-13-stage-5e-vor-01.md) | verified |
| RB-009 | ALIGN | 004、006、007 | ALIGN-02 选择 A，独立 Lab 限定 rc.5 同 Profile/Store 双向异构 Host。[分层证据](../../reports/2026-12-13-stage-5e-vor-02.md)；仅完成验证批次，VOR-02 仍 BLOCKED | verified |
| RB-010 | ALIGN | 004、007、009 | 维护者批准 ALIGN-03 单 Host 最小验证。[首个启动缺口已记录](../../reports/2026-12-13-stage-5e-vor-03.md)，按停止条件结束，VOR-03 仍 BLOCKED | verified |
| RB-011 | ALIGN | 004、007、010 | 维护者批准 ALIGN-18A 独立 Lab 的 Darwin 目录锚验证。[限定样本通过](../../reports/2026-12-13-stage-5e-vor-18a.md)，VOR-18 仍 BLOCKED | verified |
| RB-012 | ALIGN | 004、007、011 | 维护者批准 ALIGN-18B 的 Darwin 新建发布验证。[祖先移动后发布到合成根外](../../reports/2026-12-13-stage-5e-vor-18b.md)，已按停止条件结束，VOR-18 仍 BLOCKED | verified |
| RB-013 | AUTO | 004、007、010、012 | 按维护者指示回到 VOR-03。[只读复核宿主入口及冻结绑定](../../reports/2026-12-13-stage-5e-vor-03-entry-review.md)，补足 E-06 的判定条件，仍 BLOCKED | applied |
| RB-014 | ALIGN | 006–013 | 维护者正式采纳 [A1 B1 C1 D1 E1](../../reports/2026-12-13-stage-5e-security-align.md)，授权 [ADR-0076](../../decisions/ADR-0076-host-relative-security.md)、目标规格及门禁复判 | applied |
| RB-015 | ALIGN | 014 | 维护者采纳[集中决策包](../../reports/2026-12-13-stage-5e-local-execution-align.md)的 01A、03B、18B-2，限定拒绝范围，未批准检测窗口或等权换对象 | applied |
| RB-016 | ALIGN | 015 | 按裁决建立 [ADR-0077](../../decisions/ADR-0077-local-execution-boundaries.md)，完成[最小实现设计复核](../../reports/2026-12-13-stage-5e-execution-review.md) | applied |
| RB-017 | ALIGN | 016 | [集中决策包](../../reports/2026-12-13-stage-5e-bounded-closure-align.md) 已获裁决。确认 R1，暂缓 R2，批准 V1、V3 | applied |
| RB-018 | ALIGN | 017 | [ADR-0078](../../decisions/ADR-0078-locked-execution-reservation.md) 与[验证结果](../../reports/2026-12-13-stage-5e-reservation-validation.md)。V1 限定样本完成，V3 触发停止条件 | verified |
| RB-019 | ALIGN | 018 | 维护者接受 RB-018 结果，停止同类实验。[上游依赖与产品范围决策包](../../reports/2026-12-13-stage-5e-upstream-scope-review.md)已获裁决 | verified |
| RB-020 | ALIGN | 019 | 维护者批准[能力分期](./2026-12-13-stage-5e-scope.md)、Native A、保留 R1 和限定 18B-3。ADR-0079/0080 与目标合同已同步 | applied |
| RB-021 | ALIGN | 020 | 维护者签认 develop@acc24e137 的 S01–08，PASS WITH LIMITATIONS。0081 恢复按操作准入，Native 按实效。18B [集中裁决](../../reports/2026-12-14-stage-5e-align.md)当时待定 | applied |
| RB-022 | ALIGN | 021 | 维护者接受 RB-021，批准 P1–P3、保留 P4。0082 恢复路径授权。X03–08 设计解除，03 仍阻塞 | applied |
| RB-023 | ALIGN | 022 | 接受 RB-022。03A 限定通过，03B 撤防失败停测 | verified |
| RB-024 | ALIGN | 023 | [LC-1–4](../../reports/2026-12-14-stage-5e-protection-lifecycle-align.md) 已批准 | applied |
| RB-025 | ALIGN | 024 | 0083，恢复全量送审，停止限定冻结准备 | applied |

### RB-018 · 取证停点

V3 旧策略写入后停测，未继续换图或 Enhanced 异常对照。verified 仅指取证完成。原 R2 未启用。当时仅采纳 0080。

### RB-016 · 最小实现复核

撤权、按 Session 拒绝与对象边界见[矩阵](./2026-12-12-stage-5e-trace.md)。后续执行位置与失权取舍由 RB-017 裁决。

### RB-014 · 适度性裁决

2026-12-13 维护者确认[适度性复核](../../reports/2026-12-13-stage-5e-security-contract-proportionality.md)的前提、限制与残余风险。已登记设置与本 Host 实效分开，保留仅承担保护的 Host。原 Host 优先，逐接口有界移交，按实际消费路径协调，独立外部移动例外不复验。保留必需能力。决策含义见 ADR-0076，实施影响见[追踪矩阵](./2026-12-12-stage-5e-trace.md)。

本次仅授权正式合同修订与详细设计收口。下列 RB-006–013 为历史，全启动隔离、代执托管和普遍祖先稳定性不再作为前提。当时判定见[收口复核](../../reports/2026-12-13-stage-5e-security-closure.md)。不新增实验、生产实现、冻结、移交或发布。

### RB-006 的授权范围（历史）

维护者允许由 Live Owner 控制依赖插件附加权限的最终文件步骤、受限启动及 PTY 输入。原生工具、Session、交互和无关操作留在发起 Host。Authority 与 Execution Runtime 分责，禁止任意文件或命令 RPC。原 Host 沙箱、工具上限、授权范围及确认不可扩大；Native 保持原生 Provider，缺精确接缝最小拒绝。允许逐操作选择安全等价机制。

须证明 COMMIT 与实际开始、Lease、代际、异步排队、旧 Owner、接管和已运行快照的关系。terminal.write 是输入检查点。进程归属、流控、取消、清理、Owner 死亡与 SSH 凭据隔离分别举证。该决定不授权新 PoC、生产实现或降低合同。VOR-01/02/03/23 未证路径继续阻塞。

### RB-008 的执行边界

维护者单独授权 A1 发布与撤权、A2 rc.5 受限启动及句柄、A3 PTY 写入与崩溃接管。A3 发生进程生命周期分歧后才执行独立 Supervisor 对照。仅该实验批次执行完毕，VOR-01 保留 BLOCKED。维护 ADR-0068、RB-006、原生 Provider 与全部 Enhanced 范围。未授权正式采用 Supervisor、生产 Hook、综合 PoC 或其他义务实验。

### 2026-12-13 暂停交接（历史）

维护者已接受 ALIGN-01 最小验证成果与 VOR-01 BLOCKED，批准 ALIGN-02 最小验证。按维护者后续要求在 RB-009 完成、结果记录后暂停。**Stage 5E BLOCKED / acceptance pending，5F NOT READY**。四项设计阻塞不变。实验批次完成不等于关闭义务。未授权生产实现、综合 PoC、正式选型、缩减功能、修改合同、冻结、提交或推送。

以下为暂停时的交接记录，续审进度见下节。重启时先读本节、[义务表](./2026-12-12-stage-5e-obligations.md)和 [ALIGN-02 报告](../../reports/2026-12-13-stage-5e-vor-02.md)。先核对 git status 与 HEAD，保留现有未提交的治理改动、计划、报告及 docs/target/ 草案。两个独立同级 Lab 均另存于 Git 树外，按两份报告只读复核清单，勿覆盖原始记录。无需重跑已完成样本。当时待续的四项工作如下。

1. **先处理 02 与 03 的接口。** E-05 对照双向证据，分开 Profile 意图、HostRun、双 Provider 引用、能力 epoch 与 Authority gen。把 E-06 的 run 登记与受影响域 closing 的先后、失联名单重建、迟到和重复证明、事务复核、接管恢复确认串起来。未能证明实例全集与持续锁闭时拒绝整个限制变更。冻结样本接管后 post 成功须按 ADR-0062 处理，不能直接作为目标成功条件。
2. **03 仅设计分析。** 对照 rc.5 pipeline.ts:200/214/307 与 [生命周期](../../target/architecture/lifecycle-v1.md)，逐条列出启动未注册、guard 缺席、直接服务、异步队列、HMR 与卸载空窗的第一处不可绕过拒绝点、状态及显式恢复条件。仅有 write 派发拒绝无法覆盖这些路径。保留 SG-03 状态虚报反例。
3. **18 仅设计分析。** 对照 [存储](../../target/architecture/storage-v1.md)分别核对目录授权锚的跨重挂载、防复用，以及单次 I/O 的祖先、父目录、源和目的名在最后检查至发布间的稳定性。A1 的目标文件替换不能直接推出授权根发生替换。与 01 分别举证，任何一项不明都不能推出可安全发布。
4. **最后汇总 01。** 保留 [ALIGN-01](../../reports/2026-12-13-stage-5e-vor-01.md) 的正例、反例和未知项。A2 句柄代理子集不重测。A3 按 [ADR-0068](../../decisions/ADR-0068-revocation-and-in-flight-timing.md) 第 5–7、10 项区分普通撤权不自动 kill、Authority 崩溃后进程实际存续、主端与后代归属及回收、后续输入重验。核对 [产品定义](../../requirements/product-definition.md)、[本地需求](../../requirements/local-workspace.md) 与 [本地授权](../../contracts/local-authorization.md)，未找到崩溃后原 PTY 无损恢复的明确承诺。不得据此允许主动终止、默认丢失资源或擅加恢复保证。待 02/03/18 分析形成后再提交综合执行架构比较和下一轮建议。Execution Supervisor 仅为候选，异步失权通知、心跳和超时不能证明严格 fencing。

下一轮不自动开跑。新增实验逐项另提 ALIGN，VOR-01 第二轮未授权。保持 ADR-0068、RB-006、Native 原生 Provider 与 Enhanced 合同不变，不进入 5F/6。

### 2026-12-13 首次续审与原提案

本轮已按交接顺序完成只读复核和草案修订。基线与父提交未变，保留原工作树，未运行新增实验。四项阻塞仍归 RB-004/007，详见[义务表](./2026-12-12-stage-5e-obligations.md)与[证据及执行架构比较](../../reports/2026-12-12-stage-5e-readiness.md)。

| 交接项 | 本轮产出 | 下一步所需决定 |
| --- | --- | --- |
| 02 与 03 | [运行登记](../../target/architecture/storage-v1.md)、[限制提交与接管](../../target/architecture/execution-v1.md)串起 [E-03](../../target/architecture/ports-v1.md) 与 [E-07](../../target/architecture/capabilities-v1.md) 的版本检查 | 先验证登记前的封闭是否可实现，再评估真实事务。不得拿模型的名单当生产全集 |
| 03 | [生命周期](../../target/architecture/lifecycle-v1.md)逐路径标出需要的第一处拒绝点、状态和恢复 | 先审查下列最小验证提案 |
| 18 | [物理锚与单次 I/O](../../target/architecture/storage-v1.md)区分重挂载、防复用与发布稳定性 | 按平台分别提交候选原语及排除条件，不能以普通 rename 继续推导 |
| 01 | [执行协议](../../target/architecture/execution-v1.md)区分输入检查、后端排队、实际交付与资源回收 | 后续若单独验证 PTY，优先核对下层排队、短写、失权与主端归属。A2 已证子集不重复，Supervisor 不选型 |

**ALIGN-03 原提案，已获批准，执行结果见下。** 限独立 Lab、固定 rc.5 和隔离 Profile，先看单 Host 是否存在不依赖插件自身存活的拒绝入口。按以下次序缩小问题。

1. 建立合法 Native 与同代 Enhanced 的正常对照，确认受管工具确实能触达独立观测点，并记录实际双引用、状态与守卫寿命。用户终端和无关 Workspace 作不受影响对照。
2. 先检查启动未登记、缺管理行、移除 guard、旧服务引用四种情况。核对工具派发与直接服务两条路径。若不存在更早的宿主隔离或安全退出证明，记录首个缺口即停，不以实验守卫补造通过。
3. 仅当前置成立，才对混合、部分、缺失、坏 schema 和错代组合核对 write、edit、bash、Agent PTY，覆盖排队后换图、HMR 和卸载。逐项同时核对拒绝原因、独立副作用观测、无 marker/grant、状态不虚报及显式冷恢复。无法观察或入口根本未触达须单列未知。

该提案只回答 03 的必要条件。02 的真实限制事务验证、18 的卷和发布验证、01 第二轮、任何新托管方案分别另提 ALIGN。不扩展到综合 PoC、上游修改、生产 Hook、冻结或 5F/6。

### 2026-12-13 RB-010 执行与交接

按维护者指示先执行 ALIGN-03，再推进 18。首个启动缺口触发原提案第 2 项停止条件，未运行其他故障和第 3 项矩阵。保留两次正常对照中止记录。证据见[验证报告](../../reports/2026-12-13-stage-5e-vor-03.md)，装配判定见 [E-06](../../target/architecture/lifecycle-v1.md)。RB-010 的 verified 仅表示批准范围内已按停止条件取证。不得把后来的 ready 当作启动期间安全的证明。

- **03 后续。** 先审查能够在受影响服务首次可达前起效、独立于管理行且覆盖全部启动途径的外部控制点。需同时解释直接引用、负授权、换图、退出和双登记下 Session 策略变化。仅修改插件内守卫不能解决本次反例。没有这样的接缝时保持阻塞，不继续扩大工具矩阵。
- **18 已推进至平台候选。** [平台依据与排除条件](../../reports/2026-12-13-stage-5e-vor-18.md)已接至 [E-04](../../target/architecture/storage-v1.md)。本轮仅分析，未操作真实卷。其余义务与 E-G01–10 判定见[检查点](../../reports/2026-12-12-stage-5e-readiness.md)及[义务表](./2026-12-12-stage-5e-obligations.md)，未提高任何认证结论。

### RB-011 的执行边界 · ALIGN-18A 已批准

先单独验证 Darwin 目录锚。仅在独立 Lab 内使用一次性本地 APFS 磁盘映像与合成目录，不触碰既有卷、产品 Store 或用户目录。先确认可隔离创建、挂载和清理；需更高权限、无法确认介质归属或无法安全清理则停。不得因本机不支持而改用真实工作卷。

1. 记录卷身份、实际返回属性与能力位、目录对象 ID、原路径及 canonical。缺防复用语义时记录 unprovable，停止正向推断，不用修改计数替代。
2. 条件成立才对照同卷卸载重挂、原目标重现、同名异卷、同名目录重建、改链与大小写差异。分别核对 missing、withheld、redirected 与 same。加入失效期间撤权对照，恢复只读重验不能复活撤销项。
3. 未观测到 ID 重用不能宣称防复用已验证。只回答该环境下的目录锚问题。发布窗口、Linux 与 Windows 分别立项，不自动追加任何实验。

### 2026-12-13 RB-011 执行与交接

[ALIGN-18A 报告](../../reports/2026-12-13-stage-5e-vor-18a.md)记录隔离预检、两轮一次性 APFS 对照和清理。实测异卷同号、原卷换号，撤权和缺证只验证了模型。已更新 [E-04](../../target/architecture/storage-v1.md) 与[义务表](./2026-12-12-stage-5e-obligations.md)。RB-011 的 verified 仅指本批取证完成。11 项架构阻塞中 7 项已有设计回答，01/02/03/18 仍 BLOCKED。Stage 5E 仍待验收，5F NOT READY。

### RB-012 的执行边界 · ALIGN-18B 已批准

单独审查 Darwin 文件发布窗口。先按 E-04 列出能持续约束祖先、暂存源和目的名的候选机制及其前提。若只有发布前再次检查、插件内互斥或事后回滚，记录缺口即停，不重复 A1。

仅在有可验证的新机制时，才在独立 Lab 的一次性 APFS 映像中用合成文件测试新建发布。复用 RB-011 的隔离与清理条件。先验证无竞争成功，再分别在最后检查后改变祖先、替换源名、抢占目的名。错误对象被修改或短暂可见即停。目的空名排他成功只回答该条件。覆盖、删除、移动、清理竞争及其他平台另立项。此提案不改变 03 的外部控制点前提，不授权生产实现或综合 PoC。

### 2026-12-13 RB-012 执行与交接

[ALIGN-18B 报告](../../reports/2026-12-13-stage-5e-vor-18b.md)记录候选审查、预检、无竞争对照与祖先移动反例。以源 fd 克隆至父目录 fd 的方案触发错误发布停止条件。未执行源名替换与目的抢占，未扩大到其他分支。已同步 [E-04](../../target/architecture/storage-v1.md) 和[义务表](./2026-12-12-stage-5e-obligations.md)。verified 仅表示完成本批取证。01/02/03/18 仍 BLOCKED，5E 待验收，5F NOT READY。

18 的后续候选须先给出发布期间持续约束祖先的依据。只有目录重验或保留 fd 时不补跑。按原优先级，建议下一步回到 03 的首次可达控制点审查，核对宿主各启动入口能否在服务暴露前统一拒绝，并覆盖已取得的直接引用和 Session 策略变化。没有可信入口时保留阻塞。后续实验另行 ALIGN。

### 2026-12-13 RB-013 · VOR-03 复核与交接

按 RB-010 的后续条件完成[首次可达审查](../../reports/2026-12-13-stage-5e-vor-03-entry-review.md)。CLI 与 Desktop 后端的启动参数不同，TUI 另有进程内装配和委托路径。受影响服务、直接引用、旧任务、换图与退出的持续隔离未证。已更新 [E-06](../../target/architecture/lifecycle-v1.md) 和[义务表](./2026-12-12-stage-5e-obligations.md)。原 v2 的限制数组不含断言所需的 Session 键，该项改按不可判定使用，保留 v1、v3 文件证据与 SG-03。无新实验或生产改动。

**后续判据。** 先要求候选明确谁在所有实际启动路径建树前承担既有拒绝，谁在已取得引用、调用策略变化和退出时继续执行拒绝。若无法在外置安装且保留原生 Provider 的前提下说明两者，维持阻塞，不追加工具矩阵或把普通插件行提升成宿主保证。若出现满足前提的候选，再单独提请 ALIGN，优先核对管理行缺席、合法 Native 的 Full 直接调用、双登记下模式变化与旧引用失效。不得使用 v2 的状态匹配式。01/02/03/18 仍 BLOCKED，5E 待验收，5F NOT READY。

## 验收与验证

按 A → B → C 核对每个决定的可信输入、反例、失效和验收归属。逐项对账 E-G01–10。结构检查执行 docs:check、docs:format:test、agents:test、resources:check 与静态资源门禁。正文审查和平台证据独立。

RB-010 与 VOR-18 资料审查后复核 E-G01–10，E-G04/07 仍 BLOCKED，E-G05/10 仍 PARTIAL，其余沿用原判定。独立 Lab 的 23 件清单、三版源码对照及事件验算通过。沿用[上次单次 pnpm 参数](../../reports/2026-12-12-stage-5e-readiness.md)，docs:check 252 份通过、108 份 legacy 跳过，docs:format:test 13/13、agents:test 24/24、resources:check 80 项、resources:gate -- --static、lint 与 git diff --check 通过。保留 4 项手动测量适用性警告和 2 项 require-yield 警告，未测动态资源或完整运行矩阵。

RB-011 后 E-G04/07 仍 BLOCKED，E-G05/10 仍 PARTIAL，其他判定不变。Lab 归档校验和离线验算通过。docs:check 253 份通过、108 份 legacy 跳过，AGENTS 预算通过，docs:format:test 13/13、agents:test 24/24、resources:check 80 项、静态资源门禁、lint 与 git diff --check 通过。仍有 4 项手动测量适用性警告和 2 项 require-yield 警告。动态资源与完整运行矩阵 NOT_RUN。

RB-012 后 E-G04/07 仍 BLOCKED，E-G05/10 仍 PARTIAL，其余判定不变。独立 Lab 的 11 件清单、32 条事件验算通过。docs:check 254 份通过、108 份 legacy 跳过，AGENTS 预算通过，docs:format:test 13/13、agents:test 24/24、resources:check 80 项、静态资源门禁、lint 与 git diff --check 通过。保留 4 项原警告、2 项 require-yield 警告。动态资源与完整运行矩阵 NOT_RUN。

RB-013 后 E-G04/07 仍 BLOCKED，E-G05/10 仍 PARTIAL，其他判定不变。docs:check 255 份通过、108 份 legacy 跳过，AGENTS 预算通过，docs:format:test 13/13、agents:test 24/24、resources:check 80 项、静态资源门禁、lint 与 git diff --check 通过。保留 4 项原警告和 2 项 require-yield 警告。新运行验证、动态资源与完整矩阵 NOT_RUN。

RB-016 后按[最小实现设计复核](../../reports/2026-12-13-stage-5e-execution-review.md)记录 E-G04/07 BLOCKED、E-G05/10 PARTIAL 及静态校验。运行矩阵 NOT_RUN。

RB-018 独立档案 12 件与两批事件离线验算通过，V3 反例保留。沿用相同 pnpm 单次参数，docs:check 265 份通过、108 份 legacy 跳过，AGENTS 预算通过。格式测试 13/13、agents:test 24/24、resources:check 80 项、静态资源门禁、lint 与 git diff --check 通过。保留 4 项手动测量适用性警告及 2 项 require-yield 警告。动态资源与完整运行矩阵 NOT_RUN。

RB-019 静态复核沿用同一参数。docs:check 266 份通过、108 份 legacy 跳过，格式 13/13、agents 24/24，资源 80 项、4 项原警告，静态门禁通过。运行矩阵 NOT_RUN。

## 风险与回滚

局部可逆设计按 AUTO。影响兼容、安全、语义或治理须另行 ALIGN。缺少真实接缝时 BLOCKED，暂停对应能力并继续独立设计。撤回未接受草案仅需同步撤回引用，不变更运行状态。

## 收尾

[全量签认与冻结](../../reports/2026-12-14-stage-5e-freeze.md)。11/11，E-G10 PASS。5F 待授权。
