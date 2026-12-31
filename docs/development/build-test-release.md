---
schema: 1
id: dev-build-test-release
type: development
status: current
lang: zh
date: 2026-12-30
---

# 构建、测试与发版门禁

## 用途与前提

本流程用于在本仓库开发、验证与发布插件。前提：Node 与 pnpm 按 `package.json` 的 `engines` / `packageManager` 安装；首次或改依赖后执行 `pnpm install`。逐版本 CI 矩阵与平台记事的历史入口见[历史归档索引](../reference/historical-archive.md)；本文件是当前命令与门禁的简洁 owner。

## 操作流程

### 版本与工具链

- 开发 pin：DSH `0.2.3-alpha.4`、cordis `4.2.0-alpha.3`、schemastery `3.20.0-alpha.3`；支持矩阵是 `src/compat/dsh-version.ts` 的精确 allowlist，不是 semver 范围。
- Node：旧版回归 `22.19.0`；`0.2.2` 车道 `24.9.0`；`0.2.3` 及以后 `24.22.3`（上游 engines 为 `^24.22.3 || >=26.13.1`）。
- pnpm `11.25.0`；TypeScript strict + tsdown 逐入口 ESM；oxlint；vitest（`pool: forks`）；V8 覆盖率。
- 源码相对导入写 `.ts` 后缀，由 `rewriteRelativeImportExtensions` 与 tsdown 处理。

### 常用命令

```sh
pnpm install
pnpm compat:check       # allowlist / peers / dev pin / 安装树一致
pnpm lint
pnpm typecheck
pnpm workspace:check    # 冻结的 8 个私有包入口与单向依赖边界
pnpm workspace:build    # 独立生成并类型检查 packages/*/*/lib（gitignored）
pnpm build:artifacts    # 同一次生产构建生成 scoped/alias 两个完整 tgz、溯源与隔离审计
pnpm check:artifact-parity  # 校验归一成员、溯源、隔离审计、类型消费与安装冲突拒绝
pnpm check:production-isolation # 审计 packed 可达图、隐藏 hook、条件导出、延迟加载与 metafile 来源
pnpm coverage:denominator # 将合并覆盖率与全部生产文件分母及静态排除对账
pnpm smoke:packed:dual  # 在两个隔离消费者中验证双制品导入、边界与负向安装
pnpm smoke:packed:dual:behavior # 对两个真实 tgz 分别安装并运行完整 packed 行为 battery
pnpm verify:packed:lifecycle # 对两个真实 tgz 执行真实安装/升级/卸载/重装/恢复/回滚与残留检查
pnpm capabilities:generate # 从已封存记录生成能力注册表（可带 --allow-not-run 诚实生成）
pnpm capabilities:check # 能力注册表六关；缺真实证据时诚实返回 UNVERIFIED/失败
pnpm certification:certify -- --target <CT-...> --all-required  # 对单个精确目标执行并封存认证记录；dirty 树拒绝
pnpm certification:run --lane artifact  # 双制品认证车道；不产出 Host 认证
pnpm certification:run --lane lanes     # 冻结 19 条车道按 profile 选择（full 19 / rc.5 11）；缺前置条件诚实 BLOCKED/NOT_RUN
pnpm certification:check # 当前 profile 目标与要求槽位覆盖及封存记录核验（full 19/559、rc.5 11/215）
pnpm certification:gate  # 严格只读正式认证门禁：干净树、当前 profile 全部目标、能力六关与证据闭环
pnpm build              # 声明 + host/client bundle（独立的串行阶段进程）
pnpm build:fresh        # 忽略制品复用，清理 lib 与 TS 缓存后重建
pnpm test               # 四个 Node 分组，默认 2 workers、重分组串行
pnpm test:coverage      # 分组 Istanbul JSON → 有界合并 → 全局门禁 → 报告
pnpm test:browser       # 两个真实 Chromium 套件，串行
pnpm test:panel-browser # 单个 Chromium 面板布局套件
pnpm test:remote-tree-browser # 单个 Chromium 远端文件树套件
pnpm clean              # 删除 lib、TS 缓存、coverage、.engineering 与测试日志
pnpm resources:inventory
pnpm resources:check
pnpm resources:measure --scenario docs --repeat 3 --out /tmp/docs.json
pnpm resources:gate -- --static                    # 静态治理 + 可选 PR Base Ratchet
pnpm resources:gate -- --scenario docs --measurement /tmp/docs.json
pnpm kernel:probe       # 本机受限执行能力
pnpm smoke:compose
pnpm smoke:behavior
pnpm smoke:journey
pnpm smoke              # compose + behavior + journey
pnpm pack:check
pnpm smoke:packed
pnpm docs:check
pnpm verify:all         # lint→typecheck→build→licenses→kernel→test→smoke→pack→双制品构建/溯源/隔离/行为/生命周期→packed→auto-review:fork→smoke:auto-review（构建与基础打包各一次）
pnpm verify:all -- --fresh # 同一入口的独立干净构建路径
```

