---
schema: 1
id: plan-2026-12-12-stage-5d-verification-obligation-register
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: accepted
closure_report: report-2026-12-12-stage-5d-acceptance
---

# Stage 5D 验证义务登记表（Verification Obligation Register）

## 目标与范围

本表把 Round 1–4、Stage 5C.2（含 Final Closure 与 Safety Gate Revalidation）剩余的全部未验证项，转成可追踪的后续验证义务：唯一 ID、对应合同、当前证据状态、通过条件、责任阶段与阻塞级别。

它不执行验证，也不把「尚无证据」写成「已知不可行」。允许把完整生产验证安排到 Stage 6；但影响目标架构成立的安全问题不得作为普通技术债延期。

## 基线与非目标

- 基线：`develop@38b4aba52f21d5c4280607cf9ed03212b4e4678e`；证据代码 E1–E8 见[合同增量登记表](./2026-12-12-stage-5d-contract-delta-register.md)。
- 证据状态沿用 `verified` / `partial` / `unverified` / `not-applicable`。`partial` 必须写明已覆盖的平台与路径。
- 阻塞级别定义：**架构阻塞** = 影响目标架构成立，必须在 Stage 5E 规格收口前关闭或由维护者书面限定范围；**发布阻塞** = 必须在对应制品发布前关闭；**平台阻塞** = 阻塞该平台的任何支持声明，不阻塞其他平台；**常规** = 可随阶段推进关闭。
- 架构可行性在 Stage 5E 收口时按「设计关闭条件」判定，不以 Stage 6 的真实执行完成为前提；Stage 6 是对已冻结设计的实现验证。
- 非目标：不在本阶段运行新的平台验证；不以历史证据替代当前义务；不降低任何门禁。

## 任务与依赖

