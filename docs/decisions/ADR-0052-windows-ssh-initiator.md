# ADR-0052：原生 Windows Host 的 SSH 发起端

**状态：Proposed（2026-11-25）**。本决定不开放 Windows capability；实机及分阶段验收见[开发计划](../plans/active/2026-11-25-windows-ssh-initiator.md)。

## 背景与决定

原生 Windows Host 需要访问 Linux/macOS SSH 环境。保留 Linux/macOS Host 原有 POSIX 实现及授权格式；Windows 只允许显式配置其一：使用 Windows OpenSSH（B，不依赖 WSL），或使用所选发行版的 WSL Bridge（C，不迁移 Host）。两者独立验证，失败不自动改用另一后端或发行版。Windows 目标与 Helper 不在范围内。

Host 独占 Registry、manifest、短事务准入和本地路径授权；发起端提供受管 SSH 连接、配置、凭据、Helper 及 SFTP。仅 Personal SSH，不证明 OS 级凭据隔离。严格主机验证、账户和 Helper 核验、现有沙箱与 no-replace 不变。WSL 不开额外网络监听，也不继承 ADR-0048 的 broker UID、部署证明或认证语义。

## 上游发包观察（W0-A）

在 `0.2.2-rc.5` 与 `0.2.3-alpha.2` 的八个 npm tarball 上，四个 SSH 包各自的 `src` 树逐字节一致，发布的 `package.json` 依赖和 Cordis 代际并不相同。`@deepseek-ai/dsh` 的 `engines.node` 分别为 `>=24.9.0` 和 `^24.22.3 || >=26.13.1`。只从 Host 锚定的同版本依赖树加载 Provider，保留 Cordis、Provider 类与 RPC 错误对象身份；不要依赖构建输出的 hash 文件名。

- `@deepseek-ai/dsh-ssh` 的 `.` 导出 `SshConnection`；`/protocol` 导出 `SshRpcPeer`、`SSH_PROTOCOL_VERSION = 3`，复用 4 字节 BE 长度前缀 + JSON 严格 schema、request/result/error/cancel 帧；`/schemas` 导出 `helloSchema`、`streamEndpointSchema` 和 `preparedSchema`。`/helper` 是官方入口，不是 Host connection API。
- `dsh-fs-ssh` 注入 `ssh` 与 `sandboxPolicy`；`dsh-subprocess-ssh`、`dsh-sandbox-ssh` 注入 `ssh`。调用面为 `request(method, params, schema, signal?, wait?)`、`connectStream(endpoint, signal?)`；管理器另需要 `ready`、`assertOpen` 和 fiber disposal。`ptcLaunch` 是上游 getter，这三个 provider 不调用它，本计划不添加远端 PTC。
- node-script 启动为已核验 Node + `--disable-sigusr1` + Helper。上游 `hello` 输入 `protocol/workspace/leaseMs/bootstrapPath?`，严格回包包含协议、hash、kind、platform、nodeVersion、executable、root、workspace 与可选 bootstrapHash。上游校验 Helper hash、launch kind 和配对的 bootstrapHash；适配层还须把 workspace 与预期绑定。默认 30s lease、约每 10s 心跳，心跳失败、stdio EOF 或退出须撤销该代次；成功 `close` / 远端 lease 才能得出对应清理结论，不自动重放。
- 流端点只有 POSIX `path` 和 64 位十六进制 `capability`（256 bit）。Helper 用 TLS 1.2、PSK identity `dsh-stream`、`PSK-AES256-GCM-SHA384`；本插件的回退见 [ADR-0051](./ADR-0051-ssh-stream-psk-boringssl-fallback.md)。stream-security 模块没有独立公开导出；把最少的客户端行为锁在精确版本合同，不能转为无认证的转发。

## 实现条件与风险

B 候选：不使用 ControlMaster 的官方 stdio RPC，另开 SSH 会话，以已验证的远端 Node 转发当前 Helper 的 Unix socket；不把 PSK 放进命令行。须实测双向 EOF、资源回收、Node/Electron PSK、Windows Askpass，以及同一 SSH 配置贯穿测试、核验和运行。SFTP hardlink/fsync 由远端 server 宣告；B 只载运现有 SFTP 协议。控制传输适配器现已存在：经注入的官方 `/protocol`、`/schemas` 在专用 System32 `ssh.exe` 子进程上跑 `hello`/`heartbeat`/`close`，argv 显式禁用 multiplex 复用，hello 全字段比对、握手与关闭映射固定错误、有界 dispose 不以子进程 kill 冒充远端清理；已对显式专用 fixture 实测一次通过，但它只是控制端口，不是 Relay 接线、Electron 或生产后端集成。TLS-PSK 流端口适配器随后存在并在同一 fixture 实测一次：`windowsOpenSshRelayArgs` 校验端点路径归属 Helper `root`（PSK 不进 argv、无 TCP 转发），`openWindowsSshStream` 以 `Duplex.from` 桥接 relay 子进程 stdio 并以逐流 `capability` 完成 TLS 1.2 PSK 认证，`connectStream` 有界接入控制会话（≤32 路、dispose 并入关闭）；真实 Windows Node 对官方 Linux Helper 完成 3 路流 65,537 字节半关闭回环。它仍只是传输适配：非 Electron、custody、SFTP 适配或工具实线，SDK 集成缺失。

