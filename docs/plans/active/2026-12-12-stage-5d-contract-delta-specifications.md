---
schema: 1
id: plan-2026-12-12-stage-5d-contract-delta-specifications
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: accepted
closure_report: report-2026-12-12-stage-5d-acceptance
---

# Stage 5D 合同增量说明（执行面：授权与组合）

## 目标与范围

本文件覆盖 [登记表](./2026-12-12-stage-5d-contract-delta-register.md) 21 项增量中的 9 项执行面增量（`CD-AM-01`–`08`、`CD-RP-01`）；系统面 12 项（`CD-A01`–`12`）见[续篇](./2026-12-12-stage-5d-contract-delta-specifications-system.md)。目标合同（`TGT-*`）在 Stage 5E 实例化后才是规范 owner。

## 基线与非目标

- AS-IS 基线：`develop@38b4aba52f21d5c4280607cf9ed03212b4e4678e`；证据代码 E1–E8 见登记表。
- 9 项均已批准；本文件不规定 SQL schema、TS 接口、IPC protocol 或 UI 文案。

## 任务与依赖

### CD-AM-01 · 双模式 Effective Grant 派生

- 处置 / 唯一 owner：`AMEND` / `TGT-LOCAL-AUTH`（Stage 5E 实例化）。
- 原 INV / 需求：INV-LOCAL-002；PRD-003；NFR-001、NFR-002。
- 变化：`writableRoots` 的定义从「读写成员 ∩ 工具上限」扩展为「Stored 三态 × 模式映射 ∩ 工具上限 ∩ 会话模式」；Native 把 `inherit` 映射为 `read-write`，Enhanced 保持三态。
- 前置：Registry 可用；模式已解析（Desired/Effective 分离）；Stored Grant 已是三态之一。
- 允许：Enhanced 下 `read-write` 根在只读会话可写；`inherit` 跟随会话；Native 下 `inherit` 按可写参与。
- 拒绝 / 失效：显式 `read-only` 在任何模式下都不得进入可写集合；映射不得写回 Stored Grant；authority 不可用时只允许主根回退。
- ADR / 批准：ADR-0059；approved（维护者 2026-12-12，Stage 5C.2 FC ALIGN + Stage 5D §3.C）。
- 证据：E1（final-native/final-enhanced 三态与模式往返）、E2（跨 Workspace 三态）；partial（macOS POSIX）。
- 未验证：模式切换期间的并发 mutation；Linux/Windows；工具矩阵完整性。
- 义务：VOR-05、VOR-23、VOR-24。

### CD-AM-02 · 执行点划分与 Native 拒绝清单

- 处置 / 唯一 owner：`AMEND` / `TGT-LOCAL-AUTH`。
- 原 INV / 需求：INV-LOCAL-003/004/006；NFR-001、NFR-002、NFR-003。
- 变化：明确两种模式的执行点。Native 不拥有进程内 fence：空根直通由上游保证，附加根写入经原生 writable-root 注册与上游沙箱；Enhanced 拥有品牌 fs fence 与方言拼装。「fence 只从同一 scope 取授权」保留为共同原则。
- 前置：模式与组合健康判定先于授权；`writableRoots` 已按 CD-AM-01 派生。
- 允许：grant/revoke 在 Store COMMIT 生效；Native 通过原生 writable-root 注册/撤销与上游沙箱反映，Enhanced 按方言拼装。已准入操作保留准入快照，进行中进程不自动终止；后续操作按新授权重新准入。
- 拒绝 / 失效：Native 按正向能力矩阵放行；`UNVERIFIED`/`UNSUPPORTED` 默认拒绝，返回结构化原因（合同、缺失能力、建议），仅当 Enhanced 支持时才带 `requiredMode`；范围优先操作/Root/Tool，必要时才到 Session/Host；不得近似或与 `FS_SANDBOX_DENIED` 混淆。
- ADR / 批准：ADR-0058、ADR-0059、ADR-0072；approved（Stage 5D §3.B/C + OD-06）。
- 证据：E1（native-contract-unsupported 负路径、PTY 正路径）、E2（Enhanced 异常真实工具 fail-closed；混合 Provider 判定层）；partial。
- 未验证：bash/PTY 在 Native 撤权后的负路径；拒绝清单是否穷尽；Windows/Linux 原生行为。
- 义务：VOR-01、VOR-05、VOR-23。

### CD-AM-03 · 兼容门禁与双制品适用面

