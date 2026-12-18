# 面板「添加附属工作区」只报“操作失败。”或目录选择器不可用

## 症状

- Workspace Folders 面板一切正常：主根、附属根、`…` 菜单、移除都能用，`/workspace-folders` 命令也能登记目录。
- 点底部添加按钮 `+`（远端功能开启时是菜单里的「添加附属目录」）后，系统目录选择器没有出现，面板只弹通用告警“操作失败。”；或选择器打开失败后没有可继续的路径。
- 面板在旧宿主上可能只退回手输路径，因为该版本还没有可复用的目录选择 Factory。

## 根本原因

1. 面板旧实现直接调用 `ctx.uiWorkspace.pickDirectory()`，它在上游是 `directoryPicker.pick` Remote（`packages/client/ui-workspace/src/client/navigation.ts`），而 `DirectoryPickerController.pick` 用 `requireCapability('native', 'pick')` 准入——**只接受 `native` 后端**。
2. `dsh-host-directory-picker-auto` 在启动时按宿主事实只挂**一个**后端行（`native` 或 `browse`）。当它选中 `browse`（Linux 无 chooser 或显示环境、配置了可信远程主机、SSH 启动等）时，`pick` 一律以 `directory-picker/unavailable` 拒绝。注意：DSH Desktop 在默认的 macOS / Windows 本地组合下通常解析为 `native`，并不是固定 `browse`。
3. 这条拒绝在客户端被 `navigation.ts` 重抛成普通 `Error`（`directory picker failed: …`），面板旧实现经 `asPanelError` 把它归一成 `code: 'fallback'`（“操作失败。”）；`errorHasDetail('fallback')` 为 `false`，Host 给出的真实原因因此完全不可见。
4. 上游从 DSH `0.2.3-alpha.4` 起提供 root-scope 的 `directory.browser` Component Factory，统一承接 Host 选定的 native / browse 交互、Desktop 预加载桥以及访问门控。面板此前没有渲染它，所以即使组合里有正确的选择器也无法使用。

## 诊断方法

1. 确认宿主实际挂了哪个选择器后端。`native` 与 `browse` 后端都是启动时由 `directory-picker-auto` 以 Loader 行挂载的运行时行，不在 profile 配置里，所以查配置文件看不到。用运行时目录读：

   ```text
   cordis_inspect(platform: "host", provider: "Config", method: "listConfigs",
                  input: { name: "@deepseek-ai/dsh-host-directory-picker-browse" })
   ```

   有结果说明当前服务的是 `browse`。也可用 `native` 包名做同样检查。

2. 确认已支持版本：可复用的 `directory.browser` Factory 只在 DSH `0.2.3-alpha.4` 及以上存在。更早的受支持 0.2.x 组合会退回旧的 `uiWorkspace.pickDirectory()`；如果那里仍是 `browse`，面板会打开手输绝对路径入口，而不是再次卡在通用错误上。

3. 反例排查：若 `native` 后端已挂载、`zenity --version` 正常、`DISPLAY` 与 `WAYLAND_DISPLAY` 都在，则选择器失败另有原因（zenity 非 1 退出码、被 abort、连接主体无该端点权限），此时需要看 host 日志。

## 已验证的解决方案

面板不再自行读取桌面壳桥，也不自行决定 native/browse：

- 面板通过 slot 渲染器提供的 `renderFactorySlot` 渲染上游 root-scope `directory.browser` Factory（`src/client/directory-browser.ts` 与 `WorkspaceFoldersAction.tsx`），并把 `open` / `busy` / `onPicked` / `onCancel` / `onError` 对话交给它。Factory 内部负责选择当前后端、桌面壳桥与访问门控。
- 渲染器不存在或该 host 没有 `directory.browser` 定义（例如 `0.2.3-alpha.4` 之前的受支持版本）时，以一个不可见的 fallback 触发旧的 `ctx.uiWorkspace.pickDirectory()` 路径；没有可用选择器时进入手输路径。
- 选择器不可用、未提供或失败时，面板打开“输入目录路径”弹窗：展示失败原因，接收 Host 上的绝对路径，再进入既有的信任确认与 `add` 请求。Host 仍会完成完整路径校验。旧 `pickDirectory` 返回 `null` 表示用户取消；返回 `undefined` 表示 `uiWorkspace` 服务未装配，按“不可用”进入手输路径，不再与取消混为一谈。
- 没有可用选择器时添加按钮不再消失或静默无反应；用户总能进入路径输入。

## 回归防护

- `tests/client-panel.spec.tsx`：
  - `renders the upstream directory.browser Factory and uses its picked path`：注入 `renderFactorySlot`，断言 Factory 以 `open: true` 渲染，`onPicked` 的路径进入信任确认并最终发送到 `add`；
  - `falls back to the legacy picker once when the upstream Factory is absent`：Factory 定义缺席时只触发一次旧选择器；
  - `prefers manual path entry after a picker failure instead of a silent dead end`：Factory 报错后进入手输路径，并在确认后完成 `add`；
  - `offers manual path entry when no picker is composed at all`：没有渲染器、没有 `pickDirectory` 时仍可通过手输路径完成 `add`；
  - `opens manual path entry when the legacy picker service is absent`：`uiWorkspace` 未装配（旧选择器返回 `undefined`）时进入手输路径并完成 `add`；
  - `stays quiet when the legacy picker is cancelled`：旧选择器返回 `null` 时既不打开信任确认，也不把取消误判成不可用。
- 旧版本和“没有可用选择器”的路径不再依赖版本字符串，而是由 Factory 是否存在、`renderFactorySlot` 是否可用和实际错误共同决定。