C 候选：用户显式初始化后，在所选发行版的 Linux 文件系统中部署精确锁定的 Linux Runtime。拒绝直接共享 Windows pnpm 树：包源码相同不代表依赖可跨 OS；lockfile 可见 `dsh-subprocess-local` 含 `node-pty` 原生依赖，另有平台 optional 包及链接布局风险。复用官方 POSIX Runtime，manifest 只在 ACK 后可用，二进制回到 Host 授权的 Windows 文件句柄。Linux 依赖安装与 WSL2 双发行版实际加载/回收仍待验证；不承诺 WSL1 或默认安装系统软件。所选发行版的开发期运行时预检现已可执行：仅对显式命名的发行版做 `wsl --list` 与一次 `--exec` 事实采集，规范化的 Linux 可执行与 home 须落在 ext 系文件系统魔数上（不证明挂载独占属于该发行版）、内核须为 stock WSL2、Node 须过保守下限，回报经 schema 校验且不泄露 stderr 或宿主路径；这是开发证据而非 Bridge 部署或生产验收，capability 门禁依旧关闭。

有效身份须区分 B、C 发行版与可选 Linux 用户；POSIX 缺省保留旧摘要。切换停止新准入并退役旧代次；不迁移 SSH 配置、密钥或 known_hosts；登记记录保留，新上下文不得使用旧授权。后端选择的权威必须与 owner/follower 看到的 manifest 摘要绑定，不以本地 UI 状态替代。

W2 已实现 Win32 remote-2 命名管道端点命名，以及发起端身份的控制面接缝。Host 解析的有效身份作为 `RemoteLiveConfig.initiator` 输入，不由 manifest 文件、设置界面或 transport 决定。配置加载、操作前刷新与 owner hello 都用同一身份投影 personal manifest；缓存同时核对路径、受保护存储字节身份与发起端身份。顶层 `personalInitiator` 使空清单也进入同一摘要；环境内的 `personalIdentity.initiator` 必须与之匹配，并继续进入环境和绑定摘要。非 personal 清单不得带入该事实。未传身份时两个字段均缺席，POSIX 清单与摘要不变。个人配置保存前的语义校验与保存后的 manifest 同样使用 Host 捕获的有效身份；该身份不写入连接或绑定文件。写入租约内若本机 Host 已更换有效发起端，旧请求不得提交。此项不替代运行时退役与跨 Host 切换门禁。显式身份变化使用 Registry 既有的串行关闭／重开路径，不宣称完成 Windows 上的切换、运行时代次或 ACK 验收。Windows 配置与刷新门禁仍关闭，生产设置与运行时未接线。Windows 开发基础已在 x64 NTFS 上验证由已钉扎目录句柄相对打开、独占暂存同句柄回读及不替换发布；它还未接入 Windows SSH 配置与传输，不意味着 ACL、端到端传输、ARM64 或任何 Windows capability 已验收。同一基础上又在 x64 NTFS 验证了创建时即挂受保护所有者 DACL 的原生原语：新暂存与私有目录在内核对象创建瞬间获得仅所有者的 ACL，活句柄复核确认所有者与 DACL 边界（重开时可信 SYSTEM／Administrators），继承 DACL 的目录与含 Everyone 读授权的对象一律拒绝；它仍只是开发者侧原语，不等于 ACL 产品集成、模式迁移、安装、ARM64 或整体验收门已通过。Windows 个人配置现已在该原语上按平台分流接入：两个分裂存储只在受保护所有者目录内经句柄读写，首建不替换、既有修订仅在受检私有仓库内受保护替换，ACL 放宽会使既有投影失效而非被复用；这不改变 capability、凭据库、传输或 POSIX 存储的既有语义，Windows 门禁依旧关闭。remote_copy 的本地两侧现也在同一原语上按平台分流：本地 source 经钉扎父目录的句柄源（`assertAt` 与状态恒等做稳定复核），本地 destination 经所有者保护暂存与句柄不替换发布，发布前重准入在 win32 追加 protected 边界复核，被外部改名搬移的暂存对象拒绝按其旧名发布或标记删除；这是注入 fake SFTP/Registry 的单元级证据而非真实工具或后端实测，两端生产门禁依旧关闭，不意味着传输生产接线、Settings、ARM64 或任何 Windows capability 已验收。运行时管理器的发起端代次基础也已落地：构造器绑定的后端 factory 不可在新身份下复用，`personalInitiator` 信封与已绑定身份不一致的 `rebind` 会永久退役该实例（停止新准入、清理既有代次、A→B→A 不复活），显式缺省仍只是临时不可用；这是管理器代次合同，不构成 Bridge ACK、live owner/follower 协议或选择持久化。发起端选择偏好的受保护持久化随后落地：`loadWindowsInitiatorSelection`/`saveWindowsInitiatorSelection` 把"被请求的偏好"写入个人配置旁同一受保护目录的 `.initiator.json` 边车，缺席即显式未置（无回退）、CAS 经命名内核租约拒并发写入、schema 拒绝发行版名前导 `-` 与 guest `user` 字段、首存仅在已存在直接父级内初始化受保护父目录；它只持久化偏好——不是有效身份、不绑定旧授权、不打开 capability，产品选择生效与多 Host 代次仍未接线。

