---
schema: 1
id: ref-configuration
type: reference
status: current
lang: zh
date: 2026-12-08
---

# 配置参考：行配置、实时设置与持久化数据

## 范围与适用版本

本文记录插件 `0.1.26` 的配置字段、默认值、校验与适用边界。适用版本为精确 allowlist `0.1.5-rc.2` 至 `0.2.3-alpha.4`；SSH 字段只在 `SUPPORTED_SSH_RELEASES` 上有意义。字段的运行时效果以对应合同与架构文档为准，本文只记录“键是什么、缺省是什么、非法值如何失败”。

三类配置必须区分：

1. **Loader 行配置**：`cordis.patch.yml` 中各行的 `config`，由 Cordis/Schemastery 或模块自身校验。
2. **实时 Settings**：只对标记 `.volatile()` 的字段生效。现代 Settings 通过写 profile patch 更新 live fiber，不是独立数据库；profile 值覆盖 bundle 默认值，更高层 home/overlay 可以遮蔽并使其不可写。
3. **持久化域数据**：Registry 根记录、Worktree sidecar、SSH 个人配置/绑定/发起端选择、凭据。它们不是 Loader 配置，通常也不是 Settings 命名空间；格式见[持久化与迁移](./persistence-and-migrations.md)。

SSH 的详细文件布局、保护方式与迁移见[持久化与迁移](./persistence-and-migrations.md)。

## 技术参考

### Loader 行配置

#### `multi-root-scope`

| 键 | 类型 / 默认 | 校验与失败 | 效果 |
| --- | --- | --- | --- |
| `toolAccess` | `Record<string,'read-only'>`，默认 `{}` | 必须是普通对象；值只能是 `'read-only'`。非法 → 记录错误并把所有附加根写入封顶（含未知工具）；主根不受影响 | 逐工具永久写上限；嵌套 dispatch 只收窄 |
| `dshHome` | 绝对路径，默认 `dshHomePath()` | 缺失允许；非字符串/空/相对 → scope 记录并忽略，Registry 视为 `invalid`，新增/revive 以 `protected-boundary-unknown` 拒绝 | `danger-full-access` 下存在拒绝边界或失权时追加 `protectedHome`；`workspace-write`/`read-only` 不追加 |

#### `multi-root-ops-compatibility`

| 键 | 类型 / 默认 | 校验与失败 | 效果 |
| --- | --- | --- | --- |
| `enabled` | boolean，默认 `false`；volatile | 非法值拒绝激活；运行时只认字面 `true`；Settings 缺失视为关闭 | 启用保守 OPS 写保护、活动与 Review 完整性适配。仅 DSH `0.2.*` 且现代 Settings；启用需风险确认 |

#### `multi-root-registry`

