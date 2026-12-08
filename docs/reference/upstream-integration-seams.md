---
schema: 1
id: ref-upstream-integration-seams
type: reference
status: current
lang: zh
date: 2026-12-08
---

# 上游集成接缝：正式 API、内部接口、Fork 与 Workaround

## 范围与适用版本

本文记录插件 `0.1.26`（基线 `develop@22c16446`）与 DSH/Cordis 的全部已知集成接缝，并按其稳定性分类。适用 DSH 发布为精确 allowlist `0.1.5-rc.2` 至 `0.2.3-alpha.4`；各接缝首次出现或变化的版本以[兼容矩阵](./compatibility-matrix.md)为准。

上游事实引用固定到 tag/commit：

- `dsh-v0.2.3-alpha.2` = `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`（本机只读 checkout 的 HEAD）。
- `dsh-v0.2.3-alpha.3` = `841f76d3c51966375ebed9b25512ebce4ac02079`。
- `dsh-v0.2.3-alpha.4` = `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`；其 SSH 包 `src` 与 `alpha.3` 字节一致。
- Auto Review legacy 基线 `dsh-v0.2.1-rc.2` = `687f282e8625c6b8d11ff58211a90524be2e4317`。
- Files-tree fork 基线 `dsh-v0.2.2-alpha.2` = `f3803c96974ad4a94195fb97e5c637e9c2a3afe3`。

`dsh-v0.2.3-alpha.4` 在本机 checkout 中可直接解析到上述 commit；上游路径事实以该 tag 的源码为准。历史版本仍按各自 tag/commit 引用，不用最新版行为推断。

## 技术参考

### 分类

| 类别 | 含义 | 变动时插件应做什么 |
| --- | --- | --- |
| **Public** | 上游导出的 service 方法、事件、waterfall、slot、公开类型 | 按公开语义适配；仍受精确 allowlist 约束 |
| **Observed internal** | 已导出/挂载但无稳定兼容承诺的形状：Cordis Loader 内部、service getter 捕获、私有字段 | 结构探测 + 失败关闭；不得假定跨版本存在 |
| **Structural probe** | 运行时检查方法/导出名/返回值形状/DOM 标记 | 探测不到时降级或拒绝，不比较版本字符串 |
| **Fork** | 复制上游实现并记录审查差异 | 必须保留冻结基线、patch 与差异检查 |
| **Workaround** | 绕过上游限制或打包形态的适配 | 记录触发条件与去除条件 |
| **Packaging contract** | manifest、loader row、exports、tarball、客户端 artifact 的相互约定 | 由构建/打包检查强制 |

### 1. Provider 替换与生命周期

| 接缝 | 类别 | 插件入口 | 上游依据 | 漂移后果 |
| --- | --- | --- | --- | --- |
| 禁用 `fs-sandbox` 行 | Packaging contract | `cordis.patch.yml` | `dsh-v0.2.3-alpha.4` `packages/bundle/base/cordis.patch.yml` 的 `fs-sandbox` | 行重命名/移除会留下两个 `ctx.fs` provider，或根本不替换 |
| 禁用 `sandbox` 行 | Packaging contract | 同上 | 同上，`sandbox` 行 | 同上，针对 `ctx.sandbox` |
| 保留 `bash-sandbox`、`sandbox-policy`、`tool-fs`、`ptc-runtime` | Packaging contract | `cordis.patch.yml`；`tests/patch.spec.ts` | 同上 | 若消费者不再委托 `ctx.sandbox`，内核授予不再覆盖它 |
| `ctx.fs` 子类 | Public service key + subclass | `src/fs.ts` `MultiRootFileSystem extends LocalFileSystem` | `packages/fs/fs-local/src/index.ts` | 父类签名/锁行为变化可绕过 fence 或破坏原子性 |
| `ctx.sandbox` 子类 | Public service key + subclass | `src/sandbox.ts` `MultiRootSandboxProvider extends LocalSandboxProvider` | `packages/sandbox/sandbox-local/src/index.ts` | runner/结果形状变化可放宽或误报拒绝 |
| Provider 注入 | Public Cordis DI | `src/fs.ts`、`src/sandbox.ts` 的 `inject` | Cordis `Plugin.Base.inject` | 两个 provider 故意不注入 compat gate；不支持宿主上必须仍能服务 |
| Compat gate | Public Cordis plugin + workaround | `src/compat.ts` 的 plain `apply` | Cordis `Service` 生命周期 | 必须是 plain `apply`：`Service` 构造器会先占用 key，再轮到检查 |
| Provider 冲突门禁 | Observed internal lifecycle | `src/providers.ts` `[Service.init]` | Cordis duplicate `provide` 与依赖 fiber 重启语义 | 晚到的外来 provider 必须重新触发检查；否则拓宽可能附着到未验证 provider |
| Provider 品牌 | Structural probe | `src/providers.ts` 的 `Symbol.for(...)` | 插件自有 symbol | 避免跨重复安装的 `instanceof`；信任同进程代码不复制/剥离品牌 |
| Scope service | 插件自有 service | `src/scope.ts` | Cordis `Service` | 插件架构，不是上游 API |
| Registry 依赖 | Public DI | `src/registry.ts` 的 `inject` | Cordis DI、`ctx.storage` | 缺 storage 时 registry 不存在、scope 为空 |
| 动态挂载 | Public Cordis API | `src/compat.ts`、`src/auto-review/entry.ts`、`src/remote/tools.ts` 的 `ctx.plugin` | Cordis `ctx.plugin` | 异步 setup/dispose 需要显式排序 |
| 公开方法包装 | Public methods + observed service shape | `src/method-wrapper.ts` | 被包装的上游 service 方法 | 必须保留调用者上下文并在 dispose 时恢复 descriptor |