### W2 产品解析与 Host 接线

`resolveWindowsInitiator` 把受保护边车解析为有效身份；生效矩阵（canonical，其余文档引用本表）：

| 输入或观测 | 结果 |
| --- | --- |
| 受保护父级内边车缺席或显式 `null` | `unset`：无身份、无 manifest/digest；Host 状态 `windows-initiator-unset` |
| 边车 schema 畸形 | `invalid-manifest`，不发布 |
| 边车 ACL 放宽或受保护父级缺失 | `manifest-untrusted`：拒绝而非创建父级 |
| 读取竞争或读取期间变更 | `personal-config-conflict`；其余读取失败 `manifest-unreadable` |
| WSL 枚举失败或启动器不可用 | `wsl-probe-unavailable`：只做只读精确清单 |
| 所选发行版不在精确清单 | `wsl-distribution-unavailable`：从不执行 `--exec` |
| 所选发行版的探针子进程失败 | `wsl-runtime-probe-failed` |
| 探针回报非法 | `wsl-runtime-invalid` |
| 内核/Node 不支持 | `wsl-runtime-incompatible` |
| 探针后边车复读漂移（含同值 CAS ABA） | `personal-config-conflict`：被取代的探针不发布 |
| 有效身份下个人配置投影失败 | 清场无身份/digest：ManifestError 代码＋固定理由 `the protected personal SSH config could not be projected` |
| 已验证的 `windows-openssh` 选择 | 冻结身份＋manifest/digest 发布；`platform-deferred`/`windows-initiator-runtime-wired` |
| 已验证但无 pin 的 WSL 选择 | 无 manifest/digest；`platform-deferred`/`windows-initiator-runtime-unavailable` |
| 有 pin 且 ACK/复读一致的 WSL 选择 | manifest/digest 与 wired runtime 发布；`platform-deferred`/`windows-initiator-runtime-wired` |

有效身份只有两种：`windows-openssh` 是仅元数据的后端选择——不启动、不校验任何 SSH 可执行；`wsl`{distribution,user} 携带实测的发行版与 Linux 用户。探针只联系显式命名的发行版，无默认、无回退，拒绝不含 stderr 或宿主路径。`remoteEnvironments.wslRuntimePaths` 为受信行的按发行版精确键覆盖（缺省候选 `/usr/bin/node`/`/usr/bin/ssh`），仅 Host profile 可配、不入边车、不读个人 SSH 凭据；`remoteEnvironments.personalPath` 要求已存在的受保护 NTFS 父级——默认路径照常支持但同样要求受保护父级，profile 可换用专用私有目录，不做策略修复、迁移或 profile 改写。

Host 生命周期：按 configure 令牌串行解析（`refreshWindowsPersonal`），configure/废弃使在飞解析失效；首读观察先按 revision/后端/发行版比较，新代次立即以 `windows-initiator-resolving` 清场——退役的是身份引用绑定，不是投影。发布的有效身份是冻结引用对象，`remoteManifestDigest` 只是 manifest 内容摘要：`A→B→A` 的同字节同身份可得到相同 digest，而内容摘要一致不等于准入代次——revision 换绑产生新本地代次，旧引用与旧失效记录永不复用授权。

