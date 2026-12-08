---
schema: 1
id: ADR-0056
type: adr
status: accepted
lang: zh
date: 2026-11-25
---

# ADR-0056：原生 Windows Host 的 SSH 发起端


**状态说明**：2026-12-08 追溯接受（原 Proposed 2026-11-25）；能力仍为实验性、默认关闭。**修订记录**：2026-12-05 修订：实现已随 `v0.1.26-beta.1` 以实验性预发布交付，默认关闭、按后端证据链逐代准入，W4/W5 阶段判定不变；2026-12-06 修订：WSL 直接接入（发行版枚举、两级选择与受保护 Bridge 部署记录）已随 `v0.1.26-beta.3` 发版。本决定所述的共同准入面已实现，但发布能力仍由后端证据链与默认关闭的开关约束；实机及分阶段验收见[开发计划](../plans/active/2026-11-25-windows-ssh-initiator.md)。

## 背景

原生 Windows Host 需要访问 Linux/macOS SSH 环境。保留 Linux/macOS Host 原有 POSIX 实现及授权格式；Windows 目标与 Helper 不在范围内。


上游发包事实（W0-A）、B/C 后端的产品解析与 Host 接线（W2/W3）、W4 认证传输与准入条件见[上游与后端设计附录](../reference/adr-0056-upstream.md)。

## 决策

Windows 只允许显式配置其一：使用 Windows OpenSSH（B，不依赖 WSL），或使用所选发行版的 WSL Bridge（C，不迁移 Host）。两者独立验证，失败不自动改用另一后端或发行版。


Host 独占 Registry、manifest、短事务准入和本地路径授权；发起端提供受管 SSH 连接、配置、凭据、Helper 及 SFTP。仅 Personal SSH，不证明 OS 级凭据隔离。严格主机验证、账户和 Helper 核验、现有沙箱与 no-replace 不变。WSL 不开额外网络监听，也不继承 ADR-0048 的 broker UID、部署证明或认证语义。


### 实现条件与风险


B 候选：不使用 ControlMaster 的官方 stdio RPC，另开 SSH 会话，以已验证的远端 Node 转发当前 Helper 的 Unix socket；不把 PSK 放进命令行。须实测双向 EOF、资源回收、Node/Electron PSK、Windows Askpass，以及同一 SSH 配置贯穿测试、核验和运行。SFTP hardlink/fsync 由远端 server 宣告；B 只载运现有 SFTP 协议。控制传输适配器现已存在：经注入的官方 `/protocol`、`/schemas` 在专用 System32 `ssh.exe` 子进程上跑 `hello`/`heartbeat`/`close`，argv 显式禁用 multiplex 复用，hello 全字段比对、握手与关闭映射固定错误、有界 dispose 不以子进程 kill 冒充远端清理；已对显式专用 fixture 实测一次通过，但它只是控制端口，不是 Relay 接线、Electron 或生产后端集成。TLS-PSK 流端口适配器随后存在并在同一 fixture 实测一次：`windowsOpenSshRelayArgs` 校验端点路径归属 Helper `root`（PSK 不进 argv、无 TCP 转发），`openWindowsSshStream` 以 `Duplex.from` 桥接 relay 子进程 stdio 并以逐流 `capability` 完成 TLS 1.2 PSK 认证，`connectStream` 有界接入控制会话（≤32 路、dispose 并入关闭）；真实 Windows Node 对官方 Linux Helper 完成 3 路流 65,537 字节半关闭回环。它仍只是传输适配：非 Electron、custody、SFTP 适配或工具实线，SDK 集成缺失。

C 候选：用户显式初始化后，在所选发行版的 Linux 文件系统中部署精确锁定的 Linux Runtime。拒绝直接共享 Windows pnpm 树：包源码相同不代表依赖可跨 OS；lockfile 可见 `dsh-subprocess-local` 含 `node-pty` 原生依赖，另有平台 optional 包及链接布局风险。复用官方 POSIX Runtime，manifest 只在 ACK 后可用，二进制回到 Host 授权的 Windows 文件句柄。Linux 依赖安装与 WSL2 双发行版实际加载/回收仍待验证；不承诺 WSL1 或默认安装系统软件。所选发行版的开发期运行时预检现已可执行：仅对显式命名的发行版做 `wsl --list` 与一次 `--exec` 事实采集，规范化的 Linux 可执行与 home 须落在 ext 系文件系统魔数上（不证明挂载独占属于该发行版）、内核须为 stock WSL2、Node 须过保守下限，回报经 schema 校验且不泄露 stderr 或宿主路径；这是开发证据而非 Bridge 部署或生产验收，capability 门禁依旧关闭。

