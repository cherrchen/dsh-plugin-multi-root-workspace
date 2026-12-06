# Windows SSH 发起端阶段交付报告

English: [2026-11-25-windows-ssh-initiator-report.en.md](./2026-11-25-windows-ssh-initiator-report.en.md)

## 1. 结论

此分支完成 POSIX 共用接缝与有序准入，补齐控制面的发起端身份投影（配置、刷新、owner hello 与共享摘要）、x64 NTFS 受保护原语上的 Windows 个人配置存储与 `remote_copy` 本地 source/sink 单元级接入，以及 B/C 开发探针；没有交付完整原生 Windows SSH 支持。B 与 C 都未由产品入口启用，两个生产门禁均保持关闭，无 Settings 面。没有 Windows Node、Electron、Rivetdeck、WSL1、WSL2 或 Windows OS 版本的新增支持声明；远端 Windows 仍不支持。继续按[专项计划](./2026-11-25-windows-ssh-initiator.md)恢复，设计仍为 [Proposed ADR-0056](../../decisions/ADR-0056-windows-ssh-initiator.md)。

## 2. 架构与实际范围

现有 POSIX `SshEnvironmentManager` 挂入共享 runtime 合同，仍复用官方 Provider、连接、Helper 检查与 SFTP。新增 `connectionFactory`、`sftpFactory` 接缝；发起端身份经 `RemoteLiveConfig.initiator` 进入共享控制面，空清单也携带同一摘要，字段分工见 [ADR-0056](../../decisions/ADR-0056-windows-ssh-initiator.md)；旧 POSIX manifest 不含新字段，不迁移授权。Windows 独立命名的 remote-2 IPC 端点现在只承载 W4 scope 1 的认证 hello；remote grant domain 未打开，Windows 控制面与准入仍未开放。未复制 Registry、远端工具或沙箱，未修改上游包。

B 已具 Windows OpenSSH Helper 控制与 TLS-PSK 流适配器及生产形状后端/管理链路，并在隔离 Linux fixture 完成真实后端与工具链验证；产品 admission 仍未开放。C 已具显式发行版发现、二进制 stdio 和双发行版运行时预检，尚无生产 Bridge。当前适配器探针只随检出源码使用，不进入 npm 制品。

## 3. 阶段交付