| 键 | 类型 / 默认 | 校验与失败 | 效果 |
| --- | --- | --- | --- |
| `sharedStorageRoot` | 绝对目录，默认 `dshHomePath('storages')` | 缺失/空 → 终态 `config-invalid`，不取 lease、不开域、不授予；非绝对或物理身份不可证明 → `storage-failed`（recovery `config`） | 共享 JSON 介质；物理目录 + dev/ino 标识唯一 authority |
| `leasePath` | 绝对文件，默认 `dshHomePath('storages/multi_root_workspace.lock')` | 缺失/空/相对 → `storage-failed`（recovery `config`）；必须位于同一物理介质且 basename 精确为 `multi_root_workspace.lock` | store-wide 内核 lease；POSIX `flock`，Windows 命名信号量 |
| `promptsRoot` | 绝对目录，默认 `dshHomePath('storages/multi_root_workspace.worktree-prompts')` | 只接受非空绝对字符串；否则 undefined 并在使用时告警；损坏/不可写 → memory-only，不覆盖、不影响授权；owner/follower 目录不一致拒绝握手 | Worktree ignore/mapping/提醒 sidecar，每 workspace 一个文档，仅 owner 写 |
| `maxAdditionalRoots` | 整数，默认 `16`，上限 `64` | 必须是 `1..64` 整数；非法 → 内部回退 16 且终态 `config-invalid`，不授予 | 每主根存储记录上限；统计所有状态；存量超限继续分类/授予，只拒新增（`root-limit-reached`） |
| `backgroundRecovery` | boolean，默认 `true` | 实现为 `config.backgroundRecovery !== false`；只有字面 `false` 关闭 | 对 contended、可重试存储失败、follower 断线做有界退避恢复；`false` 只保留 refresh/面板重试等按需路径 |
| `remoteEnvironments.enabled` | 可选 boolean；**shipped patch 未设置** | 只在字面 `true` 时启动 remote plane；无效/缺少必需路径 → remote-only `config-invalid` | plane 初始状态；正常运行时开关来自 `multi-root-remote-tools.enabled` |
| `remoteEnvironments.mode` | `'personal' \| 'team' \| 'hardened'`；无 `manifestPath` 时推断 `personal`，否则 `hardened` | 公共生产 `effectiveConfig()` 只允许 personal；非 personal/legacy broker 保持 disabled | 历史 custody 选择；team/hardened/broker 不随当前公开构建发布 |
| `remoteEnvironments.manifestPath` | 可选路径 | 非 personal 模式才需要；公共 personal 构建不接受 manifest 回退；存在但未显式 `mode` 会推断 hardened，从而关闭公共远端 | 历史 hardened/team 部署清单来源 |
| `remoteEnvironments.personalPath` | POSIX `$DSH_HOME/storages/multi_root_workspace.remote-personal.json`；Windows `$DSH_HOME/storages/multi_root_workspace.remote/personal.json` | personal 启用时必须非空；文件必须普通、非符号链接、owner-only、祖先安全；Windows 还要受保护 DACL、非 reparse、本地 NTFS；缺失读为空，非法 fail closed | 插件级 SSH 连接；派生 `.bindings.json`、initiator sidecar 与锁 |
| `remoteEnvironments.credentialRoot` | `$DSH_HOME/storages/multi_root_workspace.ssh` | 必须是当前 owner 目录；POSIX `0700` / Windows 等价保护；否则 `credential-root-unsafe` | 托管私钥、密码、生成的 `ssh_config`、`known_hosts`、Askpass 产物 |
| `remoteEnvironments.legacyPersonalPath` | 可选路径；shipped 值为旧 POSIX 风格默认 | 只在 Windows、目标为内置默认且目标不存在时迁移；显式自定义 `personalPath` 不迁移；旧文件保留 | 一次性迁移个人配置、绑定与 initiator sidecar；不迁移凭据、派生配置或 Bridge 记录 |
| `remoteEnvironments.wslRuntimePaths` | `Record<发行版,{node,ssh,bridge?}>`；未设置 | 整体必须是对象；选中行的 `node`/`ssh` 必须是字符串；pin 严格解析；无效 → `wsl-runtime-invalid` | Windows + WSL 的信任行；按字段覆盖 Host 部署记录；不进入 Settings 投影 |

#### 可选能力行