有效身份须区分 B、C 发行版与可选 Linux 用户；POSIX 缺省保留旧摘要。切换停止新准入并退役旧代次；不迁移 SSH 配置、密钥或 known_hosts；登记记录保留，新上下文不得使用旧授权。后端选择的权威必须与 owner/follower 看到的 manifest 摘要绑定，不以本地 UI 状态替代。

### 准入与撤权（最终规则）

`ready` 只由单一代次的证据链产生：有效发起端身份、当前代次 runtime、受保护 sidecar revision/choice、受保护 personal 文件身份/digest 与 remote-2/v1 epoch 必须同属一代。owner 只有在该链出现后才打开远端授权域，grant 文件存在不是授权证明；owner 的 snapshot/admission/commit 边界与 follower 使用 admission 前都复读受保护事实，任一失败 fail closed。B 与 C 的证据互不借用，不自动回退、不迁移、不重放；切换和失联撤销旧运行时，不确定提交为 `unknown` 且不得回放或回滚已确认效果；相同摘要的 ABA 不继承权限。WSL 直接接入还要求确切发行版/用户、受信 pin、当前进程 release/nonce/digest ACK、live slot、configure token 与接线后复读一致；客户端提交的 pin 或“已部署”事实一律不接受。每个 hello 后的请求仍对受保护事实、epoch、role 与当前发起端代次复核。

W2 已实现 Win32 remote-2 命名管道端点命名，以及发起端身份的控制面接缝。Host 解析的有效身份作为 `RemoteLiveConfig.initiator` 输入，不由 manifest 文件、设置界面或 transport 决定。配置加载、操作前刷新与 owner hello 都用同一身份投影 personal manifest；缓存同时核对路径、受保护存储字节身份与发起端身份。顶层 `personalInitiator` 使空清单也进入同一摘要；环境内的 `personalIdentity.initiator` 必须与之匹配，并继续进入环境和绑定摘要。非 personal 清单不得带入该事实。未传身份时两个字段均缺席，POSIX 清单与摘要不变。个人配置保存前的语义校验与保存后的 manifest 同样使用 Host 捕获的有效身份；该身份不写入连接或绑定文件。写入租约内若本机 Host 已更换有效发起端，旧请求不得提交。此项不替代运行时退役与跨 Host 切换门禁。显式身份变化使用 Registry 既有的串行关闭／重开路径，不宣称完成 Windows 上的切换、运行时代次或 ACK 验收。Windows 配置与刷新门禁仍关闭，生产设置与运行时未接线。Windows 开发基础已在 x64 NTFS 上验证由已钉扎目录句柄相对打开、独占暂存同句柄回读及不替换发布；它还未接入 Windows SSH 配置与传输，不意味着 ACL、端到端传输、ARM64 或任何 Windows capability 已验收。同一基础上又在 x64 NTFS 验证了创建时即挂受保护所有者 DACL 的原生原语：新暂存与私有目录在内核对象创建瞬间获得仅所有者的 ACL，活句柄复核确认所有者与 DACL 边界（重开时可信 SYSTEM／Administrators），继承 DACL 的目录与含 Everyone 读授权的对象一律拒绝；它仍只是开发者侧原语，不等于 ACL 产品集成、模式迁移、安装、ARM64 或整体验收门已通过。Windows 个人配置现已在该原语上按平台分流接入：两个分裂存储只在受保护所有者目录内经句柄读写，首建不替换、既有修订仅在受检私有仓库内受保护替换，ACL 放宽会使既有投影失效而非被复用；这不改变 capability、凭据库、传输或 POSIX 存储的既有语义，Windows 门禁依旧关闭。remote_copy 的本地两侧现也在同一原语上按平台分流：本地 source 经钉扎父目录的句柄源（`assertAt` 与状态恒等做稳定复核），本地 destination 经所有者保护暂存与句柄不替换发布，发布前重准入在 win32 追加 protected 边界复核，被外部改名搬移的暂存对象拒绝按其旧名发布或标记删除；这是注入 fake SFTP/Registry 的单元级证据而非真实工具或后端实测，两端生产门禁依旧关闭，不意味着传输生产接线、Settings、ARM64 或任何 Windows capability 已验收。运行时管理器的发起端代次基础也已落地：构造器绑定的后端 factory 不可在新身份下复用，`personalInitiator` 信封与已绑定身份不一致的 `rebind` 会永久退役该实例（停止新准入、清理既有代次、A→B→A 不复活），显式缺省仍只是临时不可用；这是管理器代次合同，不构成 Bridge ACK、live owner/follower 协议或选择持久化。发起端选择偏好的受保护持久化随后落地：`loadWindowsInitiatorSelection`/`saveWindowsInitiatorSelection` 把"被请求的偏好"写入个人配置旁同一受保护目录的 `.initiator.json` 边车，缺席即显式未置（无回退）、CAS 经命名内核租约拒并发写入、schema 拒绝发行版名前导 `-` 与 guest `user` 字段、首存仅在已存在直接父级内初始化受保护父目录；它只持久化偏好——不是有效身份、不绑定旧授权、不打开 capability，产品选择生效与多 Host 代次仍未接线。


