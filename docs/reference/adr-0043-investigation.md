---
schema: 1
id: ref-adr-0043-investigation
type: reference
status: historical
lang: zh
date: 2026-11-16
---

# ADR-0043 调查与兼容核对（历史参考）

## 范围与适用版本

本附录保留 [ADR-0043](../decisions/ADR-0043-additional-root-preview-navigator-search.md) 在 2026-11-16 的实施期调查、复用面盘点与兼容分界；决策与约束以 ADR 正文为准。适用于 DSH `0.2.2-rc.2` 及以上，更早宿主零变化。

迁移前的状态行为：Accepted（2026-11-16 外部技术评审有条件通过；评审条件 F1–F3 已并入本 ADR 与本 ADR 的实施计划。P1–P4 已于 2026-11-16 在分支 `feat/additional-file-tree-search` 实施，P5 门禁与实机目检进行中）。

## 技术参考

### 插件现状（当前事实）


- `src/client/files-tree/navigator.tsx`：在预览头部 `sidebar.right.tab.document.actions` 注册不可见 occupant，
  按 `(paneId, root)` 接管 `aside[data-files-navigator]`；portal `FilesTree`，复刻 hold/reveal/滚动记忆与
  `replaceTab` 打开；`data-mrfw-navigator` 标记触发 `styles.ts` 的隐藏规则。
- `src/client/RootSwitcher.tsx`（Files 页）：**存在与预览接管同型的过渡帧缺陷**——搜索记录的 `stateKey` 取自
  `takeover`（旧根），而传给 `FilesPane` 的 `rootId` 取自 `selected`（新根），二者是两个独立 state；换根
  （含切到主根）的那一帧会以 B 的 rootId + A 的 query/filters 发出搜索，并把 A 的 key 写成 `pending` 后
  无人结算（v0.1.20 已发布缺陷，本轮一并修复）。
- `src/client/styles.ts`：接管期隐藏 aside 的 `[data-files-body]`、`div:has([data-files-search])` 与
  `[data-files-search-status]`；Files 页头再隐藏原生 `[data-files-search-toggle]`。
- `src/client/files-tree/pane.tsx`：`FilesPane` 是 Files 页签的插件搜索面（bar/status/results/notes/settings/
  keyboard、偏好、请求身份、隐藏项过滤、`data-mrfw-files-*` DOM）。它按 Files 页接线：bar 由页头 toggle 经
  `barOpen` 记录打开、打开文件走 `filesTree.openFile`、关闭设置回焦输入框、结果树不标记"当前文件"。
- `src/client/files-tree/adapter.tsx`：`createFilesTreeSurface` 已经为两个 owner（Files 页 actions 与预览
  document actions）组装同一个 `search` seat；`searchSupported()` 是结构探测
  （`remote.workspaceFiles.search` 是函数 + 面板通道存在）。
- `src/client/files-tree/FilesTree.tsx`：树体；`showHidden` 默认 `true`；焦点交接用
  `body.parentElement?.querySelector('[data-files-body]')` 判断被隐藏的原生 body 是否持有焦点。
- `src/client/files-tree/search-state.ts`：搜索记录按 `(tabId, root)` 存在 inject product，带请求身份与
  `forgetTab`；`tree-view.tsx` 的 `current` 需要 `ref`。
- Host：`src/files-search.ts` 的 `search` 端点已就绪（rootId → 刷新 Registry → 单次主根准入 → 帧内复核），
  `src/workspace-files.ts` 的 search 包装负责路由与扣留边界；本 ADR 不涉及 Host 改动。


### 调查记录（原 Investigation）

#### 预览模式的原生搜索契约（需要复刻的部分）

`FileNavigator` 只有一份实现，Files 页（`page: true`）与预览（`page: false`）的差异被压缩成少量分支：

1. **栏的可见性**：预览恒显示；Files 页由页头 toggle 打开。预览没有"收起栏"的入口。
2. **状态归属**：每个 pane 一份 `byPane[panel.id]`：`query`、`searchBarOpen`、`search`（`pending`/`result`）、
   结果树展开与滚动 offset。query 不持久化；关闭/重画导航树保留。
3. **请求**：trim 后非空才搜索；新查询/偏好变化 abort 旧请求；空白查询结束搜索回到树。
4. **结果视图**：结果树复用 `sidebar.files.tree` Factory，全展开、高亮 query、目录空级用
   `omitted: 'unmatched'` 抑制"空目录"行；上方 `aria-live` 状态行报结果数；结果树自己的展开与滚动独立于树。
5. **结果当前行**：预览的 `current` 由 `locateFile(resultTree, relativePath)` 计算；结果命中被预览文件时标当前行
   （`currentRef` 交给 face 的滚动判定，只有 reveal 结算后才滚动）。