| 行 / 键 | 类型 / 默认 | 校验与失败 | 效果 |
| --- | --- | --- | --- |
| `multi-root-skills.enabled` | boolean，默认 `true`；volatile | Settings 校验必须是 boolean；缺失 Settings 回退 loader | 全局附加根 Skills 发现/调用门禁；逐根 `skillsEnabled` 独立保存 |
| `multi-root-worktrees.enabled` | boolean，默认 `false`；volatile | 只认字面 `true`；缺失/不可读 Settings 用 loader 值 | 实验性发现、提示、watcher、sidecar 写入与清理总开关；从不自动增删根 |
| `multi-root-worktrees.waitTimeoutMs` | number，默认 `20000` ms | 有限值截断并 clamp 到 `10..20000`；非有限 → 20000 | `worktreePromptWait` 长轮询预算 |
| `multi-root-worktrees.debounceMs` | number，默认 `150` ms | 有限值 clamp 到 `0..5000`；非有限 → 150 | 共享 inventory `fs.watch` debounce |
| `multi-root-worktrees.maxAdminWatchers` | number，默认 `128` | 有限值 clamp 到 `1..1024`；非有限 → 128 | 每 workspace admin/parent watcher 上限；超过标记 degraded，不截断发现 |
| `multi-root-remote-tools.enabled` | boolean，默认 `false`；volatile | 只认字面 `true`；legacy `mode`/`team` 非 personal 或隐式 broker 强制关闭并告警；缺失 Settings 回退 row 值，再回退 Registry 初始 remote 状态 | 挂载/卸载 `remote_copy`、`remote_bash`、verifier、能力投影与 Files 服务；每次调用仍需 Registry 准入 |
| `multi-root-instructions.maxBytes` | number，默认 `65536` UTF-8 字节 | `<=0` 或非有限禁用该行；未显式拒绝小数 | 所有附加根共享的总预算，按 scope 顺序；撤销/撤回文案不占预算 |
| `multi-root-instructions.maxSourceBytes` | number，默认 `32768`；**未在 shipped patch** | 普通路径跳过更大文件；严格 Review 路径要求有限正数并 clamp 到 `65536` | 单文件指令源上限；Auto Review 严格上下文也消费 |
| `multi-root-instructions.instructionFileCandidates` | `readonly string[]`；未设置 → 上游 `['AGENTS.md','CLAUDE.md']` | 普通发现交给上游规范化；严格 Review 拒绝 basename 不同、`.`、`..` | 同目录基础指令候选顺序 |
| `multi-root-instructions.localInstructionFileCandidates` | `readonly string[]`；未设置 → `['AGENTS.local.md','CLAUDE.local.md']` | 同上；空数组禁用 local overlay | 同目录 local overlay 候选顺序 |
| `multi-root-command.dshHome` | 绝对路径，默认 `dshHomePath()` | 缺失/非字符串/相对 → 只有 `/workspace-folders isolate-profiles` 以 `config-invalid` 失败；其他命令不受影响 | 检查/写入 profile 的同一個 home |
| `multi-root-auto-review` | Loader 行 `disabled: true`、`required: true`；无 `config` | Plugin Manager 写 profile `{id, disabled}`；不支持发布抛错，不回退相邻版本 | 挂载多根 Review context 与冻结 reviewer；禁用时恢复官方 owner |

### 实时 Settings 与优先级

只有四个字段是 live Settings 字段：`multi-root-skills.enabled`、`multi-root-worktrees.enabled`、`multi-root-ops-compatibility.enabled`、`multi-root-remote-tools.enabled`。其余上表键都是 loader-only。

有效优先级：

```text
bundle 默认 → profile 用户覆盖 → 更高优先级 home/overlay
```

现代 Settings 只读 volatile schema 字段，写入 profile patch；写入带 revision/CAS，冲突返回 `SETTINGS_CONFLICT`。被更高层遮蔽的字段报告为不可写，而不是静默可编辑。未设置/重置恢复继承值，不固定默认值。

回退差异：

- Skills：Settings 缺失 → loader 值，默认 `true`。
- Worktrees：Settings 缺失 → loader 值，shipped 默认 `false`；合同中的“缺失即关闭”由默认值保证。受管 Native/Enhanced 使用下述专属加载路径。
- Remote tools：Settings → row `enabled` → Registry `remoteEnvironments.enabled` 初始状态。
- OPS：Settings 缺失/被释放 → 强制 `false`，即使 loader 为 `true`；DSH 非 `0.2.*` 同样强制关闭。
- Auto Review：没有 Settings 回退，只有 Loader 行状态。

