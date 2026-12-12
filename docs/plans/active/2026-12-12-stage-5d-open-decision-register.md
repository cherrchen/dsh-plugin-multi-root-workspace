---
schema: 1
id: plan-2026-12-12-stage-5d-open-decision-register
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: accepted
closure_report: report-2026-12-12-stage-5d-acceptance
---

# Stage 5D 开放决定登记表（Open Decision Register）

## 目标与范围

本表记录 10 项 OD 的问题、ALIGN 前候选与最终决定。全部 OD 已于 2026-12-12 由维护者决定；当前规范语义以 ADR-0066–0075 为准，本表保留决策记录与理由，不构成第二规范源。

## 基线与非目标

- 决策基线：`develop@38b4aba52f21d5c4280607cf9ed03212b4e4678e`；证据 E1–E8 见[合同增量登记表](./2026-12-12-stage-5d-contract-delta-register.md)。
- 已决定的规范语义写入 ADR-0057–0075；本表记录 OD-01–10 的问题、候选与 ALIGN 决定。
- 非目标：不替维护者选择；不以 PoC 通过替代授权；不修改合同或实现。

## 任务与依赖

每个 OD 保留 ALIGN 前的候选与推荐作为决策记录；**当前语义以「ALIGN」段与对应 ADR 为准**，候选段不再是现行选项。

### 批次 A · 架构成形（identity / host / enforcement）

#### OD-01 Workspace 是否引入独立 ID 与 Workspace 级授权

- 问题：Profile、Workspace、Root、Grant、Membership、Session 的归属链是否需要独立 Workspace ID？
- 现有合同：INV-LOCAL-011、INV-REG-003、[领域模型](../../reference/domain-model.md)；Workspace 无独立实体，身份 =（介质, 主根词法拼写）。
- 证据与缺口：E1/E2 的跨 Workspace 隔离只在「不同 primary」粒度成立；没有「同一 primary 下 Workspace 级独立授权」。Profile 共享 ≠ Workspace 共享已写清，但用户容易误解。
- 选项与后果：**(A1) 保持现状 + 写清归属链**（原推荐；维护者采纳时补充了 Workspace 级隔离要求）：零迁移、零新攻击面；不提供独立 ID、跨拼写归组或多主根。**(A2) 引入持久 Workspace ID**：支持多主根/跨拼写归组，但新增第二身份来源、迁移、rebind 攻击面，且需定义复制/克隆语义。**(A3) 用 Profile ID 兼作 Workspace ID**：语义坍塌，Profile Rename/Copy 变成授权迁移。拒绝。
- **ALIGN（2026-12-12）：采纳修正后的 A1。** 不引入具有独立产品语义的持久 Workspace ID；`WorkspaceKey = (StoreId, Primary Root 词法拼写)` 是唯一逻辑身份。但必须保留 Workspace 级成员与授权隔离：Root / Membership / Grant 在领域模型中分离，Membership 与 Grant 属于 WorkspaceKey；同一 Profile 内不同 Workspace 可引用同一物理 Root，但各自独立授权，不因物理身份相同而共享；同 Key 的 Session/Host 共享，不支持同 Key 多分区、跨拼写归组或多 Primary Root；SQLite 可用内部代理键但不得成为第二身份来源；Rename、符号链接、effective cwd 不自动迁移或扩权；旧记录迁移保留主根词法归属与授权语义；真实 Workspace 级隔离纳入强制验收。
- 受影响：INV-LOCAL-011、INV-REG-003；ADR-0067（accepted）、CD-A12；PRD-001；VOR-04（强制）、VOR-15。

#### OD-02 同 Profile 混合 Enforcement Host 如何共存