**关键事实。** 不支持/混装/不完整安装会让拓宽授权的行缺席，但两个替换 provider 仍保留。若在禁用上游行后把 `ctx.fs`/`ctx.sandbox` 一并拿掉，`ctx.shell`、`permissionPresets` 与所有 confining 工具都会失效——这正是 `permissionPresets/catalog` 故障的形状。

### 2. Cordis 服务、事件与 waterfall

| 接缝 | 类别 | 插件入口 | 上游依据（alpha.4） | 漂移后果 |
| --- | --- | --- | --- | --- |
| `tools/execute` | Public waterfall | `src/compat/tool-context.ts`；scope/process-fence/LSP/instructions 消费 | `packages/core/tools/src/events.ts` | 承载工具身份、写上限、准入、OPS 域、LSP 调用者 |
| `tools/pre-execute` | Public waterfall，仅 fork 内 | Auto Review fork | 同上 | allow/deny/ask 顺序与 token 关联 |
| `tools.guard` | Public API，能力探测 | `src/scope.ts` | 安装版 `ToolsService.guard` | 旧宿主没有；次要 non-local environment 拒绝 |
| `agent/pre-step` | Public waterfall | `src/instructions.ts`、`src/skills/invocation.ts` | `packages/core/agent/src/runtime-types.ts` | 指令发现/渲染必须在首个 model step 前完成 |
| `agent/disposed` | Public emit | `src/instructions.ts` | 同上 | 每 agent 指令清理 |
| `session/disposed`、`session/event` | Public session events | `src/instructions.ts` | `@deepseek-ai/dsh-session` | 持久活动驱动 nested 指令发现 |
| `fs/write-intent`、`fs/edit-intent`、`fs/delete-intent` | **不消费** | 无生产 listener | `packages/fs/fs/src/index.ts` | 当前无依赖；enforcement 在 `MultiRootFileSystem` |
| `fs/observed` | Public emit | `src/instructions.ts` 注册 listener（`global:true`） | `packages/fs/fs/src/index.ts` | 把工具实际 canonical target 记入 OPS evidence 或指令投递的 touch；监听器不得改写业务结果 |
| `sandbox/*` 事件 | **不消费** | 无生产 listener | `sandbox-policy` 拥有持久 `sandbox/mode` | mode 经 `ctx.sandboxPolicy.resolve()` 读取 |
| `approval/request` | Public waterfall，间接包装 | `src/scope.ts`；`src/remote/profile-guard.ts` | `packages/interaction/user-approval/src/index.ts` | 插件包装 `approval.request` 方法，不直接监听事件 |
| `approval.request()` | Public service method | 同上 | 同上 | 一次性提权依赖 outcome、callId 与 reason 前缀 |
| `systemPrompt.context()` | Public service method | `src/scope.ts`、`src/remote/tools-registration.ts` | `packages/core/system-prompt/src/index.ts` | 模型可见的拓扑与远端能力 |
| `systemPrompt.getContextOrder()` | Public service method | 同上 | `CONTEXT_ORDERS.SANDBOX_POLICY` | order key 重命名会破坏放置/启动 |
| `system-prompt/assemble` | **不直接消费** | 无 listener | 上游 system-prompt 事件 | 使用注册式 context provider |
| `commands.register()` | Public service API | `src/command.ts` | `packages/interaction/commands/src/index.ts` | 用户命令表面 |
| `connection.rpc.handle/call` | Public RPC API | `src/command.ts`、`src/client/panel-client.ts` | `@deepseek-ai/dsh-client-connection` 的 `rpc.ts` | 面板传输与路由生命周期 |
| Connection getter context | Workaround / observed internal | `src/compat/connection-rpc.ts` | Cordis getter tracing 在 4.0.6-alpha.2 附近变化 | 根读取可能捕获缺少 `webServer` 的上下文；历史上导致 HTTP 405 |
| `internal/plugin` | Observed internal | `src/compat/auto-review-loader.ts` | Cordis Loader；也被客户端模块注册表使用 | 接管依赖在依赖检查/apply 前发射 |
| Loader group internals | Observed internal | `src/compat/auto-review-loader.ts` | `EntryGroup`、`Entry.fiber`、`Fiber.entry`、`Fiber.uid` | 高度脆弱的抑制/恢复/排空面 |
| `settings/document-updated` | Observed internal | Skills/worktree/remote/OPS settings adapters | Settings service | 实时开关可能停止跟踪持久变更 |
| Settings 服务变体 | Structural probe | `installSection`、`configure`、`describe`、`configForms`、`settingsScope` | 版本相关 Settings 形状 | 走错分支会让功能关闭或启动失败 |
| `subprocess.spawn` | Public service method | `src/process-fence.ts`、`src/scope.ts`、remote guard | `packages/subprocess/subprocess/src/index.ts` | 最终同步启动边界 |
| `subprocess.spawnTerminal` | Public service method | `src/process-fence.ts` | 同上 | agent PTY 重新约束；用户终端直通 |
| Shell `execute`/`run`/`start` | Public methods，结构探测 | `src/process-fence.ts`、`src/compat/process-entrypoints.ts` | 入口随版本变化；`start` 到 0.1.6 | 未包装入口是 ambient-write 旁路 |
| PTC `run` | Public method，结构探测 | `src/process-fence.ts` | PTC 公共 seam；故意不用私有 `execute` | `run_code` worker 旁路 |
| Forge `worktrees`/`forgePanel` | Observed internal，结构探测 | `src/compat/forge-entrypoints.ts` | forge bundle `0.2.2-rc.1` 验证 | 新 spawn-capable 方法只被 ledger 覆盖 |
| `lsp.query` | Public service method | `src/lsp.ts` | `@deepseek-ai/dsh-lsp` | 附加根路由与 caller-session 归属 |
| `workspaceFiles` 方法 | Public Remote/service 方法 | `src/workspace-files.ts` | `packages/api/workspace-files/src/index.ts` | 路由、withheld 根检查、有序准入 |
| `changes` arity | Structural probe | `src/compat/workspace-files.ts` | 旧 session watch vs 新 path watch | 包装错误会丢失撤销检查 |
| `search` | Structural probe | `src/workspace-files.ts` | `0.2.2-rc.2` 加入 | 旧宿主不得暴露搜索 UI |
| `readAll`/`readRelated` | Structural probe | `src/workspace-files.ts` | `0.1.5-rc.2`–`0.1.6-alpha.2`；`0.1.7-alpha.1` 起由 `readBytes` 取代 | 未包装会留下路由旁路 |
| `readBytes({baseFile})` | Structural shape adaptation | `src/workspace-files.ts` | 纯 range vs 携带 `baseFile` 的 options | 错误路径基座可逃出所选根 |
| Skills registry/provider | Public API + observed borrowed scope | `src/skills.ts`、`src/compat/skills.ts` | `packages/skill/skill/src/index.ts` | provider 收到的 `options.scope` 超出窄公共类型 |
| `skills.snapshot/get`、`sessionSkillCatalog.list` | Public methods | `src/skills/routing.ts` | Skill registry/session controller | 原生 provider 不得无资格暴露附加根 |
| `sessionQuery.observeSession` | Public method | `src/compat/skills.ts` | Session Query API | 冷会话 skill 来源 |

