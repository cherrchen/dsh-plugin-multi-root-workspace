---
schema: 1
id: plan-2026-12-12-stage-5d-contract-delta-specifications-system
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: accepted
closure_report: report-2026-12-12-stage-5d-acceptance
---

# Stage 5D 合同增量说明（系统面：生命周期、身份、发行与工程）

## 目标与范围

本文件是[合同增量说明（执行面）](./2026-12-12-stage-5d-contract-delta-specifications.md) 的续篇，覆盖 21 项增量中的 `CD-A01`–`CD-A12`（生命周期、身份、持久授权、凭证、Host、发行、能力、工程安全、撤权、混合 Host、物理身份、Workspace）。执行面（`CD-AM-01`–`08`、`CD-RP-01`）由前篇拥有。

## 基线与非目标

- AS-IS 基线：`develop@38b4aba52f21d5c4280607cf9ed03212b4e4678e`；证据代码 E1–E8 见[登记表](./2026-12-12-stage-5d-contract-delta-register.md)。
- 12 项均已批准；本文件不规定 SQL schema、TS 接口、IPC protocol 或 UI 文案。
- 目标合同（`TGT-*`）在 Stage 5E 实例化后才是规范 owner。

## 任务与依赖

### CD-A01 · 模式生命周期与状态面

- 处置 / 唯一 owner：`ADD` / `TGT-LIFECYCLE`。
- 原需求：PRD-003/008；NFR-002、NFR-006；Stage 5D §3.B。
- 变化：新增五类正交状态（Desired/Effective/Activation/Health/Capability）；Native 默认、Enhanced 冷启动、禁止运行期热替换、保留其他插件 HMR。
- 前置：制品自包含；activation intent 可持久化；Host 有重启引导入口。
- 允许：切换 Desired 只产生 pending + 重启提示；Enhanced 冷启动按 exactly-once 消费 intent；失败不自动改写 Desired，可显式切回 Native 并冷启动。
- 拒绝 / 失效：stale generation、artifact hash 不匹配、坏 schema、用户取消 → 安全拒绝且无半激活；状态不得把 pending 显示为 active；Native 恢复前提不满足（残留 activation intent、Native 组合不健康、artifact/generation 不匹配）时保持失效状态，不静默回退。
- ADR / 批准：ADR-0058、ADR-0059、ADR-0065、ADR-0070、ADR-0071；approved。Pending Restart 可与当前 Ready 并存；迁移默认 Native，已有显式选择不被覆盖。
- 证据：E1（lifecycle/HMR/recovery）、E4（SP-26 12/12）；partial（Desktop 未跑）。
- 未验证：Desktop 重启引导；跨 Host 模式一致性；Native 下拒绝清单的 UI 呈现。
- 义务：VOR-02、VOR-22、VOR-23、VOR-24。

### CD-A02 · Profile 身份、迁移与 Fork

- 处置 / 唯一 owner：`ADD` / `TGT-IDENTITY`。
- 原需求：PRD-001；NFR-002、NFR-006；Stage 5D §3.D。
- 变化：新增身份索引（只协调身份）、Rename rebind、Copy 新 Store ID、Fork（新 ID、一次确认、提交期复核并排除撤销/降级）、JSON→SQLite 迁移（旧 JSON 只读）、禁止复制运行时权威；升级保留已有 Desired。
- 前置：ProfileContext 由 Host 派生；源 Store 可读且未并发写；目标 Profile 未存在。
- 允许：Rename 保留 Store ID/authority；Copy 生成新身份；Fork 默认预选有效本地授权并由用户一次确认。
- 拒绝 / 失效：普通磁盘复制冒充 Rename、未确认继承、提交期源授权已失效、跨 Profile 直接写、旧 Writer 与新 Authority 并存一律拒绝；不复制凭据/连接/Lease/Token。
- ADR / 批准：ADR-0060、ADR-0071；approved。旧 JSON 只读迁移、期内单一真源、回滚四维兼容。
- 证据：E1（真实迁移、Rename/Fork、FR-03）、E2（迁移中断）、E4（FR-03 7/7）；partial（Windows NOT_RUN）。
- 未验证：Windows reparse/case；旧 Host 完整旅程；跨 Profile 真实 Host 复跑。
- 义务：VOR-14、VOR-15、VOR-24。

### CD-A03 · 持久授权事务、创建期保护与恢复

