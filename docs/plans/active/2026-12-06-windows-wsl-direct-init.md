# Windows WSL 直接接入：发行版枚举、两级选择与受保护 Bridge 初始化

## 基线与范围

2026-12-06，分支 `feat/win-wsl-init`，基线 `main` `90649306`（`v0.1.26-beta.2`）。工作区干净。

本计划处理 Windows Host 上 WSL 发起端（ADR-0056 的 C）的**选择面与初始化面**：让用户在设置里直接选 WSL 后端、再选已安装的发行版，并由 Host 完成 Bridge 部署，而不是要求用户运行脚本后再手写 profile 配置。

非目标：不改 Windows 远端目标支持范围（仍只支持 Linux/macOS 目标）；不开放新的 custody 模式；不改变 B（Windows OpenSSH）语义；不做 Bridge 自动升级、自动 GC 或自动改拨；不把选择面扩展成“任意发行版都可信”。W4/W5 的阶段判定属于维护者评审，本计划不改变它。

## 现状与缺口

- 选择器的 WSL 候选来自 `remoteWslRuntimeDistributions`，即信任行 `remoteEnvironments.wslRuntimePaths` 的键（[registry.ts](../../../src/registry.ts) 的 `remoteWslRuntimeDistributions`）；保存时不在该列表的发行版被固定拒绝 `wsl-distribution-untrusted`（[settings.ts](../../../src/remote/initiator/settings.ts)）。信任行为空的机器因此只看到“未选择”和“Windows OpenSSH”。
- `probeWslRuntime` 已经在解析期执行 `wsl --list --quiet`、`--list --verbose` 与一次 `--exec` 预检（[wsl-runtime.ts](../../../src/remote/initiator/wsl-runtime.ts)），但枚举结果只用于验证已选发行版，从不进入设置页。
- Bridge 部署 `initializeWslBridge` 完全由 Windows 侧驱动（`wsl.exe --distribution … --exec node -e bootstrap` + 包内运行时字节），入口只有仓库脚本 [initialize-wsl-bridge.mjs](../../../scripts/initialize-wsl-bridge.mjs)；产出的 pin 只能手写进 `wslRuntimePaths`。所以今天“选择 WSL → 可用”至少要两步人工：跑脚本、改 profile。
- 无 pin 的 WSL 选择在解析期固定 `windows-initiator-runtime-unavailable` 并保持 `platform-deferred`（[plane.ts](../../../src/remote/plane.ts) 的 `publishWindowsPersonal`）。

## 方案

### 1. 发行版枚举（只读）

新增 Host 侧 `enumerateWslDistributions()`：复用 `wsl.ts` 的 UTF-8/UTF-16 解码与 `parseWslDistributions`，只做 `wsl --list --quiet`，过滤 `docker-desktop` / `rancher-desktop` / `podman-machine` 等系统发行版。平台或命令失败返回空列表，不启动任何发行版、不执行 `--exec`。

Registry 新增 `windowsWslDistributions()`：非 win32 或枚举失败返回 `[]`。测试经 `mountRegistryStack` 的 TEST-ONLY internals 注入。

Settings 视图 `wslDistributions` 改为 **已安装用户发行版 ∪ 信任行键**（去重）。信任行继续有效：离线、无 WSL 或枚举失败的机器仍能配置并使用显式受信发行版；既有安装不被这次放宽影响。

### 2. 两级选择

选择面拆成“后端类型 → 发行版”：

1. 后端类型：未选择 / Windows OpenSSH / WSL。
2. 类型为 WSL 时选发行版，候选即 `wslDistributions`。

偏好仍写入受保护 `.initiator.json` 边车（CAS 语义不变），选择本身不授予任何能力。保存门从“必须在信任行”放宽为“必须在已安装用户发行版 ∪ 信任行”；系统发行版继续拒绝 `wsl-distribution-untrusted`，不在两集合内的发行版继续拒绝。

### 3. 受保护 Bridge 部署记录

新增受保护边车 `personal.json.bridges.json`（与 `.initiator.json` 同目录、同一 ACL/句柄原语与命名租约）：

```json
{"schemaVersion":1,"revision":1,"deployments":{"Ubuntu":{"id":"<32 hex>","treeSha256":"<64 hex>","node":"/usr/bin/node","ssh":"/usr/bin/ssh"}}}
```