### 3. 文件系统与沙箱

| 接缝 | 类别 | 插件入口 | 上游定义 | 漂移后果 |
| --- | --- | --- | --- | --- |
| Mutation 签名 | Public API | `src/fs.ts` | `dsh-fs` abstract methods | policy 是第五参数；签名变化可丢失 fence |
| 额外 mutation | Structural probe | `src/compat/fs-patch.ts` | `patchText`/`deleteFile`/`moveFile`（`0.2.2-alpha.3`）、`writeBytes`（`0.2.3-alpha.3`） | 新继承 mutation 未包装 = 授权旁路 |
| Move 两端 | Public API | `src/fs.ts` | `FileSystem.moveFile` | 两端必须同一次准入 |
| `writableRoots`、`canonicalPath` | Public value imports | `src/fs.ts` | `packages/sandbox/sandbox/src/roots.ts` | 原生 temp/extra grant 必须与插件根组合 |
| `FsError` / `FS_SANDBOX_DENIED` | Public value import | `src/fs.ts` | `dsh-fs` 错误分类 | 结构化拒绝分类 |
| Containment 复制 | Fork/workaround | `src/containment.ts` | 历史 `fs-sandbox/src/containment.ts` | 发布包可能不含 `src`；parity 测试是护栏 |
| Origin/effective cwd 分离 | Workaround，安全关键 | `src/compat/session-directory.ts` | `0.2.3` 的 `sandbox-policy` 用 `workingDirectory` 解析 | 用 effective cwd 作 scope 键会丢失只读拒绝与工具上限 |
| 工作目录投影版本 | Structural probe | `src/compat/session-directory.ts` | `1` 到 `0.2.2`；`3` 从 `0.2.3` | 错认旧相对活动归属 |
| `confine` 同步/异步 | Workaround/structural | `src/compat/sandbox-confine.ts` | `0.1.5-rc.2` 同步；`0.1.6-alpha.1+` 异步 | 把同步结果包成 Promise 会破坏旧调用者 |
| `ConfinedArgv` facts | Public API | `src/sandbox.ts` | `packages/sandbox/sandbox/src/index.ts` | enforcement/denial/runner facts 必须原样透传 |
| `[...profile,'--',...argv]` | Structural probe | `src/dialects.ts` | 上游 provider 输出 | envelope 变化即 fail closed |
| 方言识别 | Structural probe | `src/dialects.ts` | Seatbelt/bwrap/Landlock/Windows 标记 | 未知/歧义形状必须拒绝启动 |
| Seatbelt/bwrap/Landlock 克隆 | Structural/local reimplementation | `src/dialects.ts` | 上游 private builders 在发布包不可达 | parser 漂移会放宽或生成非法 profile |
| Windows flags/SIDs | Structural probe | `src/windows-runner-contract.ts`、`src/windows-profile.ts` | 上游 ACL runner contract | 未知 flag fail closed；ACL 不能在 grant 内减 deny |
| 独立 Windows runner | Fork/packaging | `src/windows-runner.ts` | 公开 `AclSandbox`、SID/temp helpers | 静态图只许 `node:`；动态从 `--upstream-runner` 解析 |
| Windows 包锚点 | Packaging workaround | `src/windows-runner.ts` | `createRequire(upstreamRunner).resolve(...)` | 无插件私有回退 |
| Full-access 限制 | Structural probe | `src/sandbox.ts` | 上游 read-only skeleton | Full-access 下上游 `confine` 被绕过 |
| Unknown-authority clamp | Structural probe | `src/sandbox.ts` | 同一 skeleton | 必须 clamp 到 Session origin，不用 effective cwd/共享 temp |
| 原生 `additionalWritableRoots` | Public API 组合 | `src/fs.ts` | `0.2.2-alpha.2` 加入；Session grant `0.2.2-rc.2` | 原生/插件 grant 取并集；插件 deny 仍优先 |