- 处置 / 唯一 owner：`ADD` / `TGT-AUTHORITY`。
- 原需求：PRD-008；NFR-001/002/005；Stage 5D §3.D。
- 变化：新增 Store 内容（roots/grants/membership 投影/commits/receipts/capability 消费）、创建期权限（0600/0700）、危险旧文件 fail-closed、崩溃恢复与有界 IPC。
- 前置：`node:sqlite`、文件锁与 peer 认证在平台可用；Store 未被他进程打开。
- 允许：单事务提交、重开一致、重试幂等、合法接管。
- 拒绝 / 失效：不安全权限 `store-file-unsafe`/`store-dir-unsafe`；并发打开按 Lease 拒绝；未知外部读不得视为已授权。
- ADR / 批准：ADR-0061；approved。
- 证据：E1（事务/创建期保护）、E2（SG-01）、E4（FR-01/02、PL-F-03）；partial。
- 未验证：Linux/Windows 创建期与锁；WAL 回滚；完整崩溃矩阵。
- 义务：VOR-06、VOR-07、VOR-11、VOR-12、VOR-21。

### CD-A04 · 计划绑定确认凭证

- 处置 / 唯一 owner：`ADD` / `TGT-AUTHORITY`。
- 原需求：NFR-001、NFR-006；Stage 5D §3.E。
- 变化：新增敏感操作清单与凭证：强制 `planDigest`、事务内一次性消费、绑定 Profile/Store/generation、设置不授权、UI 只呈现。
- 前置：Core 能规范化计划并计算 digest；调用方持有有效凭证。
- 允许：同一计划重试（幂等）；提交前失败可重试；提交成功后不可重放。
- 拒绝 / 失效：缺 digest `capability-invalid`、不匹配 `capability-scope-mismatch`、重复消费 `capability-used`、跨 Profile/Store/generation 拒绝；全部不产生记录变更。
- ADR / 批准：ADR-0062；approved。
- 证据：E1（planDigest/one-shot/并发）、E2（回滚未消费）、E4（FR-02 8/8）；partial。
- 未验证：敏感操作清单完整性；三 Host 的凭证闭环；客户端伪造 digest 的端到端负路径。
- 义务：VOR-11、VOR-22。

### CD-A05 · Host 集成与验收分层

- 处置 / 唯一 owner：`ADD` / `TGT-HOST`。
- 原需求：PRD-001/005；NFR-006、NFR-007；Stage 5D §3.E。
- 变化：新增三 Host 支持与验收分层：同级正式支持，TUI 一等公民；Stage 6 交付全部适用业务能力；Web/TUI 分离验收；Desktop 共用能力可由 Web 替代、专属独立验收；GUI-only 需等价入口，不得自行缩减；各 Host 有 Enhanced 入口。
- 前置：Host 可派生 session/profile；共享 Core 可被装配。
- 允许：三 Host 使用同一用例并各自渲染；TUI 命令面与 Settings 生效。
- 拒绝 / 失效：客户端指名 root/store、缺失激活入口、把 Web 证据当 Desktop 专属证据、以源码测试冒充 npm 制品验证一律拒绝；未跑行为标 `NOT_RUN`。
- ADR / 批准：ADR-0063、ADR-0074；approved。Artifact Identity / Source Provenance / Runtime Compatibility 分开记录。
- 证据：E1（TUI Settings/Follower）、E2（HOST-01/02）、E4（SP-28B）；partial。
- 未验证：Desktop 专属；TUI 全量设置与清理；非 DSH kernel；TUI npm 来源。
- 义务：VOR-08、VOR-09、VOR-10。

### CD-A06 · 双完整制品与版本认证

- 处置 / 唯一 owner：`ADD` / `TGT-DISTRIBUTION`。
- 原需求：NFR-003、NFR-004；AC-007；Stage 5D §3.E。
- 变化：新增发行合同：同源码两制品、安全默认、单 Core、自包含、固定 rc.5、独立版本认证、升级保留 Store；回滚要求四维兼容（Schema/Semantics/Protocol/Activation），不承诺回退到仅支持旧 JSON 的版本。
- 前置：构建可产两套等价制品；包内不含 Lab/外部 Core 引用。
- 允许：任一制品独立安装并运行；两制品规范化等价；升级保留 storeId/grant revision。
- 拒绝 / 失效：双 Core 激活前拒绝/去重；旧名与双副本冲突拒绝；不兼容 schema `core-schema-unsupported`；不得以旧兼容矩阵推断支持。
- ADR / 批准：ADR-0064、ADR-0071；approved。
- 证据：E1（等价性、升级、回滚）、E4（LD-D-03/04）；partial。
- 未验证：Linux/Windows 打包安装；CI `gate`；发布后 npm 元数据。
- 义务：VOR-10、VOR-13、VOR-14。