| ID | 义务 | 对应合同 | 当前证据 | 通过条件 | 责任阶段 | 阻塞级别 |
| --- | --- | --- | --- | --- | --- | --- |
| VOR-01 | 撤权/断连/接管后的 bash、PTY 与在途调用负路径 | TGT-LOCAL-AUTH | partial（E1/E2 仅 fs 级撤权与屏障期拒绝；PTY 只有正路径） | 撤权 COMMIT 后的新调用拒绝；已准入未开始者执行边界重验拒绝；已运行 bash 保留快照；PTY 后续输入重验失败即拒绝；无 marker 副作用 | 5E 规格 + 6 执行 | 架构阻塞 |
| VOR-02 | 同 Profile 异构 Enforcement Host | TGT-LIFECYCLE | unverified（E1 为同模式 owner/follower takeover；E2 为单 Host 混合 Provider，非异构 Host；无同一 Profile 并发） | 异构并发下共享授权合同生效、按 Host 能力准入、不做全局交集、双向 Owner/Follower、跨 Host 撤权与限制传播阻断 | 6 | 架构阻塞 |
| VOR-03 | 不完整 Provider 组合的真实工具拒绝、状态与恢复 | TGT-LIFECYCLE | partial（E2 判定层拒绝；mixed/partial 的 status 均报 ready，未如实失效；未走真实工具） | mixed/partial/missing 下真实 `write`/`edit`/`bash`/PTY 均返回组合错误且无写入；恢复后正常 | 6 | 架构阻塞 |
| VOR-04 | Workspace 级授权隔离（同 Profile、同物理 Root、不同 WorkspaceKey） | TGT-IDENTITY | unverified（只有跨 primary 隔离） | 两侧 Membership/Grant 互不影响：一侧撤销、降权或 `redirected` 不改变另一侧；不得以 primary 隔离替代 | 5E 规格 + 6 执行 | 架构阻塞 |
| VOR-05 | 完整逐根逐工具权限矩阵与 mutation 工具 | TGT-LOCAL-AUTH | partial（`write`/`edit`/`bash`/PTY；`apply_patch`/`move`/`delete` 未挂载） | 三态 × 两模式 × 全部 mutation 工具 × 支持平台的允许/拒绝矩阵 | 6 | 发布阻塞 |
| VOR-06 | Linux 原生安全适配 | TGT-CAPABILITY | partial（container-limited：flock、SQLite、SO_PEERCRED、0600） | 原生 Linux 上 Lease、IPC、创建期权限、沙箱方言、PTY 与 SQLite 全部正负路径 | 6 | 平台阻塞 |
| VOR-07 | Windows 原生安全适配 | TGT-CAPABILITY | not-run | reparse point、case-only rename、ACL/root-set、Lease、SQLite、进程围栏正负路径 | 6 | 平台阻塞 |
| VOR-08 | Desktop 专属生命周期与真实 Web UI 交互 | TGT-HOST | not-run | 隔离 profile 的真实 Desktop 启动/窗口/激活入口/清理；真实 Web UI 用户交互 | 6 | 发布阻塞（Desktop 声明） |
| VOR-09 | TUI 全业务能力、配置、清理、非 DSH kernel 缺席 | TGT-HOST | partial（Settings/Follower/命令面；清理与非 DSH kernel 未跑） | 适用业务能力等价；GUI-only 有等价入口或经认可的不适用理由；贡献注册/清理、禁用/卸载、非 DSH kernel 安全缺席 | 6 | 发布阻塞（TUI 承诺） |
| VOR-10 | TUI 制品来源与运行时认证 | TGT-DISTRIBUTION | unverified（npm↔source 映射 UNPROVEN） | Artifact Identity / Source Provenance / Runtime Compatibility 分开记录；矩阵绑精确 npm 版本与摘要；未证明标 `SOURCE_MAPPING_UNVERIFIED` 且不得以源码测试替代；残余风险发布前 ALIGN | 6 | 发布阻塞 |
| VOR-11 | 完整事务故障时序 | TGT-AUTHORITY | partial（COMMIT 前后与迁移 kill；WAL 回滚、旧 generation 存活 owner 未注入） | 崩溃点矩阵全覆盖：WAL 回滚、COMMIT 前/后、通知前、迁移中断、并发 mutation | 6 | 架构阻塞 |
| VOR-12 | DB/WAL/SHM/目录创建期保护跨平台 | TGT-AUTHORITY | partial（macOS；Linux 容器受限） | umask 022/077/000 下首次创建即 0600/0700，无 0644 窗口；不安全旧文件 fail-closed | 6 | 架构阻塞 |
| VOR-13 | 双发行完整回归、新模块覆盖率与生产 CI | TGT-DISTRIBUTION | partial（macOS 本机门禁；CI 未跑） | 两制品全量回归、新模块纳入阈值、CI `gate` 对同一提交绿 | 6 + CI | 发布阻塞 |
| VOR-14 | 旧版本迁移旅程与兼容回滚 | TGT-IDENTITY | partial（迁移与升级；旧 Host 完整旅程未跑） | 旧 Host → 迁移 → 授权变更 → 四维兼容回滚；不兼容回滚被拒；不复活已撤销授权；旧 Writer 不并存 | 6 | 发布阻塞 |
| VOR-15 | 跨 Profile / 跨 Store 拒绝的真实 Host 复跑 | TGT-AUTHORITY | partial（Core/Lab 证据） | 真实 Host 上跨 Profile 写拒绝、跨 Store 不可 attach、错误可归因 | 6 | 架构阻塞 |
| VOR-16 | 顶层义务：Files/Search/Preview/Skills/LSP 的全量 RETAIN 回归 | TGT-FILES、TGT-AGENT-CTX | unverified（PoC 未挂载，AS-IS 保留） | Stage 5F 把 FILES-001–011、CTX-001–010 逐条展开为可追踪验收入口，不得以代表性切片替代；行为与 AS-IS 等价或差异获批准 | 5E 映射 + 5F 展开 + 6 执行 | 架构阻塞 |
| VOR-17 | 顶层义务：Worktree / Auto Review / OPS / SSH 的全量 RETAIN 回归 | 对应目标合同 | unverified（PoC 未挂载） | Stage 5F 把 WORKTREE-001–009、REVIEW-001–008、OPS-001–008、REMOTE-001–012 逐条展开；默认关闭、边界与拒绝语义不变 | 5E 映射 + 5F 展开 + 6 执行 | 发布阻塞 |
| VOR-18 | 物理身份、重挂载与路径替换 | TGT-IDENTITY | partial（E1 记录假阳性与 `redirected`） | 卷卸载只停 Effective 且保留 Stored；可信重现恢复原授权；真实替换 `redirected`；`missing` 与 `redirected` 可区分；旧记录补录可审计；各平台语义一致 | 6 | 架构阻塞 |
| VOR-19 | 生产制品隔离与覆盖率非回退 | TGT-ENG | unverified（无制品扫描证据） | 正式发布前临时覆盖率豁免必须为 0（到期日/owner 只用于 ALIGN 期治理，不能作为发布条件）；两制品均过内容清单、依赖可达、Exports、实验入口扫描（非固定黑名单）与 packed 负向行为验证；生产诊断不改语义；测试与生产构建可追溯 | 5E 规格 + 5F 门禁 + 6 执行 | 发布阻塞 |
| VOR-20 | 卸载清理、`uninstalled` marker 与重装确认复跑 | TGT-LIFECYCLE | partial（历史证据，最终候选未重跑） | 最终候选上卸载清理、重装确认、无残留授权 | 6 | 常规 |
| VOR-21 | strict peer 人工路径与 Windows peer 认证 | TGT-AUTHORITY | partial（OS helper 自动化；人工 Terminal 未签收） | 真实 Terminal 正路径；Windows 受限/非受限 peer 正负路径 | 6 | 平台阻塞 |
| VOR-22 | 组合健康与 Ready 状态面 | TGT-LIFECYCLE | partial（E2 判定层与状态字段；mixed/partial 虚报 ready；三 Host 状态面未验） | 五类正交状态按 Host 可达；Pending Restart 与当前 Ready 并存；`Invalid Composition` 不虚报；真实工具级拒绝与恢复旅程 | 6 | 架构阻塞 |
| VOR-23 | Native 能力矩阵与拒绝呈现 | TGT-LOCAL-AUTH | partial（两项负路径） | 各能力状态有真实工具正负路径；拒绝结构化（合同/缺失能力/建议）；范围最小；`requiredMode` 仅在实际可解时出现 | 6 | 架构阻塞 |
| VOR-24 | 迁移默认模式、通知与模式切换 | TGT-LIFECYCLE | partial（迁移 + 切换；默认模式已定） | 迁移后默认 Native 且不阻塞启动；已有 Desired 保留；通知非阻塞、不兼容状态持续可查询；切换与回滚旅程 | 6 | 发布阻塞 |
| VOR-25 | 能力注册表与证据认证门禁 | TGT-CAPABILITY | unverified（矩阵尚不存在） | 机器可读注册表绑定版本/架构/制品/证据；六门禁通过；证据校验结论与范围而非文件存在；平台安全行为有真实目标平台证据；变更走影响分析 | 5E 规格 + 6 执行 | 发布阻塞 |