全部已启用解析结果保持 `platform-deferred`；成功的 B 投影携带 `windows-initiator-runtime-wired` 及固定理由 `the Windows OpenSSH runtime is wired; Windows SSH admission remains deferred`。无 pin 的 WSL 投影无 manifest/digest 并携带 `windows-initiator-runtime-unavailable`；有 pin 且 Bridge ACK、configure token、受保护边车 revision/choice 与个人文件 identity/digest 复读均一致的 WSL 投影携带 `windows-initiator-runtime-wired` 及固定理由 `the WSL Bridge runtime is wired; Windows SSH admission remains deferred`，但准入仍关闭。`openOwner`/`connectFollower`/`digestForHello` 在 win32 直接缺席——生产门禁路径没有 Windows remote-2 hello（POSIX hello 不变；既有按身份投影同一摘要输入不变，不声称 Windows remote-2 握手或共享认证）。v1 命名管道不受影响；follower 各自独立重读并按相同事实收敛，刷新前只能是陈旧诊断、不做准入。直接个人管理（`requirePersonal`）在 win32 一律 `remote-personal-unavailable`。

运行时代次绑定构造时捕获的身份引用：`bindSshInitiatorRebind` 在同引用内做 manifest 换绑，引用漂移即 `retireInitiator` 永久退役、不复活；POSIX 工厂严格无身份。执行中的 `remote_bash` 在通知的引用变化瞬间即终止（即使重准入仍在飞；无 ACK 报 `unknown`，不重放），`remote_copy` 在既有 owned-session abort、发布前重准入与代次复核外，还在入口冻结 Registry initiator 引用：引用漂移（包括同值 ABA）撤销该次复制的准入与后续普通 I/O，三个发布分支在提交前无间隔复核；已开始 hardlink 的 ACK 不确定仍报 `unknown`、绝不重放，已 committed 的效果不回滚，本地精确暂存仍按原所有权清理。


### W3-B：Windows OpenSSH 后端接线边界

B 后端现在有 `windows-openssh-runtime` 工厂：它只在 `kind === 'windows-openssh'` 且 `process.platform === 'win32'` 的 Host 工具接线中使用，构造单个 personal-custody `SshEnvironmentManager`；WSL 不复用该 B factory，受信 pin/ACK wired 时由 control plane 私有持有 `createWslInitiator` runtime 并经 Registry getter 暴露，POSIX factory 仍只服务未带 Windows 身份的非 Windows Host。运行时捕获 Registry 当时的身份引用并经 `bindSshInitiatorRebind` 同步退役；引用移动后即使下一代尚未 ready，也不会继续用旧运行时服务。该项只是后端与 Host 刷新接线，不开放 Windows remote-2 admission、产品个人端点或 Settings 选择界面。

同一 argv 源头是 `windowsOpenSshSessionArgs(alias, config?, flags?)`：mode flag（`-G`/`-s`）永远在 alias 前，远端命令或 `sftp` 子系统名在 alias 后；`-G` 主机核验、Helper entry 核验、连接测试、安装、控制会话、stream relay 与 SFTP 都不得另造一套选项。B 不引入 Windows Askpass、密码引导或自动 keyscan：所有 OpenSSH 子进程强制 `BatchMode=yes`、`PasswordAuthentication=no`、`KbdInteractiveAuthentication=no`、`KnownHostsCommand=none`、`VerifyHostKeyDNS=no`、`PermitLocalCommand=no`、`RemoteCommand=none`，并显式禁用 forwarding/multiplex；子进程环境强制 `SSH_ASKPASS_REQUIRE=never`，在 win32 按大小写不敏感移除继承的 `SSH_ASKPASS`、`DISPLAY` 与 `DSH_SSH_SECRET_FILE`，同时保留 agent 环境、用户 `IdentityFile` 与 `Include` 语义。生产进程只用 System32 绝对路径 `ssh.exe`/`ssh-keygen.exe`，无 shell、`windowsHide`、stdin error 有监听，非零退出永远失败；注入 start/config 仅是测试缝，Host 生产调用不携带 fixture identity 选项。

精确 artifact 合同集中在 `loadHostSshProtocol`/`requireHostSshArtifact`：两者只从 capability gate 记录的 `@deepseek-ai/dsh-ssh` root 经 `createRequire` 解析 `/protocol`、`/schemas` 与 `lib/helper.js`，realpath 必须留在该 root 内，包 `name/version` 必须等于 gate 的精确支持 release；没有 PATH、插件私有副本或隐式 fallback。B 在远端启动前先要求记录的 `lib/helper.js` sha256 与 Host artifact 完全相同，随后仍执行既有 entry/tree 核验；安装使用同一 Host artifact 与精确 npm release，成功才记录 protocol 3。错误 digest 是 `helper-hash-mismatch`，绝不启动远端 Helper。

