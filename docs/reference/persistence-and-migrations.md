---
schema: 1
id: ref-persistence-and-migrations
type: reference
status: current
lang: zh
date: 2026-12-08
---

# 持久化与迁移：存储域、Sidecar 与版本

## 范围与适用版本

本文记录插件 `0.1.26`（基线 `develop@22c16446`）拥有的持久化介质、文件格式、版本字段、写入者与迁移行为。适用 DSH 发布为精确 allowlist `0.1.5-rc.2` 至 `0.2.3-alpha.4`；远端存储只在 `SUPPORTED_SSH_RELEASES` 上有意义。

本文只记录格式与迁移事实，不定义授权语义。根注册表的持久化顺序归[根注册表合同](../contracts/root-registry.md)，Registry IPC 与准入归[协议参考](./protocols-and-interfaces.md)，SSH 运行配置归[配置参考](./configuration.md)与[SSH 架构](../architecture/remote-environments.md)。

## 技术参考

### 存储清单

| 存储 | 路径 / 配置 | 格式与版本 | 写入者 | 迁移/回滚 |
| --- | --- | --- | --- | --- |
| 本地根注册表 | `sharedStorageRoot` → `$DSH_HOME/storages/multi_root_workspace.json` | JSON backend `single` unit；domain `multi_root_workspace`，version `1`，表 `roots`；键为 `primaryKey(primary)` | 持有 lease 的 `MultiRootRegistry` | canonical-key 复制；Skills metadata 迁移；不升 domain version |
| 共享 authority | `leasePath` → `$DSH_HOME/storages/multi_root_workspace.lock`；IPC endpoint 由物理 store 派生 | 无 lease 文档；POSIX 空锁文件 + `flock`；Windows 命名信号量。IPC protocol `1`，NDJSON | `RegistryAuthorityLease.acquire` | 无 TTL/stale-PID 接管；内核在 close/crash 释放；POSIX 锁文件保留 |
| Worktree sidecar | `promptsRoot` → `$DSH_HOME/storages/multi_root_workspace.worktree-prompts/<sha256(primaryKey)>.json` | JSON，`version: 1` | 仅 Registry owner，串行队列 | 旧单对象 `snooze` 读取兼容；`git-common` 归一为 `main-checkout`；损坏 → memory-only |
| 远端 grant | 同一 `sharedStorageRoot` → `multi_root_workspace_remote.json` | domain `multi_root_workspace_remote`，version `1`，表 `grants`；键为 `primaryKey(primary)` | `RemoteControlPlane.persistGrants` | 可选 `grantId`；旧记录用 `addedAt`；withhold 写全零 digest；无格式迁移 |
| 部署 manifest | `remoteEnvironments.manifestPath`；无默认路径 | 严格 JSON，`schemaVersion: 1` | 部署方/工具；插件不写 | 未知版本/键拒绝；无迁移 |
| 个人 SSH 配置 | POSIX `$DSH_HOME/storages/multi_root_workspace.remote-personal.json`；Windows `$DSH_HOME/storages/multi_root_workspace.remote/personal.json` | 环境文件 `schemaVersion: 2` + `revision` + `environments`；绑定 sidecar `schemaVersion: 1` + `revision` + `bindings` | `savePersonalConfig`（内核 lease 下） | 旧合并 v1 读入 v2 投影；首次保存拆分；Windows 单向默认路径迁移 |
| 凭据 | `remoteEnvironments.credentialRoot` → `$DSH_HOME/storages/multi_root_workspace.ssh` | 未版本化的 `credentials.json` 数组；`keys/<id>`、`keys/<id>.pub`、`secrets/<id>` | `CredentialStore` / `WindowsCredentialStore` | 无版本/迁移；Windows schema 严格，POSIX 读者仅 cast 数组 |
| Windows initiator sidecar | `<personalPath>.initiator.json` | JSON `schemaVersion: 1`、`revision`、可空 `selection` | `saveWindowsInitiatorSelection` | revision CAS；缺失 = revision 0/unset；无迁移 |
| Windows WSL Bridge 部署 | `<personalPath>.bridges.json` | JSON `schemaVersion: 1`、`revision ≥ 1`、`deployments` map | `saveWindowsBridgeDeployment` | 缺失 = revision 0/empty；按发行版替换；无迁移 |
| WSL guest Bridge | `$HOME/.dsh-wsl-bridge/<32-hex>/` | 新代次目录；`bridge.js`、`package.json`、锁文件、依赖；receipt `{id,treeSha256}` | `runtime/wsl-bridge/bootstrap.cjs` | 修复/更新创建新代次，旧代次不重用/不修改/不删除 |
| 浏览器搜索偏好 | `localStorage["dsh.sidebar-files.workspace-search.v1"]` | JSON map；键自带 `.v1` | 客户端偏好簿 | 损坏 → 默认；语义变化需新键 |
| SSH 升级忽略 | `localStorage["dsh.multi-root-workspace.ssh-upgrade-dismissed.v1"]` | JSON 字符串数组，最多 64 个指纹 | 客户端 | 非法 JSON → 内存回退 |

