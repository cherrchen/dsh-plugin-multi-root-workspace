---
schema: 1
id: ref-engineering-resource-governance
type: reference
status: current
lang: zh
date: 2027-01-01
---

# 工程资源治理参考

## 范围与适用版本

本参考拥有工程任务清单、资源策略、执行边界、证据与制品生命周期、测量及基线门禁。适用于本机、Agent 与 CI；不改变产品功能、公共接口、安全模型、兼容范围或验收阈值。当前仓库仍是单包 workspace，后续 Monorepo 直接继承本框架。

行为不变量见[工程资源治理合同](../contracts/engineering-resource-governance.md)，操作步骤见[资源测量指南](../development/resource-measurement.md)，功能阈值见[验证门禁](../development/verification-gates.md)。

## 技术参考

### Engineering Task Registry 与覆盖检查

`scripts/engineering/task-registry.json` 是工程入口清单；schema 见 `task-registry.schema.json`。每条记录拥有 ID、入口、分类、资源等级、依赖、输入输出、副作用、测量场景、默认验收标志和平台范围。等级为 lightweight、standard、heavy、exclusive、interactive、manual、side-effectful；辅助 profile 为 smoke、probe、tui、benchmark、live。

```sh
pnpm resources:inventory   # 展开后的机器可读清单
pnpm resources:check       # package/verify/CI 覆盖、重复 ID、依赖、脚本存在性与策略旁路
```

检查覆盖全部 package scripts、`verify:all` 子任务和 workflow 的 pnpm 调用；新增、删除或改入口必须同步登记。内部 helper 也登记为显式调用边界，不进入默认验收。未注册脚本产生诊断警告；新 package/CI 入口未登记是硬失败。交互、发布、安装、live 与 side-effectful 任务只允许显式执行。

人工测量须保留可见的适用性说明。对 `measurement=manual` 且资源等级不属于 manual、interactive 或 side-effectful 的任务，[适用性记录](../../scripts/engineering/manual-measurements.json)逐项绑定任务、入口、范围和执行前提。`resources:check` 保留警告；缺项、重复、错配、加入默认验收或用运行状态代替说明均失败。记录随 `resources:inventory` 输出，不产生测量结果或预算例外。运行证据另行保存。

开发 pin 使用 Node 24.22.3。Skills 手工采样按[子进程配置](../../tests/support/node-ts.ts)加载工作区源码，显式执行 `node --experimental-transform-types --import ./tests/support/source-loader.mjs scripts/measure-multi-root-skills.mjs`。本地 G0 在构建后单独执行 `pnpm baseline:multi-environment`。两者均不进入自动测量批次。

### Unified Resource Policy

`scripts/lib/resource-policy.mjs` 是运行时解析 owner；`scripts/engineering/resource-policy.json` 是 profile 目录。默认 workspace/heavy/browser/package-manager/version-lane 均为 `1`，unit workers 为 `2`。CI 可显式选择 profile，但不得在脚本中另写 worker 或 lane 常量。

| 预算 | 默认 | 含义 |
| --- | ---: | --- |
| maxLogBytes | 64 MiB | 单日志流磁盘预算；内存仅保有界尾部 |
| maxFileReadBytes | 8 MiB | 超过阈值使用流式读取/增量解析 |
| artifactCacheBytes | 1 GiB | Artifact Store 容量；活动制品受保护 |
| temporaryBytes | 2 GiB | 临时目录目标上限 |
| timeoutMs | 15 min | 统一子进程默认超时；任务可显式缩短 |
| cleanupGraceMs | 1000 ms | SIGTERM 到强制回收宽限 |

策略同时约束嵌套乘数：CI effective lanes × workers 不得超过 unit cap；`run-tests` 保持 light/heavy 分组调度。非法非正整数或布尔值直接拒绝。禁止无限等待、扩大 Node heap、放宽诊断或降低标准规避预算。

### 计算与证据复用

