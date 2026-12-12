---
schema: 1
id: plan-2026-12-12-stage-5d-verification-obligation-register
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: pending
---

# Stage 5D 验证义务登记表（Verification Obligation Register）

## 目标与范围

本表把 Round 1–4、Stage 5C.2（含 Final Closure 与 Safety Gate Revalidation）剩余的全部未验证项，转成可追踪的后续验证义务：唯一 ID、对应合同、当前证据状态、通过条件、责任阶段与阻塞级别。

它不执行验证，也不把「尚无证据」写成「已知不可行」。允许把完整生产验证安排到 Stage 6；但影响目标架构成立的安全问题不得作为普通技术债延期。

## 基线与非目标

- 基线：`develop@38b4aba52f21d5c4280607cf9ed03212b4e4678e`；证据代码 E1–E8 见[合同增量登记表](./2026-12-12-stage-5d-contract-delta-register.md)。
- 证据状态沿用 `verified` / `partial` / `unverified` / `not-applicable`。`partial` 必须写明已覆盖的平台与路径。
- 阻塞级别定义：**架构阻塞** = 影响目标架构成立，必须在 Stage 5E 规格收口前关闭或由维护者书面限定范围；**发布阻塞** = 必须在对应制品发布前关闭；**平台阻塞** = 阻塞该平台的任何支持声明，不阻塞其他平台；**常规** = 可随阶段推进关闭。
- 非目标：不在本阶段运行新的平台验证；不以历史证据替代当前义务；不降低任何门禁。

## 任务与依赖

| ID | 义务 | 对应合同 | 当前证据 | 通过条件 | 责任阶段 | 阻塞级别 |
| --- | --- | --- | --- | --- | --- | --- |
| VOR-01 | 撤权/断连/接管后的 bash、PTY 与在途调用负路径 | TGT-LOCAL-AUTH | partial（E1 仅 fs 级；PTY 只有正路径） | 撤权 COMMIT 后的新调用拒绝；已准入未开始者执行边界重验拒绝；已运行 bash 保留快照；PTY 后续输入重验失败即拒绝；无 marker 副作用 | 5E 规格 + 6 执行 | 架构阻塞 |
| VOR-02 | 同 Profile 异构 Enforcement Host | TGT-LIFECYCLE | unverified（仅同模式双 Host） | 异构并发下共享授权合同生效、按 Host 能力准入、不做全局交集、双向 Owner/Follower、跨 Host 撤权与限制传播阻断 | 6 | 架构阻塞 |
| VOR-03 | 不完整 Provider 组合的真实工具拒绝、状态与恢复 | TGT-LIFECYCLE | partial（E2 为判定层 + 无 marker，未走真实工具 dispatch） | mixed/partial/missing 下真实 `write`/`edit`/`bash`/PTY 均返回组合错误且无写入；恢复后正常 | 6 | 架构阻塞 |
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
| VOR-16 | Files/Search/Preview/Skills/LSP 在新 Core 的路由等价性 | TGT-FILES、TGT-AGENT-CTX | unverified（PoC 未挂载，AS-IS 保留） | 行为与 AS-IS 等价，或差异获批准并写清；真实 UI 与工具调用验证 | 6 | 架构阻塞 |
| VOR-17 | Worktree / Auto Review / OPS / SSH 行为保持 | 对应目标合同 | unverified（PoC 未挂载） | 默认关闭、边界与拒绝语义在新组合下不变；至少一条真实正负路径/能力 | 6 | 发布阻塞 |
| VOR-18 | 物理身份、重挂载与路径替换 | TGT-IDENTITY | partial（E1 记录假阳性与 `redirected`） | 卷卸载只停 Effective 且保留 Stored；可信重现恢复原授权；真实替换 `redirected`；`missing` 与 `redirected` 可区分；旧记录补录可审计；各平台语义一致 | 6 | 架构阻塞 |
| VOR-19 | 生产制品实验接缝隔离与覆盖率豁免取消 | TGT-ENG | unverified（无制品扫描证据） | 发布制品扫描零可达 hook；豁免清单清零或带到期日与 owner | 5E 规格 + 6 | 发布阻塞 |
| VOR-20 | 卸载清理、`uninstalled` marker 与重装确认复跑 | TGT-LIFECYCLE | partial（历史证据，最终候选未重跑） | 最终候选上卸载清理、重装确认、无残留授权 | 6 | 常规 |
| VOR-21 | strict peer 人工路径与 Windows peer 认证 | TGT-AUTHORITY | partial（OS helper 自动化；人工 Terminal 未签收） | 真实 Terminal 正路径；Windows 受限/非受限 peer 正负路径 | 6 | 平台阻塞 |
| VOR-22 | 组合健康与 Ready 状态面 | TGT-LIFECYCLE | partial（判定与状态字段；三 Host 状态面未验） | 五类正交状态按 Host 可达；Pending Restart 与当前 Ready 并存；`Invalid Composition` 不虚报；真实工具级拒绝与恢复旅程 | 6 | 架构阻塞 |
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

- **Stage 5E 输入义务**：VOR-01、04、19 的规格部分必须在 Stage 5E 收口前给出可判定条款；VOR-25 的矩阵结构必须在 Stage 5E 定稿。
- **Stage 6 执行义务**：其余全部在本阶段执行；平台项按平台独立关闭，不得跨平台推断。
- **条件性**：无。VOR-04 与 VOR-18 均已由 OD-01/OD-04 确定为强制项。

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

等待维护者验收。未获授权不 commit/push/tag/release；不进入 Stage 5E/5F/6。
