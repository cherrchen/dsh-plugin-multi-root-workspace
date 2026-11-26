# Windows Host SSH 发起端：OpenSSH 与 WSL

English: [2026-11-25-windows-ssh-initiator.en.md](./2026-11-25-windows-ssh-initiator.en.md)

## 基线与范围

2026-11-25：工作区干净，开发分支 `feat/windows-ssh-initiator`；本地 `main`、远端 `main`（`git ls-remote`）、HEAD 与 `v0.1.24` 参考提交同为 `287b39a73b407736b0fc20afc0bfab75283d4d97`。不回退、不改版本、不推送或发布。

交付原生 Windows Node/Electron Host 的两个独立 SSH 发起端：B 使用系统 OpenSSH，无 WSL；C 使用用户显式选择的 WSL 发行版及其 SSH 环境，原生 Host 仍负责 Registry、准入、工具和本地数据 I/O。目标仅 Linux/macOS；不做 Windows Helper、独立凭据主体或 Team/Hardened。复用既有管理及工具语义；不改上游、不扩大沙箱、不重新授予既有 POSIX Root。

## 现状与设计边界

`classifySshCapability()` 和 `RemoteControlPlane.configure()` 各有平台门禁；移除一处不能形成 Windows 能力。`SshEnvironmentManager` 集中缓存、代次和 Host/Helper 复核，`RemoteToolsManager` 是现有工具接缝；不要为各后端复制这两个角色。WSL 应使用独立 stdio 通道，不带入 Broker 的独立 UID/部署证明。Host 只在确认当前 manifest 后交付新运行时；跨发起端的授权必须验证 owner/follower 一致且使用同一代次，缺失字段保留 POSIX 旧摘要。

当前 HEAD 有绑定浏览对话框的目录列表；没有通用 SSH Files Provider Routing 上线。后者在其他开发分支，不作为本分支重构基础。POSIX 实际行为见 [SSH 参考](../../reference/ssh-remote-environments.md)；控制面见 [多环境参考](../../reference/multi-environment-control-plane.md)。

## 阶段与门禁

| 阶段 | 状态 | Entry Gate | Exit Gate |
| --- | --- | --- | --- |
| W0 | BLOCKED | 需求与实际基线一致；已找到平台、连接、准入、凭据和 I/O 接缝 | 两版上游合同；真实 Windows Node/Electron 和至少两个真实 WSL 环境，或明确各自阻塞；分别判定 B/C |
| W1 | PASS (限定：共享接缝、本机回归) | 官方 provider 的实际接入合同明确；记录 POSIX 基线 | 通过共享运行时接缝运行原有 POSIX 用例；缺包与 Windows 门禁不改；无 Root 迁移 |
| W2 | 产品身份解析与 Host 接线 PASS；生产代次/远端准入验收仍 BLOCKED | W1 合同稳定；Windows 共用信任边界明确 | 配置及本地文件授权/发布、后端身份、切换及多 Host 一致性用例通过；未验收的 capability 保持关闭 |
| W3-B | BLOCKED（原生命令探针通过；Helper、流转发、SFTP、管理未验收） | W1/W2 可用；W0-B 已验证或明确限定为不可发布的开发验证 | 严格主机验证、官方 Helper RPC、TLS PSK、SFTP、管理和清理通过 Windows Node/Electron 实机与独立版本门禁 |
| W3-C | BLOCKED（原生枚举、双发行版预检、slice 1 substrate、slice 2 合成 ACK、显式双发行版 fixture live 与收尾生命周期证据通过；生产 admission/remote-2/Settings/Electron/capability 与独立矩阵未验收） | W1/W2 可用；在所选真实发行版上验证 stdio/依赖/退出 | 显式多发行版选择与初始化、manifest ACK、管理与工具、异常清理及代次隔离通过 |
| W4 | BLOCKED（本机回归与制品验证已运行；缺完整后端及实机验收） | W1/W2 可用；分别确认 B/C 的可验收项 | 现有 SSH Settings/i18n，完整用户旅程，真实矩阵、安装制品、回归、评审及发布决策 |

各阶段记录基准 HEAD、变更面、验证环境、命令与退出码、独立评审/修复、下一阶段条件。未通过项目不标 PASS；阶段形成独立提交或记录未提交阻塞。发布能力不能由测试环境变量或默认回退打开。

## 测试矩阵与证据

首轮使用 macOS arm64 / Node 24.18.0 / pnpm 11.25.0；接续环境与实测见 W0 阶段报告。仓库开启 GitHub-hosted Windows CI；当前无已注册 self-hosted runner。Hosted runner 不等同于真实 WSL2 双发行版或 Windows Electron 环境，不能以平台模拟替代。

L1–L3：现有 `ssh-*`、`remote-*` 合同、Registry/多 Host、传输并发与客户端 Settings；L4–L5：Linux/macOS POSIX 对照、Windows OpenSSH 与 WSL 各自 Node/Electron 至 Linux，Windows B/C 至 macOS、两发行版同名 alias、Windows 文件 ACL/NTFS 和进程退出；L6：typecheck、lint、build、兼容、许可、文档、pack 和 packed smoke。未实跑的矩阵格标 `NOT_RUN` / `BLOCKED`。

原生先决条件探针（无网络、无安装）：在 Windows 执行 `node scripts/probe-windows-ssh-initiator.mjs windows-openssh`，`node scripts/probe-windows-ssh-initiator.mjs wsl-list`（只读列出 `--list --quiet`，不启动任何发行版），以及 `node scripts/probe-windows-ssh-initiator.mjs wsl "<发行版 A>" "<发行版 B>"`。只启动显式列出的发行版。Helper 控制面探针（一次性测试设施，连接显式给出的 alias，不读取个人凭据）：`node scripts/probe-windows-ssh-initiator.mjs windows-openssh-helper <fixture-ssh-config> <alias> <remote-node> <remote-helper> <canonical-workspace> <entry-sha256> <linux|darwin>`，见 W3-B 阶段报告。`<fixture-ssh-config>` 必须是显式绝对路径的测试专用 SSH 配置，只含测试 key 与 known_hosts，不得 Include 其他文件、不得指向用户主配置；探针同时以 `IdentityAgent=none`/`IdentitiesOnly=yes`/`IdentityFile=none` 关闭 agent 与默认身份。该脚本不验证 sshd、PSK 或托管凭据。

## R0 恢复核对（基准 c7cb184）

2026-11-25 恢复核对：HEAD 与已抓取的 `origin/feat/windows-ssh-initiator` 同为 `c7cb184`，分支与跟踪分支差异为 0/0，工作区干净；相对 `origin/main` 多 8 个提交，merge base `287b39a`。当前分支仍无通用 SSH Files Provider Routing。源码核对：`RemoteControlPlane.configure()`、`refreshPersonal()` 与 `digestForHello()` 均传递有效发起端身份；`savePersonalConfig` 的写入前校验与返回值绕过该身份，涉及通用 mutate 与 Helper 注册两个写入口；POSIX uid/mode 与传输守卫保持原位，Registry/compat 门禁仍关闭。

环境（Windows x64 真机 shell）：Windows 11 Home China `10.0.26200.9974`；PATH 默认 Node `v24.22.3`（`C:\nvm4w\nodejs` 联接至 `%LOCALAPPDATA%\nvm\v24.22.3`），另有 SHA-256 校验后解压的隔离 Node `24.22.3`（`%TEMP%\mrw-node-24.22.3\node-v24.22.3-win-x64`，zip 哈希与 `SHASUMS256.txt` 一致），pnpm `11.25.0`（经 `pnpm.cjs` 调用，PATH 无 pnpm）；`OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2`；WSL `2.6.3.0`、内核 `6.6.87.2-1`。已安装发行版：`Ubuntu`（默认，WSL2）、`Debian`（WSL2）、`docker-desktop`（WSL2，不算用户发行版）。已发现桌面宿主安装（`DeepSeek Harness` `0.1.7-beta.2` 与 nightly 通道各一份），未做精确宿主兼容核对或实机运行；PATH 无 `dsh` CLI。

原生探针（隔离 Node，真机 Windows shell；第三条错误截取至失败命令）：

```text
> node scripts/probe-windows-ssh-initiator.mjs windows-openssh
PASS: Windows OpenSSH config and disposable key tooling        (exit 0)
> node scripts/probe-windows-ssh-initiator.mjs wsl-list
["Ubuntu","Debian","docker-desktop"]                           (exit 0)
> node scripts/probe-windows-ssh-initiator.mjs wsl Ubuntu Debian
FAIL: Command failed: C:\windows\System32\wsl.exe --distribution Ubuntu --exec node -e …   (exit 1)
```

`wsl` 双发行版探针未能完成：Ubuntu 登录 shell 内亦无 `node`（`command -v node` 退出 1），Debian 有 `/usr/local/bin/node` `v24.22.3`；本次探针未安装或修改发行版运行时，双发行版 stdio 证明仍为 `BLOCKED`。

补充：按 `wslExecArgs` 拼装的 `--distribution`/`--exec` 裸 `node` PATH 探测维持上述 FAIL 不变。随后以真实 Windows `spawnSync` 复用同一 `wslExecArgs` 结构、改用发行版内显式绝对 Node 运行时的独立探针通过：Ubuntu `/var/tmp/mrw-wsl/node-v24.22.3-linux-x64/bin/node`（`v24.22.3` x64，`OpenSSH_9.6p1 Ubuntu-3ubuntu13.20`）与 Debian `/opt/node-v24.22.3/bin/node`（`v24.22.3` x64，`OpenSSH_10.0p2 Debian-7+deb13u4`，`/usr/local/bin/node` 为配置入口）各完成 65,537 随机字节 stdin/stdout 回环与 EOF 校验。此前未知 Ubuntu scratch 自带隔离 Node；该结果不构成 Bridge、依赖部署或 manifest ACK 证明，B/C 门禁不放行。

代码基准：`pnpm compat:check` / `lint` / `typecheck` / `build` / `docs:check` 各 exit 0（docs:check 11 项全 PASS）。`pnpm exec vitest run tests/windows-ssh-initiator.spec.ts tests/remote-manifest.spec.ts tests/remote-personal-stat-cache.spec.ts tests/ssh-environment.spec.ts tests/ssh-stream-ciphers.spec.ts tests/remote-protocol.spec.ts` 首轮 exit 1：6 文件 95 用例，83 通过、11 跳过、1 失败——`windowsSystem32(undefined)` 期望抛错，而默认参数读取真实 `process.env.SystemRoot`（真机 Windows 恒有值），属环境相关断言；已修正为 `vi.stubEnv` 显式删除 `SystemRoot` 的独立用例，复跑 6 文件 96 用例、85 通过、11 跳过、0 失败，exit 0。其中 `remote-protocol.spec.ts` 的 `hello binds store, epoch and digest` 在 win32 真机上经命名管道完成一次真实 remote-2 hello（含 `config-digest-mismatch` 显式错误），同文件其余 4 例按 `nativeTest` 设计跳过。