- Build 仍是 declarations → bundle → declaration verification 三个独立进程；模块化 DTS 不做 bundling。
- `typecheck-evidence.mjs` 计算 project、compiler、config、source 与解析程序依赖身份；因无法证明跨进程 compiler-host 完全等价，最终保守禁用 noEmit 证据复用，每次执行真实类型检查。声明 emit 与 noEmit 不等价，保持独立；Packed Consumer Typecheck 始终验证真实 tarball。
- Import Graph 仅在缓存缺失时加载 TypeScript 单文件解析，及时释放 AST，将 static/dynamic/type/typeof-import 转为紧凑 edge。identity v2 含内容、parser loader 与 gate 源码摘要、TypeScript 版本、规则、config 与路径环境；新增、删除、重命名、规则或可选依赖变化失效。全命中不加载 Compiler，cycles、reachability 与 forbidden gate 每次仍在完整图上重算。
- Import Graph 缓存读取按 `open → fstat → size validation → exact-sized bounded read → schema validation` 执行：单文件上限取 `maxFileReadBytes`，与磁盘 `artifactCacheBytes` 容量分离；读取期间截断、增长或超限均回退为 miss 并重新解析，损坏缓存不使门禁失败。
- Docs 使用 inventory → per-file validation → compact index → cross-document validation；大资产流式 SHA-256，索引不保留正文。`.engineering` 是生成目录，不属于结构文档扫描面；格式检查仍只扫描 `docs/` 与 `.agent/note/`，Legacy/AGENTS ratchet 与 symlink 规则不变。

### Test、Coverage 与证据

[分组执行器](../../scripts/run-tests.mjs)在包含 unit 组时先按任务依赖调用 ensureBuild，再派生 worker。冷构建不占用制品复用断言的超时预算。

Windows 版本矩阵在不收集覆盖率时，将 integration 分为三个串行进程。integration-journeys 运行两条联合旅程，integration-activation 运行同文件其余用例，integration 运行其余文件。保留三个原始报告。前两份标题清单须相同，每项须在指定进程通过且在另一进程因筛选跳过，才可合并。每进程 15 分钟、每版本 42 分钟的上限不变。Windows 的 context-home-mode 在同一 Host 分段检查安装、配置目录的请求和撤销清退，每段限 60 秒，外层限 180 秒。退出时先停子进程再释放目录。

`test:agent` 与 `run-tests` 共享 `runCommand`、worker/heavy/browser 策略和 Reporter。`scripts/lib/test-evidence.mjs` 生成 Run/Group/Platform/Version 身份并原子写入结构化报告；完整日志流式落盘并处理 backpressure，内存仅有界尾部、计数和诊断。每个分组路径独立，CI owner 汇总保持原身份；缺失、未执行、失败或身份不匹配不得通过。Agent-friendly 摘要不输出全部日志。

`pnpm coverage:check` 分别报告生产文件总数、具名阈值组去重文件数和专项覆盖理由涉及的去重文件数。全局与继承范围不会重复计入具名组。专项理由不能直接作为排除依据。合并分母与静态排除由[验证门禁](../development/verification-gates.md)中的 `pnpm coverage:denominator` 核验。

Coverage 原始数据是 Istanbul JSON，不是原始 V8 执行数据。处理顺序为 Group Collection → Per-file Merge → Global Gate → Report Generation。`coverage-records.mjs` 流式读取，按源文件累加 statement/branch/function 命中，保留全局分母与阈值。`--no-report` 跳过渲染；`--report-only` 只生成报告；正式 `test:coverage` 仍生成 HTML/JSON/summary/LCOV。合并不使用历史残留补齐缺失分组，不平均分组百分比。

### Process、Artifact 与缓存生命周期

`spawn-child.mjs` 是统一 Supervisor 入口；`process-supervisor.mjs` 拥有进程树。POSIX 使用独立 process group，正常/失败/取消/超时/SIGINT/SIGTERM 均检查回收；Windows 在子进程启动前创建 Job Object，以 suspended 启动并先分配 job 再 resume，关闭 job 时 kill-on-close，并检查实际残留；直接子进程的回收以本次启动后创建的根进程为准：根仍存活时对其执行 `taskkill /t /f` 并验证根在宽限期内退出；根已退出时不再用无法可靠归属的 WMI 残留清单判定失败或逐个终止 PID，残余由外层 Job Object 回收。未在 Windows 实跑前只能标为未验证。`runMeasured` 复用同一 Supervisor 及其退出核验；独立资源采样器无权向历史 PID 发送终止信号。

Artifact Store 流式 SHA-256 并复用当前验证流程的 input snapshot；同 key 的 build/pack 共享 in-flight future。复用校验输入摘要、平台/架构/Node、`lib/` 摘要和 tarball SHA-256，不依赖 mtime。容量清理按 LRU 并保护活动 key；写 manifest 使用临时文件原子替换。

Tar Reader 以轻量 member index + 按需 `read` / `extractTo` 替代全量 gzip Buffer Map。保留 ustar/GNU longname/pax 兼容，拒绝路径逃逸、符号链接、重复成员、截断、单成员与总解压超限。Packed Types 验证后清理临时 consumer；只有显式 `DSH_ENGINEERING_KEEP=1` 保留。