### 计数与阶段归属

| 阻塞级别 | 数量 | ID |
| --- | ---: | --- |
| 架构阻塞 | 11 | VOR-01/02/03/04/11/12/15/16/18/22/23 |
| 发布阻塞 | 10 | VOR-05/08/09/10/13/14/17/19/24/25 |
| 平台阻塞 | 3 | VOR-06/07/21 |
| 常规 | 1 | VOR-20 |

- **Stage 5E 输入义务**：11 条架构阻塞项必须按下表给出可判定的设计关闭条件；VOR-19 的制品隔离与 VOR-25 的注册表结构同步定稿。
- **Stage 6 执行义务**：其余全部在本阶段执行；平台项按平台独立关闭，不得跨平台推断。
- **条件性**：无。VOR-04 与 VOR-18 均已由 OD-01/OD-04 确定为强制项。

### 架构阻塞义务的阶段关闭条件（AR-05）

| VOR | Stage 5E 设计关闭条件 | Stage 5F 验收设计义务 | Stage 6 实现验证条件 |
| --- | --- | --- | --- |
| VOR-01 | 撤权提交点、执行边界重验、PTY 启动快照引用与输入重验接口可判定 | 撤权/断连/接管 × fs/bash/PTY/在途的验收矩阵 | 真实工具正负路径 + 确定性屏障 |
| VOR-02 | Host 身份与能力声明/验证、按 Host 准入、限制传播接口 | 异构 Host 矩阵：双向 Owner/Follower、跨 Host 撤权、能力失效 | 真实 Native+Enhanced 并发 Host |
| VOR-03 | `Invalid Composition` 状态机与真实工具拒绝路径 | mixed/partial/missing/bad-schema + 恢复矩阵 | 真实 `write`/`edit`/`bash`/PTY 拒绝与恢复 |
| VOR-04 | Root/Membership/Grant 分离与同物理 Root 多 Workspace 准入 | 两个 WorkspaceKey 共用物理 Root 的隔离矩阵 | 真实 Host 写入/撤权互不影响 |
| VOR-11 | 崩溃点与事务边界模型 | WAL、COMMIT 前后、通知前、迁移、并发的故障矩阵 | 逐平台执行故障注入 |
| VOR-12 | 各平台创建期权限合同 | umask 矩阵 + 不安全旧文件 fail-closed | 原生 POSIX/Linux/Windows 验证 |
| VOR-15 | 跨 Profile/Store 准入与错误分类 | 跨 Profile/Store 负路径矩阵 | 真实 Host 复跑 |
| VOR-16 | Files/Search/Preview/Skills/LSP 路由映射 | 全部 RETAIN INV 逐条验收入口（见 AR-07） | 真实 UI/工具等价 |
| VOR-18 | 物理身份 Provider、`missing`/`redirected` 状态转换 | 重挂载/替换/rebind 矩阵 | 真实卷与 Windows reparse |
| VOR-22 | 五类状态与转换表、`Invalid Composition` | 三 Host 状态矩阵（pending/restart/invalid） | 真实工具级拒绝与恢复 |
| VOR-23 | 能力矩阵、拒绝传播、结构化错误 | 能力网格 + 最小范围 + `requiredMode` 正确性 | 逐平台/宿主真实工具 |

