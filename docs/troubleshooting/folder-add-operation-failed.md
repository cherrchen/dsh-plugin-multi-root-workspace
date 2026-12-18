# 面板「添加附属工作区」只报“操作失败。”：组合只装了 browse 目录选择后端

## 症状

- Workspace Folders 面板一切正常：主根、附属根、`…` 菜单、移除都能用，`/workspace-folders` 命令也能登记目录。
- 点底部添加按钮 `+`（远端功能开启时是菜单里的「添加附属目录」）后，面板只弹一条通用告警“操作失败。”；系统目录选择器根本不出现。
- 告警里**没有**括号细节，因此看不出是哪一步失败。

## 根本原因

三层叠在一起：

1. 面板的添加流程调用 `ctx.uiWorkspace.pickDirectory()`，它在上游是 `directoryPicker.pick` Remote（`packages/client/ui-workspace/src/client/navigation.ts`），而 `DirectoryPickerController.pick` 用 `requireCapability('native', 'pick')` 准入——**只接受 `native` 后端**。
2. `dsh-host-directory-picker-auto` 在启动时按宿主事实只挂**一个**后端行（`native` 或 `browse`）。本机 Desktop 组合实际挂的是 `@deepseek-ai/dsh-host-directory-picker-browse`，于是 `pick` 一律以 `directory-picker/unavailable` 拒绝（消息形如 `directoryPicker.pick needs the native capability; the composed picker serves "browse"`）。
3. 这条拒绝在浏览器侧被 `navigation.ts` 重新抛成**普通 `Error`**（`directory picker failed: …`），`src/client/WorkspaceFoldersAction.tsx` 的 `asPanelError` 把它归一成 `code: 'fallback'`，即 `error.fallback`（“操作失败。”）；而 `errorHasDetail('fallback')` 为 `false`，所以 host 那句真正的原因被丢掉了——症状因此完全没有诊断信息。

顺带一提：`browse` 组合本来就不是缺陷，它服务于“远程浏览器看不到宿主屏幕”的场景；缺的是客户端在桌面壳里应该优先使用的那个本地桥。

## 诊断方法

1. 确认宿主实际挂了哪个选择器后端。`native` 与 `browse` 后端都是启动时由 `directory-picker-auto` 以 Loader 行挂载的运行时行，不在 profile 配置里，所以查配置文件看不到。用运行时目录读：

   ```text
   cordis_inspect(platform: "host", provider: "Config", method: "listConfigs",
                  input: { name: "@deepseek-ai/dsh-host-directory-picker-browse" })
   ```

   有结果就说明当前服务的是 `browse`——此时 `pickDirectory()` 必然失败，无需再猜 zenity/kdialog。

2. 确认页面是否带桌面壳桥。DSH Desktop 的 `mainWindow` 预加载脚本会注入：

   ```js
   window.__DSH_DIRECTORY_PICKER__ // { pick: () => ipcRenderer.invoke('dsh-next:directory') }
   ```

   其主进程实现是 `dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] })`，取消时返回 `null`。纯浏览器（`dsh web`）里没有这个对象。

3. 反例排查：若 `native` 后端已挂载、`zenity --version` 正常、`DISPLAY` 与 `WAYLAND_DISPLAY` 都在，则 `pick` 失败另有原因（zenity 非 1 退出码、被 abort、连接主体无该端点权限），此时才需要看 host 日志。

## 已验证的解决方案

`src/client/index.ts` 的选择器入口改为**桌面壳桥优先**（`desktopDirectoryChooser()`），缺席时才退回 `ctx.uiWorkspace.pickDirectory()`：

- 桥在页面里存在就调用 `pick()`，成功返回绝对路径，取消返回 `null`，与 `pickDirectory()` 的返回形状一致；
- 桥只经 Electron 主进程弹窗，既不需要宿主有 zenity/kdialog，也不受 `directory-picker-auto` 选了哪个后端影响；
- 这也是上游 `ui-directory-picker-native` 客户端自己的优先级（有 `__DSH_DIRECTORY_PICKER__` 就用桥，否则才用 `uiWorkspace.pickDirectory()`），本插件此前只接了后者。

纯浏览器页面行为不变：没有桥时仍走 `uiWorkspace.pickDirectory()`，`uiWorkspace` 缺席时添加按钮照旧不出现。

## 回归防护

- `tests/client-panel.spec.tsx` 的 “opens the desktop shell chooser when the page carries its bridge”：在 `globalThis.__DSH_DIRECTORY_PICKER__` 存在时点 `+`，断言桥被调用一次、信任确认层拿到的是桥返回的路径，且 `add` 请求带的是该路径。
- 无桥路径由同文件既有的添加流程用例覆盖（使用 `uiWorkspace.pickDirectory()` 的返回值 `/repos/picked`）。
