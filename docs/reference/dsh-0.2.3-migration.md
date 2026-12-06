# DSH 0.2.3 接口与安全契约审查

2026-11-22 对上游发布 tag 做只读源码对照；发布包行为另由本仓库测试与真实 Host 证据验证，执行状态只记[路线账本](../plans/active/2026-09-12-multi-root-workspace.md)。不修改上游 checkout，也不深导入其内部源码。

| tag | commit | 发布提交 | npm dist-tag |
|---|---|---|---|
| `dsh-v0.2.2-rc.5` | `9c2670d3bce5275e0d1610272958121af87787bb` | `9bf478edde5b14e6a15d3802a8834bdca83f2d97` | `next` / `latest` |
| `dsh-v0.2.3-alpha.1` | `d98f5d68519215da48f3002da2cb9c9d2068d81d` | `aae91d692e2802f63a4a92fd073fe21259795e59` | —（发布不可启动，仅源码对照） |
| `dsh-v0.2.3-alpha.2` | `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` | `267805d20d` | `alpha` |

## 发布边界

`alpha.1` 是 `0.2.2-rc.5` 的后代，中间合入四天的主线开发；`alpha.2` 只在 `alpha.1` 之上替换包版本号，另有 **3 个 `src` 行级变化**：

- `packages/boot/app-boot/src/profile-resolution/resolver.ts`；
- `packages/boot/hmr/src/package-manifest.ts`；
- `packages/ptc-runtime/ptc-runtime-node/src/imports/vm-modules.ts`。

这 3 处都不在插件消费的具体接缝上，因此**服务端接缝的所有差异都是 `rc.5 → alpha.1` 的差异，`alpha.2` 与 `alpha.1` 共用一份适配**。注意 `alpha.1` 发布的 vendor pin 未同步，发布包无法启动，只有 `alpha.2` 进入支持合同（见下节）。`alpha.2` 独有的变化是根 `engines`：从 `>=24.9.0` 改为 `^24.22.3 || >=26.13.1`（上游升级指南 `docs/upgrade-guide/v0.2.3-alpha.1/node-24-22-3/guide.md` 说明这是首个内置 November 2026 undici 安全修复的 Node 24/26 版本线）。

## 为什么只纳入 `alpha.2`

`0.2.3-alpha.1` 的源码已经迁移到 cordis 4.2 的 `Context.root` 与 loader 1.2 的 `EntryValidationError`，但发布提交没有同步 vendor pin：npm 发布的 `@deepseek-ai/dsh@0.2.3-alpha.1` 仍声明 cordis `~4.1.0` / loader `~1.1.0`。在空目录安装该精确版本后直接运行 `dsh --version` 即崩溃：

```
SyntaxError: The requested module '@deepseek-ai/cordis-plugin-loader' does not provide an export named 'EntryValidationError'
```

CI 的 alpha.1 lane 另有 typert `ctx[Context.root].reflect` 未定义等 125 个失败；`alpha.2` 补上 vendor `4.2.0-alpha.1` / loader `1.2.0-alpha.1` 后 `dsh --version` 正常输出 `0.2.3-alpha.2`。因此 alpha.1 只作为源码对照（用来解释接缝来源），不进入 `SUPPORTED_DSH_RELEASES`、peer range、Auto Review 联合集合、SSH 地板或 CI 车道。

## 接口差异逐项分类

下列源码路径均相对上游仓库。

| 接缝 / 上游源码 | 变化 | 分类与插件处理 |
|---|---|---|
| `dsh-sandbox-policy` `src/index.ts` | `resolve({session}).workspaceRoot` 从 `session.header.cwd` 改为 `ctx.get('workingDirectory')?.get(session) ?? session.header.cwd`（有效工作目录）；文档注释同步改写。**这是本轮唯一安全相关差异。** | **运行时适配（安全）**：插件 ADR-0012 的不变量是「身份 = Session 原始项目；有效 cwd 只作相对路径/展示」。上游打破了 `workspaceRoot === header.cwd` 的旧等式，于是所有 Registry/scope 身份改用显式原始目录（`src/compat/session-directory.ts` 的 `originDirectory` / `policyOriginRoot`），而 `policy.workspaceRoot` 继续作为上游执行边界（`src/sandbox.ts` / `src/dialects.ts` 不变）。否则 Host 移动 Session 目录后按有效拼写查 scope 表会得到空集：登记为 `read-only` 的附加根在 `workspace-write` 下可能被当作可写、`toolAccess` 上限被绕过，指令还会发出虚假撤销。回归测试覆盖「移动到只读附加根内后写仍被拒」。 |
| `dsh-working-directory` `src/*` | 事件从 `working-directory/change` 改为 `workspace-root/change`，stateVersion 升到 3；旧事件名称废弃并被忽略。 | **运行时适配**：`src/compat/instruction-activity.ts` 的 resume 重放同时接受两种事件名（优先新名），否则恢复后会按过期 cwd 解析相对目标；目录代际改用宿主登记的投影 `stateVersion` 结构判定（`0.2.2` 线及更早为 `1`、`0.2.3` 起为 `3`，经公开 `checkpoint()` 读取），会话进入附加根又回到主根时仍能正确归因。 |
| `@deepseek-ai/cordis` 4.2.0-alpha.1 | 删除 `ctx.root` 属性，根上下文改由发布的 `Context.root` 符号（`Symbol.for('cordis.root')`）承载；`FiberState` 仍是 const enum（无运行时导出）。 | **运行时适配（可选 Auto Review）**：`src/compat/cordis-root.ts` 结构化探测两种 API（先符号、后 `root` 属性、都不存在则失败关闭）；`current/fork.ts` 的卸载分支改用该探测。真实宿主的 cordis 版本是：`alpha.1` 声明 `~4.1.0` 因而安装 **4.1.0（只有 `ctx.root`）**，`alpha.2` 安装 **4.2.0-alpha.1（只有符号）**——单一拼写必然在另一侧失效，故两种都探。`peerDependencies.cordis` 追加 `4.2.0-alpha.1`。 |
| `packages/experimental/auto-review/src/index.ts` | 与 `rc.5` 相比只有两行：import 顺序，以及 `ctx.root.fiber.state` → `ctx[Context.root].fiber.state`；`locales.ts` 逐字节不变。`alpha.1` 与 `alpha.2` 的 reviewer `src` 树逐字节相同（alpha.1 仅作源码对照；tree `9178184679…`，`index.ts` blob `3513c23f66`，sha256 `179e8f50…`）。 | **运行时适配（联合合同）**：两行都在 `current/fork.patch` 已替换的行内，输入模型未变，因此不新增第三个源码代际；`AUTO_REVIEW_CURRENT_RELEASES` 追加受支持的 alpha.2（联合集合 11 → **12** 个精确发布），编译 pin 前移到 `0.2.3-alpha.2`。冻结副本保持 `rc.5` 字节（8 个发布里 7 个逐字节命中），审计差异就是这两行；差分门禁新增断言：fork 必须经 `rootContext` 探测、不得直接拼任一 cordis 根 API。 |
| `dsh-api-session-controller` 新增 `src/client/sessions/directories.ts` 与 `./client/directories` 导出 | `selectSessionDirectory(state, id)` = 投影的 `workingDirectory` ?? 头部 cwd；`sessionDirectory(sessions, id)` 在 gesture 时读 live 投影。文件视图、地址基与相对路径改用有效目录；头部 cwd 仍是项目身份。 | **客户端语义跟随**：插件的附加根树根永远是 RootSwitcher 选中的根或 `rootForPath` 结果，不从该选择器推导；但原生主根标签/路径显示应使用同一有效目录语义——Files 页头、tooltip 与 open-in-app 目标用 Files 槽位 owner 的 `absolutePath`（上游 `selectSessionDirectory` 解析的有效目录），`RootsView.effectiveCwd` 用于工作区菜单等其它展示，Registry 键保持 `primaryRoot`。不得静态 import 新子路径（旧宿主没有该模块，整个 client bundle 会加载失败）；需要时结构化读取投影。 |
| `packages/client/ui-sidebar-files/src/client/*` | `FileNavigator` / `FilesBody` / `NavigatorToggle` 改用 `selectSessionDirectory`；`FilesBody` 把 `sidebar.right.tab.files.actions` 包进新的 `div.externalActions` 并配套 header 对齐 CSS；`FilesBody.module.css` 的 covered 规则改成自定义属性（避免 Chromium 整页重排）、header 补 13.5px padding 与 16px 图标；`FileTree.module.css` 层级缩进改 `calc(16px + 6px)`；`face.ts` 支持 hold 期间目录变化后按新目录重跑搜索。 | **客户端复刻同步**：`src/client/styles.ts` 同步层级缩进与 `mrfw-open*` 规则；新增 `data-files-page` 下 `div.externalActions` 的 unwrap 规则（用 `:not(:has(> [data-files-path))` 区分新包装与旧直接子节点），否则附加根态 RootSwitcher 不再是 header 的伸缩项、原生 reload/search 与路径错位。插件 pane 是 portal 进 `data-files-page` / `aside[data-files-navigator]`，不复制上游 covered 变量规则（aside 本身即被该规则排除的 `.navigator` 子节点）。 |
| `packages/client/ui-open-in-app/src/client/*` | `controller.ts` 的 `readAppsPayload` 重构；`index.ts` / `context-menus.tsx` / `session-open-with.ts` / `open-path.ts` 变化；`OpenTargetButton.module.css` hover 进入 `@media (hover: hover)`、新增 compact 边框与最小宽度。 | **客户端复刻同步**：插件只 fork 目录控制所需的六个文件；`controller.ts` 与 `OpenTargetButton.module.css` 重拷 alpha.2 字节（语义不变），CSS 规则同步进 `styles.ts` 的 `mrfw-open*` 块；其余上游注册面不 fork。 |
| `dsh-client-connection` `src/*` | `HostConnectionService` 构造改为 `(ctx, trustedHosts)` 并引入 `connection.authentication`；HTTP 路由在 `peer === undefined` 时提前返回；公开 `rpc.handle/intercept` 与客户端 `rpc.call` 形状不变。**`ConnectionService.authenticatedUrl()` 移出**：登录 URL 改由新包 `@deepseek-ai/dsh-host-authentication-token` 通过 `webserver/entry-url` 事件贡献。 | **无产品源码适配**：插件面板走公开 Connection RPC 通道（ADR-0005），API 形状未变；测试夹具需要创建 Peer 并接入认证（`tests/skills-channel.spec.ts`），journey 冒烟改为优先用旧方法、否则从 `webserver/entry-url` 事件收集登录 URL。 |
| `dsh-app-boot` `src/profile-resolution/*`、`dsh-hmr` `src/package-manifest.ts` | profile patch 解析与 hmr manifest 变化。 | **测试夹具适配**：`tests/skills-settings.spec.ts` / `tests/ops-settings.spec.ts` 的 `bootProfile` 夹具补上 alpha.2 解析器要求的字段。 |
| `dsh-api-workspace-files` `src/index.ts` / `client/change-feed.ts` | live Session 的 `WorkspaceFileScope.workspaceRoot` 改为 sandbox policy 的有效根；stored Session 用 projection cache 的 `workingDirectory` ?? 头部 cwd；新增 `scopeOf()`（纯新增）；Remote 方法形状不变。 | **跟随第 1 行**：插件的 routing 以 Session 原始目录查 Registry/scope，路径基仍用请求里的 `workspaceRoot`；Remote 契约本身无破坏。 |
| `packages/bundle/base/cordis.patch.yml` | 新增 `deepseek-auth` / `cli-account` / `upstream-skills` 行；删除 `tool-working-directory` 行。 | **无适配**：插件 patch 只 disable `fs-sandbox` / `sandbox` 并插入自己的行，不引用这些 id。 |
| `dsh-session` / `dsh-api-session-controller` | 新 Session 的 `header.cwd` 在创建时 canonicalize（realpath 拼写）。 | **行为记录**：`primaryKey` 仍是词法拼写、不重新解析（ADR-0028）；新 Session 从此携带规范拼写，不影响既有记录。 |
| 其余接缝 | `dsh-fs` / `dsh-fs-local`（`brandString` 内部化、`patchText` / `deleteFile` / `moveFile` 形状不变）、`dsh-sandbox`（escalation 文档）、`dsh-sandbox-local` / `sandbox-windows-acl` / `fs-sandbox`（无 `src` 变化）、`dsh-storage-*`、`dsh-settings`、`dsh-subprocess`、`dsh-skill`（`TypeError` → `SkillError`）、`dsh-lsp`（去掉若干 re-export，插件走命名空间默认导入）、`dsh-llm`（`api-key` 导出移除，`createUserMessage` 等仍在）、`dsh-tools`、`dsh-agent`、`dsh-permission-presets`（新增 set Remote）、`dsh-commands`、`dsh-typert-protocol`（`RemoteError` 改继承 `HarnessError`，构造签名不变）、`dsh-system-prompt` / `dsh-session-query`（`inject` 变化，现有测试栈已满足） | **无影响**（逐接缝证据见本节与逐树核对）；会话格式仍为 4。 |