`verify:all` 故意不含 `compat:check`：升级车道需要在 allowlist 外的候选版本上跑完整矩阵，静态门禁会拒绝该树。CI 主车道在安装后先跑 `compat:check`。它包含 `auto-review:fork`（重放两代 Auto Review 基线差异并钉住上游哈希）与 `smoke:auto-review`（当前车道的 source/link、web/headless 顺序、默认零挂载、真实请求与重启）。

[Auto Review 冒烟入口](../../scripts/verify-auto-review.mjs)隔离子进程的标准输入，避免交互终端触发 headless 的任务参数检查。夹具继续禁用 `headless-runner`，保留启动服务、权限预设和审核请求的实际验证。

`verify:all` 由 `scripts/verify-all.mjs` 驱动，已登记阶段直接执行 Node script/local bin，减少嵌套 pnpm；每个阶段仍是独立进程。私有包仅为 `packages/` 下的空边界脚手架，不进入根包依赖或公开发布面；冻结目标树的 `packages/<group>/<pkg>/` 中组名与包名相同，因此实际目录为 `packages/<group>/`，不增加第三层目录。`workspace:check` 直接读取八个 manifest 与 tsconfig 并验证入口和依赖方向，`workspace:build` 通过 `runCommand` 独立调用各包 TypeScript 项目生成声明与 JavaScript，输入摘要包含 `packages/` 源码与配置而不包含生成物。同一次运行只构建一次根制品、打包一次，`pack:check`、`smoke:packed` 与 Auto Review packed lane 复用 `.engineering/artifacts/<key>/artifact.tgz`。资源策略、测试分组、覆盖率合并与制品摘要的唯一事实见[工程资源治理](../reference/engineering-resource-governance.md)，测量口径见[资源测量指南](./resource-measurement.md)。

CI 的 `releases` job 只运行 `resources:check`、静态 `resources:gate -- --static`，并在 PR 上用 `--base` 做独立 Ratchet 比较；它不生成动态资源证据，因此 CI 绿灯只证明静态资源治理。Accepted Budget 为空期间，`verify:all`、覆盖率、浏览器套件和 CI 矩阵仍是功能验收，资源数值只是 candidate 诊断。维护者接受预算后，未来 Development Pin 动态车道可直接复用 `resources:measure --scenario verify --repeat <n> --out <file>` 与 `resources:gate -- --scenario verify --measurement <file> --commit <sha>`，无需新增测量脚本或 CI 矩阵。

### 门禁职责

三个入口回答不同问题，不能互相替代：

