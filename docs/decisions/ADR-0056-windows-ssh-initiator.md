# ADR-0056：原生 Windows Host 的 SSH 发起端

**状态：Proposed（2026-11-25；2026-12-05 修订：实现已随 `v0.1.26-beta.1` 以实验性预发布交付，默认关闭、按后端证据链逐代准入，W4/W5 阶段判定不变；2026-12-06 修订：WSL 直接接入（发行版枚举、两级选择与受保护 Bridge 部署记录）已随 `v0.1.26-beta.3` 发版）**。本决定所述的共同准入面已实现，但发布能力仍由后端证据链与默认关闭的开关约束；实机及分阶段验收见[开发计划](../plans/active/2026-11-25-windows-ssh-initiator.md)。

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

同一 argv 源头是 `windowsOpenSshSessionArgs(alias, config?, flags?)`：mode flag（`-G`/`-s`）永远在 alias 前，远端命令或 `sftp` 子系统名在 alias 后；`-G` 主机核验、Helper entry 核验、连接测试、安装、控制会话、stream relay 与 SFTP 都不得另造一套选项。B 的普通核验、连接、Helper、relay 与 SFTP 不引入 Windows Askpass、密码引导或自动 keyscan：这些 OpenSSH 子进程强制 `BatchMode=yes`、`PasswordAuthentication=no`、`KbdInteractiveAuthentication=no`、`KnownHostsCommand=none`、`VerifyHostKeyDNS=no`、`PermitLocalCommand=no`、`RemoteCommand=none`，并显式禁用 forwarding/multiplex；子进程环境强制 `SSH_ASKPASS_REQUIRE=never`，在 win32 按大小写不敏感移除继承的 `SSH_ASKPASS`、`DISPLAY` 与 `DSH_SSH_SECRET_FILE`，同时保留 agent 环境、用户 `IdentityFile` 与 `Include` 语义。唯一 scoped exception 是 3D-B3 的 `sshAccessKeyInstall` 密码 bootstrap：它不走默认 argv，而经 `windowsOpenSshPasswordBootstrapArgs` 固定 `BatchMode=no`、password-only、`NumberOfPasswordPrompts=1`、`IdentityFile=none`、`IdentityAgent=none`，并把保存密码放入一次性受保护 Askpass 文件引用；该例外不开放普通密码登录、默认 key fallback、Helper 或工具准入。生产进程只用 System32 绝对路径 `ssh.exe`/`ssh-keygen.exe`，无 shell、`windowsHide`、stdin error 有监听，非零退出永远失败；注入 start/config 仅是测试缝，Host 生产调用不携带 fixture identity 选项。

精确 artifact 合同集中在 `loadHostSshProtocol`/`requireHostSshArtifact`：两者只从 capability gate 记录的 `@deepseek-ai/dsh-ssh` root 经 `createRequire` 解析 `/protocol`、`/schemas` 与 `lib/helper.js`，realpath 必须留在该 root 内，包 `name/version` 必须等于 gate 的精确支持 release；没有 PATH、插件私有副本或隐式 fallback。B 在远端启动前先要求记录的 `lib/helper.js` sha256 与 Host artifact 完全相同，随后仍执行既有 entry/tree 核验；安装使用同一 Host artifact 与精确 npm release，成功才记录 protocol 3。错误 digest 是 `helper-hash-mismatch`，绝不启动远端 Helper。

控制、stream、SFTP 的清理语义保持分离：ControlMaster 显式关闭，控制会话和每个 relay 都是独立子进程；stdio EOF、非请求退出、心跳失败或 helper 无 close ACK 都按该 Helper 代次丢失处理，成功 ACK 才表示已确认远端 close，本地 kill 永远不冒充远端清理。relay 端点在 spawn 前验证路径和 capability，TLS-PSK 认证或非零 relay 退出属于同一 Helper 代次丢失；调用方取消、合法 half-close 或有意的本地 teardown 不算丢失。`SftpClient.fromChild` 复用同一 packet state machine 接入 Windows 子进程；SFTP loss 只撤销该 SFTP channel，不撤销 Helper 或兄弟 SFTP。POSIX `SftpClient.connect` argv 与行为保持原样。

| 面 | 上游 POSIX ControlMaster 后端 | B Windows OpenSSH 后端 |
| --- | --- | --- |
| 认证与本地凭据 | 部署者提供 OpenSSH alias/config；上游 `ssh` 强制 BatchMode、strict host key、禁 agent forwarding，但按 PATH 查 `ssh` 并继承 POSIX 进程环境 | 同一 alias/config 语义；System32 绝对 `ssh.exe`/`ssh-keygen.exe`，普通运行另外强制禁 password/kbd-interactive、`SSH_ASKPASS_REQUIRE=never` 并移除继承 Askpass/display/secret-file，保留 agent 与 IdentityFile/Include；仅访问钥安装密码 bootstrap 使用固定 password-only argv 与一次性 Askpass，且不改变普通运行认证 |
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

`requirePersonal` **在 W4 边界继续在 Windows 拒绝旧 POSIX 路径**（W5 的逐端点替代设计见本文末节）。旧入口调 POSIX alias、凭据、配置输出与 SSH 管理路径，不能仅因为 B 或 C 可执行工具就开放。W5 的实现必须是独立 win32 dispatcher，并且只允许逐项列明且已实现的 scoped endpoint；未实现端点继续拒绝，不能经解除旧入口的全局拒绝落入 POSIX。后续 Settings 发起端选择应是独立的、Host 授权的 scoped API，只允许经受保护的 selection store 做 CAS；选择操作不调用旧管理入口，并不能授予工具权限。解绑、删除和重绑等产品管理动作，需要对应 Windows 安全文件写入和后端管理边界的独立验收。