VPS 状态：宿主密钥已控制台固定 ED25519、独立 SSH 配置已解析；登录 fixture 尚未下发，仓库内无主机/IP/账号/口令。入口门禁：先修测试与 manifest save，再做原生 ACL 与文件 pinning/source/sink；生产开关保持关闭。

## W0 阶段报告

基准 HEAD `287b39a73b407736b0fc20afc0bfab75283d4d97`（分支 `feat/windows-ssh-initiator`，工作区干净）。W0-A 上游发包合同 PASS：对 `@deepseek-ai/dsh-{ssh,fs-ssh,subprocess-ssh,sandbox-ssh}` 的 `0.2.2-rc.5` 与 `0.2.3-alpha.2` 各执行 `npm pack`，四次 `diff -qr <rc.5>/package/src <alpha.2>/package/src` 全部 exit 0（四包 `src` 树逐字节一致）；合同结论固化于 [ADR-0052](../../decisions/ADR-0052-windows-ssh-initiator.md)。

本机 macOS arm64 / Node 24.18.0 / pnpm 11.25.0 已跑：`pnpm exec vitest run tests/ssh-compat.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts tests/ssh-exec-backend.spec.ts tests/ssh-stream-ciphers.spec.ts tests/ssh-stream-race.e2e.ts tests/ssh-verifier.spec.ts tests/remote-sftp.spec.ts tests/remote-tools-switch.spec.ts tests/remote-personal.spec.ts tests/remote-personal-ops.spec.ts tests/remote-copy.spec.ts` —— 12 个文件、228 通过、1 跳过，exit 0；`pnpm docs:check` 与 `pnpm compat:check` 各 exit 0。以上命令均加 `pnpm_config_verify_deps_before_run=false` 执行：`node_modules/.modules.yaml` 记录的 `storeDir` 为仓库内 `.pnpm-store/v11`，而 pnpm 11 在本卷解析卷级默认 `/Volumes/西数2T/.pnpm-store/v11`，store 路径不一致使每次 `pnpm run` 前的依赖核验误判过期并要求清空 node_modules；lockfile 与已装树一致，属环境配置问题而非真实漂移。

探针已交付：`node --check scripts/probe-windows-ssh-initiator.mjs` exit 0；在 macOS 上执行 `node scripts/probe-windows-ssh-initiator.mjs` 按设计输出 BLOCKED、exit 2。

接续基准 HEAD `6e8957b`（本地与 `origin/feat/windows-ssh-initiator` 一致，工作区干净）。Windows x64 系统 Node `24.14.0` 不满足验收版本；改用校验官方 SHA-256 后隔离解压的 Node `24.22.3`，pnpm `11.25.0`，未改系统默认。在合规运行时取得以下原始输出（两条 stderr 均为空）：

```text
> node scripts/probe-windows-ssh-initiator.mjs windows-openssh
PASS: Windows OpenSSH config and disposable key tooling
> node scripts/probe-windows-ssh-initiator.mjs wsl-list
["Ubuntu","docker-desktop"]
```

两条均 exit 0：B 的系统客户端、配置解析与临时密钥工具 `PASS`；C 只读枚举 `PASS`。`docker-desktop` 不作为用户发行版，双发行版 stdio 探针 `NOT_RUN`；无隔离 SSH fixture，Helper 探针 `NOT_RUN`。未验证 Windows Electron Host；W0-B 与 W0-C 的完整门禁仍 `BLOCKED`，不能按探针放行。

## W1 阶段报告

基准 HEAD `013f59d`（W0 提交后，工作区干净）。变更面：

- 新增 `src/remote/initiator/contract.ts`：`SshInitiatorBackend`（`kind: 'posix' | 'windows-openssh' | 'wsl'` 与 `runtime`）和 `SshInitiatorRuntime`（`RemoteToolsManager & SshExecManager`，加 `capability`、可同步或异步的 `rebind`、`disposeAll`）。
- 新增 `src/remote/initiator/posix.ts`：`createPosixInitiator(options)` 返回 `{ kind: 'posix', runtime: new SshEnvironmentManager(options) }`。
- `src/remote/tools.ts`：mount 改为动态导入 `createPosixInitiator`；`onRemoteChange` 回调经 `Promise.resolve(rebind())` 捕获失败并 warn；初始 `rebind()` 返回非 undefined 时 await——POSIX rebind 同步返回，无新增 microtask。teardown 顺序不变。
- `src/remote/tools-registration.ts`：manager 探测面从 `Partial<SshEnvironmentManager>` 改为 `Partial<SshExecManager>`，守卫增加 `markStale` 函数检查；`SshEnvironmentManager` 类型导入删除。
- `src/remote/ssh-environment.ts`：新增 `SshHelperConnectionConfig` 接口与 `connectionFactory`/`sftpFactory` 选项（私有字段捕获）；`openSftpFresh` 走 `sftpFactory ?? SftpClient.connect`；`openFresh` 在分配 Cordis Context 前构造共享 `config`，以 `connectionFactory ?? dsh-ssh SshConnection` 挂载 `mount(ssh, config)`，其余四处 provider/registry mount 不变；eligibility、Helper 核验与 TLS 回退均未移动。
- `tests/ssh-environment.spec.ts`：首个共享 SFTP 用例改用 `sftpFactory` 注入并断言 `(connection, onLoss)` 精确一次调用；相邻同时复制用例保留 `SftpClient.connect` 静态 spy，覆盖生产默认路径。

验证（本机 macOS arm64 / Node 24.18.0 / pnpm 11.25.0，命令均加 `pnpm_config_verify_deps_before_run=false`，原因见 W0）：

- `pnpm exec vitest run tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts tests/ssh-exec-backend.spec.ts tests/remote-tools-switch.spec.ts tests/remote-tools.spec.ts tests/remote-registry.spec.ts tests/remote-copy.spec.ts tests/remote-journey.e2e.ts` —— 8 个文件、135 通过、1 跳过，exit 0。
- `pnpm typecheck` —— exit 0。
- `pnpm docs:check` —— exit 0。

W1 未跑跨平台矩阵与任何原生实测；Windows capability 保持关闭。正式 PASS 判定留待评审。

评审收口（自有评审 + 独立只读评审，生产代码无 High/Critical）：

- F1：rebind 回调可能同步抛错——`tools.ts` 的 `onRemoteChange` 回调改为 `try { void rebind()?.catch(rebindFailed) } catch { rebindFailed() }`，同步与异步失败统一 warn；POSIX 同步退役不变（不得挪入微任务）。
- F2：合同措辞——`initiator/contract.ts` 的 `rebind` 注释改为「Retire superseded access synchronously. Only the latest requested manifest's ACK can make a remote runtime usable.」，未来远端运行时自持代次 ACK，当前无异步后端。
- F3：探测面一致性——`tools-registration.ts` 守卫补 `openSftp` 函数检查，与 `SshExecManager` 完整对齐。
- F4：缺真实 Cordis/provider 合同测试——`tests/ssh-environment.spec.ts` 新增注入 `connectionFactory` 用例：身份核验后在官方 provider Context 挂载 `ctx.provide('ssh', ...)`，断言 factory 收到 `(environment, config, gate)` 及 `sandbox.confine`/`subprocess.spawn`/`assertOpen` 可用；`it.skipIf(officialGate.status !== 'eligible')` 在本机未跳过、实际执行。
- F5（范围说明，不处理）：`capability` 为合同暴露给未来实现；POSIX 仍依赖既有 gate，W2 前不接新 capability。

复测：`pnpm exec vitest run tests/ssh-environment.spec.ts tests/remote-tools-switch.spec.ts tests/remote-tools.spec.ts tests/static-ssh-imports.spec.ts` —— 4 个文件、47 通过、0 跳过，exit 0；`pnpm typecheck` exit 0；`pnpm docs:check` exit 0。独立评审结论：无 High/Critical。

## W2 阶段报告

基准 HEAD `4a4bd02`（W1 评审收口提交后，工作区干净）。本轮只做身份与 IPC 基础块，不含 settings/config 文件系统与本地 I/O；Windows capability 门禁未动。变更面：

- 新增 `src/remote/initiator/identity.ts`：`windowsInitiatorIdentitySchema`（`windows-openssh` 或 `wsl`{distribution,user}，zod discriminatedUnion + strict）与 `sameInitiatorIdentity`。控制字符检查用 `Array.from` + `charCodeAt` 写法（oxlint `no-control-regex` 规避，无语义差异）。
- `src/remote/manifest.ts`：`personalIdentity` schema 在 `credentialDigest` 后加 `initiator: windowsInitiatorIdentitySchema.optional()`；无 digest 代码改动——字段由既有 canonical JSON 覆盖，无默认值。
- `src/remote/personal/config.ts`：`toDeploymentManifest` 加第三可选参 `initiator?: WindowsInitiatorIdentity`，在投影的 `personalIdentity` 下 `...(initiator === undefined ? {} : { initiator })`；序列化/加载/路径不变，现有调用仍按两参调用。
- `src/remote/ssh-environment.ts`：新增 `initiator` 选项与 `requireInitiator(environment)`，`openFresh` 与 `openSftpFresh` 均在 `requireGate()` 之后、transport/身份核验之前调用——Helper 与 SFTP 在同 alias 不同身份下先拒（`initiator-mismatch`），不触及 `ssh -G`。rebind 与生产调用方未改。
- `src/authority/native.ts`：win32 `storeIdentity` 提取 `endpoint` 常量并返回 `remoteEndpoint: \`${endpoint}-remote\``；v1 管道名逐字节不变，POSIX `.r1.sock` 端点不变。win32 capability 关闭时无 remote-2 监听（远端面未启用）。
- 测试：`tests/ssh-environment.spec.ts` 在 refusal describe 加 initiator 失配用例（`initiator-mismatch`，`exec` 零调用）；`tests/remote-manifest.spec.ts` 加五身份变体（POSIX 缺席/B/C 发行版+用户/同名发行版异用户/Unicode 发行版名有意）摘要全异、`grantState` 仅同身份 `registered` 其余 `withheld`；`tests/remote-personal.spec.ts` 加 `toDeploymentManifest` 第三参投影用例（POSIX 两参投影断言传 `undefined`，旧断言未改）；`tests/remote-protocol.spec.ts` 首个 `hello binds store` 用例由 `nativeTest` 改 `it.skipIf(!availability.available)` 并断言 `remoteEndpoint !== endpoint`，其余时序/平台用例不变。

