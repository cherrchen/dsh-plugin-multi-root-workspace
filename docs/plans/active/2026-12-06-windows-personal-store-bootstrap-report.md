# Windows Personal Store 首次初始化与兼容性修复：实施与验证报告

> 分支 `fix/windows-personal`，基线 `main@0f32f5d1f75c7e164c661f56aeac6fbae1b0c9ae`（`v0.1.26-beta.1`）。本报告只记录实际执行过的证据；未执行项明确标注 `NOT_RUN` / `BLOCKED`，不以 Mock 或预置夹具冒充真实验收。已合入 `main`（PR [#89](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/pull/89)，`f3730088`），随 `v0.1.26-beta.2` 发版。

## 1. 结论

**PASS WITH LIMITATIONS。**

- 已修复：普通 Windows DSH 安装（共享 `storages` 为上游创建的普通继承 ACL）下，个人 SSH 存储的首次读取、首次发起端选择/保存、重启恢复与受保护目录初始化均可通过真实产品入口完成；共享 `storages` 的 ACL 未被插件修改。
- 已修复：旧 Windows 默认位置的受信任存储可一次性迁移；不可信/损坏的旧存储 fail-closed 并给稳定诊断，不自动采用、不删除旧数据；显式自定义路径不被默认初始化/迁移覆盖。
- 已改进：底层 Windows 安全原语与存储失败不再被统一折叠为无法定位的通用提示；新增 path-free 的 `diagnostic` 稳定分类、8 语言 UI 文案与结构化 Host 日志，对外错误码保持兼容。
- 限制（不阻塞本 Bugfix 的核心目标，但未构成完整产品验收）：浏览器点击级 UI、真实 SSH Server 连接管理与托管凭据 Link、WSL Bridge pin/生产准入、独立 Linux/macOS 原生回归、跨 OS 进程的多 Host 并发、非 NTFS 卷不在本会话执行；`~/.ssh` 的 managed Link 父目录保护合同未改变，普通 profile 的继承 ACL `.ssh` 仍按既有 fail-closed 行为诊断。WSL guest 侧个人 Link 在默认路径迁移后需要用户按文档在 guest 内重置一次。

## 2. 实际根因与完整触发链路

1. 上游 `@deepseek-ai/dsh-storage-json` 在首次 Host boot 时执行 `mkdir(root, { recursive: true, mode: 0o700 })` 创建 `$DSH_HOME/storages`（`dsh-base/cordis.patch.yml` 的 `root: !!js dshHomePath('storages')`）。Windows 忽略 POSIX mode，目录得到继承自 `%USERPROFILE%\.dsh` 的普通 DACL：`SYSTEM`、`BUILTIN\Administrators`、当前用户三条 ACE 均带 `(I)`，DACL 不是 protected DACL。插件自己的 Registry lease 也会先 `mkdir` 同一目录。
2. 修复前 `cordis.patch.yml` 的 Windows 默认 `remoteEnvironments.personalPath = $DSH_HOME/storages/multi_root_workspace.remote-personal.json`，其直接父目录正是 `storages`。
3. `loadWindowsInitiatorSelection()` → `openWindowsPersonalFiles(path)` → `openWindowsFileDirectory(parent, { requirePrivate: true })` → `assertPrivate(parent)` 要求 owner=当前用户、`SE_DACL_PRESENT|SE_DACL_PROTECTED`、无非继承 ACE、非受信 SID 拒绝。共享 `storages` 永远不满足 → `manifest-untrusted`。
4. `resolveWindowsInitiator` 把它映射为固定理由 `the Windows SSH initiator selection is not inside a protected personal store`，平面发布 `platform-deferred/manifest-untrusted`；Settings 投影同时给出 `selectionError.code=manifest-untrusted`，即用户看到的「远端配置文件路径或权限不可信。」。
5. 首次保存同样失败：`createParent` 只创建“缺失”的直接父目录，父目录已存在但不私有则拒绝（不 adopt、不 repair）。因此首次选择 CAS、连接保存、凭据/绑定管理都在同一个入口失败。
6. 同一判定还吞掉了“目录不存在”与“目录存在但不可信”的区别，使全新安装没有任何可用的初始化路径——不仅报错，而且读写都没有出路。

## 3. 原始故障真实复现证据（RED，修复前）

在真实 Windows 11 x64 NTFS 机器、普通用户令牌（当前用户，Medium 完整性，无管理员）上，用 `node --experimental-transform-types` 直接调用修复前源码、只读真实 `$DSH_HOME`：

```text
REAL DSH_HOME        = C:\Users\chenj\.dsh
REAL storages exists = true
REAL old default     = C:\Users\chenj\.dsh\storages\multi_root_workspace.remote-personal.json
REAL old default load: REFUSED code=manifest-untrusted message=the Windows personal store requires a protected local NTFS directory
REAL resolveWindowsInitiator = {"state":"refused","code":"manifest-untrusted","reason":"the Windows SSH initiator selection is not inside a protected personal store"}

simulated fresh DSH home (ordinary inherited storages):
sim new load: REFUSED code=manifest-untrusted message=the Windows personal store requires a protected local NTFS directory
```

`icacls %USERPROFILE%\.dsh\storages` 修复前/后都只有继承 ACE：

```text
NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)
BUILTIN\Administrators:(I)(OI)(CI)(F)
<current user>:(I)(OI)(CI)(F)
```

修复后同一真实路径的读取返回 `unset`（见 §8 产品旅程）；仓库内 `tests/windows-personal-store-first-start.spec.ts` 的首个用例在修复前会以 `manifest-untrusted` 失败（该用例只使用修复前已存在的读 API），现为 GREEN。

## 4. 既有测试未发现问题的具体原因

- 所有 Windows personal/host/admission/凭据用例都先用 `savePersonalConfig` 或 `saveWindowsInitiatorSelection` 在临时目录的 `private/` 子目录里预建受保护父目录（例如 `tests/windows-ssh-initiator-host.spec.ts` 的 `personal()`、`tests/windows-remote-admission.spec.ts`、`tests/command.spec.ts` 的 Windows CAS 用例），从未使用“上游普通继承 ACL `storages` + 默认路径”的首次启动形状。
- 产品探针 `scripts/probe-windows-product-journeys.mjs` 覆写 `personalPath/credentialRoot` 并在首次 boot 前 `seedPersonal()`；`scripts/probe-windows-connection-rpc.mjs` 同样覆写路径并显式预建 owner-private 父目录，因此任何存储修复都无法被它证伪。
- `tests/patch.spec.ts` 只做默认路径的字符串断言；`tests/remote-manifest.spec.ts` 把“缺失受保护目录”断言为 `manifest-untrusted`（本次改为“缺失=空/未选择”的合同，并更新该断言）。
- 既有 ACL 用例断言的是“普通目录被拒绝”（安全不变量），缺少“普通共享目录内的缺失子目录应被安全创建”的正向首次初始化用例。
- 因此该缺陷在既有 Windows 矩阵中不可见；本修复补上了真实首次启动形状的回归与真实产品探针。

## 5. 修复前后：存储布局、初始化流程与安全合同对比

| 维度 | 修复前 | 修复后 |
| --- | --- | --- |
| Windows 默认 personalPath | `$DSH_HOME/storages/multi_root_workspace.remote-personal.json` | `$DSH_HOME/storages/multi_root_workspace.remote/personal.json` |
| 直接父目录 | 上游共享 `storages`（继承 ACL，受保护检查永不通过） | 插件首次写入时创建的所有者保护目录 |
| 派生文件 | 绑定/发起端 sidecar、锁都在 `storages` 根 | 都在 `multi_root_workspace.remote/` 内（`personal.json.bindings.json`、`personal.json.initiator.json`、两个内核租约名） |
| 共享 `storages` ACL | 未修改（但导致功能不可用） | 未修改（AC-14；真实产品探针断言字节不变） |
| credentialRoot | `$DSH_HOME/storages/multi_root_workspace.ssh` | 不变（它本来就是插件私有子目录） |
| 首次读取（目录缺失） | `manifest-untrusted` + 通用提示 | 空配置 / 未选择状态；不创建目录 |
| 首次写入 | `manifest-untrusted`（父目录已存在但不私有） | 在已存在父目录内以 kernel 保护 DACL 创建私有目录；幂等、并发容忍 `EEXIST` |
| 已存在但不可信 | 统一 `manifest-untrusted` | 仍 fail-closed，附稳定 `diagnostic` 与恢复建议；绝不 adopt/repair/replace/delete |
| 旧默认位置存在 | 无法读取/无法迁移 | 受信任时一次性迁移；不可信/损坏时 `migration-required`，旧文件不动 |
| 自定义 personalPath | 按原样使用 | 按原样使用；默认初始化与迁移绝不触碰（AC-16） |
| 保护合同 | owner-only protected DACL、无继承/非受信 ACE、非 reparse、本地固定 NTFS、句柄相对写入/CAS/内核租约 | **不变**；仅把“哪个目录是个人存储父目录”从共享目录改为插件自有目录 |
| 威胁模型 | 个人模式不承诺同用户隔离（ADR-0049） | 不变；不新增 Broker/Service/权限代理，不扩大权限 |

## 6. 兼容与迁移策略

- 迁移源仅由 `remoteEnvironments.legacyPersonalPath` 声明；默认组合声明旧 Windows 默认位置。POSIX 上两值相同（或迁移不运行），POSIX 存储合同完全不变。
- 触发点：SSH 开关打开后的 Windows 刷新（`refreshWindowsPersonal`），以及 Settings `status` / `sshInitiatorSelect`（即使开关未打开，投影前也执行）。仅当目标恰为同一 DSH Home 派生的新默认路径、且新 `personal.json` 尚不存在时才迁移；显式自定义路径永不迁移。
- 旧存储必须通过既有受保护读取（owner/DACL/无 reparse/非多链接）与 schema 校验。迁移在目标 store 的同一跨 Host `management.lock` 内核租约内串行：先复制绑定 sidecar，再复制发起端 sidecar，最后写 `personal.json` 作为提交点；no-replace + 相同内容幂等。中断可重跑；已提交的新状态永不覆盖；旧文件不删除（个人配置不含密钥字节）。
- 凭据根、生成的 `ssh_config`、`known_hosts` 与用户 `~/.ssh/config` Include 全部保持原路径，不需要重新生成或重新登记；remote grant/manifest/binding 摘要与 Registry 数据与 personalPath 无关，保持有效。
- **WSL guest 限制**：guest 侧个人 Link 标识为 `sha256([primaryKey(personalPath), primaryKey(credentialRoot)])`，默认路径迁移后旧标识不再匹配。已建立过 WSL 个人 Link 的用户需在所选发行版内删除 `~/.ssh/.dsh-personal/ssh_config` 后重新 Link；Host 不放宽 guest 一致性检查（避免多个 Windows store 共用同一发行版时互相覆盖）。恢复步骤见[故障排查](../../troubleshooting/windows-personal-store-untrusted.md)。
- 明确未做：不迁移/不接管 `$DSH_HOME/storages` ACL；不自动删除旧数据；不为不可信旧存储做隐式采用；不改 `~/.ssh` 现有保护合同；不改 POSIX 布局。

## 7. 生产代码与文档变更

生产代码（分支 `fix/windows-personal`，逐项已通过 typecheck/lint/测试）：

- `src/compat/windows-private-file-security.ts`：稳定拒绝原因（owner/DACL 缺失/继承/非受信 ACE/owner grant/native）。
- `src/compat/windows-file-io.ts`：`windowsFileAccessReason` 分类；平台/文件系统/path guard/reparse/native 失败打标；不改变既有句柄语义。
- `src/remote/personal/windows-config-file.ts`：`openWindowsPersonalFilesIfPresent`（缺失目录=absent，不创建）；`diagnostic` 安全文案；保留原有受保护句柄读写/CAS/原子发布。
- `src/remote/personal/windows-store-diagnostics.ts`（新增）：diagnostic 词表与固定文案的唯一来源（token、短原因、投影用长原因）。
- `src/remote/personal/windows-management-lock.ts` 的四个写入口（凭据/绑定/环境管理、`sshConfigLink` 两个写事务）改为允许首次写安全创建缺失 store 目录；读入口保持不创建。
- `src/remote/personal/config.ts`：Windows 读快照在目录缺失时返回空配置；POSIX 路径不变。
- `src/remote/personal/windows-initiator-selection.ts`：缺失目录=revision 0/未选择。
- `src/remote/personal/windows-store-migration.ts`（新增）：默认路径限定的幂等迁移、受保护读取、management lock、提交点顺序、中断重跑、诊断；迁移前重读校验防并发漂移；目标端已存在更新的 bindings/initiator sidecar 时保留新状态（只把个人配置作为提交点）。
- `src/remote/personal/windows-management-config.ts`、`src/remote/initiator/settings.ts`、`src/remote/initiator/windows-selection.ts`：diagnostic 传播与固定原因；Settings CAS 前迁移。
- `src/remote/plane.ts`、`src/registry.ts`、`src/command.ts`：Windows 刷新/投影前迁移；`migration-required`/`migration-failed` 状态与结构化 Host 日志（仅 code/diagnostic）。
- `src/remote/manifest.ts`：`ManifestError.diagnostic`（可选，path-free）。
- `src/remote/contract.ts`、`src/remote/personal-contract.ts`、`src/remote/panel-contract.ts`：status/selectionError 可选 `diagnostic`（strict schema 同步）。
- `src/client/ssh-panel.tsx`、8 个 locale 字典：诊断原因与恢复建议渲染（新增 `ssh.storeDiagnostic.*` 与 `error.migration-*`）。
- `cordis.patch.yml`：Windows 条件默认路径 + `legacyPersonalPath`（POSIX 默认不变）。
- `scripts/probe-windows-personal-first-start.mjs`（新增）：真实产品首次启动探针（B 与 WSL lane）。

### 7.1 独立评审与修复

一个独立只读评审（完整 diff + 安全合同审查）未发现 Critical/High 缺陷，提出 1 个 Medium 与若干 Low，均已处理：

- **Medium（已修）**：管理事务写入口（`mutateWindowsLocalCredentials`、`commitWindowsPersonalConfig`、`sshConfigLink` 两个写事务）以 `createParent=false` 打开 management lease，在 store 目录缺失时仍会 `manifest-untrusted`，与“首次写创建私有目录”的合同不符。已改为写入口允许安全创建（读入口保持不创建），并新增“管理事务首次写 bootstrap”回归用例。
- **Low-Medium（已修）**：中断迁移时目标 store 已有不同字节的 sidecar 会让迁移永久失败。现改为目标端已存在的 sidecar（更新的新状态）优先、不被旧副本覆盖；个人配置文件仍是唯一提交点与严格 no-replace 校验。
- **Low（已修）**：Host 日志把非 store 的运行时解析状态也记录成 “personal store refused”。现在只记录 `manifest-untrusted` / `migration-required` / `migration-failed`。
- **Low（已修）**：Settings 投影在 team/hardened 托管模式也会执行 personal store 迁移；现在只在 personal 模式执行（开关关闭时仍按文档执行迁移）。
- **Low（已修）**：diagnostic 词表分散且 UI 文案映射把文件完整性/原生校验失败混同为其它原因；现在 `windows-store-diagnostics.ts` 是唯一词表来源，并新增 `untrustedFile`/`nativeFailed` 两条独立 8 语言文案。
- **Low（部分修）**：迁移模块硬编码默认布局；现集中为 `WINDOWS_DEFAULT_PERSONAL_STORE_SUFFIX` 单一常量并注明必须与 `cordis.patch.yml` 同步。`ManifestError.diagnostic` 仍为跨层 string（remote 不能依赖 personal 词表），由 personal 层写入口保证取值。
- **后续评审（Codex，P2，已修）**：中断迁移若在复制 bindings sidecar 后、提交 config 前停止，而旧 Host 又更新了 legacy bindings，原实现会把旧目标 sidecar 视为权威并提交新 config，静默丢失绑定变更。现在按 sidecar 修订号核对：目标 sidecar 较旧/同修订但字节不同 → 用已校验的 legacy 快照原子替换；目标 sidecar 修订更高或不可解析 → 拒绝迁移（`migration-failed` + `store-file-untrusted`），不提交 config、不改写目标 sidecar、不删除旧文件。新增两个回归用例覆盖“落后 sidecar 对账”和“更新 sidecar 拒绝”。
- **第二轮 Codex 评审（P2）**：旧 Host 可以在快照复核后、新配置提交前保存。迁移现按 [ADR-0056](../../decisions/ADR-0056-windows-ssh-initiator.md) 持有旧存储的两层写入租约直至提交。新增两个 Windows 回归用例，分别覆盖管理租约和配置 CAS 租约被占用时的拒绝，以及竞争结束后迁移最新配置。

测试：

- 新增 `tests/windows-personal-store-first-start.spec.ts`（17 用例）：真实 NTFS/ACL/内核租约；覆盖首次读空状态、首次写创建保护目录、管理事务首次写 bootstrap、共享 ACL 不变、普通目录/放宽 ACL/junction 拒绝、受信旧存储迁移/幂等/中断恢复/并发、中断迁移时新 sidecar 优先、旧 bindings sidecar 对账/更新 sidecar 拒绝、不可信旧存储 `migration-required`、自定义路径不迁移、迁移先于 Settings 发起端 CAS。
- 更新受布局/文案/状态语义影响的既有断言：`tests/patch.spec.ts`、`tests/remote-manifest.spec.ts`、`tests/windows-ssh-personal-config.spec.ts`、`tests/windows-ssh-initiator-selection.spec.ts`、`tests/client-ssh-panel.spec.tsx`、`tests/windows-ssh-credentials.spec.ts`。未放宽任何安全拒绝，仅更新路径/文案/“缺失=未选择”的新合同。

文档：

- `docs/decisions/ADR-0056-windows-ssh-initiator.md`：新增“Windows 个人 SSH 存储首次初始化修订（2026-12-06）”。
- `docs/decisions/ADR-0049-ssh-custody-modes.md`：个人配置文件路径按平台说明。
- `docs/reference/ssh-remote-environments.md`：Windows 个人存储布局、首次初始化、迁移、诊断 token、WSL guest 限制。
- `docs/troubleshooting/windows-personal-store-untrusted.md`（新增）+ 中英文 README 索引。
- 本计划与报告。

## 8. 真实 Windows 产品验证证据

环境：Windows 11 x64 NTFS，普通用户令牌（Medium，无管理员）；DSH 运行时 `0.2.3-alpha.3`（仓库 devDependency CLI/runtime 一致）；插件 `0.1.26-beta.1` 由真实 `dsh plugin add` 安装到隔离 `DSH_HOME`；四个 SSH peer 包按同一 runtime 精确版本安装。探针不预建 `$DSH_HOME/storages`、不覆写 `personalPath/credentialRoot`（B lane），使用真实 Host 与真实认证 HTTP Settings 通道；每个 lane 含两次独立 Host boot。

**Windows OpenSSH lane（默认路径、零预建）**：

```text
PASS isolated-home       {"home":"C:\...\dsh-firststart-*\home"}
PASS profile-install     {"plugin":"0.1.26-beta.1","runtime":"0.2.3-alpha.3","sshPeers":4}
PASS host-boot           {"port":<ephemeral>,"storagesInherited":true}
PASS http-authentication {"authenticated":true}
PASS first-read-unset    {"state":"platform-deferred","code":"windows-initiator-unset","revision":0,"selection":null,"selectionError":null}
PASS first-select        {"revision":1,"selection":{"kind":"windows-openssh"},"selectionError":null,"code":"windows-initiator-runtime-wired"}
PASS protected-store-created {"pluginDir":"...\storages\multi_root_workspace.remote"}
PASS protected-store-read    {"revision":1}
PASS restart             {"revision":1,"selection":{"kind":"windows-openssh"},"code":"windows-initiator-runtime-wired"}
```

同时断言：真实 Host boot 后 `storages` 的 `icacls` 输出含继承标记（普通 ACL）；首次选择前后与重启前后 ACL **完全相同**；插件 store 在共享 `storages` 内创建且通过 `requirePrivate` 证明；未认证 Settings 请求为 401。

**WSL lane（Ubuntu，真实 WSL runtime 预检）**：

```text
PASS isolated-home / profile-install / host-boot / http-authentication
PASS first-read-unset    {"code":"windows-initiator-unset","revision":0,"selection":null,"selectionError":null}
PASS first-select        {"revision":1,"selection":{"kind":"wsl","distribution":"Ubuntu"},"code":"windows-initiator-runtime-unavailable"}
PASS protected-store-created / protected-store-read
PASS restart             {"revision":1,"selection":{"kind":"wsl","distribution":"Ubuntu"},"code":"windows-initiator-runtime-unavailable"}
```

说明：`windows-initiator-runtime-unavailable` 是“无受信 Bridge pin/部署 ACK 时不得发布运行时”的既有独立准入语义，**不是**本次存储错误；选择已成功持久化并经真实 WSL runtime 探针解析为有效身份。本项不声称 Bridge 部署、远端准入或工具可用。

证据文件：系统临时目录下的 `dsh-firststart-evidence*.json`（可用 `DSH_FIRSTSTART_EVIDENCE` 指定），不进入工作树。命令：

```powershell
node --experimental-transform-types scripts/probe-windows-personal-first-start.mjs
$env:DSH_FIRSTSTART_LANE='Ubuntu'; $env:DSH_FIRSTSTART_WSL_NODE='/var/tmp/mrw-wsl/node-v24.22.3-linux-x64/bin/node'
node --experimental-transform-types scripts/probe-windows-personal-first-start.mjs
```

## 9. AC-01～AC-20 逐项结果

| ID | 场景 | 结果 | 证据 / 限制 |
| --- | --- | --- | --- |
| AC-01 | 全新 Windows DSH + 普通继承 ACL 共享 storages | **PASS** | 新回归用例；真实产品 B lane：Host 创建的 `storages` 为继承 ACL，首次选择创建受保护 store；另覆盖“管理事务首次写”与“首次保存连接”均能在缺失 store 时安全创建 |
| AC-02 | 启用 SSH 但未选择发起端 | **PASS** | B/WSL lane `first-read-unset`（`windows-initiator-unset`，无 selectionError）；单元视图用例 |
| AC-03 | 首次选择 Windows Native OpenSSH | **PASS** | B lane 保存 revision1 + 有效身份 + `windows-initiator-runtime-wired`；单元/主机测试。仅含选择与后端解析，不声称远端准入/工具 |
| AC-04 | 首次选择受支持 WSL 发行版 | **PASS（有限）** | WSL lane 保存 + 真实 `wsl.exe` runtime 探针解析身份 + 重启恢复；无 Bridge pin/部署 ACK，状态 `runtime-unavailable` 属既有独立准入合同；Bridge/工具 NOT_RUN |
| AC-05 | 重启 DSH Host 恢复 | **PASS** | 两条 lane 的第二次 Host boot 恢复 revision1/selection，无 storage 错误 |
| AC-06 | Windows OpenSSH 与 WSL 切换/代次退役 | **PARTIAL** | 既有 `windows-ssh-initiator-host`（27 通过/1 跳过）与 `windows-remote-admission`（14 通过）合同/代次测试全量通过；真实 B↔C live 切换与 Bridge ACK 未在本会话执行（NOT_RUN） |
| AC-07 | 多 Host 并发首次初始化 | **PASS（进程内并发）/ LIMIT** | 4 路并发迁移用例：无丢失/覆盖、恰一次迁移；真实 Windows remote-2 跨进程 e2e 2/2 通过，但非“首次初始化迁移”专项；跨 OS 进程的并发迁移本身未在本会话重跑 |
| AC-08 | 初始化中断后重启 | **PASS** | 单元：仅 bindings 已复制时重跑补写 config；幂等 |
| AC-09 | 旧版本有效 Windows Personal Store | **PASS** | 受信旧存储迁移/幂等/新状态优先/旧字节不变；普通安装中旧存储无法在修复前产生，故为构造的受保护旧存储 |
| AC-10 | 旧配置不可信权限 | **PASS** | 旧文件在普通 `storages` 中 → `migration-required` + `store-parent-not-private`；不创建新 store、不删除/改写旧文件 |
| AC-11 | 私有存储 ACL 被异常修改 | **PASS** | 放宽目录 ACL → `manifest-untrusted` + `store-untrusted-ace`，拒绝服务；文件级既有用例保持 |
| AC-12 | Junction/Reparse/非法路径/非支持文件系统 | **PASS（reparse/非法路径）/ NOT_RUN（非 NTFS）** | junction → `store-reparse-point`、非法路径/越界名 → `store-invalid-path`、非本地固定卷路径 → `store-unsupported-filesystem`（分类代码路径）；测试机仅有 NTFS 固定卷，非 NTFS 分支未实测 |
| AC-13 | 普通用户无管理员 | **PASS** | 产品探针在普通 Medium 用户令牌下运行（非提权）；未要求 `icacls`/管理员 |
| AC-14 | 共享 storages ACL 不被修改 | **PASS** | 单元用例 + 真实产品探针前后 `icacls` 逐字节相同 |
| AC-15 | Linux/macOS SSH 发起端无回归 | **PARTIAL** | POSIX 代码路径/默认布局未改；全量 Windows 测试套件（含大量 POSIX 分支用例）通过；独立 Linux/macOS 原生运行 NOT_RUN（本会话无该主机） |
| AC-16 | 显式自定义 Personal Store 路径 | **PASS** | 自定义路径下 prepare 不迁移、不创建；显式路径读为未选择；不覆盖用户配置 |
| AC-17 | 不支持/缺失 Windows Native Runtime | **PASS（分类）/ LIMIT** | `store-native-unavailable`/`store-native-failed` 分类与 UI 文案已接；未在本机人为破坏 koffi 做端到端负例（既有 koffi 解析测试通过） |
| AC-18 | 迁移中断及重复执行 | **PASS** | 中断恢复、幂等、已提交状态不被覆盖；目标端更新的 initiator sidecar 优先；bindings sidecar 按修订号对账（落后则替换、更新则拒绝），旧文件保留 |
| AC-19 | 真实 DSH Host 与 UI 首次启用/选择/连接管理 | **PARTIAL** | 真实 Host + 真实认证 HTTP Settings 通道覆盖首次启用/选择/重启；浏览器点击未驱动；连接管理需真实 SSH fixture，托管凭据 Link 还受 `~/.ssh` 既有保护合同限制 → NOT_RUN |
| AC-20 | 错误诊断与国际化 | **PASS** | 稳定 diagnostic + 8 语言字典（locale parity 通过）+ UI 渲染用例；错误文案固定、无路径/SID/密钥；Host 日志只记 code/diagnostic |

## 10. 实际测试命令、通过与跳过数量

命令均为 `node node_modules/vitest/vitest.mjs run [files]`（Windows x64，仓库 devDependency 运行树，普通用户令牌；外层 Agent 执行沙箱会拒绝子进程/命名管道，因此测试与产品探针以一次性 `danger-full-access` 执行，仅用于测试/探针，不是产品运行条件）：

| 批次 | 文件 | 用例 |
| --- | --- | --- |
| 全量套件（最终定稿） | 220：190 通过 / 29 跳过 / 1 失败 | 3698：**3020 通过 / 677 跳过 / 1 失败**，exit 1 |
| `tests/windows-personal-store-first-start.spec.ts` | 1 通过 | 17 通过 |
| 新增/受影响定向批次（多轮） | 全部通过 | 187、264、77、102、177 等（见下） |

- 全量套件唯一失败：`tests/workflows.spec.ts > release workflow gating > restores the annotated tag object that checkout points at the commit`，失败形态为临时目录 `EPERM` 清理（首跑）与网络 `Connection closed ... port 22`（隔离复跑）。**同一测试在 pristine baseline worktree（`main@0f32f5d`）隔离复跑同样失败（32 通过 / 1 失败）**，与本变更无关，属本机网络/临时目录环境限制；不计为本修复回归。
- 关键套件在最终全量中的结果：`windows-ssh-initiator-host` 27 通过/1 跳过、`windows-remote-admission` 14 通过、`client-ssh-panel` 77 通过、`command` 83（3 跳过）、`locale-parity` 11 通过、`windows-personal-store-first-start` 15 通过、`windows-ssh-personal-config` 6 通过、`windows-remote-multiprocess.e2e` 2 通过、`windows-native.e2e` 41（2 跳过，真实 deny runner）。
- 真实产品探针：Windows OpenSSH lane 9/9 PASS；WSL Ubuntu lane 9/9 PASS（各含两次独立 Host boot）。

## 11. 最终质量门禁与工作树

最终完整门禁链（同一次执行，日志在系统临时目录）：

| 门禁 | 结果 |
| --- | --- |
| `pnpm lint` | exit 0；0 errors，2 个既有 `require-yield` warning（`src/client/files-tree/*`，非本变更文件） |
| `pnpm typecheck` | exit 0（host + client + build-auto-review） |
| `pnpm compat:check` | exit 0；allowlist/peerDependencies/dev pin/installed tree 一致，28 release + SSH floor 不变 |
| `pnpm licenses:check` | exit 0；`THIRD_PARTY_LICENSE` 最新 |
| `pnpm docs:check` | exit 0（全部检查 PASS） |
| `pnpm build` | exit 0（69 ESM 文件） |
| `pnpm pack:check` | exit 0；packed artifact 416 members，完整 |
| `pnpm kernel:probe` | exit 0；`windows-acl: ok`（本机唯一要求的方言） |
| `pnpm smoke:compose` | exit 0；58 passed / 0 failed / 0 skipped |
| `pnpm smoke:behavior` | exit 0；123 passed / 0 failed / 1 skipped（MSIX Store `pwsh` 环境跳过 windows-acl 一条，既有已知） |
| `pnpm smoke:journey` | exit 0；98 passed / 0 failed |
| `pnpm smoke:packed` | exit 0；packed battery 122 passed / 0 failed / 1 skipped（同上） |

工作树（`git status --porcelain=v1 -b`）：`## fix/windows-personal`，HEAD `0f32f5d1f75c7e164c661f56aeac6fbae1b0c9ae`，版本仍 `0.1.26-beta.1`；37 个修改文件 + 7 个新增文件（2 计划/报告、1 故障排查、1 探针脚本、1 迁移模块、1 诊断词表模块、1 回归测试）；无依赖/支持矩阵/version 变更，无 commit/push。新增/修改内容见 §7。最终产物工作树不含临时 `.tmp-red`、baseline worktree 或 `.dsh-smoke` 残留。

## 12. 剩余风险、未验证事项与阻塞

- 浏览器点击级 UI（Electron/Web 面板实际渲染）未驱动；本会话验证的是 UI 所用的同一真实认证 Settings 通道与 Host。
- 真实 SSH Server 的连接创建/测试/Helper/访问钥/托管 Link 未执行；桌面端与远端矩阵仍 NOT_RUN。
- 托管凭据 `sshConfigLink` 需要 `~/.ssh` 通过受保护检查；普通 Windows profile 的 `.ssh` 继承 ACL 会被既有合同拒绝。本次不改变该合同（避免未经决策地放宽用户主目录保护）；这是与个人 store 同类的后续兼容性议题。
- 已建立 WSL 个人 Link 的历史用户在默认路径迁移后需要 guest 内手工重置一次；未实现自动 guest 迁移（不放宽同一发行版被多个 Windows store 共用的防覆盖检查）。
- 仅 NTFS 固定卷实测；非 NTFS/UNC/映射盘按既有 `unsupported-filesystem` 诊断拒绝但未实机覆盖。
- 跨 OS 进程的多 Host 并发迁移未在本会话重跑；进程内 4 路并发与既有跨进程 e2e 提供部分证据。
- 未执行 git commit/push/merge/tag/release；未改版本号。

## 13. Git 工作树、分支与 HEAD

- 分支：`fix/windows-personal`。
- 基线 HEAD：`0f32f5d1f75c7e164c661f56aeac6fbae1b0c9ae`（与本地 `main` 相同）。
- 工作树：仅本 Bugfix 相关源码、测试、脚本、文档；无版本号/支持矩阵/依赖变更；无 commit。最终 `git status` 文件清单见本节下方（§11 有汇总）。
- Commit Readiness：**READY FOR MAINTAINER REVIEW**（不自动提交）；最终结论 **PASS WITH LIMITATIONS**。