控制、stream、SFTP 的清理语义保持分离：ControlMaster 显式关闭，控制会话和每个 relay 都是独立子进程；stdio EOF、非请求退出、心跳失败或 helper 无 close ACK 都按该 Helper 代次丢失处理，成功 ACK 才表示已确认远端 close，本地 kill 永远不冒充远端清理。relay 端点在 spawn 前验证路径和 capability，TLS-PSK 认证或非零 relay 退出属于同一 Helper 代次丢失；调用方取消、合法 half-close 或有意的本地 teardown 不算丢失。`SftpClient.fromChild` 复用同一 packet state machine 接入 Windows 子进程；SFTP loss 只撤销该 SFTP channel，不撤销 Helper 或兄弟 SFTP。POSIX `SftpClient.connect` argv 与行为保持原样。

| 面 | 上游 POSIX ControlMaster 后端 | B Windows OpenSSH 后端 |
| --- | --- | --- |
| 认证与本地凭据 | 部署者提供 OpenSSH alias/config；上游 `ssh` 强制 BatchMode、strict host key、禁 agent forwarding，但按 PATH 查 `ssh` 并继承 POSIX 进程环境 | 同一 alias/config 语义；System32 绝对 `ssh.exe`/`ssh-keygen.exe`，另外强制禁 password/kbd-interactive、`SSH_ASKPASS_REQUIRE=never` 并移除继承 Askpass/display/secret-file，保留 agent 与 IdentityFile/Include |
| 控制通道 | 一个 `ssh -M -S <temporary-master>` ControlMaster 子进程承载 Helper stdio RPC | 一个直接 `ssh` Helper 子进程承载同一 stdio RPC；`ControlMaster=no`、`ControlPath=none`，无 master socket |
| 请求与握手 | protocol v3 `hello` 后按 lease heartbeat；校验 helper hash、launch kind、bootstrap hash；请求有 deadline，取消不重放模糊 mutation | 同一 protocol v3/hello/heartbeat/request 帧与 lease；另外逐字段校验 executable/workspace/platform，仍不重放模糊 mutation |
| stream 建立 | 经 master `ssh -S … -O forward -L local:remote` 添加转发，连接本地 Unix socket 后进行同一 capability TLS-PSK 认证；master 故障共享影响所有转发 | 每个 stream 一个独立 relay `ssh` 子进程，用 stdio 桥接远端 Unix socket 后进行同一 TLS-PSK 认证；端点/capability 在 spawn 前拒绝，relay 非零退出或认证失败撤销所属 Helper 代次 |
| EOF/half-close/故障范围 | upstream 连接失败会销毁已跟踪 socket；stream close 后 best-effort cancel forwarding；调用方取消不代表远端效果撤销 | 合法 EOF/half-close、调用方取消与有意 teardown 不报丢失；stdio EOF、控制子进程退出、心跳失败、relay/TLS 意外失败只撤销对应 Helper 代次，不撤销兄弟 SFTP |
| SFTP | 独立 `ssh -s <alias> sftp` 子进程，显式 `ControlMaster=no`，不经过 master | 独立 System32 `ssh -s <alias> sftp` 子进程，同样 `ControlMaster=no`；复用同一 packet state machine，loss 只撤销该 SFTP channel |
| 重试 | 连接不重连；已开始 mutation ACK 不确定时不重放 | 相同：无自动重连、无 mutation replay；uncertain outcome 只能走 reconciliation |
| 清理确认 | upstream 请求 `close` 后本地 teardown，但 API 不把 ACK 缺失分类给调用方；远端 lease 是 helper 独立兜底 | 只有 `close` ACK 是已确认远端 close；无 ACK/本地 kill/pipe teardown 均为 cleanup unknown，不冒充远端清理；远端 lease 仍是同一 helper 独立兜底 |