验证（本机 macOS arm64 / Node 24.18.0 / pnpm 11.25.0，均加 `pnpm_config_verify_deps_before_run=false`，原因见 W0）：`pnpm exec vitest run tests/remote-manifest.spec.ts tests/remote-personal.spec.ts tests/remote-protocol.spec.ts tests/remote-registry.spec.ts tests/ssh-environment.spec.ts` —— 5 个文件、115 通过、0 跳过，exit 0；`pnpm typecheck` exit 0；`pnpm docs:check` exit 0。

POSIX 旧行为未动：不传 `initiator` 时摘要与投影逐字节一致（选项缺席即 POSIX）；`storeIdentity` POSIX 路径与管道名不变。

首轮未验收（历史记录）：原生配置读写与 ACL/`getuid`/mode 保护、config 文件系统与本地 I/O、身份切换与多 Host 一致性均未实施；Windows 命名管道真实行为 `NOT_RUN`（本机无 Windows）。调查记录：`src/worktrees/native-io.ts` 已有 Win32 路径钉扎的读取句柄（卷级 metadata handle），但没有 Windows 稳定传输 `fileState` 与 no-replace 发布——本地 transfer gate 不移除。生产路径保持关闭。

接续关闭身份接线的评审发现：配置、操作前刷新与 owner hello 现在共同使用 `loadPersonalManifest` 的有效发起端身份，缓存不复用其他路径、后端、发行版或用户的投影。顶层及环境内摘要的分工见 [ADR-0052](../../decisions/ADR-0052-windows-ssh-initiator.md)。无身份时验证了旧空清单的序列化与原摘要；Windows 端额外锁定首次配置和后续刷新都不能发布清单。

共享 Registry 合同：同身份且文件未变不重启远端面；仅改变 owner 发起端后，旧 follower 不能重新握手或获取列表；不同发行版或用户均拒绝，匹配后恢复。该测试在显式指定的 Ubuntu 内以 POSIX IPC 运行，不证明 Win32 remote-2 命名管道或实际发起端运行时。命令及结果见[阶段交付报告](./2026-11-25-windows-ssh-initiator-report.md)。W2 仍缺原生 ACL 与配置读写、路径钉扎与 no-replace I/O、选择持久化与 Win32 多 Host／在飞代次验证；不开放 Windows capability。

接续（基准 `92a7ea1`）：个人配置两条写路径（通用 mutate 与 Helper 安装提交）现在都在请求入口捕获有效发起端身份（`PersonalPaths.initiator` = `registry.remoteInitiator`，来自 `RemoteControlPlane.initiator` 的同一冻结引用），并传给 `savePersonalConfig` 做保存前语义校验与保存后 manifest 投影；租约内 `beforeCommit` 先经 `requireCurrentInitiator` 引用比较，有效身份已换绑的旧请求不得提交。身份不落盘（连接与绑定文件不含该事实），v1/POSIX 形状不变——不传身份时序列化与摘要逐字节一致。独立评审无 Critical/High；唯一诊断项已修：守卫原抛 `RemoteAdmissionError`，Helper 提交处理器只认 `ManifestError`——`requireCurrentInitiator` 改抛 `ManifestError('personal-config-conflict')`，保留引用比较（真实 rebind 必然换引用，含 ABA 换绑换回，按设计 fail-closed；仅本机换绑守卫，不含 Windows 排干或运行时注入）。

验证（基准 `92a7ea1`）：win32 `pnpm lint` / `pnpm typecheck` / `pnpm docs:check` 各 exit 0；`pnpm exec vitest run tests/remote-manifest.spec.ts tests/remote-personal-stat-cache.spec.ts` —— 2 文件 46 通过、6 跳过，exit 0（win32 跳过项不计通过）。Ubuntu 隔离 scratch（Node `24.22.3` x64 / pnpm `11.25.0` / frozen-lockfile 依赖树，`DSH_TEST_FIXTURE_PARENT=/var/tmp`）`pnpm exec vitest run tests/remote-personal.spec.ts tests/remote-personal-ops.spec.ts tests/remote-personal-stat-cache.spec.ts` —— 3 文件 113 通过、0 跳过，exit 0，含新增 store 级身份投影用例、mutate 换绑冲突与同身份成功用例、Helper 提交 `initiator changed` 分支（结构化 `personal-config-conflict`，远端状态 `verified`、Host 注册 `unconfirmed`、文件保持 revision 0）。Registry/compat 与 Windows capability 门禁保持关闭。

接续（基准 `edd83e6`，开发者侧原生文件基础，未接线生产）：新增 `src/compat/windows-file-io.ts`，在经校验的目录对象上提供句柄相对的 Win32 原语——目录经 `pinWindowsDirectoryChain`（由 `pinWindowsDenyPaths` 复用的同一实现）钉扎全链，`GENERIC_READ` + `FILE_SHARE_READ|FILE_SHARE_WRITE`、不授 DELETE 共享：钉住的是目录对象本身的移动，子项改名仍可进行。另持一个经同一规范路径与身份复核的专用父句柄；文件一律以 `NtCreateFile` 相对该父句柄打开（UNICODE_STRING / OBJECT_ATTRIBUTES 经 koffi alloc/encode/address 编排，`OBJ_DONT_REPARSE|OBJ_CASE_INSENSITIVE`，`FILE_OPEN_REPARSE_POINT|FILE_NON_DIRECTORY_FILE|FILE_SYNCHRONOUS_IO_NONALERT`，FILE_CREATE/FILE_OPEN），发布用 `NtSetInformationFile` FileRenameInformation（RootDirectory=父句柄、仅相对文件名、ReplaceIfExists=FALSE）后以同句柄规范路径复核——不存在任何绝对路径回退。暂存句柄 `GENERIC_READ|GENERIC_WRITE|DELETE|SYNCHRONIZE` + 仅 `FILE_SHARE_DELETE`（CREATE_NEW 独占、不授数据共享）；源句柄 `GENERIC_READ|SYNCHRONIZE` + `FILE_SHARE_READ`。守卫覆盖：磁盘文件、非 reparse、非目录、`links===1`、关闭后拒绝、发布后可 `assertAt` 复核、`removeOnClose` 发布后拒绝、目录在存活子句柄时 close 拒绝 `EBUSY`。评审修复一并合入：打开与改名均改为相对已验证目录对象的 NT 调用；`FILE_SYNCHRONOUS_IO_NONALERT` 实测要求 DesiredAccess 显式携带 `SYNCHRONIZE`（否则 Win32 87）；词法名上限 255 UTF-16 单元；单个尾部分隔符归一、重复分隔拒绝；源文件 `\0` 与 `\u00b9\u00b2\u00b3` 字面量修正。

验证（基准 `edd83e6`，Windows x64 真机，隔离 Node `24.22.3` + pnpm `11.25.0`）：`pnpm exec vitest run tests/windows-ssh-file-io.spec.ts tests/windows-ssh-initiator.spec.ts tests/windows-native-adapter.spec.ts` —— 3 文件 50 通过、0 失败，exit 0（file-io 6 用例：词法守卫套件 + 真实 NTFS 套件含暂存写/回读/状态稳定、不替换发布且目标逐字节不变、发布后 `removeOnClose` 拒绝、junction 与多链接源拒绝、普通只读共享并存、父目录钉扎期间 `renameSync` 拒绝、存活子句柄时 close 拒绝）；`pnpm exec oxlint` 三个触及文件 exit 0；`pnpm typecheck` exit 0；`git diff --check` 干净；源文件零 NUL 字节。范围声明：本切片仅为开发者侧 x64 NTFS 文件原语；ARM64、产品接线、ACL、端到端传输均未验收，不接入 capability/PersonalConfig/传输，Windows fail-closed 语义不变。

接续（基准 `0b4beed`，开发者侧原生私有 ACL 原语，仍未接线生产）：新增 `src/compat/windows-private-file-security.ts`——`windowsPrivateFileSecurity(koffi)` 惰性绑定 advapi32：进程所有者经 `OpenProcessToken`（TOKEN_QUERY）+ `GetTokenInformation`(TokenUser) + `ConvertSidToStringSidW` 一次性解析（LocalFree 按返回地址回收）；`withDescriptor` 每次构造 `O:<owner>D:P(A;;FA;;;<owner>)` 自含安全描述符，经 OBJECT_ATTRIBUTES `SecurityDescriptor` 交给内核对象创建——对象诞生瞬间即带 POSIX-0600 等价边界，不存在按路径 chmod 的不安全窗口，0 描述符 fail-closed；`assertPrivate` 从活句柄读取真实所有者与 DACL：所有者须为当前用户、DACL 必须存在且 `SE_DACL_PRESENT|SE_DACL_PROTECTED`（继承 DACL 一律不算私有）、每条 ACE 必须是标准的非继承 ACCESS_ALLOWED 且授予对象限于所有者/SYSTEM/Administrators（重开时的正常可信 Windows 边界）并存在有效的非 INHERIT_ONLY 所有者授权，其余一律 fail-closed `EACCES 'Windows private file security could not be verified'`，SID 不外泄。集成进 `windows-file-io.ts`：`openWindowsFileDirectory(path, { requirePrivate })`（入口捕获布尔值，调用方事后改写对象无法再关闭已校验的 ACL 读取）；所有 `createStage` 走同一代码路径、创建时即挂私有 DACL，打开的暂存句柄与 requirePrivate 仓库内的源句柄一律回证 `assertPrivate`；新增 `createPrivateDirectory`（`NtCreateFile` FILE_CREATE + FILE_DIRECTORY_FILE 带描述符，EEXIST 不收养既有子项，创建后复核规范路径/普通目录/私有 ACL，证明失败时保留并报告该受保护产物、绝不按路径删除）。