以上 11 项若在 Stage 5E 无法给出可判定设计，架构可行性判定为未成立；不得以「Stage 6 会验证」推迟。

### SG 证据分类复核（AR-06）

| 证据组 | 实际覆盖 | 不覆盖 / 边界 | 允许的结论强度 |
| --- | --- | --- | --- |
| SG-01 Authority Fencing | 单 Host、POSIX；注入 kill/takeover；事务、凭证、generation、权限、迁移 | 异构 Host、Windows/Linux、真实工具 | 单 Host 事务与代际正确性 |
| SG-02 确定性屏障 | 单 Host Native；接管前 follower 的 fs 写拒绝 | bash/PTY、异构 Host | fs 级过期授权不可用 |
| SG-02 Enhanced 异常 | Enhanced 真实 `write`/`bash`/`terminal_open`+`send` 报错 | Native、其他平台 | Enhanced 异常 fail-closed |
| SG-02 混合模式 | 单 Host 内混合 fs/sandbox；判定层 `provider-brand-mismatch` | 异构 Host、真实工具 | 单 Host 混合 Provider 判定拒绝 |
| SG-02 双 Host | 同模式 owner/follower takeover；Web/TUI 为分离 profile 的 Host | 同一 Profile 并发 Native Host、Native+Enhanced 并存 | 同模式接管；不是异构 Host 共存 |
| SG-02 部分初始化 | 单 Host；判定层 | 真实工具、恢复 | 不产生可授权运行态（判定层） |
| SG-02 跨 Workspace | 不同 primary 的 lane 级写入互拒 | 同 primary 下 Workspace 级隔离 | primary 隔离 |
| SG-03 Composition | 单 Host mixed/partial 判定层 `provider-brand-mismatch` 拒绝 PASS；status 在 mixed/partial 下仍报 `ready`/`live owner`（虚报） | 状态失效语义、真实工具 dispatch、marker 扫描、自动安全恢复、异构 Host | 仅判定层拒绝；不证明状态诚实或安全恢复 |