- 问题：一个 Profile 同时被 Native 与 Enhanced Host 打开时，谁可以判定授权？较弱 Host 是否成为绕过入口？
- 现有合同：INV-LOCAL-009（失权收紧）、INV-REG-007（单 owner）；未定义异构 Host 的能力交集。
- 证据与缺口：E1 覆盖同模式 owner/follower takeover 与 Web/TUI 分离 profile；E2 覆盖单 Host 混合 Provider；**同一 Profile 并发 Native/Enhanced Host 未测**。
- 选项与后果：**(A1) Host Capability 交集**（推荐）：较弱 Host 只收紧；需可信能力声明与 generation 绑定，UI 需按 Host 展示受限原因。**(A2) 独占 Enforcement Host 锁**：最安全但破坏 Web/TUI/Desktop 切换。**(A3) 禁止异构并发**：更强，直接破坏正常使用。**(A4) 较弱 Host 尽力执行**：静默放宽，违反 NFR-002。
- **ALIGN（2026-12-12）：采纳修正后的 B1（共享授权合同 + 按 Host 能力准入）。** 同一 Profile 的 Native/Enhanced Host 可并发，共享唯一 Registry、Authority 与 Stored Grant；不做活跃 Host 全局能力交集，不因 Native Host 加入降低 Enhanced 执行能力。Host 能力必须由可信运行时验证并绑定 Host Identity、Effective Mode、Provider Composition 与 generation，不接受客户端/模型自声明。每次调用同时满足共享授权合同、Membership、实时 Authority 准入与本 Host 能力；不足即拒绝。Owner/Follower 与 Mode 正交。共享负授权对所有相关 Host 生效；新增限制必须先阻断能力不足 Host，否则拒绝变更。Desired 为 Profile 意图，Effective/Capability 为 Host 事实，分别展示。真实异构并发、双向 Owner/Follower、跨 Host 撤权、能力失效、限制传播与模式切换纳入强制验收。
- 受影响：INV-LOCAL-007/009；ADR-0066（accepted）、CD-A10；NFR-002；VOR-02（强制）。

#### OD-03 撤权、断连、接管与在途/已运行操作的权限时序

- 问题：撤权提交后，已准入未开始与已运行的 bash/PTY 进程分别怎样？
- 现有合同：INV-LOCAL-009（停止新授权、保留拒绝边界）；领域模型（已启动进程保留启动快照）。
- 证据与缺口：E1 有 fs 即时撤权与接管；E2 有接管屏障期拒绝；**bash/PTY 撤权负路径未测**，「已运行进程」未写成合同。
- 选项与后果：**(A1) 提交点生效 + 已运行进程保留快照并明示**（推荐）：可证明、可测；用户可能误以为撤权会终止既有写入，必须文档化。**(A2) 撤权时 kill 进程**：语义最强，但跨平台归属/信号/竞态成本高，可能破坏构建。**(A3) 下一轮询周期生效**：窗口不可控，与 SG-02 冲突。
- **ALIGN（2026-12-12）：采纳修正后的 C1。** 撤权以 Owner 事务 COMMIT 为逻辑生效点；事件、缓存失效与 writable-root 注销只是同步，不得作为正确性唯一依据。COMMIT 后新调用按最新 Authority 准入；已准入未开始者在执行边界重验授权/generation/incarnation；已开始的不可分割文件操作可完成，多步骤操作在后续边界重准入。已运行 bash/PTY 保留启动快照、不自动 kill，但后续 Agent 输入须重验原始快照是否仍被当前授权覆盖，否则拒绝并引导关闭/重建。失权期间只收紧，不做 Profile 级 deny-all；恢复后重新准入，不复用失效凭证。主动终止进程作为未来显式操作。确定性与跨 Host 失效纳入强制验收。
- 受影响：INV-LOCAL-009、INV-REG-007；ADR-0068（accepted）、CD-A09；NFR-001；VOR-01（强制）、VOR-11。

#### OD-07 「完整组合」与 Ready 状态面的定义

- 问题：哪些条件共同构成 Ready？状态面对用户暴露哪些值？
- 现有合同：INV-LOCAL-007（旧单键品牌门禁）；NFR-002（失败关闭）。
- 证据与缺口：E2 证明 mixed/partial 判定层负路径，但 `status` 仍报 `ready`（未诚实）；**真实工具级拒绝、marker 扫描与自动安全恢复**未测。
- 选项与后果：**(A1) Provider 对 + 同 generation + authority 可用 + 所需 Capability Set**（推荐）：可判定、可测；需要能力矩阵支撑。**(A2) 仅 Provider 对**：会放过 authority 不可用与能力缺失。**(A3) 按能力逐项 liveness**：最精确但状态面复杂、实现成本高。
- **ALIGN（2026-12-12）：采纳修正后的 D1（Composition Health Gate + Orthogonal Runtime State）。** 不用单一枚举表达全部运行事实：Desired Mode、Effective Mode、Activation State、Runtime Health、Verified Capability Set 分别维护；Desired 为 Profile 意图，其余为 Host 事实，Pending Restart 可与当前 Ready 并存。Native/Enhanced 各自的 Ready 条件含完整匹配组合、兼容制品、实时 Authority 与必需能力；混合/缺失/未知/身份不匹配 → `Invalid Composition`，停止拓宽并保留拒绝边界；Authority 不可用即降级。能力分 Mandatory/Optional/Operation-specific，可选缺失不影响核心健康，但每个操作仍须实时能力与授权准入。Ready 是运行健康事实，不是凭证，状态变化即失效。不在启动时做真实写入自检；状态枚举与转换表留待 Stage 5E。
- 受影响：INV-LOCAL-007；ADR-0065、ADR-0070（accepted）、CD-RP-01/A01/A07；NFR-002、NFR-006；VOR-03、VOR-22、VOR-25。