## 逐树核对（`rc.5 → alpha.2`，`git rev-parse <tag>:<path>`）

变化：`fs-local/src` `700a6e5ac9` → `9b50d98d22`；`sandbox/src` `01104584d8` → `4f678b29d0`；`sandbox-policy/src` `ec4a77eb6c` → `c8bd50194a`；`session/src` `d1aaa264d6` → `50a3aa9d38`；`session/working-directory/src` `1f72938a23` → `76cdb9852c`；`skill/src` `2c9c47d5ee` → `344f4c27f6`；`skill-filesystem/src` `bbd5a998e7` → `9d69c2a987`；`lsp/src` `6edec9f634` → `5436a1e908`；`lsp-stdio/src` `37b51c90c5` → `f2f07d4307`；`api/workspace-files/src` `55865100c9` → `e40b8ba9d2`；`experimental/auto-review/src` `2c4de92078` → `9178184679`；`client/ui-open-in-app/src/client` `3bed6f40cc` → `6b4a90b59d`；`client/ui-sidebar-files/src/client` `6cad50b5fd` → `0c199c941e`；`core/tools/src` `85fdc7658b` → `8781609698`；`core/agent/src` `e12358b3c4` → `e55453c525`；`core/system-prompt/src` `14fa82dab6` → `4b602ea0ce`；`interaction/commands/src` `b40e286329` → `5dd8df0ee3`；`interaction/permission-presets/src` `d6fe7f3b77` → `aaf300c7eb`；`llm/src` `13c5296093` → `8938288930`；`settings/src` `2c80a6f1cf` → `b636e51c17`；`api/session-controller/src` `28180f405a` → `8397c7d16a`；`session-query/src` `8553e7b8ae` → `03ed1a3dd4`；`typert/protocol/src` `a065d07fe1` → `6a6522dc21`；`client/connection/src` `a3c95ded8e` → `9de9ca7e3d`。

未变：`fs/src` `a2ead247d1`、`fs-sandbox/src` `178f100356`、`sandbox-local/src` `df462d3e5e`、`sandbox-windows-acl/src` `ceee0b85f1`、`session/session-projection/src` `7935938ee8`、`storage-domain/src` `3f84d317ea`、`subprocess/src`、`agent-instructions/src`，以及四个可选 SSH 包——`ssh/ssh/src` `ea33ac94f9`、`ssh/fs-ssh/src` `f9a7c29ec0`、`ssh/sandbox-ssh/src` `ca2401aace`、`ssh/subprocess-ssh/src` `495a4c6e65`，`rc.5` 与 `alpha.2` 指向同一树。

## 环境要求变化

`0.2.3-alpha.2` 起 root `engines` 为 `^24.22.3 || >=26.13.1`（`alpha.1` 仍是 `>=24.9.0`）。本仓库 CI 按发布分流：`0.1.*` / `0.2.0` / `0.2.1` 用 Node `22.19.0`，`0.2.2` 用 `24.9.0`，`0.2.3` 及以后用 `24.22.3`；开发树与 `release.yml` / `diag.yml` / upgrade 车道同步到 `24.22.3`。`dsh` 的 cordis 依赖从 `~4.1.0` 变为 `~4.2.0-alpha.1`，schemastery 从 `~3.19.0` 变为 `~3.20.0-alpha.1`；本插件 dev pin 与 peer 同步，`node-addon-system 0.1.2` / `koffi 3.1.1` 不变。

## 提升步骤（本分支已执行）

