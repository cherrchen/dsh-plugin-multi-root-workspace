# Windows Personal Store 首次初始化与兼容性修复

## Goal

修复 Windows Host 上个人 SSH 存储（Personal Store）在正常 DSH 安装中无法初始化的问题：`$DSH_HOME/storages` 由 DSH 以普通继承 ACL 创建，而插件把个人配置直接放在该目录下并要求其直接父目录是"受保护 DACL"目录，导致所有读路径与写路径都以 `manifest-untrusted` / `the Windows SSH initiator selection is not inside a protected personal store` 失败。

修复后，普通 Windows 用户无需管理员权限、`icacls`、`chmod` 或手工预建目录，即可通过标准 DSH 产品流程完成首次初始化、发起端选择、保存、重启恢复与后续连接管理；POSIX 行为与存储合同不变。

## Background（源码与真机证据）

真机（Windows 11 x64，NTFS，DSH Desktop `0.2.2-rc.5`，`DSH_HOME=%USERPROFILE%\.dsh`）：

- `icacls %USERPROFILE%\.dsh\storages` 只有 `SYSTEM/Administrators/<当前用户>` 三个 `(I)`（继承）ACE，`AreAccessRulesProtected=False`。
- `$DSH_HOME/storages` 由上游 `@deepseek-ai/dsh-storage-json` 在首次 Host boot 时 `mkdir(..., {mode:0o700})` 创建；Windows 忽略 mode，DACL 继承自 `%USERPROFILE%\.dsh`。插件自己的 Registry lease（`registry-lease.ts:76-77`）也会先创建该目录。
- `cordis.patch.yml:106` 的默认 `personalPath = $DSH_HOME/storages/multi_root_workspace.remote-personal.json`，其 `win32.dirname` 正是 `storages`；`openWindowsPersonalFiles()` 对其执行 `openWindowsFileDirectory(parent,{requirePrivate:true})` → `assertPrivate(parent)` → 因 DACL 未受保护拒绝（`src/compat/windows-private-file-security.ts:84,98`）。
- 同一判定也吞掉了"目录不存在"与"目录存在但不可信"的区别：`createParent=false` 的读路径与已有非私有父目录的写路径都得到同一条 `manifest-untrusted`。

真实复现（`node --experimental-transform-types` 直接调用生产源码，只读真实 `$DSH_HOME`）：
```
loadWindowsInitiatorSelection(C:\Users\chenj\.dsh\storages\multi_root_workspace.remote-personal.json)
  => ManifestError code=manifest-untrusted
resolveWindowsInitiator(<same path>)
  => {"state":"refused","code":"manifest-untrusted","reason":"the Windows SSH initiator selection is not inside a protected personal store"}
```
这条 reason 即 Remote Control Plane 报错；Settings 投影同时给出 `selectionError.code=manifest-untrusted`。

现有 Windows 测试体系未发现该问题的原因：所有 Windows personal/host/admission 用例都先用 `savePersonalConfig` / `saveWindowsInitiatorSelection(on path under a fresh private dir)` 预建受保护父目录；产品探针 `probe-windows-product-journeys.mjs` 与 `probe-windows-connection-rpc.mjs` 也显式覆写 `personalPath` 并预建私有 `storages`（后者第 406-410 行）。`tests/patch.spec.ts:187` 只做字符串断言。因此从未有测试或探针使用"DSH 自己创建的普通继承 ACL `storages` + 默认路径"这一真实首次启动形状。

## Current State（修复前）

| 对象 | 默认路径 | 父目录保护 | 首次读 | 首次写 |
| --- | --- | --- | --- | --- |
| Personal config | `$DSH_HOME/storages/multi_root_workspace.remote-personal.json` | 要求 `storages` 私有 | 必然 `manifest-untrusted` | 必然 `manifest-untrusted` |
| Bindings sidecar | `<personal>.bindings.json` | 同上 | 同上 | 同上 |
| Initiator sidecar | `<personal>.initiator.json` | 同上 | 同上 | 同上 |
| Credential root | `$DSH_HOME/storages/multi_root_workspace.ssh` | 插件自己在 `storages` 内创建私有子目录（可行） | 缺失时由 `initialize` 创建 | 可行 |