### 4. 导入与解析策略

| 类别 | 证据 | 约束 |
| --- | --- | --- |
| 静态 value import | `src/fs.ts`、`src/sandbox.ts`、`src/providers.ts`、`src/compat/authority-storage.ts` | Cordis、fs/local、sandbox/local、storage-domain 必须是宿主单例 |
| 共享生态 value | schemastery Config、`src/registry-lease.ts` 的 `node-addon-system/flock` | 必需 peer；重复副本导致 mixed-core 失败 |
| 动态可选 value | `dsh-storage-json`、`dsh-agent-instructions`、`dsh-llm`、`dsh-session`、`dsh-skill`、`dsh-skill-filesystem` | 缺失可降级；存在但损坏必须可见失败 |
| Type-only / augmentation | agent/session/tools/subprocess/system-prompt/LSP/workspace-files/typert 与客户端 `/client` faces | 无运行时身份，但声明钉住形状 |
| Host-mounted only | `tools`、`shell`、`ptcRuntime`、`subprocess`、`approval`、`commands`、`connection`、`workspaceFiles`、`lsp`、`skills`、`settings`、`sessions`、`systemPrompt` | 挂载后的 service 形状才是权威 |
| 客户端 external words | `tsdown.config.ts` | React、Cordis、client-store、ui-slots、ui-primitives |
| 客户端内联 value | Typert `RemoteError`、workspace-path、open-in-app/shared | 除声明 external 外自包含 |
| SSH protocol 例外 | `src/remote/initiator/wsl-bridge-{runtime,server}.ts`、`tsdown.config.ts` | 故意 bundle `dsh-ssh/protocol` |
| Entrypoint-only 禁令 | `docs/decisions/ADR-0002-upstream-coupling-policy.md` | 生产代码不得引用 `@deepseek-ai/*/src/*`；发布包可缺 `src` |
| 客户端编译 shim | `src/client/files-tree/client-remote.d.ts` | Fork 钉住三参数 `changes`；旧宿主没有 Files actions slot，因此安全 |
| Alpha.4 session split | 迁移记录；产品只用 session 类型 | 运行时 `Session`/`SessionStore` 移到 `dsh-session-store`；静态运行时导入会失败 |