### 本地根注册表

- Domain：`multi_root_workspace`；文件：`<sharedStorageRoot>/multi_root_workspace.json`。
- Domain version `1`；默认 `single` layout；无 `compatibleVersions`、无迁移 runner。
- 表 `roots`；键由 `primaryKey()` 生成：`path.resolve` 词法绝对化，Windows 小写，故意不 `realpath`。
- 记录值：

```ts
{ roots: Array<{
  id: string
  path: string
  recordedPath?: string
  readOnlyRecordedPath?: string
  readWriteRecordedPath?: string
  alias?: string
  aliasId?: unknown
  skillsEnabled?: unknown
  addedAt: string
}> }
```

- 恰好一个非空 grant 字段表达访问级别：`recordedPath` → inherit，`readOnlyRecordedPath` → read-only，`readWriteRecordedPath` → fixed read-write。零个或多个 → `invalid`；持久化时保留多字段歧义，不自动修复。
- `id`、`path`、`addedAt` 必须是非空字符串；schema 不校验 `addedAt` 的 ISO 语法。`alias` 上限 120。
- 记录在 `missing`、`redirected`、`invalid` 时保留；读/分类从不替操作者删除记录。
- 存储记录上限默认 16、可配 `1..64`；统计所有状态；存量超限继续分类/授予，只拒绝新增。

**写入与权限。** 写入通过 `MultiRootRegistry.persist()`，先持久化再发布 scope。JSON envelope：

```json
{
  "unit": { "name": "multi_root_workspace", "version": 1 },
  "global": null,
  "tables": { "roots": { "<primaryKey>": { "roots": [] } } }
}
```

写入使用同目录随机临时文件、`0600`、file fsync、原子 rename、POSIX 父目录 fsync；backend root 缺失时创建 `0700`。打开缺失文件不创建；首次写入才物化。domain 版本严格相等；没有声明兼容版本或迁移，升 version 会让旧/新读者拒绝文件直到明确升级路径存在。

**迁移 1：canonical-key 复制。** v0.1.14 及更早用 canonical 拼写而非当前 origin 拼写。读取先看当前键，再在无当前键记录时看 `canonicalRoot(key)`；首次串行 `reclassify()` 把旧记录复制到新键，旧键保留不动。删除最后一个根时在新键写 `{ roots: [] }` 作为迁移标记；删除该空记录会让旧 canonical 条目复活已移除的授权。`probeAdd()` 明确不触发该迁移。

**迁移 2：Skills metadata。** `openDomain()` 在发布 listener 前运行 `migrateRootSkills`：为缺失的 `aliasId` 生成确定性值，为缺失的 `skillsEnabled` 生成默认值（只读记录默认 `false`）。已有但格式错误的值保留并 withheld，不覆盖；迁移写失败让 Skills withheld，未知持久化结果隔离到重启。