Supervisor 与 Measurement Wrapper 共享唯一 `process-tracking-hook.cjs`。每个受管命令使用独立的私有记录及进程树观察补充进程组。异步派生记录包含启动时间与父进程，Linux 另核 PID 命名空间与内核启动时刻。进程表的秒级时间不得覆盖已有的精确记录。受管命令的根进程以原 ChildProcess 和父进程固定，Linux 同时锁定启动时刻。根退出后仅复核原进程组和已证明归属的后代，发现根被替换则拒绝接管。同步派生返回时原进程已经结束。跟踪文件按读取预算处理，采样时保留未写完行，最终截断或损坏则失败。所有权采样默认 500 ms，发信号前复核当前存在、所属组或匹配的进程树身份及非僵尸状态。回收使用当前快照，禁止按历史 PID 终止进程。signal-0 探测只证明号码被占用：快照缺失但探测为活的号码先由探测后的一次全新样本复核——样本内出现的号码按原进程树身份判定（身份不符仅丢弃该条跟踪记录），样本内仍缺失且号码仍被占用才判定进程表不可信。全部样本适用同一完整性门禁：不含 Supervisor 自身行的样本一律判为进程表不可信，不得据此发信号或确认收敛。根仅在复核样本中出现时，本轮根、进程组与后代推断一律改用该复核样本，不混合两张样本表。被终止的受管代可能在退出期间再派生已证后代：根退出后的回收在 4×cleanupGraceMs（下限 2 s）的有界窗口内逐轮重读私有记录并复跑终止，仅对稳定记录完成的空闲一轮确认收敛；窗口耗尽、记录截断或任一轮清理失败均不确认并保留首因。回收以结构化回执（ok、converged、observed、cleaned、survivors、pending、residual、reason；仅 PID 与计数、无路径）上报 `onCleanup`、`stop()` 与 `runBounded` 结果，供 CLI 消费。嵌套测量不重复安装采样器。

POSIX 根进程退出后，监督器在等待其他分支清退期间继续读取本次私有记录，新增后代经过同一轮快照和身份复核。派生者退出后，尚未收到信号的组外后代在当前 TERM 宽限期内补收 TERM，不重置截止时间。[进程回收回归](../../tests/engineering/supervisor-exit.spec.ts)检查多代派生、慢分支和无关进程，分别验证延迟写入未发生、所属 PID 消失及旁观进程未收到信号。

进程树回归使用 `runMeasured` 的内部 `onSample` 回调。采样器确认当次进程表含根 PID 并完成统计后，向回调提供本次进程树 PID 列表的冻结副本。夹具在同一份样本中观察到命令及其子进程后才允许正常退出。回执不参与清理授权或指标计算。回调失败时仍由 Supervisor 完成清理，随后报告错误。

Linux 上，进程可能在打开或读取 `/proc/<pid>/stat` 时退出。只有打开该 PID 的准确 stat 路径或读取其内容返回 `ESRCH` 且随后的 `process.kill(pid, 0)` 对同一 PID 也明确返回 `ESRCH`，才能把这次读取错误判为进程已消失。仍有同号进程、权限不足或结果不明时保留原错误，不重读并接管另一进程。这个判断只适用于当前 PID，仍须检查其余进程组和已跟踪后代。

### CI 与 Package Manager

CI workflow 显式设置 `DSH_CI_VERSION_LANE_CONCURRENCY=1` 与 `DSH_PACKAGE_MANAGER_CONCURRENCY=1`；`run-group` 从策略计算 lane 数与 worker 乘数，所有版本、平台和测试保持原矩阵。证据位于 `ci-results/<os>/group-<group>/<version>/`，gate 只读取计划目录并拒绝缺失、重复、旧 SHA 与身份不匹配。

`verify:all` 已注册任务直接执行 Node script/local bin，减少嵌套 pnpm；公共 pnpm 入口、Frozen Lockfile、Minimum Release Age、Native Build Approval 和发布生命周期不变。`pnpm pack` 仍禁用 lifecycle，防止验证内重复构建。

### 测量、预算与门禁