## Scope

1. Windows 默认 personal store 改为插件专属私有子目录：`$DSH_HOME/storages/multi_root_workspace.remote/personal.json`；绑定 sidecar、发起端 sidecar、锁文件随之派生在同一目录。
2. 缺失存储 = 空/未选择状态（读语义），首次写安全创建受保护目录（幂等、跨 Host 并发安全）；存在但不可信仍 fail-closed。
3. 向后兼容迁移：旧 Windows 默认位置 `$DSH_HOME/storages/multi_root_workspace.remote-personal.json`（以及 sidecar）在受信任时迁移到新目录；不可信/损坏时拒绝自动采用并给出可操作诊断；旧数据不自动删除。
4. 诊断分类：区分缺失、非法路径、非 NTFS、目录初始化失败、所有者不符、DACL 继承、非受信 ACE、reparse point、原生安全 API 不可用、管理锁失败、迁移必需/迁移失败等；对外错误码保持兼容，UI 显示原因与恢复建议，Host 日志保留结构化诊断且不含路径/密钥。
5. Locale：8 种语言同步新增/更新诊断文案。
6. 测试：新增 RED→GREEN 首次启动形状回归（普通 `storages` ACL + 默认路径），并覆盖 AC 矩阵；更新受影响的既有测试。
7. 文档：ADR-0056 增补、SSH reference、troubleshooting、本计划与最终报告。

## Non-goals

- 不改 POSIX 默认路径/POSIX 个人存储语义（AC-15）。
- 不接管、不修复 `$DSH_HOME/storages` 的 ACL（AC-14）；不改共享 Registry store。
- 不改版本号、不支持矩阵、不 commit/push/merge/tag/release。
- 不引入 Broker / Windows Service / 权限代理 / 第三方安全依赖；不承诺同用户凭据隔离。
- 不改变 CAS、Registry Authority、Generation Retirement、Initiator Identity 语义；不改变 B/WSL 独立准入与"不自动回退"。
- 不把 credentialRoot 默认路径迁入新目录（保持既有 `$DSH_HOME/storages/multi_root_workspace.ssh`，避免 WSL guest store / Link 投影的无谓迁移；该目录本来就由插件私有创建）。

## Design

### 存储布局（仅 Windows 默认值改变）

```text
$DSH_HOME/
└── storages/                                  # DSH 共享目录：ACL 不动
    ├── session_projcache/ ...                 # DSH 自己的
    ├── multi_root_workspace.lock              # Registry lease（既有）
    ├── multi_root_workspace.ssh/              # 凭据根（既有默认，插件私有）
    │   ├── credentials.json
    │   ├── keys/  secrets/
    │   ├── ssh_config  known_hosts
    └── multi_root_workspace.remote/           # 新增：插件私有 personal store 目录
        ├── personal.json                      # personalPath（win32 默认）
        ├── personal.json.bindings.json
        ├── personal.json.initiator.json
        ├── personal.json.lock
        └── personal.json.management.lock
```

- POSIX 默认仍是 `$DSH_HOME/storages/multi_root_workspace.remote-personal.json`（不变）。
- `cordis.patch.yml` 用受支持的 `!!js process.platform === 'win32' ? ... : ...` 选择平台默认值；上游 bundle 已大量使用 `process.platform`，Loader 以 `with(ctx){eval(expr)}` 求值（已用真实 loader 代码验证）。
- 新增可选配置 `remoteEnvironments.legacyPersonalPath`（仅声明旧 Windows 默认位置），供迁移识别；显式自定义 `personalPath` 永远不迁移、不被默认初始化覆盖（AC-16）。

### 首次初始化语义