**降级安全。** domain 保持 version 1，因为上游 JSON backend 严格比较版本。旧 schema 会剥离未知 grant 键：只读或 fixed read-write 记录失去唯一 grant 字段 → `invalid`/不授予；legacy `recordedPath` 仍是可写/inherit 授予。fixed read-write 不得额外写 `recordedPath`，否则旧读者会升级为可写。

### 共享 authority 与 epoch

- Lease 默认 `$DSH_HOME/storages/multi_root_workspace.lock`；必须与物理 `sharedStorageRoot` 同介质，basename 精确。
- POSIX：父目录缺失创建 `0700`；`openSync(...,'w')` 创建空文件；非阻塞独占 `flock`；锁定 inode 必须仍匹配配置路径；锁文件故意不删除，保持稳定 inode。
- Windows：count-1 命名信号量；名称哈希物理父路径 + 锁 basename 并小写；零超时等待；释放恢复计数并关闭 handle。
- 无 TTL、heartbeat、PID 文件或 stale-lock 抢占；崩溃释放由内核负责。
- `operationEpoch` 每次成为 authority 时生成新 UUID；`operationRevision` 仅内存、owner 打开时从 0 开始，grant/相关 metadata 变化时递增，不持久化。远端 plane revision 同样内存。
- Worktree mapping 持久化 `registryEpoch` / `registryRevision` 作为清理绑定事实，reconcile 时重绑。

### Worktree sidecar

- 路径：`<promptsRoot>/<sha256(primaryKey)>.json`；目录名 `multi_root_workspace.worktree-prompts`。
- Schema：

```ts
{
  version: 1,
  revision: number,
  primaryKey: string,
  primaryRoot: string,
  ignored: Array<{ key, kind: 'worktree'|'main-checkout', path, addedAt }>,
  worktreeRoots: Array<{
    rootId, adminId, common, path, rootAddedAt, addedAt,
    mapRevision: number,
    registryEpoch?: string,
    registryRevision?: number
  }>,
  snoozes?: Array<{
    mode: 'until-new-worktree'|'until',
    until?: string,
    keys: string[],
    at: string
  }>
}
```

- 缺失 → 空 revision 0 文档；`version` 必须精确 1，`primaryKey` 必须精确匹配。
- 顶层未知字段忽略；`ignored`/`worktreeRoots` 的任一非法条目拒绝整份文档；提醒条目逐条宽容解析并丢弃非法项。
- 旧 `kind: 'git-common'` 读为 `main-checkout`，旧键保持惰性；旧单对象 `snooze` 读为一条记录。提醒记录上限 32，合并时丢最旧；wire 每记录 1–64 个 key。
- 写入：目录 `0700`；临时文件 `<target>.<pid>.<uuid>.tmp` 以 `0600` 打开；pretty JSON + 换行；file fsync、close、原子 rename；rename 失败会尝试删除临时文件，write/fsync 失败则可能遗留 `.tmp`；不做父目录 fsync。
- 只有 Registry owner 在串行队列内写；follower 经 IPC。缺失 `promptsRoot`、损坏或写失败 → 该 workspace memory-only 并告警一次；授权不受影响。
- Prune/rebind：mapping 只在 owner 快照的 `rootId`、canonical path 与 `rootAddedAt` 匹配时保留；epoch/revision 不匹配时重绑并递增 `mapRevision`；sidecar 从不删除 Registry 记录。删除清理要求映射匹配且路径缺失。

**技术债。** 读者只检查 `revision`/`mapRevision` 是 number，不校验有限/非负/安全整数；未知 `primaryRoot` 回退到传入根；owner-only 只靠创建模式，不在读取时复核 owner/mode。

### 远端 grant 域

- 文件 `<sharedStorageRoot>/multi_root_workspace_remote.json`；domain version 1，表 `grants`，键 `primaryKey(primary)`。
- Grant：

```ts
{
  environmentId: string
  rootId: string
  displayPath: string
  verifiedTarget: { kind: 'object'|'path', value: string }
  configVersion: string
  bindingDigest: string
  addedAt: string
  grantId?: UUID
}
```