1. `node scripts/upgrade-dsh.mjs 0.2.3-alpha.2` 重指 devDependencies / release-age / 生态 pin；
2. `SUPPORTED_DSH_RELEASES` 末尾只加入 `0.2.3-alpha.2`（27 个精确版本；`0.2.3-alpha.1` 发布不可启动，不纳入），同步全部 DSH peer、`peerDependencies.cordis` 追加 `4.2.0-alpha.1`；移除 probe overrides 后 `pnpm install --no-frozen-lockfile`，最终 lockfile 中旧 `0.2.2-rc.5` 包副本为 0、`pnpm peers check` 输出 `No peer dependency issues found`；
3. Auto Review 联合合同：`AUTO_REVIEW_CURRENT_RELEASES` 加 `0.2.3-alpha.2`（12 个联合发布），编译 pin 前移到 `0.2.3-alpha.2`，新增 `src/compat/cordis-root.ts` 与差分门禁第 9 项；
4. `pnpm-workspace.yaml`：release-age 条目整体重指；`libreoffice-kit` `0.1.3` → `0.2.3`、`cordis-plugin-*` `1.1.0` / `1.2.0` → `1.2.0-alpha.1` / `1.3.0-alpha.1`、`cosmokit` `1.9.0` → `1.10.0-alpha.1`、schemastery 排除范围追加 `3.20.0-alpha.1`，并新增 17 个新传递包；
5. 安全适配：Session 原始目录成为所有 Registry/scope 身份来源（`src/compat/session-directory.ts` + `src/scope.ts` / `src/instructions.ts` / `src/review-context.ts` / `src/command.ts` / `src/workspace-files.ts` / `src/process-fence.ts`），并接受 `workspace-root/change`；
6. SSH 地板随核心 pin 前移：`SUPPORTED_SSH_RELEASES` 追加 `0.2.3-alpha.2`（保持 `SUPPORTED_DSH_RELEASES` 后缀），四个 SSH 可选 peer 的 range 随 27 个精确发布全量更新，SSH 开发 pin 跟随核心 pin 到 `0.2.3-alpha.2`；SSH 能力仍只在 macOS/Linux 开放且默认关闭，包缺席或漂移只让 SSH 缺席。SSH 参考、用户指南与门禁计划的当前地板同步到 alpha.2。
7. 更新 README 支持矩阵、`AGENTS.md` 兼容契约段、兼容笔记双语 `25、ADR-0012 修订、ADR-0040 修订五、路线账本与本文；`CHANGELOG` 条目随实际发版的发布流程写入，本分支不创建版本号或 tag。

## 安静陷阱（开发树）

- **Node 下限按发布分代**：`0.2.3-alpha.2` 起必须 `^24.22.3 || >=26.13.1`；CI 不能再用单一 24.9 车道覆盖整个 0.2.3 线，也不要在插件 `engines` 里写死上游下限——插件的运行下限由宿主决定。
- **Auto Review 的开发包清单由合同映射驱动**：`upgrade-dsh.mjs` 只在目标发布能映射到某个基线时安装该基线的 21 个开发包；先把 alpha 发布写进 `AUTO_REVIEW_CURRENT_RELEASES` 再重跑升级脚本，否则这些包会被当作「不属于当前基线」删除，安装树出现旧版本 peer 副本。
- **cordis root 有两种真实 API**：current Auto Review 基线横跨 `0.2.2` 行（cordis 4.1，只有 `ctx.root`）与受支持的 `0.2.3-alpha.2`（cordis 4.2，只有 `Context.root` 符号）；alpha.1 源码已改用符号，但它的发布包不能启动，不要照抄单侧写法，也不要新增第三个源码代际，结构化探测已覆盖两代。
- **身份与执行边界分离**：`policy.workspaceRoot` 现在是有效目录，只能作为上游执行边界和路径基；任何 Registry 键 / scope 表查找 / 面板 command 主根都必须用 `session.header.cwd`。按有效拼写查表会静默丢掉 deny 记录（安全回归），不是「只是找不到附加根」。
- **客户端复刻的 DOM 变化是包装层**：alpha.1 起 Files header 把 actions 槽包进 `div.externalActions`；插件的 `styles.ts` 规则必须用 `:not(:has(> [data-files-path))` 兼容旧直接子节点布局，不能假设槽锚点仍是 header 直接子节点。
- **不要静态 import 新客户端子路径** `@deepseek-ai/dsh-api-session-controller/client/directories`：旧宿主没有该导出，整个 client bundle 会加载失败；需要有效目录时用 Files 槽位 owner 的 `absolutePath`、`RootsView.effectiveCwd` 或结构化投影。
- **release-age 不是可选清单**：`alpha.2` 引入 17 个新传递包与新的 cordis 生态版本，漏一行会在启用发布年龄门禁的 frozen install 里被拒绝；`node-addon-system` / `schemastery` 等既有 pin 走各自条目，不重复添加。
- **tag 存在不等于可支持**：`0.2.3-alpha.1` 的源码与发布元数据不一致，`dsh --version` 直接失败。最小判别是在空目录 `npm install @deepseek-ai/dsh@<release>` 后运行 `dsh --version`；失败即只能作源码对照。
- **profileContext 必须同时携带两代 overlay 字段**：0.2.3 前的 `readProfilePatches()` 展开 `context.overlays`，0.2.3 之后展开 `context.overlayPaths`；in-process boot 夹具只给一个会让另一代在 `listPlugins()` / journey 中抛 `TypeError`。用 `scripts/lib/profile-context.mjs` 的共享 helper，并由 `tests/profile-context-fixtures.spec.ts` 守卫。
- **PTC 程序格式随版本变化**：0.2.3 默认不再是 function-body，顶层 `return` 被 TypeScript 擦除拒绝；按 `runtime.programFormat` 分支（function-body 用 `return`，其余用最终表达式完成值），smoke/冒烟不要写死。
- **Windows ACL 的交叉校验参数是 policy root**：`widenWindowsProfile` 的第四个参数必须传上游 profile 的实际 workspace（有效 policy root）；Session 身份与附加根授权仍来自原始主根。传原始主根会在 Session 移动后抛 `Windows ACL profile workspace does not match the policy root`。

## 外部复核补齐的接缝（2026-11-22）

外部 Code Review 复核确认并补齐了六个同源缺口，全部围绕「有效目录不是身份」与「两代夹具」：

| 缺口 | 修复 | 回归 |
|---|---|---|
| 不可用 authority 的进程 clamp 用有效目录 | `src/sandbox.ts` 的 `clampedExecution()` 用 `policyOriginRoot()`（无 live Session 时与 fs 一样回退 policy root）；Windows 交叉校验仍用 policy root | `tests/authority-boundaries.spec.ts`「clamps a moved Session to its origin」 |
| Windows ACL widen 用原始主根做交叉校验 | `widenForScope` 的期望 workspace 改传 `canonicalPath(policy.workspaceRoot)`，graft 根仍来自 scope | `tests/sandbox-multi-root.spec.ts`（Windows skip guard）+ CI windows lane |
| cold Session Files 按有效 wire root 查 Registry | `workspace-files.ts` 的 origin 优先读 `sessionPersistence.stat(id).header.cwd`，按请求缓存 | `tests/workspace-routing.spec.ts`「keys a stored Session…」 |
| `list` 回退分支漏 withheld 检查 | 回退 upstream 前独立执行 `underWithheldRoot` | `tests/workspace-routing.spec.ts`「refuses a list fallback…」 |
| 恢复后重复重放新活动 | 每个 Session 只重放一次、且只重放恢复前缀 | `tests/instructions.spec.ts`「does not replay post-resume activity…」 |
| schemastery peer 缺 alpha.2 宿主版本 | peer 显式追加 `3.20.0-alpha.1`；`compat:check` 新增单例 peer 覆盖断言 | `scripts/check-dsh-compat.mjs` 的 `singleton peer ranges` 输出 |

另外修复了两类 CI 夹具问题：旧车道 `profileContext` 缺 `overlays`（P1），以及 alpha.2 车道的 PTC 冒烟仍用函数体 `return`（额外发现）。详见路线账本的同名小节。

## 第二轮外部复核（2026-11-24，`3e03733`）

对 `3e03733`（基线 `bc39529`）的复核确认 3 项 P2 与 1 项 P3，四项全部成立并已修复：

| 缺口 | 复核结论 | 修复 | 回归 |
|---|---|---|---|
| P2-1 `list` / 目录 `changes` 的回退分支漏查规范目标 | 成立（静态审查 + 复现）。`routeWorkspacePath()` 找不到授权路由时丢弃已解析目标，回退只按请求拼写做词法 withheld 检查；有效目录成为上游路径基后，上游自己的规范包含检查会放行一个落在「已登记但当前未授权」根内的目录别名。 | `src/workspace-routing.ts` 新增 `resolveWorkspacePath()`，无路由时也保留规范目标；`src/workspace-files.ts` 的 `list`、目录 `changes` 回退以及共享权威的逐帧复核同时检查请求拼写与实际目标，命中 withheld 边界即 `workspace-file/outside-workspace`。 | `tests/workspace-routing.spec.ts` 的 list / path-watch 两条规范目标回归（先红后绿）。 |
| P2-2 旧会话第二次恢复后，Auto Review 把相对文件活动归到旧目录 | 成立（复现）。`liveEventCounts` 只在进程内有效；再次恢复时计数清零，上一次运行写入的 live 相对操作被全量重放，并被废弃的 `working-directory/change` 链带到旧目录，从而注入错误的嵌套 `AGENTS.md`。 | `src/compat/instruction-activity.ts` 同时维护 Host 链（只认 `workspace-root/change`）与 legacy 链，并新增 `workingDirectorySemantics()`：用 Host 登记的 working-directory 投影 `stateVersion`（`0.2.2` 线及更早 `1`、`0.2.3` 起 `3`，经公开 `checkpoint()` 读取，不比较版本字符串）作结构证据，判定 `honor-legacy` / `ignore-legacy`；读不到版本时退回「投影重建目录与两条链终点」的比对，都无法判定时只接受两条链一致的相对目标（绝对路径与 OPS 历史校验不受影响）。`src/instructions.ts` 在 snapshot 时传入该证据。 | `tests/instructions.spec.ts`：再次恢复回归 + 0.2.2 线投影仍生效时继续按 legacy 链归因；`tests/instruction-activity.spec.ts` 六条语义/归因单测。 |
| P2-3 Files 页头路径与文件树不一致 | 成立。alpha.2 给 Files 槽位的 `absolutePath` 是有效目录、原生树也浏览它，但 `RootSwitcher` 优先用面板 `list` 的 `view.primaryRoot`（Registry 身份 = Session 原始项目）渲染页头路径与 tooltip。 | `src/client/RootSwitcher.tsx` 的主根选择改用 Files 槽位传入的 `primaryPath`（有效目录）显示浏览路径、tooltip 与 open-in-app 目标；`view.primaryRoot` 仅保留给 Registry/管理对话框。 | `tests/client-switcher.spec.tsx` 的 worktree 页头路径回归。 |
| P3 双语兼容笔记残留 `alpha.1` 支持声明 | 成立。§1 重复维护的 allowlist 停在 `0.2.2-rc.2`，peer 串列入 `0.2.3-alpha.1`，开发 pin 仍写 `0.2.2-rc.5`，与 §25 冲突。 | 两份笔记的 §1 改为链接 `src/compat/dsh-version.ts` / `package.json` / `pnpm compat:check` 的唯一真源，不再复制版本串；§25 补充恢复重放的目录证据规则。 | `pnpm docs:check`。 |

边界：P2-1 与 P2-2 的修复都是「证据不足时拒绝或跳过」，不新增读取 ACL，也不把版本字符串比较引入运行时。P2-2 对无法证明目录的旧相对活动是保守丢弃——可能少注入一条**旧**的嵌套指令，但不会把指令注入到操作从未到达的目录。

### 复审补正（2026-11-24，`b94d1e2`）

对上一轮修复的复审确认 1 项 P2 回归与 1 项 P3 文档残留，两项均成立并已修复：

| 缺口 | 复核结论 | 修复 | 回归 |
|---|---|---|---|
| P2 旧版会话进入附加根、成功读取、再回到主根后，恢复时丢失嵌套指令 | 成立：上一版只用两条目录链的**终点**判断宿主语义；回到主根后两链终点相同，分类退化为 `unknown`，中途的相对读取被保守跳过，Auto Review 快照漏掉实际工作目录的 `AGENTS.md`。 | 宿主登记 working-directory 投影的 `stateVersion` 是目录代际的结构证据：0.2.2 线及更早为 `1`（折叠 `working-directory/change`），0.2.3 起为 `3`（折叠 `workspace-root/change`）。`src/compat/session-directory.ts` 新增 `workingDirectoryStateVersion()`，经公开的投影 `checkpoint()` 读取并按 registry 缓存；`workingDirectorySemantics()` 优先采用该版本，读不到时才回退链终点比对。alpha.2 对归属不明相对活动的保守跳过保持不变。 | `tests/instructions.spec.ts`：同一「进入 → 读取 → 返回」日志按 `stateVersion` 1 / 3 各一条（1 发现嵌套指令、3 保守跳过）；`tests/instruction-activity.spec.ts` 两条语义/归因单测（先红后绿）。 |
| P3 兼容笔记与实现冲突 | 成立：中文笔记仍把 `alpha.1` 写成有运行时测试与联合冒烟证据的车道；两份笔记仍称 Files 页头有效目录来自 `RootsView.effectiveCwd`。 | 中文笔记改为「alpha.1 不在合同内、无车道/测试/联合冒烟，只作源码对照」；两份笔记改为 Files 页头路径/tooltip/open-in-app 使用 Files 槽位 owner 的 `absolutePath`（上游 `selectSessionDirectory` 的有效目录），`view.primaryRoot` 仅作 Registry 身份，`RootsView.effectiveCwd` 用于工作区菜单等其它展示；安静陷阱 9 同步为投影 `stateVersion` 判定。 | `pnpm docs:check`。 |

边界：`stateVersion` 只作为**结构**证据（投影注册表公开的 schema 版本），不做 DSH 发布字符串比较；版本不可读时回退旧链—终点比对，因此没有投影注册表的测试栈/裸组合行为不变。

### 含旧目录事件的快照

日志含 `working-directory/change` 时，Auto Review 先读取宿主的目录投影版本。已验证的 `1` 与 `3` 分别对应旧版与新版事件语义。版本缺失或无法识别时，才比较具有已记录起点或目录变更的事件链。缺少 `header.cwd` 且新版事件链没有目录记录时，部署默认目录与旧链终点相同也无法证明旧事件生效。

`checkpoint()` 会复制会话的所有投影状态。Cordis 的服务查询返回新的代理，因此已识别的版本缓存于指令服务的挂载周期内。读取失败的后续快照仍可重试。回归夹具按 `register()` 的返回形状选择读取入口：旧版通过注册表读取，返回投影 handle 的版本通过 handle 读取。适用的 DSH 发布以[精确支持合同](../../src/compat/dsh-version.ts)为准。

## 证据边界

本文只记录上游源码与发布元数据对照。本机与 CI 的执行证据（含 `0.2.3-alpha.2` 车道的 Auto Review 联合冒烟、三 OS 矩阵与实机目检）只记[路线账本](../plans/active/2026-09-12-multi-root-workspace.md)。
## 0.2.3-alpha.3（2026-11-28）

| tag | commit | 发布提交 | npm dist-tag |
|---|---|---|---|
| `dsh-v0.2.3-alpha.2` | `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` | `267805d20d` | `alpha`（上一基线） |
| `dsh-v0.2.3-alpha.3` | `841f76d3c5` | `bb64ccbbf1` | `alpha` |

`alpha.3` 从 `alpha.2` 起合入一周主线开发（6033 个文件）。与插件接缝有关的服务端变更集中在 `dsh-tools`、`dsh-fs`、`session-format`、`api/workspace-files`、`sandbox` 与四个 SSH 包；客户端侧同时发生三件结构性变化：三个 Client 包改为 `immediately` 动态插件、宿主切换到 React 19、Slot 渲染器给 list/Factory/HOC 增加 DOM 根。上游升级指南位于 `docs/upgrade-guide/v0.2.3-alpha.2/`（`tool-registry-roots`、`client-packages-dynamic-plugins`、`react-19-client-runtime`、`list-item-roots`、`factory-content-roots`、`hoc-slot-children-outlet` 等）。

### 服务端接缝逐项分类

| 接缝 / 上游源码 | 变化 | 分类与插件处理 |
|---|---|---|
| `@deepseek-ai/dsh-tools`（`src/{index,contracts,registry,step,batch,pipeline}.ts`） | 执行器模型改为根工具注册表：`setExecutor`/`ToolExecutor` 删除，新增 `setRoot(ToolRegistry)`、`include()`、`get()`/`getAll()`；`register(tool)` 不再接受 `{ when }`；`ToolExecution` 的 `toolSet` 改为 `toolStep`，并新增 `definition`；`executeToolBatch(input, pipeline)` 去掉 `maxParallel`；`ToolNotFoundError` 第二参数改为可直接调用的入口名列表；`projectToolSchema` 等名字不变。 | **运行时适配（测试栈与 Auto Review）**：插件产品代码只注册 `tools/execute` 瀑布监听并读 `exec.name`/`exec.agent`/`exec.signal`，事件形状不变，工具上限（toolAccess ALS）与 PTC 内外层判定无需修改；远程工具注册只传一个定义，签名也兼容。测试栈的 `installToolExecutor` 增加结构分支：有 `setRoot` 时从 `dsh-tools/pipeline` 动态取 `NativeToolRegistry` 并 `setRoot`，否则走原 `setExecutor` 分支；`executeTool` 的批式判定同时接受两种选择器；新增 `listToolDefinitions` 统一读 `getAll()`（alpha.3）或 `schemas()`（旧线）并投影为模型 schema。Auto Review 的 PTC 会话事件声明随包改名迁到 `@deepseek-ai/dsh-tool-registry-ptc/types`，否则 `tool/ptc-dispatch-start` 从 `SessionEventMap` 消失、fork 无法编译。 |
| `dsh-fs` `writeBytes`（`fs`、`fs-local`、`fs-sandbox`、`fs-ssh`） | `FileSystem` 新增 `writeBytes(target, data, expected?, signal?, sandboxPolicy?)` 全文件字节写入；`LocalFileSystem` 实现为同一把锁与版本守卫下的原子写（`writeFileAtomic` 接受 `Uint8Array`），`SandboxedFileSystem` 逐调用过策略围栏，`SshFileSystem` 以 8 MiB 上限走 base64 远程写。 | **运行时适配（安全）**：这是插件 fs 提供者必须接管的第六种变更路径。`MultiRootFileSystem` 继承 `LocalFileSystem`，若不接管 `writeBytes` 会绕过附加根围栏、`toolAccess` 上限与 Registry 准入。适配沿用“后端能力安装”模式：`src/compat/fs-patch.ts` 的 `AdditionalMutation` 增加 `writeBytes`（策略参数位置同为第 5 个），旧宿主没有该方法时安装器自动跳过；回归覆盖空附加根下与上游 `SandboxedFileSystem` 的模式矩阵一致、写只读附加根/未登记目录被 `FS_SANDBOX_DENIED` 拒绝且无落盘、`apply_patch` 之外的工具上限同样约束字节写。 |
| `dsh-sandbox` `src/escalation.ts` | `approveEscalation` 不再把“目标比当前模式更弱/相同”当参数错误：同模式或更弱模式是无审批 no-op，未知模式与“非更宽”组合才抛 `SANDBOX_ESCALATION_INVALID_ARGUMENT`；文档从“严格更宽”改为“更宽”。 | **无产品代码适配**：插件只包装 `approval.request` 并在 `danger-full-access:` 原因前缀上做一次性放行（ADR-0036），升级判定仍由上游函数完成；现有 escalation 回归通过。 |
| `dsh-session` / `session-format` | `SessionHeader.origin` 从 `'subagent'` 扩为 `'subagent' | 'side'`；side 会话是带 `parentSession` 的 fork（来源会话可列出自己的 side 会话），不作为侧栏行；subagent 与 side 共用 `parentSession` 字段但语义不同。 | **运行时适配（Auto Review）**：reviewer 的 `isDirectParentInstruction` 改为先要求 `header.origin === 'subagent'`，side 会话的父消息只作 fact。current fork 重冻到 alpha.3 字节并同步该分类；旧宿主没有 side 会话，行为等价。插件 instructions/registry 身份仍只用 `session.header.cwd`，不受影响。 |
| `api/workspace-files` `list`/`changes` | 目录 target 的 workspace 检查从“规范目标在根内”扩展为“规范目标在根内，或后端未解析拼写按子名从根下降”（新增 `descent.ts` `workspaceDescent`），即工作区内指向区外的目录软链现在可以被列出/观察；`search` 仍只在根内。 | **边界保持**：插件的路由/withheld 检查同时检查请求拼写与规范目标，因此“登记但当前未授权”的根仍被 `workspace-file/outside-workspace` 拒绝（既有 list/watch 规范目标回归继续覆盖）；新增的软链接受是上游的读取语义，不改变插件的授予集合。`src/workspace-files.ts` 的回退注释与迁移文档同步说明。 |
| `@deepseek-ai/cordis` 4.2.0-alpha.2 / `schemastery` 3.20.0-alpha.2 / loader 1.2.0-alpha.2 | vendor 小幅 bump；`Context.root` 符号探测（ADR-0040 的 `cordis-root`）继续覆盖 4.1/4.2 两代；Node `engines` 与 alpha.2 相同（`^24.22.3 || >=26.13.1`）。 | **无适配**：只更新 dev pin / peer range / release-age 与 lockfile；`cordis` peer 追加 `4.2.0-alpha.2`，`schemastery` peer 追加 `3.20.0-alpha.2`。 |
| `dsh-ssh` / `dsh-fs-ssh` | `fs.writeBytes` 远程方法：helper 侧校验 8 MiB 上限、解析 policy 后转调 `ctx.fs.writeBytes`，协议新增 `writeBytesResultSchema` 与 `MAX_BYTE_WRITE_BYTES`。两包其余 `src` 未变；`sandbox-ssh`/`subprocess-ssh` 的 `src` 树与 alpha.2 逐字节相同。 | **SSH 地板扩展**：变更纯属新增的字节写管道，插件远端浏览/预览/下载/搜索不调用这个方向；把 `SUPPORTED_SSH_RELEASES` 扩到 `0.2.3-alpha.3` 并保持四个包必须与宿主同版本。SSH 仍仅 macOS/Linux、默认关闭。 |
| `tool-fs` `applyPatch` 默认值 | `applyPatch` 未设置时跟随 `edit`，出厂 row 不再写 `false`，因此模型默认看到 `apply_patch`（native 为 JSON 工具、PTC 为 binding）。 | **无产品代码适配**：插件早已把 `patchText` 纳入同一 fs 围栏与准入（alpha.2 起）；工具出现与否由上游 row 决定，冒烟/回归按实际工具集断言。 |
| `dsh-llm` `INVALID_TOOL_ARGUMENTS` | pi-ai 路由的非法完成参数从 `MALFORMED_RESPONSE` 拆出为可重试的 `INVALID_TOOL_ARGUMENTS`，默认重试策略包含它。 | **无影响**：插件不分类 LLM 失败码；Auto Review 的 `GenerateOptions` 形状不变。 |
| 其余接缝 | `dsh-api-session-controller`（fork 的 `origin: 'side'`、Workspace 附着失败仍发布 child、model catalog 改读 `isModelInCatalog`）、`dsh-llm`、`dsh-agent`/`agent-loop`（`Agent.model` 选择控制器、消费记账折叠）、`dsh-session` 持久化、`dsh-settings`、`dsh-storage-*`、`dsh-skill*`、`dsh-lsp*`、`dsh-subprocess`、`dsh-system-prompt`、`dsh-commands` 的 `src` 树与 alpha.2 相同或只改注释/新增导出；会话格式仍为 4。 | **无影响**。插件 subagent 夹具补 `parent.model`（alpha.3 的委派会读父 Agent 当前模型），其余由测试栈按现状通过。 |

### 客户端结构性变化

1. **三个 Client 包成为 `immediately` 动态插件**（`#9451`/`#9452`）：`ui-slots`、`ui-primitives`、`ui-dockkit` 的包根不再是浏览器模块，而是只导出空 `apply` 的 Host 入口；值导出在 `<package>/client`，由 Web 模块加载器注册。模块表保留两条承诺：Node 类型侧根与 `/client` 指向同一份声明（`declare module '<package>'` 与 `'/client'` 合并），浏览器侧 `require('<package>')` 与 `require('<package>/client')` 返回同一导出。插件因此**不**改运行时的裸 specifier：它要同时跑在 alpha.3 之前没有 `/client` 条目的宿主上；alpha.3 模块表会把 `/client` 归一化到裸 id，所以两种拼写在该宿主都可用。受影响的是在 Node 里加载浏览器代码的测试与脚本：`tests/client-slot-probe.spec.ts` 的模块表预加载 `ui-slots/client` 再加载 renderer，`scripts/gen-detail-preview.mjs` 改读包的 `src/client/icons/artwork.ts`（alpha.3 的 `lib/client.js` 是压缩 bundle，无法再按表解析字形）。open-in-app fork 的六个逐字节文件在上游只改了 import specifier（根→`/client`），fork 保持裸 specifier 并在 FORK.md 记为已审阅差异。
2. **React 19**（`react-19-client-runtime`）：Web/Desktop 模块表提供 React 19.3，DSH 不再支持 React 18；React 18 bundle 创建的元素在 React 19 下不渲染。插件 devDependencies 升到 `react`/`react-dom` ^19.3.1、`@types/react` ~19.3.2、`@types/react-dom` ~19.3.0，客户端外部化仍是 `react`/`react/jsx-runtime`/`react-dom`/`react-dom/client`，没有内联副本；两处类型修正：`useRef<number>()` 需要显式初值、`RefObject<HTMLDivElement>` 改为 `RefObject<HTMLDivElement | null>`。React 19 的调度还暴露一个**真实竞态**：`RootSwitcher` 的刷新对账 effect 可能带着旧 render 的 `selected` 在选定新根之后运行，把选择改回旧根。修复为“被后续 render 取代的 effect 直接返回”（`selectedRef.current !== selected`），本地/远端两条对账 effect 共用；原有 switcher 用例即为回归。
3. **Slot DOM 根**：`list` slot 的每个 win 现在包在 `[data-slot-item]` 根里；Factory 输出包在 `[data-slot-factory="<name>"]`（Factory 返回 `null` 也有）；HOC 转发内容包在 `[data-slot-children="<key>"]`。三者都是 `display: contents`，但会改变直接子代/兄弟选择器与 `:empty` 判定。插件样式里唯一依赖“slot anchor 直接子是 occupant”的规则是 Files 头部 `.externalActions` 的 unwrap（把 wrapper 降为 `display: contents`），现同时匹配旧形状与 `> [data-slot-item] >` 形状；`client-styles` 增加 item-root 用例。Files 树 Factory 的调用侧只读回调，Factory 根不影响；预览导航 retarget 仍以 `aside[data-files-navigator]`/`[data-files-body]` 为锚点，不受影响。
4. **预览覆盖机制迁移**：`FilesBody` 删掉 `data-files-navigator-row` 与整套“covered”规则，预览侧改由 `.content` 行按 `[data-slot-factory='sidebar.files.navigator'] > [data-files-navigator-mode='fill']` 隐藏兄弟；插件自有的远端预览 Viewer 一直用自己的 `.mrfw-previewFolder-fill` 规则，不消费上游这些规则，故无需跟随；其 DOM 上的同名属性仅作视觉对位保留。`ui-sidebar-files` 的 `FilesBody.module.css`/`FileTree.module.css` 其余改动（header handoff 的 `--files-handoff-display`、`light-dark()` 描边、`accessory:empty`）属于插件未镜像的 header/accessory 部分；legacy fork 不按 alpha.3 重拷（会替换旧的 store/face，丢掉旧宿主）。

### Auto Review 联合合同

- alpha.3 的 reviewer `index.ts` 相对 alpha.2 只改三处：PTC 类型导入包名、`isDirectParentInstruction` 的 side 语义（含调用点）、以及 alpha.1 起就有的 import 顺序与 `ctx[Context.root]` 拼写。`locales.ts` 逐字节不变。
- 处理方式：把 `current/upstream.ts` 重冻到 alpha.3 字节（blob `4386e42989`，sha256 `f75f9692…`），把上述行全部纳入 `current/fork.patch` 的替换范围，fork 实现同步 side 语义；差分门禁的 upstream 哈希与 tail 归一化（`ctx[Context.root]`）同步更新，第 9 项仍禁止直接拼任一 cordis 根 API。联合集合扩到 **13 个精确发布**，current 编译 pin 前移到 `0.2.3-alpha.3`。
- 开发包按发布改名：`@deepseek-ai/dsh-tool-executor-native`/`-ptc` 在 alpha.3 变为 `dsh-tool-registry-native`/`-ptc`。一份 manifest 不能同时持有两种名字，`scripts/lib/auto-review-development.mjs` 新增按基线的 `renamedDevelopmentPackages`（`since: '0.2.3-alpha.3'`），`upgrade-dsh` 与 fork 门禁都按目标发布选择拼写；Auto Review 迁移测试用动态探测加载当前车道实际安装的插件。

### 其余客户端复刻与文档

- `ui-open-in-app` 六个逐字节文件在 alpha.3 只改 import specifier；fork 保持裸 specifier（旧宿主兼容）并更新 FORK.md 的已审阅差异。
- `files-tree` FORK.md 记录 alpha.3 的 item/Factory 根、预览覆盖迁移、`externalActions` unwrap 的双拼写与“不从 alpha.3 重拷 legacy 文件”的选择。
- 本次不改用户可见行为、配置格式或默认值；SSH 仍为实验性、默认关闭，远端文件能力仍按绑定默认关闭。

### 逐树核对（`alpha.2 → alpha.3`，`git rev-parse <tag>:<path>`）

变化：`fs/src`、`fs-local/src`、`fs-sandbox/src`、`sandbox/src`、`session-format/src`、`api/workspace-files/src`、`core/tools/src`、`core/agent/src`、`core/agent-loop/src`、`llm/src`、`api/session-controller/src`、`client/ui-sidebar-files/src/client`、`client/ui-open-in-app/src/client`、`client/ui-slots` 等三个 Client 包的入口与导出面、`ssh/ssh/src`、`ssh/fs-ssh/src`、`experimental/auto-review/src`。

未变：`sandbox-local/src`、`sandbox-policy/src`、`sandbox-windows-acl/src`、`storage-domain/src`、`storage-json/src`、`session/src`、`session-projection/src`、`working-directory/src`、`agent-instructions/src`、`system-prompt/src`、`api/workspace-files` 之外的 `api/*`、`skill/src`、`skill-filesystem/src`、`settings/src`、`lsp/src`、`lsp-stdio/src`、`session-query/src`、`typert/protocol` 之外的 typert 包、`commands/src`、`client/connection/src`，以及 `ssh/sandbox-ssh/src`、`ssh/subprocess-ssh/src`。

### 提升步骤（本分支已执行）

1. `node scripts/upgrade-dsh.mjs 0.2.3-alpha.3` 重指 devDependencies / cordis / schemastery / release-age；`pnpm install --no-frozen-lockfile --config.minimumReleaseAge=0`。
2. `SUPPORTED_DSH_RELEASES` 末尾加入 `0.2.3-alpha.3`（28 个精确版本），全部 DSH peer 与四个 SSH peer 同步追加，`peerDependencies.cordis` 追加 `4.2.0-alpha.2`、`schemastery` 追加 `3.20.0-alpha.2`；`SUPPORTED_SSH_RELEASES` 追加 alpha.3（保持 allowlist 后缀）。
3. Auto Review：重冻 current 基线、更新 fork/patch/门禁、联合集合 13 个、编译 pin alpha.3、开发包改名映射。
4. fs：`writeBytes` 纳入 `AdditionalMutation` 与空附加根差分测试；客户端 Slot 根、React 19、动态 Client 包与预览生成脚本同步。
5. 文档：本文件、AGENTS.md、八语言 README 支持矩阵、Auto Review FORK/README、客户端 FORK、兼容笔记双语、ADR-0040 修订与路线账本。

### 安静陷阱

- **`writeBytes` 不是“另一个 writeText”**：它是新的变更入口，漏接管就绕过 read-only 附加根、toolAccess 上限与 Registry 准入；旧宿主没有该方法，必须按实例能力安装而非写死 `override`。
- **Client 包根在 Node 里不再有值**：测试/脚本若静态 import 根并在 Node 执行会拿到空 `apply`；用 `/client`（并 alias 到 `src/client/index.ts`）或像本插件一样只把根当类型来源。运行时的裸 specifier 仍可用，但这是 Web 模块表的兼容承诺，不是 Node 语义。
- **list item 根会静默废掉直接子代选择器**：样式对 occupant 的 `> [data-slot]` 假设要么改成后代/双拼写，要么在 `[data-slot-item]` 上验证；`empty` 判定同样多一层。
- **React 19 会放大 effect 竞态**：异步刷新完成时若沿用旧 render 的闭包选择，可能把用户刚选的新根改回去；对账 effect 必须先判断自己是否已被后续 render 取代。测试不要依赖“同一 tick 内画了又关”的时序：对异步表单用 `findBy*`，对长轮询先让 Dialog 画出来再释放结果。
- **重冻 Auto Review 基线要同时改三处**：`upstream.ts` 字节、`fork.patch`（含新替换行）、门禁哈希与 tail 归一化；只改其中一处，差分门禁会拒绝。
- **开发包改名按发布分支**：alpha.3 车道装 `tool-registry-*`，0.2.2 车道仍装 `tool-executor-*`；`upgrade-dsh` 删错名字会让旧车道 install 失败或让 Auto Review 测试找不到插件。
- **SSH 地板扩展的依据是新增管道**：alpha.3 只给 `dsh-ssh`/`dsh-fs-ssh` 加了 `writeBytes` 转发，其余两个包逐字节不变；仍要求四包与宿主同版本，不能按“文件大致相同”放宽。
- **不要在 alpha.3 上重拷 legacy Files 树**：`files-tree` 的 legacy 基线固定在 `0.2.2-alpha.2`，alpha.3 的组件依赖新的 pane/Factory 契约，重拷会让旧宿主失去树体接管。

### 证据边界

本机证据（macOS arm64、Node 24.18.0、pnpm 11.25.0）记录在路线账本对应条目；完整 vitest 的共享 Registry/follower IPC 用例在本会话沙箱下仍按既有环境类失败（23 例，与改动路径无关），三 OS 矩阵、Windows ACL 与真实安装由 PR CI 判定。本文件只记录上游源码、发布元数据与接缝判定。

## 0.2.3-alpha.4（2026-12-06）

| tag | commit | 发布提交 | npm dist-tag |
|---|---|---|---|
| `dsh-v0.2.3-alpha.3` | `841f76d3c51966375ebed9b25512ebce4ac02079` | `bb64ccbbf1` | `alpha`（上一基线） |
| `dsh-v0.2.3-alpha.4` | `da0d9842537f4ce472691d53ad9467eaa5a0b0a8` | `086c2aa5f394717b2e3e16d8503266623ffd4cb4` | `alpha` |

`alpha.4` 是 `alpha.3` 之后的约一周主线开发（tag 间 diff 4005 个文件）。上游没有新增 `v0.2.3-alpha.4` 升级指南目录；破坏性变更继续登记在 `docs/upgrade-guide/v0.2.3-alpha.3/` 下：`session-store-package`、`session-data-package`、`session-construction-data`、`session-empty-seed`、`tool-call-parent`、`environment-protocol-1`、`cordis-emit-error-isolation`、`cordis-listener-removal-snapshot`、`desktop-files-remote` 等。本节是插件侧接缝判定的唯一权威记录，路线账本只引用结论。

### 服务端接缝逐项分类

| 接缝 / 上游源码 | 变化 | 分类与插件处理 |
|---|---|---|
| `dsh-session` / `dsh-session-store` / `dsh-session-data` / `dsh-session-data-persisted` | Session 存储拆包：`dsh-session` 不再是插件，`Session`/`SessionStore` 降为接口（值导出删除，`Session.create`/`SessionStore.create(id, options)` 等旧构造一并移除）；`dsh-session-store` 提供 `ctx.sessions` 并导出运行时 `Session`/`SessionStore`；`dsh-session-data` 是数据层库（`ArraySessionData` 等），`dsh-session-data-persisted` 是其 provider。AgentLoop 改经 `ctx.sessionData` 创建/打开/fork 会话，无 provider 时 AgentLoop 不加载。 | **仅测试/脚本夹具，运行时零导入**：发布包不 import 这四个包（只作 devDependencies，绝不进 peer）；`scripts/lib/session-fixture.mjs` 按代探测——旧代用 `dsh-session` 的运行时导出，alpha.4 用 `dsh-session-store` + `dsh-session-data` 组合出同一组 `SessionStore`/`detachedSession`/`createTestSession`/`prepareTestSession` 形状，`tests/support/session.ts` 单点再导出，约 35 个测试文件与 6 个脚本迁移。手动组装 AgentLoop 的探针（`verify-ops-activity`）在 alpha.4 上先挂真实 `SessionDataPersisted`（无 `sessionPersistence` 时为内存），不伪造 `sessionData` 服务。`upgrade-dsh.mjs` 用 `dsh-base@<version>` 的 dependencies 探测拆分是否存在（alpha.4 声明 `dsh-session-store`，alpha.3 没有），把三个包作为 dev-only pin/移除。 |
| `dsh-tools` `contracts.ts` / `pipeline.ts` + 可选实验包 `dsh-tool-environment`、`dsh-environment(-local/-ssh/-ssh-config)`、`dsh-fs-env` | 原生工具环境：`ToolDefinition.environment`（`'bound' \| 'explicit' \| 'independent'`）与 `resolveEnvironment` 把 `ToolEnvironmentTarget {id, cwd?}` 解析后写进受信 `ToolExecution.environment`（`tools/pre-execute` 之前，嵌套调用继承父目标）；`ToolExecutionInput.parent` 由 `ToolExecutionToken` 变为 `ToolCallParent {token, environment}`；带目标而定义不支持时报 `ENVIRONMENT_UNSUPPORTED`。 | **新增运行时边界（fail-closed）**：带目标的原生工具调用整个在 `ctx.fs`/`ctx.sandbox`/子进程围栏之外执行，`remoteSandboxPolicy` 只携带上游 mode 与目标 cwd、不含本插件的只读拒绝；因此 `src/compat/tool-context.ts` 新增 `nativeToolEnvironmentRefusal`，`scope.ts` 的 `aroundTool` 与 `tools.guard` 在本地准入之前拒绝，`review-context.ts` 的 `build` 在收集任何本地约束前抛出同一拒绝——Auto Review 的 pre-execute 先于 guard 时同样不泄漏本地约束。只对 `exec.environment !== undefined` 的原生非本地派发生效；`independent`/本地/无目标调用不受影响。`exec.parent` 的存在性判断不变（插件只查存在）。跨版本 `tools/execute` 事件回归与真实 pipeline 回归（`environment:'bound'` + `resolveEnvironment`）覆盖该边界；reviewer 侧断言非本地目标在 session/registry/fs 任何收集前被拒。 |
| `dsh-skill-filesystem` | `FileSystemSkillProvider` 构造函数新增可选注入 `ctx.inject(['environments'], …)`；`SkillLookupOptions.environment` 让点名非本地环境的查找经 `ctx.environments`/`dsh-fs-env` 读项目根，其余根仍在宿主。 | **运行时适配（测试夹具）**：插件 `src/skills/reader.ts` 的委托上下文补 `inject: () => () => {}`——注入保持 pending、`environmentFiles` 不设置（测试栈不挂 environments），行为与 alpha.3 一致；插件自身的 skill 查找不传 `environment`，本地行为不变。 |
| `@deepseek-ai/cordis` 4.2.0-alpha.3 / `schemastery` 3.20.0-alpha.3 | `ctx.emit()` 运行所有监听：同步抛错收集后抛单个 `AggregateError`（`one or more listeners of event "<name>" failed`），监听返回的 rejected promise 经该监听的 logger 记录而不外抛；所有 dispatch 模式跳过“轮到自己时已注销”的监听（waterfall 中已注销监听改为调用 `next()`）；`internal/update` 监听同样包一层 removed 标记。`reflect.ts` 仅重写访问错误的堆栈增强。 | **无直接依赖**：插件只按常规 `ctx.on`/`ctx.emit`/`ctx.waterfall` 使用，不依赖“首个抛错中断”或监听失败的传播形状；`dsh-tools` 的 `tools/change` 文档已声明 AggregateError 契约。cordis 4.1/4.2 两行宿主都由 `src/compat/cordis-root.ts` 的结构探测覆盖。 |
| `fs-local` / `dsh-util-file-operations`（新包） | `LocalFileSystem` 的文件操作实现抽到共享 `fileOperations` 工厂（`@deepseek-ai/dsh-util-file-operations`），方法体变为 `this.files.*` 委托；`internals` 类型由 `FsIoInternals` 更名 `FileOperationHooks`。 | **方法形状不变**：`resolve`/`stat`/`lstat`/`readText`/`streamText`/`readBytes`/`readByteRange`/`listDir`/`writeText`/`writeBytes`/`editText`/`patchText`/`deleteFile`/`moveFile`/`watch` 签名与每目标锁序不变，`MultiRootFileSystem` 的覆盖点不变；插件不设置 fs `internals`。`fs` 只在 `fs/*-intent`/`fs/observed` 事件文档补 environment 说明，`fs-sandbox` 的 `src` 逐字节不变。 |
| `sandbox-local` / `dsh-util-bwrap`（新包） | bwrap profile 抽到 `dsh-util-bwrap`（`bwrapProfileArgs`/`bwrapRunnerArgv`/`BWRAP_DENIAL_SIGNATURES`/`BWRAP_RUNNER_FAILURE_RULES` 原样搬迁）；`sandbox-policy` 只改注释措辞（"immutable cwd"→"current workspace root"，`resolve()` 实现未动）。 | **Seatbelt/bwrap 形状不变**：`seatbeltProfileArgs`/`seatbeltExec` 留在原地，bwrap argv 逐参数一致（`['bwrap', ...bwrapProfileArgs(policy)]` ≡ `bwrapRunnerArgv(policy)`）；插件方言断言继续按现有 argv 钉住。 |
| `client/ui-react`（新包） | React 19 运行时改由专用 `immediately` 行 `dsh-client-ui-react` 提供，模块 id 仍是 `react`/`react-dom`/`react-dom/client`/`react/jsx-runtime`（另加 `react-virtual`）。 | **无适配**：插件客户端 external 的正是这组裸 module id，Web/Desktop 模块表解析结果不变；devDependencies 已是 React 19。 |
| `api/workspace-files` `desktop-files.ts`（新）+ `client/ui-open-in-app` | 桌面文件动作从 `session` Remote 命名空间迁到 `desktopFiles`（`canOpen`/`open`/`applications`，参数与结果不变）；`nativeOpen` 选项移到 `workspace-files` 行；ui-open-in-app 客户端文件控件随迁移重构（`OpenInAppAction`/`OpenTargetButton` 等 useCallback 化）。 | **Open-in-App 目录路由不变**：插件消费的宿主 `packages/host/open-in-app/src` 逐字节不变，目录分体按钮走的 native slot 与 `compat/open-in-app-routes` 通告不变；`desktopFiles` 是上游的文件控件迁移，不是插件目录 HTTP。ui-open-in-app fork 保持钉在既有修订——alpha.4 对两个逐字节文件的改动是内部 memoization 重构、无契约变化，FORK.md 记录该决定。 |
| 四个 SSH 包 + `experimental/auto-review` | `src` 树与 alpha.3 逐字节相同（`git rev-parse <tag>:<path>` 核对）。 | **源相同**：`SUPPORTED_SSH_RELEASES` 追加 alpha.4（保持 allowlist 后缀，8 个精确版本）；Auto Review 冻结副本不重冻（reviewer `src` 逐字节相同），仅 `AUTO_REVIEW_CURRENT_COMPILE_PIN` 前进到 alpha.4，联合集合 13 → **14**。 |
| 其余接缝 | `dsh-environment`/`environment-local`/`environment-ssh`/`environment-ssh-config`、`dsh-fs-env`、`client-ui-environment`、`dsh-tool-environment` 均为 experimental 新包；`agent`/`agent-loop`/`session-*`/`llm`/`settings`/`storage`/`skill` 其余包、`typert`、`commands`、`client/connection` 的插件可见面不变或只是随拆包改名。 | **无影响**：插件不引用这些包；`dsh-session` 的类型面（`Session`/`SessionStore` 接口、`buildSessionHeader`/`checkSessionLog`/`SessionSeedMode`）仍在，夹具的新旧两代都由同一 helper 覆盖。 |

### 插件自有 SSH 与原生 environment 派发的边界

alpha.4 的 `dsh-tool-environment`/`environment-ssh` 是**上游可选实验能力**：环境注册表把工具条目派发到非本地执行环境，`exec.environment` 标记目标，工具后端完全在插件 `ctx.fs`/`ctx.sandbox`/子进程围栏之外。本插件的个人 SSH 是另一套机制——插件自有的 Connection/SSH provider 与 `remote_*` 工具，不经过 `ToolExecution.environment`，不携带环境目标；`remoteSandboxPolicy` 记录的是上游 mode 与目标 cwd，不是本插件的只读拒绝。因此 fail-closed 只挡“宿主挂载了上游环境注册表且工具定义解析出非本地目标”的原生派发：不主张与上游环境能力共存，也不尝试把其路径本地化；两边互不相交，插件自有 SSH 行为不变。

### Auto Review 联合合同

- alpha.4 的 reviewer `src` 与 alpha.3 逐字节相同（session-store 拆分在 reviewer 树之外），`locales.ts` 不变。
- 处理方式：冻结副本保持 alpha.3 字节不重冻，`AUTO_REVIEW_CURRENT_RELEASES` 追加 alpha.4，`AUTO_REVIEW_CURRENT_COMPILE_PIN` 前进到 `0.2.3-alpha.4`；联合集合 **14** 个精确发布。差分门禁与第 9 项根探测断言不变。
- `scripts/upgrade-dsh.mjs` 的 Auto Review 开发包按基线映射不变（alpha.4 仍是 `0.2.3-alpha.3` 起的 `tool-registry-*` 拼写）。

### 提升步骤（本分支已执行）

1. `node scripts/upgrade-dsh.mjs 0.2.3-alpha.4` 重指 devDependencies / cordis `4.2.0-alpha.3` / schemastery `3.20.0-alpha.3` 与 release-age；`pnpm install --no-frozen-lockfile`。
2. `SUPPORTED_DSH_RELEASES` 末尾加入 `0.2.3-alpha.4`（29 个精确版本），全部 DSH peer 与四个 SSH peer 同步追加，cordis/schemastery peer 追加 alpha.3 变体；`SUPPORTED_SSH_RELEASES` 追加 alpha.4（8 个，保持后缀）。
3. Session 拆包：新增 `scripts/lib/session-fixture.mjs` + `tests/support/session.ts`，约 35 个测试文件与 6 个脚本迁移；三个 session 包仅 devDependencies。
4. 原生 environment 边界：`nativeToolEnvironmentRefusal` 接入 `aroundTool`/`tools.guard`/`review-context.build`，新增跨版本 dispatch 回归、真实 pipeline 回归与 reviewer 拒绝回归。
5. `src/skills/reader.ts` 委托上下文补 `inject`；`verify-ops-activity` 在 alpha.4 挂真实 `SessionDataPersisted`。
6. 文档：本文件、AGENTS.md、八语言 README、CONTRIBUTING 双语、Auto Review FORK/README、SSH 用户指南、开发工作流、兼容笔记双语、路线账本。

### 安静陷阱

- **`dsh-session` 的 `Session`/`SessionStore` 只剩类型**：值导入在 alpha.4 直接 `does not provide an export named`；测试/脚本必须走 `session-fixture` 的代探测，不要按包名静态 import 运行时值。
- **`ctx.sessionData` 缺 provider 时 AgentLoop 不加载**：手动组装含 AgentLoop 的栈必须先挂 `dsh-session-data-persisted`（无持久化配置时为内存），不能给 `ctx.sessionData` 塞假服务。
- **`exec.environment` 在 pre-execute 之前就位**：围栏必须在 `tools/execute` 瀑布与 `tools.guard` 两处都判，它不是模型参数、不能靠参数检查拦截；`parent` 变成 `{token, environment}` 对象后，嵌套调用继承目标由 pipeline 处理，插件只需继续检查 `parent` 存在性。
- **Cordis `emit` 不再首抛**：监听同步抛错会聚合成 `AggregateError` 且后续监听照常运行；依赖“某监听抛错即中断发布”的代码要改读 `error.errors`。已注销监听在活跃 dispatch 中不再运行，waterfall 中被移除的监听透传 `next()`。
- **bwrap/profile 抽取是搬家不是改形**：`dsh-util-bwrap` 的 argv 与原 `sandbox-local` 逐参数一致，但包名变了——按包名而非行为做兼容判断会误报。
- **`dsh-base` 才是拆分信号**：`dsh-session-store` 是否存在要看 `dsh-base@<version>` 的 dependencies（alpha.4 声明、alpha.3 没有），不要按 semver 位置或 allowlist 下标硬编码。

### 证据边界

本机证据（macOS arm64、Node 24.22.3、pnpm 11.25.0）记录在路线账本对应条目；三 OS 矩阵、Windows ACL 与真实安装由 PR CI 判定。本文件只记录上游源码、发布元数据与接缝判定。