验证（基准 `0b4beed`，Win11 x64 NTFS 真机，隔离 Node `24.22.3` + pnpm `11.25.0`）：`pnpm exec vitest run tests/windows-ssh-file-io.spec.ts tests/windows-native-adapter.spec.ts` —— 41 通过、0 失败，exit 0；新增原生用例证明：普通继承 DACL 的目录在 `requirePrivate` 下拒绝；私有目录创建、重复创建 EEXIST 不收养、暂存发布、所有者经普通 Win32 路径回读均通过；`icacls /grant *S-1-1-0:(R)` 授予 Everyone 读后 `openRead` 拒绝（文件按权限仍可读，但私有边界已破）；Windows OpenSSH `9.5p2` 的 `ssh-keygen -y` 接受以该 ACL 发布的一次性 ed25519 夹具私钥（派生公钥与生成的 `.pub` 前两字段一致）。`pnpm lint`/`pnpm typecheck` exit 0；`git diff --check` 干净；源文件零 NUL 字节。范围声明：本切片仅为开发者侧 x64 NTFS 私有 ACL 原语；不构成 ACL 产品/配置集成、模式迁移、安装路径或整体验收门通过；ARM64 未验证，Windows fail-closed 语义不变。

接续（基准 `0231c68`，Windows 个人配置接入私有原语，仍未开放 capability）：`src/remote/personal/windows-config-file.ts`（新增）在既有的 CAS 租约、`RegistryAuthorityLease` 与 v1/v2 分裂格式上接入个人配置——`openWindowsPersonalFiles` 钉扎并要求 `requirePrivate` 的存储目录；仅缺失的父目录经 `createPrivateDirectory` 创建于已存在的直接父级内（EEXIST 竞态容忍，既不递归也不修复/收养既有对象）；每次打开复核目录与文件 ACL（无 stat 缓存），同一活句柄读前后比对 `size/links/volumeSerial/fileIndex/lastWrite/change` 并 `assertAt`；写路径经私有暂存同句柄回读逐字节比对后发布：首建一律 `renameNoReplace`，已存在文件仅在受检私有仓库内经 `replacePrivate`（替换前复核父目录 ACL 并以新源打开验证目标，缺失/不可信目标拒绝）；`publish-unverified` 不删除暂存、`EEXIST/EBUSY` 映射 `personal-config-conflict`。`config.ts` 仅按 `process.platform === 'win32'` 分流：快照、`checkPersonalFileProtection`（`required` 元数据校验）与 `saveValidatedPersonalConfig`（POSIX uid/mode 分支不动）共用同一 pinned 父级，`readSnapshotFull` 强制 `required` 校验堵住"快照已读但 check 容忍缺失"的缺口；`files.check` 目录拼写拒绝（尾部斜杠）。Windows capability 门禁、`RemoteControlPlane`、凭据库、parent/sandbox 权威与 POSIX 存储语义一律未动。

验证（基准 `0231c68`，Win11 x64 NTFS 真机，隔离 Node `24.22.3` + pnpm `11.25.0`）：打磨前 `pnpm exec vitest run tests/windows-ssh-file-io.spec.ts tests/windows-ssh-personal-config.spec.ts tests/remote-manifest.spec.ts tests/remote-personal-stat-cache.spec.ts` —— 57 通过、6 跳过（POSIX 套件按平台跳过）；评审修订（`check` required 语义、`personalFilePath` 目录拼写拒绝、keygen 环境缺失 `context.skip`、尾斜杠用例）后同一命令 57 通过、6 跳过，exit 0。新增原生用例证明：保存自动创建受保护父目录并发布两个分裂存储；有效发起端绑定摘要但不落盘；环境修订 2 受保护替换、侧车停修订 1；陈旧 expectedRevision 冲突不动字节；仅绑定保存修订 3 且环境字节不变（绑定主目录在 fixture 内、配置文件在其外）；`icacls` 授予 Everyone 读后 `loadPersonalManifest(path, previous, initiator)` 拒绝且不复用既有投影、保存同拒；未受保护目录、junction 父级与 bound-primary 内放置拒绝；普通仓库内 `replacePrivate` 拒绝、私有仓库内缺失目标替换拒绝；`ssh-keygen` 缺失时该用例 `context.skip`。Ubuntu WSL scratch（同依赖）`remote-personal`/`stat-cache`/`remote-personal-ops` 首轮 112 通过、1 失败（`remote-personal-ops` R6 期望 `/remote refused the key/` 收到 `the credential secret is missing`，根因未证实）；单文件复跑 78/78 通过，本轮目标三件套 113/113 通过、exit 0，两次结果均记录在案。`pnpm lint`/`pnpm typecheck`/`pnpm docs:check` exit 0；`git diff --check` 干净；源文件零 NUL 字节。范围声明：本切片仅为开发者侧 Windows 个人配置存储接入；不构成 ACL 产品开关、凭据库、传输或任何 Windows capability 验收，fail-closed 语义不变。

接续（基准 `88f0251`，Windows Host 中介的本地 source/sink 接入 remote_copy，仍未开放 capability）：`local-sink.ts` 新增 `windowsLocalTransferPath`/`assertWindowsTransferDestination`/`sameWindowsLocalFileState` 与内部 `WindowsBinarySink`——目标名在钉扎父目录内两次证明缺席（读入 SFTP 数据前与发布前）、`.dsh-staging-<operationId>` 独占暂存且暂存名本身同样受 deny 边界校验、同句柄回读 SHA-256 复核、`renameNoReplace` 原子发布、`publish-unverified` 标记 outcome 不可知、清理经 `removeOnClose`＋句柄关闭＋重开探测；`LocalBinarySink.open` 在 win32 返回同一结构面。`transfer.ts` 的 `BoundLocalSource` 收敛为 `{handle:{read,close},size,isStable}`——POSIX 闭包内保留 mtime/ctime 复核；Windows 经 `openWindowsLocalSource`（钉扎父目录＋`openRead` 单链接非 reparse 源、`source-too-large` 上限、`assertAt`＋状态恒等做稳定复核）；远端→本地发布前重准入对 win32 追加 `assertWindowsTransferDestination` 复核，新出现的 protected 边界在 publish 前拒绝。`windows-file-io.ts` 在 publish 与 removeOnClose 的 renamed 守卫后追加 `assertWindowsHandlePath`——被外部改名搬移的暂存对象不再按其旧名发布或标记删除；`assertWindowsUnprotectedPath` 提取后目标名与暂存名共用同一 deny 校验。POSIX 授权、代码路径与结果语义不变。

验证（基准 `88f0251`，Win11 x64 NTFS 真机，隔离 Node `24.22.3` + pnpm `11.25.0`）：首轮 `pnpm exec vitest run tests/local-sink.spec.ts tests/remote-copy.spec.ts tests/windows-ssh-file-io.spec.ts tests/remote-copy-local-link-classification.spec.ts` —— 29 通过、52 跳过（link-classification 为 POSIX 专属套件按平台跳过）；评审修订（`openWindowsLocalSource` 状态查询/预算拒绝不漏 pin、close 双守卫不覆盖传输结论、displaced 暂存守卫、暂存名 deny 校验）后 `pnpm exec vitest run tests/local-sink.spec.ts tests/remote-copy.spec.ts tests/windows-ssh-file-io.spec.ts tests/windows-ssh-personal-config.spec.ts tests/remote-copy-local-link-classification.spec.ts` —— 33 通过、52 跳过（link-classification 为 POSIX 专属套件按平台跳过），exit 0。新增原生用例证明：真实 NTFS 上的下载提交与同名重复下载 `target-exists`（原字节不变、SFTP 流未再读）、本地上传提交、发布前新增 protected 边界导致 `cancelled`/`admission-changed` 且暂存清除；junction/缺失父级、占用暂存名、设备名/ADS/尾点、deny 大小写变体、暂存名落入 deny 边界、open→publish 间目标出现竞态均拒绝并清理自身暂存；外部 `renameSync` 搬移暂存后 `renameNoReplace`/`removeOnClose` 拒绝且 displaced 对象保留。Ubuntu WSL scratch（同依赖）`tests/local-sink.spec.ts tests/remote-copy.spec.ts tests/remote-local-source-redirect.spec.ts tests/remote-copy-local-link-classification.spec.ts` 68 通过、8 跳过，exit 0；Windows-only 修订不改 POSIX 结果，未复跑。范围声明：本轮是注入 fake SFTP/Registry 的单元级验证，不是真实工具或后端实测；两端 B/C 生产门禁依旧关闭，不做任何 Windows URL/pipeline 假设，不构成 capability、Settings、传输生产接线或 ARM64 验收，fail-closed 语义不变。

接续（基准 `ca7878e`，W2.3/W2.4 后端代次基础）：`SshEnvironmentManager` 的发起端身份在构造时冻结快照（构造器绑定的 factory 不可在新身份下复用旧后端）；`rebind` 遇到 `personalInitiator` 与已绑定身份不一致的 manifest 信封时永久退役该实例——置 `initiatorRetired`、manifest 回到 `UNAVAILABLE_MANIFEST`、启动共享的 `disposeAll` 清理，后续 `capability`/`assertOpen`/`open`/`openSftp`/`openTransferSftp` 一律以固定 `initiator-mismatch` 拒绝且不再触发 factory；A→B→A 复绑不复活。显式 `rebind(undefined)` 仍是临时不可用、不退役。代次查询 `generationOf`/`sftpGenerationOf` 在已关闭时同步返回 `stale`，`openTransferSftp` 的 `live()` 以 `!closed && has(session)` 报告，`openSftp` 对已解析但随后退役的共享 opening 不再交付（解析后再断言开放与未被取代），`open` 在复用既有 opening 后同样再断言。新增用例（fake SFTP factory、personal custody、WSL Ubuntu/Debian 同用户身份）证明：退役后 capability 立即 `initiator-mismatch`、共享/传输/Helper 新请求同码拒绝、共享 opening 竞态拒绝、deployment 清空、两客户端各 dispose 一次、factory 无第三次调用；既有「逐环境 initiator 拒绝」用例补上顶层 `personalInitiator` 使信封一致，继续覆盖 per-environment 守卫。Win32 `pnpm exec vitest run tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts tests/remote-manifest.spec.ts` —— 66 通过、5 跳过，exit 0；lint/typecheck/docs:check exit 0，`git diff --check` 干净。范围声明：这是管理器代次合同的基础修订，不构成 Bridge ACK、live owner/follower 协议、选择持久化或后端产品接线；B/C 生产门禁与 capability 语义不变。