- 严格记录 schema；未知 `access`、`mode` 或其他键使记录 invalid。
- `verifiedTarget.value` ≤512，`configVersion` ≤128，digest 精确 64 字符。
- 不持久化连接、密钥、凭据、准入 handle 或访问级别。
- 逻辑身份 `(primaryKey, environmentId, rootId)`；`grantId` 是持久 incarnation，旧记录回退 `addedAt`。
- binding digest 与 verified target 不变时 add 幂等；remove 删除匹配 grant；withhold 保留记录但写 `'0'.repeat(64)`，使旧读者也 withhold。
- 实时状态：无当前 binding → `revoked`；binding 存在但 digest 不同 → `withheld`；相同 → `registered`。
- 远端域只在同一本地 Registry lease/epoch 下打开；失败只降级远端。远端 grant 从不进入本地 scope 或本地根记录。

### 个人 SSH 存储

**配置与绑定。**

- 环境 schema v2：`schemaVersion`、`revision`、`environments[]`；环境含 ID、平台 linux/darwin、endpoint、credential union、host key、helper、可选 exec/transfer。
- 绑定 sidecar schema v1：`schemaVersion`、`revision`、`bindings[]`，复用严格 binding schema。
- 读取接受 v2 拆分或旧 v1 合并文档；旧 per-environment `workspace` 丢弃，永不变成根。拆分 revision 取两半最大值；拆分读取在绑定后重读环境字节以检测不一致。
- 写入验证完整 v2 配置与语义 manifest；一个内核 lease `<canonicalDir>/<configBasename>.lock`；对当前有效 revision 做 CAS；拆分存储一次只改一半，改两半拒绝；变更的拆分保存要求 revision 增大；绑定先于环境文件写。
- POSIX：文件普通非符号链接、当前 uid、`mode & 0o077 === 0`；直接父目录 real directory、当前 uid、非 group/other 可写；不得位于已绑定本地主根内；父目录缺失才创建 `0700`。快照缓存键含两文件与父目录的 dev/ino/size/mtime/mode/uid。
- Windows：只接受 drive-absolute 本地 NTFS；拒绝 UNC/设备/reparse；相对 pinned directory handle 打开；每次 open 重新证明 owner 与 DACL；每次读复核同 handle 身份、时间戳、大小、link count 与路径绑定；文件必须普通、单链接、非 reparse；读写上限 8 MiB；无 stat cache；缺失 store 目录读为空；首次写只在既有祖先下创建缺失的直接 store 目录；既有不安全目录永不 adopt/repair。
- Windows 创建描述符 `O:<owner>D:P(A;;FA;;;<owner>)`；接受的 live DACL 必须 protected、有 DACL、无继承 ACE、仅标准非继承 ACCESS_ALLOWED、SID 允许当前 owner / SYSTEM / Administrators，且 owner 有真实 grant。写入 stage、flush、同 handle 读回，再 no-replace 或 checked private replacement；未知发布结果拒绝并要求重载。

**Windows 旧默认路径迁移。**

- 源：旧默认 `<storages>/multi_root_workspace.remote-personal.json`；目标：内置新默认 `<storages>/multi_root_workspace.remote/personal.json`。
- 只在 Windows、目标恰为由同一 home 派生的内置默认时运行；显式自定义 `personalPath` 永不初始化/覆盖。
- 已提交目标配置始终优先，之后不再查旧文件。旧文件必须通过正常受保护读取与 schema 校验。
- 先持旧管理/配置 lease，再取目标 lease；取目标锁后重读旧字节。
- 复制顺序：绑定 sidecar → initiator sidecar（缺失时）→ 个人配置（最后，作为提交点）。
- 相同已复制文件幂等；目标绑定 stale/相等 revision 可从校验过的旧字节协调；更新目标绑定拒绝迁移；已有目标 initiator 偏好优先；旧文件保留；中断可恢复。
- **不迁移**凭据、派生 managed config/known_hosts/Link、WSL 客户身份、Bridge 部署记录。拒绝码 `migration-required` / `migration-failed`，诊断不含路径。

**凭据存储。**