私有 `serveInheritedHost(load)` 在检查启动证据后把只读描述符作为 `load(mode, descriptor)` 的第二参数交给受信加载方。仅 Native 的 `serveInheritedNative(load)` 同样调用 `load(descriptor)`，原无参回调可忽略参数。加载方须在每次启动时将 `descriptor.row` 纳入受管 Profile 的专属 bundle include，并在 Loader 解析前注册同次 `descriptor.builtins`。普通发行补丁不提供该行。启动器不改写 Profile；用户通过现代 Settings 保存开关，后续 Host 由同一 Profile 恢复。

受信加载方通过私有 `descriptor.boot(host, profile, approved, prepare)` 启动。装配方须独立核准同一安装和 Profile，提供受信 DSH 模块、目录、安装锚点、专属包名与目录、补丁路径及含原始行的完整插入列表。包自述、环境或同名行均不能授予批准。当前仅接纳专属层唯一文件中的单个插入补丁。开关从同一 Profile 快照按前序层的补丁数定位，核对完整内容，直接把读取结果交给 boot；不接受事后列表或下标。缺少批准或核对失败时保持关闭。此检查不承诺磁盘读取与启动原子化。

DSH 预检和 Settings 重组可复制行。受管开关按顺序核对合并后的专属段和活动树，允许等值副本和开关的 `enabled` 变更；可观察到的移位、逆序或内容不符会在复核时使本代失效。仅有旧版 `installSection` 的 Host 沿用普通路径，不能据此启用受管开关。

构建运行时前，[受管开关](../../src/production/managed-worktree-settings.ts)隔离普通来源。通过最终核验后，只读取本次模块原始 Fiber 的配置，并在激活和每次读取时复核原补丁、根 include、原 Settings 和 ConfigEditor 中的唯一行。缺行、服务更换、来源冲突或撤下使本代关闭，通知在途发现失效；不回退到旧 Settings 来源。释放 Host 时先撤销受管读取，保留其他安装方的绑定。

核对受信插入段后，[兼容层](../../src/compat/worktree-settings.ts)还要排除根文件中的同名或同标识行。支持位置查询的 Loader 使用原条目的 `getLocation()`。缺少位置接口的 Cordis Include 1.1 从活动树保留的文件快照检查根行和嵌套组。缺少快照或位置接口不完整时保持关闭。

profile patch 覆盖某行的 `config` 会整体替换该对象，不是逐键深合并。自定义 Registry 行必须同时重述 `sharedStorageRoot` 与 `leasePath`；自定义 remote-tools 行若需保持关闭，必须重述 `enabled`。

### 持久化管理面（非 Loader 键）

| 面 | 存储 | 关键约束 |
| --- | --- | --- |
| SSH 发起端选择 | `<personalPath>.initiator.json` 受保护 sidecar | 判别联合 `null` / `windows-openssh` / `wsl+distribution`；revision CAS；WSL 发行版必须受信/已安装；保存选择不等于已准入 |
| WSL Bridge 初始化 | `<personalPath>.bridges.json` | 请求 `{distribution,node,ssh,npm}`；Host 重新校验绝对 Linux 路径并探测；pin/tree digest 只由 Host 生成，Settings 只暴露发行版名 |
| SSH 连接 CRUD | `personalPath` JSON schema v2 | ID slug 3–63；hostname ≤253；port `1..65535`，默认 22；user ≤64；目标 Linux/macOS；严格拒绝未知键；保存需要确认的 host-key token/fingerprint |
| SSH 凭据 CRUD | `credentialRoot/credentials.json` 与 `keys/`、`secrets/` | 标签 ≤128；私钥 ≤32768；passphrase ≤1024；密码 ≤4096；响应只暴露元数据/公钥/指纹；被引用凭据不能删除（`credential-in-use`） |
| SSH host-key 扫描 | 服务端短期 token | hostname 或 alias + port；token 60s 过期并绑定目标/指纹 |
| 托管 SSH 配置 Link | 用户 `~/.ssh/config` 首行 `Include` 与受保护备份 | 先备份再插入，幂等；结果不确定时保留备份，不自动恢复；POSIX 跟随 dotfile symlink，Windows 只接受 ACL 安全、无重解析点、无额外硬链接、无 UTF-8 BOM 的普通 NTFS 文件 |
| SSH 绑定动作/能力 | `<personalPath>.bindings.json` | 绑定属于 live Session 的主根；严格 schema 与 Registry 准入；Settings 通道故意拒绝绑定/浏览端点 |
| 逐根 Skills 选择 | Registry 根记录 | `skillsEnabled` 独立于全局开关；只读根默认 `false` |