接续（基准 `db5d3aa`，W2.3 受保护选择偏好持久化，仍非产品挂载）：新增 `src/remote/personal/windows-initiator-selection.ts`——`loadWindowsInitiatorSelection`/`saveWindowsInitiatorSelection` 把"发起端偏好"作为个人配置文件旁的 `<config>.initiator.json` 边车写入同一受保护目录：经 `openWindowsPersonalFiles` 句柄原语读写，缺失边车在既有受保护目录内即显式未置（revision 0、`selection: null`，无回退选择）；保存以 CAS 语义在边车旁命名内核租约下进行——`RegistryAuthorityLease` 争用映射 `personal-config-conflict`，存储 revision 与期望值不符同码拒绝且字节不变；choice 为 zod strict discriminatedUnion（`windows-openssh` 或 `wsl`＋`isWslDistributionName` 发行版名），前导 `-` 与夹带 guest `user` 字段的转换输入在受保护写入前以 `invalid-manifest` 拒绝；首次保存仅能在已存在的直接父级内初始化受保护父目录，首次加载遇到缺失受保护目录按 `manifest-untrusted` 拒绝而非创建；文件从不持久化 guest UID/user、不绑定旧授权，仅是"被请求的偏好"——不是有效发起端身份、不打开 capability、无 Settings 界面。既有物理环境/绑定 schema、TS 静态导入与浏览器面均未动。测试并入 `tests/windows-ssh-personal-config.spec.ts`（真实 NTFS、win32-only）：普通配置先行保存后边车缺席读 revision0/null；B rev1 经新打开的 files 复读持久；WSL `Debian 开发` rev2 持久；期望 1 的过期保存拒 `personal-config-conflict` 且字节不变；null rev3 只置空不删文件；配置与绑定两文件字节全程不变；`-Debian` 与夹带 `user` 的 cast 输入 `invalid-manifest`；`icacls` 放宽边车 ACL 后 load 拒绝（不服务回退）而配置仍可读。Win32 `pnpm exec vitest run tests/windows-ssh-personal-config.spec.ts tests/windows-ssh-initiator.spec.ts` —— 27 通过、0 失败，exit 0；lint/typecheck/docs:check exit 0，`git diff --check` 干净。范围声明：仅为受保护偏好持久化的 scoped API——产品集成、重启后对真实 Host 的选择生效、多 Host 在飞代次均未接线；B/C 生产门禁不变。

接续（基准 `5b12f72`，W2.5 产品有效发起端解析与 Host 接线，生产代次/远端准入未验收）：受保护边车现由 `src/remote/initiator/windows-selection.ts`（新增 `resolveWindowsInitiator`）解析为有效身份——`unset`/`B` 即时生效/`wsl` 精确发行版探针＋探针后边车复读拒绝被取代的代次，固定代码与理由、无回退发行版；`wsl-runtime.ts` 新增 `wsl-runtime-probe-failed` 区分"发行版缺席"与"探针子进程失败"。Host 接线：`plane.ts` 的 `RemoteConfig.wslRuntimePaths`、`refreshWindowsPersonal`（configure 令牌串行＋首读观察先按 revision/后端/发行版清场 `windows-initiator-resolving`）、`publishWindowsPersonal`（manifest/digest/快照/冻结身份原子发布，所有结果保持 `platform-deferred`）、`openOwner`/`connectFollower`/`digestForHello` 在 win32 直接缺席；`registry.ts` 在 configure/init/refresh/后台恢复/releaseAuthority 接线该异步刷新；`personal-endpoints.ts` 的 `requirePersonal` 在 win32 拒绝 `remote-personal-unavailable`。运行时代次：`contract.ts` 的 `retireInitiator` 合同与 `bindSshInitiatorRebind`（同引用内换绑、引用漂移永久退役）、`tools.ts` 在捕获身份非空时不构造 POSIX 运行时、`exec.ts` 在 Prep 捕获身份引用并在通知变化瞬间终止在飞命令（B 准入同样比对引用）。真实 NTFS＋真实 v1 命名管道双 Context（owner+follower）覆盖 B→Ubuntu→Debian→unset→B 收敛、同值未观察 CAS ABA、ACL 放宽/畸形边车/畸形个人配置拒绝、owner 接管重解析、configure 废弃在飞解析、绑定运行时即时退役；可选原生用例以 `DSH_TEST_WSL_INITIATOR_PATHS` 显式注入两发行版绝对路径走真实 `probeWslRuntime`。完整命令、计数与原生/替身证据见[交付报告 §4 接续核对](./2026-11-25-windows-ssh-initiator-report.md)。范围声明：这是产品身份解析与 Host 接线的验收切片——Windows remote-2 hello/共享认证、B/C 生产运行时、远端准入在真实后端上的验收、ARM64 仍未完成，生产门禁与 capability 不变。

## W3-B 阶段报告

基准 HEAD `cbf0a10`（W2 提交后，工作区干净）。本轮为受限开发切片：只交付 Windows OpenSSH 命令构造与官方 Helper 控制面校验，未做任何生产启用、TLS PSK、SFTP 或管理面声明。

变更面：

- 新增 `src/remote/initiator/windows-openssh.ts`：`windowsSystem32`（仅接受盘符 SystemRoot，拒绝 UNC/根相对/盘相对/NUL）、`windowsOpenSshCommands`（`System32/OpenSSH` 下 ssh/ssh-keygen/ssh-keyscan 三个绝对路径）、`windowsOpenSshHelperArgs`（alias 白名单、远端 node/helper 必须 POSIX 绝对路径、托管 config 必须盘符绝对路径；argv 为 `-T`、可选 `-F`、BatchMode/StrictHostKeyChecking/ForwardAgent=no/ClearAllForwardings/UpdateHostKeys=no/ConnectTimeout/ServerAlive，尾部 `<alias> '<node>' '--disable-sigusr1' '<helper>'` 单引号转义命令；无 `-M`/`-S` 复用、无 `/dev/null`）。
- `scripts/probe-windows-ssh-initiator.mjs`：`windows-openssh` 分支改用 `windowsOpenSshCommands()` 三个路径，并 `statSync` 拒绝缺失的 `ssh-keyscan`（不发起网络扫描）；新增 `windows-openssh-helper` 分支，恰 6 参 `[alias, node, helper, workspace, digest, platform]`，`probeHelper` 经官方 `SshRpcPeer` 发 `hello`（断言 hash/kind=`node-script`/platform/workspace/无 bootstrapHash）、`heartbeat`、`close` 并各自确认，`SSH_PROTOCOL_VERSION !== 3` 直接拒绝；`main` 改 async。原说明为评审前的 6 参数版本；当前固定为 7 个参数，以本节复跑命令为准。探针 argv 只接受显式操作者输入，无生产挂载、不读取个人凭据。
- 新增 `tests/windows-ssh-initiator.spec.ts`：纯 argv 断言，5 用例，不启动进程、不访问网络。

验证（本机 macOS arm64 / Node 24.18.0 / pnpm 11.25.0，`pnpm_config_verify_deps_before_run=false`）：`pnpm exec vitest run tests/windows-ssh-initiator.spec.ts` —— 1 文件、5 通过，exit 0；`pnpm typecheck` exit 0；`pnpm exec oxlint` 两个新文件 exit 0；`node --check scripts/probe-windows-ssh-initiator.mjs` exit 0；`node scripts/probe-windows-ssh-initiator.mjs windows-openssh` 在 macOS 按设计输出 BLOCKED、exit 2。

可复制的原生验证命令（Windows Node/Electron，连接一次性测试设施）：

```
node scripts/probe-windows-ssh-initiator.mjs windows-openssh-helper <fixture-ssh-config> <alias> <remote-node> <remote-helper> <canonical-workspace> <entry-sha256> <linux|darwin>
```

`<fixture-ssh-config>` 为显式绝对路径的测试专用配置：只含测试 key 与 known_hosts，不 Include 其他文件、不复用用户主配置；探针追加 `IdentityAgent=none`/`IdentitiesOnly=yes`/`IdentityFile=none` 关闭 agent 与默认身份，并在 spawn 前 `statSync` 校验 `ssh.exe` 存在。结束后清理是有界的（peer.close + stdin/stdout destroy + SIGTERM 子进程 + 5s 未关闭即 unref 拒绝），不证明远端所有进程已退出。

评审修复（W3-B 范围，已合入工作区）：`windows-openssh-helper` 参数由 6 增至 7（新增 fixture 配置，经 `windowsOpenSshHelperArgs` 盘符校验后作为 `-F` 传递）；spawn 追加身份固定选项；`SystemRoot` 校验追加 `.`/`..` 段拒绝。剩余 `NOT_RUN` 原生缺口不变。

接续的原生命令探针见 W0。Windows Node 运行已有 TLS PSK 兼容测试通过，包含本机回环握手；这不是经 OpenSSH 的 Helper 流测试。隔离目标的官方 Helper、SSH 流转发、Node/Electron 间的 PSK、SFTP 扩展、Askpass、配置同源和异常清理仍未验收；生产路径和 capability 保持关闭。

接续实测环境（开发者手工验证；IP、登录细节、私有路径与凭据不写入仓库）：Windows 11 x64 真机，PATH 与隔离 SHA-256 校验的 Node 均为 `24.22.3`，System32 `OpenSSH_for_Windows_9.5p2`；对端为独立 VPS 上严格 fixture 配置 + 专用密钥 + 非 root 运行的 Debian x64 `OpenSSH_10.0p2 Debian-7+deb13u4`，主机密钥经用户控制台指纹只读核验后才进入专用 config/known_hosts；官方 Helper 取 `0.2.3-alpha.2` 精确条目，SHA-256 `8cf436d3657343765ea0031bcc6e78edb20580fb9c2595fd7bb08b193021f40e` 与已安装 Host 字节一致。按本节命令实际执行恰 7 参 `node scripts/probe-windows-ssh-initiator.mjs windows-openssh-helper …`，输出 `PASS: official Helper stdio RPC, identity, heartbeat and close acknowledgements`，exit 0。同一专用配置与二进制下的手工集成：仓库 SftpClient v3 完成真实 EXCL 创建、回读、fsync、hardlink 不替换与清理，exit 0；Helper `process.prepare`/`start`/`done`/`wait` 经三路独立 SSH Node Relay（`Duplex.from` 转发）与 TLS 1.2 `PSK-AES256-GCM-SHA384` 完成二进制输入 EOF、stdout/stderr 区分与关闭，exit 0。以上为传输层证明，不是生产 Windows 后端、Electron、工具、管理面或 E2E 验收；生产路径和 capability 保持关闭。