## 备选方案

本 ADR 未单列备选方案；拒绝理由与边界见“决策”与“后果”。

## 后果

- 共同准入面已实现，发布仍由后端证据链与默认关闭的开关约束；未 wired 的后端或运行时证据不足时 fail closed，不自动改拨后端或发行版、不重放 mutation。阶段判定与逐项验收见[开发计划](../plans/active/2026-11-25-windows-ssh-initiator.md)与[实现附录](../reference/adr-0056-implementation.md)。

### Windows 远端 Files（合并 v0.1.25 后）


合并 v0.1.25 的远端 Files 合同后，Windows 发起端的边界如下，仍只是当前实现边界而不是 live/release 验收声明：

- B（Windows OpenSSH）复用 `SshEnvironmentManager.openFilesSftp` 的 owned SFTP 通道；它仍由固定 System32 OpenSSH argv/子进程启动，只提供路径解析、lstat、受限目录列举、只读打开、fstat、受限读取与关闭等只读操作，并要求环境 digest 复核。
- C（WSL Bridge）在私有 Bridge 上提供可选 Files capability；Host 只在绑定显式声明稳定路径 Files 能力后做小型 capability 探测。可用时，每个 Files 端点使用独立的随机 RPC token 和独立 guest owned SFTP 通道，绝不复用 `remote_copy` 的写能力 token，也不新增任意命令或本地文件系统 RPC。目录、预览与下载沿用 v0.1.25 的同一 byte/entries/concurrency/deadline 预算。
- 旧 Bridge 仍可继续通过既有 W4 工具能力门禁并运行已支持工具，但不会声称或准入远端 Files；要提供 Files 必须显式部署并信任新的 Bridge 代次。capability 探测失败只关闭 Files，不影响既有 W4 能力。
- managed 凭据的 Files 准入仍使用同一 Registry Link/当前代次证明路径；本项不改变 owner/follower、注册或受保护配置准入策略。
- 该能力仍按绑定默认关闭，必须由用户显式保存 stable-path 断言并在当前后端上重新登记后才可使用。


## 相关文档

[ADR-0030](./ADR-0030-environment-and-root-identity.md)、[ADR-0032](./ADR-0032-upstream-ssh-backend.md)、[ADR-0033](./ADR-0033-remote-command-and-sandbox.md)、[ADR-0049](./ADR-0049-ssh-custody-modes.md)。

- [上游与后端设计附录（W0-A/W2/W3/W4）](../reference/adr-0056-upstream.md)
- [实现与修订附录（W5、Windows 远端 Files、存储初始化、PR #88）](../reference/adr-0056-implementation.md)