### 批次 B · 身份、迁移与拒绝范围

#### OD-04 物理身份、重挂载与路径替换判定

- 问题：external volume 重挂载的假阳性如何处置？是否记录物理身份？Windows reparse/case 如何判定？
- 现有合同：INV-LOCAL-001（canonical 路径相等即同一目标）；安全红线 1（不得自动重新授权）。
- 证据与缺口：E1 记录 macOS external volume `dev` 变化导致 `*-replaced` 假阳性；Windows reparse/case 为 NOT_RUN。
- 选项与后果：**(A1) 路径 + 物理身份双等**（推荐）：减少假阳性，仍需显式恢复真实替换；需平台采集与旧记录补齐。**(A2) 保持纯路径**：假阳性继续，且「同路径换介质」会误判。**(A3) 重挂载自动恢复**：违反安全红线。拒绝。
- **ALIGN（2026-12-12）：采纳修正后的 E1（Canonical Path + Verified Physical Identity）。** Workspace 逻辑身份不变；物理身份只用于授权目标校验，不作归组/迁移。登记记录 canonical 路径 + 可信托管身份，不得只靠卷名、临时设备号或路径字符串。卷卸载/目录缺失/身份不可验证 → 保留 Stored、停止 Effective；可信重现且原授权未撤销 → 只读重校验恢复原 Effective（非重新授权、不改目标）。路径变化、身份不一致或不可证明 → fail closed，不自动更新身份。实质替换须显式 re-grant；Profile 物理身份变化走 rebind；凭证绑定计划。旧纯路径记录不得静默宣称已验证身份，补录策略单独定义。平台义务保留。
- 受影响：INV-LOCAL-001、INV-REG-005；ADR-0069（accepted）、CD-A11；NFR-008；VOR-18、VOR-06、VOR-07。

#### OD-05 旧用户迁移后的默认模式与回滚承诺

- 问题：从旧版（Provider 替换形态）升级的用户，迁移后默认 Native 还是 Enhanced？旧版回滚如何承诺？
- 现有合同：NFR-003（空根等同未装）、INV-LOCAL-008（兼容门禁）；尚无迁移默认模式条款。
- 证据与缺口：E1 证明三态无损迁移与升级保留 Store；未跑「旧 Host 写新数据再升级」完整旅程。
- 选项与后果：**(A1) 全部默认 Native**（推荐）：安全默认、不引入重启，高级语义需用户显式开启；老用户体验变化，需要一次性提示。**(A2) 旧 Provider 替换用户默认 Enhanced**：保留原语义，但强制重启且与「Native 默认」的批准方向冲突。**(A3) 迁移时询问**：增加决策负担，且无法保证每 Host 都有询问入口。
- **ALIGN（2026-12-12）：采纳修正后的 F1。** 新装与无模式偏好的迁移用户默认 Native，不强制 Enhanced、不阻塞启动；已有显式 Desired Mode 升级时保留，Enhanced 须重新满足激活与组合门禁。迁移无损且期内单一真源；迁移后做 Native 兼容检查，无法等价实施的授权显式拒绝，不为兼容而放宽。提供非阻塞一次性通知与 Enhanced 入口，不兼容状态持续可查询。旧 JSON 仅只读迁移资产：不双写/双读/自动 fallback，旧 Writer 不得与新 Authority 并存。自动回滚要求 Storage Schema、Authorization Semantics、Authority Protocol、Activation Contract 四维兼容；不承诺回退到旧 JSON 版本，反向迁移须显式确认且不得复活已撤销授权。旧版 Host → 迁移 → 授权变更 → 兼容回滚/不兼容拒绝纳入强制验收。
- 受影响：CD-A01/A02/AM-03；ADR-0058/0060/0064、ADR-0071（accepted）；PRD-003；VOR-14、VOR-24。

#### OD-06 Native 不支持合同的拒绝范围