| 入口 | 负责 | 不负责 |
| --- | --- | --- |
| `pnpm verify:all` | 单机完整行为链：文档、lint、导入图、类型、构建、许可、内核探测、四个 Node 测试分组、三个 smoke、单次打包、安装后 behavior、双制品 parity/隔离/行为/生命周期、Auto Review fork 与四车道 | 覆盖率阈值、两个真实 Chromium 套件、`compat:check`、CI 的逐版本矩阵 |
| `pnpm test:coverage` | 四个 Node 分组各自采集、合并后的全局与安全关键分组覆盖率阈值（数值唯一 owner：[验证门禁](./verification-gates.md)） | 行为 smoke、打包/安装、浏览器、跨版本矩阵 |
| CI `gate` | 按[分支基线](./verification-gates.md)执行工程回归。发布需同提交 main 完整兼容性矩阵 | 本机环境或未设置 `DSH_WINDOWS_CI` 时不会覆盖 Windows |

因此“本机 `verify:all` 通过”不等于“CI 完整验收通过”，也不等于“覆盖率门禁通过”。发布判断以 CI `gate` 对同一提交的完整成功记录为准；本机结果只是证据之一。

### 构建与测试顺序

`pnpm test` 必须在 `pnpm build` 之后：`tests/client-bundle.spec.ts` 断言构建产物 `lib/client.js`；`tests/windows-multi-root.spec.ts` 的原生用例加载 `lib/sandbox.js`，以便定位同目录的 `lib/windows-runner.js`。从 `src/` 加载 provider 不能作为发布制品的执行验证。`lib/` 被 gitignore；`prepare` 走同一 `scripts/build.mjs` 入口（首次安装时完整构建，已有匹配制品时复用），随后的 `pnpm build` 不会重复构建。`pnpm build` 的声明、打包与声明校验各自在独立进程中完成，阶段退出后才启动下一个。

[声明构建](../../scripts/lib/declaration-project.mjs)在 `node_modules/.cache/types/emit-{host,client}/` 分别保存原始声明和 `project.tsbuildinfo`，两者共同参与完整性校验。校验失败或上次编译中断、失败时，仅对应项目冷编译。在 TypeScript 判定大小写不敏感的平台上，若 `src/` 下的文件或父目录与缓存声明路径仅大小写不同，也对该项目冷编译。此检查依赖当前两个项目的 `rootDir` 和 `.ts`、`.tsx` 输出布局，升级 TypeScript 时须复核构建信息格式和路径比较规则。导入路径的大小写须与磁盘拼写一致。每次成功编译后按本次项目图剔除已脱离的声明，并从子目录向上移除空目录，即使源文件仍在。两个项目都成功后重建 `lib/types/`，先复制 host，再由 client 覆盖同名文件，最后组装 Auto Review 声明并处理引用。

覆盖率阈值、分组 glob 与下调规则只由[验证门禁](./verification-gates.md)拥有；本文件不复制数值。覆盖率只对完整套件有意义，过滤运行低于阈值不算失败证据。

### 上游升级流程

提升一个候选 DSH 版本是人工行为；绿灯是证据，不是授权。命令序列与回退边界如下：

```sh
# 1. 确认三个文件没有未提交改动：最后一步会整体回退它们
git status --porcelain package.json pnpm-workspace.yaml pnpm-lock.yaml

# 2. 重指开发树（devDependencies、release-age 条目与生态 pin）
node scripts/upgrade-dsh.mjs <candidate-version>
pnpm install --no-frozen-lockfile --config.minimumReleaseAge=0

# 3. 候选按设计还不在 allowlist 上，用 warn 模式跑完整验证
DSH_MULTI_ROOT_COMPAT=warn pnpm verify:all

# 4. 回退开发树与 node_modules
git checkout -- package.json pnpm-workspace.yaml pnpm-lock.yaml
pnpm install --frozen-lockfile
```

