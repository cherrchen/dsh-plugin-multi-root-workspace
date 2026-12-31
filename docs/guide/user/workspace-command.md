---
schema: 1
id: guide-workspace-command
type: guide
status: current
lang: zh
date: 2026-12-23
---

# 命令：管理附加根

[中文](./workspace-command.md) ｜ [English](./workspace-command.en.md)

## 用途与前提

`/workspace-folders` 是附加根的文本入口，Web、Desktop 与 headless 都可用；不带参数等同 `list`。`/add-dirs` 是 `add` 的快捷命令。本指南假设 DSH 宿主在支持矩阵内且插件已安装；安装见[安装指南](../installation.md)。

## 使用方法

```text
/workspace-folders [list]                                                   # 列出主根与附加根（含每根权限与状态）
/workspace-folders add <absolute path> [--inherit|--read-only|--read-write] # 不带路径时打开目录选择器；新登记默认 inherit
/add-dirs [absolute path] [--inherit|--read-only|--read-write]              # /workspace-folders add 的快捷命令
/workspace-folders remove <order|path>                                      # 序号即 list 输出的编号
/workspace-folders revoke <order|path>                                      # 撤销该根的授予（与 remove 同一写路径）
/workspace-folders access <order|path> inherit|read-only|read-write         # 切换访问级别
/workspace-folders alias <order|path> [alias]                               # 不带别名则清除已有别名
/workspace-folders alias-id <order|path> <kebab-case>                       # 编辑 Skills 的稳定命名空间
/workspace-folders skills <order|path> on|off                               # 单独开关该根的 Skills
/workspace-folders sort <order|path> [before <order|path>]                  # 调整附加根顺序
/workspace-folders reveal <order|path>                                      # 在文件管理器中显示
/workspace-folders restore <selection>                                      # 受信选择提交；无本地交互时拒绝
/workspace-folders confirm <plan>                                           # 仅受信 Host 交互可确认计划
/workspace-folders cancel <plan>                                            # 取消未知计划并保持零副作用
/workspace-folders isolate-profiles [--apply]                               # 检查（--apply 则写入）profile 的依赖导入方式
/workspace-folders help                                                     # 查看命令帮助
```

### 添加根

- 不带路径时打开系统目录选择器（宿主提供时）；也可以只给权限参数，例如先输入 `/workspace-folders add --read-only`，再选目录。
- 路径可以带引号，`~` 会展开为家目录。登记前会 canonical 化：重复、嵌套在已有根内部、主根本身，以及 `$DSH_HOME`、Registry 存储目录等受保护路径都会被拒绝。
- 新登记默认 `inherit`，跟随会话的沙箱模式。

### 引用某个根

`remove`、`revoke`、`access`、`alias`、`alias-id`、`skills`、`sort`、`reveal` 都接受 `序号|路径`。序号就是 `list` 输出的编号，路径可以带引号。

- `alias` 修改显示别名，仅影响列表展示；不带别名参数时清除。
- `alias-id` 修改 Skills 的调用前缀，必须唯一、kebab-case、最长 48 字符。
- `skills` 只控制该根是否提供 Skills，不改变写权限。
- `access` 切换访问级别；扩权（改成 `inherit` 或 `read-write`）要求该根此刻可用。
- TUI 的键盘命令面与 Web/Desktop 共用同一 Registry：`confirm`/`restore` 在没有受信本地交互时不会确认计划，`cancel` 对未知计划返回固定错误且不写入；这些拒绝不改动根列表或 Profile。

## 行为与限制

- `list` 显示主根与每个附加根的路径、显示别名、访问级别与状态，以及已登记数量与当前模式下可写的数量。
- 目录暂时不存在（`missing`）或被替换成指向别处的链接（`redirected`）时，登记保留但暂不授予。只有恢复登记时的原 canonical 目标，执行一次 `list` 或刷新「工作区目录」才会自动恢复；若要把授权改到新目标，必须先 `remove` 再 `add`，刷新不会转移授权。
- 命令输出固定为英文，因为宿主侧命令处理没有界面语言信息；对话框文案跟随界面语言。
- `isolate-profiles` 默认只检查 `$DSH_HOME` 下各 profile 的 `packageImportMethod` 并扫描依赖链接；`--apply` 把 `packageImportMethod: copy` 写入每个可修复 profile 的 `pnpm-workspace.yaml`。它不删除 `node_modules`，也不重装依赖；已有硬链接需按报告重新安装后才会变成副本。

## 故障排查

- 看到 `invalid-ref: unknown subcommand` 时，请运行 `/workspace-folders help` 查看可用子命令。普通命令与受管命令的错误提示都不回显输入路径、参数或异常原文。普通命令可附带固定的英文操作指引，正常的根列表仍显示登记路径。
- `duplicate` 表示该根已登记，可运行 `/workspace-folders list` 核对。遇到 `authority-disconnected` 时，先重新连接并核对变更结果，再决定是否重试，避免重复提交。

- 出现 `Root registry unavailable` 时，请先检查安装状态、登记配置和存储可用性。若确认另一 DSH 进程占用登记存储，请关闭该进程。排除故障后再执行命令或点「重试」。
- 根显示 `missing` / `redirected`：只有恢复登记时的原 canonical 目标才会在再次 `list` 后自动恢复；若要把授权改到新目标，必须先 `remove` 再 `add`，`refresh`/`list` 不会转移授权。登记不会被自动删除。
- 扩权被拒：该根此刻不可用，或访问级别变更需要确认；先恢复根再重试。
- `isolate-profiles` 报告 INCOMPLETE：存在无法检查的目录/文件，结论无效，不能视为干净通过；先消除或修复不可检查项，再重跑。

## 相关文档

- [访问级别](./access-levels.md)：三态权限、工具封顶与 Full-access。
- [本地授权合同](../../contracts/local-authorization.md)：授权不变量。
- [根注册表合同](../../contracts/root-registry.md)：刷新、状态与多 Host。
- [安装指南](../installation.md)：支持矩阵与组合。
- [ADR-0027](../../decisions/ADR-0027-revive-target-and-protected-paths.md)：受保护路径与 revive 目标。