- 根 `0700`、当前 uid；`credentials.json` `0600`；`keys/<id>` `0600`、`.pub` `0644`；`secrets/<id>` `0600`。
- 元数据：`{id,label,kind:'key'|'password',publicKey?,fingerprint?,createdAt,purpose?,environmentId?,secretFile?}`；`secretFile` 仅内部记录。
- POSIX 是未版本化数组，无运行时记录校验；合法但非数组的 JSON 读为空；语法损坏的 JSON 会抛错，最终可能成为 `panel/internal`。Windows 严格、唯一 ID、标签 ≤128、排除 `secretFile`；私钥 ≤128 KiB、密码 ≤16 KiB。
- 变更由 `credentials.json.lock` 串行；Windows add 以元数据提交点为最后；secret 字节从不过 RPC。

### 其他持久状态

- **Auto Review** 没有插件自有 sidecar 或版本化记录；启用状态是 Loader 行在 profile 中的 `{id, disabled}` 覆盖，由 `pluginManager.setPluginEnabled` 写入。插件不定义该 profile schema 或存储路径。
- Worktree/Remote 开关使用上游 Settings 持久化；插件不拥有 Settings 文件格式。
- Worktree 发现直接读取 Git index 二进制，不持久化。接受 `DIRC` v2/3/4，拒绝 split（`link`）、sparse（`sdir`）、未知必需扩展、目录条目、非法 UTF-8 与穿越路径。

## 来源与验证

- 本地域：`src/registry.ts`（`DOMAIN_NAME`、`multiRootDomainSpec`、`persist`、`reclassify`、canonical-key 迁移、Skills 迁移、降级注释）、`src/roots.ts`、`src/skills/metadata.ts`、`src/compat/authority-storage.ts`、`src/compat/storage-zod.ts`。
- Authority：`src/registry-lease.ts`、`src/registry-lease-win32.ts`、`src/authority/native.ts`、`src/authority/protocol.ts`。
- Worktree sidecar：`src/worktrees/sidecar.ts`、`src/registry.ts`、`cordis.patch.yml`。
- 远端域与 manifest：`src/remote/records.ts`、`src/remote/plane.ts`、`src/remote/manifest.ts`、`src/remote/protocol.ts`。
- 个人 SSH：`src/remote/personal/{config,credentials,windows-credentials,windows-config-file,windows-store-migration,windows-bridge-deployment}.ts`、`src/compat/windows-{private-file-security,file-io}.ts`、`src/remote/initiator/{settings,wsl-runtime,wsl-deployment}.ts`。
- 测试入口：`tests/registry.spec.ts`、`tests/registry-lease.spec.ts`、`tests/shared-registry.spec.ts`、`tests/authority-native.spec.ts`、`tests/worktrees-sidecar.spec.ts`、`tests/worktrees-owner.spec.ts`、`tests/remote-registry.spec.ts`、`tests/remote-manifest.spec.ts`、`tests/remote-personal.spec.ts`、`tests/windows-personal-store-first-start.spec.ts`、`tests/windows-ssh-credentials.spec.ts`、`tests/wsl-deployment.spec.ts`、`tests/credential-store-lease.spec.ts`。

本阶段只做源码与格式核对，没有运行测试、迁移或真实存储写入。

## 限制

- 两个插件域都声明 `invalidRecords: 'backup-and-skip'`，但选用的 `single` JSON unit 没有 `backupRecord`；按上游语义，损坏记录可能导致整个域打开失败，而不是被备份跳过。代码注释强于实际 backend 行为，属于待验证/待修文档的技术债。
- 没有 domain version 2 迁移；提升 version 会让旧/新读者拒绝文件，直到显式升级路径存在。
- 凭据元数据在 POSIX 上没有版本与严格校验，与 Windows 不对称。
- Windows 旧路径迁移只覆盖配置/绑定/initiator，不覆盖凭据、派生配置、WSL 身份或 Bridge 记录。
- 部署 manifest 没有显式文件大小上限；生产公共构建只使用 personal 模式。
- 上述测试入口是源码证据，不是本轮执行结果；未运行平台/live 存储验证。