本机 x64 Windows OpenSSH 的离线 `ssh -G localhost` 冒烟已确认该组选项被接受（退出 0、无 stderr）；其 `-G` 输出不打印 `knownhostscommand`/`remotecommand` 行，`verifyhostkeydns` 打印为 `false`，因此解析器只拒绝显式解析出的危险值，而把强制性留给每个子进程 argv。Windows `-G` known_hosts 路径不猜测空白分词：完整匹配受管路径或观察到的默认字段才能拆分；单个无空白显式路径照常支持，含空白的多义列表拒绝而非猜测。`__PROGRAMDATA__`、`~/` 与 `%d` 只做确定性展开，同一 Windows 路径 canonical 后去重；展开后必须是真正盘符绝对路径（如 `C:\` 或 `C:/`），根相对路径、UNC、控制字符、未展开 `%`/`${` 残片以及驱动器冒号后的 alternate-data-stream 拼写均在读取文件或调用 `ssh-keygen -F` 前拒绝。非默认字段只接受单个无空白显式路径或完整拼写的 `none`；`none` 表示无文件，POSIX `/dev/null` 不在 Windows 被静默丢弃，而是按非盘符路径拒绝。非默认的已配置 known_hosts 源不可读时拒绝核验，避免静默改用另一来源接受主机钥。strict B 核验还有意要求 returned known_hosts 行直接标识服务器 host key：`@cert-authority` 等 `@` marker 只认证 CA，不等价于该服务器的直接密钥，因此在任何 `ssh-keygen -lf` fingerprint 输入前以固定 `host-identity-unverifiable` 拒绝；普通直接 host key 行不受影响。`KnownHostsCommand`/DNS 永远不能绕过 fingerprint；每个子进程仍由 OpenSSH strict host-key checking 自己执行。

## 相关

[ADR-0030](./ADR-0030-environment-and-root-identity.md)、[ADR-0032](./ADR-0032-upstream-ssh-backend.md)、[ADR-0033](./ADR-0033-remote-command-and-sandbox.md)、[ADR-0049](./ADR-0049-ssh-custody-modes.md)。

W3-C slice 2 边界：stdio WSL Bridge 是专用子进程传输，不是 broker、listener 或准入机构。无 pin 的 WSL 投影不发布 manifest/digest 并保持 `windows-initiator-runtime-unavailable`；只有受信 pin、Bridge ACK、configure token 与两项受保护复读均一致时才发布 `windows-initiator-runtime-wired`，而且状态仍为 `platform-deferred`。显式双发行版 fixture live PASS 只覆盖该隔离共享 VM 环境内的 ACK/runtime/tools 与故障损失语义；不构成生产 admission、Windows remote-2、独立 Linux host、Electron、发行版迁移/重连、远端 cleanup 或 capability 验收。

### W3-C：关闭确认、恢复与代次保留

`wsl-bridge-close-local-acknowledged` 只表示有界本地 Linux runtime 关闭流程收到了 schema-valid `{closed:true}` ACK：该流程最多等待 2.5 秒做 best-effort drain，Host 侧总上界最多 3 秒；它不是每一项 cleanup 都已完成的证明。未收到该 ACK（包括 malformed ACK、close 失败或 transport loss）只产生 `wsl-bridge-close-local-unknown`。两种诊断都不泄露凭据、argv、进程列表或宿主路径。

Bridge loss 使精确 slot 及其全部 handles 失效，并清除 plane 的 runtime/identity/manifest/digest 投影；系统不自动 replay、reconnect 或重放 mutation。处于 `platform-deferred` 时，工具准入直接拒绝且不先执行 refresh/restart；plane 恢复只能由显式 refresh 触发并取得 fresh slot。standalone runtime 的显式 `rebind` 可以创建新 slot；已退役 runtime 永久 ineligible。既有显式 diagnostic `remoteList` refresh 以及 Registry/Host configure policy 不变；本节不声称每一个可能代码路径都永远不会发起 refresh。

远端 Helper 仍有独立的默认 30 秒 lease 与约 10 秒 heartbeat；stdio EOF 可能更早关闭它。fixture 观测只证明被跟踪的精确 `PID:starttick` 实例已退出，不证明触发因果、后代进程清理或远端效果 rollback；没有远端确认时 cleanup 仍为 unknown。

部署决策是无限期原地保留旧 immutable generations：`initialize-wsl-bridge` 只分配新树，不提供自动 GC、容量上限或内建 remove action；磁盘压力必须 fail closed，不得自动删除。out-of-band removal 只能在操作者确认没有任何 config/Host pin 且没有 live runtime 引用该 generation 后进行；当前没有自动化证明该前置条件，本范围也未执行删除。W3-C live 证据记录于[交付报告的收尾核对](../plans/active/2026-11-25-windows-ssh-initiator-report.md#w3-c-收尾核对基准-4306e46)。

### W4 scope 1 修订：Windows remote-2 认证传输（不含生产准入）

在 win32 且 Personal SSH 已启用时，持有同一 v1 Registry lease 的 owner 现在在既有 `storeIdentity(...).remoteEndpoint` 上打开第二个 remote-2 listener。传输复用同一 remote-2 wire、store 校验、内核 token peer 校验、v1 epoch、pending/peer 上限与超时；不新增 endpoint，也不修改 native transport。listener 的 `manifestDigest` 回调与 follower/owner 的 v1 归属回调都是 live check：lease、active epoch 或 follower v1 代次移动后，旧回调结果不得继续认证或采纳 channel。

Windows 特有的认证事实是受保护个人配置的投影而不是一份静态 digest：每次 hello 都重读 initiator sidecar 的 revision/choice，并在读取 personal manifest 前后各证明一次；只有投影仍为 `windows-initiator-runtime-wired`、digest 与当前 snapshot 相同、WSL 运行时（如适用）仍属于当前 slot 时才回答 digest。投影移动（包括 follower 未观察到的同 digest ABA 换绑）立即退役 follower client 并断开 owner 已接入 peers；因此相同 digest 只表示字节相同，不表示旧代次仍可继续说话。

本修订只交付传输认证边界：Windows 不打开 remote grant domain，remote-2 上每个非 `hello` RPC 都固定拒绝 `remote-unavailable`，`hello` 成功不表示 tool、personal management、admission 或 capability ready；公开 Registry 门禁仍要求 `ready`，而 Windows 投影保持 `platform-deferred`。POSIX wire、domain、authority 行为不变。生产 admission、scope 2 remote grant domain、Settings/Electron 与发布门禁不因本修订打开。前述 W2/W3 中“remote-2 缺席”的句子是相应历史阶段的边界记录，以本段为当前传输设计。

### W4 生产准入的后续条件

以下是继续实现和验收的条件，不是当前开启的行为。`classifySshCapability` 的精确 Host 版本、四个 SSH 包的版本与安装身份是宿主前提，不是有效发起端或准入证明。仅允许显式开启的 Windows Personal 模式；不接受客户端提供有效身份、运行时路径、pin、摘要或 `ready`，也不从另一后端借用证据。未实现或未证实的 Windows 分支继续 `platform-deferred`；无选择、解析中、受保护文件不可信、运行时不可用或丢失分别保留当前拒绝诊断。`windows-initiator-runtime-wired` 仍只是投影，不能替换 `ready`。

| 边界 | 开放前必须证明 |
| --- | --- |
| B：Windows OpenSSH | 显式选择 `windows-openssh` 后，生产组合成功构造并绑定该代的原生运行时；Host 精确 artifact 与固定 System32 命令核验通过；边车 revision/choice 与受保护个人文件身份/digest 在接线后复读一致。B 没有 Bridge ACK，不得用 C 的 ACK 补证。实际连接还须按原条件核验账户、严格 host key、Helper 与 TLS-PSK。 |
| C：WSL Bridge | 仅探测选中的确切 WSL2 发行版及 Linux 用户，使用受信 profile 给出的该发行版部署 pin。当前进程对同一 manifest 的 release/nonce/digest ACK 成功，slot 仍可用，configure token、边车 revision/choice 和受保护个人文件身份/digest 复读均一致。两 Host 不得仅凭同一 digest 推断其 Bridge 部署配置相同；须另外验证 Owner/Follower 当前部署一致。丢失或不一致拒绝；不改拨其他发行版、不回退到 B、不重放。 |
| 共同认证及准入 | owner 在当前 v1 lease/epoch 下打开远端授权域，follower 以当前 v1 代次认证 remote-2；成功 hello 后每条请求仍需对受保护事实、epoch、role 和当前发起端代次复核，且在 owner 的排序准入／提交边界及 follower 用结果前再次校验。相同摘要的 ABA 不继承权限。切换和失联撤销旧运行时；不确定的提交为 `unknown`，不得重放或回滚已确认效果。 |

`requirePersonal` **继续在 Windows 拒绝**。旧入口调 POSIX alias、凭据、配置输出与 SSH 管理路径，不能仅因为 B 或 C 可执行工具就开放。后续 Settings 发起端选择应是独立的、Host 授权的 scoped API，只允许经受保护的 selection store 做 CAS；选择操作不调用旧管理入口，并不能授予工具权限。解绑、删除和重绑等产品管理动作，需要对应 Windows 安全文件写入和后端管理边界的独立验收，不能通过解除旧入口的全局拒绝实现。

### W4 生产准入开放修订（阶段 A）

本次修订把上一节“后续条件”中的共同准入面落成实现，但不改变其证据标准，也不做发布裁量。Windows Personal 模式仍只接受受保护 sidecar 的显式选择；`requirePersonal` 继续在 win32 拒绝；POSIX 的 wire、manifest/digest、存储域和工具行为不变。

开放的共同判定是：有效发起端 identity、当前代次 runtime、受保护 sidecar revision/choice、受保护 personal 文件身份/digest 和 remote-2/v1 epoch 必须同时属于同一代。`windows-initiator-runtime-wired` 不再只是终态投影：owner 侧只有在该证据链出现后才开始打开 remote grant domain，打开完成后才 `ready`；follower 侧只有 remote-2 hello 以当前 digest/epoch 认证成功后才 `ready`。grant domain 文件存在与否不是授权证明；授权只来自 owner 排序边界和当前 `ready` 状态。hello 之后的 owner snapshot/admission/commit 边界及 follower 使用 admission 前都会再次复读受保护事实；任一复读失败均 fail closed，通常表现为 `config-digest-mismatch` 或 `remote-unavailable`。

B 的独立准入证据是：显式 `windows-openssh` 选择、当前代次 `SshEnvironmentManager` 已由 plane 构造并绑定当前 manifest、Host 精确 `dsh-ssh` artifact 可钉扎、固定 System32 OpenSSH 命令集存在，且接线后两项受保护复读一致。B 没有也不假装有 Bridge ACK。C 的独立准入证据仍是：确切 WSL2 发行版/用户、受信 pin、当前进程 release/nonce/digest ACK、live slot、configure token 与接线后两项受保护复读一致。B/C 的证据互不借用；宿主四个 SSH 包与精确版本只是共同前提，不证明任一后端有效。

保留的 `platform-deferred` 形态语义如下：`windows-initiator-unset` 表示无显式选择；`windows-initiator-resolving` 表示解析或 runtime wiring 正在进行；`manifest-untrusted`、`invalid-manifest`、`manifest-unreadable` 与 `personal-config-conflict` 表示受保护存储事实缺失、畸形、不可读或接线期间移动；`windows-initiator-runtime-unavailable` 表示 B/C 各自 runtime 证据不足或已丢失；WSL probe 的既有拒绝码不变。它们都不会自动重拨、回退后端或继承旧代权限；显式 refresh 才可重新解析。`owner-without-remote-protocol` 与 `config-digest-mismatch` 不是降级形态，而是 wired 证据存在后 transport/admission 尚未认证或 owner 所服务代次不同的状态。

Windows active owner 在证据缺失时绝不打开 grant table，并在异步打开前后检查同一 runtime/snapshot；C 的 remote-2 hello 另认证所选 WSL 部署事实摘要（受保护选择 revision、manifest digest、精确 ACKed pin 与探测到的 runtime facts），而不是 guest 进程 nonce。摘要不匹配即拒绝；不借用 B 证据，不改变 POSIX wire，已存储 grant digest 不变。

### W4 Settings 选择面修订（阶段 B）

Windows 发起端选择只通过插件详情页的全局 Settings 入口暴露，不作为项目级 Workspace Folders 状态。界面可呈现并提交三类事实：未选择、`windows-openssh`、以及 Host 受信 `wslRuntimePaths` 中按精确名称登记的 WSL 发行版。受信 runtime path、部署 pin、个人凭据和文件内容一律不进入 Settings 投影；发行版名称不是 runtime 有效性证明。

写入路径是 Settings scoped RPC → `sshInitiatorSelect` 严格 schema → 受保护 `.initiator.json` 边车 CAS → `refreshRemotePersonal()` 重新解析。UI 的切换确认与风险提示是产品必需交互，但不是授权根；真正授权仍只来自 Host/Registry 对受保护事实、digest/epoch 和后端独立证据的判定。界面因此分别显示 stored choice、effective identity 与 backend status，禁止把“已保存”渲染成“已准入”。并发冲突只提示刷新，不静默重试；不可信/不可读选择以稳定 code 呈现，不泄露原始路径或 parser 文本。

该选择面不开放 `requirePersonal`、连接/凭据管理、绑定编辑或工具授权；这些 win32 拒绝保持不变。它也不自动初始化 WSL Bridge、不枚举任意发行版、不补写 profile、不做后端 fallback。C 发行版只有先由受信 Host profile 行精确登记后才出现在选项中；直接 RPC 绕过确认交互也不能绕过受信行过滤、CAS 或准入证据。全部用户可见选择、错误与不可信状态文案纳入八语言字典，CANONICAL key 缺失或复制占位由 locale parity 测试 fail closed。