- 问题：Native 必须显式拒绝哪些合同？是封闭清单还是按能力探测？
- 现有合同：INV-LOCAL-003/006；NFR-002。
- 证据与缺口：E1 证明 `native-contract-unsupported` 对「只读会话固定读写根」「Full-access 显式只读」有效；清单是否穷尽未证明。
- 选项与后果：**(A1) 封闭清单 + 默认拒绝**（推荐）：清单内显式拒绝，清单外按不可用处理；需要维护清单与测试。**(A2) 最小清单（只列已证两项）**：未列合同可能被静默近似执行。**(A3) 逐能力探测**：精确但依赖上游能力可观测性，当前不可靠。
- **ALIGN（2026-12-12）：采纳修正后的 G1。** 建立正向 Enforcement Capability Matrix：`SUPPORTED` / `CONDITIONAL` / `UNSUPPORTED` / `UNVERIFIED`，不以负面清单为唯一依据。Native 只开放已证明可等价实施的能力；`CONDITIONAL` 在操作时验证前置；未知默认拒绝。已知不支持至少含：只读 Session 固定读写根、Full-access 无法实施的负授权、无法证明工具身份/目标约束的逐根逐工具限制、无法可靠保护 protectedHome 的组合。拒绝范围最小化：优先操作/Root/Tool，必要时才到 Session/Host；不得禁用无关功能。保留 Stored Grant，不改写授权来规避能力不足。拒绝须结构化：原因、受影响合同、缺失能力、建议；仅当 Enhanced 确实支持时才返回 `requiredMode=enhanced`。禁止 best-effort、近似实施、警告后放宽或自动切换。空根与原生支持功能保持原生行为。矩阵唯一 owner，后续版本/平台重新认证。Stage 5D 定原则，5E 设计矩阵与拒绝传播，6 完成真实路径。
- 受影响：INV-LOCAL-003/006；ADR-0058/0059、ADR-0072（accepted）、CD-AM-02/A07；NFR-002；VOR-23、VOR-25。

### 批次 C · 发行与工程安全

#### OD-08 生产制品实验接缝政策与覆盖率豁免

- 问题：发布制品是否允许携带实验 Test Hook（环境变量屏障/注入开关）？临时覆盖率豁免如何退出？
- 现有合同：NFR-002；工程资源治理合同（无「生产制品无 hook」条款）。
- 证据与缺口：E1/E2 的接管屏障依赖环境变量；无制品内容扫描证据；覆盖率豁免在 PoC 中用于新模块。
- 选项与后果：**(A1) 发布制品零 hook，证据夹具外置**（推荐）：最强隔离；需要构建期剔除与扫描门禁。**(A2) 允许环境变量门控 hook**：实现简单，但制品带可达旁路，审计成本高。**(A3) 保持现状**：不可接受的安全面。
- **ALIGN（2026-12-12）：采纳强化后的 H1（Production Artifact Isolation + Coverage Non-regression）。** 生产制品不得含可执行 Test Hook（故障注入、接管屏障、授权旁路、事务暂停），仅靠环境变量关闭不算隔离；优先外置夹具、依赖注入、构建期隔离，允许测试构建但不要求公开发行测试包。两制品须过内容清单、依赖可达、Exports、实验入口扫描与 packed 负向行为验证，扫描不得只靠固定字符串黑名单。生产诊断不得改授权/准入/事务语义。PoC 临时覆盖率豁免只属冻结实验基线，不继承；新模块自首次进入生产构建即计入分母，保持阈值与非回退；禁止移文件、扩 exclude、拆包、改分母或重设 baseline；新增豁免须单独 ALIGN 并带理由/范围/owner/退出/到期；发布前清零。测试与生产构建须可追溯，不得以测试实现替代生产验证。
- 受影响：CD-A08；ADR-0064、ADR-0073（accepted）；NFR-002；VOR-19、VOR-13。

#### OD-09 指定 TUI 的支持范围与制品来源

- 问题：TUI 的「一等公民」承诺到什么程度？npm 制品与 source pin 如何绑定？
- 现有合同：ADR-0063、CD-A05；无 TUI 版本绑定条款。
- 证据与缺口：E1 证明 Settings/Follower/命令面；**npm tarball ↔ source pin 映射 UNPROVEN**；全量设置、贡献清理、非 DSH kernel 未验收。
- 选项与后果：**(A1) 一等公民 + 分阶段全功能，发布前证明来源映射**（推荐）：承诺与证据可对齐；需要持续 TUI 矩阵。**(A2) 只支持 source build**：用户门槛高，分发不可行。**(A3) 永久代表性切片**：与「一等公民」冲突。
- **ALIGN（2026-12-12）：采纳修正后的 I1。** 指定 TUI 与 Web/Desktop 同级（基线 0.20.2 / pin `cf77b3e`）。Stage 6 交付全部适用业务能力、确认、配置、生命周期与安全诊断；追求业务等价而非 GUI 形式一致；GUI-only 功能需等价入口，确不适用须理由 + 维护者认可。TUI 经 Host Adapter 使用共享 Core，不建第二真源。保留 Web/TUI 分离验收；同 Profile 多 Host 遵循统一 Authority 与 OD-02。完整验证 Settings/命令/确认/激活/贡献清理/禁用卸载/非 DSH kernel 缺席。Artifact Identity、Source Provenance、Runtime Compatibility 分开记录，矩阵绑定精确 npm 版本与摘要。来源映射优先证明但不要求逐字节复现；未证明标 `SOURCE_MAPPING_UNVERIFIED`，不得以源码测试冒充 npm 验证，残余风险发布前 ALIGN。后续 TUI 版本独立认证。
- 受影响：CD-A05/A06；ADR-0063、ADR-0074（accepted）；NFR-008；VOR-09、VOR-10。

