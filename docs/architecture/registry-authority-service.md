---
schema: 1
id: arch-registry-authority-service
type: architecture
status: current
lang: zh
date: 2026-12-28
---

# 架构：多 Host 共享 Registry 权威服务

## 职责与边界

多个 Host 可以共用同一物理登记介质，但始终只有一个进程持有 store-wide 内核 lease 并打开 JSON domain。该进程的 Registry 承载权威核心；其他 Registry 实例是 facade，经本机 IPC 提交管理操作与本次操作的 admission，再把结果发布到本 Host 的 scope。

边界：本服务只管理根登记与准入，不替代各 Host 的 Session 政策、工具上限或本地 scope 计算。授权语义归[本地授权合同](../contracts/local-authorization.md)，持久化与 mutation 顺序归[根注册表合同](../contracts/root-registry.md)。首版范围是同机器、同 OS 用户、同锁命名空间、同物理介质；网络盘、跨机器、不同用户与容器间不同挂载视图不在合同内。

当前发布形态：发布行 `src/registry.ts` 已退役为仅受管启动的服务——没有暂存安装授权时是稳定的 `storage-failed`/`config-invalid` 拒绝体，不取锁、不开域、不起 IPC、不发布 scope；本文件描述的 JSON 权威实现整体保存为仅测试用的历史夹具 `tests/support/historical-registry.ts`，其行级数据与协议行为由夹具及其引用的 `src/authority/*`、`src/registry-lease*.ts` 源码保持。受管组合下的共享权威语义不变。

## 组件与依赖

```mermaid
flowchart TB
  A[Host A：Session 与 Registry facade] --> C[权威核心：有序准入与变更]
  B[Host B：Session 与 Registry facade] --> I[内核认证的本机 IPC]
  I --> C
  C --> L[持续持有 store-wide 内核锁]
  C --> D[唯一打开的 JSON domain]
  A --> SA[A 的 scope 与消费者]
  B --> SB[B 的 scope 与消费者]
```

| 组件 | 源码 | 职责 |
| --- | --- | --- |
| Registry 核心与 facade | `tests/support/historical-registry.ts`（历史夹具；发布行 `src/registry.ts` 为仅受管启动服务） | 唯一写入/重分类/排序核心；owner/follower 两种角色 |
| 协议 | `src/authority/protocol.ts` | 版本 1 严格 NDJSON：hello、snapshot、admit、管理方法、通知 |
| 原生认证传输 | `src/authority/native.ts`、`src/authority/native-win32.ts` | POSIX endpoint / Windows pipe 与内核 peer 认证 |
| 存储适配 | `src/compat/authority-storage.ts` | 公开 `JsonStorageBackend` / `DomainFacility` 打开显式介质 |
| 操作上下文 | `src/registry-operation.ts` | 短生命周期 admission 与 ALS 边界 |
| 后台恢复 | `src/authority/recovery.ts` | 降级状态退避重试唯一入口 `ensureAuthority()` |

不存在另一个持久化根表或 scope 写口。`scope.setAdditionalRoots()` 仍只由 Registry 调用；`setRegistryAuthority()` 只发布 `available` / `unavailable`。

## 数据流与生命周期

**配置与介质。** `multi-root-registry` 行必须配置 `sharedStorageRoot` 与 `leasePath`；`sharedStorageRoot` 缺失即 `config-invalid`，不取 lease、不开存储、不授予附加根。介质 ID 是 canonical 物理目录及 dev/inode 的 SHA-256；Windows 路径折叠大小写。lease 必须是该物理目录下固定名 `multi_root_workspace.lock`，拒绝替代锁名。

**角色。** `authority.kind`：`active` 本进程管理介质；`follower` 连接权威服务；`contended` 无法取得锁且共享服务尚不可确认；保留 `storage-failed` / `config-invalid`。`available` 包含 active/follower，`epoch` 指当前连接/核心身份。同步 `list()` 是最近记录，不代表实时 grant；`refresh()` 是重新分类/同步与按需接管入口。

**准入。** mutation 与 admission 在 owner 的同一 store-wide 队列入序；owner 自己也走此逻辑。mutation 的读 → 重分类 → 校验 → 持久化 → 发布不拆开；admission 重新分类但不写数据，返回后实际 I/O 在队列外运行。撤权成功后新 admission 使用新权限；已获准的调用仍可稍后完成 I/O 或启动进程。

**线协议。** 请求含 `protocol/store/id/epoch/method/args`；首次 `hello` 的 epoch 为 null，核对 store、协议与根上限后才接受其他请求。`hello` 可选第二参数协商 Worktree sidecar 目录（`promptsRoot`）：新 owner 只向协商过的 peer 回传该目录；旧版 `hello` 保持原答复，新 follower 收到旧答复时普通 Registry 仍可用、Worktree 请求返回 `worktree/not-available`；新版双方目录配置不一致时拒绝握手。管理方法覆盖 add/remove/access/alias/Skills metadata/move/recheck；`snapshot` 与 `admit` 返回全量状态 `{protocol, store, epoch, revision, primary, roots, available}`。每次成功打开产生随机 epoch；revision 覆盖真实 publication，重复同值刷新不增版、不通知；每个主根只接受同一连接/epoch 下不倒退的完整快照。

**有界资源。** 帧/待发送缓冲 1 MiB、连接 32、每连接及服务在途请求各至多 32、超时 5 秒；每连接保留最多 2048 个 mutation ID 的紧凑结果，到上限断线重同步。相同 mutation ID 相同参数等待原结果，写入只执行一次；参数不同断线。只读请求不积累去重快照。