- 记录只由 Host 在对所选发行版执行 `initializeWslBridge` 并收到严格 receipt 后写入；`id` 必须等于本次请求的代次 id，`treeSha256` 来自 receipt。
- 读取时逐项校验：发行版名合法且非系统发行版、pin 形状、`node`/`ssh` 为绝对 Linux 路径；任何不符即 `manifest-untrusted`，不 adopt、不修复。
- 写入在既有的 Windows 管理锁内完成，并递增 revision；同一发行版重新部署即替换记录，旧 tree 仍按 ADR-0056 的原地保留策略留在 guest。
- 记录不进入 `SshInitiatorView`，也不回传给客户端；视图只暴露“哪些发行版已部署”。

### 4. 解析期合并

`resolveWindowsInitiator` 的输入从“信任行”改为 **有效行**：

- 以部署记录为底（`node`、`ssh`、`bridge` = 记录 pin）；
- 信任行按字段覆盖（`node`/`ssh` 覆盖；`bridge` 存在时覆盖，缺省时保留部署记录的 pin）。

新增纯函数 `effectiveWslRuntimeRows(config, deployments)` 承载该优先级并单独测试。plane 在每次 `refreshWindowsPersonal` 中重新读取部署记录；读取失败按 `manifest-untrusted` 拒绝并保持关闭，不回退到默认候选。探针、pin 校验、Bridge ACK、双复读与证据链要求全部不变。

### 5. Host 端初始化端点

Settings 通道新增 `sshInitiatorInitialize`：

```ts
{ distribution: string, node: string, ssh: string, npm: string }
```

- 仅 win32；缺受保护个人存储 → `remote-personal-unavailable`。
- 发行版必须在“已安装 ∪ 信任行”内，否则 `wsl-distribution-untrusted`。
- 三个路径必须是绝对 Linux 路径（Host 重新校验，不信任客户端）；`npm` 单独校验，因为部署需要 npm CLI。
- 先走既有的一次性迁移 `prepareWindowsPersonalStore`，再调用 `initializeWslBridge`（探针、校验、包内运行时字节、5 分钟上界），成功后写部署记录，再 `refreshRemotePersonal()`，返回最新视图。
- 失败映射为固定代码：`wsl-deployment-unavailable`、`wsl-deployment-invalid`、`wsl-install-failed`、`wsl-probe-unavailable`、`wsl-distribution-unavailable`、`wsl-runtime-probe-failed`、`wsl-runtime-invalid`、`wsl-runtime-incompatible`，不返回 stderr 或宿主路径。

关于客户端提供运行时路径：这些值只决定“以当前用户身份在所选发行版里执行哪个二进制”，不携带身份、pin、摘要或 ready，Host 仍用探针、ext4 校验、Node 下限与 `ssh -V` 重新证明；pin 只由 Host 生成的 receipt 产生。这是 ADR 文档需要写明的窄豁免，不改变“准入不接受客户端事实”的规则。

### 6. 引导界面

发起端 tab 内新增三步引导（与“添加远端工作目录”向导同风格，不新开嵌套模态框）：

1. 选择发行版（枚举为空时显示安装 WSL2 / 安装 Node 的指引，而不是空列表）。
2. 填写运行时路径：`node` / `ssh` / `npm`，默认 `/usr/bin/node`、`/usr/bin/ssh`、`/usr/bin/npm`，并提示先在 WSL 中执行 `command -v node ssh npm`。
3. 确认并部署：显式风险确认（会在所选发行版内写入受版本锁定的运行时），部署中显示进行态，成功后显示“已部署”，失败显示固定错误码文案。

部署完成后仍需用户确认“切换后端”（既有确认语义），因为切换会退役当前代次。已部署发行版隐藏路径输入，只显示状态与重新部署入口。

## ADR 修订点（ADR-0056）