全绿后，人工把版本加入 `SUPPORTED_DSH_RELEASES`、同步 `peerDependencies` 与开发 pin，再运行 `pnpm compat:check`。`upgrade.yml` 按周或手动对候选运行 warn 模式 smoke，只记录提升指引，不自动扩大契约；`scripts/upgrade-dsh.mjs` 从 `package.json` 枚举直接 DSH 依赖，可用 `--print-installed` 查看实际解析版本。`DSH_MULTI_ROOT_COMPAT=warn` 只放宽 `unsupported`，`incomplete` 与 `mixed` 始终失败，不是功能开关或长期运行模式。

### 冒烟

- `smoke:compose`：真实安装两个 profile，逐行比较 `--dump-config`；只允许 `fs-sandbox` / `sandbox` 变 `disabled` 与新增插件行，捕捉 disable 静默失效。
- `smoke:behavior`：进程内 boot 整棵配置树，比较空根时 fs/shell 与基线逐项一致；再注册一个附加根，断言 fs、宿主真实方言与受限 bash 的同权行为。在装夹具之前还跑一个独立负向控制：把同一份历史组合 patch 的行名指向**已安装制品本身**（`legacyCompositionFixture` 以 `resolvePluginIdentity` 解析出的真实包名改写），boot 后断言真实 slim Registry 行已挂载、`authority` 为 `storage-failed`/`config`、`refresh` 返回空、`add` 以 `storage-unavailable` 拒绝，且既有 denial/字节/lease/journal 断言（含 dispose 后复查）全部成立——证明退役语义属于发布行本身而非测试替身。第二阶段为历史参考相位：在隔离 HOME 内用独立夹具构建（`tsdown.historical.config.ts`，经 tsdown `--out-dir` 覆写到 `.dsh-smoke/historical-fixture-<标签>-<pid>/`，`lib` 之外）替换历史 Registry，沿用旧断言分母复验历史加宽组合；夹具只活在 scratch 中，不改动已安装文件。夹具构建每次调用都写入本进程专属的 outDir（并发 smoke 不共享、陈旧目录被拒绝而非复用），并逐 profile 以真实副本装入该 profile 的 `node_modules`（已存在即拒绝覆盖）；相位据此对装入副本的 `fs.js`/`sandbox.js` 做正向 instanceof 断言。进程只清理自己创建的夹具目录（`disposeHistoricalFixture`，整树删除重试同 `removeScratchTree`）；`smoke:journey` 与 `smoke:auto-review` 的历史相位走同一机制，按各自标签建独立构建并逐 profile 装入。`smoke:auto-review` 另外在历史 patch 中插入一行 `multi-root-auto-review-historical`（`disabled: true`、`required: true`）指向夹具包的 `/auto-review` 入口：发布 patch 把 `multi-root-auto-review` 的 `name` 钉在制品上，patch 语法拒绝改已有行的 `name`，且发布的 `getProductionRuntime` 只认自身 provider 类的 instanceof 对，因此历史相位改切换该夹具行。夹具构建失败（tsdown 非零退出、缺 `lib/registry.js`）或目标 outDir 已存在都直接抛错：outDir 按 `<标签>-<pid>` 唯一，陈旧残留（崩溃后遗目录）被拒绝而非复用；重跑前手动删 `.dsh-smoke/historical-fixture-*` 即可，进程只删自己创建的目录。
- `smoke:journey`：隔离 `$DSH_HOME` + 两个真实 Git 仓库，脚本化模型端点回放读/写/git diff/检查/根外拒绝；web 与 headless 双腿，断言落在世界状态与模型请求体。
- 三个冒烟都要求先 `pnpm build`；受限 bash 在无法嵌套内核沙箱的宿主上显式 skip 并打印原因。
- `smoke:packed` 把 tarball 装进隔离 `$DSH_HOME`，从安装副本跑 behavior battery；`DSH_SMOKE_KEEP=1` 保留现场。

冒烟环境变量:

| 变量 | 作用 |
| --- | --- |
| `DSH_CLI` | 指定要驱动的 `dsh` 入口；默认用 `devDependencies` 里 pin 的那份，矩阵回归用它切到独立安装。`smoke:behavior` 从所选 CLI 的模块树加载 `FileSystem` 和 `LocalSandboxProvider`，用 `instanceof` 核对夹具提供者与实际宿主的基类身份 |
| `DSH_SMOKE_HOME` | 冒烟临时根目录，默认 `tmpdir()/dsh-multi-root-smoke` |
| `DSH_SMOKE_KEEP=1` | 保留临时 `$DSH_HOME` 与夹具；`docs:check` 忽略 `.dsh-smoke/` |
| `DSH_SMOKE_PLUGIN_SOURCE` | `smoke:behavior` 的 `dsh plugin add` 来源(目录或 tarball);`smoke:packed` 内部指向打出的 `.tgz` |
| `DSH_SMOKE_DEFER_HOME_CLEANUP=1` | 内部清理交接:子进程保留临时 home,由父进程删除;普通运行不设置 |

冒烟永远不写操作者真实的 `$DSH_HOME`:脚本在组合 profile 前把进程内 `DSH_HOME` 指向临时目录,并在启动时断言目标不是真实家目录。各冒烟的 per-PID scratch home/fixture 目录一律排他创建（父级递归、目标 `mkdirSync` 非递归）：已存在的树或符号链接被 EEXIST 拒绝而非删除或沿用，清理只删本进程自己创建的树；重跑撞上残留时先手动删对应 `<标签>-<pid>` 目录。清理交接只延迟删除,不改变隔离目标。矩阵回归的 `DSH_CLI` 必须指向独立安装快照;基线探针拒绝用同一 checkout 的安装树冒充另一个 pin(`G0_RUNTIME_MISMATCH`)。

### 打包与许可

`pack:check` 校验 tarball 成员、exports 目标、patch 引用模块与传递 chunk；`licenses:check` 要求 `THIRD_PARTY_LICENSE` 与 `package.json`、`lib/` 制品和 vendored 清单一致（需要先 build）。发布 tarball 只由开发 pin 构建。

S6-6 的双制品校验从同一次 `pnpm build` 的不可变 `lib/` 生成干净 staging，写入 `.engineering/artifacts/dual/<key>/`；`build:artifacts` 同时写入 source/toolchain/metafile/dependencyGraph/artifact 溯源与隔离审计，校验 manifest、exports、types/import/default 与归一成员（只允许名称、cordis loader 定位和自身份字段差异），`check:artifact-parity`、`check:production-isolation`、`smoke:packed:dual`、`smoke:packed:dual:behavior` 与 `verify:packed:lifecycle` 只消费这两个真实 tgz，不重新证明 Host 认证。`coverage:denominator` 由 `merge-coverage` 在 `test:coverage` 门禁通过后审计全部 424 个生产文件与 7 个明示静态排除的对账、零命中保留和零临时豁免。`certification:run --lane artifact` 运行上述全部双制品检查并保留 `certification=false`，真实 Host 目标由 `scripts/certification/lanes.json` 显式列出，未实现的组合保持 `BLOCKED`/`NOT_RUN`。`capabilities:check` 的六关失败是证据缺口，不是用历史测试或设计登记生成 `SUPPORTED` 的理由。完整 Stage 6 设施与 CI 同提交证据门禁由 [Stage 6 测试设施](./stage-6-testing.md) 拥有。