### W4 生产准入开放修订（阶段 A）

本次修订把上一节“后续条件”中的共同准入面落成实现，但不改变其证据标准，也不做发布裁量。Windows Personal 模式仍只接受受保护 sidecar 的显式选择；`requirePersonal` 继续在 win32 拒绝旧 POSIX 管理路径；POSIX 的 wire、manifest/digest、存储域和工具行为不变。

开放的共同判定是：有效发起端 identity、当前代次 runtime、受保护 sidecar revision/choice、受保护 personal 文件身份/digest 和 remote-2/v1 epoch 必须同时属于同一代。`windows-initiator-runtime-wired` 不再只是终态投影：owner 侧只有在该证据链出现后才开始打开 remote grant domain，打开完成后才 `ready`；follower 侧只有 remote-2 hello 以当前 digest/epoch 认证成功后才 `ready`。grant domain 文件存在与否不是授权证明；授权只来自 owner 排序边界和当前 `ready` 状态。hello 之后的 owner snapshot/admission/commit 边界及 follower 使用 admission 前都会再次复读受保护事实；任一复读失败均 fail closed，通常表现为 `config-digest-mismatch` 或 `remote-unavailable`。

B 的独立准入证据是：显式 `windows-openssh` 选择、当前代次 `SshEnvironmentManager` 已由 plane 构造并绑定当前 manifest、Host 精确 `dsh-ssh` artifact 可钉扎、固定 System32 OpenSSH 命令集存在，且接线后两项受保护复读一致。B 没有也不假装有 Bridge ACK。C 的独立准入证据仍是：确切 WSL2 发行版/用户、受信 pin、当前进程 release/nonce/digest ACK、live slot、configure token 与接线后两项受保护复读一致。B/C 的证据互不借用；宿主四个 SSH 包与精确版本只是共同前提，不证明任一后端有效。

保留的 `platform-deferred` 形态语义如下：`windows-initiator-unset` 表示无显式选择；`windows-initiator-resolving` 表示解析或 runtime wiring 正在进行；`manifest-untrusted`、`invalid-manifest`、`manifest-unreadable` 与 `personal-config-conflict` 表示受保护存储事实缺失、畸形、不可读或接线期间移动；`windows-initiator-runtime-unavailable` 表示 B/C 各自 runtime 证据不足或已丢失；WSL probe 的既有拒绝码不变。它们都不会自动重拨、回退后端或继承旧代权限；显式 refresh 才可重新解析。`owner-without-remote-protocol` 与 `config-digest-mismatch` 不是降级形态，而是 wired 证据存在后 transport/admission 尚未认证或 owner 所服务代次不同的状态。

Windows active owner 在证据缺失时绝不打开 grant table，并在异步打开前后检查同一 runtime/snapshot；C 的 remote-2 hello 另认证所选 WSL 部署事实摘要（受保护选择 revision、manifest digest、精确 ACKed pin 与探测到的 runtime facts），而不是 guest 进程 nonce。摘要不匹配即拒绝；不借用 B 证据，不改变 POSIX wire，已存储 grant digest 不变。

### W4 Settings 选择面修订（阶段 B）

Windows 发起端选择只通过插件详情页的全局 Settings 入口暴露，不作为项目级 Workspace Folders 状态。界面可呈现并提交三类事实：未选择、`windows-openssh`、以及 Host 受信 `wslRuntimePaths` 中按精确名称登记的 WSL 发行版。受信 runtime path、部署 pin、个人凭据和文件内容一律不进入 Settings 投影；发行版名称不是 runtime 有效性证明。

写入路径是 Settings scoped RPC → `sshInitiatorSelect` 严格 schema → 受保护 `.initiator.json` 边车 CAS → `refreshRemotePersonal()` 重新解析。UI 的切换确认与风险提示是产品必需交互，但不是授权根；真正授权仍只来自 Host/Registry 对受保护事实、digest/epoch 和后端独立证据的判定。界面因此分别显示 stored choice、effective identity 与 backend status，禁止把“已保存”渲染成“已准入”。并发冲突只提示刷新，不静默重试；不可信/不可读选择以稳定 code 呈现，不泄露原始路径或 parser 文本。

该选择面不开放 `requirePersonal`、连接/凭据管理、绑定编辑或工具授权；这些 win32 拒绝保持不变。它也不自动初始化 WSL Bridge、不枚举任意发行版、不补写 profile、不做后端 fallback（枚举与 Host 端 Bridge 初始化由下一节的 WSL 直接接入修订取代）。C 发行版只有先由受信 Host profile 行精确登记后才出现在选项中；直接 RPC 绕过确认交互也不能绕过受信行过滤、CAS 或准入证据。全部用户可见选择、错误与不可信状态文案纳入八语言字典，CANONICAL key 缺失或复制占位由 locale parity 测试 fail closed。

### WSL 直接接入修订（枚举、两级选择与受保护 Bridge 初始化）

本修订改变选择面与部署面，不改变准入证据：`ready` 仍只由后端自己的 wired 证据链产生，`platform-deferred` 仍是未 wired 的前置状态。