### CD-A07 · 能力矩阵与支持声明

- 处置 / 唯一 owner：`ADD` / `TGT-CAPABILITY`。
- 原需求：NFR-008；AC-006；Stage 5D §4.DC-04.8。
- 变化：新增机器可读能力注册表：四值（未知默认拒绝）；维度 Effective Mode × Host × Platform × Capability，绑定版本/架构/制品/证据 ID；能力分 Mandatory/Optional/Operation-specific；分层表达避免笛卡尔膨胀，禁止跨平台/跨 Host 继承。六门禁：Schema/Completeness/Evidence/Condition/Consistency/Regression；人类可读矩阵由同一事实源生成；矩阵非授权，运行时只能收窄。
- 前置：证据身份（artifact digest、平台、版本）明确；每格有 owner 与证据状态。
- 允许：按矩阵声明能力；同一格可由多条义务补证据。
- 拒绝 / 失效：无证据的格子必须 `unverified`；不得用「PoC 通过」升级为跨平台支持；矩阵与代码不一致即门禁失败。
- ADR / 批准：ADR-0058、ADR-0070、ADR-0072、ADR-0075；approved（注册表、证据合同与门禁）。
- 证据：E1/E2/E4 的平台分布；partial。
- 未验证：多数格（Linux/Windows/Desktop/TUI 全量）。
- 义务：VOR-06、VOR-07、VOR-25。

### CD-A08 · 生产制品隔离与覆盖率非回退

- 处置 / 唯一 owner：`ADD` / `TGT-ENG`；已批准。
- 原需求：NFR-002；Stage 5D §4.DC-04.9。
- 已批准语义：生产制品不得含可执行 Test Hook（注入、屏障、授权旁路、事务暂停），仅靠环境变量关闭不算隔离；优先外置夹具、依赖注入与构建期隔离，允许测试构建但不要求新增公开发行测试包。两制品须过内容清单、依赖可达、Exports、实验入口扫描与 packed 负向验证（不得只靠字符串黑名单）。生产诊断不得改授权/准入/事务语义。PoC 豁免不继承；新模块自首次进入生产构建即计分母；禁止移文件、扩 exclude、拆包、改分母或重设基线；新增豁免须单独 ALIGN；发布前清零。
- 前置：发布/测试构建可区分；源码与构建关系可追溯。
- 允许：开发/测试构建保留 hook；合法生产诊断（不改语义）。
- 拒绝 / 失效：发布制品出现 hook、只靠黑名单扫描、豁免扩张、以测试实现替代生产验证一律拒绝。
- ADR / 批准：ADR-0064、ADR-0073；approved（OD-08，2026-12-12）。
- 证据：E1/E2 harness 依赖环境变量屏障；unverified（无制品扫描）。
- 未验证：扫描机制、构建剔除、豁免基线。
- 义务：VOR-19、VOR-13。

### CD-A09 · 撤权与在途时序

- 处置 / 唯一 owner：`ADD` / `TGT-AUTHORITY` + `TGT-LOCAL-AUTH`；已批准。
- 原需求：NFR-001；Stage 5D §4.DC-04.4。
- 已批准语义：COMMIT 为逻辑生效点，事件/缓存/注销仅为同步；新调用按最新 Authority 准入；已准入未开始在边界重验；不可分割操作可完成，多步骤在后续边界重准入；已运行 bash/PTY 保留快照不自动 kill，后续输入须重验原始快照覆盖；失权只收紧、不做 Profile deny-all；恢复后不复用失效凭证。
- 前置：Authority 可提供 revision/generation 证明；PTY 记录启动授权快照引用。
- 允许：撤权后新调用拒绝；既有进程继续执行；接管后恢复新授权。
- 拒绝 / 失效：以事件或缓存为唯一依据、以「已准入」豁免、复用旧凭证/旧代际、PTY 输入未重验一律拒绝。
- ADR / 批准：ADR-0068；approved（OD-03，2026-12-12）。
- 证据：E1/E2（fs 级即时撤权与屏障期拒绝；PTY 仅正路径）；partial。
- 未验证：bash/PTY 撤权负路径、PTY 输入重验、已运行进程语义合同化、Windows/Linux。
- 义务：VOR-01（强制）、VOR-11。

### CD-A10 · 共享授权合同与按 Host 能力准入

