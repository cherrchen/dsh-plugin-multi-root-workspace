# 插件开发工作流：构建、测试与冒烟

> 状态：MVP（M1/M2/M3）与 `v0.1.1` 硬化批次（H1–H4）均已落地；进度、编号与发布状态的唯一真源见[路线图 §进度总账](../plans/active/2026-09-12-multi-root-workspace.md#进度总账)。本文记录本仓库当前**真实存在**的命令、运行时约束与验证机制；未实现的流程不要写在这里。
> 相关：[需求](../requirements/multi-root-workspace.md)、[架构](../architecture/multi-root-workspace.md)、[ADR-0002 上游耦合策略](../decisions/ADR-0002-upstream-coupling-policy.md)、[ADR-0003 方言 grant 拼接](../decisions/ADR-0003-dialect-grant-widening.md)、[ADR-0009 DSH 兼容性代码契约](../decisions/ADR-0009-dsh-compat-contract.md)

## 1. 目标运行时与版本策略

| 项 | 值 | 说明 |
| --- | --- | --- |
| 开发目标版本（基线） | `0.3.0-rc.4` | 精确 pin 在 `devDependencies`；CI 主车道对每个精确版本覆盖通用和适用的原生验证 |
| 支持矩阵 | [`SUPPORTED_DSH_RELEASES`](../../src/compat/dsh-version.ts) | **精确版本 allowlist**；`peerDependencies` 逐项或，不承诺未来版本 |
| 实测证据 | [路线图兼容提升记录](../plans/active/2026-09-12-multi-root-workspace.md#dsh-023-alpha1--alpha2-兼容提升2026-11-22)（历次记录同档） | 升级车道跑候选的完整套件，旧版回归覆盖所有受支持版本；`upgrade.yml` 只探测候选，不自动扩大 allowlist |
| 运行时门禁 | `multi-root-compat` 行 | 版本不在 allowlist 或核心包混装时，四个安全相关行根本不启动（ADR-0009） |
| cordis | 基线 `4.2.1`；旧版按 `dsh` 声明的范围下限精确 pin | `upgrade-dsh.mjs` 同步重指，并从精确 release-age 条目派生 workspace-only 的 DSH probe overrides 与 cordis 生态 pin（`cordis-plugin-*` / `schemastery` / `cosmokit`，取自目标版本自身 manifest），避免预发布范围导致混装、重复副本导致工具调度 Symbol 不一致或生态版本错代。已有自定义 overrides 时拒绝覆盖；探测后恢复保存的 workspace |

**必须精确 pin**：上游使用多个可变的 npm dist-tag，`latest` / `next` 与 `alpha` 可以指向不同发布线；范围或 tag 不能证明解析到的是已验证版本。`pnpm-workspace.yaml` 里的 `minimumReleaseAgeExclude` 对开发版本的直接与传递 DSH 包、宿主 document tooling 都逐项列出精确版本，供 frozen install 与运行脚本前的依赖自检使用；不使用跨版本通配豁免。它是为此配套的（pnpm 的发布年龄门禁会拦下刚发布的预发布版本）。

`feat/ssh-workspace` 同步主线时，先创建指向当前 HEAD 的本地备份分支，再获取最新的 `origin/main` 并使用 `git merge` 合入，保留两边的提交历史。

## 2. 工具链

| 用途 | 工具 | 配置 |
| --- | --- | --- |
| Node.js | `24.22.3`（0.2.3 车道及以后）、`24.9.0`（0.2.2 车道）、`22.19.0`（旧版回归） | `scripts/ci/plan.mjs` 按版本分流：`0.1.*` / `0.2.0` / `0.2.1` 用 22.19.0，`0.2.2` 用 24.9.0，`0.2.3` 及以后用 24.22.3（上游 alpha.2 的 engines 为 `^24.22.3 || >=26.13.1`） |
| 包管理 | pnpm `11.25.0` | `package.json#packageManager` |
| 类型检查与声明产出 | TypeScript `6.x` | `tsconfig.host.json`（strict、`exactOptionalPropertyTypes`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`、`rewriteRelativeImportExtensions`） |
| 打包 | tsdown（rolldown） | `tsdown.config.ts`：逐入口 ESM bundle 到 `lib/`，`@deepseek-ai/*` 与 cordis 保持 external |
| Lint | oxlint | `.oxlintrc.json`（与上游仓库同一选择） |
| 测试 | vitest | `vitest.config.ts`（`tests/**/*.spec.ts`，`pool: forks`） |
| 覆盖率 | vitest coverage（V8） | `@vitest/coverage-v8`，配置在 `vitest.config.ts#test.coverage`；报告默认写入 `coverage/` |

源码里的相对导入写 `.ts` 后缀（`./containment.ts`）：tsc 以 `rewriteRelativeImportExtensions` 重写为 `.js`，tsdown 在打包时直接解析。

## 3. 命令

```sh
pnpm install            # 安装（首次或改依赖后）
pnpm compat:check       # DSH 兼容性契约：allowlist / peerDependencies / 开发 pin / 已安装树四者一致
pnpm baseline:multi-environment # G0 本地取证（先 build）：版本/源码摘要、逐项测试、八份 web/headless 组合快照；不接 SSH
pnpm lint               # oxlint（host 与 client 半部都扫）
pnpm typecheck          # tsc -p tsconfig.host.json 与 -p tsconfig.client.json 各一次
pnpm build              # tsc 出两面 lib/types/**/*.d.ts + tsdown 出 lib/*.js（host ESM）与 lib/client.js（浏览器闭包工厂）
pnpm licenses:check     # 第三方许可清单与 package.json、lib 制品和 vendored 清单一致（需要先 build）
pnpm licenses:update    # 重新生成 THIRD_PARTY_LICENSE（需要先 build）
pnpm test               # vitest run：单测 + 校验规则 + 注册表（含并发/替换/恢复/跨进程 lease/reclassify/上限）+ 命令/通道 + 空根差分 parity + 方言 grant 矩阵（含 rw/ro）+ per-tool cap（真实 tools/execute waterfall + 方言实跑）+ provider 冲突 + 提示词快照 + client 制品/面板 + 词典 parity + patch 不变量
pnpm test:coverage      # 与 pnpm test 同一套用例，另生成 V8 覆盖率报告并按全局下限判定（需要先 build）
pnpm test:panel-browser # 真实 Chromium 面板块布局回归（独立的 Playwright 配置）
pnpm bench:roots        # 0–64 根的分类耗时与各方言 argv/profile 字节测量（不进 CI 门禁；输出参考 docs/reference/bench-root-scale-darwin.json）
pnpm kernel:probe       # 本机是否真能受限执行（Windows 上用真实上游 runner 双向验证 windows-acl）；能跑的方言写入 DSH_PROBE_VERIFIED_DIALECTS，使其断言必须真跑
pnpm smoke:compose      # 组合门禁（需要先 build）
pnpm smoke:behavior     # 空根直通 + 多根 battery + 注册表/命令 battery（需要先 build）
pnpm smoke:journey      # 跨两个 git repo 的 web/headless 双 profile 旅程（需要先 build）
pnpm smoke              # compose + behavior + journey
pnpm pack:check         # 打包产物门禁：tarball 成员（含 lib/windows-runner.js）、exports 目标、patch 引用模块与传递 chunk
pnpm smoke:packed       # tarball 经 dsh plugin add 装进隔离 $DSH_HOME，从安装副本跑完整 behavior battery（需要先 build）
pnpm verify:all         # lint → typecheck → build → licenses:check → kernel:probe → test → smoke → pack:check → smoke:packed
pnpm docs:check         # 文档结构检查
pnpm soak:tui-registry --help # 真实 TUI / 独立 Host 长期观测；手工验收，不加入普通 CI
```

三个冒烟都要求 `lib/` 已构建（冒烟脚本会检查并提示 `pnpm build`）。

运行面板布局回归前，先用 `pnpm exec playwright install chromium` 安装 Chromium（Linux 缺少系统依赖时加 `--with-deps`），再运行 `pnpm test:panel-browser`。测试在短窄窗口渲染真实「工作区目录」对话框，验证超出 `60vh` 的行触发列表内滚动，并用真实滚轮从列表末端滚到添加按钮。SSH 启用场景还覆盖远端目录、管理入口和添加菜单的可达性。

`pnpm verify:all` **故意不含** `compat:check`：升级车道需要在一个还不在 allowlist 上的候选版本上跑完整矩阵，而静态门禁按设计会拒绝那棵树。CI 主车道在安装后先跑 `compat:check`（见 §7）。

**`pnpm test` 必须在 `pnpm build` 之后**：`tests/client-bundle.spec.ts` 断言的是**构建产物** `lib/client.js`（浏览器闭包工厂形态、模块表依赖清单）；`tests/windows-multi-root.spec.ts` 的原生执行用例加载 `lib/sandbox.js`，以便 provider 的 `import.meta.url` 定位同目录的 `lib/windows-runner.js`。从源码加载 provider 会指向不存在的 `src/windows-runner.js`，不能作为发布制品的执行验证。`/lib/` 被 gitignore，`prepare` 只预构建 JS，完整类型产物仍需 `pnpm build`；主 CI 与升级车道都在 Vitest 前构建；各车道的检查分工见 §7。

### 3.1 测试覆盖率

`pnpm test:coverage` 与 `pnpm test` 共用同一个 `vitest.config.ts` 和用例收集范围，额外由 V8 provider 统计 `src/**` 的语句、分支、函数与行覆盖：

- 报告写在 `coverage/`（已被 gitignore），包含 `text-summary`、`json-summary` 和 HTML；CI 用 `DSH_COVERAGE_DIR` 把报告写入该版本的 `ci-results/<version>/coverage`，随组工件上传。
- 统计对象是 Node/jsdom 套件实际加载的 `src` 模块。`*.d.ts`、逐字节复刻的上游 reviewer 源、非当前开发 pin 的 Auto Review 基线，以及只在独立子进程运行的 Windows runner / broker 入口被排除：这些入口由构建产物 e2e 与冒烟验证，V8 provider 在父进程观察不到它们的执行。
- 两个 Playwright 套件（`test:panel-browser`、`vitest.remote-tree-browser.config.ts`）是独立的浏览器配置，不并入该数字。
- 阈值是**全局下限**（不按文件）：当前为 statements 64 / branches 59 / functions 68 / lines 68，按开发 pin 完整套件的实测值留出约 4 个百分点余量。任一指标低于阈值时命令以非零退出。覆盖率数字只对完整套件有意义：带 `-t` / 文件过滤的运行只执行用例子集，会低于阈值，不能作为覆盖率结果。阈值只应随覆盖率提升而上调；确需下调时必须在同一变更中说明原因。
- CI 只在 `ubuntu-latest` 的开发 pin 车道运行一次 `test:coverage`，其余受支持版本的车道继续运行 `pnpm test`：版本车道的职责是证明支持矩阵，不是重复测量覆盖率。阈值因此以开发 pin 的 Linux 全量套件为准。

## 4. 冒烟机制

两个冒烟脚本都是普通 Node 程序，**不需要模型凭据**，并且一律在隔离环境中运行。

### 4.1 `smoke:compose`

1. 在临时 `$DSH_HOME` 下初始化一个**不含插件**的 profile（`dsh plugin --profile <name> install`）。
2. 用 `dsh plugin --profile <name> add <本仓库>` 把插件真正装进另一个 profile（这一步包含 pnpm 安装与 `dsh.profile.bundles` 回填）。
3. 对两个 profile 各跑一次 `dsh --profile <name> --dump-config`，解析成行集合后逐行比对。
4. 断言：只有 `fs-sandbox` 与 `sandbox` 两行变成 `disabled: true`，只新增插件的 10 行（`multi-root-compat` / `fs` / `sandbox` / `scope` / `registry` / `instructions` / `lsp` / `workspace-files` / `command` / client 载体 `multi-root-client`），其余行逐字段相同、顺序不变；`dsh` stderr 中不出现 patch 未匹配的告警。

这一层专门捕捉"disable 静默失效"：上游 patch 语义在 id 匹配不到时只 warn + skip，只有与基线 dump 对照才能把它变成硬失败。

### 4.2 `smoke:behavior`

1. 同样用真实安装流程准备两个 profile（`mr-plugin` 与 `mr-baseline`）。
2. 在**进程内**用 `@deepseek-ai/dsh-app-boot` 的 `boot()` 挂载整棵配置树（走的是所测运行时自己的 app-boot 副本）。
3. 对 `ctx.fs` / `ctx.shell` 跑同一组操作：主根内写、主根外写、临时区写、根内编辑、根外读、bash `pwd`、bash 根内写、bash 根外写。
4. 在 `workspace-write` 与 `read-only` 两种模式下各跑一轮，并把 `mr-plugin` 的结果与 `mr-baseline` 的结果逐项比较：**空附加根时两者必须完全一致**，而 provider 身份必须不同。
5. 额外断言身份：`ctx.fs` 是本插件的类且与宿主的 `FileSystem` 同一份定义、`ctx.sandbox` 继承上游 `LocalSandboxProvider`、`ctx.shell` 仍是上游 `SandboxBashExecutor`。
6. **多根 battery（M2）**：在同一个插件 profile 上再 boot 一次，用 `ctx.multiRootScope.setAdditionalRoots()` 注册一个附加根，然后断言——
   - fs 写附加根成功；写「第三个目录」（根外）被 `FS_SANDBOX_DENIED` 拒绝，且文案含 `allowed roots:` 并同时列出主根与附加根；根外不留文件；
   - **宿主真实方言**（不注入 `internals`）的 `ctx.sandbox.confine` argv 含该附加根，`read-only` 下不含；
   - 受限 bash：可用时能写附加根、不能写根外；不可用时显式 skip 并打印原因。
   多根 battery 只断言 plugin profile，不与 baseline 比较（baseline 没有多根能力，这正是被测差异）。

夹具目录放在仓库内被忽略的 `.dsh-smoke/` 下，而不是系统临时目录：`writableRoots()` 自动授予 `/tmp` 与 `tmpdir()`，放在那里的工作区永远无法演示"根外被拒"。

### 4.3 `smoke:journey`

1. 隔离的 `$DSH_HOME` 与仓库内被忽略的 `.dsh-smoke/journey-<pid>/` 夹具：两个真实 git 仓库（`repo-a` 为主根、`repo-b` 为附加根）与一个"根外"目录。
2. 在进程内启动一个**脚本化的模型端点**（OpenAI 兼容 SSE，`DEEPSEEK_BASE_URL` 指向它），按顺序回放五个工具调用：读 `repo-b/README.md` → 写它 → `git -C repo-b diff --stat` → 在 `repo-b` 里跑它的检查脚本 → 往根外写一个文件（必须被拒）。
3. 两条腿：
   - **web**：进程内启动 web 组合（`provideCmdline(['--no-open','--port','0'])`），创建带模型选择与 agent preset 的 root agent，用 `/workspace-folders add` 注册附加根，再驱动一轮真实 turn；
   - **headless**：以真实 CLI 子进程 `dsh --profile headless "<task>"` 跑一次性任务，注册通过预写注册表存储完成（那是子进程唯一可用的登记路径）。
4. 断言全部落在**世界**上：`repo-b/README.md` 的字节、`repo-a` 与根外文件的字节不变、根外没有留下文件、`git status/diff` 由冒烟自己重跑、以及模型请求体里出现的拓扑快照（附加根路径 + "additional roots of this session's workspace" + cwd 不变）。工具结果从**模型自己的请求体**里读（工具结果会回传给模型），因此两条腿用同一套判据。
5. 无法嵌套内核沙箱的宿主上，两条腿的受限 shell 断言显式 skip 并打印原因：包括 per-tool cap 的附加根拒写 / 主根可写文件标记、`git diff` 与 `repo-b` 检查。只有 runner 可用时才检查这些产物，避免命令根本没执行却把缺少主根标记误报为失败，或把缺少附加根标记当成 cap 生效。fs 工具、拓扑与指令断言照常执行。

### 4.4 环境变量

| 变量 | 作用 |
| --- | --- |
| `DSH_CLI` | 指定要驱动的 `dsh` 入口；默认用 `devDependencies` 里 pin 的那份。用于支持矩阵回归 |
| `DSH_SMOKE_HOME` | 冒烟临时根目录（默认 `tmpdir()/dsh-multi-root-smoke`） |
| `DSH_SMOKE_KEEP=1` | 保留临时 `$DSH_HOME` 与夹具，便于事后检查；`docs:check` 已忽略 `.dsh-smoke/` |
| `DSH_SMOKE_PLUGIN_SOURCE` | `smoke:behavior` 用 `dsh plugin add` 安装的来源（目录或 tarball）；`smoke:packed` 内部使用它指向打出的 `.tgz` |

冒烟永远不会写操作者真实的 `$DSH_HOME`：脚本在组合 profile 前会把进程内 `DSH_HOME` 指向临时目录，并在启动时断言目标不是真实家目录。

### 4.5 已知环境限制

在被外层内核沙箱约束的进程里（例如 Coding Agent 自己的受控 shell 中）**无法嵌套** macOS Seatbelt：`sandbox-exec` 会以 `sandbox_apply: Operation not permitted` 失败，`SandboxBashExecutor` 随即 fail-closed 抛出 `SANDBOX_UNAVAILABLE`。此时：

- `smoke:behavior` 会把"受限 bash 实际执行"（含多根 battery 的两项）显式标记为 **skipped**（并在输出里说明原因），而不是静默通过或误报失败；
- 两个 profile 面对的失败完全相同，因此"插件与未装插件行为一致"的比对仍然成立；
- 内核方言的 argv 等价性由 `tests/sandbox-passthrough.spec.ts` / `tests/sandbox-multi-root.spec.ts` 在每个环境下覆盖（用 `internals.chain` 强制 seatbelt / bwrap / landlock 三种方言，不执行 runner）；
- `tests/parity-matrix.spec.ts` 的"真实受限执行"用例同样按宿主能力 skip（`unavailable` / `runner-failed` 都算不可用），并且只有在 runner 真的跑起来、却仍然写不进附加根时才判失败。

在没有外层约束的终端（或 CI runner）中，同样的冒烟与用例会真实执行受限 bash。

### 4.5.1 P2（B4–B8）专项测试

- `tests/tool-access.spec.ts`：per-tool cap 经**真实 `tools/execute` waterfall** 驱动（工具名在 dispatch 入口解析）；本机可用方言做真实受限执行（macOS 上是 Seatbelt 的 `bash -c`——封顶工具写附加根被拒、写主根可），嵌套只收窄、并发隔离、dispatch 外 fail closed、非法配置封顶；bwrap/Landlock 行按 runner 可用性 skip。
- `tests/prompt-context.spec.ts`：`renderWorkspaceRootsContext` 的平台 × 模式 × 根组合 × cappedTools 内联快照，以及连续装配稳定性（alias 不改变文案）。
- `tests/provider-conflict.spec.ts`：真实组合 + 冲突 stub 插件（fs-only / sandbox-only × 前后顺序），断言门禁缺席 ⇒ 注册表缺席 ⇒ 空 scope 且无宽化。
- `scripts/smoke-journey.mjs` cap leg：真实组合配置 `toolAccess: { bash: 'read-only' }`，脚本化模型调用**真实 bash 工具** `touch` 附加根（失败 / 文件缺席）与主根（成功）、真实 `write` 工具写附加根（成功），并断言模型请求含封顶文案。
- Windows：`tests/windows-multi-root.spec.ts` 的 SID/argv 结构用例全平台跑；`tests/windows-native.e2e.ts` 的 access 矩阵（Node / PowerShell / ConPTY、`setAccess` 翻转、移除）在 Windows CI 原生执行，POSIX 下按既有 win32-gating skip，不新增跳过条件。
- `pnpm bench:roots` 测量 0/1/4/16/32/64 条存储记录的分类耗时与各内核方言 argv/profile 字节（Windows 上另测 `workspaceScopeSid` 与 runner argv），输出 JSON；它为 `maxAdditionalRoots` 默认值提供证据，不进 CI 门禁。

### 4.6 构建面：两面一体

| 面 | 入口 | 产物 | 关键约定 |
| --- | --- | --- | --- |
| host | `src/{index,fs,sandbox,scope,registry,command}.ts` | `lib/*.js`（ESM）+ `lib/types/**/*.d.ts` | `dependencies` / `peerDependencies` 一律 external（ADR-0002） |
| client | `src/client/index.ts` | `lib/client.js`（CJS 闭包工厂）+ `lib/types/client/**/*.d.ts` | `window.__ModuleLoader__.load({ id, factory })`；只用两个运行时都 seed 的平台词作 external（react / react-dom / cordis / client-store / ui-slots / ui-primitives），其余内联 |

client 面**不能**复用上游的 `clientBundle` preset：它不在任何包的 `exports` 里，且以 monorepo 布局（glob `packages/*/*/package.json`）为前提。本仓库的 `tsdown.config.ts` 自己声明两个配置；client 侧的 TSX 由 `tsconfig.client.json`（`jsx: react-jsx`、DOM lib）负责类型检查，host 侧 tsconfig 用 `exclude` 把 `src/client/**` 排除在外。

`bundle` 在调用 tsdown 之前先跑 `scripts/clean-lib.mjs`，删掉 `lib/` 里上一轮的 **JavaScript** 面。两个原因：两个 tsdown 配置共用 `lib/` 且都设 `clean: false`（整目录清理会让 host / client 两面互相删除，并把 `build:types` 先产出的 `lib/types/` 一起带走），而共享 chunk 的文件名带内容哈希、内容一变旧名字就永久留在原地。`files` 发布的是 `lib/*.js`，所以这一清理是"`pnpm pack` 绝不把历史 chunk 当死代码打进去"的保证——CI 在干净 checkout 上永远碰不到这个问题，**只有本地打包会**。`lib/types/**/*.d.ts` 不匹配该清理的扩展名，保持不动。

client 测试分两层：`tests/client-bundle.spec.ts` 断言**制品字节**（banner、`exports.apply`/`exports.inject`、唯一 external 是 react、manifest 的 `./client` 与 `dsh.client` 声明）；`tests/client-panel.spec.tsx` 在 jsdom 里直接应用真实 client 入口、渲染注册的组件，并断言它对通道发出的 `(channel, endpoint, payload)` 三元组。

### 4.7 打包产物验证（`pack:check` / `smoke:packed`）

- `pnpm pack:check`（`scripts/check-pack.mjs`）：`pnpm pack` 到临时目录后用自带的 tar 解析器（ustar + GNU `L` + pax，不依赖 GNU tar，Windows 可用）列出全部成员，并断言——必备文件（`package.json`、`cordis.patch.yml`、双语 README/CHANGELOG、`LICENSE`、`THIRD_PARTY_LICENSE`、`lib/index.js` / `client.js` / `windows-runner.js`）、`exports` 声明的每个 `default` / `types` 目标、`cordis.patch.yml` 每行可解析的包内模块、以及 packed `lib/*.js` 相对 `import`/`from`/`import()` 闭包里的每个共享 chunk 都在包内；外加一条 runner 专项——`lib/windows-runner.js` 及其传递 chunk 的每个非相对 specifier 必须是 `node:` 内置（它是独立进程，宿主的插件包解析不适用，见[账本缺陷 #7](../plans/active/2026-09-12-multi-root-workspace.md)）。当前 tarball 为 266 个成员。
- `pnpm smoke:packed`（`scripts/smoke-packed.mjs`）：先 `pack:check` 同款打包，再让 `smoke:behavior` 在仓库**之外**的 scratch `$DSH_HOME` 里以 `DSH_SMOKE_PLUGIN_SOURCE=<tgz>` 经真实 `dsh plugin --profile <p> add <tgz>` 安装，断言被加载的插件解析在 checkout 之外（`lib/windows-runner.js` 在 Windows 上据此做真实受限 pwsh 写）。tarball 的首次 `add` 必须直接退出 0，且输出里不能出现 koffi 的构建授权（`Ignored build scripts: koffi@...` 或待决的 `koffi:` 行）——koffi 已改为宿主提供的可选 peer；运行时或 profile 模板自身的其他 ignored build script 只告警、不判失败。git 来源的恢复路径仍保留，见[故障排查条目](../troubleshooting/install-stops-at-build-approval.md)。

### 4.8 第三方许可清单（`licenses:check` / `licenses:update`）

`THIRD_PARTY_LICENSE` 是发布包的一部分，也是生成文件。`scripts/generate-third-party-licenses.mjs` 从三处生成它，避免清单与产物漂移：

- `package.json` 的 `dependencies`——随包安装的运行时依赖；
- 构建后的 `lib/*.js.map`（`lib/*.js` 中的 `// node_modules/...` 注释兜底）——真正内联进制品的第三方代码，包括只为构建而声明的 devDependency；
- `scripts/third-party-sources.json`——没有模块路径可证明的上游源码 fork / 逐字节复刻，当前覆盖 `src/auto-review`、`src/client/files-tree`、`src/client/open-in-app`、`src/containment.ts` 与 `src/compat/open-in-app-device.ts`。

`peerDependencies`（`@deepseek-ai/*`、`koffi`）由宿主安装，不随本包分发，因此不进入清单；生成文件里只保留一条说明。许可证原文从包目录的 `LICENSE` / `LICENSE.md` / `LICENSE.txt` / `COPYING` 读取，缺失时直接失败，不静默跳过。

```sh
pnpm build
pnpm licenses:update    # 重新生成 THIRD_PARTY_LICENSE
pnpm licenses:check     # CI 与发版门禁：文件缺失或过期即失败
```

`pnpm licenses:check` 需要先 `pnpm build`；CI 只在开发 pin 的车道运行它，因为发布 tarball 只由该车道构建，其他受支持版本的 DSH 包版本不同。新增依赖、内联第三方代码或新增上游 fork 时，同一变更更新 `THIRD_PARTY_LICENSE`，不要手改生成文件。`pack:check` 与 `scripts/check-pack.mjs` 同时要求 tarball 包含该文件。

## 5. 安装到真实运行时

```sh
dsh plugin --profile web add <本仓库路径>
dsh --profile web --dump-config     # 应看到两行 disabled + 十行 insert
```

`link:` 来源用的是本仓库已装好的依赖，因此不需要 `allowBuilds` 表态；npm / tarball 也不再需要（`koffi` 由宿主提供），只有 git 来源仍需为 `prepare` 授权。原因与处置见 [README §安装](../../README.md) 与[故障排查：安装停在构建授权](../troubleshooting/install-stops-at-build-approval.md)。

`dsh plugin` 是 pnpm 的转发器：它在 profile 目录里执行 pnpm，并把解析到 `dsh.bundle` 声明的依赖回填进 `dsh.profile.bundles`。桌面端（Electron）保留自己的 `$DSH_HOME/profiles/desktop`，安装方式同源。

**client 扫描锚点（不变量）**：web 的 client-module 扫描只从挂在**裸包名**上的 loader 行读取 `dsh.client` 声明——子路径行永远不是 client 行（上游 `locatePkgJson` 对子路径 specifier 短路，见 [troubleshooting 记录](../troubleshooting/client-bundle-not-in-boot-graph.md)）。因此 patch 必须始终包含 `id: multi-root-client`、`name: '@dsh-electron/dsh-plugin-multi-root-workspace'` 这一行（载体插件，`apply` 有意为空）；少了它，`lib/client.js` 不会进启动图，`sidebar.footer.action` 的注册静默失效。

发布形态的 `files` 现在包含 `lib/*.js`（含 `lib/client.js`）与两面的 `lib/types/**/*.d.ts`；client 制品必须在 `pnpm pack` 之前构建好（宿主直接读盘，不做编译）。

**`prepare` 脚本（git 安装入口）**：`package.json` 的 `prepare` 只跑 `pnpm run bundle`（tsdown 直接转译 `src/`，无项目引用、不做类型检查，配置自包含，符合上游 [publish 文档](https://github.com/deepseek-ai/deepseek-harness/blob/main/docs/user/develop/basic/publish.zh.md)对 git 安装的要求）。它的三个触发点：git 方式 `dsh plugin add` 后由 pnpm 现场构建（用户需先授权 profile 的 `allowBuilds`）；`pnpm publish` 打包前保证 `lib/*.js` 新鲜；本仓库根目录 `pnpm install` 也会顺带产出 JS 面（`.d.ts` 仍需 `pnpm build` 的 `build:types`）。CI 里 install 阶段的这次预构建是预期行为，显式 `pnpm build` 保持不变。

两种安装形态都已验证（M1）：

| 形态 | 依赖解析 | 验证结果 |
| --- | --- | --- |
| 本地路径（`link:`） | 插件按自身真实路径解析，使用本仓库 pin 的 `@deepseek-ai/*` 副本 | 三行全部挂载，冒烟全绿 |
| 打包安装（`pnpm pack` + `file:`，即发布形态） | 包内不含 `node_modules`，`@deepseek-ai/*` 由宿主运行时/模块回退目录提供 | 三行全部挂载，provider 身份正确 |

发布形态的包内容为：`package.json`、`cordis.patch.yml`、`lib/*.js`（含共享 chunk）、`lib/types/**/*.d.ts`、README、LICENSE —— 因此**不要**假设任何 `src/` 路径在安装后存在（见 §6）。

## 6. 上游耦合与升级流程

- **只允许包入口导入**。发布包里没有 `src/`，`pkg/src/*` 在安装形态下不存在；需要上游内部实现时改为本地实现 + 注明出处 + 差分测试钉住（见 `src/containment.ts`）。
- 子类只使用上游公开方法面（不碰 TS-private、不做原型替换）。`dsh-sandbox-local` 公开面只有 `confine` + `internals`，因此方言适配是**观测克隆 + 结构识别 + 识别失败即抛错**（`src/dialects.ts`，见 [ADR-0003](../decisions/ADR-0003-dialect-grant-widening.md)）；新增或改变方言必须同时更新调研 §10 与本文件的测试清单。
- **支持矩阵是精确版本 allowlist**（`src/compat/dsh-version.ts` 的 `SUPPORTED_DSH_RELEASES`），不是 semver 范围；`peerDependencies` 声明为 allowlist 的逐项或。运行时由 `multi-root-compat` 门禁把判定变成前置条件，四个安全相关的 provider 行全部 inject `multiRootCompat`，判定失败时它们根本不启动。详见 [ADR-0009](../decisions/ADR-0009-dsh-compat-contract.md)。
- **版本差异只允许存在于 `src/compat/`**，且用结构探测而非版本比较（`confine` 的同步/异步、instruction renderer 改名、客户端当前会话、session format 4 的 source kind、工具失败位、面板图标）。业务代码不写版本判断。
- **升级流程**（提升一个候选版本）：

  ```sh
  # 先确认这三个文件没有未提交改动 —— 最后一步会把它们整体退回 HEAD
  git status --porcelain package.json pnpm-workspace.yaml pnpm-lock.yaml

  node scripts/upgrade-dsh.mjs 0.1.7-alpha.1                         # 重指 devDependencies / release-age 与 probe overrides（按目标发布过滤）
  pnpm install --no-frozen-lockfile --config.minimumReleaseAge=0     # 候选版本的整棵树都是刚发布的
  DSH_MULTI_ROOT_COMPAT=warn pnpm verify:all                         # 候选按设计还不在 allowlist 上
  git checkout -- package.json pnpm-workspace.yaml pnpm-lock.yaml    # 回退
  pnpm install --frozen-lockfile                                     # 把 node_modules 也退回基线
  ```

  最后两步在 CI 里无所谓（每次都是干净 checkout），在本地则**会连同你对这三个文件的未提交修改一起抹掉**——先提交或 stash。

  重指只为**晚于目标发布**的包省略 probe override（当前只有 `@deepseek-ai/dsh-error`：首个受支持发布是 `0.2.2-rc.2`，更早的发布里它不存在，旧 lockfile 的 peer 边会让 pnpm 去解析 `<name>@<target>` 并以 `ERR_PNPM_NO_MATCHING_VERSION` 失败）。其余名字一律保留 override：上游包的范围（例如 `^0.1.7-alpha.1`）会接纳同线更晚的 rc，省略 override 会让探测树解析到 rc 而宿主是 alpha（`0.1.7-alpha.1` 车道的 `agent-preset-*` 就这样漂到 `rc.2`，agent 没有工具而 journey 失败）。省略判据是包的首个受支持发布（`PACKAGE_RELEASE_FLOORS`），不是从 `dsh-base` 依赖里猜的图；lockfile 保留不动，它的旧解析继续提供旧目标 typecheck 需要的 SSH 包与传递 peer。

  全绿之后才人工把版本加入 `SUPPORTED_DSH_RELEASES` 并同步 `peerDependencies`，最后 `pnpm compat:check`。**"CI 通过"不等于"支持该版本"**：绿灯是证据，不是授权。
- `upgrade.yml` 不维护手写包名清单：`scripts/upgrade-dsh.mjs` 从 `package.json` 枚举所有直接 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` 依赖，统一重指并可输出每个包**实际解析到**的版本（`--print-installed`）。新增直接 DSH 依赖不需要另外修工作流。
- 支持矩阵回归：`DSH_CLI=<另一受支持版本的 dsh 入口> pnpm smoke`（CI 由 `upgrade.yml` 车道按周自动跑）。
- 跨版本编写 smoke/测试时的两处安静坑（`confine` 的 promise、journey 的 agent-step 判据）记在 [Agent Note](../../.agent/note/dsh-compat-contract.md)。

## 7. CI

[CI workflow](../../.github/workflows/ci.yml) 响应 main push、PR 和手动触发，权限为 `contents: read`。在 GitHub Actions 的 CI 页面可选择分支后点 **Run workflow**，也可用 `gh workflow run ci.yml --ref <branch>` 验证分支。

- `releases` 通过 [list-dsh-releases.mjs](../../scripts/list-dsh-releases.mjs) 读取精确契约，按 Node 版本分桶，再把每个桶切成最多四个版本一组。当前 31 个版本在每个启用镜像形成九组（Node 22 五组、Node 24.9 两组、Node 24.22.3 两组）。该 job 也在 frozen 开发树校验契约，并各跑一次 lint、docs:check 和 Chromium 面板布局回归。
- 每组从同一个 Git commit 解包。源码目录与原 checkout 同级，父目录链禁止有 `node_modules`。每个版本独享 manifest、lockfile、依赖树、`lib/`、探针文件、DSH scratch 与日志。依赖下载共享 pnpm 的内容寻址缓存。源码及其中的内核拒绝夹具位于 `/tmp` 和本机 temp grant 之外；DSH scratch 在平台临时区中分配，保留各方言对原生临时目录的语义。开发 pin 走 frozen lockfile，其余复用 `upgrade-dsh.mjs`，仅在该副本内关闭 release-age 等待。
- `ubuntu-latest` 对每版跑 `compat:check`、双端 typecheck、build、完整 Vitest 和冒烟，保留原生 Landlock；开发 pin 版另跑 `licenses:check`（发布 tarball 只由它构建），其 Vitest 步骤改为 `test:coverage`，报告写到该版本的 `ci-results/<version>/coverage` 并随组工件上传。每组并行最多两版，各用最多两个 Vitest worker。其他镜像按版本串行，各用最多四个 worker；每版做精确契约检查、构建和原生套件。Auto Review 联合合同的每个发布都是独立车道：该版本按自身基线做实现类型检查、完整单测与差分门禁（Ubuntu 完整镜像），并在每个启用镜像上执行联合冒烟；其他版本照常显式跳过并退出 0。
- [Ubuntu 独占套件清单](../../scripts/ci/ubuntu-only.json) 记录从其他镜像迁移的 Vitest 文件。客户端、RPC 和合同、locale 与快照、纯方言 argv、指令与 OPS 活动归属、恢复调度器、打包元数据及工作流等检查集中在 Ubuntu。含平台断言的混合文件整组保留，包括 Registry/IPC/lease 和跨进程接管、实际内核执行、Windows ACL / PowerShell / ConPTY、LSP、worktree Git 和路径边界。所有镜像继续运行真实安装的 `smoke:compose`、`smoke:behavior`、`smoke:journey`、`pack:check` 与 `smoke:packed`。
- 每个版本先运行强制 Registry 认证探针和内核探针，再启动测试。Linux 22.04 提供 bwrap，macOS 提供 Seatbelt，Windows 探针用真实上游 ACL runner 验证允许写和兄弟目录拒写。探针把实跑方言写到该版本的私有文件，由该版本后续命令读取为 `DSH_PROBE_VERIFIED_DIALECTS`。探针证明可用的方言必须实跑，其他按原有能力判断和 skip 原因处理。`DSH_REQUIRE_KERNEL_RUNNER=1` 仍可在本地强制要求方言。
- 一个版本失败后继续本组其余版本。摘要按镜像和精确版本列出耗时、结论和探针方言。每组上传 `ci-group-<image>-<group>`，每版目录内含阶段日志、Vitest 用例状态和 `context.skip(note)` 原因，以及 `result.json`。末尾 `gate` 要求两个上游 job 成功，并逐项核对计划中每个镜像 × 精确版本的同 SHA 成功记录；缺失、重复、失败或取消都阻断。发布查证见[发版流程](./release-workflow.md)。

`smoke:auto-review` 在启动脚本中静态导入开发树的 `dsh-app-boot`，使 DSH 热重载把它识别为宿主模块。源码链接安装会把 checkout 纳入热重载范围，其中也包含开发依赖。若引导模块被重新求值，新实例就找不到旧实例记录的根 Include，插件开关会报 `profile reload requires the root Include entry`。

SSH Helper 的真实进程握手与安装文件篡改断言在 Linux 和 macOS 的 SSH 支持版本上运行，并要求 Helper 包与当前 Host 同版。其余车道仍检查启动入口的摘要校验。个人 SSH 配置重载用例按生产写入方式原子替换配置文件，确保文件身份变化可被检测。

[Upgrade workflow](../../.github/workflows/upgrade.yml) 仍按周或手动验证一个候选版本。它重指并安装候选，运行该车道原有的完整验证，保留 `DSH_MULTI_ROOT_COMPAT=warn`，不运行 `compat:check`。权限为 `contents: read`，成功仅记录提升指引。手动版本输入经 step 环境变量传递，写入输出前验证为单行精确版本。工作流约束由 [workflows.spec.ts](../../tests/workflows.spec.ts) 验证。

### Windows 验证腿

`ci.yml` 在仓库变量 `DSH_WINDOWS_CI=1` 时才把 `windows-latest` 加入动态矩阵。Windows 每组安装一次 deny-token broker，并在组失败时也执行卸载。每版保留：`kernel:probe`（`windows-acl` 探针，见上）、`smoke:compose` / `smoke:behavior` / `smoke:journey`（以 `SandboxPwshExecutor` 与 pwsh 工具原生执行——**不经 Git Bash**，行为 battery 的多根断言用受限 pwsh 实写）、`pack:check` / `smoke:packed`（安装副本在 Windows 上真的经 `lib/windows-runner.js` 做一次受限多根 pwsh 写），外加 `tests/windows-native.e2e.ts` 的原生组：restricted-token Node、PowerShell 与 ConPTY 覆盖两根可写、第三目录拒绝、read-only、移除根/foreign-owned/junction/8.3 别名、撤销快照、并发 private temp、退出码与流镜像、ConPTY Ctrl+C 与 Git Bash parity；`tests/windows-multi-root.spec.ts` 的结构用例同样实跑。POSIX 方言的真实执行断言在该平台按方言显式 skip。目录 symlink 无权限时，仅省略矩阵中依赖该链接的行（junction 取代），workspace-write 与 read-only 使用同一条件，其余行继续验证。

该变量**当前已置 1**：本仓库是公开仓库，标准 runner 在公开仓库上不计费（计费的 2× 倍率只作用于私有仓库），因此这条腿没有理由停着。清掉变量即回到两个 Linux 镜像和 macOS。

它抓的是"只在某个平台成立"的假设——最典型的一类是**期望值里的路径分隔符**：产品侧一律交回 `canonicalPath()` 的结果（Windows 是 `\`），而测试里用 `` `${base}/third` `` 拼出来的期望只在 POSIX 上等于它。写这类断言时用 `canonicalPath(...)` 或 `join(...)`，不要用字符串拼接。

LSP 源码回传断言应比较读盘得到的完整源码。夹具里的路径经 `JSON.stringify()` 写入源码时，Windows 的反斜杠已转义，不能再用未转义的原始路径作子串断言。B1–B3 各版本和平台的验收证据只记在[路线账本](../plans/active/2026-09-12-multi-root-workspace.md#b1b3第二期-p12026-10-02)。

`smoke:packed` 的 scratch home 由父进程在行为子进程的 `close` 之后严格删除：父进程显式设置 `DSH_SMOKE_DEFER_HOME_CLEANUP=1`，行为子进程不先尝试删除 home。Windows 会把从安装副本加载的 `koffi.node` 映射到子进程退出为止，进程自身重试删除不能解除映射。仅设置 `DSH_SMOKE_HOME` 不转交清理责任；`DSH_SMOKE_KEEP=1` 仍保留调试现场。`scripts/lib/smoke-cleanup.mjs` 对整棵树最多删除四次、间隔 250 ms，每次递归删除禁用内层重试（`maxRetries: 0`），持久锁或权限错误仍使冒烟失败；不得把失败文件名包含 `.node` 当作清理成功。Node 的递归重试会在锁定文件的每层祖先重复放大等待，曾使 Windows packed battery 已通过后仍等待约 118 分钟。CI 将 packed smoke 限为 15 分钟、单版本命令总时长限为 42 分钟、每组 job 限为 185 分钟。单版超时终止该命令树，记录失败并继续其余版本；broker 卸载和日志上传各用独立的 always 步骤。

Windows 的 foreign-owned ACL 夹具按**先 DACL、后 owner**搭建：用 `whoami /user` 的数字 SID 显式保留读/执行、`WRITE_DAC` 与 `WRITE_OWNER`，移除继承并加 Everyone 的写/删除 deny 后，最后把 owner 转交 SYSTEM 的数字 SID。这样后续 ACL 编辑和清理不依赖 elevated token 的 restore 特权；测试同时读回 SYSTEM owner 与 deny ACE，并执行真实受限写断言。任何搭建失败在 CI 仍是失败，不以整项 retry 或 skip 掩盖。若未来出现新的瞬态故障，应先按日志区分夹具、进程/管道、内核断言与安装网络问题；只有已确定可恢复的夹具或清理操作适合有次数上限的重试。

原生 piped 子进程探针在 `close` 而非 `exit` 事件拼接输出：Node 的 `exit` 不保证 stdout/stderr 已关闭，过早解析会把完整 verdict 截断；`close` 才能证明输出管道已经结束。见 [Node child_process 文档](https://nodejs.org/api/child_process.html#event-close)。

Windows runner 的 PATH 可能让同名 GNU 命令覆盖 Windows 工具。ACL 夹具的 `whoami.exe` / `icacls.exe` / `takeown.exe` 均按 `%SystemRoot%/System32` 绝对路径执行；不要用裸 `whoami /user`，否则命中 GNU whoami 后参数会被拒绝。

`tests/remote-copy.spec.ts` 在 Windows 上验证下载于读取 SFTP 数据前返回 `local-platform-unsupported`，见 [ADR-0030](../decisions/ADR-0030-environment-and-root-identity.md)。下载中的取消断言由 POSIX 车道执行，上传和中继的取消断言继续在所有镜像执行。

## 8. 常见失败与处置

| 症状 | 原因 | 处置 |
| --- | --- | --- |
| `smoke:compose` 报某行差异多于预期 | 上游 base patch 行 id 或名字变了 | 对照 `@deepseek-ai/dsh-base` 的 `cordis.patch.yml` 更新 `cordis.patch.yml`，并同步 `tests/patch.spec.ts` |
| boot 抛出 "service ... has been registered" | disable 行未生效（id 不匹配） | 同上；这是插件刻意的 fail-loud 设计 |
| bash 报 `SANDBOX_UNAVAILABLE` 且文案含 "cannot grant the additional workspace roots" | 上游改了方言 profile 形状，插件拒绝静默降级 | 按调研 §10 核对新形状并更新 `src/dialects.ts` 的识别/克隆逻辑与 `tests/dialects.spec.ts` |
| 多根 session 里 fs 能写附加根、bash 不能 | win32 的 ACL rung 无法表达附加根（第一期限制） | 查看是否已输出一次性告警；这是已知限制，需求文档已明示 |
| `smoke:*` 提示 `lib/ is missing` | 未构建 | 先跑 `pnpm build` |
| 一批测试报 `Cannot read properties of undefined (reading 'confine')` / `ctx.get('fs')` 为 `undefined` | 该 spec mount 了被门禁保护的 provider，但没先 mount `multiRootCompat` | 在 mount provider 之前 `await mountCompat(ctx)`（`tests/support/compat.ts`）；这是门禁在工作，不是 bug |
| 插件装上但行为完全等同未安装，日志里有 `is not a supported release` / `mixes several DSH releases` | 宿主的 DSH 版本不在 allowlist 上，或多个 `@deepseek-ai/dsh-*` 混装 | 见[故障排查：DSH 版本不在支持矩阵上](../troubleshooting/unsupported-dsh-release.md)；`mixed` 永远按宿主问题处理，不要用 `DSH_MULTI_ROOT_COMPAT=warn` 绕过 |
| `pnpm compat:check` 失败 | allowlist / `peerDependencies` / 开发 pin / 已安装树四者不一致 | 按报错逐条对齐；改 allowlist 必须同时改 `peerDependencies`（ADR-0009） |
| 内核方言断言报 `Cannot read properties of undefined (reading 'some')` | 在返回 promise 的上游版本上同步读了 `confine()` 的结果 | 一律 `await ctx.sandbox.confine(...)`；单测走 `tests/support/confine.ts` |
| bash 断言整体 skipped | 当前进程已被内核沙箱约束，无法嵌套 | 在不被约束的终端或 CI 中运行以覆盖该项 |
| `pnpm <script>` 报 `EPERM ... /Library/pnpm/.tools` | 仓库 pin 的 pnpm 版本需要写用户级 pnpm 目录 | 在可写该目录的终端（或提权）执行；仅跑门禁时可用 `sh node_modules/.bin/<tool>` 绕过 pnpm |
| `pnpm <script>` 报 `ERR_PNPM_UNEXPECTED_STORE` 或 `ABORTED_REMOVE_MODULES_DIR_NO_TTY` | checkout 里存在一个陈旧的 `.pnpm-store/`（被 gitignore），而 `node_modules` 是从磁盘级 store（如 `<挂载点>/.pnpm-store/v11`）链接的；pnpm 运行脚本前的依赖自检因此想重装，而在没有 TTY 时无法确认删除 | 最快解除：`CI=true pnpm <script>`（pnpm 只在 CI 下继续而不交互确认）。根治：删掉陈旧的仓库内 `.pnpm-store/`；或 `pnpm config set store-dir <node_modules 实际链接的 store>`；或直接用 `sh node_modules/.bin/<tool>` / `node scripts/<smoke>.mjs` 跑门禁（CI 不受影响，它本来就有 `CI=true`） |
| `ERR_PNPM_IGNORED_BUILDS` | 有构建脚本的依赖未在 `pnpm-workspace.yaml` 声明（本插件只在 git 来源的 `prepare` 或 `0.1.20` 及更早版本的安装中出现） | 把该依赖加入 `allowBuilds`（需要构建）或 `allowBuilds: false`（明确不需要）；当前 `esbuild`（经 vite/vitest 引入）声明为 `false` |
| 面板在 Web GUI 里看不到 | 组合里没有声明 `sidebar.footer.action` 的侧栏，或该面没有 host `connection`（headless 组合） | 面板是软注册（`slots.inject` 不触发即不出现）；用 `/workspace-folders list` 确认注册表本身可用 |
| 面板显示「当前没有活动会话」 | 浏览器当前没有被主视图持有的 Session；或客户端仍在读已删除的 `list.current`（0.1.6-alpha.2 起导航在 `retainedBy.mainView` 上） | 确认主界面已打开会话后点重试。host 不会猜测主根（ADR-0008）。若会话明明开着仍出现这条，检查 `src/compat/client-session.ts` 是否同时认 `current` 与 `retainedBy.mainView`，且没有回退 `ids[0]` |
| 面板报 "根目录登记的存储不可用" | `$DSH_HOME/storages/multi_root_workspace.json` 损坏或版本不符 | 按提示修复或删除该文件后重启 dsh；插件不会因此拒绝启动（ADR-0004） |
| 面板报 "无法连接到 dsh 主进程" 且括号里是 **HTTP 405** | 通道前缀路由未注册，请求落到了 SPA 静态回退——典型根因是 `rpc.handle` 的调用形态违反 cordis 属性解析纪律（服务必须从根上下文读取，依赖必须同时声明 `connection` 与 `webServer`） | 用 `curl -X POST http://127.0.0.1:<port>/multi-root-workspace/list` 区分：401 = 路由在（只是 curl 未认证），405 = 路由缺；详见[故障排查：面板 HTTP 405](../troubleshooting/panel-channel-http-405.md) |
| 注册的根标着 `missing` 且写不进去 | 目录当前不存在（或不是目录） | 恢复目录后执行 `/workspace-folders list`（或在面板里刷新/重试）即可重新授予——这正是 `registry.refresh()` 的作用，不需要重启；`missing` 的根在被重新校验前不会被授予 |
| 注册的根标着 `redirected` 且写不进去 | 该路径现在解析到的目录与登记时授予的目录不同（常见原因：登记目录被替换成指向别处的符号链接，或链接链中某一段改了） | 这是刻意行为：重新解析不等于重新授权，授权不会被转移到新目标。把目录恢复成登记时那个（或删掉那层符号链接）后执行 `/workspace-folders list` 即可复原；若确实想改到新目录，先 `remove` 再 `add` 一次，等于重新确认 |
| 列表里有一条 `invalid`，说明写着"重复的 id"或"没有说明授予目录" | 存储被手工改过，或来自缺少 `recordedPath` 字段的旧记录 | 该记录不授予任何权限，可用 `/workspace-folders remove <n>` 或面板里的"移除"逐条删除（删除是按位置/单条进行的，不会一次删掉多条） |
| 内核断言在本地/CI 被 skip | 宿主不能受限执行（外层沙箱禁止嵌套，或缺 bwrap/Landlock launcher） | 本地属正常；CI 里 `pnpm kernel:probe` 会在能执行的宿主上导出 `DSH_REQUIRE_KERNEL_RUNNER=1`，此时 skip 会变成失败。要在本地强制检查，可自行 `DSH_REQUIRE_KERNEL_RUNNER=1 pnpm test`（预期在看到各条原因后失败） |

B9 的 Linux 原生执行证据分两类：latest 保留实际 Landlock 选择与宿主限制，22.04 增加真实 bubblewrap 允许/拒绝证据，全部受支持版本均覆盖两条 Linux 腿。不会关闭 latest 的 AppArmor/user namespace 策略以换取绿灯；不能执行 bubblewrap 的宿主须按安装前置条件或 runnerFailure 如实报告。Windows 腿在原生测试前通过 tarball 同源的管理员脚本安装 token-attribute broker，安装资源的打包完整性由 pack:check 验证。


## 9. 可选 Auto Review 子路径

装配与生命周期见 [ADR-0022](../decisions/ADR-0022-auto-review-loader-entry.md)，使用与旧 companion 迁移见 [Auto Review README](../../src/auto-review/README.md)。原约束、快照与审查语义继续由 [ADR-0021](../decisions/ADR-0021-auto-review-context-companion.md) 说明。

主包 patch 只增加一条默认 disabled 的 `multi-root-auto-review`。它拥有 context 和 reviewer，不需要第二个 context 开关、独立包或 configure。主包 `bundle` 总是生成 `lib/auto-review.js`、两份基线实现 chunk（`lib/auto-review-legacy.js`、`lib/auto-review-current.js`）及其共享 chunks；`prepare` 的 git 安装路径也包含它们。host 类型检查排除 `src/auto-review/**`，`scripts/build-auto-review.mjs` 在开发 pin 等于当前基线的编译 pin 时用对应 tsconfig 单独检查实现类型，并为全部普通车道保留相同的公开 Loader 声明；入口按已安装发布动态加载自己的实现，两份 `upstream.ts` 不参与编译或构建。

两代基线的开发/测试依赖并入主开发 manifest。`scripts/lib/auto-review-development.mjs` 按基线记录其归属（`0.2.2` 线的 tool-executor/testkit 包在 `0.2.1` 线不存在）；升级脚本只安装目标发布所属基线的清单、删除其余条目。它们不是第二个支持版本列表；精确 release 门禁仍在 `src/compat/auto-review-contract.ts`。回退 probe 文件时仍禁止覆盖未提交修改。

`pnpm auto-review:fork` 对每个基线重放显式差异并钉住上游哈希、policy、身份、角色、协议、owner teardown、注入面与渲染结构。`pnpm smoke:auto-review` 在当前车道（发布属于联合合同）验证 source/link 与单一 tarball、web/headless × 官方前后顺序、默认零挂载、重复 reload 不写配置、真实请求/围栏、live disable/restore/re-enable 和重启；冒烟电池跨两代解析 reviewer 消息，并按结构探测 `ctx.tools.execute` 的批量/单发形态。`tests/auto-review/loader.spec.ts` 额外模拟延迟 import 与异步 drain，`ops-context.spec.ts` 与 `overlap.spec.ts` 在两代车道都执行；其余发布显式跳过联合集成，继续原有门禁。

不再维护第二个版本、发布清单或 tarball。平台执行证据与发布状态只记[路线账本](../plans/active/2026-09-12-multi-root-workspace.md#auto-review-内置入口迁移2026-10-20)。

## Skills 接缝回归

新增 `tests/skills-*.spec.ts`、`tests/client-skills.spec.tsx` 与 `tests/support/skills-stack.ts` 随既有版本矩阵执行。现代 Loader/Settings 测试从 app-boot 的公开安装锚点解析 ConfigEditor；缺少该能力的旧版改跑真实 legacy SettingsProvider 的 namespace 写回测试，不声明不存在的旧版 ConfigEditor 包。

`tests/skills-windows.e2e.ts` 仅在 Windows 实跑：大小写不同的 effective cwd、Root 被 junction 替换后的旧 ID/预览撤销、junction 改目标的观察失效，以及真实文件句柄读取中替换、删除、撤销和取消后的结果丢弃与句柄关闭。读取竞态只在句柄已读到内容、尚未返回时暂停，不以替换整个 Provider 的 `get()` 模拟文件句柄；它不声称防住任意祖先 rename 的原子竞态。该文件已包含在普通 `pnpm test` 中。

复制源码建立隔离版本安装树时，应放在主工作树及其他带 `node_modules` 的祖先目录之外，防止缺席的可选包从父树回退解析而混装；完整 smoke 的夹具固定在副本内，因此副本本身也须在自动 temp grant 之外。可设置 `DSH_TEST_FIXTURE_PARENT` 指向可写且不在自动 temp grant 内的目录，但它只影响测试夹具；测试仍执行原有 `assertOutsideTempGrants`，不能用此变量绕过权限负对照。主工作树的 manifest、lockfile、安装树和支持列表不随隔离验证修改。安装可使用 `CI=true`，本地测试不能因此假定具备 CI runner 的第二块固定磁盘或修改目录属主的权限；`DSH_PROBE_VERIFIED_DIALECTS` 仍须传入探针实际通过的方言，不放宽内核断言。

`bootProfile` 为 in-process smoke 补齐 CLI 的完整 `profileContext`（home、patchPath、installAnchor、startedBundles 等），优先保留调用者提供的事实，否则现代 ConfigEditor/Settings 会因缺少注入而静默不启动，或在首次写回时报路径缺失。profile 重组使用该次 boot 返回的 appBoot 模块实例，避免安装/解析变化后落入另一个实例的 root Include WeakMap。`smoke:journey` 额外验证真实 web/headless 首步 Skill Catalog、原生按需 get、用户命名空间调用，以及全局关闭/恢复和 native cwd 旁路。

`node --experimental-transform-types scripts/measure-multi-root-skills.mjs` 在可清理的真实 Registry/native Skills 栈上测量 16 根、128 Skills 的首次目录、重复目录及受检预览耗时，同时断言目录不含正文。它输出本机 IO 样本，不作为跨平台性能阈值；结果与执行环境只记路线账本。


### 共享 Registry 的原生验证

共享服务的合同、配置和平台能力前提见[架构](../architecture/registry-authority-service.md)，执行结果只记[路线账本](../plans/active/2026-09-12-multi-root-workspace.md#多-host-权威服务开发2026-10-29)。完整 `pnpm test` 已包含 `authority-native`、`shared-registry`、`shared-consumers` 与独立 Node 进程的 `shared-registry-multiprocess.e2e`。受限测试进程不能伪装正常 Host；能力探测会把外层沙箱或缺失 peer 身份接口的原因写入日志。需要真实正常 Host 的测试应在正常终端/CI 运行，不能通过关闭生产认证让测试变绿。

直接测同步 shell handle 时，在 `registry.withOperation()` 的异步 callback 内启动并等待结算；展示断言用 `scope.snapshot()`，不要把已过期的 `scope.resolve()` 当缓存投影。默认 bundle 冒烟通过 Registry 真正登记根，不再仅往 scope 注入一份与权威介质不同的测试表。平台/版本隔离探测使用已有 `DSH_TEST_FIXTURE_PARENT` 将 fixture 放在自动 temp write grant 之外。


共享服务 CI 在 build 后运行 `pnpm registry:probe --required`，正常原生 runner 必须具备 peer 认证能力后才进入套件；本地受外层沙箱约束时可运行不带 `--required` 的诊断。探针不关闭认证、不授予权限，作用是防止整套 shared tests 被 capability skip 后仍把矩阵记为已验收。Windows 的已知受限 token 可以报告不可用，绑定加载/原生 API 异常必须失败，不能伪装能力不足。


### 真实 TUI 的长期观测（手工验收）

`pnpm soak:tui-registry` 在 macOS/Linux 上通过 Python 3 的真实 PTY 启动已安装的 `@deepseek-harness-tui/dsh-tui`；不是模拟 `skills/change` 客户端。它用本地脚本模型响应驱动真实工具，将终端流、请求和只读 Host 采样写入单独输出目录。它不加入普通 CI，也不自动将结束视为验收通过。Windows 的长期 TUI 观察需另备终端夹具，不能从这份 POSIX 脚本推导已通过。

准备与运行：

1. 在主工作树之外准备统一精确版本的 DSH/TUI 运行时；报告版本是 DSH `0.2.1-rc.2` / `@deepseek-harness-tui/dsh-tui@0.17.0`。TUI 的宽 peer 范围不能额外引入另一份 DSH/Cordis，隔离树使用目标 manifest 对应的精确 overrides；保持主工作树的依赖、支持列表及用户 profile 原样。
2. 使用该运行时的真实 `dsh plugin --profile dsh-tui add`，在专用 `DSH_HOME` 依次安装 TUI、当前插件的 tarball、`scripts/lib/tui-registry-soak/observer`。observer 仅用于开发验收，不能安装到用户日用 profile 或打进发布 bundle。复制安装介质时沿用 `packageImportMethod: copy` 与原生构建许可规则。
3. 在仓库忽略的 `.dsh-smoke/` 中建立 `primary` / `additional` 两个独立 Git 根，放置普通文件和 `.dsh/skills/review/SKILL.md`。不能把授权负对照放在自动可写的 temp 中；也不能使用仓库自身作为实测 Session origin。
4. 运行下面的脚本，四个目录均由操作者指定；output 必须为空。仅在真实正常 Host 环境执行，不关闭生产 IPC 认证。

```sh
pnpm soak:tui-registry --runtime "$tui_runtime_dir" --home "$tui_home_dir" \
  --fixture "$tui_fixture_dir" --output "$tui_output_dir" --deadline-minutes 45
```

stdin 接受 NDJSON 控制。例：`{"start":"owner"}`，等待其 telemetry 的 `authority` 为 active 后发 `{"start":"follower"}`；再确认另一方为 follower 且 epoch 相同。键盘输入用 `{"host":"owner","write":"/workspace-folders list"}`，等终端记录出现输入后再单独发送 `{"host":"owner","write":"\r"}`。文件中的 `\r` 是 JSON 的 Enter 转义，不是要向终端输入反斜线与字母 r。结束用 `{"exit":true}`。Host label 必须唯一；不要混用 launcher PID 与 telemetry 中 `host-entry.js` 的 PID。

观测流程应事先确定：至少跨过原报告约 18 分 35 秒的 OOM 时间点，建议双 Host 连续 30 分钟以上；分别留出零附加根、已登记且 Skills 开启的稳定窗口。通过真实 TUI 命令登记/列出/撤权/恢复，用不同 `MRW_WRITE:<标记>` 提示词让本地模型调用真实 `write`，核对文件和对应 `tool_result.is_error`，不能从提示词含有“denied”推断实际拒绝。通过 `/additional:review` 等实际 alias 核对正文抵达模型，随后测试 owner 退出、follower 的新 epoch 和旧 owner 重启。正常退出与崩溃是不同用例，不把其中之一记为两者都验证。

observer 每 5 秒采集整 Host 的 user+system CPU 差分（100% = 一个核心）、RSS、V8 heap/old_space、查询/事件、publication 与 authority/epoch；不执行 refresh/admission、不强制 GC、不增加 V8 heap 上限。preload 只在被测进程中重定向 `os.homedir()`，将 TUI 首次引导/偏好放入 output 的 user 目录，环境 `HOME` 不变；`DSH_HOME` 也只指向专用 profile。模型使用合成凭据和 loopback endpoint；原始请求/终端记录仍应按本地诊断数据处理，不直接上传真实会话内容。

脚本有 45 分钟默认截止、2 GiB RSS、连续 6 个窗口 CPU >60%、每窗查询 >1000 的保护条件；外部 `ps` 检查 RSS，Host telemetry 非预期停滞 20 秒或启动 60 秒仍没有采样也会中止。显式 SIGSTOP 注入可豁免停滞至多 5 分钟，期间仍检查 RSS/总截止；SIGCONT 后留出重新采样窗口。触发保护不是通过。退出按该次创建的 PTY 进程组先恢复运行、再终止清理；主动崩溃控制 `{"killPid":123,"signal":"SIGKILL"}` 另核对 PID 仍指向已观测的 TUI Host，防止拿旧采样盲目杀进程。

验收记录应包含实际版本与 tarball/lockfile 摘要、每阶段 UTC 和持续时长、稳定窗口的 CPU/RSS/heap 分布与查询/事件增量、真实工具正反例、退出/接管证据，以及保护器是否触发。原始大日志保留在本地输出目录；可共享的摘要/采样存入 reference，结果仍只登记到[总路线图](../plans/active/2026-09-12-multi-root-workspace.md)。macOS 实机结果不能替代 Ubuntu 报告环境或另一版 Node 的长期证据。