S6-6E/F/G 的执行器与门禁入口独立于双制品校验：`certification:certify`（`scripts/certify-host.mjs`）只对当前 profile 派生的精确目标与要求槽位运行，要求干净 worktree、当前双制品 manifest 与精确 tarball/运行时身份，逐用例真实探测后封存记录；缺少真实 Host/平台前置条件时返回 `BLOCKED`/`NOT_RUN`/`UNVERIFIED`，不伪造认证。profile 由 `scripts/acceptance/certification-profiles.json` 固定（`full` 19/559 默认；重构分支 `dsh-0.2.2-rc.5` 11/215），`--profile` 或 `DSH_CERT_MATRIX_PROFILE` 选择。`certification:run --lane lanes` 按 `scripts/certification/lanes.json` 枚举冻结 19 条车道并按 profile 选择运行；`capabilities:generate`/`capabilities:check` 只从绑定当前 commit/tree 与当前 manifest 的封存 PASS 证据生成/核验六关，无证据时保持 0 SUPPORTED / UNVERIFIED；`certification:gate` 只读校验干净树、当前 profile 全部精确目标、能力六关与证据闭环。独立 smoke/artifact 门禁拒绝与当前 clean checkout 身份不一致的保留双制品清单。驱动真实运行与原生平台证据仍须由对应 Host/平台提供，工程抽查、源码夹具或共享逻辑测试不构成认证。

## 检查与预期结果

- `pnpm compat:check` 通过：allowlist、`peerDependencies`、开发 pin 与已安装树四者一致。
- `pnpm verify:all` 通过：文档、代码门禁、冒烟、打包与安装后 behavior 绿色；它不含覆盖率、浏览器与逐版本 CI 矩阵。
- `pnpm test:panel-browser` 与 `pnpm test:remote-tree-browser` 在真实 Chromium 中通过；两者都要求先安装 Playwright Chromium。
- `pnpm kernel:probe`：能用真实 runner 的方言写入 `DSH_PROBE_VERIFIED_DIALECTS`，后续断言必须实跑；不能执行的方言按能力 skip 并给原因。
- CI `gate` 要求计划中每个镜像 × 精确版本的同 SHA 成功记录；缺失、重复、失败或取消都阻断。
- 发布前 `CHANGELOG` 与版本号已更新，`docs/roadmap/current.md` 的发布状态已同步。

## 失败处理

| 症状 | 处置 |
| --- | --- |
| `smoke:compose` 行差异多于预期 / boot 报 service 已注册 | 上游 patch 行 id 或名字变了；更新 `cordis.patch.yml` 与 `tests/patch.spec.ts` |
| bash 报 `SANDBOX_UNAVAILABLE` 且含 additional roots | 方言 profile 形状变了；更新 `src/dialects.ts` 的识别/克隆与测试，不静默降级 |
| `smoke:*` 提示 `lib/ is missing` | 先 `pnpm build` |
| `compat:check` 失败 | 按报错对齐四者；改 allowlist 必须同改 `peerDependencies`（ADR-0009） |
| `confine()` 结果被同步读取 | 一律 `await ctx.sandbox.confine(...)`；单测用 `tests/support/confine.ts` |
| 插件装上但行为等同未安装 | 宿主不在 allowlist 或核心包混装；见[版本不在支持矩阵](../troubleshooting/unsupported-dsh-release.md)，不要用 `warn` 绕过 |
| pnpm store 不一致或 `ERR_PNPM_IGNORED_BUILDS` | 按报错修 store / `allowBuilds`；CI 不受本地 store 影响 |
| 内核断言 skip | 本地正常；CI 由 `kernel:probe` 导出必需方言，skip 变失败 |

升级流程与候选版本验证见上文[上游升级流程](#上游升级流程)；提升版本是人工行为，绿灯是证据不是授权。

## 相关文档

- [历史归档索引](../reference/historical-archive.md)：旧开发工作流的固定提交入口；当前命令与门禁以本文件与[验证门禁](./verification-gates.md)为准。
- [发版流程](./release-workflow.md)：版本号、tag、npm 与 GitHub Release。
- [产品定义](../requirements/product-definition.md)：支持矩阵与平台承诺。
- [本地核心架构](../architecture/local-workspace.md)：provider 行与组合结构。
- [工程资源治理](../reference/engineering-resource-governance.md)：并发策略、测试分组、覆盖率合并、制品复用与测量口径。
- [SSH 远端架构](../architecture/remote-environments.md)：远端测试与 live 证据边界。