1. **选择面枚举**：Settings 可只读枚举已安装用户发行版；枚举不是信任证明，仅决定候选；系统发行版永不出现。
2. **选择门放宽**：WSL 偏好的保存门从“信任行”改为“已安装用户发行版 ∪ 信任行”；有效性仍由解析期探针决定，选择仍不授予能力。
3. **Host 端部署**：`initializeWslBridge` 由 Host 经 Settings scoped 端点触发，仍只经固定 `wsl.exe --distribution --exec`、包内运行时字节与严格 receipt；不接受任意 shell 或客户端 argv。
4. **受保护部署记录**：pin 与部署时的 `node`/`ssh` 由 Host 写入个人存储旁的受保护边车，作为“Host 已在该发行版部署该代次”的本地见证；信任行仍然存在且优先。这是对“pin 只来自 profile”的修订，理由与 ACL/锁/校验边界一并记录。
5. **客户端运行时路径的窄豁免**：路径只用于本次显式部署，不参与准入裁定；Host 重新探测并证明。
6. **失败语义不变**：不自动回退到 B、不自动改拨其它发行版、不自动升级 Bridge；部署失败保留旧记录。

## 安全边界

- 枚举与部署都不打开远端授权域；`ready` 仍只由 wired 证据链产生。
- 部署记录只接受 Host 生成的 receipt；客户端不能提交 pin、treeSha256 或“已部署”事实。
- 记录文件沿用 Windows 保护原语：所有者 DACL、句柄相对打开、reparse point/额外硬链接/ACL 放宽一律拒绝，且不创建、不 adopt。
- 部署的并发写入经命名租约串行；跨 Host 读到新记录后各自重新解析，不共享内存状态。
- 视图不包含 pin、treeSha256、node/ssh/npm 或任何 pin 派生值。

## 实施切片

1. 枚举与视图并集（host + contract）。
2. 部署记录模块（schema/load/save）+ 纯合并函数 + plane 合并。
3. 初始化编排与 Settings 端点 + client 方法。
4. 两级选择与引导 UI + 八语言词典。
5. 文档（ADR-0056 修订、reference、用户指南中英）与计划回填。

## 验收标准

| # | 验收 | 证据 |
| --- | --- | --- |
| A1 | 枚举只调用 `wsl --list --quiet`，过滤系统发行版，失败返回空列表且不启动发行版 | 单测：解析器/过滤/失败分支 |
| A2 | 视图候选 = 已安装 ∪ 信任行；不含 pin、路径或已部署事实之外的信息 | 单测 + 既有 command.spec 更新 |
| A3 | 保存门接受已安装用户发行版与信任行键，拒绝系统发行版与两集合外的名字 | win32 单测 |
| A4 | 部署记录：缺失为空记录；非法 pin/路径/发行版名拒绝；ACL 放宽与 reparse point 拒绝；写入串行且 revision 递增 | win32 单测（可注入 fake 文件层） |
| A5 | 合并优先级：部署记录提供底值，信任行按字段覆盖，`bridge` 缺省时保留部署 pin | 纯函数单测（跨平台） |
| A6 | 初始化端点：平台/存储/发行版/路径校验的拒绝码固定；成功路径写记录并刷新；失败不写记录 | 注入 fake 的单测（跨平台） |
| A7 | 解析读取新记录；记录不可信时拒绝且不回退默认候选 | win32 单测 + 纯函数覆盖 |
| A8 | UI：两级选择、枚举为空指引、三步引导、确认后部署、成功后显示已部署、失败显示固定错误 | jsdom 组件测试 |
| A9 | 八语言词典键集一致 | locale parity 测试 |
| A10 | 类型/静态门禁：`pnpm typecheck`、`pnpm lint`、`pnpm build`、`pnpm docs:check`、`pnpm pack:check` 退出 0 | 本机执行 |
| A11 | 包内仍含 `scripts/initialize-wsl-bridge.mjs` 与 `runtime/wsl-bridge/**`，宿主初始化不依赖仓库脚本 | `pack:check` + 代码路径 |
| A12 | 真实 WSL 机器的端到端（枚举→部署→选择→`ready`→添加连接→登记远端根） | NOT_RUN（本机 macOS），由 Windows 维护者矩阵执行 |

## 风险与未验证项

- 本机为 macOS：所有 win32 用例按仓库既有约定 skip，A3/A4/A7 与 A12 的 Windows 实机证据必须由 Windows 矩阵补齐。
- Bridge 部署耗时（guest 内 npm 安装）远超普通设置调用：端点沿用 5 分钟上界，UI 显示进行态并禁用重复提交；超时/中断只产生 `wsl-install-failed`，不写记录。
- 客户端路径的窄豁免需要评审确认；若不接受，替代方案是 Host 侧 `command -v` 探测，本计划不实现。
- 部署记录的跨 Host 并发选择“后写胜出”，旧 tree 保留；不提供 GC。

