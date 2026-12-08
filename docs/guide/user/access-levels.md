---
schema: 1
id: guide-access-levels
type: guide
status: current
lang: zh
date: 2026-12-08
---

# 访问级别

[中文](./access-levels.md) ｜ [English](./access-levels.en.md)

## 用途与前提

每个附加根都有自己的访问级别。访问级别只决定写权限，不限制读取；新登记的根默认 `inherit`。本指南假设你已经登记了至少一个附加根；登记方法见[`/workspace-folders` 命令](./workspace-command.md)。

## 使用方法

| 访问级别 | `workspace-write` 会话 | `read-only` 会话 | `danger-full-access` 会话 |
| --- | --- | --- | --- |
| `inherit`（跟随会话） | 可写 | 拒写 | 不受限 |
| `read-only`（仅可查看） | 拒写 | 拒写 | 拒写（包括 Full-access） |
| `read-write`（工作区内修改） | 可写 | 可写 | 可写 |

切换方式：

- 命令：`/workspace-folders access <序号|路径> inherit|read-only|read-write`。
- 对话框：在「工作区目录」中打开某一行的访问权限菜单，选择级别；扩权时会要求确认。
- 扩权（改成 `inherit` 或 `read-write`）要求该根此刻可用；`missing` 或 `redirected` 的根需要先恢复。

## 行为与限制

- 权限变化只约束之后的调用与新进程。已经启动的进程和持久终端保留启动时的权限；需要新权限时重启终端。
- 用户在单次工具调用上批准 `danger-full-access` 时，这一次调用可以写原本只读的附加根，也不受 per-tool 封顶限制。它只影响这一次调用；存在拒写边界或 Registry 失权时，`$DSH_HOME` 保护与失权降级仍生效。
- **`$DSH_HOME` 保护不依赖提权。** Full-access 下只要存在任一拒写边界（登记的只读根、被工具封顶的成员，或 Registry authority 不可用），canonical `$DSH_HOME` 就进入 deny 集；非提权调用同样受保护，主根位于 home 内时 deny 胜出。一次性提权不能解除它。
- **Windows Full-access 局部拒写**需要管理员安装随包的 deny-token broker；Store/MSIX 版 `pwsh.exe` 会被拒绝，须使用 MSI/ZIP 版并让它在 PATH 中先于 WindowsApps 别名；升级插件后需重装 broker。
- **Linux Full-access 若有拒写边界**，即使上游选择 Landlock，也需要可用的 bubblewrap 来表达“除这些根外全部可写”；缺失 bwrap 时该组合在启动前失败关闭。
- 每个主根最多登记 16 个附加根。宿主配置 `maxAdditionalRoots` 可以提高到 64；超出的新增会被拒绝，已有登记不受影响。
- 宿主可以在 `multi-root-scope` 行配置 `toolAccess`，按工具永久封顶。例如 `{ bash: 'read-only' }` 让 bash 不能写任何附加根，但仍可写主根。
- 只读根开启 Skills 后仍然没有写权限；Skills 开关与访问级别相互独立。
- 只读是写权限限制，不是读隔离；读范围仍遵循 DSH 原生 fs 语义。
- Windows 的内核执行是 partial enforcement；网络与设备路径不能成为附加根。

## 故障排查

- 根标为 `missing` 或 `redirected` 时不能扩权：恢复目录后执行一次 `/workspace-folders list` 或刷新面板。
- `danger-full-access` 下只读根仍拒写：这是刻意行为；只有针对单次调用批准的一次性提权可以解除该次调用。
- 某个工具写不了附加根但其他工具可以：检查 `toolAccess` 是否对该工具封顶。
- 权限改了但已有终端仍可写：终端保留启动时快照，重启终端或新开进程。

## 相关文档

- [本地授权合同](../../contracts/local-authorization.md)：三态访问、工具上限与 Full-access 的完整不变量。
- [本地多根需求](../../requirements/local-workspace.md)：FR-LOCAL-003/005。
- [`/workspace-folders` 命令](./workspace-command.md)：登记、移除与刷新。
- [ADR-0013](../../decisions/ADR-0013-per-root-and-per-tool-access.md)、[ADR-0017](../../decisions/ADR-0017-three-state-root-access-and-sandbox-modes.md)、[ADR-0036](../../decisions/ADR-0036-approved-escalation-override.md)。
