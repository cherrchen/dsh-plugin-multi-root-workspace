---
schema: 1
id: ts-windows-deny-broker-packaged-child
type: troubleshooting
status: current
lang: zh
date: 2026-12-08
---

# Windows deny broker：打包应用（MSIX 别名）子进程令牌不一致

## 症状

在 `danger-full-access` 且存在显式 `read-only` 根时，`pnpm smoke:behavior` / `smoke:journey` / `smoke:packed` 的 `ambientBattery` 全部失败：

```text
windows-acl-run: deny-token assignment refused:
ERROR:UnauthorizedAccessException:Child identity does not match its caller
```

同一进程里 v2 铸币与父系校验已通过，只有 `NtCompareTokens(callerToken, childToken)` 返回不等；`kernel:probe` 与以 `node.exe` 为子进程的 `tests/windows-native.e2e.ts` 不受影响。

## 适用范围

- Windows Host，B9 deny-token broker 路径（`danger-full-access` + 显式只读根）。
- 子进程二进制经 MSIX 执行别名解析，典型是 Store 版 `pwsh.exe`（`%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`）。
- `workspace-write` / `read-only` 走上游 `AclSandbox` 的直接受限令牌路径，不经过本 broker 的 compare；本条目不改变该路径的上游语义。

## 诊断

1. 确认失败发生在 broker 的 `AssignToChild`：`NtCompareTokens` 不等，runner 退出 127，stderr 前缀 `windows-acl-run:`。
2. 对比子进程二进制：`node.exe` 或 MSI/ZIP 版 `pwsh.exe` 通过，Store 别名 `pwsh.exe` 失败。
3. 检查别名解析：`Get-Command pwsh` 是否指向 `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`。
4. 复现：

```powershell
lib\windows-runner.js --mode danger-full-access --deny-root <dir> -- `
  "$env:LOCALAPPDATA\Microsoft\WindowsApps\pwsh.exe" -NoProfile -Command "..."
```

预期 127 + `packaged (MSIX/Microsoft Store)` 诊断；换成 `node.exe` 或便携 pwsh 即通过。

## 原因

`CreateProcessAsUserW` 对 MSIX 执行别名走打包应用激活路径，给子进程令牌加上包身份 security attributes。`NtCompareTokens` 按内核语义比较全部属性，打包属性令其返回不等。broker 按设计 fail-closed，不是误判。

候选“直接执行 `C:\Program Files\WindowsApps\...\pwsh.exe`”已在真机证伪：包内 exe 仍走打包激活，子进程仍带包身份。放宽 `NtCompareTokens` 会破坏身份边界，明确禁止。

## 解决方案

- 在 PATH 最前放**非打包** PowerShell：MSI 版 `C:\Program Files\PowerShell\7\pwsh.exe` 或 ZIP 便携版。`src/windows-deny.ts` 的 `assign` 回调会用 `GetPackageFullName` 探测子进程：`ERROR_INSUFFICIENT_BUFFER`（122）判定打包并抛出带包全名的诊断；`APPMODEL_ERROR_NO_PACKAGE`（15700）放行；其他错误拒绝。挂起子进程被终止。
- broker 安装与原生 e2e 需要提权；`tests/working-directory.e2e.ts` 与 journey 的“pwsh 看到另一仓库 diff”要在非提权 shell 跑，否则提权创建的 Administrators 属主目录会触发 git `dubious ownership`。
- UAC 过滤令牌：broker 只拒绝 `IsTokenRestricted`（restricting SID / write-restricted）与 `TokenIsAppContainer`；非提权 UAC 管理员 runner 放行，minted token 逐位镜像调用方 groups/privileges/label/auth id/session，不扩权。详见 ADR-0020 修订。
- 残余属主：提权会话创建的路径属主为 `BUILTIN\Administrators` 时，非提权受限 Full-access 会报 `deny ACL requires caller-owned path`；用 `icacls <path> /setowner <user> /T` 修正后可用。
- 残余硬链接：`$DSH_HOME` profile 的 `node_modules` 是 pnpm 全局 store 的硬链接；deny 遍历会写到共享 store 文件。`src/compat/windows-deny-preflight.ts` 在零副作用点做全根只读预检，任一普通文件 `links > 1` 或不可检查节点即 127 失败，不跳过。

## 验证与回退

- 复跑 `pnpm kernel:probe`、`tests/windows-native.e2e.ts`、`smoke:behavior` / `smoke:journey` / `smoke:packed`；确认 Store 别名被拒绝而 MSI/ZIP pwsh 通过。
- broker 生命周期用 `scripts/windows-broker/install.ps1` 安装、`verify-install.ps1` 验证；失败时卸载后回到非 broker 路径。
- 本条目迁移自 `.agent/note/windows-deny-broker-packaged-child.md`；历史细节仍可在该文件与 `git show 66522116:.agent/note/windows-deny-broker-packaged-child.md` 查阅。