- `openWindowsPersonalFilesIfPresent(path)`：直接父目录不存在 → `undefined`（调用方映射为空/未选择）；存在 → 走既有 `requirePrivate` 全量证明；失败 → 带稳定 diagnostic 的 `ManifestError('manifest-untrusted')`。
- 读：initiator sidecar 缺失目录 ⇒ revision 0/unset；personal config 缺失目录 ⇒ 空 config/空 manifest（与 POSIX 缺失文件一致）。
- 写：沿用既有 `createParent` 路径——仅在直接父目录确实缺失时，在已存在且可打开的祖父母录内以内核保护 DACL 创建子目录（`createPrivateDirectory`），并发 `EEXIST` 容忍后重开证明；不 adopt、不 repair 已存在目录。
- 已存在但不可信/损坏：保持 fail-closed，返回精确 diagnostic 与固定文案（不含路径/SID/密钥）。
- 多 Host 并发：目录创建容忍 `EEXIST`；数据写入继续使用既有命名内核租约与 CAS；迁移在同一 management lock 下串行。
- 中断恢复：迁移先写 bindings/sidecar，最后写 personal config 作为提交点；重跑幂等；已存在的新状态不被覆盖。

### 迁移（仅 win32）

触发点：`refreshWindowsPersonal()`（SSH 开关打开后的 Host 刷新）与 Settings `status`/`sshInitiatorSelect`（即使开关未打开，投影前也尝试一次）。

判定顺序：
1. `personalPath` 不是新默认位置（或 `legacyPersonalPath` 未配置/相同）→ 不迁移（自定义路径 AC-16）。
2. 新 store 已有 personal config → 新状态优先，不迁移、不覆盖（AC-18）。
3. 旧位置无任何文件 → 正常空初始化。
4. 旧 store 受保护且 schema 合法 → 在 management lock 内把 personal config、bindings sidecar、initiator sidecar 以 no-replace 原子写复制到新 store；旧文件保留不删除；中断可重跑。
5. 旧 store 存在但父目录未受保护、文件 ACL 异常、schema 损坏 → 拒绝自动采用；状态 `migration-required`/固定原因；不创建也不删除旧数据；文档给出受控恢复步骤（用户确认后移除/修复旧文件或显式配置 personalPath）。
6. 迁移写失败 → `migration-failed`，不产生半可信新状态（config 提交点前失败可重试）。

旧 `credentialRoot` 路径不变，因此凭据、managed config、known_hosts、用户 `~/.ssh/config` Include 均保持有效；这也是选择“只迁移 personal 配置目录”的理由（最小必要复杂度）。注意 WSL guest 侧的个人 Link 标识包含 `personalPath` 哈希，因此历史上已建立 WSL 个人 Link 的用户在默认路径迁移后需要在所选发行版内删除 guest 侧旧 stable 记录后重新 Link；Host 不放宽 guest 一致性检查，恢复步骤写入故障排查文档。

### 诊断（对外错误码兼容）

- 新内部稳定分类（safe tokens）：`store-directory-missing`（非错误）、`store-parent-not-private`、`store-owner-mismatch`、`store-untrusted-ace`、`store-reparse-point`、`store-unsupported-filesystem`、`store-unsupported-platform`、`store-native-unavailable`、`store-native-failed`、`store-directory-init-failed`、`store-file-untrusted`、`management-lease-failed`、`migration-required`、`migration-failed`、`store-read-failed`。
- `ManifestError` 增加可选 `diagnostic`；Security 原语在拒绝点附带原因（不泄露 SID）。
- `WindowsInitiatorResolution.refused`、Settings `selectionError`、`RemoteStatus` 携带 `diagnostic`（strict schema 同步更新）；`manifest-untrusted` 等既有 code 不变。
- UI：Settings 发起端错误与远端状态在存在 diagnostic 时显示对应 locale 文案；无 diagnostic 时保持原文案。
- Host 日志：`warn('multi-root remote: windows personal store <stage> code=<code> diagnostic=<diag>')`，只含稳定 token，不含路径/SID/内容。

## Implementation