- 处置 / 唯一 owner：`AMEND` / `TGT-DISTRIBUTION`。
- 原 INV / 需求：INV-LOCAL-008；NFR-003、NFR-004；AC-001、AC-004、AC-007。
- 变化：精确 allowlist 与混装检测保留；原「provider 行不注入门禁」例外按双模式重述：Native 不替换 provider，故无此例外；门禁仍须在任何 Core 激活前判定，且不得产生死 profile。
- 前置：制品已通过自包含与等价性校验；版本在本次认证范围内（rc.5）。
- 允许：不支持版本/混装时管理面与授权行不启动，`ctx.fs`/`ctx.sandbox` 保持上游可用。
- 拒绝 / 失效：不得警告后继续；不得把「管理面可用」显示为「已启用」；不支持版本须给出原因与所需版本；迁移后无法在 Native 等价实施的授权显式拒绝；不承诺回退到仅支持旧 JSON 的版本。
- ADR / 批准：ADR-0058、ADR-0064；approved（Stage 5D §3.E）。
- 证据：E1（scoped/unscoped 真实安装、双名冲突）、E4（LD-D-02/03/04）；partial。
- 未验证：rc.5 之外的独立认证；旧版本升级/回滚完整旅程；Windows CI。
- 义务：VOR-13、VOR-14。

### CD-AM-04 · Authority 介质、Strict IPC 与代际

- 处置 / 唯一 owner：`AMEND` / `TGT-AUTHORITY`。
- 原 INV / 需求：INV-LOCAL-009、INV-REG-007；PRD-008；NFR-002、NFR-005。
- 变化：单 owner、逐操作准入与失权收紧保留；介质改 SQLite Store，follower 经 Strict Peer IPC（同 UID、非受限、challenge/HMAC、store 绑定），角色变化推进 generation，旧代际入口拒绝。
- 前置：内核 Lease 可用；Store 已 provision；`node:sqlite` 与 peer 认证在该平台可用。
- 允许：owner 执行用例并提交；follower 观察 revision/grants 并携带能力请求变更；owner 死亡后合法接管（同 Store ID，generation +1）。
- 拒绝 / 失效：未认证 peer、错误 profile/socket、受限 follower、无能力 mutation、旧 generation、authority 不可用、无法证明 revision/generation 仍为当前一律拒绝；失权只收紧。
- ADR / 批准：ADR-0061、ADR-0068；approved（Stage 5D §3.D + OD-03）。
- 证据：E1（takeover、Strict IPC）、E2（SG-01/SG-02 屏障与旧代际拒绝）、E4（PL-F-02/03/04）；partial。
- 未验证：Linux/Windows 原生；WAL 回滚；旧 generation 存活 owner 的独立负路径；strict peer 人工路径。
- 义务：VOR-01、VOR-06、VOR-07、VOR-11、VOR-12、VOR-15、VOR-21。

### CD-AM-05 · 单写路径与事务内容

- 处置 / 唯一 owner：`AMEND` / `TGT-AUTHORITY`。
- 原 INV / 需求：INV-REG-001；NFR-002、NFR-005。
- 变化：「读取 → 重分类 → 校验 → 持久化」的队列序列不变；序列必须在同一事务内完成凭证消费、revision 递增与 receipt 写入，并受 generation fencing。
- 前置：持有 owner 角色与对应 generation；候选已按 CD-AM-07 重分类。
- 允许：一次事务提交一个 mutation；并发 mutation 串行；重试幂等。
- 拒绝 / 失效：事务外读快照再写回、跨代际提交、未消费凭证的提交、部分写入一律拒绝；COMMIT 前中断整体回滚。
- ADR / 批准：ADR-0061；approved。
- 证据：E2（SG-01 前回滚、能力原子性）、E1（事务中断/提交后恢复）；partial。
- 未验证：完整崩溃点矩阵；WAL 回滚；并发 mutation 压测在 Windows/Linux。
- 义务：VOR-11。

### CD-AM-06 · 三态存储编码与迁移互读

- 处置 / 唯一 owner：`AMEND` / `TGT-ROOT-REGISTRY`。
- 原 INV / 需求：INV-REG-004；PRD-002；NFR-003。
- 变化：三态语义与「恰好一个 grant 有效」保留；JSON grant 编码与旧版本互读条款由 SQLite 迁移状态机替代：`recordedPath`→`inherit`、`readOnlyRecordedPath`→`read-only`、`readWriteRecordedPath`→`read-write`。
- 前置：迁移 source 已知；无并发旧 Writer；Store 已 provision。
- 允许：一次迁移、幂等重试、迁移后按三态读取；降级到只读永远允许。
- 拒绝 / 失效：不同 source 冲突 `legacy-conflict`；迁移中断 `migration-pending` 拒绝新准入；记录缺字段/多 grant 判 `invalid` 且不发布边界。
- ADR / 批准：ADR-0059、ADR-0060；approved。
- 证据：E1（真实历史 JSON 迁移、pending/sigkill/冲突）、E4（FR-01 创建期保护）；partial。
- 未验证：旧 Host 写新数据再升级的完整旅程；回滚到旧 Writer 的隔离。
- 义务：VOR-14。