结论修正：

- SG-02/03 的 mixed/partial 拒绝是**判定层**，不是真实工具拒绝；VOR-03 仍为架构阻塞。
- SG-03 的 status 在 mixed/partial 下均为 `ready`（`live owner`），组合健康门禁尚未进入状态面；VOR-03/VOR-22 仍为架构阻塞，ADR-0070 的失效语义未实现。
- E1 的「双 Host」是同模式 owner/follower 与 Web/TUI 分离 profile，不是同一 Profile 并发 Native Host；SG-02 不能证明双 Native Host 共存。
- 「单 Host 混合 Provider」不等于「异构 Host 并发」；VOR-02 仍 `unverified`。
- Enhanced 策略异常的真实工具负路径不能推广到 Native；Native 撤权只到 fs 级，bash/PTY 负路径缺失（VOR-01）。
- 跨 primary 隔离不等于 Workspace 级隔离（VOR-04）。
- SG-01 为单 Host、POSIX，不能证明 Windows/Linux 或异构 Host。

### 5F RETAIN 全量展开（AR-07）

VOR-16/17 是顶层义务，覆盖全部 `RETAIN` 合同。Stage 5F 必须把 64 条 `RETAIN` INV（CTX 10、FILES 11、REMOTE 12、WORKTREE 9、REVIEW 8、OPS 8，以及 LOCAL/REG 保留项）逐条展开为可追踪验收入口：以「合同 + INV」为键，关联实现入口、测试入口、证据状态与平台范围；不得以代表性切片、单条正负路径或同类推断替代。5F 门禁须校验展开表覆盖率，缺项即失败。

全部 15 条 AC（AC-LOCAL-001–008、AC-REMOTE-001–007）必须进入同一展开表：每条 AC 关联合同、INV、实现入口、测试入口、证据状态与平台范围；缺项即失败。AC 不是 INV 的替代，二者分别覆盖产品验收与稳定行为。

## 验收与验证

- 每条义务都有唯一 ID、合同、当前证据、通过条件、责任阶段与阻塞级别。
- 所有 PoC 遗留项至少映射到一条义务；不得出现「BLOCKED 但无义务」的条目。
- 关闭义务时必须附：执行环境、artifact/commit 身份、正负路径、证据位置与 SHA-256。
- 本表的 `partial` / `unverified` / `not-run` 与 A CR/合同证据状态保持一致；`pnpm docs:check` 只校验结构。

## 风险与回滚

- **静默删除**：删除任何 `架构阻塞` 项等同于降低安全边界，必须由维护者书面批准并记录替代合同。
- **证据复用**：只允许身份明确（同 artifact/commit/平台）的复用；跨平台、跨版本、mock 与容器不得冒充原生证据。
- **回滚**：本表是阶段记录；未验收时删除不影响 AS-IS。

## 文档影响

新增本表；与合同增量说明、开放决定登记表、Stage 5D 主计划交叉引用。

## 收尾

已验收归档（PASS WITH LIMITATIONS，`a83a7cd9`）；验收记录见[验收报告](../../reports/2026-12-12-stage-5d-acceptance.md)。未获授权不 commit/push/tag/release；不自动进入 Stage 5E。