6. **打开结果行**：走预览的 `onOpen`，即 `replaceTab`（新文件取代被预览文件所在的 tab）。
7. **笔记与失败**：空结果 + 过滤提示（hidden/excluded/ignored 组合）、截断、不完整、失败原因 + Retry；
   失败重试是显式 attempt，不是自动循环。
8. **设置浮层**：浮在导航树内、栏高之下；规则是草稿，关闭（magnifier/Esc/失焦/点击外部）时保存；
   `.gitignore` 开关立即保存；关闭后回焦 magnifier。
9. **隐藏项**：eye 默认关闭；列出的树与搜索请求同时跟随；打开后无重新列目录也能显示。
10. **键盘与 Escape**：Down 从输入进入首行，Up/Down 在行间移动，首行 Up 回到输入；Esc 先由设置浮层自己处理，
    再由栏处理清空查询；查询为空时栏不再拦截，让上游 face 的 document 级 Escape 关闭浮层导航树。
11. **命令边界**：`workspace.files`（桌面默认 Mod+P）由上游 face 聚焦搜索框；接管期原生框隐藏，
    本插件不注册快捷键（与 ADR-0041 D4 的已知边界同型）。

#### 插件已经具备的复用面

- **Host 传输与授权**：`search` 端点已通过 ADR-0041 落地并经过 review 修复（请求身份、记录所有权、
  错误码透传），无需新端点、新字段或新依赖。
- **搜索语义**：`pane.tsx` 已实现 3、4、7、8、9、10 的 Files 页版本（含 abort、请求身份复用、
  偏好 re-run、设置草稿、眼睛过滤、键盘移动）；`search-state.ts` 已实现记录与请求身份。
- **树与打开**：`FilesTree` 已具备 `reveal`/`saved`/`onScrollOffset`/`showHidden`；
  `TreeView` 已具备 `highlight`/`omitted`/`current`；导航接管已具备 hold/reveal/滚动记忆、
  `openFileIn`（replaceTab）。
- **门控**：`searchSupported()` 只认结构（`remote.workspaceFiles.search` 是函数 + 面板通道），不比较版本字符串。

#### 缺口与三个耦合点

1. **栏的可见性**：`FilesPane` 用 `state.barOpen` 决定是否画栏；预览必须常显且不写 `barOpen`。
2. **打开路由与当前行**：`FilesPane` 固定用 `onOpenFile`（Files 页的打开路径），也不计算结果当前行；
   预览需要 `replaceTab` 与 `"被预览文件在结果树中的当前行"`。
3. **焦点与包装层**：预览的 `FilesTree` 目前直接挂在 aside 下，焦点交接按"父节点即 aside"查找原生 body；
   一旦在中间加一层 pane 包装（为了画栏），这个查找会失效。关闭设置后的回焦目标（原生是 magnifier，
   当前 `FilesPane` 是输入框）也应一并对齐。
4. **两个 owner 的同一类过渡帧缺陷**：预览接管的根路径与根 id 来自两个 state（`root` / `takeover`）；
   Files 页的搜索 key 与 rootId 也来自两个 state（`takeover` / `selected`）。两者都会在换根那一帧产生
   "旧 key + 新 rootId" 的错配请求与无人结算的 `pending`。修复必须对两个 owner 用同一模式（D2）。

#### 兼容分界

| 能力 | 结构证据 | 缺席时 |
| --- | --- | --- |
| 预览导航接管 | `sidebar.right.tab.document.actions` 槽 + `aside[data-files-navigator]`（`0.2.2-alpha.3`+） | 不接管，全程原生 |
| 工作区搜索 | `remote.workspaceFiles.search` 是函数（`0.2.2-rc.2`+）+ 面板通道 | 有面板通道时保持今天的接管形态（portal `FilesTree`，不画插件搜索面）；**无面板通道时导航接管本身不存在**（`navigator.tsx` 的根解析需要 `panel`），导航树全程原生 |

两者同时成立才出现新行为，因此实际生效范围是 **DSH `0.2.2-rc.2` 及以上**；更早宿主零变化。


## 来源与验证

- 上游事实按本地只读 tag 对照核对，语义基线 `0.2.2-rc.3`（方法同 `docs/reference/dsh-0.2.2-migration.md`）。
- 插件现状与缺口来自 2026-11-16 实现核对（`src/client/files-tree/`、`src/client/RootSwitcher.tsx`、`src/files-search.ts`）。

## 限制

- 本附录是点时间快照，不替代当前兼容矩阵与实现。
- 兼容分界只描述结构探测结果，不构成版本字符串比较。