接续（基准 `34c6b41`，W3-B Helper 控制传输适配，仍非产品接线）：新增 `src/remote/initiator/windows-openssh-control.ts` —— `openWindowsOpenSshControl` 经注入的官方 `dsh-ssh` `/protocol` 与 `/schemas`（`typeof import` 类型边界，src 无上游静态运行时导入）在专用 System32 `ssh.exe` 子进程上跑 `hello`/`heartbeat`/`close` 控制面；`windowsOpenSshHelperArgs` 追加 `ControlMaster=no`/`ControlPath=none`/`ControlPersist=no` 杜绝复用既有 multiplex 连接，`fixture: true` 前插 `IdentityAgent=none`/`IdentitiesOnly=yes`/`IdentityFile=none` 仅为显式开发 fixture 隔离身份。`hello` 全字段比对（protocol/kind/hash/executable/workspace/platform/无 bootstrapHash）后启动 `leaseMs/3` 心跳；握手与 close 确认均映射固定错误，不混入子进程 stderr/argv/PSK；`dispose` 幂等、有界（ready 竞态 5s、close 5s、子进程关闭 5s），未获 close 确认不宣称远端清理完成，子进程 kill 不证明远端已清理。错误全部为固定文案。探针 `probeHelper` 复用该适配器（仍恰 7 参、官方模块动态导入）。新增 `tests/windows-openssh-control.spec.ts` 4 例以合成子进程 + 真实上游 `SshRpcPeer` 应答覆盖 argv 形状、hello→heartbeat→close、dispose 幂等、身份错配在用户 RPC 前拒绝、子进程突断后 pending/后续调用固定错误、握手未决时外部 abort 立即拒绝；`windows-ssh-initiator.spec.ts` 补三个 ControlMaster 断言。Win32 `pnpm exec vitest run tests/windows-openssh-control.spec.ts tests/windows-ssh-initiator.spec.ts` —— 24 通过、0 失败，exit 0；lint/typecheck exit 0，`node --check` 探针脚本通过，`git diff --check` 干净。评审修订：dispose 未获 close 确认改为拒绝（不暗示干净远端关闭）、握手原始 peer 错误映射固定 `handshake failed`、pending 竞态用例以 `entered` 门控确认 RPC 已在上游在途（在途 RPC 由上游以固定 `SSH operation cancelled` 拒绝）。实测：经真实 System32 OpenSSH 对既有隔离 Linux 普通用户 fixture 完成一次适配器探针，`PASS: official Helper stdio RPC, identity, heartbeat and close acknowledgements`，exit 0——记为已落地证据（不复跑、不接触 VPS）。本切片仅为控制端口适配器：此前的三路 SSH Relay 与 SftpClient 实测属既有外部传输证明，不是本适配器的生产集成；无 gate/compat/Askpass/Settings 改动，B/C 生产门禁依旧关闭。

接续（基准 `c6b799a`，W3-B Helper TLS-PSK 流端口，仍非产品接线）：`windows-openssh.ts` 抽出共享 `windowsOpenSshSessionArgs`（alias/托管配置校验与固定选项，argv 尾部 `[alias]`），导出 `windowsOpenSshFixtureOptions`，新增 `relaySource`（远端 `createConnection({path, allowHalfOpen:true})` 双工转发，`socket 'end' → process.stdout.end()` 半关闭，不用 `process.exit` 截断数据）与 `windowsOpenSshRelayArgs`（node/root/path 规范化校验，path 须落在 `root/` 之下且无空段/`.`/`..`/控制字符；PSK 不进 argv，无 TCP/SSH 转发）。新增 `src/remote/initiator/windows-openssh-stream.ts` `openWindowsSshStream(child, capability, signal)`：`Duplex.from` 桥接子进程 stdio（child 'close' 不拆桥，缓冲密文尾部仍可流出；'error' 守卫前移到任何早退之前，ENOENT 不致 uncaught）、`stderr.resume()`、持久 noop 错误守卫；`clientPskPlan()` 选 cipher（native `PSK-AES256-GCM-SHA384`/AEAD 回退列表/unsupported 先杀子进程再拒绝）；`tls.connect` 固定 TLS1.2、`pskCallback` identity `dsh-stream`、`allowHalfOpen:true`；握手 10s 有界、调用方 signal 贯穿流生命周期（abort→destroy，close→注销监听＋拆桥＋kill）；`secureConnect` 后 `disableRenegotiation`+`pause` 交付暂停流；全部失败映射固定错误，不含 TLS 内部、stderr 或 PSK。控制适配器新增 `connectStream(endpoint, signal?)`：入口快照字段、`awaitReady` 抽取复用（入口 `throwIfAborted`，预 abort 不再挂于未决 hello）、64-hex capability 校验、`relays` Map ≤32、以 `hello.root` 为根构造 relay argv（fixture 同前插身份三件套）、`disposeOnce` 在既有 5s 上界内并入全部 relay 关闭；兄弟 relay 失败互不影响、无自动重连。探针新增 `windows-openssh-stream` 模式（同恰 7 参）：`process.prepare` 回显进程→三路端点 `Promise.all` 连接→≤128KiB 有界收集器在 `process.start` 前挂观察→stdout/stderr `socket.end()`→stdin `randomBytes(65537)` EOF→`process.done` 校验 `exitCode 0`、signal null、字节精确回环与 stderr `relay\n`；PASS 仅在 dispose 确认后输出，流模式使用独立错误文案。测试：relay argv 引号（含撇号路径）、无转发/复用选项、root 外/遍历/相对/控制字符路径拒绝；root 外端点与非法 capability 在 spawn 前拒绝（`start` 仍 1 次）；hello 挂起下预 abort 的 `connectStream` 立即 AbortError、不产生 relay。Win32 `pnpm exec vitest run tests/windows-ssh-initiator.spec.ts tests/windows-openssh-control.spec.ts` —— 28 通过、0 失败，exit 0；lint/typecheck exit 0，`node --check` 探针脚本与 `git diff --check` 干净。实测：经真实 System32 OpenSSH 对既有隔离 Linux 普通用户 fixture 运行一次 `windows-openssh-stream`，exit 0——官方 hello/heartbeat、3 路 TLS-PSK 流、stdin EOF 后 65,537 字节精确回环、预期 stderr、远端 exit 0 与 close 确认——记为已落地证据（不复跑、不接触 VPS）。范围仍为 Windows Node 对官方 Linux Helper 的传输适配实测：不含 Electron、custody、SFTP 适配或 `remote_bash`/`remote_copy` 实线，SDK 集成仍缺失；无 gate/compat/Askpass/Settings 改动，B/C 生产门禁依旧关闭。

接续（基准 `2836c3d`，W3-B 可复现本机用户态 fixture 实测，仍非生产接线）：此前 VPS fixture 证据为单次「不复跑」落地证据且登录 fixture 从未下发、仓库内无连接材料，无法复现。本轮在同一台 Windows 11 x64 真机上自建可复现 fixture 并完成两轮真实探针。fixture 构造（全部用户态、无 root、无系统包安装、无个人凭据）：Ubuntu WSL2 发行版内以 `apt-get download` 取 `openssh-server`/`openssh-sftp-server`/`libwrap0`（`1:9.6p1-3ubuntu13.20`）并 `dpkg-deb -x` 解压至用户目录，`ldd` 无缺失；sshd 以发行版普通用户运行，`UsePAM no`、仅公钥、`AllowUsers` 仅该用户、禁全部转发、监听 `127.0.0.1` 与 eth0 高端口 32223，一次性 ed25519 宿主密钥与客户端密钥均生成于 fixture 目录。初次放置 `/var/tmp` 被 StrictModes 拒绝（`bad ownership or modes for directory /var/tmp`，世界可写父级），迁往发行版用户主目录后启动成功——StrictModes 强制行为本身记录在案。Debian 用户态尝试的负面结论：OpenSSH 10.x 拆分式 `sshd-session` 要求编译期路径 `/usr/lib/openssh/sshd-session`，无 root 无法满足，故 Debian fixture 不可用；Ubuntu 9.6 单体 sshd 可以非 root 运行。Windows 侧：WSL2 localhost 转发可达监听端口；测试专用 SSH config 置于 `%TEMP%`（仅测试 IdentityFile＋钉死 known_hosts＋IdentitiesOnly，无 Include、不指向用户主配置）。环境事实：经 `/mnt/c` 或 MSYS 写出的文件携带不可解析的沙箱 SID ACE，Windows OpenSSH 严格私钥检查以 `UNKNOWN\UNKNOWN` 拒绝；原生 Node 写出的文件经 `icacls /inheritance:r /grant:r Leo\Leo:F` 收紧后被接受——这是 Windows OpenSSH 私钥 ACL 严格检查的直接行为证据，与 W2 私有 ACL 原语口径一致。Windows System32 `ssh.exe` 以 `BatchMode`＋`StrictHostKeyChecking=yes`＋fixture 身份隔离选项直连认证通过。Helper 部署走生产形状的精确版本 npm 安装：发行版内 `npm install @deepseek-ai/dsh-ssh@0.2.3-alpha.2`（42 包依赖树含原生 addon prebuild），entry SHA-256 `8cf436d3657343765ea0031bcc6e78edb20580fb9c2595fd7bb08b193021f40e` 与 VPS fixture 记录的已发布包字节一致；远端 Node 为发行版内 nvm 安装的 `v24.22.3` 绝对路径，与 canonical workspace 均经 `readlink -f` 核验无符号链接。实测（Git Bash 需 `MSYS_NO_PATHCONV=1`，否则 POSIX 参数被 MSYS 路径转换破坏）：恰 7 参 `windows-openssh-helper` 探针两轮均 `PASS: official Helper stdio RPC, identity, heartbeat and close acknowledgements` exit 0；恰 7 参 `windows-openssh-stream` 探针两轮均 `PASS: official Helper stdio RPC, identity, heartbeat, authenticated stream relay and close acknowledgements` exit 0（process.prepare→三路独立 SSH 通道 TLS-PSK relay、stdin EOF 后 65,537 随机字节精确回环、stderr `relay\n`、远端 exit 0/signal null、close 确认）。意义：首个可从零复现的 B 端传输证据；第二个不同 sshd 实现/版本（Ubuntu 9.6p1 用户态，此前为 Debian 10.0p2）；Helper 首次经精确版本 npm 安装部署而非手工摆放。限制：对端与本机同物理机同 WSL VM——不是独立 Linux/VPS，更不是 macOS；用户态非 root sshd 不是生产服务器部署形态；WSL localhost 转发是 Windows/WSL 特有传输路径；非 Electron；无生产 Provider/SFTP/管理面/SDK/工具接线，无 Askpass；不能替代矩阵中独立 Linux 与 macOS 格。生产路径和 capability 保持关闭。