#### OD-10 能力矩阵的粒度与门禁形式

- 问题：Native/Enhanced × Host × Platform × Capability 的矩阵粒度、声明格式与门禁如何定？
- 现有合同：NFR-008；ADR-0065。
- 证据与缺口：当前平台证据集中在 macOS；多数格 `unverified`。
- 选项与后果：**(A1) 机器可读矩阵 + 四值状态 + 声明与证据 ID 一致性门禁**（推荐）：可审计、可 CI；维护成本高。**(A2) 文档散文矩阵**：低成本但易漂移。**(A3) 仅按发布版本给整体矩阵**：粒度不足，无法表达单能力拒绝。
- **ALIGN（2026-12-12）：采纳强化后的 J1（对应选项 A1）。** 机器可读能力注册表，唯一 owner，保留四值。声明至少覆盖 Effective Mode、Host、Platform、Capability，并绑定 DSH/Host 版本、Architecture、制品身份与证据 ID；认证环境、声明与操作准入分层表达，允许公共规则 + 显式差异，禁止未经证明的跨平台/跨 Host/跨版本继承。SUPPORTED 需充分适用证据；CONDITIONAL 需可验证前置与不满足时的拒绝；UNSUPPORTED 需依据；缺失/不足默认 UNVERIFIED。矩阵不是授权：静态矩阵、Host 运行时能力、实时授权分离；运行时只能收窄。六门禁：Schema/Completeness/Evidence/Condition/Consistency/Regression，证据校验须验证结论与适用范围。人类可读矩阵由同一事实源生成或一致性校验。平台专属证据须真实目标平台，不得 mock 替代。版本/制品/实现变化触发影响分析，可复用可追溯的未受影响证据。
- 受影响：CD-A07；ADR-0058/0070/0072/0075（accepted）；NFR-008；VOR-25（强制）、VOR-06、VOR-07。

### Decision Packet 提交与 ALIGN 记录

| 批次 | 内容 | 提交对象 | 状态 |
| --- | --- | --- | --- |
| Packet A | OD-01、OD-02、OD-03、OD-07 | 维护者 | 全部已决定（Packet A 完成） |
| Packet B | OD-04、OD-05、OD-06 | 维护者 | 全部已决定（Packet B 完成） |
| Packet C | OD-08、OD-09、OD-10 | 维护者 | 全部已决定（Packet C 完成） |

ALIGN 记录：2026-12-12，OD-01 至 OD-10 全部由维护者决定，并落在 ADR-0066–0075（其中 0066–0069 由 proposed 转 accepted，0070–0075 为新增）与 CD 增量批准状态。D-G05 由「有条件通过」转为通过。

## 验收与验证

- 每项 OD 必须能追溯到：现有 INV、证据代码、至少两个真实选项与后果、推荐理由、受影响 ADR/增量/义务。
- 每项 OD 必须有维护者决定（ALIGN 段）与对应 ADR 状态；不得以 PoC PASS 或推荐方案冒充批准。
- 决定已同步到 ADR 状态、增量批准状态与验证义务；后续变化只通过新的 ALIGN 记录表达。

## 风险与回滚

- **执行漂移风险**：若 5E/6 实现偏离 ALIGN 决定，会形成「已批准但未实现」的缺口；由 VOR 的阶段条件约束。
- **过度打包**：批次过大可能延长决策；批次内各项相互独立，可逐项决定。
- **回滚**：本表是过程记录；删除不影响 AS-IS 与已接受 ADR。

## 文档影响

新增本表；与 ADR-0066–0069、合同增量登记表/说明、验证义务登记表交叉引用。

## 收尾

已验收归档（PASS WITH LIMITATIONS，`a83a7cd9`）；验收记录见[验收报告](../../reports/2026-12-12-stage-5d-acceptance.md)。未获授权不 commit/push/tag/release；不自动进入 Stage 5E。