### 5. 客户端槽、DOM 与 Fork

| 接缝 | 类别 | 插件入口 | 上游条件 | 漂移后果 |
| --- | --- | --- | --- | --- |
| `sidebar.footer.action` | Public slot | `src/client/index.ts` | Sidebar SlotMap | 面板入口消失 |
| `conversation.hero.options` | Public slot + probe | 同上 | `0.2.1-alpha.3` 加入 | 旧宿主无 Hero 入口；用公共 `spec` 探测 |
| Files actions slot | Public slot | 同上 | owner `{absolutePath}`、session scope | session/root 路由错误 |
| Document actions slot | Public slot | 同上 | `0.1.7-alpha.1+`；最早三个受支持发布没有 | 预览 navigator retarget 丢失 |
| `shell.overlay` | Public slot | 客户端入口、预览安装、Files 通知 | Renderer overlay | 通知消失 |
| Settings slots | Public slots | `src/client/skills-settings.tsx` | Plugin-manager/Settings UI | 功能开关消失 |
| User-text node | Public slot + structural probe | `src/client/skills.tsx` | `0.2.1-alpha.3` keyed renderer | 旧宿主降级为文本 |
| Context menus | Public/structural | `workspace-menu.ts`、remote row menu | `0.2.2` 变体 | 缺 binder 只禁用菜单 |
| `resources.register` | Structural service seam | `src/client/file-preview/install.tsx` | Resource provider API | 远端预览无法挂载 |
| `sidebarRightTabs` | Structural service seam | 同上 | Viewer registry | 错误模式可遮蔽原生 viewer |
| Preview pane/title slots | Public/structural | 同上 | Preview seats | body/title 静默缺席 |
| Files DOM hooks | Structural DOM contract | `RootSwitcher.tsx`、navigator/styles | `data-files-*`、dockkit、slot-item/factory roots | 通常优雅降级；可能 misportal/misalign |
| Controlled tree Factory | Structural/observed public | `src/compat/files-tree.ts` | `0.2.2-alpha.3` 加入；search 输入 `rc.2` | 输入重命名会丢失菜单/搜索/当前行 |
| Files-tree fork | Fork | `src/client/files-tree/FORK.md` | 基线 `f3803c9697`，`0.2.2-alpha.2` | 长期同步负担；不得把现代 legacy tree 重拷到旧宿主 |
| Open-in-app fork | Fork | `src/client/open-in-app/FORK.md` | 基线 `4b399c39a6`，`alpha.2` | 六个复制文件；alpha.4 memoization 变化故意不重拷 |
| Remote preview appearance | 本地镜像，非逐字 viewer fork | `src/client/file-preview/Viewer.tsx` | 镜像宿主 preview | 外观漂移；授权仍在 resource book |
| Icons/routes/mobile detection | Structural probes | `src/compat/client-icons.ts`、`open-in-app-routes.ts`、`open-in-app-device.ts` | Pixel→Regular 名、`_ROUTE`、`isMobileDevice` `alpha.2` | 必需导出缺失会失败或降级 UI |
| 当前会话发现 | Structural probe | `src/compat/client-session.ts` | `current` vs `retainedBy.mainView`（`0.1.6-alpha.2` 起） | 错误 session 请求；host 仍重新派生权威 |
| Files 页接管 | Structural probe | `src/compat/files-page.ts` | `sidebarRightTabs.get('files')` | 第三方接管会隐藏 switcher |
| 客户端 artifact | Packaging contract | `tsdown.config.ts` | CJS `__ModuleLoader__.load` factory | 形状/id 错误则浏览器不执行 |
| Bare-package anchor | Packaging contract | `cordis.patch.yml`、`src/index.ts` | `packages/client/modules/src/index.ts` 扫描 | 子路径行永远不是 client row；侧栏静默消失 |
| Alpha.3 `/client` aliases | Workaround | Fork 文档 | ui-slots/primitives/dockkit 变为动态包 | 旧宿主仍保留裸 specifier |