- 处置 / 唯一 owner：`ADD` / `TGT-LIFECYCLE`；已批准。
- 原需求：NFR-002；Stage 5D §4.DC-04.2。
- 已批准语义：异构 Host 并发共享唯一 Registry/Authority/Stored Grant；Host 能力由可信运行时验证并绑定身份、模式、组合与 generation；调用须同时满足共享授权、Membership、实时准入与本 Host 能力；不做全局交集；Owner/Follower 与 Mode 正交；共享负授权全 Host 生效；新限制先阻断能力不足 Host。
- 前置：能力声明可信且与 generation 绑定；限制传播可阻断不兼容 Host。
- 允许：异构并发；Native Owner 服务 Enhanced Follower；较弱 Host 仅拒绝自身调用。
- 拒绝 / 失效：尽力执行、第二份 grant、客户端/模型自声明能力、未阻断即生效的新限制一律拒绝。
- ADR / 批准：ADR-0066；approved（OD-02，2026-12-12）。
- 证据：E1（同模式 owner/follower takeover；Web/TUI 为分离 profile 的 Host）、E2（单 Host 混合 provider 判定层）；partial（同一 Profile 并发异构 Host 未测）。
- 未验证：异构并发真实 Host、双向 Owner/Follower、跨 Host 撤权、能力失效与限制传播。
- 义务：VOR-02（强制）。

### CD-A11 · 物理身份与重挂载

- 处置 / 唯一 owner：`ADD` / `TGT-IDENTITY` + `TGT-LOCAL-AUTH`；已批准。
- 原需求：NFR-008；Stage 5D §4.DC-04.7。
- 已批准语义：Workspace 身份不变；物理身份仅用于授权目标校验。登记记录 canonical 路径 + 可信托管身份（非卷名/临时设备号/路径串）。卷卸载或不可验证 → 保留 Stored、停 Effective；可信重现且未撤销 → 只读重校验恢复原 Effective（非重新授权）。路径变化/身份不一致/不可证明 → fail closed，不自动更新身份。实质替换须显式 re-grant；Profile 身份变化走 rebind。旧记录不得静默宣称已验证身份。
- 前置：平台可采集可信托管身份；旧记录补录策略可审计。
- 允许：同卷重挂载不误判；可信重现复原；显式 re-grant/rebind。
- 拒绝 / 失效：自动更新身份、仅路径或仅卷标识判定、不可证明时近似放行一律拒绝。
- ADR / 批准：ADR-0069；approved（OD-04，2026-12-12）。
- 证据：E1（external volume 假阳性、路径替换 `redirected`）；partial。
- 未验证：Windows reparse/case、Linux mount namespace、旧记录补录。
- 义务：VOR-06、VOR-07、VOR-18。

### CD-A12 · WorkspaceKey 与成员/授权隔离

- 处置 / 唯一 owner：`ADD` / `TGT-IDENTITY`；已批准，Stage 5E 实例化为目标合同。
- 原需求：PRD-001；Stage 5D §4.DC-04.3。
- 已批准语义：`WorkspaceKey = (StoreId, 主根拼写)`；Root/Membership/Grant 分离，成员与授权属于 Key；不同 Workspace 可引用同一物理 Root 但授权独立；同 Key 共享不分区；代理键不参与判定；Rename/链接/cwd 不迁移不扩权；迁移保留拼写归属与语义。
- 前置：无（保持现状）；允许：跨 Session/Host 共享、跨拼写隔离、同物理 Root 多 Workspace 独立授权。
- 拒绝 / 失效：Profile ID 兼作 ID、canonical 作 ID、同 Key 多分区、代理键作身份、自动迁移或扩权一律拒绝。
- ADR / 批准：ADR-0067；approved（OD-01，2026-12-12）。
- 证据：E1/E2（跨 primary 隔离）、E5；partial。
- 未验证：同 Profile、同物理 Root、不同 WorkspaceKey 的授权互不影响（强制验收）。
- 义务：VOR-04（强制）、VOR-15。


## 验收与验证

- 12 项均有唯一 owner、处置、允许/拒绝、ADR/批准、证据与义务；全部已批准，可作为 Stage 5E 输入。语义由人工复核，`pnpm docs:check` 只覆盖结构。

## 收尾

已验收归档（PASS WITH LIMITATIONS，`a83a7cd9`）；验收记录见[验收报告](../../reports/2026-12-12-stage-5d-acceptance.md)。未获授权不 commit/push/tag/release；不自动进入 Stage 5E。本文件已按 AR-02 复核 12 项对正式 ADR 的语义继承。