| 阶段 | 状态 | 提交 | 证据 | 遗留问题 |
| --- | --- | --- | --- | --- |
| W0 | BLOCKED | `013f59d` | 两版上游发包源码比较完成；接续原生探针原始输出见[计划 W0](./2026-11-25-windows-ssh-initiator.md#w0-阶段报告) | 完整门禁未过 |
| W1 | PASS（共用接缝、本机回归） | `4a4bd02` | 真实 Cordis/provider 挂载合同、SFTP 注入、关闭/准入用例 | 非全平台矩阵 |
| W2 | BLOCKED | `cbf0a10`、`edd83e6`、`2771bda`、`0b4beed`、`0231c68`、`88f0251`、`521f84c`、`34c6b41`、本批 | 发起端身份投影与 POSIX IPC owner–follower 合同通过；x64 NTFS 钉扎目录的句柄相对文件原语（相对打开／独占暂存／不替换发布）及创建时受保护所有者 DACL 的私有文件/目录 ACL 原语（含 `icacls` 放宽拒绝、`ssh-keygen -y` 接受）真机验证，Windows 个人配置已按平台分流接入该原语（受保护目录内句柄读写、首建不替换、受检私有仓库内受保护替换、ACL 放宽使投影失效），remote_copy 本地 source/sink 亦按平台分流接入（钉扎句柄源稳定复核、所有者保护暂存与句柄不替换发布、重准入 protected 边界复核、displaced 暂存拒绝；fake SFTP/Registry 单元级证据），发起端选择偏好的受保护持久化 API 已落地（受保护目录内 `.initiator.json` 边车、命名内核租约 CAS、schema 拒绝前导 `-` 与 guest `user`、缺席即显式未置无回退、边车 ACL 放宽拒绝），见[计划 W2](./2026-11-25-windows-ssh-initiator.md#w2-阶段报告) | 偏好仅是持久化 scoped API：产品集成、重启后对真实 Host 的选择生效、传输生产接线、切换及 Win32 多 Host 在飞代次未完成 |
| W3-B | BLOCKED | `4e3c9e7`、`246577e` 的评审修订、`c6b799a`、`db5d3aa` | 原生命令探针与 Windows Node TLS 本机回环通过；经 OpenSSH 的官方 Helper 探针、SftpClient 与三路 TLS Relay 已在测试设施实测通过；本轮生产形状后端 install/open/heartbeat/SFTP、close ACK、流/relay/Helper 故障分代、错误 digest 开前拒绝及真实 Registry 工具链 upload/download/`remote_bash` live E2E 8/8 通过（见[计划 W3-B](./2026-11-25-windows-ssh-initiator.md#w3-b-阶段报告)） | 以上为传输证明，仍缺 Electron、生产接线、Personal SSH 适配、SDK 集成与管理面 |
| W3-C | BLOCKED | `246577e`、`ca7878e` | 原生只读枚举与精确选择校验通过；绝对路径 Node + 65537 字节 stdin/stdout 探针已在 Ubuntu 与 Debian 双发行版通过（见计划 R0 接续）；开发期受限运行时预检在两发行版实测 PASS；显式 WSL2/版本判定、独立部署 substrate、真实 Bridge ACK、显式双发行版 fixture live 与收尾 lifecycle/switch/ACK 证据通过 | 独立 Host/Electron、生产 admission/remote-2/Settings/capability、完整发行版迁移/重连矩阵与远端完整 cleanup/rollback 仍未验收 |
| W4 | BLOCKED | `b7816f8`、本报告提交 | `db5d3aaa` 合格回归终跑：Win32 六项检查全 exit 0、`smoke:packed` 122 通过/1 ACL runner 环境跳过、全量测试顺序复跑 exit 0（2432 通过/509 跳过；首跑并发 pack/smoke 下 4 失败/2 文件，已辨识一例 `MODULE_NOT_FOUND`，未在复跑复现，根因未证实）；Ubuntu WSL scratch 823/823 blob 核对一致后 build/test 各 exit 0（2797 通过/144 跳过），见[计划 W4](./2026-11-25-windows-ssh-initiator.md#w4-阶段报告)；`70f6893` 工作区 scope 1 remote-2 认证传输跨进程 e2e 2/2 通过（digest/epoch hello、protected CAS 边界在飞 hello 拒绝、同 digest ABA peer retirement、takeover re-hello） | 合格开发回归非 Linux/macOS 原生矩阵或 Electron 验收；Windows Settings、端到端矩阵、scope 2 remote grant domain/生产 admission 与正式放行未完成 |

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
| 6 | L5b：WSL Node/Electron → Linux（C） | BLOCKED：显式双发行版 fixture live PASS（有限）；独立 Host/Electron、生产 admission、迁移/重连矩阵仍未验收 |
| 7 | L5c：Windows B/C → macOS | NOT_RUN |
| 8 | L5d：两发行版同名 alias | PASS（有限）：同名 `fixture` alias 在 Ubuntu/Debian 分别解析 `127.0.0.1`/`localhost` 并经真实 ACK/runtime/tools；对端共享同一 WSL VM，非独立 Linux 矩阵 |
| 9 | L5e：Windows 文件 ACL/NTFS 与进程退出 | PARTIAL：NTFS 钉扎原语、所有者保护 DACL、暂存/发布/置换守卫与个人配置/传输分流真机通过；后端进程退出矩阵未验 |
| 10 | L6：typecheck、lint、build、兼容、许可、文档、pack、packed smoke | PARTIAL：W4 首跑与 `2771bda` 复验各 exit 0、smoke:compose/behavior PASS；本批未重跑全链 |

接续核对（基准 `ca7878e`，W2.3/W2.4 后端代次基础）：`SshEnvironmentManager` 构造时冻结发起端身份快照（构造器绑定的 factory 不在新身份下复用旧后端）；`rebind` 遇到 `personalInitiator` 不一致的 manifest 信封永久退役实例——`initiatorRetired`＋manifest 回 `UNAVAILABLE_MANIFEST`＋共享 `disposeAll` 清理，`capability`/`assertOpen`/各 open 入口固定 `initiator-mismatch`，A→B→A 不复活；显式 `rebind(undefined)` 仍只是临时不可用。代次查询在已关闭时同步 `stale`，传输 `live()` 以 `!closed && has(session)` 报告，`openSftp`/`open` 对已解析但随后退役的 shared/Helper opening 再断言不交付。新用例（fake SFTP factory、personal custody、WSL Ubuntu/Debian 同用户身份）证明退役后 capability 立即 mismatch、共享/传输/Helper 新请求同码、已解析 shared opening 竞态拒绝、deployment 清空、两客户端各 dispose 一次、factory 无第三次调用；既有逐环境拒绝用例补顶层 `personalInitiator` 保持覆盖。Win32 `pnpm exec vitest run tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts tests/remote-manifest.spec.ts` —— 66 通过、5 跳过，exit 0；lint/typecheck/docs:check exit 0，`git diff --check` 干净，详见[计划 W2](./2026-11-25-windows-ssh-initiator.md#w2-阶段报告)。仅为管理器代次合同的基础修订，不构成 Bridge ACK、live owner/follower 协议、选择持久化或后端产品接线；B/C 生产门禁不变。无真实 SSH E2E PASS。

接续核对（基准 `34c6b41`，W3-B Helper 控制传输适配）：新增 `src/remote/initiator/windows-openssh-control.ts`——经注入的官方 `dsh-ssh` `/protocol` 与 `/schemas`（`typeof import` 类型边界，src 无上游静态运行时导入）在专用 System32 `ssh.exe` 子进程上跑 `hello`/`heartbeat`/`close` 控制面；`windowsOpenSshHelperArgs` 追加 `ControlMaster=no`/`ControlPath=none`/`ControlPersist=no`，`fixture: true` 仅为显式开发 fixture 前插身份隔离三件套；`hello` 全字段比对后启动心跳，握手/关闭映射固定错误，dispose 有界幂等且不以子进程 kill 宣称远端清理。探针 `probeHelper` 复用适配器（恰 7 参与动态导入不变）。新增 `tests/windows-openssh-control.spec.ts` 4 例（合成子进程 + 真实上游 `SshRpcPeer` 应答）：argv 形状与 fixture 隔离、hello→heartbeat→close 与 dispose 幂等、身份错配先于用户 RPC 拒绝、子进程突断时 pending（`entered` 门控，上游固定 `SSH operation cancelled`）与后续调用固定错误、握手未决外部 abort 立即拒绝。Win32 `pnpm exec vitest run tests/windows-openssh-control.spec.ts tests/windows-ssh-initiator.spec.ts` —— 24 通过、0 失败，exit 0；lint/typecheck/docs:check exit 0，`node --check` 与 `git diff --check` 干净，详见[计划 W3-B](./2026-11-25-windows-ssh-initiator.md#w3-b-阶段报告)。实测：经真实 System32 OpenSSH 对既有隔离 Linux 普通用户 fixture 完成一次适配器探针，`PASS: official Helper stdio RPC, identity, heartbeat and close acknowledgements`，exit 0，记为已落地证据（不复跑、不接触 VPS）。仅为控制端口适配：早期三路 SSH Relay 与 SftpClient 实测属既有外部传输证明而非本适配器生产集成；无 gate/compat/Askpass/Settings 改动，B/C 生产门禁依旧关闭。

接续核对（基准 `c6b799a`，W3-B Helper TLS-PSK 流端口）：`windows-openssh.ts` 抽出 `windowsOpenSshSessionArgs`、导出 `windowsOpenSshFixtureOptions`、新增 `relaySource`（allowHalfOpen 转发，`socket 'end' → stdout.end()` 半关闭）与 `windowsOpenSshRelayArgs`（path 须落 `root/` 下、拒绝空段/`.`/`..`/控制字符，PSK 不进 argv）；新增 `windows-openssh-stream.ts` `openWindowsSshStream`——`Duplex.from` 桥接 stdio（'error' 守卫前移防 ENOENT uncaught，'close' 不拆桥）、`clientPskPlan` cipher 选择（native/回退/unsupported 先拒）、TLS1.2 固定 `dsh-stream` PSK `allowHalfOpen`、10s 握手界、signal 贯穿流生命周期、失败全映射固定错误；控制适配器新增 `connectStream`（字段快照、`awaitReady` 抽取＋入口 `throwIfAborted`、64-hex capability 校验、≤32 relays、`hello.root` 根校验、dispose 5s 界并入 relay 关闭）；探针新增 `windows-openssh-stream` 模式（prepare→三路 `Promise.all`→≤128KiB 收集器先于 `process.start` 挂观察→stdout/stderr `end()`→stdin 65,537 随机字节 EOF→`process.done` 校验退出码/字节/stderr，dispose 确认后才 PASS）。Win32 `pnpm exec vitest run tests/windows-ssh-initiator.spec.ts tests/windows-openssh-control.spec.ts` —— 28 通过、0 失败，exit 0；lint/typecheck/docs:check exit 0，`node --check` 与 `git diff --check` 干净，详见[计划 W3-B](./2026-11-25-windows-ssh-initiator.md#w3-b-阶段报告)。实测：真实 System32 OpenSSH 对既有隔离 fixture 运行一次 `windows-openssh-stream`，exit 0（hello/heartbeat、3 路 TLS-PSK 流、stdin EOF 后 65,537 字节回环、预期 stderr、远端 exit 0、close 确认），记为已落地证据（不复跑）。仅为 Windows Node 对官方 Linux Helper 的传输适配实测：非 Electron、custody、SFTP 适配或 `remote_bash`/`remote_copy` 实线，SDK 集成缺失；B/C 生产门禁不变。无真实 SSH E2E PASS。

接续核对（基准 `db5d3aa`，W4 合格回归独立终跑，被测代码未动）：W3-B 流端口已按 `db5d3aa` 落库；回归在干净 `db5d3aaa89132074868eda5c9380b27f501b0cca`、冻结依赖上执行，测试时工作区干净。Ubuntu WSL scratch `/var/tmp/mrw-wsl/src` 经 git-blob SHA-1 清单逐文件核对 823/823 受控 blob 与 HEAD 全等（仅同步落后跟踪文件，无删除/安装/无关产物）。环境：Win11 x64 与 WSL Ubuntu Linux x64，Node `v24.22.3`、pnpm `11.25.0`。Win32 `pnpm build` exit 0（62 ESM 文件）；`compat:check`、`licenses:check`、`pack:check`、`docs:check` 各 exit 0；`smoke:packed` exit 0——122 通过、1 跳过（Windows ACL runner 因 MSIX `pwsh` Microsoft.PowerShell_7.7.0.0 不可用，非 packed SSH 证明）。`pnpm test` 首跑 ELIFECYCLE 失败——退出码因输出管线截断不可复原，明确不记 0：2428 通过、509 跳过、4 失败横跨 2 文件；已辨识 `working-directory.e2e.ts` 在 confined Windows 子进程内 `MODULE_NOT_FOUND`，第二文件名截断未知；当时 pack/smoke 在仓库 `.dsh-smoke` 并发执行，因果未证实。受影响文件隔离复跑 7 通过/1 跳过 exit 0；顺序全量复跑 exit 0——158 文件、2432 通过、509 跳过（2428+4=2432 对账一致）。首跑 4 个失败未在顺序复跑复现：已辨识文件隔离通过、第二文件名未知，根因未证实，仅记为不复现事实而非并发归因。Ubuntu WSL：`pnpm build` exit 0、`DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm test` exit 0——174 文件、2797 通过、144 跳过，详见[计划 W4](./2026-11-25-windows-ssh-initiator.md#w4-阶段报告)。不构成 Linux/macOS 原生矩阵或 Electron 验收（macOS 仅历史会话证据）；支持版本的 Windows Electron Host 与原生 macOS 环境尚未确认在役，无真实 SSH E2E PASS。

接续核对（基准 `db5d3aa`，W2.3 受保护选择偏好持久化）：新增 `src/remote/personal/windows-initiator-selection.ts`——发起端偏好写入个人配置旁 `.initiator.json` 边车，经 `openWindowsPersonalFiles` 句柄原语在受保护目录内读写；缺席边车即显式未置（revision 0、`selection: null`，无回退）；保存为 CAS——边车旁命名内核租约（`RegistryAuthorityLease`）拒并发 `personal-config-conflict`，存储 revision 与期望不符同码拒绝且字节不变；choice 为 strict discriminatedUnion（`windows-openssh`/`wsl`＋`isWslDistributionName`），前导 `-` 与夹带 guest `user` 的转换输入 `invalid-manifest`；首次保存仅在已存在直接父级内初始化受保护父目录，首次加载遇缺失受保护目录拒绝；不持久化 guest UID/user、不绑定旧授权。仅为被请求的偏好——不是有效身份、不打开 capability、无 Settings 界面；产品集成、重启后对真实 Host 的选择生效、多 Host 代次均未接线。真实 NTFS win32 用例：rev0 缺席、rev1 新 files 复读、`Debian 开发` rev2、过期保存字节不变、null rev3 置空不删、两主存储字节不变、`-Debian`/guest `user` 拒绝、`icacls` 放宽边车后 load 拒绝而配置可读——`pnpm exec vitest run tests/windows-ssh-personal-config.spec.ts tests/windows-ssh-initiator.spec.ts` 27 通过、0 失败，exit 0；lint/typecheck/docs:check exit 0，`git diff --check` 干净，详见[计划 W2](./2026-11-25-windows-ssh-initiator.md#w2-阶段报告)。B/C 生产门禁不变。无真实 SSH E2E PASS。

接续核对（基准 `2836c3d`，W3-B 可复现本机用户态 fixture 两轮实测）：此前 VPS fixture 证据为单次落地证据（登录 fixture 从未下发，不可复现）。本轮在同一台 Windows 11 x64 真机自建可复现 fixture：Ubuntu WSL2 内用户态解压 `openssh-server` `1:9.6p1-3ubuntu13.20`（无 root、无系统安装），普通用户运行 sshd，仅公钥、禁转发、一次性 ed25519 密钥、监听 `127.0.0.1`＋eth0 高端口；`/var/tmp` 世界可写父级被 StrictModes 拒绝后迁往发行版用户主目录（StrictModes 强制行为记录在案）；Debian 用户态尝试因 OpenSSH 10.x `sshd-session` 编译期路径不可用而放弃（负面结论记录在案）。Windows 侧经 WSL2 localhost 转发连通；测试专用 config 仅含测试 IdentityFile＋钉死 known_hosts；环境事实——`/mnt/c`/MSYS 写出的文件带不可解析沙箱 SID ACE 被 Windows OpenSSH 严格私钥检查拒绝，原生 Node 写出＋`icacls` 收紧所有者独占后接受（与 W2 私有 ACL 口径一致的直接行为证据）。Helper 经生产形状的发行版内精确版本 `npm install @deepseek-ai/dsh-ssh@0.2.3-alpha.2` 部署（42 包含原生 prebuild），entry SHA-256 `8cf436d3…21f40e` 与已发布包字节一致；远端 Node `v24.22.3` 与 canonical workspace 经 `readlink -f` 核验。实测（Git Bash 需 `MSYS_NO_PATHCONV=1`）：恰 7 参 `windows-openssh-helper` 探针两轮 PASS exit 0；恰 7 参 `windows-openssh-stream` 探针两轮 PASS exit 0（三路 TLS-PSK relay、65,537 字节精确回环、stderr/exit 事实、close 确认），详见[计划 W3-B](./2026-11-25-windows-ssh-initiator.md#w3-b-阶段报告)。意义与限制：首个可复现 B 端传输证据、第二个 sshd 实现版本、首次 npm 精确部署；但对端与本机同物理机同 WSL VM——非独立 Linux/VPS、非 macOS、非生产 sshd 形态、非 Electron；无生产接线与 Askpass，不能替代矩阵独立 Linux/macOS 格。B/C 生产门禁不变。无真实 SSH E2E PASS。

接续核对（基准 `2836c3d`，真实 Host 启动路径环境建立）：deepseek-harness 源码仓库在本机可用（`master` `0.2.3-alpha.2`）；`run-gates` 8 项通过。插件在 HEAD `2836c3d` 构建打包后于隔离临时 `DSH_HOME` 的 web profile 经 `dsh plugin add` 安装成功，`dsh web` 达到 ready URL 且无 incompatibility 警告——验证 Windows Node web Host 真实插件加载路径，构成后续真实验收的入口设施；不构成 SSH capability、Electron 或任何 B/C 门禁证据，矩阵格状态不变。

### W4 scope 1 接续核对（基准 `70f6893` 工作区：Windows remote-2 认证传输）

环境：Windows 11 x64 真机 Git Bash、Node `v24.22.3`、pnpm `11.25.0`（隔离 shim）；native Windows pipe availability 真实可用，本轮没有 Windows 跳过。测试使用源码树里的 production `mountRegistryStack` 与独立 Node 子进程 Host，不用已安装 Host/Electron；Personal 分支不注入 fake endpoint verifier 或 deployment manifest loader。个人 store 只经真实 `saveWindowsInitiatorSelection` 初始化受保护 sidecar，环境文件缺席按既有生产语义投影为空 manifest；未读取或写入 SSH 凭据，未接触既有 SSH/WSL fixture。Test A 断言 Vitest 父进程与两个 Host 子进程 PID 全不同；Test B 还断言 successor second follower 未复用两个初始 Host PID。

RED 先行（生产改动前）命令：

```bash
pnpm exec vitest run tests/windows-remote-multiprocess.e2e.ts --reporter=verbose
```

结果为 exit 1：1 文件失败、2/2 测试失败。第一例 follower 的 remote transport epoch 为 `undefined`（期望等于 v1 epoch `b43f5c3c-f12e-48a7-90c6-4291e2ba4a53`）；第二例直接 remote hello 在 `connectWindows` 报 `registry authority pipe is not ready`。两者正对应旧 win32 `connectFollower`/`openOwner` 缺席守卫。

实现后首轮同一命令为 exit 0：1 文件通过、2/2 测试通过，8.32s。定向组合命令：

```bash
pnpm exec vitest run tests/windows-remote-multiprocess.e2e.ts tests/windows-ssh-initiator-host.spec.ts tests/remote-multiprocess.e2e.ts --reporter=verbose
pnpm lint
pnpm typecheck
pnpm docs:check
git diff --check
```

组合 vitest exit 0：2 文件通过、1 文件平台跳过；14 通过、6 跳过。跳过明细是 `remote-multiprocess.e2e.ts` 5 个 POSIX 用例在 win32 不运行，以及 `windows-ssh-initiator-host.spec.ts` 的可选原生 WSL probe 未注入 fixture；它们不计为 POSIX 或 WSL 证据。`pnpm lint`、`pnpm typecheck`、`pnpm docs:check`、`git diff --check` 各 exit 0。

Test A 实测：同一 protected personalPath 下 owner 为 active、follower 为同 epoch follower；两边投影 digest 相同，follower remote-2 client epoch 等于 v1 epoch。错误 digest 的直接 `RemoteClient` hello 拒绝 `config-digest-mismatch`；正确 digest hello 成功且 epoch 相同，但 `remote-snapshot` 明确拒绝 `remote-unavailable`。公开 `remote-op` 也拒绝 `remote-unavailable`，状态仍 `platform-deferred`/`windows-initiator-runtime-wired`，remote grant domain 文件不存在；v1 owner add 后 follower list 正常看到 1 项。

Test B 实测：保留旧 publication 的真实已连接 direct client 作为后续断开观测对象，初始 `isClosed=false`。评审增强在首轮 RED→green 之后加入，不改写原 RED 记录：owner child 的 harness-only `hold-event-loop` control 在 `entered` 落盘后将 owner 事件循环同步停住（4s 内部 deadline；不是 production code、transport mock 或 remote-2 endpoint 变更）。parent 经 `connectNative` 打开真实 remote-2 pipe，用真实 `send` 投递 `epoch:null`、`method:'hello'`、`args:[old digest]` 的实际 frame；frame 投递后执行受保护 sidecar 真实 CAS `windows-openssh → null → windows-openssh`，两次写入之间不 refresh，inner finally 写入 release。owner 恢复后对 CAS 后事实认证该在飞 frame，parent 收到同 id 的 `{type:'error',code:'config-digest-mismatch'}`，hold 有界返回 true。另一个携带旧 digest 的新 hello 也在 owner 显式 refresh 前拒绝 `config-digest-mismatch`；旧 pipe 在 refresh 前仍 `isClosed=false`。refresh 两边后投影 digest 相同（同字节 ABA 所以仍等于旧 digest）、v1 epoch 未变、follower 重新采纳 remote-2 epoch，旧 pipe client 断开。真实 owner 子进程退出后 follower 取得 v1 lease并得到新 epoch；direct client 在该 epoch 完成正确 digest hello，独立 second follower 也采纳同一 successor epoch；结尾检查时 remote grant domain 文件不存在。

边界：本轮证明跨真实 Windows 进程的 source-tree Registry 在真实 NTFS protected store、真实 v1 named pipe 与真实 remote-2 named pipe 上的认证传输和代次退役，并证明一条确定的 in-flight hello 边界：真实 hello bytes 在 owner 事件循环同步停住时投递，protected CAS 后才被认证并按新事实拒绝。它不是完整 in-flight fault matrix，不覆盖在飞 tool/operation/admission；也不是 installed Host、Electron、WSL-side C 生产 runtime、独立 Linux/macOS/ARM64、真实 SSH backend 或生产 admission/capability 证据。x64 Windows 单宿主管线结果不得泛化为平台矩阵状态。

### W2 接续核对（基准 `5b12f72`，产品有效发起端解析与 Host 接线）

环境：Windows 11 x64 真机（Git Bash，隔离 pnpm shim）、Node `v24.22.3`、pnpm `11.25.0`；POSIX 对照为 WSL Ubuntu 独立 scratch `/var/tmp/mrw-wsl/src-w2`（Linux Node `v24.22.3`、pnpm `11.25.0`、frozen 依赖经 `node_modules` 符号链接复用）。先写用例后写实现：新增 spec 首轮按设计失败（resolver 缺席、`initiator`/`matchesInitiator`/`remoteInitiator` 未定义），随后实现转绿；评审修订复跑同口径。除注明外 WSL 探针为测试替身；原生证据单列。生效/拒绝矩阵的 canonical 归属为 [ADR-0056](../../decisions/ADR-0056-windows-ssh-initiator.md) 的 `W2 产品解析与 Host 接线` 小节，本节只记录证据。

| 项目 | 结果 |
| --- | --- |
| Win32 定向套件（含原生探针用例） | PASS：`DSH_TEST_WSL_INITIATOR_PATHS='{"Ubuntu":{"node":"<absolute Linux node>","ssh":"<absolute Linux ssh>"},"Debian":{"node":"<absolute Linux node>","ssh":"<absolute Linux ssh>"}}' pnpm exec vitest run tests/windows-ssh-initiator-selection.spec.ts tests/windows-ssh-initiator-host.spec.ts tests/windows-ssh-initiator.spec.ts tests/windows-ssh-personal-config.spec.ts tests/remote-manifest.spec.ts tests/remote-registry.spec.ts tests/remote-protocol.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts tests/remote-copy.spec.ts tests/remote-exec.spec.ts tests/command.spec.ts` —— 12 文件、217 通过、104 跳过、0 失败，exit 0 |
| 原生 WSL 双发行版预检 | PASS：同批内 `resolves both explicitly configured WSL distributions with the native probe` 实际执行（非替身）：env 注入 `{Ubuntu,Debian}` 各自绝对 `node`/`ssh`，走真实 `probeWslRuntime` 经 `wsl --list --quiet`＋一次 `--exec`，两发行版各产出冻结 `wsl`{distribution,user} 身份并 `platform-deferred`/`windows-initiator-runtime-unavailable`，remote-2 客户端/服务端缺席；单文件 verbose 复跑 `DSH_TEST_WSL_INITIATOR_PATHS='<同上 JSON>' pnpm exec vitest run tests/windows-ssh-initiator-host.spec.ts --reporter=verbose` —— 8/8、原生用例 5.2s，exit 0 |
| Host 接线（真实 NTFS＋真实 v1 命名管道，替身探针） | PASS：双 `mountRegistryStack` Context 共享 store＋personalPath，owner `authority.kind='active'`、follower `'follower'` 且同 epoch；B→Ubuntu→Debian→unset→B 逐代次收敛同 digest，同值未观察 CAS ABA 产生新冻结引用且 digest 不变；configure 废弃使在飞探针不复活旧代次；`bindSshInitiatorRebind` 绑定的 runtime 在首读新代次即 `retireInitiator`（恰好一次、不复活、不再 rebind）；`icacls` 放宽边车 ACL→`manifest-untrusted`、畸形边车→`invalid-manifest`、畸形个人配置→`invalid-manifest`＋固定理由 `the protected personal SSH config could not be projected`（原文本不出边界）；owner 接管后 follower 转 active＋新 epoch＋重解析；`remoteList` 前准入先应用 pending 选择再 `remote-unavailable`；`handlePersonalEndpoint` 在 win32 直接 `remote-personal-unavailable` |
| resolver 单元（注入 load/probe） | PASS：`tests/windows-ssh-initiator-selection.spec.ts`——非字符串/空路径不触库拒 `manifest-untrusted`、畸形受信 runtime 行与覆盖行在任何探针前 `wsl-runtime-invalid`、精确覆盖路径原样入探针且无 prototype 回退、探针错误全量映射固定码、probe 后复读抓 revision/选择漂移与同值 CAS ABA |
| `remote_bash` 在飞终止 | PASS：`tests/remote-exec.spec.ts` 新增两例——重准入被 `withRemoteOperation` 屏障卡住时，通知的身份引用变化仍即刻 `terminateOnce('revoked')`（handle terminate 恰 1 次，无 ACK 报 `status:'unknown',termination:'revoked'`）；A 期间身份引用换成同拼写新引用时 B 准入拒 `admission-changed`、零 spawn |
| WSL Ubuntu scratch POSIX 对照 | PASS：`DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm exec vitest run tests/remote-manifest.spec.ts tests/remote-personal.spec.ts tests/remote-personal-stat-cache.spec.ts tests/remote-personal-ops.spec.ts tests/remote-exec.spec.ts tests/remote-copy.spec.ts tests/ssh-environment.spec.ts` —— 7 文件、272 通过、4 跳过、0 失败，exit 0（首轮 1 失败 `remote-personal-ops` R6 `credential secret is missing`，同文件隔离与同一批次复跑均通过，记为不复现 flake、不归因代码） |
| lint / typecheck / docs:check / `git diff --check` | PASS，各 exit 0 |

评审修订一并合入并复测：非字符串 `path` 与畸形 `wslRuntimePaths` 行 fail-closed（不 spawn）；Windows 个人配置投影失败固定理由；POSIX 工厂严格无身份（`initiator` 非空即不构造，`bindSshInitiatorRebind` 仍负责迟到身份的退役）；`exec.ts` 通知即终止早于 `checking` 门闩；host spec 补 authority/epoch、follower ABA 与 configure 令牌用例；`command.spec.ts` win32 期望同步为 `remote-personal-unavailable`。范围：产品身份解析与 Host 接线 PASS 仅覆盖本节命令面——Windows remote-2 hello/共享认证、B/C 生产运行时、真实后端上的远端准入、ARM64、Settings/i18n 仍未验收；受信行 `wslRuntimePaths`/`personalPath` 覆盖已在源码 Host stack 内实测（fixture 注入路径原样入探针），本批未在已安装 Windows CLI/Electron profile 演练该配置路径；无真实 SSH E2E PASS。

### W3-B 接续核对（基准 `4d64f2b` 工作区，评审收口切片）

本段记录评审收口后的最终实现与证据，不并入更早批次证据。已实现：`windows-openssh-runtime` 后端工厂与个人管理操作共用同一 Windows argv/artifact 来源；控制、relay、SFTP 的故障分代语义收紧；`loadHostSshProtocol`/`requireHostSshArtifact` 仅使用 Host gate 锚定的精确 `@deepseek-ai/dsh-ssh`；Windows known_hosts 映射失败关闭、拒绝相对/UNC/未展开路径与模糊空白列表，固定默认序列只按完整字段做 slash/case 等价匹配；`ssh-keygen -F` strict 分类只接受干净 exit 1 miss，`SftpClient.fromChild` 使用固定传输诊断；`installHelper` 在核验后加载 Host protocol 且仅成功时记录 protocol 3；`TransferIO`/`runRemoteCopy` 以入口捕获的 `remoteInitiator` 引用为转移代次边界，引用漂移（含同值 ABA）中断受阻准入与普通 I/O、发布前即刻复核、已开始 hardlink 的 ACK 丢失保持 `unknown` 且不重放，未提交效果不因新引用重准入而继续。

RED 事实：新增 4 个 initiator-reference revocation 用例后首轮 `pnpm exec vitest run tests/remote-copy.spec.ts -t 'initiator-reference revocation'` 为 3 失败、1 通过（三个受阻操作按设计超时）；实现后同命令 4 通过、57 按名称过滤跳过，exit 0。后端首轮曾暴露 shutdown 回退（close 期间 POSIX fiber 未按序挂载），已把 lifetime 复查限定于 Windows B 路径并以 `tests/ssh-environment-shutdown.spec.ts tests/windows-openssh-runtime.spec.ts tests/windows-openssh-control.spec.ts` 复跑 3 文件 20 通过、exit 0；此前 W3-B 后端批次 6 文件 67 通过、2 跳过。规定 14 文件本批复跑：12 文件通过、2 文件按平台跳过，231 通过、202 跳过、0 失败，exit 0。


第一独立切片已作为本地提交 `b1c9737` 落地。其 exact staged snapshot 中三文件（ADR-0056 一段、`transfer.ts`、`remote-copy.spec.ts`）与 index blob 字节一致；`git diff --cached --check`、`pnpm lint`、`pnpm typecheck`、`pnpm docs:check` 均 exit 0，且 `pnpm exec vitest run tests/remote-copy.spec.ts tests/remote-exec.spec.ts tests/remote-manifest.spec.ts` 为 2 文件通过、1 文件按平台跳过，65 通过、84 跳过、0 失败，exit 0。
既有 Ubuntu 用户态 sshd fixture 已恢复并处于运行状态；本轮未重启 WSL、未重建 fixture、未接触 VPS，也未读取 fixture 私钥。实际运行时占位字段由前期 fixture 设置提供（hostKey 为公开指纹而非密钥材料，node 为已记录的 Ubuntu 精确 Node 版本路径）；命令形状为：

```bash
DSH_TEST_WINDOWS_OPENSSH_FIXTURE='{"config":"<native-fixture-config>","alias":"fixture","node":"<canonical-node>","workspace":"<canonical-workspace>","account":"<fixture-account>","hostname":"127.0.0.1","port":32223,"hostKey":"<fixture-host-key-fingerprint>"}' pnpm exec vitest run tests/windows-openssh-runtime.live.e2e.ts --reporter=verbose
```

结果：1 文件、8 测试全部通过、0 失败，exit 0（最终完整运行 51.02s，已含 relay SHA-256 断言）。实测内容：生产形状 `testConnection`/`installHelper` 使用显式 canonical Node（远端 PATH 无 NVM Node 时允许 `nodePath` 缺席），Host artifact/tree digest 一致；真实后端 open/hello 校验 protocol、platform、workspace、executable，11 秒窗口观察到 heartbeat；SFTP 二进制写入/复读/删除成功；先生成在 dispose close ACK 中成功结束，随后故意 kill 另一控制 ssh 子进程，代次转 stale，显式 reopen 得到新随机 generation。三路认证 TLS relay（stdin/stdout/stderr）携带 65,537 个确定性字节，长度、字节与 SHA-256 全等，stderr 与远端 exit 0 符合；正常 EOF 不失代，建立后的 caller abort 不失代，真实 relay kill 使整代失效。精确 `/proc` cmdline 复核后 SIGTERM 唯一远端 Helper PID，控制代次失效；注入 stdout cut（fixture tracer 的父侧 stdio 切断，不表述为真实远端 OS 故障）在本地 ssh 子进程仍存活时失效。记录 digest 错误的 production-shaped deploy 在任何控制 child spawn 前以 `helper-hash-mismatch` 拒绝。`remote_bash`、上传、下载拆成独立用例：均在真实 `mountRegistryStack`/remote domain/admission/verifier/sandbox/SFTP/官方 Helper 线上运行，仅测试 composition 冻结 Windows refresh re-entry，未改生产 gate；每次先断言生产姿态仍是 `platform-deferred`、无 remote-2 client/server、个人端点拒绝。`remote_bash` 为 `scope-exited`/`scope: confirmed`/exit 0；Win32 上传与远端下载分别比较字节与 SHA-256，并以已存在目标重试证明 `target-exists`、不替换。

范围限制不变：这是隔离 Ubuntu-WSL fixture 上的真实后端/工具链证据，不是产品 admission 放行、Windows remote-2、Electron、ARM64、独立 Linux/macOS、macOS 目标或已安装 CLI/profile 验收。在最终完整运行前，加强 SHA-256 断言后的 relay 定向复跑也为 1 通过、7 跳过，exit 0。最终 canonical 门禁：`pnpm lint`、`pnpm typecheck`、`pnpm docs:check`、`git diff --check` 均 exit 0；docs 为 0 errors/0 warnings，`git diff --check` 仅输出既有 CRLF 提示。

最终窄评审修复（不重启 fixture、不复跑完整 live 电池）：known_hosts 映射进一步拒绝根相对路径、正/反斜杠 UNC、ADS、控制字符与未展开 `%`/`${` 残片；Windows 非默认字段只把完整 `none` 解释为无文件，不再静默丢弃 POSIX `/dev/null`。strict B 核验把 sole `@cert-authority` marker 在 `ssh-keygen -lf` 前固定拒绝为 `host-identity-unverifiable`（直接 host key 是刻意要求）；control `dispose()` 只在首次进入时启动一次 close 并立刻报告代次失效；`windowsVerificationExec` 改用一个具体输入联合类型。RED 事实：精确消息断言加入且实现前，`tests/windows-openssh-runtime.spec.ts` 为 7 失败、6 通过；实现后规定命令 `pnpm exec vitest run tests/windows-openssh-runtime.spec.ts tests/windows-openssh-control.spec.ts tests/ssh-environment.spec.ts` 为 3 文件、40 通过、1 跳过、0 失败，exit 0。定向 live 命令使用同一显式 fixture env，仅运行 `installs exactly` 用例：1 通过、7 跳过、0 失败，exit 0（31.00s），覆盖 install/open/hello/heartbeat/SFTP/close ACK 与显式重开。

POSIX 对照在本轮新 Linux source-only scratch 中运行，未覆盖旧 W2 scratch；依赖树经符号链接复用。Linux Node `v24.22.3`、pnpm `11.25.0`。因复用依赖树触发 pnpm 前置核验，本轮显式设置 `pnpm_config_verify_deps_before_run=false` 后运行规定命令 `DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm exec vitest run tests/remote-manifest.spec.ts tests/remote-personal.spec.ts tests/remote-personal-stat-cache.spec.ts tests/remote-exec.spec.ts tests/remote-copy.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts`：7 文件、206 通过、4 跳过、0 失败，exit 0（11.45s；仅有既有 export-condition warning 与一次性 PTY 提示）。


最终预提交复验（`b1c9737` 之后、第二切片前）：新增 exact-release drift 合成用例使用同一 `gate.locations` 但把 release 改为另一个受支持版本（当前 pin 非 `0.2.2-rc.5`，故使用 `0.2.2-rc.5`；若 pin 为 rc.5 则改用 `0.2.3-alpha.2`），在任何网络/deploy ssh 命令前拒绝。两个 Windows 语义 describe 仅在 win32 运行；Ubuntu POSIX scratch 中 argv/env 用例仍运行、Windows 语义组跳过，未伪造 Windows 路径语义。POSIX scratch 命令 `DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm exec vitest run tests/windows-openssh-runtime.spec.ts tests/remote-copy.spec.ts --reporter=verbose`：2 文件通过，60 通过、15 跳过、0 失败，exit 0（其中 runtime spec 为 argv/env 2 通过、Windows 语义 12 跳过）。

规定 14 文件 Windows directed suite 最终命令：

```bash
pnpm exec vitest run tests/windows-ssh-initiator.spec.ts tests/windows-openssh-control.spec.ts tests/windows-openssh-runtime.spec.ts tests/windows-ssh-initiator-host.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts tests/remote-copy.spec.ts tests/remote-exec.spec.ts tests/remote-manifest.spec.ts tests/remote-personal.spec.ts tests/remote-personal-ops.spec.ts tests/remote-registry.spec.ts tests/remote-protocol.spec.ts tests/command.spec.ts
```

结果：12 文件通过、2 文件按平台跳过，239 通过、202 跳过、0 失败，exit 0（7.20s；仅有既有 export-condition warning）。

最终完整 live fixture 运行使用同一占位符所示实际字段，未重启或重建 fixture。真实 reporter 摘要（stdout cut 行为测试夹具注入的父侧 stdio 故障，不是远端 OS 故障）：

```text
✓ installs exactly, opens a real Helper, heartbeats, uses SFTP, and reopens only as a new generation after control loss 29133ms
✓ carries binary stdin/stdout/stderr through three authenticated TLS relay streams and reports relay loss 2153ms
✓ invalidates the control generation when the exact remote Helper process exits 2077ms
✓ invalidates the control generation for an injected stdout cut while the local ssh child remains alive 1158ms
✓ refuses production deployment before spawn when the recorded Helper digest differs 748ms
✓ runs remote bash evidence through real registry admission without changing production gates 3424ms
✓ runs remote upload evidence through real registry admission without changing production gates 3607ms
✓ runs remote download evidence through real registry admission without changing production gates 3461ms
Test Files  1 passed (1)
Tests  8 passed (8)
Duration  51.02s
```

### W3-C slice 1 核对（显式 WSL2/版本选择与部署 substrate，非 Bridge 验收）

RED 先行记录：新增/更新 WSL verbose、系统发行版和 deployment spec 后，`tests/windows-ssh-initiator.spec.ts` 在实现前为 21 通过/9 失败/共 30（exit 1）；`tests/wsl-deployment.spec.ts` 因目标模块尚不存在整 suite 拒绝加载（1 文件失败、0 测试运行，exit 1）。实现后两文件合成结果为 2 文件通过、39 通过/0 失败（exit 0）。实现范围与限制以[计划 W3-C 接续段](./2026-11-25-windows-ssh-initiator.md#w3-c-阶段报告)为正本：verbose 表格只按列分隔解析，不依赖本地化标签；系统运行发行版在 verbose/exec 前拒绝；WSL1 在发行版内执行前拒绝。

制品核对：`runtime/wsl-bridge/package-lock.json` 为 npm lockfileVersion 3，72 个 resolved 包（含 root 共 73 项），全部带 integrity 与 registry URL；无 `@deepseek-ai/dsh` CLI。`dsh-subprocess-local` 与 `node-pty@1.2.0-beta.15` 是 npm peer closure 的一部分而非直接依赖；在 `--ignore-scripts` 安装的 Debian 生成树中 `require('node-pty')` 返回的 `spawn` 为 function，证明所发 Linux prebuild 可被 Node `v24.22.3` 加载。安装实证据为 exit 0 与 strict receipt（id `57c41f5288f51cac68c232c4db29f823`，treeSha256 `7d72f75d2ea8aa5ec80d07b5451b558baebc5181fc9a60c832d40525092b1d3e`）；fake entry launch exit 0、stdout/stderr 为空。该测试同时确认 Windows `wsl.exe` 能无损传递 `node -e` trusted bootstrap argv。它不是 live Bridge、协议握手、manifest ACK、capability 或发行版变更路径证据。

已记录的实现偏离：npm 11.19.1 对 `--userconfig=/dev/null --globalconfig=/dev/null` 在 Linux 上直接拒绝为 `double-loading config "/dev/null"`；bootstrap 因此把 userconfig 保持为 `/dev/null`，并把 globalconfig 指到 generation 内新建的空 owner 文件，达到不读取用户/系统 npm 配置的同一隔离目的，但不是原计划的字面拼写。digest 语义仅是对 Host-held expected tree 的损坏/漂移检测；不称为 broker attestation，也不主张能防御同一 Linux uid 在检查和 import 之间改写文件。

### W3-C slice 2 核对（合成 stdio Bridge 与控制面 ACK，非 live 验收）

本批实现专用 stdio Bridge 线协议、Linux POSIX manager RPC server、Windows `SshInitiatorRuntime`、Linux entry 与控制面 pin/ACK 接线。Bridge 只使用官方 `SshRpcPeer` 的长度前缀 JSON codec，不引入 broker/listener 语义；`lib/wsl-bridge.js` 为单文件且无相对 import，仅内联精确 `@deepseek-ai/dsh-ssh/protocol`，上游 provider 包仍从锁定 Linux 树外部解析。Helper 打开/健康检查/confinement ticket/spawn、进程 started/done/output/terminate/wait/dispose、共享与独立 transfer SFTP token、二进制 SFTP 数据、hardlink ACK 丢失映射、进程上限与 ticket TTL/上限均在合成服务器/管理器上覆盖；输出测试包含 150KB 级 Unicode 文本与 upstream `nextOffset`/`lossy` 坐标。

控制面行为：无 pin 的 WSL 投影不发布 manifest/digest；有 pin 时先撤销旧 slot，ACK 成功后复核 configure token、受保护边车 revision/choice、个人文件 identity/digest，全部仍匹配才发布 `windows-initiator-runtime-wired` 与固定原因 `the WSL Bridge runtime is wired; Windows SSH admission remains deferred`。Host 合成测试覆盖 owner/follower 同 digest、稳定刷新复用同一 runtime、slot loss 清除 manifest/digest/identity/runtime、delayed ACK 期间边车 revision 改变后 fail-closed 且不创建 remote-2 或个人管理能力。工具层补了同 initiator 引用的 WSL runtime 选择分支，但既有 `ready` 条件仍阻止 Windows 挂载；Windows OpenSSH 路径未改。

本批最终定向命令 `node node_modules/vitest/vitest.mjs run tests/wsl-bridge-runtime.spec.ts tests/windows-ssh-initiator-host.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts`：4 文件通过，48 通过、2 跳过、0 失败，exit 0。slice 1 两文件回归为 39 通过、0 失败，exit 0。`tsdown` build exit 0；`lib/wsl-bridge.js` 相对 import 数为 0，emitted host JS 对可选 `@deepseek-ai/dsh-ssh` 的运行时外部 import 数为 0。`pack:check` 在本 shell 无直接 `pnpm` 命令的情况下经临时 corepack shim 运行，exit 0，输出 `[pack:check] the packed artifact is complete`（script 同时打印既有 YAML `!!js` tag warning）。这些本身只是合成/构建证据；真实显式 fixture live 证据见下一节，发行版迁移/重连矩阵与生产 admission/remote-2/Settings/Electron/capability 仍未验收。

### W3-C live fixture 核对（显式双发行版 PASS，有限）

环境为 Windows Node `v24.22.3` x64。两个发行版使用各自独立的 Linux Bridge 树，tree digest 同为 `bfa2b5bcbf3eba0fae2dc2bf308360f2a2e628bdaf739715f73b32ad85e74362`；receipt id 为 Ubuntu `dae0c923c116cce1b6c95a54451f89b8`、Debian `eb14105f8db14e096bbd34ee093cd53e`。两次安装均 exit 0，empty-manifest ACK smoke 均 exit 0，manifest digest 为 Ubuntu `7c8ba7d8bccfd0de96172bd773dbad54deaf96b43f6227ced3dbcb836032f420`、Debian `4512bf90ddb29b39e69fe55bc9ff654471d50e485522895b12e26cfb3bc2f2ae`。记录命令形状如下（占位符表示恢复时提供的 canonical 路径，不写私有 home 绝对路径）：

```bash
node scripts/initialize-wsl-bridge.mjs Ubuntu <canonical-linux-node> /usr/bin/ssh <canonical-linux-npm-cli-js>
node scripts/initialize-wsl-bridge.mjs Debian <canonical-linux-node> /usr/bin/ssh <canonical-linux-npm-cli-js>
DSH_TEST_WSL_BRIDGE_FIXTURE=$(node tests/support/wsl-bridge-live-setup.mjs '<receipts-json-file>' '<windows-openssh-fixture-config>')
export DSH_TEST_WSL_BRIDGE_FIXTURE
pnpm exec vitest run tests/wsl-bridge-runtime.live.e2e.ts --reporter=verbose
```

setup stdout 为单个 JSON、exit 0。最早的过渡 setup 曾只向原 fixture `authorized_keys` 追加两条测试公钥；最终形态不编辑原 32223 sshd/config/service，而是在 Ubuntu home 下新建 0700 私有目录，authorized_keys 只含两条新生成测试公钥。最终 Bridge fixture 是 32225 loopback-only 用户态 sshd：publickey-only，`AllowStreamLocalForwarding local`；因该 Ubuntu OpenSSH build 对 Unix socket 也检查 local forwarding 权限，suite-only config 同时设 `AllowTcpForwarding local`（源码注释记录此行为），但不允许 remote/reverse forwarding，Bridge 自身无 TCP listener，agent/X11/tunnel 关闭。原 Windows config 的 Helper install 仍走 32223。废弃的 32224 中间形态曾完整复跑为 5 通过/2 失败、48.28s、exit 1，日志为 `Received request to connect to path /tmp/dsh-ssh-…/stdout, but the request was denied.`；该失败分类为 fixture 转发语义不足，不是生产 auth/forwarding 放宽依据。

最终完整 live 命令 exit 0：1 文件、7 通过、42.24s。计时：Ubuntu direct+tools 9256ms，Debian direct+tools 14115ms，hostname mismatch 845ms；Host stdout-cut Ubuntu 2064ms、Debian 2148ms；严格 `/proc` argv 复核后的单进程 SIGKILL Ubuntu 2060ms、Debian 1684ms。生产 plane live config 使用确定性 fixture wrapper `ssh` 原生路径；两个发行版的同名 alias `fixture` 分别解析到 `127.0.0.1`（Ubuntu）与 `localhost`（Debian），setup 对每个发行版以 `ssh -G` 和 `ssh fixture true` 验证。错误 expected hostname 在 Helper/SFTP spawn 前以 `host-identity-unverifiable` 拒绝。该 PASS 证明真实 ACK/plane/runtime、官方 POSIX Helper collected stdout、精确二进制 SFTP、测试组合内 registry/admission/copy/bash、stdout cut 与精确 guest SIGKILL 损失语义；它不是完整 raw stdin streaming、产品 admission/capability、Settings/Electron、独立 Linux host 或发行版迁移矩阵证据。两个 localhost 终点共享同一 Ubuntu fixture/WSL VM，不替代独立 Linux matrix。

在 slice 2 当时的边界内，channel/Bridge death 后的远端 cleanup 仍未证明：Bridge 的 `close` ACK 仅确认本地 Linux runtime 完成关闭流程，不证明远端 Helper 已清理；没有远端确认时结果仍未知。远端 SSH/SFTP hardlink ACK 不确定性只有合成证据；owner/follower ACK re-read、late ACK 与 sidecar ABA 仍只是合成 Host 证据，且未做 WSL global shutdown、发行版 terminate+restart 或清理删除（会中断既有环境），fixture daemon 与生成物保持现状。后续收尾结果见本节后的 W3-C 收尾核对，不回改此历史结论。POSIX Ubuntu source-only scratch 在 Linux dev pin `0.2.3-alpha.2` 下运行精确七文件 `tests/remote-manifest.spec.ts tests/remote-personal.spec.ts tests/remote-personal-stat-cache.spec.ts tests/remote-exec.spec.ts tests/remote-copy.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts`（`DSH_TEST_FIXTURE_PARENT=/var/tmp node ./node_modules/vitest/vitest.mjs run ... --reporter=dot`）：7 文件、206 通过、4 跳过、exit 0；仍无独立 POSIX matrix。部署 CLI re-export `WslRuntimeError` 并透传 probe/deployment 固定码；最终 Host runtime stalled-output 修复的合成 spec 为 `tests/wsl-bridge-runtime.spec.ts` 13 通过、exit 0。

最终 Host 修订后，复用已保存的 fixture JSON 顺序复跑，不重新部署 guest。定向 `pnpm exec vitest run` 共 16 文件（14 通过、2 跳过），273 通过、202 跳过、0 失败，exit 0。再次执行 `pnpm exec vitest run tests/wsl-bridge-runtime.live.e2e.ts --reporter=verbose`：1 文件、7 通过、56.31s、exit 0。`pnpm lint`、`pnpm typecheck`、`pnpm docs:check`、`git diff --check` 均 exit 0。

### W3-C 收尾核对（基准 4306e46）

本节是 W3-C 收尾证据的正本；持久语义以 [ADR-0056 的 W3-C 小节](../../decisions/ADR-0056-windows-ssh-initiator.md#w3-c关闭确认恢复与代次保留)为准。W3-C live 结果复制自已冻结的安全 transcript `$TEMP/wsl-w3c-evidence/live-full-final.txt`（该文件保存安全证据行与最终计数，不是逐字节完整的原始 stdout）；最终门禁计数来自同一证据目录中的对应 gate transcripts。没有为本文重跑测试。fixture sshd 32223/32225 保持运行；命令中的 `$TEMP`、receipt/config 占位符和 support wrapper 只属于显式测试组合，不暴露个人凭据、raw argv 或私有宿主路径。

最终 live 命令与门禁命令为：

```bash
unset MSYS_NO_PATHCONV
export PATH="$TEMP/dsh-pnpm-shim.vtqW8x:$PATH"
DSH_TEST_WSL_BRIDGE_FIXTURE="$(cat "$TEMP/wsl-fix-final.json")" \
  DSH_TEST_WSL_BRIDGE_TERMINATE=Debian \
  pnpm exec vitest run tests/wsl-bridge-runtime.live.e2e.ts --reporter=verbose
pnpm exec vitest run tests/wsl-bridge-runtime.spec.ts tests/windows-ssh-initiator-host.spec.ts tests/windows-ssh-initiator.spec.ts tests/wsl-deployment.spec.ts tests/remote-exec.spec.ts tests/remote-copy.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts --reporter=dot
pnpm lint
pnpm typecheck
pnpm docs:check
git diff --check
```

最终 live 结果：1 文件、22 测试全部通过，238.68s，exit 0。定向回归结果：7 文件通过、1 文件跳过，113 通过、82 跳过，6.21s，exit 0；仅有既存 dynamic export 的 Vite warning。`pnpm lint`、`pnpm typecheck`、`pnpm docs:check` 与 `git diff --check` 均 exit 0。

#### 生命周期故障矩阵

计时起点是故障注入，终点是第一次成功的独立 SSH 响应证明精确进程已退出；因此它是观测上界，不是 shutdown duration。`PID:starttick` 来自相应 `W3C-OBSERVE` 行；所有 matching-helper 记录的 `probeErrors=0`。

| Event/distro | ACK-only (no Helper) | Idle Helper | In flight |
| --- | --- | --- | --- |
| exact Bridge SIGKILL Ubuntu | PASS, N/A | 25268:2984275 / 798 ms | 25419:2985047 / 740 ms |
| exact Bridge SIGKILL Debian | PASS, N/A | 25613:2987933 / 690 ms | 25704:2988629 / 672 ms |
| stdout cut Ubuntu | PASS, direct runtime explicit rebind only, no Helper (original test) | 25816:2989305 / 524 ms | NOT_RUN |
| stdout cut Debian | PASS, direct runtime explicit rebind only, no Helper (original test) | 25911:2989922 / 488 ms | NOT_RUN |
| Debian terminate | PASS, N/A | 26074:2993230 / 10,555 ms | 26248:2995969 / 10,643 ms |
| Ubuntu terminate | NOT_RUN | NOT_RUN | NOT_RUN |
| WSL global shutdown | NOT_RUN | NOT_RUN | NOT_RUN |

11 个新增 lifecycle cases（两发行版 SIGKILL 三态、两发行版 stdout-cut idle、Debian terminate 三态）均记录 `loss=windows-initiator-runtime-unavailable/wsl-bridge-unavailable close=wsl-bridge-close-local-unknown noLaunchBeforeRefresh=true recovered=true`；plane 保持 `platform-deferred`；标准工具准入拒绝 `remote-unavailable` 且 callback body 不运行；旧 runtime 永久 ineligible，实际 loss 前已 pending 的 `done` 拒绝，无 replay。stdout-cut ACK-only 两行是既有 original direct-runtime explicit-rebind cases，不计入这 11 个新增 lifecycle cases。

初始只读 `wsl.exe --list --verbose` exit 0：Ubuntu `Running`、Debian `Stopped`、`docker-desktop` `Stopped`，全部为 WSL2；32223/32225 均已监听。复用的是前节已验证的 setup-generated fixture，没有手工拼接临时配置，也没有声称本轮重新 build fixture；setup 与 rebuild workflow 仍以[前述 fixture 小节](#w3-c-live-fixture-核对显式双发行版-pass有限)为准。三次 `wsl.exe --terminate Debian` 均 exit 0；每次都观察到 Ubuntu 在 terminate 前、loss 后与显式 refresh 后保持 `Running`，Debian 按 `Running/2 -> Stopped/2 -> Running/2` 变化。端点独立验证且两个端口均可连接；ACK-only 恢复用 Helper open 验证，另两个 terminate case 用 SFTP realpath 验证。这是显式 refresh 后的正向 restart/recovery 证据，不是自动重连。两个 sshd 服务从未停止，因此有意不 touch、不 rebuild。Ubuntu terminate 与 WSL global shutdown 未运行：它们一定会影响已安装的 fixture（包括 Ubuntu fixture observer），并可能影响无关 WSL workloads；Debian scoped terminate 是降级证据，不是 VM shutdown，也不是独立 host，不得表述为所有 WSL sessions 终止或由 VM exit 证明 cleanup。

#### Observer 方法与首轮事实

官方 Helper 在隔离 OpenSSH 下完成握手后，observer 通过 Ubuntu fixture wrapper 建立全新的 multiplex-off authenticated session，先按精确 node/helper argv 与 starttick 发现一个新增进程，再在注入前确认同一精确 `PID:starttick` 仍存活，随后只轮询目标 `/proc/<pid>/stat`：文件消失、PID 复用导致 starttick 不匹配，或状态为 exited/zombie 才算退出。deadline 为 30s lease 加 2s allowance；失败 probe 永远不算 absence。该机制不归因退出原因，也不保证 fixture 外的行为；不使用任何个人材料。

normal/malformed/lost local ACK 与 deferred tool no-redial 的合成证据独立成立：filtered RED 为 exit 1、4 个预期失败（三个缺诊断、一个 factory 被调用两次）；filtered GREEN 为 4 通过、25 跳过、exit 0；两文件回归为 28 通过、1 跳过、exit 0。首轮完整 18-case lifecycle run 为 17 通过、1 失败、exit 1；唯一失败是 Ubuntu in-flight SIGKILL 在注入前独立 SSH probe 10s timeout。收紧 observer 后定向结果为 1 通过、21 跳过、exit 0，观测 734ms，随后完整 22-case run 全绿。另有一次 filtered run 在到达测试 ID 前于 setup Helper-install hook 180s timeout；只读 fixture-health check 后重试为 4 通过、18 跳过、exit 0。该 setup timeout 不归因 root cause，也不作为产品 assertion 结果。

#### 代次切换、pin 与 owner/follower ACK 证据

fixture generation switching 实测四次：`Ubuntu→Debian`、`Debian→Ubuntu`、`Ubuntu→windows-openssh` 的旧进程均为 `flight=lost`（RPC result rejected）；`windows-openssh→Debian` 为 `flight=terminated`（non-successful exit result，不证明远端资源 cleanup）。每次旧 runtime 均 stale/ineligible/non-rebindable，新代次使用新的冻结发起端身份引用；四次标准准入均拒绝 `remote-unavailable`。endpoint 变更来自 fixture 内显式 config edit，不是 automatic migration。alias `fixture` 在 Ubuntu 解析为 `127.0.0.1`、在 Debian 解析为 `localhost`；B 使用 32223，WSL Bridge 使用 32225。

foreign pin 在每个发行版实测：`eligible=false children=1 crossFallback=false`；首次 launch argv 以所选发行版的 `--distribution` 开始，没有尝试启动另一个发行版。正确显式 pin + ACK 可新建 runtime，但不迁移凭据或 known_hosts。相关覆盖见 [tests/wsl-bridge-runtime.live.e2e.ts](../../../tests/wsl-bridge-runtime.live.e2e.ts)，持久代次保留规则见 [ADR-0056](../../decisions/ADR-0056-windows-ssh-initiator.md#w3-c关闭确认恢复与代次保留)。

```text
W3C-PIN distro=Ubuntu foreign=Debian eligible=false children=1 crossFallback=false
W3C-PIN distro=Debian foreign=Ubuntu eligible=false children=1 crossFallback=false
W3C-SWITCH from=Ubuntu to=Debian old=stale flight=lost digest=05f329a89316 admission=remote-unavailable
W3C-SWITCH from=Debian to=Ubuntu old=stale flight=lost digest=8327b466df37 admission=remote-unavailable
W3C-SWITCH from=Ubuntu to=windows-openssh old=stale flight=lost digest=7709b55a1701 admission=remote-unavailable
W3C-SWITCH from=windows-openssh to=Debian old=stale flight=terminated digest=b99579e8df03 admission=remote-unavailable
W3C-ACK-REREAD kind=sidecar-aba owner=personal-config-conflict follower=personal-config-conflict retired=true
W3C-ACK-REREAD kind=config-revision owner=personal-config-conflict follower=personal-config-conflict retired=true
```

owner/follower late-ACK 证据在单个 Windows process 内使用两个真实 Host contexts、真实 NTFS 与本地 v1 named pipe；v1 snapshot、roles 与 epoch 均核验。post-wire-ACK consumption 在测试缝有意 hold：sidecar `Ubuntu→Debian→Ubuntu` CAS 与独立的 config revision mutation 两个阶段中，owner 与 follower 各自拒绝为 `personal-config-conflict`、两个 captured runtimes 均 retired、无投影发布。显式 fresh ACKs 随后收敛到同一 digest 但不同 runtime/identity references，无 remote-2。线上的 ACK 延迟／取消及 configure-disable 竞态仍只有合成证据；双 Host 跨进程时序未运行。

真实 no-replace 与真实 SFTP success 已存在，但 interrupt-after-submit/before-hardlink-reply 的不确定性仍是合成证据：random cut 不能把故障精确放在正确 SFTP acknowledgement boundary；deterministic fault proxy 又会改变 fixture protocol/instrumentation。因此继续保持：uncertain outcome 报 `unknown`、绝不 replay、committed outcome 不 rollback。

### W4 阶段 A 接续核对（生产准入开放，非发布决定）

- 设计：ADR-0056 新增「W4 生产准入开放修订（阶段 A）」。准入条件为有效 identity + 当前代 runtime + B/C 各自证据 + 两项受保护复读 + 当前 v1/remote-2 epoch；`requirePersonal` 继续拒绝；POSIX 不变。
- RED→green：新增 `tests/windows-remote-admission.spec.ts` 初次 3/3 失败（B owner/follower 不 ready、B binding 不开始、C owner 不 ready）；实现后 3/3 通过。
- 定向复跑：`tests/windows-ssh-initiator-host.spec.ts` 12 通过/1 跳过；`tests/windows-remote-multiprocess.e2e.ts` 2/2 通过；`tests/ssh-compat.spec.ts` 7/7；`pnpm lint` 与 `pnpm typecheck` 均 exit 0。
- 行为证据：B owner/follower 在构造、绑定、复读和 hello 后可 `remoteList`；B 接线期间 sidecar 移动会退役 runtime 且拒绝；C 只有 Bridge ACK 后 ready，loss 后工具准入拒绝且不 redial。跨进程 hello、错误 digest 拒绝、ABA peer 退役与 takeover 新 epoch 仍通过；非 hello `remote-snapshot` 现在按授权域返回，而未登记 endpoint 的 operation 到达 `endpoint-not-registered`。
- 限制：跨进程测试子进程使用受控 B runtime double 以隔离 remote-2/admission 面；它不构成真实 SSH 网络、Helper、TLS-PSK、Settings、产品旅程、Electron、独立 Linux/macOS/ARM64 或发布验收。W4 仍 BLOCKED。

### W4 阶段 B 接续核对（Settings 与 i18n，非发布决定）

- 设计：ADR-0056 新增「W4 Settings 选择面修订（阶段 B）」。Settings scoped `sshInitiatorSelect` 严格 schema 只接受 unset、`windows-openssh` 或 Host 受信 `wslRuntimePaths` 精确发行版；写入是受保护 `.initiator.json` CAS，随后 `refreshRemotePersonal()` 重新解析。UI 不暴露 runtime path、pin 或凭据，`requirePersonal` 与连接/凭据管理的 win32 拒绝不变。
- 实现：插件详情页全局 SSH Settings 增加发起端分类，项目级 Workspace Folders 对话框不伪装该项目状态。选择、确认、风险、并发冲突、不可信/不可读选择、stored/effective/status 与常见后端拒绝均八语言化；stored choice 不渲染成准入。
- RED→green/门禁：Windows scoped API 用例最初因 `initiator` 投影缺席失败，实现后通过；locale parity 初次揭露非英语占位与 `windows-openssh-unavailable` 文案缺失，修正后 `tests/locale-parity.spec.ts` + `tests/client-ssh-panel.spec.tsx` 81/81 通过，后续新增中文插值用例单独通过。`tests/command.spec.ts` 全文件 80 通过/3 跳过；`pnpm lint`、`pnpm typecheck`、`pnpm docs:check`、`git diff --check` exit 0。
- 明确证据：Windows 用例覆盖首次 B 选择、CAS conflict、畸形发行版 wire 拒绝、无受信行发行版 `wsl-distribution-untrusted`、投影不泄漏 `/opt` path 或 pin；POSIX 用例证明 status 无 initiator 投影且 select 拒绝 `remote-personal-unavailable`。UI 用例覆盖确认前不写、取消不写、确认后精确发送 B/WSL 选择、只列受信 Ubuntu、冲突后要求宿主刷新、中文 WSL 名称插值与后端状态文案。
- 限制：未启动真实产品 Host 或浏览器；未验证重启后生效、B↔C 产品切换、发行版消失、多 Host、remote tools、Electron 或八语言人工视觉审查。W4 仍 BLOCKED。

### W4 阶段 C 接续核对（真实产品旅程探针，非发布决定）

- 实现/设施：新增 `scripts/probe-windows-product-journeys.mjs`。探针在隔离 `DSH_HOME` 中通过真实 `dsh plugin add` 安装当前插件，再按精确 `0.2.3-alpha.2` 安装四个 SSH peer 包，写入真实 profile patch，使用 `bootProfile()` 的 Host 组合、受保护 personal store、scoped Settings 选择实现、Windows OpenSSH/WSL runtime、fixture sshd 与远端 Helper。它不启动 GUI shell，不读取或复用个人凭据。Windows OpenSSH 不遵循进程内覆盖的用户目录，因此探针只有在显式 `W4_PRODUCT_ALLOW_OPERATOR_SSH_CONFIG=1` 时才向真实用户 SSH config 写一个精确 fixture-only `Host fixture` stanza；退出时仅当内容逐字节未变才删除。本轮结束后已确认该文件不存在。
- 运行形状：`DSH_HARNESS_REPO=<harness-checkout> W4_FIXTURE_JSON=<authorized-fixture.json> W4_PRODUCT_ALLOW_OPERATOR_SSH_CONFIG=1 W4_PRODUCT_KEEP=1 node --experimental-transform-types scripts/probe-windows-product-journeys.mjs`。本轮进程 exit 0；结构化证据保存在本轮保留的 `%TEMP%\dsh-w4-product-cznSBs\product-journey-evidence.json`。exit 0 只表示探针完成取证，不表示每个附加 shutdown 细胞均已证明；证据内 `host-dispose-multi-host-a` 明确为失败/NOT_RUN。
- 启动顺序缺陷及修复：首轮真实探针暴露 `multi-root-registry` 早于后续行解析 SSH，而 profile package capture 只在后续行发生，重启后可保持 deferred。现在 compatibility row 在挂载时用同一 startup report 捕获 SSH package identity；`tests/ssh-profile.spec.ts` 新增排序回归，定向结果 1 通过/5 平台跳过。真实探针随后的重启细胞通过。
- 产品旅程结果：初始未选 fail-closed（`windows-initiator-unset`）；首次选 B 后 `ready/windows-initiator-runtime-wired`；注册 endpoint 后 `remote_bash` stdout 精确等于 token、`remote_copy` committed、远端复读 `copy-verified`。重启后 B 选择仍生效且工具再次通过。B→C(Ubuntu) 与 Ubuntu→Debian 切换均达到 `ready`；切换后旧 endpoint 先正确 `endpoint-withheld`，重新登记后两个发行版的 `remote_bash`/`remote_copy`/verify 均通过。Settings 对无受信行的 `NotARealDistro` 拒绝 `wsl-distribution-untrusted` 且 stored revision/choice 不变。用受保护 sidecar CAS 精确置入“发行版已消失”的事后状态后，真实 Registry 解析为 `platform-deferred/wsl-distribution-unavailable` 且 WSL runtime 不发布。两个同时打开的 Host 均 remote ready，authority 分别为 active/follower，未出现双 owner。
- 明确边界：这是真实 profile/plugin/Host/runtime/SSH/Helper 证据，但 personal manifest 与 binding 由探针直接写入隔离 store，不是桌面 GUI 点击；多 Host 是同一探针进程内的两个真实 Host composition，不是两个独立 OS 进程。`requirePersonal` 在 win32 仍按设计拒绝，因此解绑/删除/重绑为 BLOCKED/NOT_RUN，未用 POSIX 管理路径替代。owner Host 的 in-process fiber shutdown 在先行运行中保持 pending，本轮未再等待或伪装通过；这不是产品旅程矩阵的放行证据，列入后续评审。Electron、独立 Linux/macOS/ARM64、GUI shell、八语言人工视觉审查与五项独立评审仍 NOT_RUN。

### W4 live 证据链和解

设计前提：ADR-0056 所说的 `wired` 是按当前代次证明的后端投影，其本身不单独授权。owner 必须在当前 v1 lease/epoch 下已经打开 grant table；follower 不打开表，只有当前 v1 代次的 remote-2 hello 被采纳后才 ready。缺少工厂、Bridge 丢失或 protected 复读冲突时保持 deferred，不因磁盘上存在 grant 文件而开放；deferred 状态下的工具调用不得触发重拨。切换前的旧 protected 证据必须拒绝；换代后新 runtime 可以 ready，但旧 grant 已 withheld，且旧 runtime/flight 不得复活。B 的三项工具用例必须穿过 Registry 的真实准入；其余五项继续只证明控制/TLS/SFTP/Helper 失代与拒绝。C 的两项直连＋工具用例走当前 owner；三个故障族共 11 项证明 ready→deferred→显式 refresh 后新代 ready；另外七个直接运行时用例（mismatch、两个 stdout、两个 SIGKILL、两个 pin）继续只验证后端，不冒充 admission；单独的切换与晚 ACK 用例验证边界及当前代恢复。`requirePersonal` 始终拒绝。

实测记录（2026-11-28，Windows 11 x64，Node `v24.22.3`，pnpm `11.25.0`，授权同 VM fixture）：既有 32223 Ubuntu sshd 在核对固定 fixture 路径、唯一 `sshd_config`、端口 `32223`、host key fingerprint `SHA256:z87JkGHtTIbaV5FtHeMLeN0wUnpQMXs2oaJgFbVVKZM` 与 `sshd -t` 后原样启动，未改配置；32225 由 checked-in `tests/support/wsl-bridge-live-setup.mjs` 按既有 receipts 重建。两个 sshd 均留运行；未读取个人凭据或私钥。RED 使用 `git show HEAD:...` 生成的临时原测试文件并在跑后仅删除这两个副本：B exit 1，5 通过/3 失败，三项工具用例实际 `platform-deferred/windows-initiator-runtime-unavailable`，旧断言期待 wired；C exit 1，7 通过/15 失败，其中 14 项是当前实现已 `ready/windows-initiator-runtime-wired` 而旧断言仍期待 deferred wired，晚 ACK 旧组合还暴露裸测试 Context 缺少 Host profile package location 的 B 构造缝。最终 green：B exit 0，8/8，48.36s；C exit 0，22/22，189.07s。

逐用例映射：B 前五项继续只证明安装/Helper/TLS-PSK 三路转发/Control loss/stdout cut/digest 拒绝；`admits remote bash/upload/download through the current Windows OpenSSH owner generation` 三项穿过真实 Registry `addRemote`、准入队列、owner grant table、`remote_bash`/`remote_copy` 与 fixture SSH/Helper。C 的两项 `ACKs the current owner generation...` 同时在 Ubuntu/Debian 证明直接 runtime 与 owner admission；11 项 lifecycle 故障（6 SIGKILL、2 stdout-cut、3 Debian scoped terminate）均先 ready、故障后 deferred、显式 refresh 后新代 ready；另外 7 项 mismatch/stdout/SIGKILL/pin 仍只是后端证据。切换用例四轮均记录 `admission=old-withheld,new-admitted`：Ubuntu→Debian digest `b80f5fadf744`、Debian→Ubuntu `d03ed10be014`、Ubuntu→B `5a4508551dd5`、B→Debian `fdf4923750e8`；前三轮旧 flight `lost`，B 旧 flight `terminated`，旧 runtime 均 stale 且未复活。晚 ACK 的 sidecar-aba 与 config-revision 两族均使 owner/follower `personal-config-conflict`、旧 runtime retired、deferred 调用 `remote-unavailable` 且不 redial；owner 已合法打开的 table 仅作为同一 handle 保留而非授权来源，follower 无 client。最终显式 refresh 后 owner/follower 均 ready/wired，follower `remoteList` 返回与 owner 相同的 epoch/manifestDigest 且 `grants=[]`。

故障 observer 聚合：11/11 lifecycle 行都是 `loss=windows-initiator-runtime-unavailable/wsl-bridge-unavailable`、`noLaunchBeforeRefresh=true`、`recovered=true`。8 条有 Helper 的 observer 均 `outcome=exited`、`probeErrors=0`；SIGKILL elapsedMs 为 Ubuntu 531/688、Debian 603/552，stdout-cut 为 Ubuntu 388、Debian 386，Debian terminate 为 10525/10508（ACK-only 无 Helper 计时）。三项 terminate 均观察 `Ubuntu:Running,Debian:Running` → loss 后 `Debian:Stopped` → refresh 后 `Debian:Running`。pin 拒绝两项均 `eligible=false` 且 `crossFallback=false`。两套 harness 的 `requirePersonal` 仍拒绝 `remote-personal-unavailable`。

验证门禁：`pnpm lint`、`pnpm typecheck`、`pnpm docs:check` 均 exit 0；定向合成/跨进程命令 `pnpm exec vitest run tests/windows-remote-admission.spec.ts tests/windows-remote-multiprocess.e2e.ts tests/windows-ssh-initiator-host.spec.ts tests/ssh-profile.spec.ts` exit 0，4 文件通过，18 通过/6 跳过；`git diff --check` exit 0。限制不变：裸 source-tree Registry Context 没有真实 Host profile package-location capture，因此测试注入的 B 工厂在同一个真实 `createWindowsOpenSshInitiator` 上补齐本测试已解析的 exact Host SSH artifact gate；这不是生产动态 profile 解析证据，也不是 factory double。fixture-backed Registry admission 仍不等于 installed product journey，Electron、独立平台、GUI/人工 i18n、五项独立评审和完整 release 评估仍 NOT_RUN；本节不构成发布裁量，W4 与 Overall 仍 BLOCKED。

### W4 phase 2 Electron 与产品旅程收口

Electron 结论（冻结证据，2026-11-28，未启动 GUI shell）：安装产物为 Electron `44.7.0` / Node `24.21.0`，`@deepseek-ai/dsh`、Desktop Host 与 app-boot 均 `0.2.2-rc.5`。隔离 scratch `dsh-electron-feas.8frzK7` 中，真实 Electron 的 Desktop Host CLI `--version` exit 0 并输出 `0.2.2-rc.5`；本插件 pack exit 0。全新 scratch 首次 `plugin --profile desktop add` 按上游设计 exit 1（Desktop profile 尚未初始化）；仅在该 scratch 内按 upstream `PROFILE_TEMPLATES.web` 初始化后，插件 add exit 0，四个 SSH 包 `@deepseek-ai/dsh-ssh` / `dsh-fs-ssh` / `dsh-subprocess-ssh` / `dsh-sandbox-ssh` 全部以精确 `0.2.2-rc.5` add exit 0。四者 manifest 与 entry 均存在且为 profile scope，但 exact `createRequire(<ssh manifest>)` 对照真实 `createRuntimeResolution()` installation table 时，非 SSH installation peer 分别产生 12/4/3/2 个 mismatch：resolution table 选择 ASAR 内 installation copy，而 profile SSH 包自身无法解析到同一 copy。按 `inspectPackage()`/`inspectSshProfile()` 语义这不是缺失或版本 mismatch，而是 package inspection `unresolvable` 后的 `ssh-deps-resolution`，不返回 eligible gate。安装树同时只有 `resources/runtime/cli/bin/dsh.cmd`、无 extensionless `dsh`，保留 Windows CLI 发现/执行风险。未安装额外 shared peer、未改 ASAR、未手工接线；Electron B/C 因此 NOT_RUN 并封存。历史“installed Host transport”只证明传输，不补作本准入/产品证据。

修正后的产品旅程（同一授权 fixture，32223 dedicated Windows identity、32225 generated-distro-key WSL target；operator config 采用 `wx` 独占创建且运行后确认不存在）：此前两次失败分别是 fixture key 未被 32225 authorized_keys 接收以及复制 key 的 Windows ACL 过宽，均为探针设施问题，不记作生产证据。本轮永久探针只修正端口拓扑与 disposal 记录；B→C 前通过 protected personal store CAS 把 seeded fixture endpoint 从 `WINDOWS_PORT` 改到 WSL-only `PORT`，不新增证据步骤。第一次真实修正运行 `%TEMP%/dsh-w4-product-67qixr` 与 instrumentation 运行 `%TEMP%/dsh-w4-product-4RA0Fq` 都在预期 24 步中完成前 23 步且 23/23 PASS：初始 fail-closed、B ready/register/tools、首次 owner dispose fulfilled、重启 B ready/tools、B→Ubuntu 与 Ubuntu→Debian 的 stale endpoint withheld、重登记及两侧工具复读、无效/消失发行版拒绝、switching dispose fulfilled、多 Host 精确 active/follower、follower B dispose fulfilled。缺少的第 24 步仍是 `host-dispose-multi-host-a`，所以两轮都不是绿色产品旅程；进程在 bounded 观察后终止，exit artifact 为 1。

owner pending 根因边界已有实测：instrumented trace 中 multi-host-a 的 `configureRemote`、plane owner/domain close、`releaseAuthority`、`drainMutations`、registry domain close、第二次 `closeOwner` 均 begin/settled；随后 `lease.release` begin 后无 settled，5 秒 timeout 也未执行，进程持续约一个 CPU core。通过 `process._debugProcess` 激活 inspector 并 CDP pause 捕获到 6588 帧：绝大多数帧在 `hookCommonJsLoad` / `installPackageHooks` / `loadNodeInternals` / `require` 之间重复，栈尾为 `loadSyncFrom` → `loadHostKoffi` → `kernel32` → `releaseLockHandleWin32` → `RegistryAuthorityLease.release`。因此 pending 不是 upstream fiber provision/dependent 空等，也不是已测得的 Windows semaphore close 阻塞；它是多 Host 同进程 teardown 中 lease release 的 lazy host-Koffi `require` 触发 upstream HMR `PackageManifests` CommonJS hooks 递归重入，JavaScript 栈/微任务占满事件循环，未能到达 semaphore close continuation。限制：这是同一探针进程内两个真实 Host composition，不是两个独立 OS 进程；owner shutdown 仍 NOT_RUN/未通过，release 状态不变。

### W4 阶段 3 修正与复验

2026-11-28；Windows 11 x64、Node `24.22.3`、pnpm `11.25.0`。本节记录已经合入工作树并完成复验的三项聚焦修正：Windows lease 在获取时保留绑定精确 native function pointers 的同步 release closure，teardown 不再执行 lazy module lookup，POSIX 获取/释放路径不变；active owner 在证据缺失时不得打开 grant table，并在异步打开前后核对同一 owner/runtime/snapshot/hello digest；C 的 remote-2 hello proof 绑定受保护 revision、manifest digest、精确 ACKed pin 与 probed runtime facts 的确定性摘要，B legacy digest、stored grant digest、POSIX wire 均不变。

冻结复验证据：新增准入回归在 source edit 前 RED，3 PASS / 2 FAIL；第一例证明 live enable 首次 runtime bind 尚未完成时 owner table 已打开，第二例证明不同 C pin 在相同 manifest/v1 epoch 下错误达到 `ready`。修正后三个聚焦文件 `windows-remote-admission`、`registry-lease`、`windows-remote-multiprocess` 合计 18 PASS。同一代码的最终 Windows 门禁均 exit 0：`compat:check`、`lint`、`typecheck`、`build`、`licenses:check`、`docs:check`、`pack:check`（制品 364 members）、`smoke:packed`（122 PASS / 0 FAIL / 1 skip；唯一 skip 是 MSIX `pwsh` 导致无可用 packed ACL runner；实际 `dsh plugin add <tarball>` 在隔离外部 `%TEMP%/dsh-packed-23844` 安装，无 Koffi build approval，behavior battery 演练的是已加载制品）、完整 `pnpm test`（166 files passed / 25 skipped，2534 tests passed / 540 skipped）。SSH targeted 为 40 files passed / 13 skipped，516 tests passed / 323 skipped。

Live/product 证据：B live 8/8 PASS，53.61s。C 首跑 21/22、219.03s、exit 1，唯一失败是 Ubuntu in-flight 精确 kill 注入调用子进程自身收到 `SIGTERM`；底层 transient 原因未证实；该失败本身在复跑中未复现。未改代码或测试，同一完整 C 套件复跑 22/22 PASS、202.22s、exit 0，所有 Debian scoped terminate cases 均启用。最终产品探针 exit 0；`%TEMP%/dsh-w4-product-c97rpQ/product-journey-evidence.json` 的 `final.completed=true`，24/24 PASS、无 failed cells，两 Host active/follower 角色及四项 disposal（first-selection、switching、multi-host-b、multi-host-a）全部 fulfilled，运行后 operator SSH config 经 existence-only 检查确认不存在。

owner release 现在捕获 acquisition-time bindings；对旧 pending 边界的精确复现为绿色。旧 trace 是在 registry mutation queues 与两个 domain 都已 drain/close 之后停在 lease release，因此该故障损害的是 cleanup/takeover availability，没有证据表明它扩大 admission 或 authorization。产品证据仍是同一探针进程内真实 Host composition，不是完整跨进程 installed product，也不是独立平台证明。日志 basename 前缀为 `%TEMP%/dsh-w4-live.HxF3GX` 下的 `p3-*`。

### W4 独立 Linux VPS 补证

2026-11-28，执行基线 `11b9218`，测试设施提交 `9b18c76`、`65f9852`。发起侧 Windows 11 x64 / Node `24.22.3` / pnpm `11.25.0`，C 仅显式 Ubuntu 与 Debian WSL2。对端是独立 VPS `64.118.132.14`（Debian 13.7 / Linux `6.12.115+deb13.1-amd64` / x64 / OpenSSH `10.0p2`），不是同 VM，发起端未配置 SSH 代理或隧道。22 仅用于严格核验的维护连接；B `32223`、C `32225` 均直连 `0.0.0.0` 上的 `dshfix`（UID 1001）用户态 sshd，两监听器共用独立主机指纹 `SHA256:9yMsEZR6iExN9sZZwfWL28AAfZYbxdPUwqr4RwTlf4Y`，与维护端口指纹和同 VM 指纹不同。旧用户、系统 sshd、防火墙、系统包及同 VM fixture 未改动。

#### 构造与逐步验收

- 只读探明确认 22、发行版、用户、无系统 Node/Git 以及官方 Node/npm HTTPS。先前高位 TCP connect 不代表直达，首次 marker 缺少有效同期 loopback 对照，不作因果推断；同步探针经 VPS 内 loopback 阳性对照后，Windows 两端口读到精确 marker 且 VPS 同窗口记录 external accept（0/0），临时监听自然退出。
- 专用非特权账户先在 22 完成严格 BatchMode；按 [VPS setup](../../../tests/support/vps-live-setup.mjs) 使用 `node --experimental-transform-types tests/support/vps-live-setup.mjs <host> <user> <windows-port> <bridge-port> <debian-host> <receipts-json> <output-dir>`，参数为明确目标、已有两发行版本地 Node/Bridge 部署 receipts 和已准备好的独立维护材料/空白 fixture 输出目录，细节以脚本为准。它使用专用账户 home 下的 `dsh-vps-live/workspace`、官方 SHA-256 核对的用户目录 Node `v24.22.3`，为 B 及两个 C 客户端分别生成独立身份。服务端 B 仅允许 B 身份且禁止转发；C 只允许两发行版身份、仅 local TCP/StreamLocal，禁反向转发、agent/X11/tunnel，供官方 Helper 的 Unix sockets 使用。Windows 初次无认证 accept-new 与已钉死 22 上取得的独立指纹交叉核验，之后 strict；Windows 和 Ubuntu/Debian 独立 `ssh -G` 与 strict 会话通过，C `fixture` alias 分别解析为 `64.118.132.14` / `64.118.132.14.` 并实证指向同一 IPv4。生产形状 installer 部署 `@deepseek-ai/dsh-ssh@0.2.3-alpha.2`，校验 Host artifact 及 npm tree，官方 Helper 实测 stdio RPC、identity、heartbeat、close ACK；该探针在已运行 endpoint 另复验 exit 0。最终源码以 Node transform flag 替代初跑临时 transpile；仅在现有 endpoint 做 probe 复验，未声称最终脚本冷启再铺设。
- 在 Git Bash 下，用 `MSYS_NO_PATHCONV=1` 直接运行 setup/旅程的 Node 命令；`pnpm` 测试调用不设该变量。把 setup 的 JSON stdout 留在 `%TEMP%`，分别投影为 B 的 `DSH_TEST_WINDOWS_OPENSSH_FIXTURE`（config/alias/node/workspace/account/hostname/port/hostKey）与 C 的 `DSH_TEST_WSL_BRIDGE_FIXTURE`（完整 JSON）；`W4_FIXTURE_JSON` 则是该文件的正斜杠路径。产品探针需 `W4_PRODUCT_ALLOW_OPERATOR_SSH_CONFIG=1` 且操作员 SSH 配置原先缺席；它不覆盖已有文件。
- 设施差异：Git/MSYS 生成的首个维护测试身份被原生 Windows OpenSSH ACL 拒绝，只收紧该 scratch 文件；setup 早期拒绝已存在的预期临时输入及生成脚本 shell `case` 转义错误均在 fixture 层修正，仅清理一次失败产生的专用临时目录后完成构造。无密码写入产物。

#### Windows 独立远端结果

| 证据 | 结果 |
| --- | --- |
| B `windows-openssh-runtime.live.e2e.ts` | 8/8、exit 0、171.78 s；真实 Helper、三路 TLS-PSK、SFTP、精确远端 Helper 停止和本地 stdout cut、分代、digest 预拒绝、Registry `remote_bash`／上传／下载。 |
| C `wsl-bridge-runtime.live.e2e.ts` | 首跑 16/22、exit 1（311.15 s）；更正 fixture 后 22/22、exit 0（497.86 s）。两发行版真实 ACK、工具/SFTP、foreign pin/no fallback、晚 ACK/sidecar ABA/config revision、四次切换旧端点拒绝/新端点准入。三个 Debian scoped terminate（ACK-only、idle Helper、in-flight）均跑到故障、保持 Ubuntu 在运行，显式 refresh 后重新 open 或 SFTP realpath；未测 Ubuntu terminate、全局 WSL shutdown 或自动重连。 |
| 已安装产品旅程 | `W4_FIXTURE_JSON` 指向 VPS fixture，真实 `dsh plugin add`、独立 `DSH_HOME` 和真实 profile；24/24、`completed=true`、exit 0、187.62 s，零失败、四项 disposal fulfilled、operator SSH config 最终缺席。首选/重启 B、B→C/Ubuntu→Debian、withheld/re-register、拒绝不可信及 seeded disappearance、同进程双 Host active/follower、四个 exec/copy 内容复读通过；已提交 copy 仍报告 `staging=residual`，不主张完整远端清理。 |

C 首跑六项（两发行版 ACK/工具、两项 in-flight SIGKILL、Debian in-flight terminate、切换链）均对应 VPS 的 12 条 stdout/stderr StreamLocal 拒绝：OpenSSH 10.0p2 对 direct-streamlocal 也执行 `PermitOpen none`。移除该 C fixture 专用限制、保留 local-only，`sshd -t` 后仅重载 C daemon（B PID/配置不变），复跑无新增拒绝。此为已定性的夹具配置问题，不是网络 flake 或生产回归；无测试断言或 timeout 调整。观察器仍通过独立、禁 multiplex 的 SSH 逐个核对 `/proc` 精确 `PID:starttick`；Debian terminate 的 idle `65804:25618838`（13,423 ms）与 in-flight `65885:25622287`（11,947 ms）均退出，`probeErrors=0`。其他六个精确实例也在 1,878–4,115 ms 被观察退出；时间是观察上界，不是清理时长或因果证明。产品首跑 exit 1 发生于漏载 Windows pnpm shim 的 `dsh plugin add`（未启动 Host）；补 PATH 后复跑通过，和 C 设施故障分别记录。运行使用同一 harness，C 显式 `DSH_TEST_WSL_BRIDGE_TERMINATE=Debian`，无断言降级。

#### 原生 POSIX 与已知遗留

- `git archive` 经严格维护 SSH 展开干净 `65f9852493280f2bacaf3f6ed2ac4bff56c652ca`；VPS 逐文件核对路径、可执行位及 `SHA1("blob <size>\0" + bytes)`，850/850 与本地 HEAD 等同（NUL 清单 SHA-256 `6d6a6bfe890263b9e1c446a88cda5ca05e79b5a8c8b5993439b0ce9a54083e80`）。只在该用户目录解包 Debian Git `2.47.3` 并安装精确 pnpm `11.25.0`，无系统软件变更。
- 1 vCPU / 864 MiB、无 swap。`pnpm install --frozen-lockfile` 锁文件检查通过后，在 753/817 已下载、52 已添加时被 SIGKILL（exit 137；`user.slice/memory.events` 的 `oom_kill=1`）。复用缓存的续跑在 SSH 断开时返回 255，远端最终安装状态未知；随后 22 仍超时在 banner exchange，原因未证实。`pnpm build` 与全量 `pnpm test` 均 NOT_RUN；同 VM `db5d3aa` 的 2,797 PASS / 144 skip 不是 VPS 对照结果，不能量化原生 POSIX 计数差异或评估回归。本轮未改生产代码或 POSIX 行为；恢复 SSH 后在内存足够的环境继续。本段保留第一次尝试的历史状态，扩容后结果见下节。
- 遗留清单（最后可核验状态）：专用用户 `dshfix`、`~/dsh-vps-live/` 的两用户态 sshd / 日志 / workspace / Node（最后确认 B/C master 分别 63199/63201；后续失联时存活未知），`~/.dsh-helper/0.2.3-alpha.2/`、`~/w4-native-65f9852493280f2bacaf3f6ed2ac4bff56c652ca/` 的源码树、用户态 Git/pnpm、安装记录和部分依赖、用户态 npm/pnpm 缓存、workspace 下产品测试写入（含 `.w4-product`）。未删除遗留；维护入口恢复后由操作者决定清理。临时本机测试材料不入库。原始安全证据文件 basename 可写 `b-vps.log` / `c-vps.log` / `c-vps-fixed.log` / `product-evidence.json` / `native.log`，不含凭据，禁止提交日志。

#### 扩容后原生 Linux 复验

同一 Debian 13.7 x64 对端的严格维护 SSH 后来恢复。扩容后实测 3,936 MiB 内存、无 swap；CPU present `0-1`、online 仅 `0`，`nproc=1`。未重启，也未更改 CPU 或系统配置。复验复用提交 `65f9852` 的源树与依赖缓存；忽略仅由工具生成且不在 HEAD 的 `lib/` 和 `node_modules/` 后，再次核对 850/850 路径、可执行位与 blob 字节，清单摘要不变。早前对 receipt 的调查不能证明 warm retry 的最终状态；`lib/` 仅被识别为工具生成物。

- 工具仍为 Node `v24.22.3` / pnpm `11.25.0` / Git `2.47.3`。`pnpm install --frozen-lockfile --network-concurrency=1 --child-concurrency=1` 和 `pnpm build` 均 exit 0。`DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm test --maxWorkers=1 --no-file-parallelism` 的全量运行只调整并发及 reporter，无过滤、跳过规则、超时或断言修改：357.03 s、exit 1；173 个文件通过、5 个失败、13 个全跳过；测试为 2,851 通过 / 7 失败 / 216 跳过。最初一次 stdin 是 CRLF，bash 在 `set -o pipefail` 前置解析时报错 exit 2，未开始任何步骤；规范 LF 后跑出上述完整结果。原始 reporter 文件 basename 为 `native-2h4g-vitest.json`（SHA-256 `ebbfe568528d13ad3def95a83825817a39d1ac9fa8b2b95ed922fcc72fe66175`）。历史 WSL `db5d3aa` 的 2,797 PASS / 144 skip 属于不同 SHA/集合，不是同类回归计数。
- 7 个失败覆盖四类。第一类是 `authority-native` 1 项 `spawn bwrap ENOENT`；仅在用户 scratch 内解包经 checksum 核验的 Debian bubblewrap `0.12.0`（非系统安装）、验证真实 launcher 后，定向 authority 测试 1 PASS，另 13 项为过滤未选。第二类是 `ssh-config-link-symlink` 1 项：测试期望 `0640`，但复验 recipe 的 `umask 077` 产生 `0600`；同一断言在 `umask 022` 子 shell 中 4/4 通过。这两类均确认为 harness/environment 因素，未证明对应生产回归。
- 第三类是 `wsl-bridge-runtime` 1 项与 `wsl-deployment` 3 项：原生 Linux 缺少 `wsl.exe`，或被 win32 guard 明确拒绝；这些测试在 Linux 上进入了 Windows-specific 路径，不构成 native POSIX 行为回归证据，但在全量结果中仍全部计为 FAIL，未修改或跳过测试。第四类是 `remote-personal-ops` R6 1 项：实际为 `credential secret is missing`，而期望 remote key refusal；全量和两文件定向运行均复现（定向 81 PASS / 1 FAIL）。同一症状也记录在较早 WSL 测试证据中。隔离插桩的 in-place 与 atomic replacement 两案均通过；in-place 的 mtime 已变化，因此 same-identity-cache 假设仍未确认，该结果既没有确立修复，也不能排除回归。未做生产改动。保留原始全量 red；诊断后未重跑全量 suite。
- 用户拥有的 scratch 现在还包含 user-space bubblewrap 与后续定向日志；上一节的遗留清单仍按当时最后可核验状态保留。

#### W4 收官阶段 1：C live 重复性与时序

干净 `7473ee7`、相同 VPS fixture、`DSH_TEST_WSL_BRIDGE_TERMINATE=Debian`、五轮串行，未改源码、夹具配置或测试参数。此前独立复核两轮为 21/22，其中一轮的 Debian idle stdout-cut 于 24.2 s 失败；该历史结果不混入本轮分母。

网络采样用现有、严格校验的 `fixture` alias，禁 multiplex。TCP 记录本机 `connect` 回调（含解析和客户端协议栈，**不是端到端 RTT**）；SSH RTT 是一条已认证会话内串行发送独立 token 并读回同一 token，首个 warm-up 不计；fresh SSH 含进程启动、握手、认证和远端命令。表内为 `n：min/p50/p95/max`（ms，最近秩分位数）。

| 客户端 → 目标 | TCP connect | SSH echo RTT | Fresh SSH |
| --- | --- | --- | --- |
| Windows → 同 VM | 24：0.9/1.5/2.8/4.5 | 24：0.5/1.1/4.3/4.6 | 24：200.5/247.5/304.6/393.0 |
| Windows → VPS | 24：0.5/1.7/3.2/6.3 | 24：134.2/136.7/432.1/444.3 | 24：1348.1/1868.8/4163.5/4514.7 |
| Ubuntu WSL → 同 VM | 24：0.2/0.6/4.9/8.4 | 24：0.9/1.5/2.1/2.4 | 24：229.8/265.2/300.5/325.2 |
| Ubuntu WSL → VPS | 24：0.7/1.1/2.8/3.4 | 24：107.4/109.7/112.8/117.3 | 23：1423.2/1746.8/3283.8/4073.6 |
| Debian WSL → 同 VM | 24：0.8/1.5/8.8/18.1 | 24：0.7/1.1/2.1/2.3 | 24：210.3/236.0/270.7/290.3 |
| Debian WSL → VPS | 24：3.3/6.6/11.2/16.5 | 24：67.5/69.1/90.2/95.4 | 24：1048.9/1433.2/2811.4/3178.6 |

最初连续裸 TCP connect 自身触发 VPS fixture sshd 的 no-auth penalty，服务端日志明确记录拒绝。其后紧接的 Ubuntu/Debian fresh SSH 失败 21/24、17/24，整组 fresh SSH 不并入表；待限流恢复后另做纯 SSH 采样，Ubuntu 仍有一个 exit 255，原因未定，保留在样本分母。开始五轮前重新确认两处 Windows 及 Ubuntu→VPS 严格会话成功；五轮覆盖的服务端日志无 penalty drop，仅有 deferred penalty 记录。未修改 sshd 限流。

| 生命周期用例（发行版） | 1（s） | 2（s） | 3（s） | 4（s） | 5（s） | 失败率 |
| --- | --- | --- | --- | --- | --- | --- |
| stdout-cut / explicit rebind（Ubuntu） | P 5.316 | P 2.336 | P 2.200 | P 2.330 | P 2.343 | 0/5 |
| stdout-cut / explicit rebind（Debian） | P 1.671 | P 1.968 | P 1.804 | P 1.974 | P 2.024 | 0/5 |
| exact SIGKILL（Ubuntu） | P 1.815 | P 1.861 | P 1.643 | P 2.035 | P 1.960 | 0/5 |
| exact SIGKILL（Debian） | P 1.497 | P 1.746 | P 1.561 | P 1.630 | P 1.966 | 0/5 |
| SIGKILL / ACK-only（Ubuntu） | P 4.792 | P 8.779 | P 6.581 | P 4.691 | P 6.727 | 0/5 |
| SIGKILL / idle（Ubuntu） | P 27.863 | P 23.023 | P 28.323 | P 21.226 | P 24.867 | 0/5 |
| SIGKILL / in-flight（Ubuntu） | P 23.917 | P 13.666 | P 18.708 | P 14.603 | P 14.041 | 0/5 |
| SIGKILL / ACK-only（Debian） | P 11.595 | P 12.876 | P 10.580 | P 9.957 | P 12.946 | 0/5 |
| SIGKILL / idle（Debian） | P 22.940 | P 15.304 | P 18.047 | P 15.814 | P 20.825 | 0/5 |
| SIGKILL / in-flight（Debian） | P 16.767 | P 17.531 | P 20.495 | P 17.054 | P 17.265 | 0/5 |
| stdout-cut / idle（Ubuntu） | P 15.668 | P 30.283 | P 28.351 | P 31.556 | P 26.039 | 0/5 |
| stdout-cut / idle（Debian） | P 37.342 | P 21.180 | P 27.862 | P 25.078 | P 22.219 | 0/5 |
| Debian terminate / ACK-only | P 31.026 | P 31.461 | P 32.343 | P 33.552 | P 33.073 | 0/5 |
| Debian terminate / idle | P 40.600 | P 40.512 | P 40.081 | P 36.704 | P 41.023 | 0/5 |
| Debian terminate / in-flight | P 40.776 | P 34.766 | P 48.722 | P 40.488 | P 45.851 | 0/5 |
| 完整 C（通过数 / 耗时） | 22/22 / 501.59 | 22/22 / 455.94 | 21/22 / 447.03 | 22/22 / 467.43 | 22/22 / 475.87 | 1/5 轮 |

第三轮失败是另一处：`ACKs the current owner generation and executes direct and admitted tool evidence on Ubuntu`（7.570 s，0 skip），在 `directRuntimeEvidence` 的第一次 `helper.open` 返回 `wsl-bridge-operation-failed`；无更内层可归因的错误。其余用例全通过。五次 Debian idle stdout-cut 的精确 Helper exit 观察为 2209/1377/1739/1652/2277 ms（均零 probe error）；Ubuntu 为 2410/13333/14992/14609/1783 ms（probe error 为 0/2/2/2/0）。双探针失败确实消耗 observer 预算，但没有造成该轮测试失败，不能与历史 Debian 失败或本轮 Ubuntu Helper open 失败合并归因。

在同一源码上额外用临时 Node Inspector 时间点（未改测试文件、待测逻辑或 deadline）对两个拓扑各定向跑一次，两边均 2/2、0 fail（其余 20 为过滤未选）。以下从 stdout cut 起算，refresh 单独计时；Registry 列是轮询看到 withheld 的时刻，Helper 列是独立 SSH 证实精确实例退出的**上界**，不是退出时间。

| 路径 / 发起发行版 | 本地 Bridge 失代（ms） | Registry withheld（ms） | 精确 Helper 退出观察（ms） | 显式 refresh（ms） |
| --- | --- | --- | --- | --- |
| VPS / Ubuntu | 41 | 143 | 1701 | 1707 |
| VPS / Debian | 29 | 136 | 3024 | 1662 |
| 同 VM / Ubuntu | 22 | 129 | 519 | 1524 |
| 同 VM / Debian | 42 | 150 | 613 | 1836 |

四次带时间点的开通与故障注入间隔即使从首次连接前的 scan 完成起算也不足 10 s；本地失代由 Bridge 通道关闭触发，未等约 10 s 的首次 heartbeat 或 30 s 的 lease。退出观察也在 lease 可能超时前完成；没有直接采样远端 heartbeat 接收或退出原因，因此不宣称具体清理路径。VPS 增量主要出现在独立 SSH 观察（慢样本有两次探针错误），未发生于本地失代或 refresh。历史 Debian 24.2 s 是整用例用时，短于 32 s observer deadline，不能把它解释为 observer deadline 耗尽。

结论：按（b）的降级处置保留真实通过证据，不将 C 写成稳定绿；这不是断言 observer 在真实网络不可行。历史 Debian 失败未在新五轮复现，现有证据不足以选（a）调整容差，亦未证明（c）生产语义缺陷。无 deadline、测试或生产改动，未取得「调整后 3 连绿」。原始证据留在本机 scratch：`network*.jsonl`、`c-base-{1..5}.{log,json,exit}`、`c-trace-{vps,loop}.{log,jsonl}`；不提交夹具材料。

**三轮后续复验（2026-11-28）。** 以 `24f1ff5` 开始串行补测，仍用同一 VPS fixture、`DSH_TEST_WSL_BRIDGE_TERMINATE=Debian` 和完整套件；`73a6d49` 仅同步英文文档。与五轮基线相比，生产和 live 测试源码均未变。与前五轮、阶段 3 单轮及历史独立复核分开计数。

| 轮次 | PASS / FAIL / skip | 全套耗时（s） | Ubuntu / Debian idle stdout-cut 的 Helper 退出确认（ms） |
| --- | --- | --- | --- |
| 1 | 22 / 0 / 0 | 511.01 | 1445 / 1986 |
| 2 | 22 / 0 / 0 | 496.58 | 1803 / 3196 |
| 3 | 21 / 1 / 0 | 563.70 | 1632 / 4018 |

六次 idle stdout-cut 观察均零 probe error；各轮的 15 项生命周期用例中仅第三轮 Ubuntu idle Helper SIGKILL 失败（13.831 s；1/3 轮、1/45 生命周期用例）。堆栈为 `fixture-observer-ssh-failed: timeout`：在此用例，能原样抛出该错误的是注入前的 `scanOfficialHelpers`，其中单次调用上限 8 s，遇到传输类错误仅重试一次；具体是哪次前置扫描、首次尝试的错误、以及是 WSL 启动、SSH 握手还是远端执行卡住，日志未区分。注入后的 `waitForOfficialHelperExit` 会把同类错误计为 probe error，不会原样抛出；因此该红跑不是 32 s 退出观察耗尽，也未执行注入后的产品断言。找回的历史 Debian 失败 Shell 摘录只保留用例名及 24.204 s 耗时，无法补齐原失败异常栈或分段耗时，也不能与这次错误合并归因。

继续执行（b）的证据降级：独立 SSH 观察器的可用性会影响真实网络上的套件重复性，尚未证明观察法整体不可行、历史 stdout-cut 根因或生产缺陷。未通过三连绿、不调整容差或重试、保留失代/恢复/禁止重拨断言；L5b 维持 PARTIAL。完整逐用例状态与时长留在 `c-follow-{1..3}.{log,json,exit}`。

#### W4 收官阶段 2：R6 决定性调查

同一台原生 Debian x64、Node `24.22.3`、pnpm `11.25.0`、`umask 022`，在独立干净归档上对照 Windows initiator 特性基点 `287b39a`（804/804 blob、路径和可执行位一致）和当前代码 `91e5b75`（850/850，较 `7473ee7` 只差报告）。两边冻结依赖安装 exit 0，R6 独跑各 1/1；未插桩的两文件定向分别为 78/78、81/82（当前仅 R6 失败）。只读文件事件插桩不改变 stat：相同两文件连跑五次，特性前 2/5、当前 3/5 复现 R6 的 `credential-not-found`，两边各做一次额外的「固定相同 inode 的报告 mtime」定向，均确定性 RED。此处的分母不混算 1/1 独跑或人为 RED。

自然 RED 的当前样本（以测试覆盖写 `remote-personal.json` 为 t=0）：-1,288 µs 写新密码文件，-829 µs 写含该密码路径的凭据记录，-672 µs 读配置并缓存旧占位凭据；t=0 写入新凭据 ID，+111 µs 的 `lstat` 仍是同一 dev/inode、479 B、mode/uid/mtime 相同，sidecar 与目录身份也未变；+236 µs 命中凭据元数据读取，但 `sshAccessKeyInstall` 从缓存取得旧 ID，`secretFileOf()` 查不到它，直接抛出 `credential-not-found`。本次没有读密码文件、生成 access key 或尝试 SSH。自然 GREEN 对照的 mtime 增加 4 ms，配置重读后读取了正确密码文件。两边的自然 RED 证明这不是 Windows 发起端回归，也不是密码文件被提前删除或上游 SSH 缺陷。

问题是 R6 夹具在同一 inode 上覆盖等长配置，绕开本插件已文档化的写入合同：生产 POSIX `writeProtected()` 经 0600 新文件和同目录原子 rename 发布（见 [ADR-0049](../../decisions/ADR-0049-ssh-custody-modes.md)）。R6 仅改为先写同目录 `.next` 再 rename；旧的拒绝、孤儿 key 与环境删除清理断言原样保留。不是生产 POSIX 行为变更，未改变缓存、鉴权或凭据逻辑。对 850/850 核对的修复候选以同一 mtime 注入再次验证：文件长度仍为 479 B，inode 变化，读到了密码；access key 记录数量依次为 0→1→0→1→0，密码未被误删。定向 RED→GREEN 为 1/1、exit 0；POSIX 回归八文件 282 PASS / 4 skip、exit 0。原始日志保留 `r6-{pre,head}-paired-trace.log` 及 `r6-candidate/{result,trace}.log`，无明文或真实凭据。

#### W4 收官阶段 3：原生 Linux 全量与 Windows 回归

归档测试候选 tree `242db2aa02a1d79e8b8a5689daf9244428ec67ea`（在 R6 提交 `2d6597a` 上仅加两个测试平台守卫）：全新独立 scratch，`git archive` 解包后核对 850/850 tracked 路径、可执行位和 blob SHA-1；NUL 清单 SHA-256 `de6e9523c63af23d9225783fbc683a9334cfd638e32ab31de3910025f5470354`。只在 `wsl-bridge-runtime` 的真实 child 启动用例及 `wsl-deployment` 的 `initializeWslBridge` 三个用例使用 `skipIf(process.platform !== 'win32')`：前者依赖 Windows `SystemRoot` 启动路径，后者明确通过原生 Windows guard。其余合成 Bridge/argv/pin/artifact 测试在 Linux 仍执行，Windows 原断言不变。无生产改动。

VPS 环境准备：固定 Debian `bubblewrap_0.12.0-1~deb13u1_amd64.deb`，用仓库历史已验证的 Debian 包（见扩容复验）；重新以 SHA-256 `70aca4fa8daeacb677ec00e8063eb586f08ae3d94b1f11e684370b5524c43431` 校验该包，`dpkg-deb -x` 解包到当前 scratch 的 `bwrap-local/`，prepend 其 `usr/bin`，确认 `bwrap --version` 与 `bwrap --ro-bind / / /bin/true` 均成功。原生 harness 子 shell 使用 `umask 022`；`077` 会在 symlink 模式用例把请求的 `0640` 剪成 `0600`，保留测试不动。只使用原有用户态 Node `24.22.3` / pnpm `11.25.0` / Git `2.47.3`，未改系统软件、sshd 或防火墙。

`pnpm install --frozen-lockfile --network-concurrency=1 --child-concurrency=1`、`pnpm build` 与 `DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm test --maxWorkers=1 --no-file-parallelism` 均 exit 0；全量 **178 文件通过 / 13 跳过，2,862 PASS / 0 FAIL / 212 skip（3,074 项，361.69 s）**。最初 scratch wrapper 少一个 `shift`，误调系统 `install`、未开始 pnpm；修正后测试中维护 SSH 断开，但进程仍在，重连读回同一进程最终 exit 0 和完整 JSON，未重跑或并行启动。对照历史红跑逐例核对：bwrap 启动、umask 模式和 R6 由 FAIL 转 PASS，四个 Windows 专用用例由 FAIL 转平台 skip；八个原来跳过的现已通过（authority-boundaries 2、missing-deny-root 3、parity-matrix 2、current Auto Review PTC 1）。无其他新增 skip 或改变的用例状态。`native-vitest.json` 的 SHA-256 为 `988127d390f1773b065ad47ff2531049ae01902ba3d07da4be240437937914bc`。

同一候选 Windows 上 `lint`、`typecheck`、`docs:check`、`git diff --check` 均 exit 0；SSH/remote/WSL/SFTP 文件名定向（58 文件）38 文件通过 / 20 跳过、415 PASS / 386 skip、exit 0（选择口径与旧 53 文件不同）。同一独立 VPS，B 8/8、159.59 s、exit 0，C 22/22、524.61 s、exit 0（Debian scoped terminate 启用）。未改任何 live 测试文件，阶段 1 的同 VM C 定向观测与最终独立 VPS 全量复验各自记账；新一轮绿跑不消除阶段 1 的失败，也不等于调整后 3 连绿。未重跑已安装产品、Electron、GUI、macOS、ARM64 或独立 installed OS processes，保留既有 NOT_RUN。原始证据 basename：`native-resume-test-remote.log`、`native-vitest.json`、`windows.log`、`win-vps-{b,c}.log`。

### W4 发布评估输入

#### 当前 W4 输入（2026-11-28）

以下矩阵是 W4 收官原生复验后的当前冻结输入；它不是发布决定、版本/支持声明或外部 signoff。

| 证据项 | 当前结果 |
| --- | --- |
| L1 Windows 全量与 SSH targeted | PASS（限定）：完整 `pnpm test` 166 files passed / 25 skipped，2534 tests passed / 540 skipped；SSH targeted 40 files passed / 13 skipped，516 passed / 323 skipped。跳过不记为验收，范围限当前受支持 Windows 环境。 |
| L2 Windows real source cross-process v1/remote-2 与 installed same-process dual Host | PASS（限定）：real source cross-process v1/remote-2、same-epoch follower、v1 takeover 测试通过；installed same-process 双 Host active/follower 与实际 shutdown 通过。独立 OS-process installed product journey NOT_RUN。 |
| L3 Settings/i18n/transfer-fault 面 | PASS（限定）：scoped Settings CAS、trust allowlist、stale revision rejection、随包八语言 key parity、transfer/fault checks 通过；human GUI shell 与人工 i18n 审查 NOT_RUN。 |
| L4 独立平台 | PASS（仅原生 Debian x64）：850/850 归档核对、冻结安装、build、原生全量 exit 0，2,862 PASS / 0 FAIL / 212 skip。R6 为既有夹具缺陷，四项 win32 专用守卫与环境准备见[收官阶段 3](#w4-收官阶段-3原生-linux-全量与-windows-回归)。macOS/ARM64 仍 NOT_RUN；WSL 不是 native run。 |
| L5a Windows Node B → independent Linux | PASS（限定）：收官直连 Debian x64 8/8 live；历史 B/restart installed journeys 与 same-VM PASS 独立保留；Electron B NOT_RUN。 |
| L5b Windows Node C → independent Linux 双发行版 | PARTIAL（重复性未通过）：收官直连单轮 22/22（含三个 scoped Debian terminate），历史 installed B→C、Ubuntu→Debian 证据保留。五轮基线 4/5 全绿（Ubuntu Helper open 失败），三轮补测 2/3 全绿（Ubuntu 注入前独立 SSH 扫描超时）；历史 Debian idle stdout cut 未复现，见[收官阶段 1](#w4-收官阶段-1c-live-重复性与时序)。同 VM 证据独立；Electron C NOT_RUN。 |
| L5c Windows B/C → macOS | NOT_RUN。 |
| L5d 双发行版 same-alias isolation | PASS（限定）：Ubuntu/Debian same alias 使用独立授权客户端与不同 hostname spellings 指向同一独立 SSH service；mismatch、pin no fallback 与四次切换均已实证。 |
| L5e NTFS protected files、runtime loss/recovery、owner actual shutdown | PASS（限定）：NTFS protected files、runtime loss/recovery 与实际 owner shutdown 通过，MSIX ACL packed runner 仍 skip；独立目标 runtime loss/explicit recovery 与 bounded exact Helper exit 已实证，产品复制实测报告 `staging=residual`，任意远端 cleanup 未证明。 |
| L6 全部门禁链 | PASS（完整链基准 `11b9218`）：`compat:check`/`lint`/`typecheck`/`build`/`licenses:check`/`docs:check`/`pack:check`/`smoke:packed`/`pnpm test` exit 0，含历史命名 skip 和隔离 packed-load 证据。收官重跑 `lint`/`typecheck`/`docs:check`/`git diff --check`、Windows SSH 定向与 B/C live 均 exit 0，未重跑完整 Windows 门禁链。 |

**当前真实用户旅程。** VPS 独立远端旅程见 [W4 独立 Linux VPS 补证](#w4-独立-linux-vps-补证)：真实 installed profile/Host composition、首选 B 与重启生效、B→C、Ubuntu→Debian、stale endpoint withholding/re-registration、无效选择与 seeded disappearance、多 Host 以及 exec/copy 均 PASS，`product-evidence.json` 为 `completed=true`、24/24、无 failed cells，四项 disposal 全 fulfilled，operator config 事后确认缺席。历史 same-VM JSON 仅作为历史证据保留。standalone first-ever C、反向 installed journey、GUI shell/人工 i18n、真实注销发行版、独立 installed processes 均 NOT_RUN；unbind/delete/rebind 因 `requirePersonal` 保留而 BLOCKED/NOT_RUN。Electron B/C 仍按 phase 2 结论封存为 NOT_RUN。

**五项独立代码/证据复核发现（当前输入，不是第三方 signoff）。**

1. **Security：** owner 曾能在证据为空时打开 grant table，因为 undefined digest 与 undefined digest 相等；该问题经 RED 确认，并由显式 nonempty proof 及 open 前后 captured owner/v1/runtime/snapshot guard 修复。未观察到 grant/tool authorization bypass：即便修复前，operation guard 也会重读受保护事实。Settings 路径是 scoped authenticated Host connection，严格请求只允许 choice+CAS revision，不接受 client-cast runtime/pin/path/ready；allowlist 只读 trusted effective profile；`requirePersonal` 不变。
2. **Concurrency/generation：** loss/ABA/switch/late ACK 均拒绝；same-file/epoch check 结合 current slot 与 owner queue，保留的 table 本身永不授权。lease recursion root 在 release 中实测并由产品精确重试关闭。C source 首跑 transient SIGTERM 已披露；完整复跑通过。完整 installed independent OS-process shutdown 与 in-flight tool/mutation permutations 未证明，不宣称覆盖所有 interleaving。
3. **Windows file safety：** native pinned directory/file handles、owner/ACL 与 single-link/stable-state checks、protected sidecar locked CAS 与 staged verified publish 均无 path fallback；source tests 与 real fixture 通过。MSIX runner skip 仍未覆盖。
4. **SSH/TLS/PSK：** fixed System32 tooling、strict host identity/account、pinned official Helper hash/trees、TLS-PSK relay authentication 与 loss 已在 B fixture 验证；`unknown` 与 no replay 语义不变。没有 Electron 或 separate host/target TLS 声明。
5. **WSL trust：** 不同但各自 eligible 的 deployment pins 曾可凭相同旧 manifest digest 达到 follower ready；该问题经 RED 确认，并由 C remote-2 的 deterministic deployment proof 加 same epoch/current runtime 修复。exact WSL2 distro/user、本地 release/nonce/digest ACK 与 foreign pin/no fallback 证据不变；不作宽泛 distro trust 声明。

在已复核 Windows scope 内没有剩余 confirmed High/Critical finding；这不是 CVE 或 generalized attack 声明，review 限于 touched W4 surfaces。本复核不授予 Electron、GUI 或外部 signoff；原生 Linux 复验范围仅见 L4，其余缺口保留。W4/Overall 保持 BLOCKED，无新发布、版本或支持声明。

#### 历史输入（phase 3 前；首个矩阵基准 `9f4c6ff`）

历史基准 `9f4c6ff`；Windows 11 x64、Node `24.22.3`、pnpm `11.25.0`。以下全部是 phase 3 前的历史输入，不是当前结论；其中首个矩阵是 `9f4c6ff` 快照，后续 Desktop/product-journey 段落也是 phase 3 前记录。遥测与其他待验证边界按当时快照保留。当前 W4 输入以上文 [当前 W4 输入](#当前-w4-输入2026-11-28) 为准，且不改变发布状态。

| 证据项 | 结果 |
| --- | --- |
| L6 顺序门禁 | `compat:check`、`lint`、`typecheck`、`build`、`licenses:check`、`docs:check`、`pack:check`、`smoke:packed` 各 exit 0。制品清单 365 成员；真实 `dsh plugin add` 装入隔离 `DSH_HOME`，无 koffi 构建审批；packed battery 122 通过、1 跳过（只有 MSIX `pwsh`，无可用 Windows ACL runner）。 |
| L1–L3：全量与定向 | `pnpm test` exit 0，164 文件通过／26 跳过，2520 用例通过／542 跳过；SSH 定向套件 exit 0，33 文件通过／12 跳过，398 用例通过／303 跳过。跳过不计为已验证。跨进程 remote-2 及在飞 hello 证据见本节 scope 1。 |
| L5a：B Windows Node → 同 VM fixture | `tests/windows-openssh-runtime.live.e2e.ts` 最终 exit 0，8/8，51.32s。实测 Helper、TLS-PSK、SFTP、失联与 digest 拒绝，以及已有测试组合下的 `remote_bash`、上传和下载。生产路径 NOT_RUN。 |
| L5b/d/e：C Windows Node → 同 VM fixture | `tests/wsl-bridge-runtime.live.e2e.ts` 最终 exit 0，22/22，201.49s。实测双发行版同名 alias、Bridge ACK、两边的 Helper/SFTP、stdout cut、精确 SIGKILL、foreign pin、换代及晚 ACK 复读；三项 Debian scoped terminate 均到达故障注入并在显式 refresh 后恢复。两个同进程 Host context 用真实管道验证 C 的 ACK 后同 epoch hello 及 `remote-snapshot` 拒绝。不是 C 跨进程产品或完整远端 cleanup 证据；Windows NTFS 定向通过不补报 packed ACL runner。 |
| L4 / L5c / 独立目标 | 独立 Linux、macOS、ARM64 与 Windows B/C 至 macOS 均 NOT_RUN；同 VM fixture 不替代独立 Linux。 |

Live 首跑：32223/32225 拒绝连接；B exit 1（8 失败），C 安装前置失败 exit 1（22 用例未进入，未 terminate）。验证原 fixture 配置、fingerprint 和 `sshd -t` 后原样重启 32223；用 `tests/support/wsl-bridge-live-setup.mjs` 与既有 receipts 独立重建 32225，不改原配置或使用个人凭据。恢复后 RED：B 5 通过／3 失败，C 7 通过／15 失败，均为历史 harness 仍断言无 remote-2 server。两套测试改为校验有传输、无 grant table，C 同时校验真机 follower epoch 和非 hello 拒绝；随后用实际 fixture 重跑上述两套 green（C 启用 `DSH_TEST_WSL_BRIDGE_TERMINATE=Debian`）。只修验收断言，生产门禁未动；admitted-tool fixture 仍使用历史测试组合，不能计作产品路径。本轮未运行需单独目标授权的旧 POSIX SSH/Broker live suite。

**Desktop 实物核对。** 安装包 ASAR 与内置 `dsh-desktop-host` 均为 `0.2.2-rc.5`，在精确 Host 合同内；实际可执行文件报告 Electron `44.7.0`、Node `24.21.0`、win32 x64。用安装包的 `dsh plugin --profile desktop add <tarball>` 安装到新建、隔离的 `DSH_HOME`（同时隔离 HOME、APPDATA、LOCALAPPDATA 与 temp）；退出 0，依赖、bundle 登记和安装文件都存在，无构建审批。用同一 Electron 可执行文件按安装包的启动参数和 `ELECTRON_RUN_AS_NODE` 执行其 `dsh-desktop-host` 入口，非独立 Node/web。真实 Host 报 loopback ready、提供本插件客户端注入；隔离受信 profile 通过真实受保护边车选择 B（空 manifest，不拨 SSH），v1/remote-2 epoch 相同，`remote-snapshot` 返回 `remote-unavailable`，收到 shutdown ACK，Host exit 0。一次探针因 worktree 路径拼写不符被 v1 拒绝，改用与 profile 相同的路径拼写后才通过；未改变 Host 实现。隔离环境中 `desktop-product-telemetry` 配置验证失败，`product-analytics` 等待该 service；没有把这两条上游组件记为启动通过。GUI shell 未启动：打包入口会注册 `dsh:` 系统协议，未对当前账户做这类改动。安装 ASAR 的 bundled project 未携带四个可选 SSH 包；未在 Desktop lane 安装它们或验证 TLS 握手。Electron × B/C 的完整 SSH 矩阵格均为 NOT_RUN，不以此加载或 Node fixture 代替。

| 真实产品旅程 | 本批状态 |
| --- | --- |
| Settings 首选 B、首选 C，重启后生效 | PASS（限定）：真实安装 profile/Host composition、scoped Settings 写入与受保护边车路径；B 首选、重启后生效、B→C 均有证据。不是桌面 GUI 点击。 |
| B ↔ C、切换 WSL 发行版 | PASS（限定）：B→Ubuntu 与 Ubuntu→Debian 均 ready；旧 endpoint 正确 withheld，重新登记后工具通过。 |
| 无效选择、发行版消失 | PASS（限定）：无受信行选择在 Settings 拒绝且不写；消失发行版以受保护 sidecar CAS 置入事后状态，真实解析 fail-closed。未真实注销操作员 WSL 发行版。 |
| 多 Host 同时打开 | PASS（限定）：同一探针进程内两个真实 Host composition 均 ready，authority 为 active/follower；非两个独立 OS 进程，owner shutdown 未证明。 |
| `remote_bash`、`remote_copy` | PASS（限定）：B、重启后的 B、C/Ubuntu、C/Debian 均完成 exec、upload commit 与远端内容复读；目标为授权同 VM fixture。 |
| 解绑、删除、重绑 | BLOCKED/NOT_RUN：Windows `requirePersonal` 仍按设计拒绝；未调用旧 POSIX 写入和凭据路径。 |

**历史评审与发布输入（`9f4c6ff` 快照限定）。** 该历史快照核对了认证接线、ABA 和 epoch 测试、Windows 受保护复读、B 的 SSH/TLS-PSK fixture 与 C 的 WSL pin/ACK 边界；当时安全、并发/代次、文件安全、SSH/TLS/PSK、WSL 信任边界的完整独立签核均未完成。「B、C 的生产 gate 均保持关闭」仅是 `9f4c6ff` 历史状态，不是当前 phase 3 状态。W4 在该历史快照中仍 BLOCKED；未更新支持平台、版本或 CHANGELOG，未推送、发 PR、打 tag 或发布。当前复核与矩阵见上文当前输入。

## 5. 评审

当前 W4 phase 3 的五项独立代码/证据复核发现收录于[当前 W4 输入](#当前-w4-输入2026-11-28)；它们是本轮复核输入，不是第三方 signoff。以下各段均为相应历史快照的评审记录，其中“无 High/Critical 遗留”等语句只对应当时范围，不回填当前结论。

W1 独立评审的同步异常、ACK 合同、结构检查和官方挂载覆盖已处理，见 `4a4bd02` 和计划复验。W2/W3 独立评审没有发现打开现有生产门禁的回归；落实统一发行版名称校验、UTF-16LE 单行、SystemRoot 点分量拒绝、显式 fixture SSH 配置与关闭上界（`246577e`）。中等严重度遗留发现已关闭：有效发起端身份现贯穿 `RemoteControlPlane` 配置、操作前刷新、owner hello 与 `loadPersonalManifest` 的加载/缓存键，owner 与 follower 对同一摘要达成一致；同时关闭 Windows 刷新在平台延期状态下发布空清单的泄漏（configure 后 refresh 直接 `disabled`，含 win32 用例断言）。W4 全量套件发现缺 `initiator-mismatch` 文案，`b7816f8` 补八语言，定向复验通过；当时未重复全量，后续结果见 §4。接续评审：W4 终跑首跑的 4 个失败未在顺序全量复跑复现（已辨识文件隔离通过、第二文件名未知、根因未证实；首跑时段 pack/smoke 在仓库 `.dsh-smoke` 内并发执行，并发归因不成立为定论），未做代码修订；本批 W2.3 偏好持久化（`windows-initiator-selection.ts`＋真实 NTFS 用例）与文档随本报告一并评审。

W2.5 评审收口（基准 `5b12f72`，全部修复随本批合入）：① 直接 Windows SSH 管理可绕过工具门禁——`requirePersonal` 在 win32 固定 `remote-personal-unavailable`（`command.spec.ts` 的 win32 透传期望同步为该码）；② 异步解析可发布过期/陈旧引用——probe 后边车必复读、configure 令牌废弃在飞解析、首读观察即时清场 `windows-initiator-resolving`；③ 诊断面泄露原始 parser/子进程文本——个人配置投影失败固定理由 `the protected personal SSH config could not be projected`，WSL 拒绝全量固定码；④ 在飞 `remote_bash` 对身份引用变化不设防——`checkGrant` 通知即终止前移到 `checking` 门闩之前，B 准入同样比对身份引用；另 `path`/`wslRuntimePaths` 非预期类型一律 fail-closed 不 spawn。独立复核无 High/Critical 遗留。

## 6. 恢复与限制

以下两段均为相应历史快照的恢复/限制记录，不作为当前 phase 3 状态；当前缺口以[W4 发布评估输入](#w4-发布评估输入)中的当前输入为准。

实物阻塞已缩窄：隔离 SSH fixture 与两个真实用户发行版内的 Linux Node 均已提供并完成传输层证明（见计划 R0/W3-B 接续记录）；其中 B 端 fixture 已有可复现形态——Ubuntu 用户态 sshd 构造、Windows 侧 fixture 配置与两轮探针命令完整记录于计划 W3-B 接续段，恢复时不再依赖 VPS 登录材料，但其对端仍与本机同 WSL VM，不替代独立 Linux/macOS 矩阵格。仍未确认支持版本的 Windows Electron Host（B/C 的 Electron 门禁）、原生 macOS 回归环境及 macOS SSH 目标（矩阵中对应各格均未运行；macOS 仅历史会话证据）。真实 Host 启动路径已建立：deepseek-harness 源码仓库在本机可构建并以 web profile 启动，插件 tarball 已在隔离临时 `DSH_HOME` 真实加载（见 §4 接续核对），这是入口设施证据而非 capability 证据。只读元数据：已安装桌面 ASAR 为 `@deepseek-ai/dsh-desktop` `0.2.2-rc.5`，其独立 CLI runtime 的 Node 元数据为 `24.21.0`；这是静态事实，不构成 Electron 启动、Cordis 运行时或 SSH 证明，也不构成"不存在安装"的证据。W4 合格回归终跑已在干净 `db5d3aaa` 双端通过（§4 记录；首跑 4 失败未在顺序复跑复现、根因未证实）；测试时工作区干净，支持版本的 Windows Electron Host 与原生 macOS 环境尚未确认在役。已完成项不再挂起：发起端选择偏好的受保护持久化 API（`.initiator.json` 边车＋CAS）。剩余未完成的是工作项而非单纯环境缺口——W2：偏好持久化的产品集成与重启后对真实 Host 的选择生效、生产级 Windows Host 软件包加载、原生命令管理与 Askpass、`remote_copy`/`remote_bash` 实线、Win32 多 Host 在飞代次与 ARM64 复验（NTFS 原语已接入个人配置与本地传输，生产端到端仍未验证）；W3-B：产品 admission、remote-2 scope 2 grant domain 与已安装 Host profile 验收（隔离 fixture 的真实后端/工具链 E2E 已通过，但不等于产品放行，SDK 集成与 Electron 缺失）；W3-C：stock WSL2 发行版的开发期运行时预检、显式 WSL2/版本判定、独立 Linux 部署 substrate、真实 Bridge bundle/entry、协议握手、manifest ACK、双发行版显式 fixture runtime/tools live 已具备证据；完整生产发行版迁移/重连矩阵、channel/Bridge death 后除精确 Helper PID 实例退出之外的远端 cleanup/rollback、独立 Host/Electron、生产 admission/remote-2 scope 2/Settings/capability 仍未验收；W3-C 收尾已补精确实例退出、scoped Debian terminate/restart、generation switching 与 late-ACK re-read 的有限 fixture 证据（见 §4 收尾核对）。补齐缺失环境后再运行尚未执行的探针。Helper 实测只使用隔离 SSH 服务和测试配置，不复用个人密钥。完成上述门禁后再做 Settings、双发行版和 Node/Electron 全旅程。无运行条件的测试维持 `NOT_RUN`，不得以 POSIX 模拟替代。

W2.5 已完成项不再挂起：受保护偏好的产品级有效身份解析（`resolveWindowsInitiator`）与 Host 接线——owner/follower 经共享 v1 store 各自独立解析并按相同事实收敛（刷新前 follower 可以是陈旧诊断，不做准入）。剩余未完成：生产远端准入仍未开放——所有已启用解析结果恒 `platform-deferred`；成功的 B 投影携带 `windows-initiator-runtime-wired`，无 pin 的 WSL 投影携带 `windows-initiator-runtime-unavailable`，有 pin 且 ACK/复读一致的 WSL 投影可携带 `windows-initiator-runtime-wired` 但仍不开放准入；Windows remote-2 现在只有 W4 scope 1 认证传输：owner 第二 listener、live v1/digest hello 与 ABA peer retirement 已有源码跨进程证据；remote grant domain 不存在、非 hello 一律 `remote-unavailable`，hello 不是 tool/personal readiness。产品 admission/remote-2 scope 2、已安装 Host profile、Settings/i18n、ARM64 与 macOS 对照均未验证；`wslRuntimePaths`/`personalPath` 的受信行覆盖已在源码 Host stack 内实测，但已安装 Windows CLI/Electron profile 未在本批演练（覆盖仅受信行、无自动修复）。

## 7. 发布决定

W4/Overall 保持 BLOCKED；当前输入看本节上方链接的[W4 发布评估输入](#w4-发布评估输入)，无新决定。以下条目均为各自历史快照的决策理由，不应作为当前复核结论阅读。

- POSIX Regression：BLOCKED（W4 合格回归在 WSL Ubuntu scratch 全量通过——2797 通过/144 跳过，仍非 Linux/macOS 原生矩阵验收）。
- Windows Native OpenSSH：BLOCKED（命令探针、Node 本机 TLS、测试设施内官方 Helper/SftpClient/TLS Relay、生产形状后端与真实 Registry 工具链 fixture E2E 及 `db5d3aaa` Win32 合格回归通过；产品 admission、remote-2 scope 2、Electron、独立平台矩阵尚未实测或开放）。
- WSL Bridge：BLOCKED（只读枚举、双发行版探针、slice 1 substrate、slice 2 合成 ACK、显式双发行版 fixture live 及收尾 lifecycle/switch/foreign-pin/late-ACK 证据通过；仍缺生产 admission/capability/Windows remote-2 scope 2，`requirePersonal` 仍按设计拒绝，Settings/i18n/Electron、独立 Linux/macOS/ARM64、installed profile、完整迁移/重连矩阵与远端完整 cleanup/rollback 未验收；上游与 POSIX 行为/assertions 未改，未 release 或 push）。
- Overall：BLOCKED；W4 合格回归不构成放行证据，不满足本功能合并或正式发布条件。
- 本轮（基准 `5b12f72`）W2 产品身份解析与 Host 接线通过为阶段切片验收，不改变上述发布决定：B/C 生产运行时、Windows remote-2 scope 2 与远端准入在真实后端上的验收仍 BLOCKED。

## 8. Git 交付

基线 `287b39a73b407736b0fc20afc0bfab75283d4d97`，分支 `feat/windows-ssh-initiator`，接续前最后一个代码提交 `b7816f8`。接续从已推送到 origin 的分支提交 `6e8957b` 开始；本次 W2 代码、测试与证据同一提交，提交主题 `feat(ssh): bind the effective initiator to the remote control plane`。本轮未执行 push、PR、合并、tag、版本提升、npm 发布或正式 Release。未追踪构建和环境资料未列入提交。

再次接续（基准 `c7cb184` 起的 R0 恢复核对后）：已评审落库提交为 `92a7ea1`（复测基线修正）、`edd83e6`（有效发起端绑定个人配置提交）、`2771bda`（钉扎目录句柄相对 NTFS 暂存原语）、`0b4beed`（W4 基线复验与三处测试可移植性修订：junction、relative-format `git config` 对、`performance.now()`）、`0231c68`（W2.1 私有 ACL 原语：`windows-private-file-security.ts` 及 `windows-file-io.ts` 接线与用例）、`88f0251`（W2.1 个人配置接入：`windows-config-file.ts`、`config.ts` 平台分流、`replacePrivate` 与用例）、`521f84c`（W2.2 remote_copy 本地 source/sink：`local-sink.ts` 的 `WindowsBinarySink` 与共享函数、`transfer.ts` 的 `BoundLocalSource`/`openWindowsLocalSource` 与重准入复核、`windows-file-io.ts` displaced 守卫及用例）、`ca7878e`（W3-C 运行时预检：`src/remote/initiator/wsl-runtime.ts`、探针 `wsl-runtime` 分支、spec 及文档）、`34c6b41`（W2.3/W2.4 后端代次基础：`ssh-environment.ts` 退役合同与 `tests/ssh-environment.spec.ts`）、`c6b799a`（W3-B Helper 控制传输适配：`windows-openssh-control.ts`、helper args ControlMaster 禁用、`probeHelper` 复用、两个 spec 及文档）、`db5d3aa`（W3-B Helper TLS-PSK 流端口：`windows-openssh-stream.ts`、`windowsOpenSshSessionArgs`/`windowsOpenSshRelayArgs`/`relaySource`/`windowsOpenSshFixtureOptions`、`connectStream` 与 relays 跟踪、探针 `windows-openssh-stream` 模式、两个 spec 及文档）；本批 W2.3 受保护选择偏好持久化（`src/remote/personal/windows-initiator-selection.ts`、`tests/windows-ssh-personal-config.spec.ts` 两个新用例及计划/ADR/本报告记录）纳入本批提交。最新合格全量回归与打包基准为 `db5d3aaa`；报告所在的 W2.3 选择偏好提交仅复跑定向门禁，不作为新的全量或产品验收。未执行 push、PR、合并、tag、版本提升、npm 发布或正式 Release。

本轮 W2.5（基准 `5b12f72` 起的工作区变更：产品有效发起端解析、Host 接线、评审修复与本文档）交付为一次本地提交，提交主题 `feat(ssh): resolve the Windows initiator on the Host`；提交哈希以实际为准，本文不预判。未执行 push、PR、合并、tag、版本提升、npm 发布或正式 Release。

W3-C 收尾（基准 `4306e46` 起的工作区变更：close/loss/refresh 语义、live lifecycle/switch/pin/ACK 证据与本文档）只作为本地提交交付，不预判提交哈希；提交主题为 `fix(ssh): close the WSL Bridge lifecycle evidence gaps`。未执行 push、PR、合并、tag、版本提升、npm 发布或正式 Release。

W4 scope 1（基准 `70f6893` 起的工作区变更：Windows remote-2 认证传输、测试与本文档）只作为本地交付，不预判提交哈希。未执行 push、PR、合并、tag、版本提升、npm 发布或正式 Release。

## W5 阶段 1：设计边界

基线 `be68efb`，本地分支与 origin 一致，初始工作区干净。逐端点 POSIX 合同、Windows 实现目标及论证过的差异见 [ADR-0056](../../decisions/ADR-0056-windows-ssh-initiator.md#w5-个人-ssh-管理面阶段-1设计尚未开放)。这里只记录证据，不将设计表升级为验证结论。

| W5 验收面 | 当前证据 |
| --- | --- |
| POSIX 语义清单与 B/C 管理设计 | 阶段 1 文档交付；16 个线协议端点及内部 alias 校验。未改生产或测试源码。 |
| Windows 保护式凭据与配置、逐端点 RED→green | NOT_RUN；阶段 2/3 待实现。`requirePersonal` 仍拒绝。 |
| Windows B/C 真实 Connection RPC：录入、安装密钥、绑定、exec/copy、解绑、删除、重绑 | BLOCKED／NOT_RUN；待 W5 后端。W4 seeded product journey 不补报这些格。 |
| 两端 live、POSIX 定向/全量、原生 Linux 归档与安全评审 | W5 NOT_RUN；没有远端改动，不借用 W4 测试计数。macOS／ARM64 仍 NOT_RUN。 |

下一提交边界是 Windows 私有文件／CredentialStore 基础，随后分族接通。W4 发布评估冻结，无版本或发布决定。

## W5 阶段 2：Windows 受保护托管基础

基线 `bfb5f04`，Windows x64 本机 NTFS 与 System32 OpenSSH；仅一次性本地夹具。沿用现有受保护个人配置和绑定 CAS，在同一 I/O 层增加受限字节读写、同句柄 ACL 复核，以及核对卷/文件身份后删除。`WindowsCredentialStore` 以独立凭据 lease 串行化元数据更新；密钥、密码和元数据分别保护发布，列表只返回白名单元数据。托管 `ssh_config` 和 `known_hosts` 可保护发布；`ssh -G -F` 只读取夹具，不连接远端。POSIX 管理实现与 GUI 不动。

| 验收面 | 结果 |
| --- | --- |
| NTFS 受保护删除／字节 I/O | RED 2 项（初始 API 缺失）→ GREEN 2 项；三文件合跑中复核。覆盖不替换、松动 ACL 拒绝、共享冲突与文件身份错配不误删。 |
| 凭据与 SSH 派生文件 | 新测试文件先因模块缺失失败；实现后 4 项通过。含真实 System32 生成和无口令导入、密码 CRUD、lease 冲突、保护式 known_hosts 定向替换，以及显式 `-F` 的离线解析。 |
| Windows 定向门禁 | 3 文件、20 PASS / 0 FAIL / 0 skip；`lint`、`typecheck`、`docs:check`、`git diff --check` exit 0。 |
| 已加密私钥、密码引导及全部管理 RPC | 已加密私钥没有可信解锁器时拒绝；原生 Askpass 正向证明、后端接线及所有端点 RED→green 待阶段 3。`requirePersonal` 保持拒绝；unbind/delete/rebind 仍 BLOCKED／NOT_RUN。 |
| 阶段 4 回归与产品旅程 | 未访问 VPS 或修改远端授权；B/C live、原生 Linux 独立归档全量及真实产品旅程未在本切片运行。macOS／ARM64 仍 NOT_RUN；W4 历史证据不变。 |

## W5 阶段 3A：只读状态与原生别名

基线 `bbeebe4`。连接通道和线协议不变；Windows 单独分流。`sshState` 读取受保护配置与凭据元数据，按 Host 推导的主目录筛选绑定，不回传本机主目录、身份 ID 或秘密。原生 B 的字面别名先后复核当前运行时和受保护选择；同值选择修订变化也拒绝。对 C 别名不回退。`linked` 的检查仅是已知 Include 语法，不授予工具权限。

Windows x64 定向：状态与拒绝断言先在旧总拒绝下失败；替换后 Settings 信道、Host/sidecar 与隔离 NTFS 夹具通过（3 文件、100 PASS／4 skip／0 FAIL）。`lint`、`typecheck`、`docs:check`、`git diff --check` 均 exit 0。W4 live 断言改为检查仍关闭的配置链接，未重跑 live。C 别名、身份解析、目录浏览、写入、解绑／删除／重绑和现实 RPC 全旅程均未验收；未访问 VPS 或操作者配置。

## W5 阶段 3B：Windows 只读管理族

基线 `6186b5f`。原生 Windows OpenSSH（B）目录浏览使用固定 System32 argv、共享 host identity resolver、受保护的精确 `-F` 派生配置，并在启动和返回前复核 config/known_hosts/key 的文件身份与状态。托管浏览不需要用户 Include。WSL Bridge（C）目录浏览与别名走已钉住私有 stdio Bridge 的严格逐操作 RPC；`personal.capabilities` 不属于 W4 ACK。旧 Bridge pin、工具 ACK、manifest 与发行版/用户绑定保持不变。旧 Bridge 仍可运行既有工具，但不提供这些管理操作，不会自动升级。

C 的托管浏览仅向当前 guest 发送所引用私钥与精确的主机钥行，并由 guest 在一次性私有目录生成配置。正常完成、失败或普通取消时清理；guest 异常中止时不保证清理。没有持久 Link 副本，不发送密码。

| ADR 合同项 | 当前证据 |
| --- | --- |
| `sshState` | 阶段 3A 机制差异语义对齐：本机保护视图，无后端也可读；C 的 `linked` 仍为 `false`。 |
| `sshConfigAliases` | B/C 机制差异语义对齐：B 本机受保护夹具；C Host 路由、合成 Bridge 与 guest 解析测试。C 新 pin 真实 Connection RPC NOT_RUN。 |
| 内部 `sshConfigIdentity` | B 延续 ADR 所列严格路径和直属主机钥差异；C 共享 resolver 在 guest 运行。定向测试覆盖，不新增公开 RPC，真实扫描/保存集成留在 3C。 |
| `sshListDirectories` | B/C 机制差异语义对齐（定向）：联接前复核身份、SFTP 只读、工作区信道，无 Root 登记或 `ready` 前提。B 同字节文件身份替换、C 拨号前凭据变化及 Bridge 关闭清理编排均有回归测试。两端真实管理 RPC NOT_RUN。 |
| `sshHostKeyScan`、`sshEnvironmentSave`、`sshEnvironmentRemove`、`sshEnvironmentTest`、`sshBindingSave`、`sshBindingRemove` | BLOCKED：Windows 逐端点继续拒绝；3C 的代次令牌、保护 CAS、解绑／删除／重绑与跨 Host 管理锁未实现。 |
| `sshCredentialGenerate`、`sshCredentialImport`、`sshCredentialPassword`、`sshCredentialRemove`、`sshAccessKeyInstall`、`sshHelperInstall`、`sshConfigLink` | BLOCKED：阶段 2 的保护式存储不是端点验收；3D 未接线，Askpass、密码路径、保护式备份／恢复及 C 持久副本均 NOT_RUN。 |

- 有记录的 RED：C 私有管理操作 7 项；B 同字节文件替换 1 项。不把测试文件编写过程的解析错误算作生产 RED。Windows x64 定向最终 5 文件、92 PASS／4 skip／0 FAIL；其中 3 项 Linux 暂存权限及清理测试未在该主机执行。
- `lint`、`typecheck`、`docs:check`、`build`、`pack:check`、`git diff --check` 均 exit 0。非 win32 dispatch、公开个人 wire 和 POSIX 目录浏览文件无字节变化；共享 resolver 有提取，继承原 POSIX 检查与返回形状。阶段 4 的 POSIX 定向和 VPS 原生归档全量未重跑。
- 同一独立 VPS 复跑 W4 传输/工具回归：B 8/8（143.57 s），C 19 PASS／3 skip（351.63 s，两发行版原 pin，未启用 Debian terminate），均 exit 0。未改远端授权或操作者配置。此结果不是新 C 管理 Bridge、B/C 管理 RPC 全旅程、三项真实门槛或安全评审收口。macOS／ARM64 仍 NOT_RUN；无发布裁量。

## W5 阶段 3C：环境和绑定管理

本阶段只验收 Windows synthetic/隔离 NTFS 夹具；公开个人 wire、非 win32 dispatch 和 POSIX 行为不变。扫描、保存、测试需要当前已接线的 B/C 管理后端；绑定编辑/解绑和未被引用环境的删除是受保护本机事务，不要求后端在线。重新绑定不继承旧登记，必须显式重新注册。直到 3D 的受保护 Link 证明落地，managed 凭据环境即使管理面或 runtime 可用，也在 W4 工具注册、提交和准入三处拒绝；这不是就绪声明。

| 端点 | 3C 当前行为与约束 |
| --- | --- |
| `sshHostKeyScan` | 先验证 host/port 再捕获后端；直连经 B 固定 System32 `ssh-keyscan`/`ssh-keygen` 或 C 专用 scan capability。token 60 秒、最多 64 个、一次性消费，绑定 initiator 引用、受保护路径和选择 revision；选择/路径/引用变化即失效。响应不回传 known_hosts 行。 |
| `sshEnvironmentSave` | intent/CAS/Helper gate 先验证；alias 解析不持有内核管理 lease，随后在外层管理锁和配置 lease 内重读 CAS。`beforePublish` 复核代次、一次性消费 token、写托管 known_hosts 并派生 ssh_config；持久配置发布后才释放 lease、刷新并返回状态。无 token 仅允许身份完全不变的更新；exec 不绕过 Helper 要求。 |
| `sshEnvironmentRemove` | 被任一 primary 引用时拒绝；未引用时走本机受保护 CAS，尽力清理该环境 access key 和派生配置，不编辑远端授权。 |
| `sshEnvironmentTest` | 只读测试，不取管理 lease、不改 revision、不刷新。B 用固定 System32 argv 和受保护 `-F`；C 用独立 `personal.test` capability 与严格参数。缺失托管私钥为 `credential-not-found`；ACL/proof/漂移仍 fail closed，不把 guest 暂存失败伪装成传输错误。 |
| `sshBindingSave` | live primary、POSIX 路径和 revision CAS 后经受保护配置事务保存；相同内容幂等，真实变更分配新 bindingId，不自动登记工具 Root。 |
| `sshBindingRemove` | live primary 下受保护 CAS 解绑；旧 grant 因绑定撤销拒绝。以新 bindingId 重建后旧 grant 为 withheld，必须显式重新注册才准入。 |

- Windows 锁/CAS/刷新：配置写入继续由跨 Host 管理锁、选择边车 CAS、personal config CAS 和受保护文件证明排序；保存/解绑/删除提交后释放 lease，再刷新 Registry 投影，返回刷新后的 `state()`。扫描/测试只捕获并复核代次，不提交、不增 revision。
- 受保护信任/身份：Helper 只在同一已确认平台、目标/账户、凭据种类和主机钥下保留；access key 不移植给新对端；客户端传入的 `accessKeyId` 被丢弃；password 形态 managed 元数据不要求 key 文件，但执行测试仍需可证明的 key/access-key 文件。
- 有记录的 RED：扫描初测因 runtime/contract/guest scan 方法缺失失败；保存初测 8 项以 `remote-personal-unavailable` 失败；连接测试初测 3 项同样因端点未接失败。finalize 的非回归 RED 是实质行为失败：managed 环境原本可完成注册、直接扫描的非法目标先命中后端不可用、缺失 managed key 不是 `credential-not-found`。不把测试编写过程中的语法/解析错误算作生产 RED。
- 集成证据：真实 registry/store fixture 中，ssh-config alias 先经 verifier stub 注册；经新管理 dispatcher 解绑后实际 admission 拒绝，重绑后为 withheld，显式重新注册后恢复准入。managed 环境在 verifier 运行前拒绝；直接 commit 和预置 pre-gate grant 的 admission 也同样拒绝，ssh-config alias 不受该 gate 影响。未新增跨进程 native lease harness。
- 最终定向验收为 9 文件、153 PASS／6 skip／0 FAIL；`lint`、`typecheck`、`docs:check`、`git diff --check` 均 exit 0。
- `git diff --exit-code 4625cae -- src/remote/personal-endpoints.ts src/remote/personal-contract.ts src/remote/personal/operations.ts` 通过（exit 0）；config module 仅增加 Windows-only snapshot helper。POSIX server、native POSIX regression、VPS/live、真实产品 Connection RPC 全旅程或 installed Host profile 未运行；未访问 VPS、操作者 SSH 配置或 live host。3D 仍缺凭据 CRUD 端点、access key、Helper、受保护 Link 与 managed tool 证明；阶段 4 的 live、POSIX/原生矩阵和安全评审仍 NOT_RUN。macOS/ARM64 证据不变。

## W5 阶段 3D-A：本机凭据、Helper 与 B 配置链接

本切片是独立的 3D-A landing checkpoint，不表示 W5 已完成；3D-B（访问钥安装、密码 Askpass、C Link 与 managed 工具证明）保持关闭，未做发布裁量、live SSH/VPS 变更、远端授权变更或操作者配置写入。

| 面 | 当前落地与既有 scoped 证据 | 仍然关闭或不声明 |
| --- | --- | --- |
| 本机凭据 | 初始 scoped 证据按 12 个测试记录：生成、未加密私钥导入、密码保管和未引用凭据删除都在受保护本机 store 内完成，不要求有效后端在线。加密私钥/非空口令在 Windows 端点层有意拒绝，因为可信 Askpass 未实现。 | 访问钥安装与密码引导未开放；加密私钥不声明 POSIX parity；不编辑远端 `authorized_keys`。 |
| B protected Link / 内部 restore | 初始 scoped 证据按 24 个测试记录；本 checkpoint 修正为 byte-exact 派生 `ssh_config` 证明：Host 在管理锁内重读配置并生成期望文本，Link 稳定复读派生字节（期望长度上限 8 MiB），发布用户配置前复核同一对象状态和字节。拒绝 UTF-8 BOM、symlink/reparse、多硬链接或失信 ACL；同目录私有备份，重复 Link 无操作。 | 仅 B 开放；C Link 拒绝。不确定写入不自动恢复，内部 restore primitive 不是 RPC/产品入口。managed 凭据环境的模型/工具注册与准入仍拒绝。 |
| Helper 安装 B/C | 初始 scoped 证据按 99 个测试记录：仅在当前已接线的 B/C 后端上，用环境已有的可用密钥或主机别名执行；核验精确 Host/Bridge artifact、protocol 3、tree/hash 和规范化路径，远端验证后再经本机受保护 CAS 登记。 | 只用 fixed mocked subprocess/stub 与临时 artifact fixture；没有 live SSH、VPS 或真实远端变更。不安装访问钥，不使仅密码凭据可拨号，不开放 managed 工具准入。 |
| 前端 locale parity | `credential-generation-failed`、`credential-store-cleanup-required`、`credential-store-invalid`、`ssh-config-link-failed` 先由 locale parity 证明缺失，再补齐 8 语言翻译。 | 这只是平台无关翻译缺陷修正，不改变 UI 行为；其他 CI 失败未收口。 |

已有 Actions 失败记录：

- 3B run <https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/46232542266>（commit `4625cae`）失败。
- 3C run <https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/46254717270>（commit `a4e15be`）失败。
- 3B Ubuntu 日志可见 locale 缺陷和 WSL 测试夹具失败；Windows 日志可见原生 ACL 夹具失败。这里只记录观测，不声称根因。其余完整门禁均未通过，不能把本切片计为发布证据。

3D-A landing 联合复跑结果已确定：Windows 定向 Vitest 10 文件、148 PASS／5 skip／0 FAIL；5 个 skip 均为 Linux guest-only 用例。因 shell PATH 中没有 `pnpm`，测试、oxlint 与 TypeScript 使用仓库内直接二进制入口运行；`corepack pnpm docs:check` 与 `git diff --check` 均 exit 0。无 live 声明。

## W5 阶段 3D-B1：加密 Windows 私钥导入的一次性 Askpass

基准 `2b2132f`；本切片只开放 Windows 加密私钥导入。访问钥安装、密码登录/引导、C Link、managed 工具准入、CI 重写、VPS/live 验证和发布裁量仍关闭或未做。无操作者文件、真实凭据、网络或远端变更。

| 面 | 已验证事实 | 边界 |
| --- | --- | --- |
| 包内 Askpass 构件 | 源码 `runtime/windows-askpass/Askpass.cs` 与 AnyCPU .NET Framework 构件 `runtime/windows-askpass/askpass.exe` 均在包内；构件 4,608 字节，SHA-256 `581492f3a40672767d545c3b688945f7945f52282cbb75019115d4e8cfb303d2`。构建命令为 `%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:exe /platform:anycpu /optimize+ /out:runtime\windows-askpass\askpass.exe runtime\windows-askpass\Askpass.cs`。 | 运行时不在产品内编译、不从 PATH 查找；经包根锚定读取，64 KiB 上限并复核硬编码 SHA-256。 |
| 原生兼容性探针 | System32 `OpenSSH_for_Windows_9.5p2` 的 detached 固定 `ssh-keygen -p -f <key> -N ''` 在 `SSH_ASKPASS_REQUIRE=force`、`DISPLAY` 与一次性文件引用下：正确口令 exit 0 且 Askpass 恰 1 次、argc 1；错误口令 exit 255 且恰 1 次；无 Askpass 空输入控制 exit 255 且 0 次。探针未记录口令、key、stdout/stderr。 | 探针使用合成 scratch 并已清理；不是 live/VPS 证据。发现剥离 `ProgramData` 会使 System32 OpenSSH 失败，因此 unlock 子环境保留非空 `SystemRoot`/`ProgramData` 并仅过滤 .NET 注入变量。 |
| 导入控制 | 只接受凭据根 `keys` 下精确 `.dsh-key-<uuid>` pending basename；口令拒绝空、CR/LF/NUL、超过 1024 UTF-16 code units 或 UTF-8 4096 字节。 staged exe/secret 都在私有 `secrets` 下唯一命名、保护写入并即时捕获状态；secret 由 Askpass 以独占 delete-on-close 打开，成功后必须已消失。keygen 前后复核 key 物理身份，spawn 前复核权限、pending 状态、exe 状态与哈希字节、secret 身份；清理只按已知精确身份删除。 | 错误口令、缺失/篡改构件、stale authority 均固定为 `credential-import-failed`；精确清理失败固定为 `credential-store-cleanup-required`。不暴露原始 stderr、命令行、secret 路径或字节。 |
| RED→green 与定向验证 | 旧端点用例仍断言加密导入拒绝，第一次运行时正确口令导入已经成功，构成预期行为变化的 RED；更新用例后两个 Windows 凭据文件共 14 PASS／0 FAIL。覆盖正确口令真实 System32 导入、错误口令无元数据、缺失/篡改 artifact 固定失败、stale authority 清理双 stage、错误不含口令、无 `.dsh-askpass-*` 残留；无 unlocker 的 store 仍拒绝加密输入。 | 仍是本机合成 fixture，不包含访问钥安装、密码拨号、CI、VPS 或完整套件。POSIX attach/personal 文件未改。 |
| 构建与包门禁 | `corepack pnpm lint`、`corepack pnpm typecheck` exit 0；因 `pnpm` 不在 shell PATH，`corepack pnpm build` 的内部递归脚本失败，随后直接运行 `corepack pnpm run build:types && corepack pnpm run bundle` exit 0。用临时 PATH shim 运行 `corepack pnpm pack:check` exit 0，包检查确认 381 个成员且包含两个 Askpass 文件；`corepack pnpm docs:check` 为 0 errors/0 warnings，`git diff --check` exit 0。 | 临时 shim 只解析到 `corepack pnpm`，不属于产品或 Askpass 信任链；无 release/version/lock churn。 |

## W5 阶段 3D-B2：B 已授权 managed 私钥的访问钥安装

基准 `aa623f9`；本切片只开放原生 Windows OpenSSH（B）上**已经能用 managed 私钥认证**连接的 `sshAccessKeyInstall`。不使用密码；密码登录/引导、C、managed 工具准入、live/VPS/远端真实写入、CI 重写和发布裁量仍关闭或未做。所有证据均来自本机 NTFS/ synthetic 配置、真实 System32 本地解析/密钥证明、mocked SSH transport/editor，未访问操作者文件或真实凭据。

| 面 | 已验证事实 | 边界 |
| --- | --- | --- |
| 固定远端编辑器 | `management-access-key.ts` 验证完整 `ssh-ed25519 ... dsh-<12hex>` 行及 256-bit blob，静态 POSIX 脚本用 `LC_ALL=C`、0700/umask、symlink/type/executable 拒绝、5 次 mkdir 锁、尾换行检查、exact-line `grep`/AWK、同目录 `mktemp`+`mv` 原子发布；key 只走 stdin，ACK 必须精确。非零、超时、stderr 或 ACK 异常统一为 `access-key-reconcile-required`，不重放。 | POSIX shell 实机用例在 Windows 主机按平台 skip；未访问或修改任何真实 `~/.ssh`/远端。该切片未改 POSIX operations/personal attach 文件。 |
| B 私钥 bootstrap | `windows-access-key.ts` 只在受保护 `secrets` 暂存精确 config/key/known_hosts；config 固定一个 `Host dsh-<environmentId>`，禁 password/kbd/agent fallback、forwarding/proxy/multiplex；每次允许的 `ssh` spawn 前复核 authority、文件身份和逐字节内容。host key 先用保存指纹与行 blob 匹配，再经共享 `verifySshHostIdentity`；大小写变体 FQDN/known_hosts token 只按 DNS 大小写语义处理，指纹仍必须精确。 | 不查默认 key、agent、用户 Include/config；不开放密码。覆盖 overwrite/hard-link 对抗时不拨号、不按路径兜底删除。 |
| 端点事务 | endpoint 先验证 revision、B 后端、managed credential、原始目标/凭据元数据，再生成 `purpose: access-key` 的本机 key；远端只安装该精确行。成功后在受保护 CAS 中保存 `accessKeyId`，revision 只增 1，`credentialId`/`identityId` 不变；派生 `ssh_config` 只在 durable CAS 后的 `afterPublish` 写，仍非多文件原子但 fail closed；已挂接重复调用无新生成/拨号。无关 revision 漂移只允许一次本地 CAS 重试，不重做远端编辑。 | stale/missing/nonmanaged/password-backed target、C backend 或缺失原始凭据都在生成/拨号前拒绝；不会读取密码材料。 |
| 回滚/对账 | install ACK 不确定、ACK 后 transport cleanup 失败或目标/后端漂移时，不回滚并保留本机生成 key，只暴露安全 `dsh-<id>`，不重放或泄漏编辑器/漂移细节。只有已确认安装且本机 commit 在 publish 前确定失败，并用持久重读证明 key 未引用、原目标/material 仍精确时，才用同一 pinned bootstrap 精确 remove；一旦 publish 已尝试但结果未确认，或 durable CAS 后派生写失败，均不 rollback：已引用时固定 conflict/reload，未引用/不可读时 reconcile 并保留 key。 | 不把不确定的 commit 当成功，也不在已确认 attach 后删除 key。rollback 覆盖使用 mocked transport/editor 的 synthetic fixture；没有真实远端变更。 |
| RED→green 与门禁 | 新 editor/bootstrap specs 最初因模块缺失 RED；endpoint 最初因未接线为 `remote-personal-unavailable`。最终 `node node_modules/vitest/vitest.mjs run tests/management-access-key.spec.ts tests/windows-access-key.spec.ts tests/windows-ssh-access-key-install.spec.ts` 为 3 files、19 PASS／1 skip／0 FAIL；skip 是 Windows 主机上的 Linux isolated-home 编辑器用例。`corepack pnpm lint`、`corepack pnpm typecheck`、`corepack pnpm docs:check`、`git diff --check` exit 0。 | 只验证本切片定向文件；无 full/live。POSIX attach/personal operations 文件保持 byte-identical。 |

## W5 阶段 3D-B3：B 保存密码的一次性访问钥 bootstrap

基准 `22a8d7c`；本切片只把原生 Windows OpenSSH（B）的 `sshAccessKeyInstall` 扩展到**已保存且符合一次性 Askpass 限制的 managed 密码**。普通密码登录、C、managed 工具准入、live/VPS/真实远端写入、CI 重写和发布裁量仍关闭或未做。实现证据来自本机 NTFS synthetic fixture、真实 System32 本地解析/密钥证明、mocked transport/editor；独立的 ssh2 loopback 兼容性探针只证明 native password/Askpass 形态，不构成生产端点旅程或 live 验收。

| 面 | 已验证事实 | 边界 |
| --- | --- | --- |
| 一次性 Askpass staging | `windows-one-shot-askpass.ts` 从加密私钥 unlock 中抽出共享 staging：包内 Askpass 仍按固定 SHA-256 读取，复制为受保护 `secrets/.dsh-askpass-<32hex>.exe`，密码只写同名 `.secret`；使用前复核 authority、卷/文件身份、change/size/links 和 exe+secret 逐字节内容，proof buffer 立即清零。成功消费要求 secret 已消失且 exe 仍是精确原对象；清理只删除精确未变对象。密码输入必须是 1–4096 字节有效 UTF-8，且不含 NUL/CR/LF。 | caller 继续拥有并清零输入 Buffer；secret 不转 JS string、不进 argv/stdout/stderr/错误。该限制窄于保管层的较宽 metadata contract，是有意差异。加密私钥导入仍只通过固定 keygen wrapper 使用同一 staging。 |
| B password bootstrap transport | `windowsOpenSshPasswordBootstrapArgs` 在同一 argv 源头中显式选择 password bootstrap：`-T`、固定 `-F`、strict host key 与 forwarding/proxy/multiplex 防护不变，认证为 `BatchMode=no`、`PubkeyAuthentication=no`、`PreferredAuthentications=password`、`PasswordAuthentication=yes`、`KbdInteractiveAuthentication=no`、`NumberOfPasswordPrompts=1`、`IdentityFile=none`、`IdentityAgent=none`。password config 不暂存私钥，含 `IdentityFile none`/`IdentityAgent none`/`IdentitiesOnly yes` 和精确 known_hosts；每次 exec 仍是 pinned base argv 加恰好一个远端脚本。runner 用 detached System32 `ssh.exe`、30 秒超时、stdout/stderr 各约 4 KiB cap，stdin 只发送 exact public line；进程成功后还必须证明 one-shot secret 已消费。 | 不做默认 key heuristic，不读用户 config/agent/env fallback；错误只给固定失败，不展开 stderr、argv、env 或路径。错误密码/主机钥不匹配等不确定性在端点层仍按 reconcile 保守处理，不声称远端 edit 已发生。 |
| 端点事务 | 原 managed 记录现在可为 `key` 或 `password`；endpoint 分别用内部 `readKey`/`readPassword` 取出 bytes，并在每次 authority/target proof 中用同 kind 的受保护重读逐字节比对。不支持的 password byte shape 在生成/拨号前固定拒绝；install 与精确 rollback 都 dispatch 到同一 pinned bytes 的 key/password bootstrap。B2 的 revision 预检、duplicate no-op、一次本地 CAS retry、durable publication/rollback 与 reconcile 语义保持不变；`finally` 清零 original material 与 generated key bytes。 | RPC/state projection 不新增或暴露密码；错误与日志不返回 plaintext。C backend、非 managed、缺失 original credential 仍在生成/拨号前拒绝。 |
| 兼容性探针分界 | 已清理的 standalone `ssh2@1.17.0` loopback fixture 在 System32 `OpenSSH_for_Windows_9.5p2` 上测得：正确密码 exit 0、exact ACK、1 次 password callback、1 次 exec、secret 被消费；错误密码 exit 255、1 次 password callback、无 exec、secret 被消费；host-key mismatch exit 255、0 次 password callback、无 exec，secret 起初未被动用随后受控清理。所选 password-only argv 不需修改。 | 该探针是 synthetic loopback 兼容性证据，且 listener/scratch 已全部清理；它不是本切片的 production endpoint journey，不是 VPS/live sshd 证据，也不重新运行。 |
| RED→green 与门禁 | 定向命令 `node node_modules/vitest/vitest.mjs run tests/management-access-key.spec.ts tests/windows-access-key.spec.ts tests/windows-ssh-access-key-install.spec.ts tests/windows-ssh-credential-endpoints.spec.ts tests/windows-ssh-credentials.spec.ts tests/windows-openssh-runtime.spec.ts` 最终为 6 files、79 PASS／1 skip／0 FAIL；skip 仍是 Windows 主机上的 Linux isolated-home 编辑器用例。覆盖 password argv/config 无私钥引用、Askpass env 只含文件引用、agent/.NET 注入过滤、消费/未消费、超时固定失败与精确清理、endpoint password success/drift/rollback/unsupported bytes，以及既有 encrypted-import 控制不漂移。`corepack pnpm lint`、`corepack pnpm typecheck`、`corepack pnpm docs:check`（0 errors/0 warnings）与 `git diff --check` exit 0。 | 只验证定向文件；无 full/live/product acceptance claim。POSIX attach/personal operations 文件保持 byte-identical。 |


## W5 阶段 3D-C：C 私有 Bridge 访问钥 bootstrap

| 项 | 落地 | 边界 / 证据 |
| --- | --- | --- |
| wire/runtime | 新增严格 `personal.access-key` schema 与 `personal.access-key-capability` v1；参数只含环境 ID、install/remove、完整访问钥公钥行、known_hosts 行和 key/password auth union，不含命令、argv、路径、用户名或任意文件 API；base64 schema 验证的临时 bytes 在返回前清零。runtime 先探测专用 capability，调用 `onRemoteStart` 后才发送；旧 Bridge 保持 W4 可用但无该管理能力。 | 真实 stdio pair 测试覆盖精确形状、旧 capability、未知环境和 malformed reply；未知结果固定映射 `access-key-reconcile-required`，不回显私有帧或子进程文本。 |
| guest | guest 复用受控 staging 的私有实现，key/password 分别生成精确 config/known_hosts；password 额外写入 owner-only 一次性 Askpass 与 sibling secret，固定 unlink-before-cat 程序，password-only argv、禁用 agent、4 KiB editor buffer，成功 ACK 前要求 secret 已消费。 | Linux-only mock 测试覆盖 password argv、Askpass 文件引用、secret 不出现在 env/日志和 staging 清理；新增 write-failure regression 在首块 secret 写入后失败，证明部分 `.secret` 仍按打开句柄身份删除、stage 目录清空且未拨号。未进行真实远端调用。guest 异常中止不证明清理，同 UID/root 信任边界不变。 |
| endpoint | `sshAccessKeyInstall` 移除 B-only 拒绝；C 仅在本地 runtime 暴露可选 `editAccessKey` 时进入，仍使用同一生成、revision/CAS、回滚与 reconcile 事务。wire auth 每次实际尝试临时 base64 序列化，rollback 使用同一捕获目标和凭据。 | Windows endpoint mock 测试覆盖原始 key/password、无 caller path/command、revision 语义；C Link、真实产品路径、真实密码使用和真实远端 mutation 仍未证明。 |
| 门禁 | 定向 `windows-ssh-access-key-install`、`wsl-bridge-runtime`、`wsl-personal-management`、`management-access-key` 套件最终为 4 files、77 PASS／8 skip／0 FAIL（85 项）；Linux-only guest 用例在 Windows 主机 skip。lint/typecheck/docs/whitespace gate 通过后记录在本报告。 | 只验证定向 mocks/pair；无 live/full acceptance。 |

## W5 阶段 3D-D：C scoped Link 投影与状态（step 1）

本切片只实现显式 C Link 的 scoped 发布/状态能力；不开放 restore RPC、通用文件/命令 API、managed 工具准入、自动复制或 live 验收。

| 项 | 落地 | 边界 / 证据 |
| --- | --- | --- |
| wire/runtime | 新增严格 `personal.link-capability` v1、`personal.link-publish` 与 `personal.link-status`；publish/status 只含 store digest、projection digest、环境 ID 与 managed key target，target 去重、最多 20 个且解码后 key+known_hosts 合计 ≤1 MiB。receipt 仅留在私有 wire，backup name/digest 必须成对；runtime 先探测 capability，publish 120 秒、status 10 秒，并复核 receipt store/digest。 | stdio pair 测试覆盖精确 manifest 顺序、旧 Bridge unavailable、额外 `path`/`password` schema 拒绝、未知环境和 receipt digest 错配；无 W4 handshake 或工具 ACK 变化。 |
| guest/primitive | guest 将请求 ID 按顺序映射到已钉住 manifest 环境，私钥 bytes 只在内存中 decode、用后清零；发布前用生成的精确 config/known_hosts 验证每个主机身份。Linux primitive 使用受保护 `.dsh-personal`、pinned-file 复读、锁目录、代次目录和同用户/权限/本地文件系统检查；status 重新证明 stable 行、pinned key/known_hosts 字节及 projection digest，restore 前还要求当前 user config 精确等于 Include+backup。 | `tests/wsl-personal-link.spec.ts` 15 个 Linux 用例通过，包括同 owner/mode 的错误 key bytes、无效 owned sink、异 store、receipt/digest 错配，以及本机 `/usr/bin/ssh`/`ssh-keygen` 的离线 OpenSSH 身份核验集成证明。restore 仍只是受保护 guest primitive 的独立接口，没有生产 RPC；不确定状态不自动恢复。 |
| Windows Host 投影 | C 投影只枚举 managed key 目标：password 原凭据且无 access key 时跳过，缺失/错误 metadata、不可读 key/known_hosts、超过 20 或 1 MiB 都 fail closed；status 只发送 `{store,digest,environmentIds}`，不产生 base64 私钥。publish 在保护读取内才序列化 target key；store digest 只由 win32 canonical personal/credential root path 派生。显式 Link 沿用 mutation queue、management lock、generation/sidecar/config digest/projection digest 的前后重证。 | Windows mock 测试覆盖空/key 投影、password material 不上 wire、status 无 key、revision 不变、后端 unavailable 或投影漂移时 fail closed。状态查询不可用/漂移只报 `linked:false`，不沿用旧后端确认。 |
| 副本轮换与撤销边界 | 显式 re-Link 只有在 projection 变化时发布新代次；成功后才删除本次精确替换的旧代次。配置/凭据 mutation 不自动复制到 guest；stale projection 的 status 为 false。旧 guest、离线 guest 或失败中断可能保留历史副本，本切片不承诺清理或撤销 guest CLI 已复制的秘密。 | 这不构成撤销语义，也不授予任何工具 admission；真实产品旅程、真实 WSL 发行版、真实 sshd 与 live 调用仍未做。 |
| 门禁 | Linux-native Debian scratch `$HOME/dsh-mrw-w5-1796013560`：`corepack pnpm exec vitest run tests/wsl-personal-link.spec.ts tests/wsl-personal-management.spec.ts tests/wsl-bridge-runtime.spec.ts tests/management-access-key.spec.ts` 为 4 files、85 PASS／1 skip／0 FAIL（86 项）。Windows：`corepack pnpm exec vitest run tests/windows-ssh-config-link.spec.ts tests/windows-ssh-access-key-install.spec.ts tests/windows-ssh-management.spec.ts` 为 3 files、38 PASS／0 FAIL。`corepack pnpm lint`、`corepack pnpm typecheck`、`corepack pnpm docs:check`、`git diff --check` 与 POSIX 三文件 byte-identity check 均 exit 0。复审修正 follower 前置 probe/stamp 比较与注册 proof 间隙后，同一 Windows 定向命令仍为 3 files、63 PASS／0 FAIL；Linux 复审命令 `tests/wsl-bridge-runtime.spec.ts tests/wsl-personal-link.spec.ts` 为 2 files、63 PASS／1 skip／0 FAIL（64 项）。 | 只验证定向 mocks/pair 与 Linux synthetic fixture；无 full/live/product acceptance claim。 |

## W5 阶段 3D-E：Windows managed 工具 Link 证明（step 2）

本切片只把 managed 凭据工具的准入从“总是拒绝”推进到“每次操作持当前受保护 Link 证明才准入”。这不是 live/product acceptance：没有真实 WSL 发行版部署、真实 sshd、VPS、远端写入、CI 重写、README/发布或 Stage 4 主张。普通用户 alias、POSIX remote-2/grant wire schema、私有 W4 ACK 和 B/C 管理能力保持不变。

| 项 | 落地 | 边界 / 证据 |
| --- | --- | --- |
| 证明模型 | managed proof 独立于 UI `linked`、`ready`、Helper 或 grant 是否存在。Registry 在 operation queue 外以有界 timeout 准备 proof；queue 内只同步复核闭包、owner admission、epoch、grant 与 digest。注册 verifier 前后各取 fresh proof 且 stamp 必须一致，owner admit/commit 使用 fresh proof，follower 在 owner remote-2 admission 前完成本地独立证明，并在有序回复后比较 stamp、body 前复核；任何缺失、漂移或旧 Bridge 无 stamp 都拒绝。证明 stamp 只进入 admission assurance fingerprint，不扩展 remote-2/grant payload。 | proof 不网络拨号，只使用离线 `ssh -G` 与 `keygen -F/-lf`/protected metadata。观察到 spawn 与同 UID 修改之间无法做成原子；W4 connection identity verification 仍是第二道检查，实时竞态不声明已消除。 |
| B proof | Host 证明用户 `~/.ssh/config` 的第一条有效指令精确是当前 store 的 managed Include，配置 bytes 与文件卷/index/change/size/links 入 stamp。随后 `ssh -G` 必须恰好解析到一个受保护 identityfile、`IdentitiesOnly yes`、无 identityagent/proxycommand/proxyjump/hostkeyalias/额外 canonicalization；`keygen -F`/`keygen -lf` 必须证明 host key 与 key 材料；global known_hosts 为空且 managed known_hosts 恰好一个。元数据必须仍是原 credential/access-key 绑定，proof 前后 byte/stamp 漂移 fail closed。 | System32 offline fixture 覆盖 accepted Link、key 替换、user config 替换、额外 identityfile、非 none proxycommand。普通 `-F` 管理操作语义不变；工厂只为 runtime 配置受保护 known_hosts 映射以正确处理带空格路径。 |
| C proof | `personal.link-status` 只在既有私有 wire schema 中增加可选 `toolEnvironmentId` 和可选 result `digest` stamp；legacy boolean status 仍可解析，但旧 Bridge 因无 stamp 不能通过 managed proof。guest 先重读受保护投影 stamp，再用默认用户 Include 的离线 `ssh -G` 证明当前生成中的精确 key/known_hosts，proof 后重读投影；只有 stamp 不变才返回 `{linked:true,stamp}`。Host 在闭包内复核当前 projection/sidecar/initiator/runtime/slot。 | stdio pair 测试覆盖 schema 拒绝不属于投影的 tool id、proof stamp 和缺失 stamp。Linux synthetic fixture 覆盖 proof 成功、projection 漂移、以及 `-G` 输出缺失 managed identity。guest 不泄漏路径、stderr 或字节。 |
| RED→green 与门禁 | `tests/windows-remote-admission.spec.ts` 先在无 production proof 的基线上 RED，随后最终实现。Windows 定向 `tests/windows-remote-admission.spec.ts tests/windows-ssh-config-link.spec.ts tests/windows-openssh-runtime.spec.ts` 为 3 files、63 PASS／0 FAIL。Linux-native Debian scratch `$HOME/dsh-mrw-w5-1796013560`：`corepack pnpm exec vitest run tests/wsl-personal-link.spec.ts tests/wsl-personal-management.spec.ts tests/wsl-bridge-runtime.spec.ts` 为 3 files、84 PASS／1 skip／0 FAIL（85 项）。`corepack pnpm lint`、`corepack pnpm typecheck`、`corepack pnpm docs:check`、`git diff --check` 与 POSIX 三文件 byte-identity check 均 exit 0。 | 只验证定向 mocks、stdio pair、Windows NTFS fixture 与 Linux synthetic fixture；无 full/live/product acceptance claim。POSIX remote-2/grant schema 与 B/C 管理行为未改动。 |

## W5 阶段 3F：CI 根因

本节只记录 CI 测试环境根因和本切片修复，不声称新一轮 workflow 已通过。完整日志证据：`46254717270` / `a4e15be` 的 Ubuntu group8 job `141320814382` 已到达 Vitest，唯一失败是 `locale-parity.spec.ts` 缺少 `error.credential-store-cleanup-required`；该问题由既有 `2b2132f` 的 8 语言修复覆盖。同一 run 的 Windows group8 job `141320814398` 先报 `windows-ssh-initiator-host` fixture 失败并累计 98 个 failing tests；可行动的下层栈在 `remote-personal-stat-cache.spec.ts`：`assertWindowsHandlePath` / `pinWindowsDirectoryChain` 证明 hosted `Users` 父目录下 lexical 输入用户组件精确为 `RUNNER~1`，而最终 NTFS handle 用户组件精确为 `runneradmin`。周围失败把该保护错误掩蔽成普通 config/credential unsafe。更早 Ubuntu run `46232542266` job `141251628275` 除同一 locale 失败外，还有 3 个 WSL guest management 用例使用不可执行的 mock ssh fixture；后续 `a4e15be` 已用 `chmodSync(..., 0o700)` 修复，下一次 Ubuntu job 不再有这些 WSL 失败。最新 run 共显示 30 个 failed verify jobs，另有 gate 失败；两条完整日志不能外推成所有 job 的统一根因。

本切片只改 `scripts/ci/run-group.mjs` 的 CI Windows 环境：在 Windows 上先取 `realpathSync.native(tmpdir())`，fixture 临时目录和 preflight 使用该 canonical 拼写，并删除子进程环境中的大小写变体 `TMP`/`TEMP` 后只传递 canonical `TMP`/`TEMP`。NTFS production protection、路径继承边界、自动临时目录授权和测试断言均未放宽；无 package/lock/workflow 变更。新一轮 CI 尚未运行，是否消除 hosted-runner 8.3 拼写问题仍待该运行证明。

### CI 复跑与夹具修正

[手动 CI 46365257035](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/46365257035)（`8956c4a`）整体失败：两种 Ubuntu 镜像各 2/8 组通过，Windows 0/8。Ubuntu latest 开发版本组通过；Windows 开发版本组原先的 98 个失败降为 2 条旧 W4 断言（Link 仍应无条件拒绝），未再出现 8.3 路径错误。旧版 DSH 组还在 SSH 支持合同之外加载真正的 SSH peer 或断言 `ready`。本切片更新这两条 Link 拒绝断言，并仅按现有 `SUPPORTED_SSH_RELEASES` 约束依赖正式 SSH peer 的样本；不改变生产门禁、CI 矩阵或接管超时的测试。Windows 定向 6 文件，158 PASS、9 skip，lint、typecheck、diff 检查通过。部分 Windows 版本仍曾报告跨进程接管超时，尚未定因；修正后的 hosted CI 结果待复验。

## W5 阶段 4：本轮验收证据

- 原生 Debian VPS，已归档 `8956c4a`，核对 883/883 文件路径、blob 与可执行位，清单 SHA-256 `591ba4c6ed39b6dfe076e5e2a3a8ec3fa46f40187428e0875e75a514479adadc`。冻结安装（`--network-concurrency=1 --child-concurrency=1`）、构建、`NODE_OPTIONS=--max-old-space-size=2048` 下的单 worker 无文件并行全量均 exit 0：181 文件通过、23 跳过，2,935 PASS／0 FAIL／358 skip，364.58 s。三个 POSIX endpoint/contract/operations 基线文件仍与 `4625cae` 逐字节一致。
- Windows 定向 6 文件、57 PASS／1 Linux-only skip，覆盖管理锁、ACL 放宽拒绝、同值 ABA、固定错误与秘密不回显。Debian WSL 隔离原生目录使用真实 OpenSSH 离线演练 C Link：受保护发布、`ssh -G`、0600 逐字节备份、漂移时拒绝还原、逐字节恢复及恢复后 `linked=false` 均通过；未更改操作者配置，不是已安装产品的 Connection RPC 旅程。
- 维护端口恢复后确认既有 32223/32225 的 `AuthorizedKeysFile` 各自隔离，不读取产品安装写入的 `~/.ssh/authorized_keys`；`dshfix` 的系统密码状态为锁定。未重配既有 sshd、设密码或写入任何授权钥。B/C Connection RPC 全旅程和隔离密码 sshd 仍未验收，不能将离线演练算成 16/16 实证。

## W5 阶段 4：v0.1.25 集成与回归收口

本轮在 `02dcce8` 上验收两项缺陷修复；按维护者决定，已有通过通道的逐用例证据足以收口本轮开发，不等待 GitHub runner。这个结论不等于 hosted 全矩阵或 `gate` 通过，也不改变 live 产品验收和发布状态。

| 项目 | 决策与实际证据 |
| --- | --- |
| 合并 `main` | `c6960cf` 合并 `29f4579`，`git rev-list --count HEAD..main` 为 `0`。版本保持 `0.1.25`，Windows ADR 重编号为 [ADR-0056](../../decisions/ADR-0056-windows-ssh-initiator.md)。Windows OpenSSH 使用独立 Files SFTP，WSL 使用专用只读 RPC 通道；旧 Bridge 保留原有工具能力，Files 仍要求绑定显式启用，托管凭据仍须通过当前代次的 Link 复核。`pnpm install` 及 `pnpm compat:check && pnpm lint && pnpm typecheck && pnpm build && pnpm docs:check` 均通过。 |
| Windows 接管 | `b4f93b2` 把 Windows owner 开启远端准入放在 v1 lease 对应的新 epoch 发布之后。此前 grant table 打开时所有权检查为假；只靠本地操作触发接管、没有另一次 SSH refresh 时，follower 会停在 `owner-without-remote-protocol`。恢复 `ready` 时也清除旧 follower 的断连原因，避免下一次正常刷新误断开新 epoch 的首个 remote-2 请求。Windows / Node `24.22.3` / pnpm `11.25.0`：确定性回归在修复前为 1 失败、1 通过；修复后 `pnpm vitest run tests/windows-remote-multiprocess.e2e.ts` 连续三轮各 2/2，通过新 epoch hello 和快照断言；`tests/windows-remote-admission.spec.ts` 14/14。 |
| macOS 临时路径 | `02dcce8` 在 `tests/wsl-personal-management.spec.ts` 中对 fixture home、SSH 命令目录和 Helper 工件根取 `realpathSync`，消除 `/var/...` 与 `/private/var/...` 的词法路径差异，不改生产校验。Windows 本机运行 `pnpm vitest run tests/wsl-personal-management.spec.ts`：14 通过、7 个平台条件跳过；macOS 实跑证据见下。 |
| 本地全门禁 | 同一 Windows 工具链，DSH `0.2.3-alpha.3`：`pnpm compat:check && pnpm lint && pnpm typecheck && pnpm build && pnpm licenses:check && pnpm docs:check && pnpm test` 退出 0。Vitest 189 个文件通过、28 个跳过；2,986 个用例通过、670 个跳过、0 失败。`pnpm smoke && pnpm pack:check && pnpm smoke:packed` 退出 0：checkout smoke 279 通过、1 跳过；打包验证通过（413 个归档条目）；packed smoke 122 通过、1 跳过。两处 smoke 跳过均为本机 MSIX PowerShell 无法作为 Windows ACL kernel runner。 |

### Hosted 回归证据与剩余范围

- [CI 47150313968，第 1 次尝试](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/47150313968/attempts/1) 验证 `02dcce8`：两种 Ubuntu 镜像各 8/8 组通过，Windows 8/8，macOS 3/8（groups 1、5、6）。macOS groups 2、3、4、7、8 被取消，没有 runner 或已执行步骤；`gate` 报 `releases=success verify=abandoned`，未通过。
- 通过 `gh run download` 下载结果，对成功组 `result.json` 核对 SHA，并在 `vitest-cases.json` 确认目标用例为 `passed` 而非跳过。Windows 28 个 DSH 版本均执行并通过两个多进程用例（56 条记录）；macOS 在 Node `22.19.0` 与 `24.9.0` 下共 11 个 DSH 版本均执行并通过原先失败的四个 WSL 管理用例（44 条记录）：staging 成功、回调拒绝后的清理、指定的 keyscan/keygen、托管连接 probe。
- 收口时，同一 SHA 的第 2 次尝试中，缺失的五个 macOS 组仍在排队，`gate` 尚无结果。未将这些通道计为通过；本轮未发布版本、未创建 tag，也未新增 live B/C Connection RPC 旅程验收。

## W5 阶段 4：新 VPS 接续（2026-12-04）

基线 `24bb8f34d1d4856c53429d7659ab458d86cf6e46`，包含 main 的 #87；Windows x64 / Node `24.22.3` / pnpm `11.25.0` / System32 OpenSSH `9.5p2`，DSH dev pin 为 `0.2.3-alpha.3`。本节仅记新目标 `64.118.128.173`，不复用 W4 或此前 W5 的通过格。

| 执行阶段 | 状态与本轮证据 |
| --- | --- |
| 0：维护入口 | **BLOCKED**。Windows Node `net.connect` 在 `22/32223/32225/32227` 均完成 TCP 握手（4/4）；只有 22 返回 SSH banner（`OpenSSH_10.0p2 Debian-7+deb13u4`），其余三个在 SSH banner 前 EOF。不据此判定 VPS 监听或云安全组。System32 `ssh -o StrictHostKeyChecking=accept-new -o PreferredAuthentications=none` 在显式禁用认证的探测中退出 255，并在所有者独占 scratch 的 `admin_known_hosts` 登记唯一 ED25519 行。`ssh-keygen -l -E sha256 -f admin_known_hosts` 得 `SHA256:FRTyJq55MC8HtIj2k4zxKRsSJtBuMUYVuksclKHpMdQ`（TOFU，未与 VPS 公钥文件或带外来源交叉核验）。改用 strict、仅 publickey 的 BatchMode 后，原 RSA 对 `root` 与 `dshfix` 的只读 `id -un` 均退出 255、认证被拒（0/2）。未把一次性密码传入工具或日志，尚无安全本机输入；未尝试密码登录，未改 VPS 配置，未验证密码禁用、Docker、基础包或出站。 |
| 1：B/C 密钥 fixture | **NOT_RUN**。复用 RSA，选原维护文件名 `admin_ed25519` / `.pub` 承载 RSA：setup 只把这些名字用作路径；该选择不改变独立 fixture 生成的 Ed25519 钥。尚未复制维护私钥或构造 fixture，未运行 B/C live。 |
| 2：POSIX 原生 | **NOT_RUN**。新 VPS 未运行归档校验、冻结安装、构建或全量 Vitest，无新计数或证据 SHA-256。 |
| 3：独立密码与保护式备份/恢复 | **NOT_RUN**。未构建或启动密码容器，未运行 RED/green 或远端最小授权编辑。 |
| 4：B/C Connection RPC | **NOT_RUN**。未执行任一后端的 16 端点旅程；seeded 探针仍是历史路径，其 `0.2.3-alpha.2` 硬编码不作为当前 dev pin。 |
| 5：Windows 安全/竞态与收口 | **NOT_RUN**。未新增本机安全/竞态、完整门禁或 hosted CI 结果；未推送、未打 tag、未发布。 |

接续点：只在确认本机安全输入后，用现有 pin 完成首次认证；比对服务端公钥，并在 reload 前分别验证 root 和 `dshfix` 的严格 BatchMode。fixture 监听器实际启动后，再从 Windows 验证高位端口到达对应服务。旧 VPS 未被访问或修改。

### 阶段 0：复验通过

- 22 端口：用受保护的单次 Askpass 输入成功登录一次，文件消费后即消失；没有重试。服务端 `/etc/ssh/ssh_host_ed25519_key.pub` 指纹与原 ED25519 pin `SHA256:FRTyJq55MC8HtIj2k4zxKRsSJtBuMUYVuksclKHpMdQ` 一致（认证后的服务端文件比对，不是带外核验）。Debian 13 amd64 / Linux `6.12.115+deb13.1-amd64` / OpenSSH `10.0p2 Debian-7+deb13u4`。专用 `dshfix` 为 UID 1000、标准 home 目录、`/bin/bash`，`passwd -S` 为 `L`，不在 docker 组。安装原 RSA 公钥后，`root`、`dshfix` 的 strict BatchMode `id -un` 为 2/2。
- 首次密码会话在重载确认前结束。随后经已验证的 root 密钥查明：`/etc/ssh/sshd_config` 第 2、3 行在第 16 行 `Include` 之前，先取值的 sshd 不采纳尝试新增的 drop-in；两次尝试均无重载确认。保留逐字节备份 `/etc/ssh/.dsh-w5-bootstrap.MYBq9M/original`（SHA-256 `3cf8b9e3adef64a986f461162ca6e2bb5078d39eeb2314f780f5d74dddbf8d0f`），仅替换两条首先生效的指令，候选 SHA-256 `daecded387bddef7eef9becb65a593837ca7d2a15b576e88fbeb636233ce384b`；未改 cloud-init drop-in。`sshd -t`、两账户 `sshd -T -C`、`systemctl reload ssh.service` 均通过。重载后 strict key `id -un` 仍为 2/2；独立禁用客户端认证的探测退出 255，仅收到 `Permission denied (publickey)`。未重新尝试密码。
- 维护密钥通道：`apt-get update`、`apt-get install -y docker.io curl xz-utils iproute2`、`systemctl enable --now docker.service`、`docker run --rm hello-world` 均 exit 0；Docker `26.1.5+dfsg1`。`sshd`、`sftp-server`（已预置）、`curl`、`xz`、`ip` 均在位；向 `nodejs.org` 与 `registry.npmjs.org` 的 HTTPS HEAD 均 exit 0。
- 暂时以 `dshfix` 运行 Python TCP 回显，先在 VPS 对 `32223/32225/32227` 做精确 challenge 回显（loopback 3/3），再从 Windows Node `net.connect` 向公网 IPv4 做同样验证（3/3），VPS 独立记录了三次相应接受。监听器自行 exit 0，`ss -lntH` 确认三个端口不再监听。此项只证明 Windows 到新 VPS 的 TCP 可达，不证明 B/C 或密码 sshd 夹具；阶段 1–5 尚未执行。

### 阶段 1：夹具通过，B/C live 未通过

- 在 `24bb8f34` 的 Windows 原生 Host 工具链上 `pnpm build` exit 0。Ubuntu / Debian WSL2 各通过 `node scripts/initialize-wsl-bridge.mjs <distro> <linux-node> /usr/bin/ssh <npm-cli>`，guest Node `24.22.3` / npm `11.19.1`。Bridge 自身部署合同仍钉 `0.2.3-alpha.2`（不是 Host `0.2.3-alpha.3` dev pin）；两代次 tree SHA-256 均为 `53afa152717e3531e2456c70120a0b32add02497d6d757a4d11acfeef621dff0`。
- `MSYS_NO_PATHCONV=1 node --experimental-transform-types tests/support/vps-live-setup.mjs 64.118.128.173 dshfix 32223 32225 64.118.128.173. <receipts> <output>` exit 0；沿用 `admin_ed25519` 文件名放所有者独占的 RSA 副本，构造后删除该副本。B、C 同名 alias 的两种地址拼写通过 strict 验证；夹具 ED25519 指纹 `SHA256:4ZhbES5nc7wcDEGOFCGMXarqju+Wdrkg4Hk6b5W07FI`。Windows Host 从 `@deepseek-ai/dsh-ssh@0.2.3-alpha.3` 安装的 Helper 通过真实 stdio RPC、identity、heartbeat、close ACK 探针。两夹具仅允许公钥，仍以 `dshfix` 监听 32223/32225；32227 未监听。`fixture.json` SHA-256 `7f55edf3e50ac98e28bde216cbb3222b70077df40a671dbf4b8219a173b620ea`。

| 首轮 `pnpm exec vitest run <file> --reporter=verbose --reporter=json --outputFile=<scratch-json>` | 结果 | Vitest JSON SHA-256 |
| --- | --- | --- |
| `tests/windows-openssh-runtime.live.e2e.ts` | exit 1，4/8 通过、4 失败、0 跳过，63.88 s。3 项在 `openLiveToolHarness` 的旧 Link 拒绝断言中收到 `manifest-untrusted`，1 项在 Helper hash SSH probe 收到 `Connection closed` / exit 255。 | `5f9ccb75a1fdab283696fb12d5e2c104fe5f0c8b3ce9f2a1a36a0c5e1ba416ec` |
| `tests/wsl-bridge-runtime.live.e2e.ts`，`DSH_TEST_WSL_BRIDGE_TERMINATE=Debian` | exit 1，8/22 通过、14 失败、0 跳过，88.43 s。14 项均在 `openRig` 的旧 Link 拒绝断言中收到 `ssh-config-link-failed`；三个 Debian terminate 用例均未到注入点，不归为历史时序波动。 | `35771b4458e9aac7f1a2c067edf7e8e482188e2ad1be7bd814923e6bbd87ac2f` |

两组 Link 断言仍期望旧的 `remote-personal-unavailable`。当前 B 已进入受保护派生文件检查；C 已进入 scoped Link 投影，凭据库不可用时映射为 `ssh-config-link-failed`。它们不是 Connection RPC 旅程。B 另一个 exit 255 的根因未定：夹具日志只有一笔延迟生效的未认证 penalty，未找到与此失败对应的 drop 记录，不能归因于它。按未知根因停下：不改断言、版本、超时或 sshd 限流，不复跑；阶段 2–5 保持 **NOT_RUN**。

#### 阶段 1：根因与复验通过

- 两个 live rig 的初始拒绝断言落后于 B/C Link 实现。两边现在仍精确断言拒绝码，并在调用前后确认凭据根未创建，不写操作者配置。其余断言、超时、故障注入和用例选择未改。B 复验 **8/8**、exit 0、138.51 s、0 跳过；JSON SHA-256 `fb4c53844c2207f6f667179d685c7d066480470a3a4a7b677455fa266c754e44`。首次 SSH exit 255 未复现；复验追加的 612 行服务端日志无 drop、MaxStartups、penalty 或 fatal 记录，不宣称已定因。
- C 第一次复验为 10/22、exit 1、147.97 s、0 跳过（JSON SHA-256 `1dae73287cbf017e27fa66a74396eb5965f3e04e010b916849efdd15c4a42f3c`）。12 项均为 `helper-hash-mismatch`。Host `0.2.3-alpha.3` 实际 Helper SHA-256 `b2c35fc5b95db5813319df18e99d7739cf31ebd34ff683097645c3390ee1a206`，Ubuntu/Debian 已部署 `0.2.3-alpha.2` 实际均为 `8cf436d3657343765ea0031bcc6e78edb20580fb9c2595fd7bb08b193021f40e`。两者不能通用。夹具改由当前 Bridge scoped 安装 C Helper，B 切换腿独立用 Host 工件；不改版本 pin 或安全校验。
- C 第二次复验在 `beforeAll` 的 scoped 安装以 `host-identity-unverifiable` 停止（exit 1、0 项执行、22 项未启动；JSON SHA-256 `8d51485b0959f3bac7ffbb09128c8f89ae8446956f4027f476006c4540cd4881`）。两 guest `ssh -G` 与系统 `ssh-keygen -F` 均 exit 0，wrapper 同目录 `ssh-keygen` 均为 `ENOENT`。夹具生成和当前两私有夹具目录补入真实、同目录的 `ssh-keygen`，不改生产的路径约束；未重铺 VPS 或 guest receipts。
- C 第三次复验 **22/22**、exit 0、589.46 s、0 跳过；JSON SHA-256 `11fa4b43f4178bce75313517edd9bfed5ede1f3792ab8242e6c12a0dd7004088`。`DSH_TEST_WSL_BRIDGE_TERMINATE=Debian` 的三项都到达注入并恢复（一次 Helper open，两次 SFTP realpath），切换链含 B 也通过。单次完整通过不抹去前两轮失败。`pnpm typecheck`、fixture `node --check` 与 `git diff --check` 通过。仍不是已安装 Host Connection RPC：源码审查发现 C 产品 `sshHelperInstall` 返回 Bridge 哈希，但 Host 在提交前仍与 Host 自身工件哈希比较，现有版本组合的验收缺口单列，未改产品合同。

### 阶段 2：新 VPS 原生 POSIX 全量通过

- Debian 13 x64，严格 BatchMode `dshfix` 维护通道。`git archive --format=tar` 只取提交 `24bb8f34d1d4856c53429d7659ab458d86cf6e46`，不含本机未提交改动。tar SHA-256 `e13937d3e5b1762d703c41123989681ee6e2a9b9a0595cd496315c3a4561cc03`；用 `git ls-tree -rz --full-tree` 的 NUL 清单逐一核对相对路径、blob SHA-1 与可执行位：942/942（937 普通、5 可执行），清单 SHA-256 `9b9944fae95f142779bf14ff4ca18fb35ba8688381e9fb1d0ff8e9b07f5be5f5`。
- 用户态 Node `24.22.3`、pnpm `11.25.0`、Git `2.47.3`；复核既有 Debian bubblewrap 包 SHA-256 `70aca4fa8daeacb677ec00e8063eb586f08ae3d94b1f11e684370b5524c43431` 后 `dpkg-deb -x` 并 prepend，`bwrap --ro-bind / / /bin/true` exit 0。`umask 022`，未改系统包或 SSH 夹具配置。
- `pnpm install --frozen-lockfile --network-concurrency=1 --child-concurrency=1`、`pnpm build`、`NODE_OPTIONS=--max-old-space-size=2048 DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm test --maxWorkers=1 --no-file-parallelism --reporter=default --reporter=json --outputFile=<scratch-json>` 均 exit 0。393.46 s：193 个文件通过、24 个全跳过；3,292 PASS、0 FAIL、364 个现有平台或 opt-in 跳过。`native-vitest.json` 在两端 SHA-256 均为 `f11d88d06f68e0ef2292103be7387c47bb7465f5ce6dcb1b9bf39a86435e4cd5`。这是原生 POSIX 回归，不能替代阶段 3–5。


### 阶段 3：独立密码 SSH 与最小授权编辑通过

- 新 Debian 13 VPS 单独的 Docker `pwtest` sshd 只映射 `127.0.0.1:32227`；Windows 经 strict 密钥维护通道转发到本机 loopback。主机钥指纹 `SHA256:pP57W9wvU5gVSA6SOk1+6dD8Ktd3Ogckp5nG2O/tAhA`。高熵密码经受保护本机输入和 `docker exec -i` 运行时注入，不进镜像、argv、日志或报告。32223/32225 的公钥夹具未修改。完成后容器、转发和本机原始 secret 已删除，32227 不再监听。
- `DSH_TEST_PASSWORD_SSHD=1 pnpm exec vitest run tests/windows-password-sshd.live.e2e.ts --reporter=verbose --reporter=json --outputFile=<scratch-json>`：缺 descriptor 的 RED 为 1 FAIL、exit 1，JSON SHA-256 `54f65211444cf1fa891f69f01fab7c9537cd5ca8a7da470637db07828f0e9a36`（证明缺夹具，不是声称产品回归）。提供 `DSH_TEST_PASSWORD_SSHD_FIXTURE` 后 GREEN 为 7 PASS、0 FAIL、0 skip、exit 0、115.32 s，JSON SHA-256 `bf8dd5d71dd741d2cc2a07f53c2dc2cba1b2b1fca5151be45bfb4d8115896228`。更早一次转发空闲关闭、服务端没有任何密码认证，不计入密码证据。
- 真实 System32 OpenSSH / 一次性 Askpass / 远端编辑器：正确密码精确追加一个 `dsh-<id>`、重复为无操作，错误密码一次失败未发命令，主机钥错配未尝试密码。成功必须通过消费校验；七项的本机 Askpass 暂存均已清除，固定工件哈希不变；审计累计 6 次密码成功、1 次失败，错误投影没有回显秘密。
- 带外来行的 `authorized_keys` 逐字节核对：确定的发布前失败发出两条真实编辑命令（安装、精确删除），恢复原字节；远端丢 ACK 只编辑一次且返回 reconcile；已持久挂接后观察失败不回滚；不确定提交不当成功、只编辑一次并返回 reconcile。三个提交故障从本机保存接缝注入，SSH、远端编辑器和凭据存储均未 mock；此门槛不是安装态 Connection RPC。

### 阶段 4 前置：C Helper 工件合同修正

- 保留 Bridge `0.2.3-alpha.2` 的版本与收据格式；C 以独立 Bridge 工件 SHA-256 校验收据和启动，B 仍与 Host 工件比较，保留代次、CAS 和工具二次核验。定向 RED 为 1 FAIL（原 `validateManagementHelperRecord`、7 项未选），`pnpm exec vitest run tests/windows-ssh-helper-install.spec.ts tests/wsl-deployment.spec.ts tests/wsl-bridge-runtime.spec.ts` GREEN 3 文件、71 PASS、0 FAIL、exit 0。未据此填 Connection RPC 旅程格。

### 阶段 4：安装态 Connection RPC 阻塞

- B 使用固定 DSH `0.2.3-alpha.3` 的已安装 Web profile、真实 session 和经认证的 HTTP Connection RPC。`DSH_W5_PRODUCT_JOURNEY=1 DSH_W5_PRODUCT_FIXTURE=<descriptor> DSH_W5_PRODUCT_EVIDENCE=<scratch-json> node --experimental-transform-types scripts/probe-windows-connection-rpc.mjs` 最终复现 exit 1。`evidence-windows-openssh-r7.json` SHA-256 `896af948d71b69d25a174edfa22f6c86e2e0e8331cf6859bdcf6081c9670d79f`。未认证请求为 HTTP 401；16 个 SSH 端点中 7 个成功，首次 `sshEnvironmentSave` 失败，其余 8 个未执行。
- `sshHostKeyScan` 成功（5,935 ms），随后的 `sshEnvironmentSave` 在 24 ms 内返回 `host-key-token-expired`，并非 60 秒到期。同一 Host 的两次 `ctx.multiRootRegistry` 读取引用不相等；共用的 Windows 实现把扫描令牌缓存按该 Cordis 代理引用分桶，下一次请求查不到令牌。B 为 **BLOCKED**，C Ubuntu/Debian **NOT_RUN**；未绕开扫描、放宽代次检查或以 B 代替 C。
- 经授权只临时收紧 Windows `.ssh` 父目录 DACL，运行后核对恢复，`config` 仍不存在。新 VPS `32227` 单独使用公钥容器及标准 `authorized_keys`；Windows 9.5 `ssh-keyscan` 与容器的 Debian OpenSSH 10 混合 KEX 不兼容，夹具单独限定 Curve25519 后扫描和 bootstrap 钥登录可用，未开启密码。最终夹具指纹 `SHA256:I5LLcJPVGlCdwcPh6G/GW28VTmufl/RLguWvXFv4WaA`，容器已移除，32227 恢复空闲；32223/32225 不变。这不是新装访问钥的登录证据。
- `pnpm build` 后以当前 Bridge 工件和 `/usr/bin/ssh` 初始化两发行版，`wsl-init-Ubuntu.stdout.log` SHA-256 `d364a3b3ea52b750242011961c415685a0cb92373777b2cf3eabc033a70ea532`，`wsl-init-Debian.stdout.log` SHA-256 `9f1e671e1dfb6182da2ad3e393bab172cd04c2436943bdb3fda9c2299bb00d5d`。这只证明部署，未复跑工件合同修正后的 C 完整 fixture live；阶段 2 的 POSIX 结果仍只针对干净基线。
- 阶段 3 的 7 项只覆盖密码 SSH 与远端精确编辑/回滚，不补填本机受保护文件备份/恢复的对象、DACL 与单链接验收格。阶段 5 Windows 安全/竞态、全门禁及 CI **NOT_RUN**；未提交、推送、打 tag 或发布。

#### 阶段 4：扫描令牌修复通过，首次登记仍阻塞

- 按确认方案由实际 Registry 实例持有 Windows 扫描令牌，不再用 Cordis 代理作为键，TTL、上限、一次性消费和代次/CAS 复核不变。`pnpm exec vitest run tests/windows-ssh-initiator-host.spec.ts -t 'shares a one-shot host-key scan'` 修复前同 Host 保存失败（1 FAIL、25 项未选，exit 1，6.34 s）；修复后三文件定向为 49 PASS、1 skip、exit 0、10.40 s。真实 Cordis 实例用例覆盖同实例跨请求、异实例拒绝和成功后拒绝重放；其中扫描工具用的是测试接缝。
- 用相同安装态探针复验 B：**14/16 个 SSH 端点通过，exit 1**。`sshHostKeyScan` 1,674 ms、`sshEnvironmentSave` 489 ms 均成功，后续通过装访问钥、目录浏览、装 Helper 和 Link；首次 `addRemote`（不在 16 个 SSH 端点内）在 247 ms 返回 `endpoint-unverifiable`。解绑、删除、重绑及两项工具往返未执行。`evidence-b-e3eaf98db590.json` SHA-256 `2a77a39d44c45b58dfa02ab2bf121f05ab9fb97086324c72ee6e0b0ae649020b`。
- 独立安装态诊断复现了有效 Windows 配置变更后，plane 再次为 `ready` 且 B runtime 在位，但 endpoint verifier、Files 服务和两件远端工具均未挂载。`auth-log-b-e3eaf98db590.log` SHA-256 `bb0c38484f865a7f95531c98ecc64bcdd25645f679694c4de08667a99885da3d`：装出的访问钥有六次真实认证，均在登记前的浏览/Helper 安装阶段；没有登记发起新 SSH 的证据。诊断支持 verifier 缺失解释，但失败那次 Host 未直接采集 verifier 内存状态。
- B 保持 **BLOCKED**，C 两发行版 **NOT_RUN**。本轮 B 容器及 bootstrap 私钥已清理，32227 空闲，操作者 `.ssh/config` 仍不存在且原 ACL 已恢复；32223/32225 不变。未以本地诊断替代任一 live 旅程。

#### 阶段 4：工具重挂载定向回归

- 按 ADR-0056，由工具插件在同一队列卸载捕获的旧工具实例、复读 Registry 当前代次，再挂载 verifier、Files 和工具。Registry 继续负责 Windows runtime 的绑定和退役；未改变 `ready` 定义、Link 复核或登记准入。
- `pnpm exec vitest run tests/windows-ssh-initiator-host.spec.ts -t 'reconciles the tools and endpoint verifier'` 在修复前复现旧 runtime 已退役但 verifier 未恢复（1 FAIL、26 项未选，exit 1）。修复后运行 `pnpm exec vitest run tests/windows-ssh-initiator-host.spec.ts tests/remote-tools-switch.spec.ts tests/remote-tools.spec.ts`：30 PASS、28 skip、exit 0、14.90 s。Windows 用例使用真实 Cordis/Registry 和可控 runtime 工厂；POSIX 专用用例在本机跳过。`pnpm typecheck`、`pnpm docs:check`、`git diff --check` 均 exit 0。这不改变 B/C 安装态验收状态。

- `pnpm build` 与文档/差异检查通过后，以同一安装态探针和新容器复验 B：仍为 **14/16、exit 1**，首次 `addRemote` 由 247 ms 的 `endpoint-unverifiable` 变为 4,967 ms 的 `panel/internal`。这次没有采集底层异常，不能仅按耗时证明失败阶段或根因。`evidence-b-b72d6973ab9e.json` SHA-256 `3fa97029187dafa207a01a128ab087fd95dd2573de94340d0119a206f84f1a5b`；`auth-log-b-b72d6973ab9e.log` SHA-256 `292390faeacd2ef1b88a5a10decc0f61cdd34d901b4a72e1f8c22da532fac2e3`，3 次 bootstrap 公钥认证、6 次安装访问钥认证。未执行远端工具、解绑、删除或重绑。
- 此次 B 容器及 bootstrap 私钥已清理，32227 空闲，Host 已退出，Windows `.ssh/config` 验证不存在，原 ACL 已恢复。B 仍 **BLOCKED**，C 两发行版均 **NOT_RUN**；未修改 32223/32225 夹具。

#### 阶段 4：B 安装态通过，C 独立验收未完成

- B 诊断轮首次 `addRemote` 成功（8,088 ms），执行了真实命令和首轮文件往返，再在解绑后停止（15/16、exit 1）。`remotes` 只投影当前绑定，不显示已撤销的 grant；修正探针为检查绑定从配置与面板消失，并保留工具对旧 grant 返回 `endpoint-revoked` 的硬断言。`evidence-b-66a1c30ed1a1.json` SHA-256 `39cb83bc93b9b03b3493e81ca8bfa921a819bd426e1d8f703df6f2fa8bf27b65`；此前 B 的 `panel/internal` 未复现，原因未确认。
- B 正式复验 **PASS：16/16 SSH 端点、exit 0**，另有 `addRemote` 与 `remotes`；未认证 HTTP 返回 401。真实 `remote_bash` 和 `remote_copy` 在首次登记及显式重新登记后均完成内容回读，分别往返 1,053 和 1,069 字节，本地/远端 SHA-256 一致；解绑后 `endpoint-revoked`、删环境并重绑后 `endpoint-withheld`，两次皆未启动命令。两把不同的安装访问钥均有真实公钥认证记录（容器共 53 条成功公钥认证）。`evidence-b-1cf38eba0378.json` SHA-256 `8eabb5357e410c8b77c26267200b307cc90907f26cc688f733dbb0bf555a9ba8`；`auth-log-b-1cf38eba0378.log` SHA-256 `f9d6f320dbc8aa7cf3aa251a9181c4f6400704441a7a6b4690b411bbbcb452be`。
- C Ubuntu **BLOCKED：14/16、exit 1**，包括通过独立 Bridge Helper 哈希校验及 Link。首次 `addRemote` 在 6,737 ms 返回 `panel/internal`，未到真实工具、解绑、删除或重绑；不能借用 B 的结果。`evidence-c-ubuntu-bf2471c064cb.json` SHA-256 `b646a74b54c0251cad879ecd4225174c91686c25cf007259b7f6606d36bde693`；`auth-log-c-ubuntu-bf2471c064cb.log` SHA-256 `2819dd000cc851ea4e9741af70fef774fd906f852c8f9a620b097b15b8723b36`，已证实生成的访问钥有 8 次成功认证。C Debian 尚 **NOT_RUN**。
- 两条正式复验均使用 `DSH_W5_PRODUCT_JOURNEY=1 DSH_W5_PRODUCT_FIXTURE=<该通道描述符> DSH_W5_PRODUCT_EVIDENCE=<新证据文件> node --experimental-transform-types scripts/probe-windows-connection-rpc.mjs`。容器和 bootstrap 私钥分别清理，32227 空闲；B 的探针配置已移除、原 ACL 已恢复；未手工删除 Ubuntu 既存 `.ssh` 内容，32223/32225 未改动。

#### 阶段 4：C Ubuntu 转发诊断

- 使用只记录异常类型、源码位置及就绪布尔值的本机诊断再次运行同一探针。Ubuntu 仍为 **14/16、exit 1**，首次 `addRemote` 在 6,730 ms 返回 `panel/internal`。当时 plane 为 `ready` 且 verifier 在位；调用栈指向 WSL Bridge 的 `process.done`。`evidence-c-ubuntu-9593b1eb474f.json` SHA-256 `4de186d5f0ebd0d2bb1666fc697ebeda89a0fb49f249748bdc4eb1392b444124`；`probe-c-ubuntu-9593b1eb474f.stderr.log` SHA-256 `858f68eec17c1afa13709a675f90d504af32a92ea8ceab071060e7dcda42c177`。
- 锁定的 `0.2.3-alpha.2` SSH 包用 `ssh -S … -O forward -L …` 为 Helper 的进程 I/O 创建 Unix socket；C 当前 Link 为该别名写入 `ClearAllForwardings yes`。在同一隔离夹具、同一已认证 Ubuntu SSH master 下只改变此选项：`yes` 和 `no` 都 exit 0，但分别未创建、创建了本地 socket。这证实了转发配置冲突；修复后仍需安装态复跑，闭环验证它是否解释上述 `process.done` 失败。`probe-c-ubuntu-efddd218457c.stdout.log` SHA-256 `f9689f2949e2867c77334f96045d4beab402ae070f10586d1197539ff218992d`。对照不执行 RPC、不计入 C 验收。
- Ubuntu 诊断后复核本次投影与用户 `config` 均不存在，原 `.ssh` 目录仍为 0700、含 4 项；诊断容器和 bootstrap 私钥已清理，32227 空闲。B 独立 PASS 不变；C Ubuntu **BLOCKED**、Debian **NOT_RUN**。

## W5 阶段 4 收口核对与后续工作（2026-12-04）

本节是暂停点的接续账本：汇总维护者核对结论、已选定方向与剩余工作，不新增验收证据。`24bb8f3` 之后的工作区改动随本批首次落地为提交；之前未提交、未推送。

### 维护者核对结论

- **W5 不能收口。** 唯一已复现的产品阻塞在 C 的 Helper I/O；另缺本机保护式备份/恢复与最终候选的回归证据。
- **B 不重判阻塞。** 独立安装态 16/16 PASS（含真实 `remote_bash`/`remote_copy`、解绑撤销、重绑暂扣、显式重新登记）维持有效。早期一次 SSH exit 255 与一次 `panel/internal` 均未复现、未定因，保留为观察项，不得用于解释 C。
- **C 阻塞已定性到配置冲突层。** pin 的 `0.2.3-alpha.2` SSH 包以 `ssh -S … -O forward -L …` 为 Helper 进程 I/O 建 Unix socket；C Link 为该别名写 `ClearAllForwardings yes`。隔离对照证实该选项使 forward 返回 exit 0 但不建 socket。它是否解释 `process.done` 失败，只能由修复后的安装态复跑闭环确认。
- **密码与远端最小编辑门槛已 PASS（7/7）**，含错误密码、错主机钥、不确定结果不重放；但它不证明本机 `.ssh/config` 备份/恢复在文件对象被替换、DACL 放宽或额外硬链接时安全拒绝。

### 后续工作（按序）

1. **C 隔离 Helper 转发（方向已选定，尚未实现）**：保留用户 Link 的禁转发姿态，只在 Bridge 内实现私有 Helper I/O，使其不依赖该别名的转发配置；随后以新代次**分别独立**跑 Ubuntu 与 Debian 的安装态 16 端点及工具往返，不得互借证据。Debian 仍为 NOT_RUN。
2. **本机保护式备份/恢复**：在最终候选上独立验证 `.ssh/config` 备份/恢复在文件对象替换、DACL 放宽、额外硬链接下的安全拒绝；仓库已有相关用例，但必须在候选上独立核对，不引用旧计数。
3. **最终候选回归收口**：Windows 跨进程 Host 接管、操作在途时的代次切换、旧 verifier/工具清理不影响新代次、NTFS ACL 对抗矩阵；Debian 原生全量须覆盖最终候选（现有 3,292 PASS / 364 skip 仅干净基线 `24bb8f3`，不含后续修改）；同一候选跑完整本地门禁并同步双语账本；随后推送并以 hosted CI 全绿收口。
4. **观察项**：B 的一次 SSH exit 255 与一次 `panel/internal` 若在任何通道复现，先采集底层异常再定性，不与 C 的转发冲突合并归因。
## W5 阶段 4 收尾：C 私有 Helper I/O 与安装态验收（2026-12-05）

基线 `3b876f4`；Windows 11 x64 / Node `24.22.3` / pnpm `11.25.0`；DSH dev pin `0.2.3-alpha.3`；新 VPS `64.118.128.173`（Debian 13 x64 / OpenSSH 10.0p2）。本节只记录本轮证据，不重判 B 的历史 PASS，也不改写上一节的历史结论。

### 根因与选定方向

- 锁定 `0.2.3-alpha.2` SSH 包为每个 Helper 进程流用 `ssh -S <master> -O forward -L …` 建本地 Unix socket；C Link 投影对该别名固定 `ClearAllForwardings yes`。上一轮隔离对照已证明该选项使 control 命令 exit 0 却不建 socket，本轮安装态 RED 从产品侧复现同一失败面。
- 维持用户可见 Link 一字不动（`ClearAllForwardings yes`、`BatchMode`、`ControlMaster no`、无 multiplex），只在 Bridge 内实现私有 Helper I/O：Helper 主 stdio 会话改用**一条无 ControlMaster 的直连 `ssh` 子进程**；每个 Helper 流改用**独立 `ssh` 子进程执行固定远端 Node 中继**（`sshHelperRelayCommand`），把 Helper 的 Unix socket 直接桥到该子进程 stdio，再做上游同一 TLS-PSK 认证（`openSshChildStream`）。全程不请求任何 OpenSSH 转发，服务端转发许可不扩大；产品夹具在 `AllowTcpForwarding=no|local` 两种设置下均通过。
- 关键教训内化：**exit 0 不等于 socket 已建**。本实现不把任何命令退出码当作流建立成功，唯一判据是 TLS-PSK `secureConnect`；失败为固定错误、不影响兄弟流，也不暴露底层文本。
- 逐操作最小授权：guest `ssh`/`ssh-keygen` 取受保护绝对路径（`trustedSsh`/`trustedSibling`），SFTP 使用同一绝对 `ssh`；目标/账户/主机钥/密钥/known_hosts 全部来自管理 Link 生成配置；别名、capability（64 hex）、relay 路径（规范化、必须位于 `hello.root` 下）在 spawn 前校验；每流一次性 relay，最多 32 路，无持久通道、无任意 shell、无模型提供的 argv。
- 未修改上游包；`runtime/wsl-bridge` 由 `src/remote/initiator/wsl-bridge-entry.ts` 构建，Bridge 变更后两发行版均重新初始化：Ubuntu `48b320b2747d1b376a7971be772adec8`、Debian `e7e4827e3a9dc89fdecba81f021a4128`，两代次 tree SHA-256 均为 `81310cad27dac124c9c0bd90fb7edc2372f76ebbad40c3d435f1a9f2001b860e`。

### 改动文件

- 新增 `src/remote/initiator/ssh-helper-relay.ts`：固定远端 Node 中继命令、POSIX 路径规范化、单参数 shell 引用。
- 新增 `src/remote/initiator/ssh-child-stream.ts`：平台无关的「SSH 子进程 stdio 载运单个 Helper 流 + TLS-PSK 认证/失手报告」实现。
- 新增 `src/remote/initiator/wsl-ssh-control.ts`：guest 私有 Helper 控制面（hello/heartbeat/close、逐流 relay、固定错误、代次失效语义与 B 对齐）。
- 新增 `tests/wsl-ssh-control.spec.ts`（8 例，合成子进程 + 真实上游 `SshRpcPeer` 帧）。
- `src/remote/initiator/windows-openssh-stream.ts` 收敛为 `ssh-child-stream.ts` 的 Windows 命名再导出；`windows-openssh.ts` 的 relay argv 改用共享 `sshHelperRelayCommand`（B 行为不变，安装态复跑见下）。
- `src/remote/initiator/wsl-bridge-entry.ts`：注入固定绝对 `exec`、绝对 `ssh` 的 SFTP 工厂与私有 `connectionFactory`；`wsl-personal-management.ts` 导出 `trustedSsh`/`trustedSibling` 供同一钉扎复用。
- 未改 Link 投影、未改上游包、未改服务端转发许可、未改测试断言/超时/版本矩阵。

### RED（修复前，旧部署代次）

- 用旧 Ubuntu Bridge 代次 `eaf9bf27780a824438a8312ecc5b17b7`（tree `3b6a16e4…`）运行同一安装态探针：**14/16 个 SSH 端点通过，首次 `addRemote` 返回 `panel/internal`**，`remote_bash`/`remote_copy` 均未执行；容器 `removed-exact`、bootstrap 私钥删除、32227 恢复空闲。
- 证据（scratch basename `09d5141681c8`）：fixture SHA-256 `c97163b85c6af23458584546018c81496acf56b9703b193908a91cdfe81a4993`，evidence SHA-256 `690e5f3aa415f976a8584a8ea3f963f615a521e7d8acd5c7fe40cd870d57612e`，auth-log SHA-256 `fa88cf3b5cd3f19dfacc52dcb57ba8799f7457e250f482938fdfbab19995caf1`，summary SHA-256 `0657b343717f0f1b1cbb9ea5a2dd30a3ec78fb0f03ee2ed8e4116e49468df68f`。
- 该次失败点与上一轮 C Ubuntu 相同，证明修复前确实缺少该能力。

### GREEN（新代次，三通道各自独立）

安装态探针均为：真实 `dsh plugin add` 装入隔离 `DSH_HOME`、真实 Host/session/经认证 HTTP Connection RPC、真实 WSL Bridge/SSH/官方 Helper、VPS 上即用即建的 `w5product` 容器；每轮 fresh 容器、host key 扫描、bootstrap 私钥运行后删除。

| 通道 | 结果 | 关键证据（SHA-256） |
| --- | --- | --- |
| C Ubuntu | **accepted，18 个 RPC 方法（16 端点 + `addRemote`/`remotes`）**；首次登记与重登记各完成 `remote_bash`/`remote_copy` 字节级往返（1,053 B 与 1,069 B，本地/远端 SHA-256 一致）；解绑后 `endpoint-revoked`、删环境重绑后 `endpoint-withheld`、显式重新登记后工具复读通过。53 条成功公钥认证；容器 removed-exact、bootstrap 私钥删除。 | evidence `496db370d17a8d560428b7ef5920fc43ac18d5aa457f18cad911fcfdc8c1f608`；fixture `d5b774154803b31c3a9063468514f30ce51b7d84bbf5d631f362286e04de5208`；auth-log `839927414516b67c5932b1cdbd7d6d58f05cbf2ad8eec84d80b8bfda89433c3c`；完整容器日志 `ddee204c8ce46b05b02dc7b2fcd5f63fd8b679934cf7beb15bfb39fcbf0c15c2`；summary `4b2a6cc250ca78092e60ebcb8fbfd58fdd51e215521de855a7c6bea6dc0b77a0` |
| C Debian | **accepted，18 个 RPC 方法**；语义同上并独立取证；53 条成功公钥认证；容器/私钥清理同口径。 | evidence `1b8258b071abb4daa8e2ff492fbd1cf715c7b738a70fab26b2b4c69091f69d56`；fixture `063e7f827ad2b02cda1ad809b9a7b1312cfb7e337cd7bdc19bf695731bd4c3bf`；auth-log `26727b3788ad10bf30406947adb026ba475852326c627756dcd7f5a5f8eec871`；完整容器日志 `18cf32f1b5ed5682c3463d2809517286eb51ade1793e3d0d924a8b196ed8d1b6`；summary `462eb22c68d182db9f32c4e442abf720775f6895988ee1aed718fa8da0ded899` |
| B（共享中继模块触及 B/C 接缝，必须复跑） | **accepted，18 个 RPC 方法**；工具往返与解绑/删除/重绑语义同 C；ACL 恢复通过；53 条成功公钥认证。 | evidence `3d9791c4898d616a0de4eedf2df6ff80b2a30162f3fc57814c928d1331e4b659`；fixture `faa9deb6f527c785c55a750520b6afadaf385ac39922a3d622f37148954fd99c`；auth-log `b7326be62e1d2bb048955ca8379680e4e01ba58782690979ba89fb95662f7527`；完整容器日志 `f120026fe2d23f234cd0df5140294d62681bfad295bc25248ffc310e1453dbd0`；summary `05d152813328af7edd4efa71ab5935d5ee2ccd47d5789774b49066cc96589a2f` |

- 记录一次未复现失败（不隐藏、不归因）：修复后第一次 Ubuntu 跑（summary basename `8c96f1d8fc5a`，SHA-256 `8ff6949baea0eb4988c148a072e80c3d7c3400ef17c12751bad94762ea4e7547`）在第二次 `sshHelperInstall` 上以 `ssh-connect-timeout` 失败（14.2 s；此前 18 个端点与首次工具往返均已通过，容器/私钥仍 clean 清理）。同一代码紧接复跑即上表 GREEN。该失败时 runner 只采集了认证行、未保留完整容器日志，**底层异常未采集，故不作因果结论**；它不是断言或超时调整，且不改变 green 事实。

### 回归

- `tests/wsl-bridge-runtime.live.e2e.ts`（新 Bridge 代次 + 既有 VPS 32225 夹具；`DSH_TEST_WSL_BRIDGE_TERMINATE=Debian`）：1 文件、**22/22 PASS**、568.90 s、exit 0；JSON SHA-256 `a68e198c4e0b10815120c68d1eb3034392243348859f3e5709a0bee09e8201da`。含双发行版 ACK/工具/SFTP、foreign pin 拒绝、四次切换（含 B）、晚 ACK 复读、三项 Debian scoped terminate 及恢复。live 夹具沿用恢复自上一会话的旧描述符，仅把两发行版 Bridge pin 替换为本轮新代次（fixture SHA-256 `5157d5b017730e3ce35911775b1afe920f7c6a0596051a326473a0a3d7b9a81a`）；32223/32225 夹具未重建，操作者 `.ssh/config` 运行前后均不存在。
- 定向 spec：`tests/wsl-ssh-control.spec.ts tests/windows-openssh-control.spec.ts tests/windows-ssh-initiator.spec.ts` 46 PASS、exit 0（其中新增 8 例覆盖固定 argv、无 `-L/-R/-M/-S`、relay 命令、拒绝路径/能力、身份错配、子进程突断与 close 不确认）。
- `pnpm typecheck`、`pnpm lint`、`pnpm docs:check`、`pnpm build` 均 exit 0；新 `lib/wsl-bridge.js` 无相对 import，外部 specifier 仍只有部署树声明的 `@deepseek-ai/cordis`、`dsh-session-projection`、`dsh-sandbox-policy`、`zod`。

### 范围限制

- 三个安装态探针是隔离 `DSH_HOME` 的真实安装与真实 Host/Connection RPC，但不是桌面 GUI 点击、Electron、独立 Linux 主机、macOS 或 ARM64 证据；C 的每次通道证据独立，未互借。
- C 的「解绑/删除/重绑」由 scoped Connection RPC 驱动并配工具硬断言，不是人工 GUI 操作。
- 观察项保留：B 早期一次 SSH exit 255 与一次 `panel/internal` 仍未复现、未定因；本轮新增的一次 C `sshHelperInstall` 超时同样保留为观察项，三者均未与 C 的转发冲突并案。

### 本机保护式备份/恢复独立核对（2026-12-05）

候选代码为本节上方的 C 修复提交 `76925e2`（工作区在核对期间代码未再改动）；核对使用一次性 scratch 工具直接导入候选 `src/` 的受保护原语，在 `%TEMP%` 下新隔离 NTFS fixture 上做真实 Link/restore，不触碰操作者 `.ssh`，不引用旧计数。命令为 `node --experimental-transform-types .dsh-smoke/verify-backup-restore.mjs`，exit 0，**14/14 用例通过**；输出 `backup-restore.out.txt` 4,561 B、SHA-256 `110546150351411c2a8cdafb68a11830abf51004d67f9ebc189f65eb24fe1963`（脚本 SHA-256 `21aaa593d068f5deaa9478ccf1faee0142dd64499a712ab6700ab7c725a7dfa0`，stderr 仅 ExperimentalWarning）。同候选既有套件 `tests/windows-ssh-config-link.spec.ts` 复跑 12/12 PASS、exit 0，JSON SHA-256 `56c92d471c41b6c09c6a9435754369d212d8822b9e6c524c672d70db2e993482`。

| 对抗事实（真实 NTFS/System32 icacls） | 结果 |
| --- | --- |
| 正常路径：Link 后同目录备份逐字节等于原文件（两边 SHA-256 均 `9f6b1fb3…`），restore 后 config 逐字节等于原文件且备份保留 | PASS（逐字节恢复） |
| 已安装 config 在 Link 后被同字节新文件对象替换 | restore 拒绝 `personal-config-conflict`，字节不变 |
| 已安装 config 被 `icacls /grant *S-1-1-0:(R)` 放宽 | restore 拒绝 `manifest-untrusted`，字节不变 |
| 已安装 config 增加额外硬链接 | restore 拒绝 `manifest-untrusted`，字节不变 |
| 备份文件 DACL 被放宽 | restore 拒绝 `manifest-untrusted`，config 与备份均不变 |
| 备份文件增加额外硬链接 | restore 拒绝 `manifest-untrusted`，config 与备份均不变 |
| 备份字节被替换 | restore 拒绝 `personal-config-conflict`，config 不变 |
| 伪造 receipt 的 `backupDigest` | restore 拒绝 `personal-config-conflict`，config 不变 |
| Link 时用户 config 已有额外硬链接 / DACL 放宽 | Link 拒绝 `manifest-untrusted`，字节不变且不创建备份 |
| 已含置前 Include 时再次 Link | 幂等 no-op，备份仍恰好 1 个 |

- 观察到一处**非拒绝**并如实记录：Link 之后把备份文件替换为**字节完全相同**的新对象，restore 会成功并恢复出记录的原始字节（SHA-256 相同）。原因：receipt 以 `backupDigest` 见证备份字节，而不是以文件身份见证备份对象；内容不同即被拒绝，内容相同则语义上是无操作的恢复，未扩大任何写入授权。该事实按观察项保留，不记为拒绝，也不据此调整实现。
- 范围：隔离 NTFS fixture + 真实 System32 `icacls` + 真实硬链接 + 真实受保护句柄原语；不是操作者配置、不是产品 Connection RPC、不是跨 Host 并发。

### 最终候选 Windows 安全/竞态、原生全量与本地门禁（2026-12-05）

候选 `bcddbe2`（`bcddbe2af346880d6770dd5997d7851b1b8af9fd`；`git archive` tar SHA-256 `b2a22f4cd3e27116ae1f626cf8b715195d4292572b2c5135fe1f03cd35441b72`，NUL 树清单 SHA-256 `ddd55fa0532b50221ee695ecb2c82fffbe7eaf344708cb9ce71ae0c07ef6921b`，955 个受控文件）。

| 面 | 命令与计数 |
| --- | --- |
| Windows 安全/竞态定向矩阵 | `pnpm exec vitest run <25 文件>`：**23 文件通过、2 文件按平台跳过；357 PASS、94 skip、0 FAIL、exit 0**（JSON `windows-security-matrix.json`，SHA-256 `cfc779b73d5c6deff8a0cc8dbcae34c7a9b4413cea9445ece749357b6c4529a3`）。关键格：`windows-remote-multiprocess.e2e.ts` 2/2（跨进程 v1/remote-2 owner 接管与在飞 hello）；`windows-remote-admission.spec.ts` 14/14（当前代次 runtime/epoch 复证）；`windows-ssh-initiator-host.spec.ts` 26 PASS/1 skip；`windows-native.e2e.ts` 39 PASS/2 环境 skip（不同盘符附加根、调用者不拥有的根）；`wsl-ssh-control.spec.ts` 8/8。 |
| 原生 WSL 双发行版探针 | 显式 `DSH_TEST_WSL_INITIATOR_PATHS` 注入后 `tests/windows-ssh-initiator-host.spec.ts` **27/27 PASS**，含真实 `wsl --list` 与双发行版 `--exec` 探针（8.78 s）；JSON SHA-256 `0d4cc74df2ffed995f795083cd55694afa9351890c4130dd76460a62509cf25f`。 |
| 完整本地门禁 | `compat:check`、`lint`、`typecheck`、`build`、`licenses:check`、`docs:check`、`smoke`、`pack:check`、`smoke:packed` 均 exit 0；`smoke` 内 compose 58 PASS、behavior 123 PASS/1 skip、journey 98 PASS；`pack:check` 412 成员完整；`smoke:packed` 122 PASS/1 skip。两处 skip 均为本机 MSIX PowerShell 无法作为 Windows ACL kernel runner（历史环境 skip，如实保留）。 |
| 完整 `pnpm test` | **exit 0；190 文件通过、29 文件跳过；2,997 PASS、677 skip、0 FAIL（3,674 项）**，104.72 s；`full-test-green.log` SHA-256 `ad8fdd55a6172aace8c259e539490ad639d2332e7d96ba7161187e9b36ee842e`。 |
| Debian 原生全量 | 候选归档 955/955 路径、blob SHA-1 与可执行位核对一致（清单 SHA-256 `ddd55fa0…`）；用户态 Node 24.22.3 / pnpm 11.25.0 / Git 2.47.3，bubblewrap 包 SHA-256 复核通过；`pnpm install --frozen-lockfile --network-concurrency=1 --child-concurrency=1`、`pnpm build`、`pnpm test --maxWorkers=1 --no-file-parallelism` 均 exit 0：**194 文件通过/25 skip；3,300 PASS、374 skip、0 FAIL（3,674 项），394.67 s**（`native-vitest.json` SHA-256 `8cf0e6ee06d9b38171d4622d8cc3ad8304d779f14a60fccdc1adddb42c4597fe`，`runner.log` SHA-256 `a852cd647248fa17b080c42850b664a05c15081f621aa5e2a872bbeb51eb582c`）。历史干净基线 `24bb8f3` 的 3,292 PASS/364 skip 只作集合差异参考，不作为同一分母。 |

- 环境事实（如实记录，不改断言）：本机 `bash` 默认解析到 `%SystemRoot%\System32\bash.exe`（WSL），使依赖 Git Bash 的 `tests/workflows.spec.ts` 把本地 file remote 当作 scp 语法；把 `%ProgramFiles%\Git\bin` 置于 PATH 前即通过。另一轮把测试 fixture 放在工作区 `.dsh-smoke` 时，本会话的 DSH 文件沙箱导致 `ReplaceFileW EIO (Win32 1175)`（`tool-access` 等 3 例）；把 `DSH_TEST_FIXTURE_PARENT` 指到工作区外且不在临时写授权内的 `<user-home>\dsh-w5-fixtures` 后，同 5 文件隔离 5/5 通过、随后完整套件 exit 0。首轮未修正环境的 `pnpm test` 记 **FAIL（5 例，均为上述两类环境因素）**，未改动任何断言/超时/跳过规则；完整绿跑是同一代码在修正环境后的顺序复跑。
- 保留 NOT_RUN：macOS、ARM64、Electron B/C、独立 installed OS 进程、GUI 人工 i18n 审查；`windows-native.e2e.ts` 的两个盘符/所有权用例与本机 MSIX ACL runner skip 不记为通过。

### Hosted CI 第一轮与支持矩阵门槛修复（2026-12-05）

- 推送 `78acc18` 后以 `gh workflow run ci.yml --ref feat/windows-ssh-initiator` 触发 [run 47485672630](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/47485672630)。结论 **failure**：`releases` 成功，Ubuntu 与 macOS 全部组成功；**6 个 Windows verify 组失败**（Node 22.19 的 groups 1–5 与 1 个 Node 24.9 组），每组恰好 1 个断言失败，均为 `tests/windows-ssh-initiator-host.spec.ts > Windows effective SSH initiator > reconciles the tools and endpoint verifier after the Windows personal generation moves`：`expected [] to deeply equal [ 'remote_bash', 'remote_copy' ]`；`gate` 因 `verify=failure` 失败。
- 归因：远端工具行只在 SSH capability gate 存在时挂载，而 gate 的发布下限是 `SUPPORTED_SSH_RELEASES` 的 `0.2.2-rc.1`；失败组覆盖 0.1.7-*、0.2.0-*、0.2.1-* 等低于下限的受支持 DSH 版本，该用例于 `7c16452` 新增时漏了发布门槛，属测试适用性缺陷而非产品回归；同一断言在 0.2.2-rc.1–0.2.3-alpha.3 的组中通过。
- 修复：仅给该用例加 `it.skipIf(!supportsSsh)`，`supportsSsh` 以仓库既有的 `readInstalledVersion('@deepseek-ai/dsh')` 与 `SUPPORTED_SSH_RELEASES` 判定（与 `tests/helper-entry-integrity.spec.ts` 同口径）；未改断言、超时或产品行为，SSH 能力存在的每个受支持发行版上该用例仍然执行。修复提交后重新派发 hosted CI，结果在最终收口记录。

### 最终收口（2026-12-05）

- **Hosted CI 闭环**：修复前的 [run 47485672630](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/47485672630) 在 6 个 Windows verify 组各失败 1 例（归因与修复见上一节）；修复提交 `cfe9a80` 推送后重派发 [run 47491668283](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/47491668283)，结论 **success**：**34/34 jobs 成功（含 `gate`）**，0 个非成功作业，headSha `cfe9a8075afcae72af577f3b336682270326995d`；run 证据 JSON SHA-256 `4c655b688a756a5d5b2fba77d3644bc3fb871701a96da14462e4f9ab6a600850`。
- **W5 三项真实门槛的证据落点**（只指路、不复制）：① 三通道安装态（B、C Ubuntu、C Debian 各自独立 accepted：18 个 RPC 方法、工具字节级往返、解绑/删除/重绑）与 C live 回归，见「W5 阶段 4 收尾：C 私有 Helper I/O 与安装态验收」；② 密码 sshd 与远端最小编辑 7/7（前文历史节）与本机保护式备份/恢复 14/14，见「本机保护式备份/恢复独立核对」；③ Windows 安全/竞态矩阵 357 PASS、本地全门禁 exit 0、`pnpm test` 2,997 PASS、Debian 原生全量 3,300 PASS，见「最终候选 Windows 安全/竞态、原生全量与本地门禁」。
- **阶段判定**：本节只记录证据完备性与 CI 闭环；W5 各阶段是否 PASS 属维护者评审职权（计划规则：未通过项目不标 PASS）。维护者已于 2026-12-06 判定 **W4 PASS、W5 PASS**（见文末“最终判定”）；本账本不以测试环境变量或默认回退打开任何发布能力，NOT_RUN 矩阵仍保留。
- **遗留声明**（详见各节，此处只列名目）：macOS、ARM64、Electron B/C、独立 installed OS 进程、GUI 人工 i18n 审查仍 **NOT_RUN**；B 的一次 SSH exit 255、一次 `panel/internal` 与 C 的一次 `sshHelperInstall` 超时均**未复现、未定因、未并案**；保护式备份/恢复有一处按设计记录的非拒绝语义（字节相同的备份对象替换仍可恢复，receipt 以字节而非对象身份见证备份）。
- **评审交付**：分支 `feat/windows-ssh-initiator` 以 Draft PR 提交维护者评审。
- **Draft PR**：[#88](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/pull/88)（base `main`，head `feat/windows-ssh-initiator`，创建时 head `7b03b8e`；保持 Draft，未请求 reviewer、未 ready-for-review、未合并；生产 capability 保持 fail-closed）。

### Codex 评审修复：WSL Bridge 已完成进程的槽位释放（2026-12-05）

- **评审发现**（PR #88 的 P2 评论，指向 `src/remote/initiator/wsl-bridge-runtime.ts` 的 30 秒保留逻辑）：`WslBridgeServer` 用 `this.processes.size` 判定 `MAX_PROCESSES`，而 Host 在输出收集与退出确认之后仍把令牌保留 30 秒；32 条短命令在 30 秒内完成后，第 33 条即使在没有任何远端进程运行时也会以 `too many active processes` 被拒绝——并发上限因此变成吞吐上限。
- **复现与修复**：以真实 `serveWslBridge` 加合成 manager 顺序执行 33 条已完成命令，修复前第 33 条被拒绝，修复后 33/33 接受；同时 32 个仍在运行的进程仍拒绝第 33 个。服务端只把未退出的进程计入并发预算（`activeProcesses()`），已退出条目保留到 `process.dispose` 以供退出确认，并以 `MAX_RETAINED_PROCESSES = MAX_PROCESSES × 4` 有界驱逐；`process.dispose` 对未知令牌幂等。运行时在输出快照收集与退出确认都应答后立即发送 `process.dispose`，30 秒仅作为调用方从不请求确认时的兜底；已释放令牌的后续确认返回已记录结果（同一轮的取消仍返回 false）。容量拒绝使用稳定错误码 `too-many-active-processes`。
- **回归**：`tests/wsl-bridge-runtime.spec.ts` 新增 3 条用例（已完成进程不占并发预算、确认后释放令牌、在线并发上限仍生效）；该文件 **55/55 通过**；`windows-ssh-initiator-host`、`windows-remote-admission`、`wsl-deployment` 与 `remote-exec`（本平台跳过）合计 **50 通过 / 40 跳过 / 0 失败**；`typecheck`、`lint` 与 `docs:check` exit 0。完整 `pnpm test` 在本机复跑为 2,997 通过 / 677 跳过 / 3 失败；已辨识的失败属本 PR 已记录的本机环境类（工作区 `.dsh-smoke` 夹具触发 `ReplaceFileW EIO 1175`），未改断言、超时与跳过规则；修正环境后的完整绿跑以 hosted CI 为准。


## 发布（2026-12-05）

PR [#88](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/pull/88) 已由维护者合入 （squash 提交 ），并随  以实验性预发布交付：能力默认关闭、必须在设置中显式选择后端，B/C 各自独立准入且不自动回退，远端目标仍只支持 Linux/macOS。本报告此前记录的阶段事实与 NOT_RUN 清单不因发版改变；2026-12-06 维护者评审将 **W4/W5 判定为 PASS**（见文末“最终判定”），Electron、macOS/ARM64 与独立 installed OS 进程等矩阵仍为 NOT_RUN。


## 最终判定（2026-12-06，维护者评审）

W4 与 W5 判定为 **PASS**。依据是[最终收口](#最终收口2026-12-05)记录的证据完备性与 CI 闭环：三通道安装态验收（B、C Ubuntu、C Debian 各自独立 accepted：18 个 RPC 方法、工具字节级往返、解绑/删除/重绑）与 C live 回归；本机保护式备份/恢复 14/14；Windows 安全/竞态矩阵 357 PASS；`pnpm test` 2,997 PASS；Debian 原生全量 3,300 PASS；hosted CI 34/34 成功。

历史小节中的“仍 BLOCKED”是各自日期的阶段事实，不回溯改写。保留的 NOT_RUN 矩阵为 Electron B/C、macOS、ARM64、独立 installed OS 进程与 GUI 人工 i18n 审查；它们不改变 W4/W5 的阶段判定，仍作为发布矩阵的残余项管理。