### 6. Auto Review Fork

| 接缝 | 类别 | 插件入口 | 上游基线 | 漂移后果 |
| --- | --- | --- | --- | --- |
| Legacy reviewer | Fork | `src/auto-review/legacy/{upstream,fork}.ts`、`fork.patch` | `dsh-v0.2.1-rc.2` `687f282e...` | policy/identity/lifecycle 必须可审计 |
| Current reviewer | Fork | `src/auto-review/current/{upstream,fork}.ts`、`fork.patch` | 重新冻结的 `alpha.3` `841f76d3...`，服务到 `alpha.4` | 输入模型/角色漂移改变授权 |
| 联合发布契约 | Runtime/packaging gate | `src/compat/auto-review-contract.ts` | 14 个精确发布 | 普通 allowlist 扩展不得自动扩展 fork 支持 |
| 执行副本身份 | Gate | `src/compat/auto-review-packages.ts` | llm/tools/permission-presets/util-values 精确宿主版本 | 混装副本分裂运行时身份 |
| 独立 bundle 加载 | Packaging contract | `src/auto-review/entry.ts` | legacy/current entries | 防止不兼容代次加载 |
| 官方行接管 | Observed internal | `src/compat/auto-review-loader.ts` | Loader internals | 重复 owner 或恢复失败 |
| Cordis root | Structural probe | `src/compat/cordis-root.ts` | 4.1 `ctx.root`；4.2 `Symbol.for('cordis.root')` | 未知形状 fail loudly |
| `FiberState.ACTIVE` | Workaround | `src/auto-review/entry.ts` 字面量 `2` | const enum 无运行时导出 | value import 会破坏 bundle |
| 原生指令指纹/分区 | Observed internal | `src/compat/review-session.ts`、`src/auto-review/partition.ts` | Session surface/source metadata | 公共 API 不足；陈旧混合帧必须 fail closed |
| Request purpose | Version workaround | `src/compat/auto-review-contract.ts` | `alpha.2` 无 open purpose map | 旧 provider 上声明 purpose 不安全 |
| Side-session 父级分类 | Fork adaptation | current fork `isDirectParentInstruction` | `alpha.3` 加入 `origin:'side'` | side parent 不得授予 direct-parent 权威 |

### 7. 其他兼容与打包契约

