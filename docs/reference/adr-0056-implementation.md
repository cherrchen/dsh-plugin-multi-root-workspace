---
schema: 1
id: ref-adr-0056-implementation
type: reference
status: historical
lang: zh
date: 2026-11-25
---

# ADR-0056 实现与修订记录（历史参考）

## 范围与适用版本

本附录保留 [ADR-0056](../decisions/ADR-0056-windows-ssh-initiator.md) 的 W4 阶段 A/B、WSL 直接接入、W5 个人 SSH 管理面（含逐端点合同）、PR #88 复审修订、Windows 远端 Files 边界与个人 SSH 存储首次初始化修订；决策与发布状态以 ADR 正文为准。适用于 `v0.1.26-beta` 线及其后的 Windows 发起端实现。

## 技术参考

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


Windows 上共享的 `<sharedStorageRoot>`（`$DSH_HOME/storages`）由上游 `dsh-storage-json` 在首次 Host boot 时以普通继承 ACL 创建；ADR-0056 W2 及之前的默认 `personalPath` 直接放在该目录下，而受保护存储原语要求直接父目录具备 protected、owner-only DACL。结果是普通 Windows 安装的第一次读取（发起端边车、个人配置）和第一次保存都以 `manifest-untrusted` 失败，Settings 与 Remote Control Plane 分别显示「远端配置文件路径或权限不可信」和 `the Windows SSH initiator selection is not inside a protected personal store`。既有 Windows 测试与产品探针都先预建受保护父目录，因此没有覆盖该首次启动形状。

本次修订（Bugfix，不改变 POSIX 合同、不改变版本/发布状态）：

- **布局**：Windows 默认 `personalPath` 改为 `<sharedStorageRoot>/multi_root_workspace.remote/personal.json`，绑定边车、发起端边车与两个锁派生在同一目录。该目录由插件在已存在的共享目录内以“创建即所有者受保护 DACL”的内核原语创建；共享目录本身的 ACL 绝不被插件采用、修复或改写（AC-14）。`credentialRoot` 保持 `<sharedStorageRoot>/multi_root_workspace.ssh` 不变——它本来就是插件私有子目录，移动它会无谓牵动凭据字节、生成的 `ssh_config`、用户 `~/.ssh/config` Include 与 guest 派生状态。
- **首次初始化语义**：读路径把缺失的存储目录视为空配置/未选择，绝不创建；首次写创建受保护目录。已存在但保护不符的目录或文件继续 fail-closed，给出 path-free 的 `diagnostic`，绝不 adopt、修复、替换或删除。平台默认值在 `cordis.patch.yml` 中以受支持的 `!!js process.platform` 表达式选择（上游 bundle 同样使用该形式）。
- **迁移**：`remoteEnvironments.legacyPersonalPath` 声明旧 Windows 默认位置。仅当目标为同一 DSH Home 派生的新默认路径且尚无 `personal.json`，Host 才在 Settings 投影或开关刷新中尝试迁移。先获取旧存储的 `management.lock` 和配置 CAS 的 `.lock`，再读取并校验旧配置与边车。校验通过后按同一顺序获取新存储的租约，在持有两端租约时复核旧快照，依次发布绑定、发起端偏好和作为提交点的 `personal.json`。旧存储租约覆盖从读取到提交的全程。租约竞争超出重试范围时返回 `migration-failed` 和 `store-busy`。旧文件保留，已提交的新状态优先。不可信或损坏的旧存储返回 `migration-required`。显式自定义 `personalPath` 不参与迁移（AC-16）。
- **诊断**：对外错误码保持兼容；`ManifestError` 增加可选 `diagnostic`，Settings 发起端视图经 `selectionError.diagnostic`、远端状态经 `status.diagnostic` 暴露稳定 token（`store-parent-not-private`、`store-owner-mismatch`、`store-untrusted-ace`、`store-reparse-point`、`store-unsupported-filesystem`、`store-unsupported-platform`、`store-native-unavailable`、`store-native-failed`、`store-directory-init-failed`、`store-file-untrusted`、`store-invalid-path`、`store-read-failed`、`store-write-failed`、`store-busy`、`migration-required`、`migration-failed`）。UI 的 8 语言字典给出原因与恢复建议；Host 日志只记录 code/diagnostic，不记录路径、SID 或密钥。
- **威胁模型**：不变。个人模式仍不承诺同一 OS 用户下的凭据隔离（ADR-0049）；受保护目录仍是 owner-only protected DACL，所有既有按句柄读取、CAS 与 kernel lease 语义保持。迁移只从受保护旧存储复制到新的受保护存储，不扩大任何授权；不接管共享目录、不新增 Broker/Service/权限代理。
- **已知限制**：WSL guest 侧个人 Link 的存储标识包含 `personalPath` 哈希，已建立 Link 的用户在默认路径迁移后需要在所选发行版内删除 guest 侧旧 stable 记录并重新 Link（Host 不自动放宽 guest 一致性检查）；`~/.ssh` 的 managed Link 父目录保护合同不在本次变更内，普通 profile 的继承 ACL `.ssh` 仍按既有 fail-closed 行为诊断。

验证证据与逐项 AC 结论归[实施报告](../plans/active/2026-12-06-windows-personal-store-bootstrap-report.md)；用户诊断步骤归[故障排查](../troubleshooting/windows-personal-store-untrusted.md)。

## 来源与验证

- 逐项验收证据归 [开发计划与交付报告](../plans/active/2026-11-25-windows-ssh-initiator.md) 与 [存储首次初始化报告](../plans/active/2026-12-06-windows-personal-store-bootstrap-report.md)。
- 用户诊断步骤见[故障排查](../troubleshooting/windows-personal-store-untrusted.md)。

## 限制

- 本附录是实现与修订的历史记录；W5 各族的当前实现状态以交付报告为准。
- 密码路径、独立 Linux host 与 Electron 证据等未覆盖项保持原有限制，不在本附录补证。