文件格式与迁移细节归[持久化与迁移](./persistence-and-migrations.md)。

### 隐藏、实验与高级字段

- **OPS**：实验性、默认关闭；仅 `0.2.*` + 现代 Settings 可编辑。
- **Worktrees**：实验性标签、默认关闭；行仍挂载但完全惰性。
- **Remote tools**：实验性、默认关闭、需风险确认；`mode`、`team`、`broker` 在 `src/remote/tools.ts` 中为 hidden，现代 Settings 拒绝 `mode`/`team`。
- **Registry `remoteEnvironments.mode` / `manifestPath`**：保留给历史/profile 兼容；公共生产只允许 personal。
- **`wslRuntimePaths`**：仅 Host 信任行；故意不进入 sidecar 或 Settings 投影。
- **Auto Review**：实验性、`disabled: true`、`required: true`；没有 `config` 对象，也不隐式选择官方 reviewer。
- **Instructions 的三个高级键**：存在于 `src`，但未出现在 shipped patch；属于高级 loader-only 配置，不是插件详情控件。
- **`DSH_MULTI_ROOT_COMPAT`**：兼容性 enforcement 逃生口（`enforce|warn`），只供升级 lane；不是功能开关。

## 来源与验证

- shipped 默认与行顺序：`cordis.patch.yml`。
- Scope：`src/scope.ts`（`toolAccess`、`dshHome`、非法值失败关闭）。
- Registry：`src/registry.ts`（`sharedStorageRoot`、`leasePath`、`promptsRoot`、`maxAdditionalRoots`、`backgroundRecovery`、remote 路径与 limit）。
- Remote：`src/remote/plane.ts`、`src/remote/tools.ts`、`src/compat/remote-settings.ts`、`src/remote/personal-contract.ts`。
- Skills / Worktrees / OPS / Instructions / Command / Auto Review：对应 `src/*.ts` 与 `src/compat/*-settings.ts`、`src/compat/auto-review-client.ts`。
- 测试入口：`tests/patch.spec.ts`、`tests/scope.spec.ts`、`tests/registry.spec.ts`、`tests/shared-registry.spec.ts`、`tests/worktrees-*.spec.ts`、`tests/skills-settings.spec.ts`、`tests/ops-settings.spec.ts`、`tests/remote-tools-switch.spec.ts`、`tests/instructions.spec.ts`、`tests/command.spec.ts`、`tests/client-auto-review-settings.spec.tsx`。

本阶段只做源码与配置核对，没有运行测试或 Settings 集成；测试文件存在不等于已执行。

## 限制

- 配置默认值是当前 bundle 的事实，不是跨版本兼容承诺；不同 profile 可能覆盖行配置。
- `scope`、`registry`、`instructions`、`command` 有 TypeScript 接口但没有 Schemastery `Config` schema，非法值行为各自手工实现且不同。
- `backgroundRecovery` 只认字面 `false`，非 boolean 值不会关闭后台恢复。
- `maxSourceBytes`、`instructionFileCandidates`、`localInstructionFileCandidates` 未随 patch 发布；自定义候选数组缺少直接聚焦测试。
- 修改 profile patch 的 `config` 会整体替换，不是深合并。
- 插件 `engines.node` 宽于 `0.2.3` 行上游运行要求；不要把包声明当作已验证的 Node 覆盖。