| 接缝 | 类别 | 插件入口 | 探测形状/版本 | 漂移后果 |
| --- | --- | --- | --- | --- |
| Release/package 分类 | Runtime gate | `src/compat/dsh-version.ts` | required/runtime/host-service/runner-anchored 集合 | 误接受/误拒绝 |
| Host anchor | Workaround | 同上 | `@deepseek-ai/dsh/package.json` | 可能检查到私有开发副本 |
| 指令渲染器 | Structural probe | `src/compat/agent-instructions.ts` | 旧/新 renderer 名 | 两个名字都不存在时 fail loudly |
| 可选包缺失 | Workaround | 同上 | 解析失败 vs 求值失败 | 损坏包不得缓存为 absent |
| LLM message source | Version workaround | `src/compat/llm-message.ts` | 格式 ≤3 `plugin`；≥4 producer-owned kind | 持久化/回放失败 |
| Storage zod | Workaround | `src/compat/storage-zod.ts` | `^4.4.3` → `0.2.1-alpha.3` 精确 `4.4.3` | 跨副本 schema 类型不兼容 |
| Host Koffi | Packaging workaround | `src/compat/koffi.ts` | 覆盖 → fs-local → host entry → Desktop | 重复 native image 可 SIGBUS |
| PTY marker | Structural content probe | `src/compat/pty-marker.ts` | backend JS 含 `DSH_PTY_SESSION_ID` | 缺 marker 会把 agent PTY 当用户 PTY |
| 进程入口形状 | Structural probe | `src/compat/process-entrypoints.ts` | 方法存在性 / `AsyncFunction` | 跳过准入或返回形状变化 |
| 进程结果形状 | Structural probe | `src/compat/process-result.ts` | `result`、`done`、live handle | denial 误分类或 live handle 冻结 |
| SSH capability | Structural + exact gate | `src/compat/dsh-version.ts`、`ssh-packages.ts` | 八发布后缀、精确身份、protocol v3 | 私有/混装包执行 |
| SSH profile | Observed host probe | `src/compat/ssh-profile.ts` | `profileContext`、`pluginPackages.resolution` | 修复目标 profile/包错误 |
| Remote preview floor | Version workaround | `src/compat/remote-file-preview.ts` | SSH 支持后缀 | 无 transport 却提供预览 |
| Volatile config | Structural probe | `src/compat/skills.ts` | Cosmokit volatile symbol | Settings 布尔误读 |
| OPS policy | Version workaround | `src/compat/ops-settings.ts` | DSH 0.2 + 现代 Settings | 其他版本必须关闭 |
| Peer/exact-version metadata | Packaging contract | `package.json`、`scripts/check-dsh-compat.mjs` | 精确 allowlist、无 shipped DSH dep | service 身份重复 |
| Exports/files/packed graph | Packaging contract | `package.json`、`scripts/check-pack.mjs` | 每个 row/import/type target 都发布 | checkout 可用、tarball 失败 |
| Client externals/artifact | Packaging contract | `tsdown.config.ts` | 仅 seeded words；CJS closure | 浏览器加载失败 |
| Loader row IDs | Packaging contract | `cordis.patch.yml`、`tests/patch.spec.ts` | ID 存在于上游；name 已导出 | 冲突或模块缺失 |
| Windows standalone graph | Packaging contract | `scripts/check-pack.mjs` | 静态只许 `node:` | 独立进程无法解析宿主包 |
| Registry lease/store paths | Packaging contract | `cordis.patch.yml` | 两个路径必须一起改 | authority 介质分裂 |

### 最危险的接缝

1. **文件 mutation 完整性**：任何新继承 mutation 若未包装，会绕过只读根、工具上限与 Registry 准入。`writeBytes` 在 `0.2.3-alpha.3` 的加入是具体先例。
2. **方言 argv 克隆**：Seatbelt/bwrap/Landlock/Windows 的识别与重写是对不可达上游 builder 的结构性重实现。
3. **Full-access 消费者**：shell、PTC、subprocess、PTY 绕过上游 `confine`；插件包装与 `DSH_PTY_SESSION_ID` 是唯一 deny 路径。
4. **Session origin/effective cwd 分离**：用 effective cwd 作 Registry 身份会在 Session 移动后静默丢失只读拒绝。
5. **Provider 冲突门禁**：依赖 Cordis duplicate-provide 与依赖 fiber 重启语义。
6. **Auto Review Loader 内部**：`EntryGroup`、`Entry.fiber`、`internal/plugin` 与 disposal 时序不是稳定公共 API。
7. **单例身份**：重复 Cordis/service/schemastery/node-addon-system/Koffi 副本会破坏 DI 或崩溃 native 进程。
8. **精确支持矩阵**：未验证每个接缝就增加发布，会把打包漂移转化为授权风险。
9. **Bare-package client anchor**：删除看似冗余的根行会静默移除浏览器半部。
10. **Entrypoint-only 导入规则**：开发 checkout 的深导入看似可用，打包安装却失败。

