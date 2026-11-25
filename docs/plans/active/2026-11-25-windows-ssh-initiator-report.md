# Windows SSH 发起端阶段交付报告

## 1. 结论

此分支完成 POSIX 共用接缝与有序准入，补齐控制面的发起端身份投影（配置、刷新、owner hello 与共享摘要）、x64 NTFS 受保护原语上的 Windows 个人配置存储与 `remote_copy` 本地 source/sink 单元级接入，以及 B/C 开发探针；没有交付完整原生 Windows SSH 支持。B 与 C 都未由产品入口启用，两个生产门禁均保持关闭，无 Settings 面。没有 Windows Node、Electron、Rivetdeck、WSL1、WSL2 或 Windows OS 版本的新增支持声明；远端 Windows 仍不支持。继续按[专项计划](./2026-11-25-windows-ssh-initiator.md)恢复，设计仍为 [Proposed ADR-0052](../../decisions/ADR-0052-windows-ssh-initiator.md)。

## 2. 架构与实际范围

现有 POSIX `SshEnvironmentManager` 挂入共享 runtime 合同，仍复用官方 Provider、连接、Helper 检查与 SFTP。新增 `connectionFactory`、`sftpFactory` 接缝；发起端身份经 `RemoteLiveConfig.initiator` 进入共享控制面，空清单也携带同一摘要，字段分工见 [ADR-0052](../../decisions/ADR-0052-windows-ssh-initiator.md)；旧 POSIX manifest 不含新字段，不迁移授权。Windows 独立命名的 remote-2 IPC 端点仅是基础，未开放 Windows 控制面。未复制 Registry、远端工具或沙箱，未修改上游包。

B 已具 Windows OpenSSH Helper 控制与 TLS-PSK 流适配器，并在隔离 Linux fixture 验证；尚未挂入生产 Provider/SFTP/管理链路。C 已具显式发行版发现、二进制 stdio 和双发行版运行时预检，尚无生产 Bridge。当前适配器探针只随检出源码使用，不进入 npm 制品。

## 3. 阶段交付

