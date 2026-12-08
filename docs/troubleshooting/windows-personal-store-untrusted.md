---
schema: 1
id: ts-windows-personal-store-untrusted
type: troubleshooting
status: current
lang: zh
date: 2026-12-08
---

# Windows 个人 SSH 存储首次初始化报「远端配置文件路径或权限不可信」

## 症状

- 普通 Windows DSH 安装（全新安装或升级后），打开插件设置中的 SSH 发起端或启用个人 SSH 后，UI 显示「远端配置文件路径或权限不可信。」。
- Remote Control Plane 状态为 `platform-deferred`，`code = manifest-untrusted`，理由为 `the Windows SSH initiator selection is not inside a protected personal store`；Settings 投影同时返回 `initiator.selectionError.code = manifest-untrusted`。
- 首次选择发起端或保存个人连接时，同样以 `manifest-untrusted` 失败；`$DSH_HOME/storages` 下不会产生插件的个人存储文件。
- 用户通常没有管理员权限，也没有手工运行过 `icacls`。

## 适用范围

Windows Host 的个人 SSH 存储首次初始化或升级迁移。

## 诊断

1. 查看共享目录的 ACL（只读）：

   ```powershell
   icacls "$env:USERPROFILE\.dsh\storages"
   ```

   正常 Windows 安装只显示三条带 `(I)` 的 ACE：`SYSTEM`、`BUILTIN\Administrators`、当前用户。DACL 未 protected。

2. 查看 Host 日志中的稳定诊断（不含路径）：`multi-root remote: windows personal store refused code=<code> diagnostic=<token>`。Settings 中若选择错误提示出现，也可以从 `selectionError.diagnostic` 读到同一个 token。

3. 常见 token 与含义：

   | diagnostic | 含义 |
   | --- | --- |
   | `store-parent-not-private` | 存储目录或共享父目录的 DACL 是继承的/不是仅所有者受保护 |
   | `store-owner-mismatch` | 存储目录属于其他账户 |
   | `store-untrusted-ace` / `store-file-untrusted` | 目录或文件向非受信主体授权、含异常 ACE、多硬链接或非普通文件 |
   | `store-reparse-point` | 路径经过 junction/reparse point |
   | `store-unsupported-filesystem` | 个人存储不在本地固定 NTFS 卷 |
   | `store-unsupported-platform` | 受保护存储只支持 Windows x64/arm64 |
   | `store-native-unavailable` / `store-native-failed` | 原生 Windows 文件安全 API 不可用或校验失败 |
   | `store-directory-init-failed` | 无法在已存在父目录内安全创建私有目录 |
   | `store-invalid-path` | 配置路径不是规范的本地文件路径 |
   | `store-read-failed` / `store-write-failed` / `store-busy` | 读写失败或临时占用，可重试 |
   | `migration-required` | 旧位置存在个人存储但未通过保护/schema 校验，未导入 |
   | `migration-failed` | 迁移写入失败；旧文件保持不变 |

## 原因

修复前，Windows 默认 `remoteEnvironments.personalPath` 为 `$DSH_HOME/storages/multi_root_workspace.remote-personal.json`，其直接父目录是共享的 `$DSH_HOME/storages`。该目录由上游 `dsh-storage-json` 在首次 Host boot 时以 `mkdir(..., { mode: 0o700 })` 创建；Windows 忽略 POSIX mode，DACL 继承自 `%USERPROFILE%\.dsh`，因此每个 ACE 都带 `(I)` 且 DACL 不是 protected DACL。

插件把个人存储直接打开为 `openWindowsFileDirectory(parent, { requirePrivate: true })`，要求父目录所有者是当前用户、DACL 受保护、且每个 ACE 都是对当前用户/SYSTEM/Administrators 的非继承授权。共享 `storages` 永远无法满足该合同，于是第一次读取发起端边车与第一次保存都以 `manifest-untrusted` 失败。同一判定还吞掉了“目录不存在”与“目录存在但不可信”的区别，导致全新安装没有任何可用的初始化路径。

这不是权限被外部篡改；是插件默认布局与上游共享存储所有权的冲突。现有 Windows 测试与产品探针都在测试前预建了受保护父目录，因此没有覆盖真实的首次启动形状。

## 解决方案

- **升级到包含本修复的版本后重新启用 SSH。** 首次读取会把缺失的插件私有目录当作“未选择/空配置”；首次选择或保存会在已存在的共享 `storages` 内创建 `multi_root_workspace.remote` 并施加所有者保护 DACL。无需管理员、`icacls`、`chmod` 或手工预建目录。真实 Windows 产品旅程（隔离 `DSH_HOME`、真实 `dsh plugin add`、真实 Host、真实 Connection RPC Settings 通道、两次 Host boot）已验证首次读取为未选择、首次选择成功、重启恢复，且共享 `storages` ACL 字节不变。
- **旧版本留下的受保护个人存储。** 若旧 Windows 默认位置存在且其父目录确实受保护、内容通过 schema 校验，Host 会在 Settings 投影/刷新时做一次幂等迁移，把个人配置、绑定与发起端边车复制到新目录；旧文件保留。迁移中断可重跑，已存在的新状态不会被覆盖。
- **旧位置存在但不可信（最常见的真实情况是它从未被成功写入）。** Host 返回 `migration-required` 并保持 fail-closed，不会采用或删除旧文件。先确认旧文件是否仍有价值；如果不需要，移走/删除旧文件后重新打开 SSH 设置即可完成全新初始化。若需要保留，请先把旧位置所在目录修复为仅当前用户可访问，或用显式 `remoteEnvironments.personalPath` 指向一个已存在的受保护目录（显式路径不会被默认初始化或迁移覆盖）。
- **不要**为了让错误消失而把 `$DSH_HOME/storages` 或整个 `%USERPROFILE%\.dsh` 的继承 ACL 改成受保护 DACL：该目录由上游 DSH 与其他插件共享，插件也从不接管它。
- **WSL 个人 Link 的恢复。** 历史版本若已在所选 WSL 发行版内建立个人 Link，guest 侧记录的个人存储标识包含 `personalPath` 哈希；默认路径迁移后旧标识不再匹配，托管 WSL 环境会报 `ssh-config-not-linked`。在所选发行版的 Linux shell 中删除 `~/.ssh/.dsh-personal/ssh_config`（必要时删除整个 `~/.ssh/.dsh-personal/`）后，在面板中重新执行一次 Link；Host 不会自动放宽 guest 侧一致性检查。

## 验证与回退

### 验证记录

- 回归测试：`tests/windows-personal-store-first-start.spec.ts`（真实 NTFS、真实 ACL、真实内核租约）覆盖首次读空状态、首次写创建保护目录、共享 `storages` ACL 不变、普通目录/放宽 ACL/junction 拒绝、受信旧存储迁移与幂等、中断恢复、并发初始化、不可信旧存储 `migration-required`、自定义路径不被迁移，以及迁移先于 Settings 发起端 CAS。
- 真实产品探针：`scripts/probe-windows-personal-first-start.mjs`（Windows OpenSSH 与 WSL Ubuntu 两条 lane；隔离 `DSH_HOME`、真实 `dsh plugin add`、真实 Host、真实认证 HTTP Settings 通道）。完整证据与限制见[实施报告](../plans/active/2026-12-06-windows-personal-store-bootstrap-report.md)。
