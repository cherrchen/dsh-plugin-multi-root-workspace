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

- 面板通过 slot 渲染器提供的 `renderFactorySlot` 渲染上游 root-scope `directory.browser` Factory（`src/compat/directory-browser.ts` 与 `WorkspaceFoldersAction.tsx`），并把 `open` / `busy` / `onPicked` / `onCancel` / `onError` 对话交给它。Factory 内部负责选择当前后端、桌面壳桥与访问门控。
- 渲染器不存在或该 host 没有 `directory.browser` 定义（例如 `0.2.3-alpha.4` 之前的受支持版本）时，以一个不可见的 fallback 触发旧的 `ctx.uiWorkspace.pickDirectory()` 路径；没有可用选择器时进入手输路径。
- 上游的统一 Factory 在所选 provider（`directory.browser.native` / `.web`）缺席时会按设计渲染 `null`，不会调用 `onError` 或 `onCancel`。面板不再把“Factory 定义存在”误认为选择器一定可用：它用渲染器 nested Factory anchor 做结构探针，给动态加载中的 provider 一段短宽限；宽限后仍无 provider occurrence 时关闭这次 Factory 请求并走同一条旧选择器/手输兜底链；宽限只计量 provider occurrence 是否出现，不计量用户挑选目录花了多久。此期间 Escape 与对话框关闭仍可用，不会留下只能重开窗口的隐形死路。
- 选择器不可用、未提供或失败时，面板打开“输入目录路径”弹窗：展示失败原因，接收 Host 上的绝对路径，再进入既有的信任确认与 `add` 请求。Host 仍会完成完整路径校验。旧 `pickDirectory` 返回 `null` 表示用户取消；返回 `undefined` 表示 `uiWorkspace` 服务未装配，按“不可用”进入手输路径，不再与取消混为一谈。
- 手输路径同时是添加行上的独立动作，而不是只在 picker 缺席或报错后才出现的隐藏兜底。上游 browse picker 可能能打开、却把“目录不可枚举”的 listing failure 留在自己的 dialog 里且不调用 `onError`；此时取消 picker 后可直接选择「输入绝对路径」。登记仍走同一个信任确认和 Host `add` 校验——Host 只 `stat` 候选是否为目录，不要求该目录可被枚举。
- picker 运行期间 Add 不使用会驱逐 DOM 焦点的原生 `disabled`：它保持键盘可聚焦，用 `aria-disabled` 与启动守卫阻止重复激活。因此键盘用户按下 Enter 启动一个尚无 provider 的 Factory 后，Escape 仍能从 Add 冒泡到对话框并关闭面板，卸载也不会再触发兜底。
- picker 取消且没有后续弹窗时，面板把焦点还给 Add 触发钮；触发钮不存在或因根上限/忙碌仍不可用时聚焦对话框本身。这样键盘用户不会在 native picker 关闭后落到 Workspace Folders 对话框背后的页面。

- 没有可用选择器时添加按钮不再消失或静默无反应；用户总能进入路径输入。

## 回归防护

- `tests/client-panel.spec.tsx`：
  - `renders the upstream directory.browser Factory and uses its picked path`：注入 `renderFactorySlot`，断言 Factory 以 `open: true` 渲染，`onPicked` 的路径进入信任确认并最终发送到 `add`；
  - `falls back to the legacy picker once when the upstream Factory is absent`：Factory 定义缺席时只触发一次旧选择器；
  - `takes the legacy picker when the Factory never routes to a provider`：统一 Factory 存在但 provider occurrence 始终不出现时，宽限后落入旧选择器而不是永久禁用 Add；
  - `keeps Escape available while the Factory has not produced a surface`：provider 尚未出现时，从聚焦的 Add 发出 Escape 仍能关闭面板，且卸载后不会再触发兜底；
  - `resets legacy picking on a session switch and isolates it from a newer pick`：切换 Session 立即恢复添加入口，旧选择器迟到结算既不暂存路径，也不清除新一次选择的 busy 状态；
  - `prefers manual path entry after a picker failure instead of a silent dead end`：Factory 报错后进入手输路径，并在确认后完成 `add`；
  - `offers manual path entry when no picker is composed at all`：没有渲染器、没有 `pickDirectory` 时仍可通过手输路径完成 `add`；
  - `opens manual path entry when the legacy picker service is absent`：`uiWorkspace` 未装配（旧选择器返回 `undefined`）时进入手输路径并完成 `add`；
  - `stays quiet when the legacy picker is cancelled and restores focus to Add`：旧选择器返回 `null` 时既不打开信任确认，也不把取消误判成不可用，并把焦点还给 Add；
  - `closes cleanly when the directory.browser Factory cancels and restores focus to Add`：Factory 取消同样恢复焦点，且不误开手输/信任弹窗；
  - `offers manual path entry alongside a composed picker that never reports listing failures`：browse renderer 存在但 listing failure 永不进入 `onError` 时，取消后仍可选择独立手输动作，并经信任确认完成 `add`；
- `tests/client-slot-probe.spec.ts` 的 `the real directory Factory integration`：经真实 `SlotRegistry` / `ui-renderer` 挂载面板，验证 nested Factory anchor 的实际解析、renderless native provider 不误触兜底、provider 缺席时恢复、取消后的焦点恢复与并行手输入口，以及叠加 Modal 的文档顺序与 Tab 焦点不被父对话框夺走。
- `tests/client-panel.browser.tsx` 在真实 Chromium 中覆盖两条键盘路径：
  - `restores keyboard focus to Add after a renderless Factory cancellation`：用 Enter 激活 Add、让 renderless Factory 以取消结案，断言运行期间 Add 保持可聚焦、取消后焦点回到 Add，下一次 Tab 落在对话框内的手输动作而不是背景页；
  - `keeps keyboard Escape available while an empty Factory starts`：用 Enter 激活空 Factory 后直接按键盘 Escape，断言焦点没有被原生 `disabled` 驱逐、面板关闭，且宽限计时不会继续触发 legacy picker 或手输兜底。

- 旧版本和“没有可用选择器”的路径不再依赖版本字符串，而是由 Factory 是否存在、`renderFactorySlot` 是否可用、provider occurrence 是否真实出现和实际错误共同决定。