| 阶段 | 状态 | 提交 | 证据 | 遗留问题 |
| --- | --- | --- | --- | --- |
| W0 | BLOCKED | `013f59d` | 两版上游发包源码比较完成；接续原生探针原始输出见[计划 W0](./2026-11-25-windows-ssh-initiator.md#w0-阶段报告) | 完整门禁未过 |
| W1 | PASS（共用接缝、本机回归） | `4a4bd02` | 真实 Cordis/provider 挂载合同、SFTP 注入、关闭/准入用例 | 非全平台矩阵 |
| W2 | BLOCKED | `cbf0a10`、`edd83e6`、`2771bda`、`0b4beed`、`0231c68`、`88f0251`、`521f84c`、`34c6b41`、本批 | 发起端身份投影与 POSIX IPC owner–follower 合同通过；x64 NTFS 钉扎目录的句柄相对文件原语（相对打开／独占暂存／不替换发布）及创建时受保护所有者 DACL 的私有文件/目录 ACL 原语（含 `icacls` 放宽拒绝、`ssh-keygen -y` 接受）真机验证，Windows 个人配置已按平台分流接入该原语（受保护目录内句柄读写、首建不替换、受检私有仓库内受保护替换、ACL 放宽使投影失效），remote_copy 本地 source/sink 亦按平台分流接入（钉扎句柄源稳定复核、所有者保护暂存与句柄不替换发布、重准入 protected 边界复核、displaced 暂存拒绝；fake SFTP/Registry 单元级证据），发起端选择偏好的受保护持久化 API 已落地（受保护目录内 `.initiator.json` 边车、命名内核租约 CAS、schema 拒绝前导 `-` 与 guest `user`、缺席即显式未置无回退、边车 ACL 放宽拒绝），见[计划 W2](./2026-11-25-windows-ssh-initiator.md#w2-阶段报告) | 偏好仅是持久化 scoped API：产品集成、重启后对真实 Host 的选择生效、传输生产接线、切换及 Win32 多 Host 在飞代次未完成 |
| W3-B | BLOCKED | `4e3c9e7`、`246577e` 的评审修订、`c6b799a`、`db5d3aa` | 原生命令探针与 Windows Node TLS 本机回环通过；经 OpenSSH 的官方 Helper 探针、SftpClient 与三路 TLS Relay 已在测试设施实测通过；注入官方 protocol/schemas 的 Helper 控制传输适配器（hello/heartbeat/close、固定错误、有界 dispose）及其 TLS-PSK 流端口（relay argv 路径归属校验、`connectStream` 有界接入、逐流 capability 认证）经合成 peer 单测与真实 System32 OpenSSH fixture 探针各一次验证（见[计划 W3-B](./2026-11-25-windows-ssh-initiator.md#w3-b-阶段报告)） | 以上为传输证明，仍缺 Electron、生产接线、Personal SSH 适配、SDK 集成与管理面 |
| W3-C | BLOCKED | `246577e`、`ca7878e` | 原生只读枚举与精确选择校验通过；绝对路径 Node + 65537 字节 stdin/stdout 探针已在 Ubuntu 与 Debian 双发行版通过（见计划 R0 接续）；开发期受限运行时预检（`wsl-runtime`，精确选择＋规范路径＋ext 系魔数＋stock WSL2 内核＋Node 下限）在两发行版实测 PASS | Bridge、发行版内依赖部署、协议/ACK、管理、重连和清理仍未验收 |
| W4 | BLOCKED | `b7816f8`、本报告提交 | `db5d3aaa` 合格回归终跑：Win32 六项检查全 exit 0、`smoke:packed` 122 通过/1 ACL runner 环境跳过、全量测试顺序复跑 exit 0（2432 通过/509 跳过；首跑并发 pack/smoke 下 4 失败/2 文件，已辨识一例 `MODULE_NOT_FOUND`，未在复跑复现，根因未证实）；Ubuntu WSL scratch 823/823 blob 核对一致后 build/test 各 exit 0（2797 通过/144 跳过），见[计划 W4](./2026-11-25-windows-ssh-initiator.md#w4-阶段报告) | 合格开发回归非 Linux/macOS 原生矩阵或 Electron 验收；Windows Settings、端到端矩阵与正式放行未完成 |

## 4. 实际测试与退出验收

macOS arm64，DSH `0.2.3-alpha.2`，隔离 Node `24.22.3`，pnpm `11.25.0`；`pnpm_config_verify_deps_before_run=false` 仅修正本机 store 前置核验（原因见专项计划 W0）。以下 W4 广扫基于 `4e3c9e7` 加当时 W3-C 未提交变更；后续评审修订及 locale 使用定向复验，不把旧全量结果改为全绿。

| 项目 | 结果 |
| --- | --- |
| `pnpm compat:check` / `lint` / `typecheck` / `build` / `licenses:check` / `docs:check` | PASS，各 exit 0 |
| `pnpm test` | FAIL，exit 1；2759 通过、134 跳过、1 失败，170 文件通过、8 跳过、1 失败；失败原因是新增错误码缺翻译，见评审 |
| 修正后 `pnpm exec vitest run tests/locale-parity.spec.ts tests/windows-ssh-initiator.spec.ts tests/remote-manifest.spec.ts tests/remote-personal.spec.ts tests/ssh-environment.spec.ts` | PASS，5 文件 114 通过、0 跳过，exit 0；同一修正树 lint、typecheck、探针语法、docs:check exit 0 |
| `pnpm pack:check` / `pnpm smoke:packed` | PASS，均 exit 0；实际 tarball 安装 battery 136 项通过，未验证不存在的 Windows Bridge 产物 |
| `pnpm smoke:compose` / `pnpm smoke:behavior` | PASS，均 exit 0，分别 58 / 137 项通过 |
| 真实 SSH 用户旅程、Linux/macOS 完整原生回归 | NOT_RUN；本机测试/冒烟不能计为跨平台或真实 SSH E2E |
| Windows Node/Electron × B/C、Windows 到 Linux/macOS、Windows ACL/NTFS、双发行版 WSL、多 Host 切换 | BLOCKED / NOT_RUN；本机为 macOS，仓库无 self-hosted runner，托管 CI 现有 Windows 车道未在此分支执行 |

最终检查：架构 A 只满足共用 POSIX 接缝与 out-of-tree 约束；B/C、Windows 远端功能 D 和发布质量 E 的实机项均未通过。文档交付覆盖 ADR、计划、阶段报告和验收状态，不发布未存在的 Windows 设置操作指南。支持平台、DSH 版本合同和双语 CHANGELOG（只记录已发布内容）未改；未新增模式或放宽 capability。

### 接续验证（基准 `6e8957b`）

Windows x64 原生进程加显式指定的 Ubuntu 发行版内 Linux x64 scratch（`wsl.exe --distribution Ubuntu --exec`，不作默认发行版或 Bridge 证据）；Node `24.22.3`（官方压缩包，SHA-256 校验后隔离解压），pnpm `11.25.0`。Linux 侧 `pnpm install --frozen-lockfile` 通过供应链核验与构建脚本；未改系统默认 Node，未绕过 lockfile 或前置核验。

| 项目 | 结果 |
| --- | --- |
| Windows OpenSSH 命令探针 / WSL 只读枚举 | PASS，各 exit 0；原始输出见[计划 W0](./2026-11-25-windows-ssh-initiator.md#w0-阶段报告) |
| Windows unit / contract | PASS：`pnpm exec vitest run tests/remote-manifest.spec.ts tests/remote-personal-stat-cache.spec.ts tests/remote-personal-ops.spec.ts tests/remote-registry.spec.ts tests/ssh-environment.spec.ts` exit 0，4 文件通过、1 跳过，64 通过、95 跳过；三个触及文件复跑 exit 0（46 通过、81 跳过）。win32 上跳过项不算通过。`pnpm typecheck` exit 0 |
| POSIX contract / Registry owner–follower integration | PASS：`pnpm exec vitest run tests/remote-personal-ops.spec.ts tests/remote-personal-stat-cache.spec.ts tests/remote-manifest.spec.ts` exit 0，126 通过、1 跳过（win32 专属用例按设计跳过）；Linux/macOS 完整原生矩阵未跑 |
| Windows Node TLS PSK 合同与本机回环 | PASS：`pnpm exec vitest run tests/ssh-stream-ciphers.spec.ts` exit 0，13 通过；非经 OpenSSH 的 Relay，非 Electron |
| compat / lint / build / licenses / pack / packed smoke / docs | PASS，各 exit 0；`pnpm smoke:packed` 122 通过、1 跳过（MSIX pwsh 无可用 ACL kernel runner）；非 Windows SSH 制品验证 |
| Windows 配置 ACL / NTFS no-replace / Windows remote-2 / 双发行版 WSL stdio / Electron / Helper / 真实 SSH E2E | NOT_RUN：ACL、no-replace、Win32 remote-2 尚未完成实现或验收；双发行版、Electron、Helper 与真实 SSH 缺对应环境，见 §6。未复跑全量 Windows 套件 |

scratch 首轮未设 `DSH_TEST_FIXTURE_PARENT`，11 个 fixture 环境准备失败（不计入 PASS）；改设合格的 `/var/tmp` fixture 路径后同批全部通过。pnpm lockfile 与前置核验均未绕过。

接续核对（基准 `c7cb184`）：Windows 真机环境与 PATH/隔离运行时、原生探针原始输出与退出码、六文件 vitest 复跑计数（含一次真实命名管道 remote-2 hello）、测试修正与 VPS/fixture 状态见[计划 R0 恢复核对](./2026-11-25-windows-ssh-initiator.md#r0-恢复核对基准-c7cb184)；本文不重复证据。

接续核对（基准 `edd83e6`）：Windows x64 原生 NTFS 句柄相对文件原语（专用父句柄 + `NtCreateFile`/`NtSetInformationFile` 相对打开与发布）与 W3-B 传输层实测（官方 Helper 7 参探针、SftpClient v3、三路 SSH Relay + TLS PSK Helper 流程）的证据、复跑计数与范围声明见[计划 W2](./2026-11-25-windows-ssh-initiator.md#w2-阶段报告)与[计划 W3-B](./2026-11-25-windows-ssh-initiator.md#w3-b-阶段报告)接续记录；本文不重复证据。实测缩窄了 §6 的实物阻塞（隔离 SSH fixture 与双发行版 Linux Node 已具），不改变任何一行门禁状态。

接续核对（基准 `2771bda`，W4 合格回归首跑）：Win32 顺序链 `compat:check`/`lint`/`typecheck`/`build`/`licenses:check`/`docs:check`/`pack:check`/`smoke:packed` 各 exit 0（打包 338 成员、smoke 122 通过、1 Windows ACL runner 环境跳过）；`pnpm test` exit 1 —— 2399 通过、509 跳过、1 失败：`remote-local-source-redirect` 的 `symlinkSync` EPERM（本机无符号链接特权/Developer Mode，环境限制）。Ubuntu WSL scratch `pnpm build` exit 0 后 `pnpm test` exit 1 —— 2776 通过、131 跳过、2 失败：`worktrees-metadata` 因 scratch git `2.43.0` 无 `worktree add --relative-paths`（git ≥2.48 才支持，环境版本缺口，非原生 Linux 结果）；`remote-follower-add-timeout` 计时断言 `3942ms<5500ms` 为满载并行下的墙钟抖动（隔离复跑 6225ms 通过，根因未证实）。测试可移植性修订三处：win32 重定向改 junction（目录重定向语义不变，免特权）、relative-format 用例改以 `git config` 显式构造同一不支持配置对（免 2.48 fixture CLI，拒绝语义不变）、计时断言改 `performance.now()` 单调钟（6000ms 延迟与 5500ms 断言不变）。定向复验：Win32 `pnpm exec vitest run tests/remote-local-source-redirect.spec.ts tests/worktrees-metadata.spec.ts` —— 20 通过、3 跳过，exit 0；Ubuntu scratch `pnpm exec vitest run tests/remote-follower-add-timeout.spec.ts tests/worktrees-metadata.spec.ts tests/remote-local-source-redirect.spec.ts` —— 25 通过、1 跳过，exit 0。未做第二次全量套件；无真实 SSH E2E PASS。

接续核对（基准 `0b4beed`，W2.1 私有 ACL 原语）：新增 `src/compat/windows-private-file-security.ts` 并在 `windows-file-io.ts` 接线——创建时受保护所有者 DACL（POSIX-0600 等价）、活句柄所有者与 DACL 复核（重开可信 SYSTEM／Administrators）、`requirePrivate` 入口布尔捕获与 `createPrivateDirectory` 独占创建；真实 NTFS 用例证明继承 DACL 目录拒绝、Everyone 读授权后 `openRead` 拒绝、`ssh-keygen -y` 接受以该 ACL 发布的夹具私钥，`pnpm exec vitest run tests/windows-ssh-file-io.spec.ts tests/windows-native-adapter.spec.ts` 41 通过 0 失败，lint/typecheck exit 0，详见[计划 W2](./2026-11-25-windows-ssh-initiator.md#w2-阶段报告)。仅为开发者侧 x64 原语，不构成产品/配置/安装/ARM64/整体验收门通过；无真实 SSH E2E PASS。

接续核对（基准 `0231c68`，W2.1 个人配置接入）：`windows-config-file.ts`（新增）使 Windows 个人配置在既有的 CAS 租约与 v1/v2 分裂格式上改经受保护私有目录的句柄原语读写；`config.ts` 仅平台分流，POSIX 存储语义与 capability/凭据/权威门禁未动。打磨前 Win32 定向 57 通过、6 跳过；评审修订（`check` 增加 `required` 必填语义堵缺失缺口、`personalFilePath` 拒绝目录拼写、keygen 缺失 `context.skip`、尾斜杠拒绝用例）后同口径 57 通过、6 跳过，exit 0；Ubuntu WSL 首轮 112 通过/1 失败（R6 `credential secret is missing`，根因未证实）、单文件复跑 78/78、修订后三件套 113/113 通过；lint/typecheck/docs:check exit 0，详见[计划 W2](./2026-11-25-windows-ssh-initiator.md#w2-阶段报告)。不构成 ACL 产品开关、凭据库、传输或任何 Windows capability 验收；无真实 SSH E2E PASS。

接续核对（基准 `88f0251`，W2.2 remote_copy 本地 source/sink）：`local-sink.ts` 新增内部 `WindowsBinarySink` 与三个共享函数，`LocalBinarySink.open` 在 win32 分流；`transfer.ts` 的 `BoundLocalSource` 收敛为 `{handle:{read,close},size,isStable}` 并新增 `openWindowsLocalSource`，远端→本地发布前重准入对 win32 追加 protected 边界复核；`windows-file-io.ts` 在 publish/removeOnClose 追加 displaced 暂存句柄路径守卫。POSIX 授权、代码路径与结果语义未动。Win32 `pnpm exec vitest run tests/local-sink.spec.ts tests/remote-copy.spec.ts tests/windows-ssh-file-io.spec.ts tests/windows-ssh-personal-config.spec.ts tests/remote-copy-local-link-classification.spec.ts` —— 33 通过、52 跳过（link-classification 为 POSIX 专属套件按平台跳过），exit 0；Ubuntu WSL 同依赖批次 `tests/local-sink.spec.ts tests/remote-copy.spec.ts tests/remote-local-source-redirect.spec.ts tests/remote-copy-local-link-classification.spec.ts` 68 通过、8 跳过，exit 0（Windows-only 修订未复跑）；lint/typecheck/docs:check exit 0，`git diff --check` 干净，详见[计划 W2](./2026-11-25-windows-ssh-initiator.md#w2-阶段报告)。范围为注入 fake SFTP/Registry 的单元级证据，非真实工具或后端实测；两端 B/C 生产门禁依旧关闭，无 Windows URL/pipeline 假设。本会话另执行一次突断 Helper 失联探针：Helper hello/prepared 保留完成后，后续 SSH 校验超时、无清理结论——记为 NOT VERIFIED。无真实 SSH E2E PASS。

接续核对（基准 `521f84c`，W3-C 开发期受限运行时预检）：新增 `src/remote/initiator/wsl-runtime.ts`、探针分支 `wsl-runtime <distribution> <absolute-linux-node> <absolute-linux-ssh>` 与 spec 用例。预检仅经 `wsl --list --quiet` 与一次 `wsl --distribution <所选> --exec` 联系显式选择的发行版（精确匹配、无默认/回退、无可替换启动器路径；distribution/node/ssh 在选择字段入口快照，两次 subprocess 间对象突变不影响执行）；发行版内 `realpath` 的 node/ssh/home 须落在 Linux ext 系文件系统魔数上（不证明挂载独占属于该发行版，不主张 Bridge 目录树完整性），`ssh -V` 须成功；回报经 fatal UTF-8＋JSON＋zod strict 校验，`distro` 须与选择一致且与默认用户形成合法 `wsl` 身份，内核须为 stock `microsoft-standard-WSL2` 后缀，Node 须过保守下限 `^24.22.3 || >=26.13.1`；四段固定错误码，不泄露子进程 stderr 或宿主路径，uid/user/home 被校验但不进入输出。Win32 `pnpm exec vitest run tests/windows-ssh-initiator.spec.ts` 20 通过 exit 0（新增：argv 精确形状、SystemRoot 缺失→probe-unavailable、入口选择快照抗突变、WSL1 内核与低于下限 Node→incompatible）；真实命令 `node scripts/probe-windows-ssh-initiator.mjs wsl-runtime <发行版> <发行版内绝对 node> <发行版内绝对 ssh>`：Ubuntu PASS exit 0（Node `v24.22.3`、OpenSSH `9.6p1`、内核 `6.6.87.2-microsoft-standard-WSL2`），Debian PASS exit 0（Node `v24.22.3`、OpenSSH `10.0p2`、同一 WSL2 内核后缀）；lint/typecheck/docs:check exit 0，`git diff --check` 干净，详见[计划 W3-C](./2026-11-25-windows-ssh-initiator.md#w3-c-阶段报告)。范围为 dev-only 预检：不部署运行时、不握手协议、不打开 capability，不计生产验收。无真实 SSH E2E PASS。

### W4 验证矩阵实际状态

对应[计划测试矩阵](./2026-11-25-windows-ssh-initiator.md#测试矩阵与证据)的 L1–L6 十格。B 的注入 fake SFTP/Registry 传输证明与 C 的双发行版运行时预检均为开发证据，不计生产测试；所有生产端到端格实质未跑。

| 行 | 矩阵格 | 实际状态 |
| --- | --- | --- |
| 1 | L1：现有 `ssh-*`、`remote-*` 合同 | PARTIAL：Windows 本机与 Ubuntu scratch 定向复验通过；非全平台矩阵 |
| 2 | L2：Registry／多 Host | PARTIAL：共享 Registry authority 与 owner–follower IPC 用例通过；Win32 多 Host 复验未完成 |
| 3 | L3：传输并发与客户端 Settings | PARTIAL：既有 POSIX 用例通过；Windows SSH Settings 与 i18n 未实现 |
| 4 | L4：Linux/macOS POSIX 对照 | PARTIAL：macOS 首跑（2759 通过/1 失败后定向修正 PASS）与 Ubuntu scratch 批次有结果；完整双平台回归未按发布口径完成 |
| 5 | L5a：Windows OpenSSH Node/Electron → Linux（B） | BLOCKED：fixture SFTP/Registry 单元级传输与 TLS 本机回环为开发证据；生产 e2e NOT_RUN |
| 6 | L5b：WSL Node/Electron → Linux（C） | BLOCKED：枚举、绝对路径 stdio 探针与运行时预检为开发证据；Bridge/协议未实现；生产 e2e NOT_RUN |
| 7 | L5c：Windows B/C → macOS | NOT_RUN |
| 8 | L5d：两发行版同名 alias | NOT_RUN |
| 9 | L5e：Windows 文件 ACL/NTFS 与进程退出 | PARTIAL：NTFS 钉扎原语、所有者保护 DACL、暂存/发布/置换守卫与个人配置/传输分流真机通过；后端进程退出矩阵未验 |
| 10 | L6：typecheck、lint、build、兼容、许可、文档、pack、packed smoke | PARTIAL：W4 首跑与 `2771bda` 复验各 exit 0、smoke:compose/behavior PASS；本批未重跑全链 |

接续核对（基准 `ca7878e`，W2.3/W2.4 后端代次基础）：`SshEnvironmentManager` 构造时冻结发起端身份快照（构造器绑定的 factory 不在新身份下复用旧后端）；`rebind` 遇到 `personalInitiator` 不一致的 manifest 信封永久退役实例——`initiatorRetired`＋manifest 回 `UNAVAILABLE_MANIFEST`＋共享 `disposeAll` 清理，`capability`/`assertOpen`/各 open 入口固定 `initiator-mismatch`，A→B→A 不复活；显式 `rebind(undefined)` 仍只是临时不可用。代次查询在已关闭时同步 `stale`，传输 `live()` 以 `!closed && has(session)` 报告，`openSftp`/`open` 对已解析但随后退役的 shared/Helper opening 再断言不交付。新用例（fake SFTP factory、personal custody、WSL Ubuntu/Debian 同用户身份）证明退役后 capability 立即 mismatch、共享/传输/Helper 新请求同码、已解析 shared opening 竞态拒绝、deployment 清空、两客户端各 dispose 一次、factory 无第三次调用；既有逐环境拒绝用例补顶层 `personalInitiator` 保持覆盖。Win32 `pnpm exec vitest run tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts tests/remote-manifest.spec.ts` —— 66 通过、5 跳过，exit 0；lint/typecheck/docs:check exit 0，`git diff --check` 干净，详见[计划 W2](./2026-11-25-windows-ssh-initiator.md#w2-阶段报告)。仅为管理器代次合同的基础修订，不构成 Bridge ACK、live owner/follower 协议、选择持久化或后端产品接线；B/C 生产门禁不变。无真实 SSH E2E PASS。

接续核对（基准 `34c6b41`，W3-B Helper 控制传输适配）：新增 `src/remote/initiator/windows-openssh-control.ts`——经注入的官方 `dsh-ssh` `/protocol` 与 `/schemas`（`typeof import` 类型边界，src 无上游静态运行时导入）在专用 System32 `ssh.exe` 子进程上跑 `hello`/`heartbeat`/`close` 控制面；`windowsOpenSshHelperArgs` 追加 `ControlMaster=no`/`ControlPath=none`/`ControlPersist=no`，`fixture: true` 仅为显式开发 fixture 前插身份隔离三件套；`hello` 全字段比对后启动心跳，握手/关闭映射固定错误，dispose 有界幂等且不以子进程 kill 宣称远端清理。探针 `probeHelper` 复用适配器（恰 7 参与动态导入不变）。新增 `tests/windows-openssh-control.spec.ts` 4 例（合成子进程 + 真实上游 `SshRpcPeer` 应答）：argv 形状与 fixture 隔离、hello→heartbeat→close 与 dispose 幂等、身份错配先于用户 RPC 拒绝、子进程突断时 pending（`entered` 门控，上游固定 `SSH operation cancelled`）与后续调用固定错误、握手未决外部 abort 立即拒绝。Win32 `pnpm exec vitest run tests/windows-openssh-control.spec.ts tests/windows-ssh-initiator.spec.ts` —— 24 通过、0 失败，exit 0；lint/typecheck/docs:check exit 0，`node --check` 与 `git diff --check` 干净，详见[计划 W3-B](./2026-11-25-windows-ssh-initiator.md#w3-b-阶段报告)。实测：经真实 System32 OpenSSH 对既有隔离 Linux 普通用户 fixture 完成一次适配器探针，`PASS: official Helper stdio RPC, identity, heartbeat and close acknowledgements`，exit 0，记为已落地证据（不复跑、不接触 VPS）。仅为控制端口适配：早期三路 SSH Relay 与 SftpClient 实测属既有外部传输证明而非本适配器生产集成；无 gate/compat/Askpass/Settings 改动，B/C 生产门禁依旧关闭。

接续核对（基准 `c6b799a`，W3-B Helper TLS-PSK 流端口）：`windows-openssh.ts` 抽出 `windowsOpenSshSessionArgs`、导出 `windowsOpenSshFixtureOptions`、新增 `relaySource`（allowHalfOpen 转发，`socket 'end' → stdout.end()` 半关闭）与 `windowsOpenSshRelayArgs`（path 须落 `root/` 下、拒绝空段/`.`/`..`/控制字符，PSK 不进 argv）；新增 `windows-openssh-stream.ts` `openWindowsSshStream`——`Duplex.from` 桥接 stdio（'error' 守卫前移防 ENOENT uncaught，'close' 不拆桥）、`clientPskPlan` cipher 选择（native/回退/unsupported 先拒）、TLS1.2 固定 `dsh-stream` PSK `allowHalfOpen`、10s 握手界、signal 贯穿流生命周期、失败全映射固定错误；控制适配器新增 `connectStream`（字段快照、`awaitReady` 抽取＋入口 `throwIfAborted`、64-hex capability 校验、≤32 relays、`hello.root` 根校验、dispose 5s 界并入 relay 关闭）；探针新增 `windows-openssh-stream` 模式（prepare→三路 `Promise.all`→≤128KiB 收集器先于 `process.start` 挂观察→stdout/stderr `end()`→stdin 65,537 随机字节 EOF→`process.done` 校验退出码/字节/stderr，dispose 确认后才 PASS）。Win32 `pnpm exec vitest run tests/windows-ssh-initiator.spec.ts tests/windows-openssh-control.spec.ts` —— 28 通过、0 失败，exit 0；lint/typecheck/docs:check exit 0，`node --check` 与 `git diff --check` 干净，详见[计划 W3-B](./2026-11-25-windows-ssh-initiator.md#w3-b-阶段报告)。实测：真实 System32 OpenSSH 对既有隔离 fixture 运行一次 `windows-openssh-stream`，exit 0（hello/heartbeat、3 路 TLS-PSK 流、stdin EOF 后 65,537 字节回环、预期 stderr、远端 exit 0、close 确认），记为已落地证据（不复跑）。仅为 Windows Node 对官方 Linux Helper 的传输适配实测：非 Electron、custody、SFTP 适配或 `remote_bash`/`remote_copy` 实线，SDK 集成缺失；B/C 生产门禁不变。无真实 SSH E2E PASS。

接续核对（基准 `db5d3aa`，W4 合格回归独立终跑，被测代码未动）：W3-B 流端口已按 `db5d3aa` 落库；回归在干净 `db5d3aaa89132074868eda5c9380b27f501b0cca`、冻结依赖上执行，测试时工作区干净。Ubuntu WSL scratch `/var/tmp/mrw-wsl/src` 经 git-blob SHA-1 清单逐文件核对 823/823 受控 blob 与 HEAD 全等（仅同步落后跟踪文件，无删除/安装/无关产物）。环境：Win11 x64 与 WSL Ubuntu Linux x64，Node `v24.22.3`、pnpm `11.25.0`。Win32 `pnpm build` exit 0（62 ESM 文件）；`compat:check`、`licenses:check`、`pack:check`、`docs:check` 各 exit 0；`smoke:packed` exit 0——122 通过、1 跳过（Windows ACL runner 因 MSIX `pwsh` Microsoft.PowerShell_7.7.0.0 不可用，非 packed SSH 证明）。`pnpm test` 首跑 ELIFECYCLE 失败——退出码因输出管线截断不可复原，明确不记 0：2428 通过、509 跳过、4 失败横跨 2 文件；已辨识 `working-directory.e2e.ts` 在 confined Windows 子进程内 `MODULE_NOT_FOUND`，第二文件名截断未知；当时 pack/smoke 在仓库 `.dsh-smoke` 并发执行，因果未证实。受影响文件隔离复跑 7 通过/1 跳过 exit 0；顺序全量复跑 exit 0——158 文件、2432 通过、509 跳过（2428+4=2432 对账一致）。首跑 4 个失败未在顺序复跑复现：已辨识文件隔离通过、第二文件名未知，根因未证实，仅记为不复现事实而非并发归因。Ubuntu WSL：`pnpm build` exit 0、`DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm test` exit 0——174 文件、2797 通过、144 跳过，详见[计划 W4](./2026-11-25-windows-ssh-initiator.md#w4-阶段报告)。不构成 Linux/macOS 原生矩阵或 Electron 验收（macOS 仅历史会话证据）；支持版本的 Windows Electron Host 与原生 macOS 环境尚未确认在役，无真实 SSH E2E PASS。

接续核对（基准 `db5d3aa`，W2.3 受保护选择偏好持久化）：新增 `src/remote/personal/windows-initiator-selection.ts`——发起端偏好写入个人配置旁 `.initiator.json` 边车，经 `openWindowsPersonalFiles` 句柄原语在受保护目录内读写；缺席边车即显式未置（revision 0、`selection: null`，无回退）；保存为 CAS——边车旁命名内核租约（`RegistryAuthorityLease`）拒并发 `personal-config-conflict`，存储 revision 与期望不符同码拒绝且字节不变；choice 为 strict discriminatedUnion（`windows-openssh`/`wsl`＋`isWslDistributionName`），前导 `-` 与夹带 guest `user` 的转换输入 `invalid-manifest`；首次保存仅在已存在直接父级内初始化受保护父目录，首次加载遇缺失受保护目录拒绝；不持久化 guest UID/user、不绑定旧授权。仅为被请求的偏好——不是有效身份、不打开 capability、无 Settings 界面；产品集成、重启后对真实 Host 的选择生效、多 Host 代次均未接线。真实 NTFS win32 用例：rev0 缺席、rev1 新 files 复读、`Debian 开发` rev2、过期保存字节不变、null rev3 置空不删、两主存储字节不变、`-Debian`/guest `user` 拒绝、`icacls` 放宽边车后 load 拒绝而配置可读——`pnpm exec vitest run tests/windows-ssh-personal-config.spec.ts tests/windows-ssh-initiator.spec.ts` 27 通过、0 失败，exit 0；lint/typecheck/docs:check exit 0，`git diff --check` 干净，详见[计划 W2](./2026-11-25-windows-ssh-initiator.md#w2-阶段报告)。B/C 生产门禁不变。无真实 SSH E2E PASS。

接续核对（基准 `2836c3d`，W3-B 可复现本机用户态 fixture 两轮实测）：此前 VPS fixture 证据为单次落地证据（登录 fixture 从未下发，不可复现）。本轮在同一台 Windows 11 x64 真机自建可复现 fixture：Ubuntu WSL2 内用户态解压 `openssh-server` `1:9.6p1-3ubuntu13.20`（无 root、无系统安装），普通用户运行 sshd，仅公钥、禁转发、一次性 ed25519 密钥、监听 `127.0.0.1`＋eth0 高端口；`/var/tmp` 世界可写父级被 StrictModes 拒绝后迁往发行版用户主目录（StrictModes 强制行为记录在案）；Debian 用户态尝试因 OpenSSH 10.x `sshd-session` 编译期路径不可用而放弃（负面结论记录在案）。Windows 侧经 WSL2 localhost 转发连通；测试专用 config 仅含测试 IdentityFile＋钉死 known_hosts；环境事实——`/mnt/c`/MSYS 写出的文件带不可解析沙箱 SID ACE 被 Windows OpenSSH 严格私钥检查拒绝，原生 Node 写出＋`icacls` 收紧所有者独占后接受（与 W2 私有 ACL 口径一致的直接行为证据）。Helper 经生产形状的发行版内精确版本 `npm install @deepseek-ai/dsh-ssh@0.2.3-alpha.2` 部署（42 包含原生 prebuild），entry SHA-256 `8cf436d3…21f40e` 与已发布包字节一致；远端 Node `v24.22.3` 与 canonical workspace 经 `readlink -f` 核验。实测（Git Bash 需 `MSYS_NO_PATHCONV=1`）：恰 7 参 `windows-openssh-helper` 探针两轮 PASS exit 0；恰 7 参 `windows-openssh-stream` 探针两轮 PASS exit 0（三路 TLS-PSK relay、65,537 字节精确回环、stderr/exit 事实、close 确认），详见[计划 W3-B](./2026-11-25-windows-ssh-initiator.md#w3-b-阶段报告)。意义与限制：首个可复现 B 端传输证据、第二个 sshd 实现版本、首次 npm 精确部署；但对端与本机同物理机同 WSL VM——非独立 Linux/VPS、非 macOS、非生产 sshd 形态、非 Electron；无生产接线与 Askpass，不能替代矩阵独立 Linux/macOS 格。B/C 生产门禁不变。无真实 SSH E2E PASS。

接续核对（基准 `2836c3d`，真实 Host 启动路径环境建立）：deepseek-harness 源码仓库在本机可用（`master` `0.2.3-alpha.2`）；`run-gates` 8 项通过。插件在 HEAD `2836c3d` 构建打包后于隔离临时 `DSH_HOME` 的 web profile 经 `dsh plugin add` 安装成功，`dsh web` 达到 ready URL 且无 incompatibility 警告——验证 Windows Node web Host 真实插件加载路径，构成后续真实验收的入口设施；不构成 SSH capability、Electron 或任何 B/C 门禁证据，矩阵格状态不变。

## 5. 评审

W1 独立评审的同步异常、ACK 合同、结构检查和官方挂载覆盖已处理，见 `4a4bd02` 和计划复验。W2/W3 独立评审没有发现打开现有生产门禁的回归；落实统一发行版名称校验、UTF-16LE 单行、SystemRoot 点分量拒绝、显式 fixture SSH 配置与关闭上界（`246577e`）。中等严重度遗留发现已关闭：有效发起端身份现贯穿 `RemoteControlPlane` 配置、操作前刷新、owner hello 与 `loadPersonalManifest` 的加载/缓存键，owner 与 follower 对同一摘要达成一致；同时关闭 Windows 刷新在平台延期状态下发布空清单的泄漏（configure 后 refresh 直接 `disabled`，含 win32 用例断言）。W4 全量套件发现缺 `initiator-mismatch` 文案，`b7816f8` 补八语言，定向复验通过；当时未重复全量，后续结果见 §4。接续评审：W4 终跑首跑的 4 个失败未在顺序全量复跑复现（已辨识文件隔离通过、第二文件名未知、根因未证实；首跑时段 pack/smoke 在仓库 `.dsh-smoke` 内并发执行，并发归因不成立为定论），未做代码修订；本批 W2.3 偏好持久化（`windows-initiator-selection.ts`＋真实 NTFS 用例）与文档随本报告一并评审。

## 6. 恢复与限制

实物阻塞已缩窄：隔离 SSH fixture 与两个真实用户发行版内的 Linux Node 均已提供并完成传输层证明（见计划 R0/W3-B 接续记录）；其中 B 端 fixture 已有可复现形态——Ubuntu 用户态 sshd 构造、Windows 侧 fixture 配置与两轮探针命令完整记录于计划 W3-B 接续段，恢复时不再依赖 VPS 登录材料，但其对端仍与本机同 WSL VM，不替代独立 Linux/macOS 矩阵格。仍未确认支持版本的 Windows Electron Host（B/C 的 Electron 门禁）、原生 macOS 回归环境及 macOS SSH 目标（矩阵中对应各格均未运行；macOS 仅历史会话证据）。真实 Host 启动路径已建立：deepseek-harness 源码仓库在本机可构建并以 web profile 启动，插件 tarball 已在隔离临时 `DSH_HOME` 真实加载（见 §4 接续核对），这是入口设施证据而非 capability 证据。只读元数据：已安装桌面 ASAR 为 `@deepseek-ai/dsh-desktop` `0.2.2-rc.5`，其独立 CLI runtime 的 Node 元数据为 `24.21.0`；这是静态事实，不构成 Electron 启动、Cordis 运行时或 SSH 证明，也不构成"不存在安装"的证据。W4 合格回归终跑已在干净 `db5d3aaa` 双端通过（§4 记录；首跑 4 失败未在顺序复跑复现、根因未证实）；测试时工作区干净，支持版本的 Windows Electron Host 与原生 macOS 环境尚未确认在役。已完成项不再挂起：发起端选择偏好的受保护持久化 API（`.initiator.json` 边车＋CAS）。剩余未完成的是工作项而非单纯环境缺口——W2：偏好持久化的产品集成与重启后对真实 Host 的选择生效、生产级 Windows Host 软件包加载、原生命令管理与 Askpass、`remote_copy`/`remote_bash` 实线、Win32 多 Host 在飞代次与 ARM64 复验（NTFS 原语已接入个人配置与本地传输，生产端到端仍未验证）；W3-B：经 OpenSSH 的 Helper/Relay/PSK/Askpass 与 SFTP 扩展的生产接线验收（测试设施传输证明不等于生产验收，SDK 集成缺失）；W3-C：stock WSL2 发行版的开发期运行时预检已具备，WSL 版本判定、精确 Linux 依赖树、真实 Bridge 包与 manifest ACK、发行版变更路径、异常清理仍未验收。补齐缺失环境后再运行尚未执行的探针。Helper 实测只使用隔离 SSH 服务和测试配置，不复用个人密钥。完成上述门禁后再做 Settings、双发行版和 Node/Electron 全旅程。无运行条件的测试维持 `NOT_RUN`，不得以 POSIX 模拟替代。

## 7. 发布决定

- POSIX Regression：BLOCKED（W4 合格回归在 WSL Ubuntu scratch 全量通过——2797 通过/144 跳过，仍非 Linux/macOS 原生矩阵验收）。
- Windows Native OpenSSH：BLOCKED（命令探针、Node 本机 TLS 与测试设施内官方 Helper/SftpClient/TLS Relay 传输证明及 `db5d3aaa` Win32 合格回归通过；Electron、生产接线及 E2E 尚未实测）。
- WSL Bridge：BLOCKED（只读枚举与双发行版绝对 Node/stdout 探针通过；Bridge 及发行版内部署未验收）。
- Overall：BLOCKED；W4 合格回归不构成放行证据，不满足本功能合并或正式发布条件。

## 8. Git 交付

基线 `287b39a73b407736b0fc20afc0bfab75283d4d97`，分支 `feat/windows-ssh-initiator`，接续前最后一个代码提交 `b7816f8`。接续从已推送到 origin 的分支提交 `6e8957b` 开始；本次 W2 代码、测试与证据同一提交，提交主题 `feat(ssh): bind the effective initiator to the remote control plane`。本轮未执行 push、PR、合并、tag、版本提升、npm 发布或正式 Release。未追踪构建和环境资料未列入提交。

再次接续（基准 `c7cb184` 起的 R0 恢复核对后）：已评审落库提交为 `92a7ea1`（复测基线修正）、`edd83e6`（有效发起端绑定个人配置提交）、`2771bda`（钉扎目录句柄相对 NTFS 暂存原语）、`0b4beed`（W4 基线复验与三处测试可移植性修订：junction、relative-format `git config` 对、`performance.now()`）、`0231c68`（W2.1 私有 ACL 原语：`windows-private-file-security.ts` 及 `windows-file-io.ts` 接线与用例）、`88f0251`（W2.1 个人配置接入：`windows-config-file.ts`、`config.ts` 平台分流、`replacePrivate` 与用例）、`521f84c`（W2.2 remote_copy 本地 source/sink：`local-sink.ts` 的 `WindowsBinarySink` 与共享函数、`transfer.ts` 的 `BoundLocalSource`/`openWindowsLocalSource` 与重准入复核、`windows-file-io.ts` displaced 守卫及用例）、`ca7878e`（W3-C 运行时预检：`src/remote/initiator/wsl-runtime.ts`、探针 `wsl-runtime` 分支、spec 及文档）、`34c6b41`（W2.3/W2.4 后端代次基础：`ssh-environment.ts` 退役合同与 `tests/ssh-environment.spec.ts`）、`c6b799a`（W3-B Helper 控制传输适配：`windows-openssh-control.ts`、helper args ControlMaster 禁用、`probeHelper` 复用、两个 spec 及文档）、`db5d3aa`（W3-B Helper TLS-PSK 流端口：`windows-openssh-stream.ts`、`windowsOpenSshSessionArgs`/`windowsOpenSshRelayArgs`/`relaySource`/`windowsOpenSshFixtureOptions`、`connectStream` 与 relays 跟踪、探针 `windows-openssh-stream` 模式、两个 spec 及文档）；本批 W2.3 受保护选择偏好持久化（`src/remote/personal/windows-initiator-selection.ts`、`tests/windows-ssh-personal-config.spec.ts` 两个新用例及计划/ADR/本报告记录）纳入本批提交。最新合格全量回归与打包基准为 `db5d3aaa`；报告所在的 W2.3 选择偏好提交仅复跑定向门禁，不作为新的全量或产品验收。未执行 push、PR、合并、tag、版本提升、npm 发布或正式 Release。