### Phase 1 — 安全原语与诊断分类
- `windows-private-file-security.ts`：`assertPrivate` 以稳定 reason 区分 owner/DACL 缺失/继承/非受信 ACE/owner grant 缺失/native 不可用/校验失败。
- `windows-file-io.ts` / `windows-path-guard.ts`：`openWindowsFileDirectory` 的拒绝路径附带稳定 reason（平台、文件系统、reparse、path guard、native）。
- `windows-config-file.ts`：`openWindowsPersonalFilesIfPresent`、缺目录检测、`untrusted` 带 diagnostic。
- `manifest.ts`：`ManifestError.diagnostic`。

### Phase 2 — 首次初始化语义
- `config.ts`：Windows 读快照缺目录 ⇒ 空快照；写路径不变。
- `windows-initiator-selection.ts`：缺目录 ⇒ unset。
- `windows-endpoints.ts` / `windows-management-config.ts`：读入口空语义；写入口继续要求/创建。
- `initiator/settings.ts`、`initiator/windows-selection.ts`、`plane.ts`：diagnostic 传播与固定原因。

### Phase 3 — 默认布局、迁移与状态
- `cordis.patch.yml`：win32 默认 `storages/multi_root_workspace.remote/personal.json`，新增 `legacyPersonalPath`。
- `plane.ts`：`RemoteConfig.legacyPersonalPath`；`refreshWindowsPersonal` 前置迁移；`migration-required`/`migration-failed` 状态。
- 新增 `src/remote/personal/windows-store-migration.ts`（迁移/幂等/锁/诊断）。
- `command.ts`：Settings status 前置迁移；select 前置迁移。

### Phase 4 — UI 与 locale
- `personal-contract.ts` / `ssh-client.ts` / `ssh-panel.tsx` / `panel-client.ts`：diagnostic 渲染。
- 8 个 locale 字典新增 `ssh.storeDiagnostic.*` 等键并通过 parity。

### Phase 5 — 测试与真机验证
- 新 RED 回归：普通继承 ACL `storages` + 默认路径（首次 load = unset；首次 save 创建私有目录；重启恢复；旁路不可信仍拒绝）。
- 迁移/并发/中断/诊断/ACL 篡改/reparse/自定义路径用例。
- 真实 Windows：隔离 `DSH_HOME`，真实 `dsh plugin add`、真实 Host、真实 Connection RPC Settings 通道，不预建 `storages`、不覆写存储路径；首次 status/select/save/restart。
- POSIX 回归：目标 spec + lint/typecheck/build/docs/pack。

## 实施与验证记录（2026-12-06）

- 代码：`windows-private-file-security.ts` / `windows-file-io.ts` 稳定 reason 分类；`windows-config-file.ts` 缺失目录=空/未选择语义 + `diagnostic`；`config.ts` Windows 读快照；`windows-initiator-selection.ts` 首读未选择；`windows-selection.ts`/`settings.ts` diagnostic 投影；新增 `windows-store-migration.ts`（默认路径限定、受保护读取、management lock 串行、sidecar 先/config 后提交、幂等/中断重跑、自定义路径不迁移）；`plane.ts` 刷新前迁移 + `migration-required`/`migration-failed` 状态与结构化日志；`command.ts` Settings 投影前迁移；`cordis.patch.yml` 平台默认与 `legacyPersonalPath`；`personal-contract.ts`/`panel-contract.ts`/`manifest.ts` diagnostic 字段；`ssh-panel.tsx` 诊断渲染；8 语言字典。
- 测试：新增 `tests/windows-personal-store-first-start.spec.ts`（15 用例，真实 NTFS/ACL/内核租约）；更新 `tests/patch.spec.ts`、`tests/remote-manifest.spec.ts`、`tests/windows-ssh-personal-config.spec.ts`、`tests/windows-ssh-initiator-selection.spec.ts`、`tests/client-ssh-panel.spec.tsx`、`tests/windows-ssh-credentials.spec.ts` 的旧默认值/通用文案断言。
- 真实产品：新增 `scripts/probe-windows-personal-first-start.mjs`，在隔离 `DSH_HOME`（不预建 `storages`、不覆写存储路径）、真实 `dsh plugin add`、真实 Host、认证 HTTP Settings 通道上验证 Windows OpenSSH 与 WSL Ubuntu 两条 lane：首次读=未选择、首次选择成功持久化、共享 `storages` ACL 不变、第二次 Host boot 恢复选择；完整输出与限制见[实施报告](./2026-12-06-windows-personal-store-bootstrap-report.md)。
- 最终门禁（同一次执行）：`lint`/`typecheck`/`compat:check`/`licenses:check`/`docs:check`/`build`/`pack:check`/`kernel:probe`（windows-acl ok）/`smoke:compose`（58）/`smoke:behavior`（123，1 环境跳过）/`smoke:journey`（98）/`smoke:packed`（122，1 环境跳过）全部 exit 0。全量 Vitest：3018 通过 / 677 跳过 / 1 失败；唯一失败 `tests/workflows.spec.ts` 在 pristine baseline worktree 同样失败（32/33），属本机网络/临时目录环境限制，非本变更回归。
- 结论：V1–V8 全部满足；AC 表见报告，AC-06/07/12/15/17/19 为 PASS WITH LIMITATIONS 或明确 NOT_RUN（真实 SSH fixture、浏览器点击、独立 Linux/macOS、非 NTFS、Bridge live 未执行）。