`measure-resources.mjs` 由 Registry 驱动，支持全部验收场景及辅助任务。场景解析为 Registry 的 canonical `measurement` 值（例如 `docs`、`verify`、`build-incremental`），任务 ID 单独记录；预算键与报告场景因此始终一致。报告版本为 2，包含 Peak Tree/Individual RSS、Heap/External/ArrayBuffer（不可得为 `null`）、Wall/CPU、子进程数、扫描/调用次数、cache hit/miss、制品与临时大小、残留进程、Build/Pack 次数、完整工具链与源码快照身份。POSIX 250 ms、Windows 500 ms 采样；共享页可能重复计数，短峰值可能漏采。

源码身份由 `source-identity.mjs` 计算：Commit、Git tree、tracked diff 摘要与未跟踪文件内容摘要共同组成 `sourceDigest`；测量前后摘要不一致时 `stable=false`，该证据不得通过。依赖身份取 `pnpm-lock.yaml` SHA-256，编译器身份取安装树 TypeScript 版本；平台、架构与 Node 版本同样参与校验。证据默认在 `maxEvidenceAgeHours` 后过期。

`--repeat` 报告保留逐次样本，统计口径固定为 **所有样本的最大值（max）**；`statistics` 同时记录 min/max/median/mean 与退出码，门禁重新计算并拒绝被篡改的统计。单次报告与重复报告走同一套 schema、场景、身份、策略和预算校验。

`resource-baseline.json` 只拥有历史、上一轮记录、candidate 预算与生命周期不变量；`acceptedBudgets` 不在这里。historical/previous 与默认策略锚点受 deletion-only ratchet 保护。`resource-ratchet.json` 版本 2 拥有 Accepted Budget、一次性例外和内联授权记录：accept 要求 `from=null`，tighten/loosen 要求 `from` 等于当前上限，exception 要求到期日与 exception 授权。Candidate Budget 相对 PR Base 只能收紧或新增；放宽、删除或历史记录改写会被独立 Ratchet 比较拒绝。CI 同时比较 `resource-baseline.json` 与 `resource-ratchet.json`，因此同步修改两个文件不能绕过治理。

`check-resource-baseline.mjs` 有两种模式：

- `--static`（或不带 `--measurement`）：静态治理门禁。校验 Registry/预算/锚点/授权/PR Base Ratchet 与不变量；输出明确说明“未评估测量证据”，不得据此声称动态资源验收通过。
- `--scenario <name> --measurement <file>`：资源证据门禁。额外校验报告版本、场景与任务、证据年龄、Commit/tree/sourceDigest、lockfile/compiler/Node、平台/架构、Resource Policy、退出码、峰值与采样口径、残留进程、Build/Pack 次数、适用证据完整性、重复统计，以及 accepted/candidate 绝对与相对上限。

已接受预算存在时按正式上限判定；只有 candidate 时判定仍是诊断性质。授权未过期的 exception 可以把超限转为带授权信息的 warning；缺失预算、缺失证据、身份不符、执行失败或未授权例外一律失败。

## 来源与验证

- Registry/策略/门禁：`scripts/engineering/`、`scripts/check-engineering-registry.mjs`、`scripts/check-resource-baseline.mjs`、`scripts/lib/resource-evidence.mjs`、`scripts/lib/source-identity.mjs`。
- 处理与生命周期：`scripts/check-docs*.mjs`、`scripts/check-import-graph.mjs`、`scripts/lib/import-graph-cache.mjs`、`scripts/lib/coverage-records.mjs`、`scripts/lib/tar.mjs`、`scripts/lib/spawn-child.mjs`、`scripts/lib/process-supervisor.mjs`。
- 测试：`tests/engineering/resource-governance.spec.ts`、`process-lifecycle.spec.ts`、`typecheck-evidence.spec.ts`、`test-agent.spec.ts`、`import-graph.spec.ts`、`check-docs-format.test.mjs`。
- 本轮点时间结果：`docs/reports/2026-12-12-engineering-resource-governance-closure.md`。

## 限制

- Windows 进程树回收、Linux 完整矩阵和 macOS 以外平台未在本机实跑；不得把静态检查或单平台结果写为跨平台通过。
- 候选资源预算来自有限实测，仍需维护者接受；不能自动替换历史记录。Accepted Budget 为空，因此 CI 只执行静态资源治理检查；动态证据门禁已可执行，但正式预算判定要等维护者授权记录。
- Windows/Linux 资源证据与 Job Object 回收未在对应主机实跑；实现存在不等于平台验收通过。
- 内部 Heap 指标来自 Node 退出钩子，长生命周期子进程可中途退出；缺失为 `null`。
- 浏览器、live SSH、TUI soak、发布和安装具有外部或交互边界，默认验收不隐式执行。