### CD-AM-07 · mutation 前事务内重分类

- 处置 / 唯一 owner：`AMEND` / `TGT-ROOT-REGISTRY`。
- 原 INV / 需求：INV-REG-005；PRD-002。
- 变化：重分类时机与「revive 只能回到原唯一目标」不变；执行位置改到 owner 事务内，缓存状态不得参与判定。
- 前置：owner 事务已开启；记录已读取。
- 允许：`add` 后立刻正确分类；`revive` 回到原目标。
- 拒绝 / 失效：`redirected` 或无唯一 grant 的 revive → `revive-target-changed`；缓存 `missing`/`redirected` 导致误判即缺陷。
- ADR / 批准：ADR-0061；approved。
- 证据：E1（mutation 与 revive 语义在真实 Host）、E5；partial。
- 未验证：并发 mutation + 目录消失的组合。
- 义务：VOR-11。

### CD-AM-08 · 三 Host 共享校验与端点形状

- 处置 / 唯一 owner：`AMEND` / `TGT-HOST`。
- 原 INV / 需求：INV-REG-008；PRD-002；NFR-006。
- 变化：命令与面板共享同一注册表与同一次重校验保留；端点从 Web 面板扩展为 Web/TUI/Desktop，每个 Host 端点仍须唯一响应形状并在运行时校验；主根/Profile 由 live Host 派生。
- 前置：Host 已认证；session/profile 可解析。
- 允许：三 Host 发起同一用例并得到形状一致的结果；TUI 命令面与 Web 面板可见同一 revision。
- 拒绝 / 失效：客户端指名 root/cwd/store 一律拒绝；形状不匹配拒绝；Host 缺失能力时按 OD-02 能力准入返回 `capability-unsupported-on-host`。
- ADR / 批准：ADR-0063；approved。
- 证据：E1（TUI Settings/Follower、Web profile）、E2（HOST-01/02）；partial（Desktop 专属 NOT_RUN）。
- 未验证：Desktop 专属；Web 真实 UI 交互；TUI 全量命令。
- 义务：VOR-08、VOR-09、VOR-15。

### CD-RP-01 · 从单键品牌门禁到组合健康门禁

- 处置 / 唯一 owner：`REPLACE` / `TGT-LIFECYCLE`。
- 原 INV / 需求：INV-LOCAL-007；NFR-002；AC-004。
- 变化：原文「任一外来 provider 占用 fs/sandbox → 拓宽行缺席、scope 为空」由「组合完整/匹配/可信 → Ready」替代；Ready 由五类正交事实派生、不是凭证；混合/缺失/未知/身份不匹配 → `Invalid Composition`，停止拓宽并保留拒绝边界。
- 前置：组合已装配；artifact/generation 已记录。
- 允许：全原生或全品牌且同代际、Authority 可用、必需能力齐备时声明 Ready；Ready 非授权凭证，具体操作仍须实时准入。
- 拒绝 / 失效：mixed/partial/missing/bad schema/artifact mismatch → `provider-brand-mismatch` / `capability-missing` / `core-schema-unsupported`，`allowed=false`，不写 marker/grant；状态不得伪装双品牌或把 pending 显示为 active；mixed/partial 不得报告 `status=ready`，Invalid Composition 必须显式失效；恢复须走显式冷启动或回到合法 Native 组合，不提供运行期热修复。
- ADR / 批准：ADR-0065、ADR-0070；approved（OD-07，2026-12-12）。
- 证据：E2（SG-03：判定层 `provider-brand-mismatch` 拒绝 PASS；但 mixed/partial 的 `status=ready`/`live owner` 虚报，未如实失效；真实工具、marker 扫描、自动安全恢复未证）、E1（品牌 Provider 激活）；partial。
- 未验证：状态失效语义、真实工具调用级拒绝、marker 扫描、自动安全恢复、三 Host 状态面。
- 义务：VOR-03、VOR-22。

## 验收与验证

- 9 项均有唯一 owner、处置、允许/拒绝、ADR/批准、证据与义务；全部已批准，可作为 Stage 5E 输入。系统面 12 项见[续篇](./2026-12-12-stage-5d-contract-delta-specifications-system.md)。语义由人工复核，`pnpm docs:check` 只覆盖结构。

## 收尾

已验收归档（PASS WITH LIMITATIONS，`a83a7cd9`）；验收记录见[验收报告](../../reports/2026-12-12-stage-5d-acceptance.md)。未获授权不 commit/push/tag/release；不自动进入 Stage 5E。本文件已按 AR-02 复核 9 项对正式 ADR 的语义继承。
