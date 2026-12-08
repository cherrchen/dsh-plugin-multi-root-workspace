---
schema: 1
id: guide-worktree-suggestions
type: guide
status: current
lang: zh
date: 2026-12-08
---

# Worktree 附加根建议

[中文](./worktree-suggestions.md) ｜ [English](./worktree-suggestions.en.md)

## 用途与前提

主根本身是 Git worktree 根时，插件会发现同一仓库的其他 worktree，并把它们作为候选，等你确认后登记为附加根。如果会话本身是 linked worktree 且处于 `workspace-write`，该仓库的主 checkout 也会作为候选出现在同一张卡片里。

发现只读取 Git 元数据（`.git` 指针、admin、common 的 config/HEAD/index 与祖先链），不启动 Git 子进程，也不会自动添加或删除根。该能力实验性、默认关闭。

## 使用方法

1. 在侧栏「插件」→ Multi-root Workspace 详情页 → 设置卡 → **启用 Worktree 附加根建议**。
2. 有候选时出现常驻卡片：选择「查看」或「稍后提醒」（直到出现新 worktree / 7 天后 / 30 天后）。
3. 在确认框中逐行查看路径、检测到的分支与权限；权限默认 `inherit`，可逐行改为只读或读写；候选多于一个时可勾选多个。
4. 确认后登记是 workspace 级的；同一 workspace 的其他可读写会话也会获得所选权限。

## 行为与限制

- 卡片右上角的关闭按钮只关闭本次提示，重启后会重新出现；在确认框中选择「永久不再提示」才会长期忽略。
- 提示关闭后，可以从「工作区目录」对话框的「重试」旁打开「Worktree 建议」再次查看。
- 主 checkout 行会额外说明它的范围：主 checkout 源码树、共享 config/hooks/refs/objects 与所有 worktree 的 admin 数据，可能影响同仓库的其他 checkout。若主 checkout 使用 `--separate-git-dir`，候选路径可能只是 store 的父目录而非真正 checkout，确认框会披露该歧义，请核对所见路径。
- 确认时会在串行队列中再次校验；等待期间绑定的目录身份、Git 元数据指针或绑定 admin HEAD 变化会使该项失效，其余项继续处理。仅主 checkout 的 common HEAD 分支切换不会使在飞确认失效（common HEAD 仅用于展示）；linked primary 或候选 worktree 的绑定 admin HEAD 变化仍会使该项失效。
- `danger-full-access` 会话不显示该提示；`read-only` 会话只会出现普通 worktree 候选，主 checkout 不会出现。
- 关闭设置后停止发现、提示与专用清理；已经登记的根仍按普通根管理。
- worktree 被删除或移动后，对话框会显示徽标，但不会自动清理。专用清理只针对 B 类受跟踪 worktree 根；手动根与 A 类主 checkout 根走普通 Remove。只有登记路径被确认缺失、且登记身份未变时，才提供清理入口；清理需要在覆盖对话框的确认框中确认。清理前，同一路径出现的新目录可能继承旧授权，确认框会披露这个风险。

## 故障排查

- 没有出现建议：主根不是 Git worktree 根、设置未开启，或当前是 `danger-full-access` 会话。
- 某个 worktree 不在候选：它可能属于不同 common、是 submodule、bare 派生、`--separate-git-dir` 主 checkout 本身，或其他 inactive 布局。由 `--separate-git-dir` 主 checkout 派生的 linked worktree 仍可出现 B 候选。
- 确认后没有登记：等待期间绑定的目录身份、Git 元数据指针或绑定 admin HEAD 变化使该项失效；仅主 checkout 的 common HEAD 分支切换不会使在飞确认失效，linked primary 或候选 worktree 的绑定 admin HEAD 变化仍会。重新打开建议再确认。
- 清理入口不出现：只有确认缺失且身份匹配的根才可清理；普通 Remove 仍可用。

## 相关文档

- [访问级别](./access-levels.md)：候选默认 `inherit` 的含义。
- [本地多根需求](../../requirements/local-workspace.md)：FR-LOCAL-013。
- [ADR-0039](../../decisions/ADR-0039-worktree-aware-root-suggestions.md)、[ADR-0045](../../decisions/ADR-0045-worktree-cleanup-panel-ui.md)。