## 实施状态（2026-12-06）

切片 1–4 已实现：枚举与视图并集、部署记录与合并、初始化编排与端点、两级选择与引导 UI、八语言词典；切片 5 的 ADR 修订、reference 与用户指南已同步。本批已合入 `main`（PR [#91](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/pull/91)，`a570c0a6`）并随 `v0.1.26-beta.3` 发版（2026-12-06）；发版前的合入提交未改版本号。

本机（macOS）证据：

- `vitest run tests/windows-wsl-init.spec.ts`：13/13 通过（合并优先级、视图并集、初始化编排的成功与全部拒绝分支）。
- `vitest run tests/client-ssh-panel.spec.tsx tests/locale-parity.spec.ts`：90/90 通过（两级选择、引导部署、空列表指引、八语言键集）。
- `vitest run tests/command.spec.ts tests/windows-ssh-initiator.spec.ts tests/wsl-deployment.spec.ts`：119 通过 / 32 跳过（win32 用例按平台跳过）。
- `tsc -p tsconfig.host.json --noEmit`、`tsc -p tsconfig.client.json --noEmit`、`oxlint`（0 error）、`node scripts/check-docs.mjs`、`node scripts/check-dsh-compat.mjs`、`node scripts/check-pack.mjs`、`tsdown` 均通过。

完整 `vitest run` 在本机有 24 个失败，全部集中在 Registry 内核租约 / 跨进程 IPC 用例；同一批用例在干净的 `main`（stash 后）以相同方式失败，属本机（外置卷 + 沙箱）环境问题，不是本次改动引入。Windows 实机矩阵与 A12 端到端仍为 NOT_RUN，需在 Windows Host 上执行：枚举真实发行版、部署 Bridge、选择后端、添加连接、登记远端根并完成一次 `remote_bash`。

## Windows 实机验收（2026-12-06）

环境：Windows 11 x64、WSL `2.6.3.0`、Node `24.22.3`、pnpm `11.25.0`；Ubuntu（nvm Node）与 Debian（`/opt/node-v24.22.3`）均为 WSL2，另有 `docker-desktop` 被正确过滤。所有命令在干净 isolated `node_modules` 上执行。

- **A 构建与静态**：A1–A7 全部通过。沙箱限制记录：`workspace-write` 下命名管道不可用，Vite `windowsSafeRealPathSync`（`net use`）与 `pack:check` 的 `pnpm pack`、`wsl.exe`（`Wsl/E_ACCESS_DENIED`）被拒；A1/A7、测试与 smoke 需 `danger-full-access`。
- **B 真机单测**：全量 `192 passed / 1 failed`，唯一失败是 `tests/workflows.spec.ts` 访问远端 Git（`Connection closed`）的环境错误；win32 重点套件全绿（`command.spec.ts` 81/3、`windows-ssh-initiator-host` 27/27、`windows-remote-admission` 14/14、`windows-personal-store-first-start` 19/19、`windows-wsl-init + client + locale` 136/136），`smoke:packed` 122 pass / 1 skip（Store/MSIX `pwsh` 按设计拒绝 ACL runner）。B2 双发行版原生探针 27/27，两发行版各自产出 `wsl{distribution,user}`。
- **C 真实产品流程**：C1 枚举返回 `["Ubuntu","Debian"]`；C4 真实部署进 Debian 成功，记录为 `{"schemaVersion":1,"revision":1,"deployments":{"Debian":{id,node,ssh,treeSha256}}}`，ACL 仅所有者；C5 视图只含发行版名（pin/hash/路径均不出现）；C6 直接 `ready`/`windows-initiator-runtime-wired`（`wsl/Debian`）；C7 新进程仍 `ready`；C9 guest 内 10 个独立代次目录，旧代次未回收。**C8（加连接 + 登记远端根 + 工具往返）NOT RUN**：该机没有 sshd、`~/.ssh/config` 别名或 22 端口监听。
- **D 负例**：相对路径/`..` → `wsl-deployment-invalid` 且记录不变；不存在的 node → `wsl-runtime-probe-failed`；系统/未安装发行版 → `wsl-distribution-untrusted`；放宽 ACL → `manifest-untrusted`/`store-untrusted-ace`，撤销后恢复；D6（部署中 kill）因时间预算未执行。

### 实机发现与修复

1. **测试缺陷（已随 `70c53ae7` 修复）**：initiator 用例未注入枚举 seam，在装有 WSL 的机器上把真实发行版混进受信候选；`sshInitiatorInitialize` 与 `sshInitiatorSelect` 一样平铺返回 `SshInitiatorView`，原断言读 `value.initiator` 得到 `undefined`，三条“不泄漏”断言因此是空断言。修复后 `command.spec.ts` 81 pass / 3 skip。
2. **产品可用性（本提交修复）**：`command -v npm` 通常给出符号链接（Debian 为 `…/bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js`），bootstrap 的规范文件校验直接拒绝，部署固定返回 `wsl-install-failed` 且没有可读提示。现在 bootstrap 在 guest 内先对 `npmCli` 做 `realpath`，再执行既有的规范文件证明（普通文件、ext4、非执行位要求不变），因此引导文案给出的路径可以直接使用；八语言提示与用户指南同步说明符号链接会被解析。
3. **首次写入前提确认**：store 放进不存在的祖先目录时得到 `store-parent-not-private`，符合“不 adopt、不修复”的设计；先建好父目录后一次通过。

### 仍待补

- C8 端到端（真实 SSH 目标 + 登记 Root + `remote_bash`/`remote_copy` 往返）。
- D6（部署中终止 Host 的清理/不写记录语义）。
- C Link 与 managed 凭据的既有未验收边界不因本计划改变。

### 补测结果（2026-12-06 晚，`0f908f1`）

- **npm 符号链接复测 PASS**：确认 Debian 的 `…/bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js` 是符号链接并按 `command -v` 原样填入。部署 #1 成功（revision 1）；同发行版重新部署生成新 id（revision 2，记录指向最新代次）；解析为 `ready`/`windows-initiator-runtime-wired`（`wsl/Debian`，user `leo`）；`/nonexistent/bin/npm` 回到 `wsl-install-failed` 且 revision 仍为 2、未写记录。
- **D6 PASS**：部署第 3 秒（guest 内 `npm ci` 阶段）强制终止 Host；记录 revision 仍为 3、id 未变；新进程重启后仍 `ready`/wired；guest 最新代次 `6b51086c…` 未被记录引用，成为不自动 GC 的孤儿（符合 ADR-0056）。首次 9 秒切点因缓存命中提前完成、记录已写，已作废并重跑。
- **C8 仍 NOT_RUN（未计为通过）**：目标已就绪（Debian `openssh-server` 监听 `0.0.0.0:22`；guest 内 `id_ed25519` + `authorized_keys`；`~/.ssh/config` 的 `loopback` 别名；`ssh -o BatchMode=yes loopback true` 通过）。阻塞点是验收设施而非产品路径：`scripts/probe-windows-product-journeys.mjs` 需要 `DSH_HARNESS_REPO` 与 `W4_FIXTURE_JSON`（每发行版生成的密钥与 Bridge receipt，且还要 Windows 32223 的 B 身份；本机无 Windows sshd/管理员权限）；绕过探针直接驱动 Settings 端点时，`sshHelperInstall` 依赖 `inspectSshProfile` 的 profile SSH 包门禁，裸 registry 组合不满足，需真实 boot 一个装了四个 SSH peer 的 profile，等同重写探针。
- 拉取后复跑静态门禁 `lint`/`typecheck`/`docs:check` 均 exit 0；全量 `3042 passed / 1 failed / 677 skipped`，唯一失败仍为远端 Git 不可达的环境错误。

**评审决定（2026-12-06）**：不补 C8。C8 覆盖的是本计划未改动的 W5 personal 端点（状态/别名/保存/测试/Helper/绑定/工具），W5 已有三通道安装态验收；本计划以 C4/C6/C7/C9 与 D1–D6 的真机证据接受。C8 与 C Link / managed 凭据的既有限制保留为发布前矩阵的 NOT_RUN 项。PR 转 Ready for review，但在维护者明确同意前不合并。该 PR 已合入 `main`（`a570c0a6`）并随 `v0.1.26-beta.3` 发版。