**拆除。** Registry 卸载先标记 disposed、拒绝新操作并关闭 follower 连接；server 清理在 authority 队列中等待已开始的 acquire/open/listen 完成，再关闭监听与 peer、停止准入、排空 mutation、撤销发布、close domain、最后 release lease。不能在队列外只关闭“当前 server”。

**接管与恢复。** owner 崩溃后候选只用原内核锁竞选；胜者从磁盘打开并产生新 epoch。暂停的 owner 仍持锁，超时不会让其他 Host 夺权。后台恢复对 `contended`、follower 断线与 `storage-failed` 的 retryable 状态调度 `ensureAuthority()`；`config` 与 `quarantine` 是终态。退避 1s ×2 封顶 30s、±20% jitter、timer `unref`；重复降级不重置退避，恢复完成才归零。follower 连接被接纳不等于恢复：断线前已跟踪的主根逐 key 经 `snapshot` 重新同步，全部落地才算完成。

## 失败与安全边界

**IPC 认证。** 信任正常 Host 与用户本人代码；受限 agent 进程不因同用户或知道 endpoint 获得管理权限。无 bearer 文件；POSIX fd 设 CLOEXEC，Windows handle 不继承。服务端与客户端均检查实际内核 peer。

| 平台 | 实际认证 | 能力不足时 |
| --- | --- | --- |
| macOS | `LOCAL_PEERTOKEN` audit token（含 pidversion、UID）与 `sandbox_check_by_audit_token` | 缺失 SPI 或无法确认时连接失败；不退回 PID-only |
| Linux | `SO_PEERCRED` 同 UID、`SO_PEERPIDFD` 固定 peer、`/proc` UID 一致且 `NoNewPrivs=0` | 缺少 `SO_PEERPIDFD` 的旧内核不提供跨 Host 共享；无 PID-only fallback |
| Windows | pipe impersonation token；同用户、非 restricted、非 AppContainer、完整性至少 medium、无 ambient-deny SID | 不能取得/验证 token 时拒绝连接 |

**失权。** 断线立即停止新附加授权，保留最后已知记录与 withheld deny；Full-access/Workspace-write 仅主根可写且无共享 temp，显式 deny 优先。Files 即使缓存从未载入也拒绝未知外部读。恢复只允许安全 query 重试，mutation 不重放；结果不明先 `refresh()` 对账。

**存储失败。** 打开失败继续持锁，修复后由后台恢复或 refresh 重试。已打开 domain 的写入报 `unknown-state` 时，保留拒绝信息、断开共享服务并隔离至重启；不重新打开另一个内存快照。

**不继承旧授权与无准入 mint 台账。** 嵌套操作、旧 PTY 的新命令、池化 LSP server 的自主访问按启动快照处理；新上下文不得复用旧 grant。

`confine`→`spawn` 组合若没有可包装的准入入口，只能复用本进程铸造的 primary-bounded profile：`clamped` 或 `read-only`。台账条目必须同时满足铸造发布版本仍是当前 publication、工具 cap 基线与当前一致、argv 是该次 mint 的前缀；`ambient` mint（`restrictedExecution` 的 ambient-minus-denies，以及任何 scope 未被证明 available 的 mint）永不入账。铸造时若有 live admission frame，profile 绑定该操作并随操作结束失效；frame 已过期则丢弃，不降级入账；异步 mint 跨过真实 publication 时按铸造时版本拒绝，不重打当前版本。OPS 执行域拥有自己的 profile，永不使用该台账。其他 Host、旧 argv 与复制 argv 均拒绝复用（ADR-0035）。

## 兼容性与限制

- Windows lease 使用 `Local\` 命名信号量，限同登录会话；contender 在零超时等待失败后立即关闭 handle，不保留长寿命 waiter。
- POSIX endpoint 位于 UID 所有、非符号链接的 0700 临时目录；endpoint 不是凭据，知道它不能越过认证。
- 不同平台的原生认证不能互相替代；未执行的原生结果不得标为通过。
- 权威 Host 的事件循环停顿会暂停其他 Host 的新授权；这是共享模式的既有语义。
- 后台恢复只恢复投影，任何新操作仍逐次 admission；`backgroundRecovery:false` 关闭后台调度，按需路径不变。
- 跨 epoch 不提供 exactly-once；内存去重与紧凑结果只覆盖同一 owner 连接。

## 代码与验证入口

- 实现：`tests/support/historical-registry.ts`（历史夹具）、`src/registry-operation.ts`、`src/authority/protocol.ts`、`src/authority/native.ts`、`src/authority/native-win32.ts`、`src/authority/recovery.ts`、`src/compat/authority-storage.ts`；发布行 `src/registry.ts` 为仅受管启动服务。
- 测试：`tests/shared-registry-multiprocess.e2e.ts`、`tests/shared-registry.spec.ts`、`tests/shared-consumers.spec.ts`、`tests/authority-native.spec.ts`、`tests/recovery.spec.ts`、`tests/registry-recovery-soak.e2e.ts`、`tests/registry-semaphore-win32.e2e.ts`、`tests/registry-lease.spec.ts`。
- 门禁：`pnpm registry:probe --required`（正常原生 runner 的共享能力）、`pnpm test`、`pnpm typecheck`、`pnpm docs:check`。

相关文档：[根注册表合同](../contracts/root-registry.md)、[本地授权合同](../contracts/local-authorization.md)、[ADR-0007](../decisions/ADR-0007-registry-authority-lease.md)、[ADR-0024](../decisions/ADR-0024-registry-operation-admission.md)、[ADR-0025](../decisions/ADR-0025-shared-registry-authority.md)、[ADR-0026](../decisions/ADR-0026-registry-background-recovery.md)、[ADR-0035](../decisions/ADR-0035-unadmitted-confined-spawn.md)。