## Validation（退出条件）

| # | 条件 |
| --- | --- |
| V1 | 真机 RED：修复前默认布局首次读/写返回 `manifest-untrusted`，已留原始输出。 |
| V2 | 新默认布局下，普通继承 ACL `storages`：首次读 = unset/空，首次写创建受保护私有目录并成功。 |
| V3 | 存在但不可信/损坏的目录或文件仍被拒绝，且 diagnostic 准确。 |
| V4 | 旧受信任 store 迁移成功且幂等；不可信旧 store 给出 `migration-required` 且不自动采用/删除。 |
| V5 | 多 Host 并发/中断重跑无数据丢失、无覆盖。 |
| V6 | 真实产品：隔离 DSH_HOME 上首次 status/select/save/restart 全部通过，shared storages ACL 未被改动。 |
| V7 | POSIX 目标回归与 lint/typecheck/build/docs:check/pack:check 通过。 |
| V8 | AC-01~AC-20 逐项有证据或明确标注限制/阻塞。 |

## Risks

- 迁移只处理 Windows 旧默认位置；自定义路径不迁移（AC-16 设计如此）。
- 旧默认位置在真实产品中通常不可写（本 bug），"受信任旧 store"极少见；仍按合同实现并测试。
- `~/.ssh`（Windows OpenSSH managed Link 的目标）在普通 profile 中同样是继承 ACL，构成同一类"用户自有目录保护"问题；本计划先确认真实产品流程是否必须经过 Link，若必须则在本修复内给出受控方案或明确记录限制，不静默放宽个人 store 合同。
- 真实产品验证需要 `dsh plugin add` 安装四个 SSH peer；网络/缓存不可用时改用在进程内真实 Host + 已安装产物，并如实记录限制。

## Documentation Impact

- `docs/decisions/ADR-0056-windows-ssh-initiator.md`：Windows personal store 默认布局、首次初始化、诊断扩展与迁移决策。
- `docs/reference/ssh-remote-environments.md`：默认路径与新配置字段 `legacyPersonalPath`。
- `docs/troubleshooting/`：新增首次初始化/迁移诊断条目。
- 本计划 + 最终验证报告（`docs/plans/active/2026-12-06-windows-personal-store-bootstrap-report.md`）。
- 如有必要更新 `.agent/note/`（仅稳定、可复用知识）。

## Completion Criteria

- V1–V7 全部满足；AC-01~AC-20 结论有证据；
- 工作树仅包含本 bugfix 相关改动，未 commit/push；
- 最终报告给出 PASS / PASS WITH LIMITATIONS / FAIL / BLOCKED 判定与未验证事项。