接续（基准 `4d64f2b` 工作区，W3-B 后端/转移评审收口切片）：后端工厂、Host 精确 artifact、个人安装/测试、控制/relay/SFTP 代次故障与 Host 工具接线的实现边界见 [ADR-0052](../../decisions/ADR-0052-windows-ssh-initiator.md) canonical 小节；`remote_copy` 增加 initiator-reference revocation 包围——入口冻结引用、漂移即 Abort 组合信号，准入回调、普通 I/O、三个发布分支与发布即刻前均复核，已开始 hardlink 的 ACK 不确定仍报 `unknown`/不重放，committed 不回滚。合成 RED→绿证据见[交付报告](./2026-11-25-windows-ssh-initiator-report.md)同名接续段。真实 Ubuntu fixture 的 live E2E 已在本轮执行并通过：生产形状 install/open/hello/heartbeat/SFTP、close ACK、控制/relay/远端 Helper/注入 stdio 故障分代、65,537 字节 TLS relay（长度/字节/SHA-256）、caller abort/clean EOF 不失代、错误 digest 开前拒绝，以及拆分后的 `remote_bash`、Win32 上传、下载三类真实 Registry/admission/verifier/sandbox/SFTP 用例；完整命令、计数与范围限制见[交付报告](./2026-11-25-windows-ssh-initiator-report.md#w3-b-接续核对基准-4d64f2b-工作区评审收口切片)。规定 14 文件最终回归 239 通过、202 跳过、0 失败；最终完整 live 为 8 通过、0 失败、51.02s。最终窄评审收口另关闭 known_hosts 根相对/UNC/ADS/控制字符路径与 sole `@cert-authority` 非直接密钥核验；定向合成 3 文件 40 通过、1 跳过，定向 live install/hello/heartbeat 1 通过、7 跳过，新 Linux source-only scratch 的 POSIX 对照 7 文件 206 通过、4 跳过。该证据仍不是产品 admission 放行；Windows admission、remote-2、产品端点、Electron、独立 Linux/macOS 仍 BLOCKED。

## W3-C 阶段报告

基准 HEAD `4e3c9e7`（W3-B 提交后，工作区干净）。本轮为受限开发切片：只做 WSL 发行版发现与所选发行版内启动校验，不做 WSL 版本验证、依赖部署或 Bridge 实现。

变更面：

- 新增 `src/remote/initiator/wsl.ts`：`wslExecutable`（复用 `windowsSystem32` 盘符校验）；`parseWslDistributions`（只解析成功的 `--list --quiet` stdout：BOM 或无 BOM 的 UTF-16LE 行分隔探测、fatal 解码，逐名校验非空/≤256/无首尾空白/无前导 `-`/无控制字符、无重复，畸形即抛错，不猜本地化文本）；`wslExecArgs`（选中项必须在已安装清单内，否则拒绝并返回 `--distribution <name> --exec <command...>`）。
- `scripts/probe-windows-ssh-initiator.mjs`：移除顶层 `SystemRoot`/`system32` 局部与 `isAbsolute`（helper 各自校验路径）；新增 `wsl-list` 分支输出 `JSON.stringify(names)`，不启动发行版；`wsl` 分支先 `--list --quiet` 得已安装清单、逐个校验所选发行版存在后才在其内执行——`node -e` 打印 JSON 核验 `platform=linux`、版本、POSIX `executable`、非空默认 `user` 与 `/` 起始 `home`，再 `ssh -V`，最后用 `runtime.executable`（而非裸 `node`）做 65537 字节 stdin/stdout 二进制与 EOF 校验。
- `tests/windows-ssh-initiator.spec.ts`：新增 5 用例覆盖 `wslExecutable` 路径、UTF-8/无 BOM UTF-16LE/带 BOM UTF-16LE 三种编码等价解析、空缓冲、畸形清单（首尾空白/重复/NUL/非法 UTF-8）、`wslExecArgs` 精确 argv 与缺席/大小写/前导 `-` 注入拒绝（伪造清单含 `--exec` 也不放行）。纯 fixture，不起进程、不访问网络。

验证（本机 macOS arm64 / Node 24.18.0 / pnpm 11.25.0，`pnpm_config_verify_deps_before_run=false`）：`pnpm exec vitest run tests/windows-ssh-initiator.spec.ts` —— 1 文件、10 通过，exit 0；`pnpm typecheck` exit 0；`pnpm exec oxlint` 新文件 exit 0；`node --check scripts/probe-windows-ssh-initiator.mjs` exit 0；`node scripts/probe-windows-ssh-initiator.mjs wsl-list` 与 `… wsl Ubuntu Debian` 在 macOS 均按设计 BLOCKED、exit 2。

原生验证命令（Windows Node/Electron）：`node scripts/probe-windows-ssh-initiator.mjs wsl-list` 只读枚举；`node scripts/probe-windows-ssh-initiator.mjs wsl "<发行版 A>" "<发行版 B>"` 为两发行版证明（各校验 Linux Node 可执行路径、默认用户/home、OpenSSH、二进制 stdio 与 EOF）。

评审修复（W3-C 范围，已合入工作区）：发行版名校验改为共享 `isWslDistributionName`（`identity.ts` 导出，wsl.ts 两个校验点与持久化 schema 同一条规则，schema 侧同样拒绝前导 `-`）；UTF-16LE 探测追加"奇数索引高字节为 0"判据，使无换行的单条 UTF-16LE 清单（如仅 `Ubuntu`）也能识别，不接受非法编码；新增对应 fixture 用例。剩余 `NOT_RUN` 原生缺口不变。

接续的原生枚举见 W0。现有环境只有一个合格发行版，双发行版 stdio 探针 `NOT_RUN`；WSL 版本判定、产品运行时部署、manifest ACK、Bridge、管理与工具、异常清理与代次隔离均未验收或未实现。Ubuntu 只用于 POSIX 合同测试；不计为 Bridge 或双发行版证据。生产路径和 capability 保持关闭。

接续（基准 `521f84c`，开发期受限运行时预检，仍非 Bridge 部署/协议握手/capability）：新增 `src/remote/initiator/wsl-runtime.ts` 与探针分支 `wsl-runtime <distribution> <absolute-linux-node> <absolute-linux-ssh>`——仅经 `wsl --list --quiet` 与一次 `wsl --distribution <所选> --exec` 联系显式选择的发行版（精确匹配、无默认/回退、无其他进程），发行版内 `realpath` 的 node/ssh/home 须落在 Linux ext 系文件系统魔数上（不证明挂载独占属于该发行版，不主张 Bridge 目录树完整性），`ssh -V` 须成功；回包经 fatal UTF-8＋JSON＋zod strict 校验，`distro` 必须与选择一致且与默认用户形成合法 `wsl` 身份，内核须为 stock `microsoft-standard-WSL2` 后缀，Node 须过保守下限 `^24.22.3 || >=26.13.1`（开发探针口径，非全局发布合同）。四段固定错误码 `wsl-probe-unavailable`/`wsl-distribution-unavailable`/`wsl-runtime-invalid`/`wsl-runtime-incompatible`，不泄露子进程 stderr 或宿主路径；选择三字段在函数入口快照，两次 subprocess 之间的对象突变不影响执行；uid/user/home 被采集并校验但不进入输出。单元用例覆盖 argv 精确形状、SystemRoot 缺失、入口选择捕获、固定错误映射、畸形输出、内核/版本拒绝与支持下限，20 通过 exit 0。

实测（显式授权的开发发行版，非新增信任主体）：`node scripts/probe-windows-ssh-initiator.mjs wsl-runtime <发行版> <发行版内绝对 node> <发行版内绝对 ssh>` —— Ubuntu：Node `v24.22.3`、OpenSSH `9.6p1`、内核 `6.6.87.2-microsoft-standard-WSL2`，PASS exit 0；Debian：Node `v24.22.3`、OpenSSH `10.0p2`、同一 WSL2 内核后缀，PASS exit 0。范围为 dev-only 预检：不部署运行时、不握手协议、不打开 capability；Bridge、发行版内依赖部署、manifest ACK、异常清理与 Windows Electron/macOS 门禁依旧 BLOCKED。探针启动两次发行版均顺序进行且随即退出，不保留服务。

W3-C 接续（基准 `3c9b2cf`，slice 1：显式 WSL2/版本选择与独立 Linux 部署 substrate，仍未实现 Bridge）：`wsl.ts` 现在共享 fatal UTF-8/UTF-16LE 列表解码，`isWslUserDistribution` 精确排除 docker-desktop/rancher-desktop/podman-machine 系统发行版，`parseWslDistributionVersion` 丢弃本地化表头并仅按 2 个以上横向空白分列解析数据行；名称严格区分大小写，`Distro`/`Distro Tools` 不前缀匹配，重复、缺行、额外列和非法版本均拒绝。`probeWslRuntime` 顺序固定为 quiet 清单与缺席/系统发行版拒绝、verbose 版本判定（WSL1 在执行前拒绝）、再进入所选发行版做既有 Linux 内核与运行时事实检查；成功路径恰 3 次 `wsl.exe` 调用，缺席或系统发行版恰 1 次。定向 spec 覆盖 UTF-16/本地化表头/大小写/空格陷阱/畸形 verbose/WSL1/系统发行版零 exec。

同一接续新增 `runtime/wsl-bridge/` 独立 npm 制品，只钉 `0.2.3-alpha.2`：Cordis `4.2.0-alpha.1`、`dsh-ssh`/`dsh-fs-ssh`/`dsh-sandbox-ssh`/`dsh-subprocess-ssh`/`dsh-session-projection`/`dsh-sandbox-policy` 六个 `0.2.3-alpha.2` 包与 zod `4.6.7`；不修改全局 compat allowlist，也不声称其他 DSH release 适用于 W3-C。npm v3 lock 有 72 个 resolved 包（含 root 共 73 项），全部有 integrity 与 registry URL，无 `@deepseek-ai/dsh` CLI；peer closure 拉入 `dsh-subprocess-local` 与 `node-pty@1.2.0-beta.15`——这不是直接依赖，但 npm peer 语义要求它。实测在用 `--ignore-scripts` 安装的生成树中 `require('node-pty')` 成功（`spawn` 为 function），未全局启用 install scripts。

`runtime/wsl-bridge/bootstrap.cjs` 是 Node stdlib-only trusted bytes，以 `node -e <source> -- install|launch <json>` 执行；install 从有界 stdin 读取 UTF-8 `{entry,packageJson,lockfile}`，在规范 home 下 `.dsh-wsl-bridge/<32-hex-generation>` 新建 0700 代次，不覆盖、不删除、不复用旧树，写 owner 文件后仅以钉住 Linux Node 执行显式 npmCli `ci --ignore-scripts --include=optional --no-audit --no-fund`。npm 实测拒绝同一路径同时作为 user/global config（`double-loading config "/dev/null"`），因此实现保留 `--userconfig=/dev/null`，并把 globalconfig 指到生成树内一个空 owner 文件；这是对本计划原字面命令的唯一偏离，隔离语义等价但拼写不同。安装后校验 lock 逐字节不变、直接 provider `name/version`、同一 device、ext 魔数、属主/mode/硬链接/特殊文件/内部相对 symlink/规模上界，并用 `O_NOFOLLOW`+`fstat` 身份核对后哈希确定性树记录。launch 先复核精确 runtime/SSH facts、父目录与代次的 private/canonical 状态及 Host-held tree digest，再只导入该代次 `bridge.js`；stdin 留给 Bridge。该 digest 是损坏/漂移检测，不是 broker attestation，也不能防御检查与 load 之间同一 Linux uid 的改写。

`src/remote/initiator/wsl-deployment.ts` 提供 `WSL_BRIDGE_RELEASE`、strict pin parser、`wslBridgeLaunch` 与 `initializeWslBridge`；后者入口快照 `{distribution,node,ssh,npmCli}`，probe 后强制发行版一致，安装 stdin/stdout 有界且超时数分钟，错误只映射固定码。显式命令形状为 `node scripts/initialize-wsl-bridge.mjs <distribution> <linux-node> <linux-ssh> <linux-npm-cli-js>`，成功只打印 strict `{id,treeSha256}`。repair/update 的语义是显式再创建一个全新 generation；没有自动修复、静默安装、sidecar 变更或旧树删除。

slice 1 实测只使用 fake Bridge bytes（`export {}`），不是 live Bridge：Windows `wsl.exe` 对 `node -e` trusted bootstrap argv 的引用/quoting 在 Debian 用户发行版中实际成立；install exit 0，receipt id `57c41f5288f51cac68c232c4db29f823`、treeSha256 `7d72f75d2ea8aa5ec80d07b5451b558baebc5181fc9a60c832d40525092b1d3e`；launch 以同一 pin exit 0、stdout/stderr 为空。该生成树约 11,440 个条目、108,023,739 字节。slice 1 合并定向 RED→GREEN 后 `tests/windows-ssh-initiator.spec.ts` 与 `tests/wsl-deployment.spec.ts` 共 39 通过/0 失败。Bridge bundle/entry、真实协议握手、manifest ACK、发行版变更路径、管理/工具接线、异常清理、Settings/Electron/capability 与其他 DSH release 仍未实现或未验收；本节不主张这些项目可用。

## W4 阶段报告

本机验证与制品证据、评审闭环及发布决定汇总于[阶段交付报告](./2026-11-25-windows-ssh-initiator-report.md)。支持平台、DSH 版本合同与 CHANGELOG 均未改；Windows capability 门禁保持关闭。

接续（基准 `2771bda`，W4 合格回归首跑，生产代码未动）：Win32 顺序链 `compat:check`/`lint`/`typecheck`/`build`/`licenses:check`/`docs:check`/`pack:check`/`smoke:packed` 各 exit 0（打包 338 成员、smoke 122 通过、1 Windows ACL runner 环境跳过）；`pnpm test` exit 1 —— 2399 通过、509 跳过、1 失败（`remote-local-source-redirect` 的 `symlinkSync` EPERM，本机无符号链接特权）。Ubuntu WSL scratch（816 个受控文件与 HEAD 逐字节一致）`pnpm build` exit 0、`pnpm test` exit 1 —— 2776 通过、131 跳过、2 失败：scratch git `2.43.0` 缺 `worktree add --relative-paths`（环境版本缺口）；follower-add 计时断言满载墙钟抖动（隔离复跑通过）。三处测试可移植性修订（junction、relative-format `git config` 对、`performance.now()`），定向复验 Win32 20 通过/3 跳过与 Ubuntu 25 通过/1 跳过均 exit 0；未做第二次全量套件，拒绝与跳过均未放宽。

接续（基准 `db5d3aaa89132074868eda5c9380b27f501b0cca`，W4 合格回归独立终跑，源代码与文档未动）：被测代码即 HEAD `db5d3aaa`，冻结依赖。Ubuntu WSL scratch `/var/tmp/mrw-wsl/src` 先按 git-blob SHA-1 清单与 HEAD 逐文件核对——823/823 个受控 blob 全等后开跑（仅同步落后的 17 个跟踪文件，无删除/安装/无关产物）。环境：Win11 x64 与 WSL Ubuntu Linux x64 双端 Node `v24.22.3`、pnpm `11.25.0`（Windows 经隔离 shim）。Win32：`pnpm build` exit 0（62 ESM 文件）；`compat:check`/`licenses:check`/`pack:check`/`docs:check` 各 exit 0；`smoke:packed` exit 0——122 通过、1 跳过（Windows ACL runner 因 MSIX `pwsh`（Microsoft.PowerShell_7.7.0.0）不可用而环境跳过，不构成 packed SSH 证明）。`pnpm test` 首跑 ELIFECYCLE 失败——退出码因输出管线截断不可复原（明确不记 0）：2428 通过、509 跳过、4 失败横跨 2 个文件；已辨识文件为 `working-directory.e2e.ts`（confined Windows 子进程内 `MODULE_NOT_FOUND`），第二文件名因截断未知；当时 `pack:check`/`smoke:packed` 在仓库内 `.dsh-smoke` 并发执行 `dsh plugin add`，因果关系未证实。受影响文件隔离复跑 7 通过/1 跳过 exit 0；顺序全量复跑 exit 0——158 文件、2432 通过、509 跳过，计数与首跑完全对账（2428+4=2432）。首跑 4 个失败未在顺序复跑复现：已辨识文件隔离通过、第二文件名未知，根因未证实，仅记不复现事实、不归因并发。Ubuntu WSL：`pnpm build` exit 0；`DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm test` exit 0——174 文件、2797 通过、144 跳过。以上为合格开发回归：不构成 Linux/macOS 原生矩阵验收（macOS 仅历史会话证据），不构成 Electron 验收；整体门禁状态不变。

接续（基准 `2836c3d`，真实 Host 启动路径环境建立，非 capability 证据）：deepseek-harness 源码仓库存在于本机开发目录（`master` 处于 `0.2.3-alpha.2` release 合并提交，工作区干净）；依赖修复后 `pnpm dsh --help` 可用，`run-gates` 8 项通过、389 个 client 制品。插件在 HEAD `2836c3d` 以 `pnpm build` 构建（62 ESM 文件）并打包 tarball，在隔离临时 `DSH_HOME` 的 web profile 中经 `dsh plugin add` 安装成功（profile 捆绑 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app` 与本插件），`dsh web` 达到 ready URL 且无 incompatibility 警告后正常终止。这验证了 Windows Node web Host 的真实插件加载路径——是后续真实验收的入口设施，不构成 SSH capability、Electron、远程连接或任何 B/C 门禁证据；矩阵格状态不变。

## 恢复与验收

从本计划、阶段提交及证据继续；接续前核对 `git status --short --branch`、HEAD 和对应 Exit Gate。真实目标使用授权的一次性测试设施，不读取或复用个人 SSH 凭据。不能验证的后端继续关闭；不阻塞其他不依赖该证据的阶段。

W3-C slice 2 当前实现边界：已加入专用 stdio WSL Bridge 线协议、Linux 入口与 POSIX 管理器桥接、Windows 客户端运行时和单文件 `lib/wsl-bridge.js` 构建；控制面现在只在受信 pin 存在、Bridge ACK 成功、configure token 仍当前、受保护边车 revision/choice 与个人文件身份/digest 复读未变后发布 `windows-initiator-runtime-wired`。Host 合成测试覆盖 owner/follower 同 digest、稳定复用、slot loss 清除和 delayed-ACK 边车竞态 fail-closed；工具侧仅有同一 initiator 引用的 WSL runtime 选择分支，既有 `ready` 条件仍阻止 Windows 挂载。显式双发行版 fixture live 已 PASS（见下文），但仍未做生产准入、独立 Host/Electron、发行版迁移/重连矩阵或 capability 验收；Windows SSH admission、remote-2、Settings/Electron/capability 仍关闭。

W3-C live suite/preparation 已完成显式双发行版 fixture PASS（有限）：准备脚本不改原 32223 sshd/config/service，在 32225 新建 loopback-only 用户态 sshd，新 authorized_keys 仅含两条测试公钥；config 允许 `AllowStreamLocalForwarding local`，并因该 Ubuntu OpenSSH build 对 Unix socket 也检查 local forwarding 权限而设置 suite-only `AllowTcpForwarding local`，无 remote/reverse forwarding、Bridge 无 TCP listener，agent/X11/tunnel 关闭。最终 `tests/wsl-bridge-runtime.live.e2e.ts` 为 1 文件、7 通过、42.24s、exit 0，覆盖真实 ACK/plane/runtime、直接 Helper/SFTP、测试组合内 admission/copy/bash、hostname mismatch、stdout cut 与精确 guest SIGKILL；详细命令、digest、计时和限制见[交付报告 §4](./2026-11-25-windows-ssh-initiator-report.md#w3-c-live-fixture-核对显式双发行版-pass有限)。这不是生产 admission/capability、Settings/Electron、独立 Linux host 或迁移/重连矩阵验收；`initialize-wsl-bridge.mjs` 同步透传 re-export 的 `WslRuntimeError` 固定码。

W3-C 收尾接续（基准 `4306e46`）：关闭确认诊断与 Win32 deferred 工具请求防重拨守卫已接入，真实 fixture 补足了 guest 精确 Bridge SIGKILL（Ubuntu/Debian）、stdout-cut idle Helper、Debian scoped terminate 后显式 refresh 的正向恢复/重启证据、fixture generation 切换、foreign pin 拒绝与 owner/follower late-ACK re-read 竞态证据。持久语义以 [ADR-0052](../../decisions/ADR-0052-windows-ssh-initiator.md#w3-c关闭确认恢复与代次保留) 为准；命令、矩阵、计时、失败历史和限制以[交付报告收尾核对](./2026-11-25-windows-ssh-initiator-report.md#w3-c-收尾核对基准-4306e46)为准，本计划不复制证据。命令中的占位符、`wsl-bridge-live-setup` 与 fixture wrapper 均属显式测试组合，不是安装介质、个人凭据来源或生产支持矩阵。生产门禁、Windows admission/capability/remote-2、Settings/i18n/Electron、独立 Linux/macOS/ARM64、installed profile 与上游/POSIX 行为均不变；本计划仍留在 active，不做 plan migration，后续阶段继续有效。