1. **只读枚举**。Settings 打开时 Host 执行 `wsl --list --quiet` 并过滤系统发行版（`docker-desktop`、`rancher-desktop`、`podman-machine`），候选 = 已安装用户发行版 ∪ 受信 `wslRuntimePaths` 键。枚举不启动发行版、不执行 `--exec`；失败返回空列表，不影响受信行。枚举不是信任证明，只决定候选。
2. **两级选择**。选择面拆为“后端类型 → 发行版”。WSL 偏好的保存门从“必须在受信行”放宽为“已安装用户发行版 ∪ 受信行”；系统发行版与两集合外的名字仍固定拒绝 `wsl-distribution-untrusted`。“选择”仍只是偏好，解析期探针才判定有效性。
3. **Host 端部署**。新增 Settings scoped `sshInitiatorInitialize`：发行版必须是可选集合成员，`node`/`ssh`/`npm` 必须是绝对 Linux 路径并由 Host 重新校验；`npm` 允许是符号链接（`command -v npm` 的常见形态），bootstrap 在 guest 内先 `realpath` 再按规范文件校验，`node`/`ssh` 使用探针回报的 realpath；Host 经固定 `wsl.exe --distribution … --exec node -e <打包 bootstrap>` 部署包内锁定的运行时，沿用 5 分钟上界与严格 receipt。不接受任意 shell、客户端 argv 或客户端提供的 pin/摘要。
4. **客户端运行时路径的窄豁免**。三个路径只决定“以当前用户身份在所选发行版里执行哪个二进制”，不参与准入裁定；Host 仍以探针、ext4 校验、Node 下限与 `ssh -V` 重新证明。它们不携带身份、pin、摘要或 ready，也不改变“准入不接受客户端事实”。
5. **受保护部署记录**。Host 在 receipt 通过后把 `{id, treeSha256, node, ssh}` 写入个人配置旁的 `personal.json.bridges.json`，沿用所有者 DACL、句柄相对 I/O、reparse point/额外硬链接/ACL 放宽拒绝与命名租约串行。记录只由 Host 生成，客户端不能提交 pin 或“已部署”事实；视图只暴露已部署发行版名。
6. **解析期合并**。有效行 = 部署记录为底（paths + pin），受信行按字段覆盖；受信行声明 `bridge` 时覆盖 pin，缺省时保留部署 pin。记录不可读或不可信按 `manifest-untrusted` 拒绝且不回退默认候选；探针、pin 校验、Bridge ACK、双复读与证据链要求全部不变。
7. **失败语义不变**。部署失败不写记录、保留旧代次；不自动回退到 B、不自动改拨其它发行版、不自动升级或清理旧 Bridge 代次。

### W5 个人 SSH 管理面（阶段 1 设计与当前边界）