### 接缝使用规则

- **正式 API 优先**：能用上游公开 service/event/slot 表达的能力，不引入私有形状依赖。
- **结构探测不比较版本字符串**：检查方法/导出名/返回值 thenability/DOM 标记；探测失败要么降级，要么 fail loudly。
- **失败方向**：安全相关接缝在无法证明形状时拒绝拓宽授权；平台/打包接缝在无法证明时拒绝启动受影响功能，而不是猜测。
- **Fork 纪律**：每个 fork 必须有冻结基线、审查过的 delta、可重放检查；不得把新上游代码直接覆盖到旧代次。
- **新增 mutation/consumer 的检查**：新增 `FileSystem` mutation、shell/PTC/subprocess 入口或 spawn-capable service 方法时，必须同时审计 fence 与准入覆盖。
- **禁止深导入**：生产代码只从包入口导入；发布包不保证包含 `src/`。
- **版本提升**：绿测是证据，不是授权；提升 allowlist 必须逐接缝审查并更新静态契约。

## 来源与验证

- 插件实现：`cordis.patch.yml`、`src/index.ts`、`src/compat.ts`、`src/compat/**`、`src/{fs,sandbox,dialects,process-fence,scope,registry}.ts`、`src/{instructions,lsp,skills,workspace-files,worktrees}.ts`、`src/remote/**`、`src/client/**`、`src/auto-review/**`。
- 上游定义（tag `dsh-v0.2.3-alpha.4` 或 `alpha.3`）：`packages/bundle/base/cordis.patch.yml`、`packages/core/tools/src/events.ts`、`packages/core/agent/src/runtime-types.ts`、`packages/core/system-prompt/src/index.ts`、`packages/interaction/user-approval/src/index.ts`、`packages/fs/{fs,fs-local}/src/index.ts`、`packages/sandbox/{sandbox,sandbox-local,sandbox-policy}/src/index.ts`、`packages/api/workspace-files/src/{index,types}.ts`、`packages/client/connection/src/rpc.ts`、`packages/client/modules/src/index.ts`、`packages/ssh/ssh`。
- 合同与决策：`docs/decisions/ADR-0001`–`ADR-0003`、`ADR-0005`、`ADR-0009`、`ADR-0012`、`ADR-0014`、`ADR-0029`、`ADR-0035`、`ADR-0039`、`ADR-0040`、`ADR-0056`。
- 检查脚本：`scripts/check-dsh-compat.mjs`、`scripts/check-pack.mjs`、`scripts/check-auto-review-fork.mjs`、`scripts/lib/static-ssh-imports.mjs`。
- 测试入口：`tests/patch.spec.ts`、`tests/provider-conflict.spec.ts`、`tests/compat.spec.ts`、`tests/fs-parity.spec.ts`、`tests/tool-access.spec.ts`、`tests/sandbox-passthrough.spec.ts`、`tests/dialects.spec.ts`、`tests/process-fence.spec.ts`、`tests/pty-marker.spec.ts`、`tests/instructions.spec.ts`、`tests/workspace-routing.spec.ts`、`tests/client-files-provider.spec.ts`、`tests/client-bundle.spec.ts`、`tests/client-slot-probe.spec.ts`、`tests/auto-review/**`。

本阶段只做源码、声明、tag 与历史记录核对；没有运行构建、测试、打包或上游源码修改。

## 限制

- `dsh-v0.2.3-alpha.4` 的 tag 与 commit 已在本机 checkout 解析；`alpha.3` 与 `alpha.4` 的 SSH 包字节一致性仍来自仓库记录，不是本轮重新比较。
- 分类是当前证据下的判断，不是上游的稳定性承诺。“Public” 不等于上游保证跨预发布版本兼容。
- 部分 Loader/Client 内部形状只能通过结构探测使用；上游重排可能使探测失败，插件按失败关闭处理。
- 本文件不提出目标架构或 Monorepo 边界；它只记录当前接缝与风险，供 Target Architecture Design 使用。
- 测试入口存在不等于已执行；本阶段没有平台、live SSH 或完整打包证据。