W4 的 `requirePersonal` 对旧 POSIX 管理路径的拒绝仍有效；当前逐项实现状态见交付报告的[阶段 3B](../plans/active/2026-11-25-windows-ssh-initiator-report.md#w5-阶段-3bwindows-只读管理族)、[阶段 3C](../plans/active/2026-11-25-windows-ssh-initiator-report.md#w5-阶段-3c环境和绑定管理)与[阶段 3D-A](../plans/active/2026-11-25-windows-ssh-initiator-report.md#w5-阶段-3d-a本机凭据helper-与-b-配置链接)。当前 win32 分支是 `handlePersonalEndpoint` 内的独立 scoped dispatcher：只允许本表已逐项实现的 scoped 端点，其余端点继续固定拒绝；它保留整个非 Windows dispatch 和文件写入路径，不能把旧 handler 的 win32 guard 删掉后调用 POSIX 实现。两个现有 Connection 通道、`personal-contract.ts` 的请求和回答、Host 从活动 Session 推导 primary 的规则及 GUI 都不变。`sshConfigIdentity` 是两个 RPC 共用的内部校验，不新增独立 RPC。关闭开关、非 personal、任一配置路径未配置仍为 `remote-personal-unavailable`，且不得产生 I/O。下表最后一列是**设计对齐度与当前边界**，不是完整测试结果；3D-A 仅作为历史 checkpoint 叙述。

#### 逐端点合同

表中的 `revision` 是非负 CAS 版本；`environmentId` 是 3–63 字符的小写 slug。工作区通道所有项另带非空 `sessionId`，只有三个工作区专用项（目录浏览、绑定保存、解绑）不在全局 Settings 通道。除状态、别名、扫描、测试和目录浏览外，其余 RPC 返回新的状态视图。运行时校验与大小上限以 schema 为准；表列出会改变行为的错误，不把底层 OS/子进程错误当作稳定 wire code。

| 入口／输入 | POSIX 基准：副作用、错误、幂等及身份 | Windows 设计与对齐度 |
| --- | --- | --- |
| `sshState`：空对象 | 读取个人配置、当前 primary 的绑定、凭据元数据、Include 状态；打开凭据 store 时可初始化私有目录；不增 revision、不改身份，不返回密码、私钥或内部 `identityId`/`bindingId`。 | 受保护 NTFS 快照；`linked` 查当前有效后端；无可用后端时仍给本机管理视图，`linked: false`，不借用另一后端结果。机制差异语义对齐。 |
| `sshConfigAliases`：空对象 | 用户配置中的字面 `Host` 名称去重排序，跳过通配/否定，不递归展开 Include；文件缺失或不可读返回空列表。无网络、无配置提交。 | B 读 Win32 OpenSSH 的实际用户 config，C 读所选 Linux 用户 config；共用行解析，不以 Windows home 代替 C。机制差异语义对齐。 |
| `sshConfigIdentity`：内部 `alias`、托管 known_hosts 路径 | `ssh -G` 得到 hostname/port/user，用户及全局 known_hosts 合计须有唯一指纹，否则 `host-identity-unverifiable`；保存/Helper/浏览另区分账户和主机钥漂移。只读、不改变身份。 | B 沿用 W3 同源 argv、已展开路径和唯一直属 host key 规则；C 在所选 guest 内解析并核验；用同一 resolver 做扫描、保存与后续连接。B 继续拒绝歧义 Windows 路径与 CA marker，不降低 W3 约束。论证过的差异。 |
| `sshListDirectories`：环境、可选 path（≤4096） | 拒绝非绝对 POSIX 路径或 NUL（`remote-path-listing-failed`）；未指定从登录目录起步。已保存 alias 回验后开 SFTP，`realpath`+`readdir`，只返回 canonical path、parent、排序后的最多 500 个子目录；不存在环境为 `environment-not-found`。不需要传输能力声明或已登记 Root；托管环境不必先 Link。 | B 固定 System32 的 SFTP，C 私有 Bridge 的定向只读请求；复用目录过滤、排序、15 秒有界关闭，不授予注册／复制能力。机制差异语义对齐。 |
| `sshCredentialGenerate`：label | `ssh-keygen` 生成空口令 ed25519、`dsh-<id>` 注释、公钥和指纹；新 ID，非幂等；凭据 lease 竞争为 `credential-store-busy`，不改个人 revision。 | 3D-A 已落地：System32 `ssh-keygen` 在已保护暂存中生成，公钥/指纹才进入元数据；它是本机凭据保管操作，不要求有效后端在线。机制差异语义对齐。 |
| `sshCredentialImport`：label、私钥（≤32768）、可选口令（≤1024） | 校验并派生公钥，有口令则经 Askpass 去除口令；拒绝为 `credential-import-failed`。写新 ID，失败不发布记录，不改个人 revision。 | 3D-A 的历史边界只落地未加密私钥导入；3D-B1 当前仅补加密私钥导入：固定 System32 keygen 先经包内固定哈希校验的一次性 Askpass 在受保护暂存上去除口令，再用无 Askpass `-y` 验证并派生公钥，私钥只在受保护凭据根发布，不要求有效后端在线。错误口令、缺失/篡改构件或过期权限只暴露固定失败；这仍不是访问钥安装或密码引导。 |
| `sshCredentialPassword`：label、非空密码（≤4096） | 私有 secret 文件与元数据各一份；新 ID，既不探测 SSH 也不改配置 revision。 | 3D-A 已落地为 NTFS 受保护本机密码保管；不要求有效后端在线。密码不写入 guest 持久存储，也不进入 B 的普通运行环境；它本身不证明可拨号。3D-B3 只允许 1–4096 字节有效 UTF-8、无 NUL/CR/LF 的保存密码在 B `sshAccessKeyInstall` 的一次性 Askpass bootstrap 中使用；普通密码登录、Helper 和工具执行仍不使用它。机制差异语义对齐。 |
| `sshCredentialRemove`：id | 拒绝任何环境引用的原凭据或访问钥（`credential-in-use`）；不存在为 `credential-not-found`；移除本地记录/文件，不编辑远端 `authorized_keys`，不改个人 revision。 | 3D-A 已落地：跨 Host 排序后重读引用并按已证明的文件句柄删除；仍不等同于远端撤销，不要求有效后端在线。机制差异语义对齐。 |
| `sshHostKeyScan`：port、hostname 或 alias | 直连扫描产生候选指纹；alias 只读 `-G` 结果、含已解析对端。最多 64 个 60 秒一次性 token，保存时匹配目标/指纹，alias 再加 alias/user。失败或限额为 `host-key-scan-failed`，过期为 `host-key-token-expired`，错配为 `host-key-mismatch`。扫描不写信任文件。 | 分别走 B/C 固定工具族，目标参数先验证；token 另绑定当前身份引用及受保护选择 revision，不跨切换。机制差异语义对齐；陈旧代次额外拒绝。 |
| `sshEnvironmentSave`：revision、create/update、环境 draft、fingerprint、可选 token | 区分 `environment-id-conflict`、`environment-not-found`、CAS 冲突；变更平台/目标/账户/凭据或主机钥须新 token（`host-key-token-required`）；alias 重核验，托管写确认行。未装 Helper 不接受 exec（`exec-requires-helper`）；只保留兼容的 Helper，访问钥不得移植给新对端。身份相同保留 `identityId`；改变则重新分配。成功增加 revision，即便仅改显示字段。 | 复用语义校验和已保护的 config CAS；首信任与派生文件在同一管理事务下发布，runtime 不能使用未核验输出。Helper 只在已确认平台、目标/账户、凭据种类和主机钥全部相同时保留；扫描 token 绑定受保护选择 revision，选择变化即失效。机制差异语义对齐。 |
| `sshEnvironmentRemove`：revision、环境 | 还有任何 primary 的绑定即 `environment-in-use`；过滤环境并保存，缺失项也沿用 CAS/revision 行为；尽力删除本地访问钥，不编辑远端授权。删除/重建不继承旧身份。 | 不要求远端在线；保护 CAS + 立即退役旧投影，清理本地访问钥不能删除仍被引用的对象。机制差异语义对齐。 |
| `sshEnvironmentTest`：环境 | 批模式执行 uname / Node 探测，返回平台及可选 Node 信息；不存在环境为 `environment-not-found`，SSH 失败走连接诊断；不保存数据。 | 当前 B/C 管理通道，连接前额外证明已保存目标/账户/主机钥，保持连接诊断。机制差异语义对齐；漂移提前拒绝。 |
| `sshHelperInstall`：revision、环境、可选 nodePath | 先验同版 Host 依赖/凭据根/CAS，回验 alias；部署并验证精确版本和构件，才写 Helper 记录。保留 `identityId`。分阶段诊断区分远端可能已改动、已验证但登记未确认及登记成功但重读失败；不是空操作。 | 3D-A 已在当前接线的 B/C 后端落地受限安装：B 使用当前 Host 精确 artifact，C 使用当前已 ACK Bridge 的本地精确 artifact；外部 SSH 不持有管理锁，返回记录必须核验 protocol 3、hash/tree 与规范化路径，随后重新核对 artifact 并经本地受保护 CAS 登记。它只使用环境已有的可用密钥或主机别名，不安装访问钥，也不使仅密码凭据可拨号；成功登记仍不开放 managed 凭据工具准入。机制差异语义对齐。 |
| `sshAccessKeyInstall`：revision、环境 | 仅 managed，且原实现需密码 secret（`credential-kind-mismatch`、`credential-not-found`）；stale revision 在生成/远端改动前拒绝。已有访问钥是空操作；生成 `dsh-<id>`、仅安装自身公钥行，确认同 identity/对端后挂接。仅允许对无关 revision 变化重试本地挂接；失败读回持久事实再精确回滚，不能确认则 `access-key-reconcile-required`。挂接保持 `identityId`，凭据摘要改变。 | 3D-B2/B3 仅 B 的 managed 凭据落地：原始私钥路径不使用密码；原始密码路径只在 `sshAccessKeyInstall` 中经一次性受保护 Askpass 文件引用和固定 password-only argv 登录一次。两种路径都用原始材料、主机钥行和保存目标钉住独立受保护 bootstrap `-F`，禁 fallback/agent/代理/复用并在每次拨号前复核字节/对象状态；远端只按完整 `dsh-<id>` 行经锁和同目录原子发布安装/精确回滚。初始 ACK 不确定、目标/后端漂移或回滚不能证明时固定 `access-key-reconcile-required`，只返回安全 key id，不自动重放远端编辑；无关 revision 漂移只允许一次本地挂接重试。普通密码登录和 managed 工具准入仍关闭；C 只允许经专用 `personal.access-key` Bridge capability 在 guest 内用同一固定编辑器 bootstrap，未开放 C Link。 |
| `sshBindingSave`：revision、绑定 draft | 要 live primary（`panel/bad-request`）、规范绝对 POSIX 路径（`workspace-invalid`）；显式 rootId 已消失为冲突；不带 ID 时按环境+路径更新或分配 ID。只允许新增 local transfer peers。相同 path/actions/transfer 集合不产生 revision 或 `bindingId` 变更；真改动分配新 `bindingId`，不会自动登记。 | 现有保护 config CAS 和相同主根/绑定校验；不拨 SSH，不需要 ready。机制差异语义对齐。 |
| `sshBindingRemove`：revision、环境、rootId | live primary 下只删匹配项；即便没找到仍走 CAS 推进 revision。旧登记不可再准入；相同目录重建也用新 `bindingId`。不触碰远端文件。 | Windows 受保护绑定文件 CAS 与既有撤销契约；不以 session cwd 或客户端路径代替 primary。机制差异语义对齐。 |
| `sshConfigLink`：空对象 | 只在尚无置前 Include 时变更：备份旧文件，插入一行，保留其他内容；POSIX 跟随 dotfile symlink，包括悬空链接。不增个人 revision。 | 3D-A 仅 B 落地：Host 在管理锁内重读受保护配置并生成期望派生文本；Link 以稳定复读证明凭据根内派生 `ssh_config` 与该文本逐字节一致（期望长度上限 8 MiB），并在发布用户配置前复核同一派生对象状态和字节。原配置必须有所有者保护、单链接、非 reparse 且可安全写入；UTF-8 BOM、symlink/reparse、多硬链接或失信 ACL 均拒绝。写入同目录私有备份后只在首行加入 Include，重复无操作；不确定写入不自动恢复。C Link 现只允许专用私有 Bridge 请求投影当前 managed key 目标：wire 只含 store/projection digest、base64 私钥副本与 known_hosts，不含密码、任意路径、命令或 restore；显式 re-Link 轮换精确旧代次，旧/离线 guest 副本不视为撤销。论证过的差异（拒绝含糊的写入归属）。 |

补充：B 的 Helper 收据固定核对当前 Host 工件；C 固定核对打包 Bridge 锁定的 Helper SHA-256，而非 Windows Host 工件。Bridge 启动时也核对该常量，Host 在已验证的当前代次内重新确认 Host 能力与配置 CAS 后方可提交。收据不得自报期望哈希；不变更 Bridge 发布 pin、安装收据格式、旧代次退役或工具的二次核验。

补充：Windows 主机钥扫描令牌由实际 Registry 实例在内存中持有，Workspace Panel 与 SSH Settings 的请求可在同一实例中完成扫描和保存；不得按 Cordis 请求代理、共享存储路径或进程全局状态分配令牌。Registry 替换或另一 Host 不继承令牌；现有 60 秒、64 项上限、一次性消费和身份、选择 revision、路径及保存 CAS 检查不变。

补充：Windows 工具插件只挂载 Registry 已绑定的当前 B/C runtime；每次变动在同一串行队列卸载捕获的旧工具实例，复读当前代次后再挂载 verifier、Files 与工具。旧工具卸载不能处置新代次；runtime 的绑定、同步退役与回收仍由 Registry 负责，准入与 Link 复核不变。

#### Windows 文件、代次与跨 Host 顺序

- Windows Host 是个人配置、绑定与凭据的唯一记账方。复用 `loadPersonalConfig`/`savePersonalConfig` 的分文件格式、共同 revision/lease、对所有绑定 primary 的位置校验和 manifest 语义校验。无选择或运行时掉线时，状态、凭据 CRUD 和纯本机解绑／删除／绑定编辑仍可操作；不为这些操作合成 effective identity 或发布准入。命名过的受保护选择若不可读／不可信，写入 fail closed。需要发起端的操作要求本机当前已接线 B/C，不要求已有 Root 或 `ready`，也不接受仅有选择文本/探针结果；不可用就报已存在的后端诊断，禁止回退。管理权限不是工具权限。
- 每次需要 SSH 的请求捕获冻结的 Registry `remoteInitiator` **引用**、对应 runtime/slot、受保护边车 revision/choice 和个人配置快照；在实际发起前及使用结果前对这些事实复核。所有写入在提交前核对开关、路径、引用及受保护选择，包括同值 ABA；漂移为 `personal-config-conflict`，不改拨、不重放。提交后自己的刷新可以产生新引用，不能把自己的已提交变更误报为失败。失联终止旧请求，远端副作用无确认走原有对账诊断；只允许对最初钉住的目标及该次精确公钥行清理。工具侧继续用 W4 runtime retirement、环境/绑定摘要、owner 准入与 remote-2 重证；解绑或重绑不能继承旧登记，访问钥变更必须反映在 credential digest。管理面不另发 grant。3D-E 的 managed 凭据工具准入是独立运行时证明：它不以 UI `linked`、`ready`、Helper 或 grant 存在为根据；B 必须证明用户 `~/.ssh/config` 的第一条有效指令仍是当前受保护 Include，并用离线 `ssh -G`/`keygen -F/-lf` 证明有效解析恰好使用当前受保护 key/known_hosts、无额外 identity 或代理/别名绕过；C 必须由当前 wired guest 对当前投影做同样离线核验并经私有 Link status 返回代次 stamp。注册 verifier 前后、owner commit/admit 与 follower 独立准入都重证当前 generation/sidecar/projection；follower 的本地 probe 在 owner 请求前完成并在有序回复后比较 stamp；证明缺席、漂移或旧 Bridge 无 stamp 时 fail closed。证明不拨号，也不在 Registry operation queue 中等待 guest/OpenSSH probe。该设计收窄但不能消除同 UID 在观察与 spawn 之间的非原子竞争，live 验收仍另行列项。
- 沿用每 Host mutation 队列；Windows 外层用受保护 personal 目录下的 `<personalPath>.management.lock` 内核 lease，把同一 store 的管理写入和 Settings 选择保存排序。选择只持有至 sidecar CAS 完成，不持锁等待刷新；管理操作在锁内读取 CAS、核对凭据引用、发布派生文件，再释放并刷新。内层沿用配置、凭据元数据及 sidecar 各自 lease，不倒序拿外层锁，不持 v1 Registry authority 锁做外部 I/O。跨 Host 冲突固定为 `personal-config-conflict`（凭据元数据 lease 冲突为 `credential-store-busy`）；失败不绕过锁写入，不按旧 revision 自动重做远端写入。`known_hosts` 和 `ssh_config` 是派生文件，亦在该事务串行化并保护发布；不宣称多文件原子。失败后从持久配置与确认的 host key 重新核对，消费端遇缺失、陈旧或不一致即拒绝，不复用旧投影。管理锁按同一实际保护路径命名，不宣称跨 Windows 登录会话的锁语义。
- Windows CredentialStore 仅在存在的已钉住父目录内初始化缺失的 root/keys/secrets（或在初始化后的 root 内建子目录），内核创建即挂 owner DACL；现有对象失信只拒绝。秘密、元数据、派生配置用同目录独占 stage、写入/flush、同句柄读回、原子不替换或受保护替换；使用前后复核同一对象、owner、DACL、单链接和文件身份。补齐原生受保护文件删除及 reopen 复核，不能退回 `fs` 路径删除。凭据 ID 必须是内部生成的安全 basename；元数据白名单投影且不信磁盘绝对 secret 路径。外部 keygen 只允许接触预创建受保护文件；用一次性已保护 stage 验证受支持 System32 版本在生成/解密时不重新以宽 ACL 创建秘密。不能证明则该模式拒绝，不能先明文后补 ACL。
- B 的 `-G`、实际连接、SFTP 与 Helper 用 System32 同源路径/选项；托管管理操作用受保护的 `-F` 以支持 Link 前使用，工具继续用实际 Include 并重证配置、known_hosts 与密钥。用精确目标/账户/指纹生成独立引导配置，关闭 fallback auth、转发、代理及复用；3D-B2 已按该形状支持已授权 managed 私钥安装访问钥。密码引导只允许固定命令使用受信打包原生 Askpass，传入一次性受保护文件引用而非 secret argv／env，不接受可替换脚本或 PATH；3D-A 时尚未实现该可信 Askpass，因此当时的加密导入与密码引导均保持拒绝。3D-B1 已按该固定命令边界为加密私钥导入使用受信打包原生 Askpass；3D-B3 将同一 staging 限定复用于 B `sshAccessKeyInstall` 的保存密码 bootstrap，密码必须是一次性 Askpass 可承载的 UTF-8 字节形态且不进入普通登录、Helper 或工具路径，其余子进程沿用 Askpass 剥离。生成/导入/授权写前后都只暴露固定错误；不将 stderr、命令行、secret 路径、字节或 Bridge 帧交给 RPC、日志或诊断。`authorized_keys` 只按完整本次专用行做幂等更新/回滚，保留其他行，远端锁＋同目录原子发布；不覆盖不能确认归属的文件。
- C 必须扩展已经按发行版/用户/pin 核验的私有 stdio Bridge：严格、限长的逐操作 RPC，不开放任意 shell/文件 API，不把 Windows 路径转发成 drvfs 访问，不替换部署 pin 或原有工具 ACK。`personal.capabilities` 及各专用 capability 是独立于 W4 ACK 的小型逐操作探测，W4 ACK 不调用它。旧 Bridge 可以继续通过 W4 工具门禁，但没有 W5 管理能力。所选 guest 用钉住的 Linux OpenSSH 及同目录可信 keygen/keyscan、Linux native 用户目录；受保护的一次性凭据经专用私有请求通道交付，密码不保留、不回显。Link 前目录浏览/测试/Helper 可用短期私有 `-F`；显式 C Link 只允许在该 guest 的私有 Linux 文件系统发布当前 store 所需的派生配置、known_hosts 及用于普通 OpenSSH 别名的已引用私钥副本（0700 目录、0600 文件、拒绝链接）；当前 step 1 仅通过 scoped publish/status 私有 RPC 实现该投影和状态核验，不开放通用文件、命令或 restore RPC。阶段 3B 只实现一次 pre-Link 目录浏览所需的 key/known_hosts/config 一次性私有文件；它们在正常完成、失败或普通取消后清理，但 guest 异常中止时不证明清理，且当时尚不存在持久 Link 副本。不自动把用户 alias、用户私钥、密码或未引用的 Windows 私钥迁到任意发行版。因普通 guest SSH 在 Host 停止后仍可用，需要这样派生副本；这扩大到已选择 guest 的同 UID／root 信任边界，是 C 相对原生 Windows 的明确差异。产品工具只采纳经当前代次核对的派生投影；切换时不为旧 guest 补同步，不承诺清理离线 guest 的历史文件，也不能把解绑当作对 guest CLI 的撤销。发布前必须验证副本的发布、清理与失败语义并在用户指南说明边界。

阶段顺序：先保护 I/O 和凭据根，再分只读、绑定和凭据/链接族做 RED→green；一个族未实现则仍拒绝，不能落入 POSIX。三项真实门槛须分别验收：B/C 当前后端的 Connection RPC 全旅程；Windows 安全/竞态和 POSIX 回归；保护式备份/恢复的独立远端最小授权编辑。没有密码的独立 VPS 不提供密码路径证据；另用获得授权的隔离测试服务，不能为凑覆盖去改 VPS 配置。证据状态只更新[交付报告](../plans/active/2026-11-25-windows-ssh-initiator-report.md#w5-阶段-1设计边界)。

### W5 私有 Helper I/O 修订（2026-12-05）

C 的 Helper 进程 I/O 不再依赖管理别名的 OpenSSH 转发配置。锁定 `0.2.3-alpha.2` SSH 包用 `ssh -S <master> -O forward -L …` 为每个进程流建本地 Unix socket；C Link 对该别名固定 `ClearAllForwardings yes`，导致 control 命令 exit 0 却不建 socket。修复不改变用户可见 Link（禁转发、`BatchMode`、`ControlMaster no`、无 multiplex 一字不动），也不扩大服务端转发许可；改动只在自有 `runtime/wsl-bridge` 的 guest 侧：

- **主 Helper stdio 会话**：一条无 ControlMaster 的直连 `ssh` 子进程，跑上游同一 protocol v3 `hello`/`heartbeat`/`close` 帧；hello 全字段（protocol、kind、hash、executable、workspace、platform）核对，失败固定错误，只有 `close` ACK 才算确认远端 close。
- **每个 Helper 流**：一条独立 `ssh` 子进程执行固定远端 Node 中继（连接 Helper 的 Unix socket 并半关闭双向桥到 stdio），再对子进程 stdio 做上游同一 TLS-PSK 认证（`dsh-stream` identity、每流 256-bit capability）。不请求任何 OpenSSH 转发，因此 `ClearAllForwardings yes` 与 `AllowTcpForwarding/AllowStreamLocalForwarding` 的收紧都不影响它。流成功唯一判据是 TLS-PSK 握手完成，**不得以命令退出码代替**；每流一次性、最多 32 路，无持久通道。
- **钉扎与最小授权**：guest `ssh`/`ssh-keygen` 只从受保护绝对路径解析（`trustedSsh`/`trustedSibling`），SFTP 使用同一绝对 `ssh`；目标、账户、主机钥、密钥与 known_hosts 均来自管理 Link 生成的配置；别名、capability（64 hex）与中继路径（规范化、必须位于 `hello.root` 下）在 spawn 前校验；不接受模型提供的 argv、任意 shell 或任意路径。该适配器复用上游 `SshRpcPeer`、schemas 与 Helper protocol；上游若改变流机制，必须重新评审本修订，而不是放宽 Link 或服务端转发。

### PR #88 复审修订

B 的 Link 安装、状态和工具准入共用首条有效指令判定，忽略注释和空行。重新 Link 时，将全局段中位置靠后的本仓库 Include 移至首行，保留 Host/Match 条件段与原始备份。

C 将每张一次性启动票据绑定到该次 `confine` 返回的参数数组。最终准入将同一数组交给 `spawn` 消费票据；取消的调用释放数组后可由 Host 回收映射，guest 继续按既有时限淘汰未消费票据。同一命令的并发调用和重试各自持有独立票据。

## Windows 远端 Files（合并 v0.1.25 后）

合并 v0.1.25 的远端 Files 合同后，Windows 发起端的边界如下，仍只是当前实现边界而不是 live/release 验收声明：

- B（Windows OpenSSH）复用 `SshEnvironmentManager.openFilesSftp` 的 owned SFTP 通道；它仍由固定 System32 OpenSSH argv/子进程启动，只提供路径解析、lstat、受限目录列举、只读打开、fstat、受限读取与关闭等只读操作，并要求环境 digest 复核。
- C（WSL Bridge）在私有 Bridge 上提供可选 Files capability；Host 只在绑定显式声明稳定路径 Files 能力后做小型 capability 探测。可用时，每个 Files 端点使用独立的随机 RPC token 和独立 guest owned SFTP 通道，绝不复用 `remote_copy` 的写能力 token，也不新增任意命令或本地文件系统 RPC。目录、预览与下载沿用 v0.1.25 的同一 byte/entries/concurrency/deadline 预算。
- 旧 Bridge 仍可继续通过既有 W4 工具能力门禁并运行已支持工具，但不会声称或准入远端 Files；要提供 Files 必须显式部署并信任新的 Bridge 代次。capability 探测失败只关闭 Files，不影响既有 W4 能力。
- managed 凭据的 Files 准入仍使用同一 Registry Link/当前代次证明路径；本项不改变 owner/follower、注册或受保护配置准入策略。
- 该能力仍按绑定默认关闭，必须由用户显式保存 stable-path 断言并在当前后端上重新登记后才可使用。

### Windows 个人 SSH 存储首次初始化修订（2026-12-06）

Windows 上共享的 `<sharedStorageRoot>`（`$DSH_HOME/storages`）由上游 `dsh-storage-json` 在首次 Host boot 时以普通继承 ACL 创建；ADR-0056 W2 及之前的默认 `personalPath` 直接放在该目录下，而受保护存储原语要求直接父目录具备 protected、owner-only DACL。结果是普通 Windows 安装的第一次读取（发起端边车、个人配置）和第一次保存都以 `manifest-untrusted` 失败，Settings 与 Remote Control Plane 分别显示「远端配置文件路径或权限不可信」和 `the Windows SSH initiator selection is not inside a protected personal store`。既有 Windows 测试与产品探针都先预建受保护父目录，因此没有覆盖该首次启动形状。

本次修订（Bugfix，不改变 POSIX 合同、不改变版本/发布状态）：

- **布局**：Windows 默认 `personalPath` 改为 `<sharedStorageRoot>/multi_root_workspace.remote/personal.json`，绑定边车、发起端边车与两个锁派生在同一目录。该目录由插件在已存在的共享目录内以“创建即所有者受保护 DACL”的内核原语创建；共享目录本身的 ACL 绝不被插件采用、修复或改写（AC-14）。`credentialRoot` 保持 `<sharedStorageRoot>/multi_root_workspace.ssh` 不变——它本来就是插件私有子目录，移动它会无谓牵动凭据字节、生成的 `ssh_config`、用户 `~/.ssh/config` Include 与 guest 派生状态。
- **首次初始化语义**：读路径把缺失的存储目录视为空配置/未选择，绝不创建；首次写创建受保护目录。已存在但保护不符的目录或文件继续 fail-closed，给出 path-free 的 `diagnostic`，绝不 adopt、修复、替换或删除。平台默认值在 `cordis.patch.yml` 中以受支持的 `!!js process.platform` 表达式选择（上游 bundle 同样使用该形式）。
- **迁移**：`remoteEnvironments.legacyPersonalPath` 声明旧 Windows 默认位置。仅当目标为同一 DSH Home 派生的新默认路径且尚无 `personal.json`，Host 才在 Settings 投影或开关刷新中尝试迁移。先获取旧存储的 `management.lock` 和配置 CAS 的 `.lock`，再读取并校验旧配置与边车。校验通过后按同一顺序获取新存储的租约，在持有两端租约时复核旧快照，依次发布绑定、发起端偏好和作为提交点的 `personal.json`。旧存储租约覆盖从读取到提交的全程。租约竞争超出重试范围时返回 `migration-failed` 和 `store-busy`。旧文件保留，已提交的新状态优先。不可信或损坏的旧存储返回 `migration-required`。显式自定义 `personalPath` 不参与迁移（AC-16）。
- **诊断**：对外错误码保持兼容；`ManifestError` 增加可选 `diagnostic`，Settings 发起端视图经 `selectionError.diagnostic`、远端状态经 `status.diagnostic` 暴露稳定 token（`store-parent-not-private`、`store-owner-mismatch`、`store-untrusted-ace`、`store-reparse-point`、`store-unsupported-filesystem`、`store-unsupported-platform`、`store-native-unavailable`、`store-native-failed`、`store-directory-init-failed`、`store-file-untrusted`、`store-invalid-path`、`store-read-failed`、`store-write-failed`、`store-busy`、`migration-required`、`migration-failed`）。UI 的 8 语言字典给出原因与恢复建议；Host 日志只记录 code/diagnostic，不记录路径、SID 或密钥。
- **威胁模型**：不变。个人模式仍不承诺同一 OS 用户下的凭据隔离（ADR-0049）；受保护目录仍是 owner-only protected DACL，所有既有按句柄读取、CAS 与 kernel lease 语义保持。迁移只从受保护旧存储复制到新的受保护存储，不扩大任何授权；不接管共享目录、不新增 Broker/Service/权限代理。
- **已知限制**：WSL guest 侧个人 Link 的存储标识包含 `personalPath` 哈希，已建立 Link 的用户在默认路径迁移后需要在所选发行版内删除 guest 侧旧 stable 记录并重新 Link（Host 不自动放宽 guest 一致性检查）；`~/.ssh` 的 managed Link 父目录保护合同不在本次变更内，普通 profile 的继承 ACL `.ssh` 仍按既有 fail-closed 行为诊断。

验证证据与逐项 AC 结论归[实施报告](../plans/active/2026-12-06-windows-personal-store-bootstrap-report.md)；用户诊断步骤归[故障排查](../troubleshooting/windows-personal-store-untrusted.md)。
