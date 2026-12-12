---
schema: 1
id: report-2026-12-12-engineering-resource-governance-closure
type: report
status: recorded
lang: zh
date: 2026-12-12
baseline: 7bf533147ef04382df6e5853789f511c439eb038
result: pass-with-limitations
---

# 工程资源治理综合整改与收尾

## 范围与结论

本报告记录在 `develop` 的 `7bf533147ef04382df6e5853789f511c439eb038` 基线上开展的独立横向工程资源治理整改。未新增重构 Stage、PoC Round、产品功能、公共接口、安全模型、兼容范围或项目版本；未 tag 或 release；本次收尾在维护者授权后提交并推送 develop。

结论：任务登记、统一策略、有界文档/导入图/覆盖率/制品处理、Agent 证据、类型检查复用、进程监督、辅助入口与 CI 资源预算已形成可执行框架。功能与负向验证在可用 macOS 环境执行；Windows/Linux 平台矩阵未在本机运行，候选资源预算未获维护者接受，因此结论为 `pass-with-limitations`，不代表 CI `gate` 或跨平台验收完成。

2026-12-12 有限补丁更正（基线 `decf8a869f55908fd92c132040f090ac32a77f4a`）：本报告随后续整改更正了任务计数（80）、Imports 最终 Cold/Warm 数据、Agent Test 计数、合并覆盖率 Branches 数值与 Windows Job Object 表述。补丁不接受任何 Candidate Budget，不修改已有预算或阈值，也不改变当时的 `pass-with-limitations` 结论。

## 验证环境

- 主机：macOS arm64，Darwin 24.6.0，8 vCPU，8 GiB 内存。
- Node `24.22.3`；pnpm `11.25.0`；TypeScript 以当前安装树测量；基线提交 `7bf533147ef04382df6e5853789f511c439eb038`。
- 上一轮历史前基线：`c258c02630b493e187a11e8984d2c4b475925c74`。
- 资源测量：`scripts/measure-resources.mjs`；POSIX 每 250 ms 采样进程树，Node 退出钩子采集 Heap/External/ArrayBuffer/CPU。共享页可能重复计数，短峰值可能漏采。

## 结果与证据

### 上一轮完成与遗留缺陷

上一轮已完成低并发默认值、Build/声明阶段隔离、模块化 DTS、独立增量缓存、测试分组、分组覆盖率合并、Artifact Store、Packed Consumer Type Verification、基础进程回收和资源测量。本轮保留这些成果，没有恢复 DTS bundling、单进程全量测试或重复打包。

上一轮缺口包括：工程入口未完整登记；Docs 全量 Buffer 与重复读取；Import Graph 无增量缓存；Auto Review 类型检查重复；Agent Test 绕过统一 Runner 并累积完整日志；Coverage merge/report 同进程；Artifact 全量哈希与同步解压；Windows/POSIX 回收边界不完整；CI 独立并发与证据覆盖风险；缺正式基线和回归门禁。

### 本轮整改

| 工作包 | 实际整改 | 保留/依据 |
| --- | --- | --- |
| A/B Registry/Policy | 80 条任务登记；schema、覆盖检查、统一预算、profile、嵌套 CI 乘数 | 单包结构，不引入通用 Monorepo 调度器 |
| C Docs | 流式资产哈希、逐文件校验、紧凑索引、有界遍历、`.engineering` 结构扫描边界 | 不缩小 `docs/`、`.agent/note/` 范围，不放宽 schema/ratchet |
| D Imports | 单文件 TS 解析、关闭 parent nodes、紧凑 edge、内容摘要缓存 | 完整图每次重算 cycles/reachability/forbidden；不用正则替代 TS |
| E Typecheck | 完整解析程序身份计算；无法证明 compiler-host 等价时保守禁用 noEmit 复用 | host/client 声明 emit 与 Packed Consumer 保持独立 |
| F Agent Test | 共享 Supervisor/Policy、结构化 Reporter、流式日志、独立证据与严格汇总 | 保留 Agent-friendly 摘要，不重输出全量日志 |
| G Coverage | 流式 per-file merge、独立 gate/report、身份与映射冲突检查 | 全局分母、阈值、正式 HTML 产物不变 |
| H Artifact | 流式 SHA-256、共享 input snapshot/in-flight future、按需 tar、容量与活动保护 | 真实 tarball、安全检查、packed 类型闭包不变 |
| I Process | 统一 runCommand、POSIX group、Windows taskkill 结果与残留检查 | Windows 实际树回收仍未验证 |
| J/K Auxiliary/CI | Smoke/Probe/TUI/live profile；CI lane/worker 预算、证据隔离、直接 Node 编排 | 矩阵、真实 boot/journey、Frozen Lockfile 与供应链策略不变 |
| L/M/N Measurement/Baseline/Continuous | Registry 驱动测量、三类基线、deletion-only ratchet、资源门禁、合同与指南 | candidate 不自动 accepted，历史记录不覆盖 |

### 整改前后资源数据

相同主机、相同入口；下一轮整改前数据来自上一轮报告。表中本轮数据为候选实测，不冒充维护者已接受基线。

| 场景 | 上一轮 Peak Tree RSS | 本轮 Peak Tree RSS | 说明 |
| --- | ---: | ---: | --- |
| Docs | 未独立测量 | 125.8 MiB | 三个 checker 全部通过，200 checked / 108 legacy |
| Imports 冷/首次缓存 | 未独立测量 | 422.0 MiB | 最终 lazy parser；300 文件全部解析 |
| Imports warm | 未独立测量 | 385.5 MiB | 300/300 cache hit，0 parsed；ESM debug 证明未加载 TypeScript |
| Package Manager Startup | 未独立测量 | 237.1 MiB | `pnpm --version`，区分 pnpm 自身开销 |
| Docs Agents | 未独立测量 | 0.9 MiB | 轻量任务保留实现 |
| Lint | 未独立测量 | 2.3 MiB | 两个既有 `require-yield` warning，无 error |
| Typecheck | 未独立测量 | 416.0 MiB | noEmit 证据复用保守禁用，每次真实检查 |
| Agent Test（全量） | 未独立测量 | 1102.9 MiB | 3364 passed / 423 skipped；142.8s；residual 0 |
| Coverage Merge | 未独立测量 | 230.3 MiB | 294 files，全局阈值通过 |
| Packed Types | 未独立测量 | 423.3 MiB | 288 declarations / 20 exports；流式 tar |
| Smoke | 未独立测量 | 873.1 MiB | compose 58、behavior 137、journey 98 全通过 |
| Verify All | 933.6 MiB | 1070.7 MiB（最终修复后） | 13 阶段全通过；274.3s；峰值在 87.8s 的 test 阶段；residual 0 |

历史构建数据保持不变：Cold Build `1011.5 → 625.5 MiB`，Incremental Build `913.1 → 227.7 MiB`，Full Node Tests `1602.0 → 905.3 MiB`，Coverage `845.5 MiB`，Verify `933.6 MiB`。

### 最终收尾归因

- Imports 523.0/602.8 MiB 来自旧缓存身份：parser 或 gate 源码变化未进入 identity，warm 仍重新加载 TypeScript 并解析 300 文件。最终 identity v2 包含 parser loader 与 gate 源码摘要、TypeScript 版本、规则、配置及路径环境；全命中只读紧凑 edge，ESM debug 确认未翻译 TypeScript CJS 模块。最终冷/首次缓存为 422.0 MiB，warm 为 385.5 MiB（300/300 cache hit，0 parsed）；旧样本保留为失败证据，不改写历史。
- Verify 933.6 → 1157.1 MiB 不是受控 A/B：不同提交、制品和后台状态；旧样本峰值时间为空。最终修复后同机复测 1070.7 MiB，峰值发生在 87.8 秒的 test 阶段，而非 Auto Review；单次采样波动仍存在。
- 治理开销整改：verify 阶段已直接执行 Node/local bin；共享唯一 `process-tracking-hook.cjs`，移除第二个动态 hook；Supervisor 所有权采样由 100 ms 调整为 500 ms；最终回收先立即检查再等待；移除按历史 PID 直接回收的误杀风险；AbortSignal listener 与 finish 幂等性修复。
- 有限补丁复测（同一 macOS arm64 主机）：`verify` 315.1s，Peak Tree RSS 999.7 MiB，builds=1、packs=1、testGroups=4、residual=0；`docs` 123.2 MiB。两者在测量时均由 Resource Evidence Gate 验证身份、退出码与生命周期；后续文档编辑会按设计使旧快照过期，报告保留点时间数据，不作为当前提交的动态验收证据。数值仍只对 candidate 上限作诊断，不构成 Accepted Budget。
- pnpm startup 228.6 MiB / 0.5s；轻量 dispatcher 0.9 MiB / 0.1s。Measurement Wrapper 只保留一层 tree sampler，嵌套 stage measurement 已移除。

### 功能、规模与负向验证

- Docs：格式测试 12/12，结构测试 9/9；100 文档关系、150 层遍历、跨 chunk 大资产、symlink 与诊断行位置回归通过。
- Imports：`tests/import-graph.spec.ts`、`static-ssh-imports.spec.ts`、`optional-peers.spec.ts` 共 19 测试通过；真实 `imports:check` 300 文件无违规。
- Coverage：17 个资源/合并测试通过；294 文件合并门禁结果 Lines `76.17%`、Statements `72.04%`、Functions `75.09%`、Branches `66.75%`，保持上一轮阈值结果。Vitest 汇总行显示 Lines `76.16%`、Statements `72.03%` 是分组原始汇总的舍入，不是合并门禁结论。
- Typecheck：4 个等价/失效测试通过；`pnpm typecheck` 与 `pnpm build:types` 通过，294 个声明装配。
- Process：正常父退出、非零退出、spawn failure、timeout、cancel 和 POSIX 后代回收测试通过；初次“normal exit”超时是测试夹具父进程未退出，已修正为真实父退出 + 存活后代。
- Registry/Baseline：未知依赖、未登记 package/CI 入口、硬编码 lane、候选 ceiling 超限、历史/默认 ratchet 均有失败断言。
- CI：workflow/plan/gate 测试通过；计划与证据 fixture 保持完整矩阵，未执行真实版本 lane。
- 最终治理回归：`tests/engineering/`、`tests/import-graph.spec.ts`、`tests/workflows.spec.ts` 与两个 Node 门禁测试共 7 个文件、118 测试通过；覆盖 Registry 负向、Accepted/Candidate Ratchet 与 PR Base 同步篡改、资源证据缺失/失效/身份错配/多样本、Import 冷热缓存/失效/超限读取与进程生命周期。
- 平台：macOS arm64 实测 Supervisor、采样与回收；Linux/Windows 未运行，Windows Job Object 不宣称平台通过。

### 平台验证

| 平台 | 状态 | 范围 |
| --- | --- | --- |
| macOS arm64 | 已执行/通过（有限范围） | Docs、Imports、Typecheck、构建声明、覆盖率合并、浏览器、Smoke、Pack、Packed、Auto Review 与完整 verify |
| Linux | 未验证 | 未运行本机 Linux 或 CI 镜像矩阵 |
| Windows | 未验证 | 未运行真实 Windows；Job Object/`taskkill` 仅有实现与静态/单测证据，不宣称进程树回收通过 |

### Governance Closure Readiness 与 Commit Readiness

- Governance Closure Readiness：**READY WITH LIMITATIONS**。工作包 A–N 已有实现、登记、合同与回归入口；历史/上一轮记录保留，candidate 与 accepted 分离。Windows/Linux 真实平台与 CI 矩阵仍待执行。
- Commit Readiness：**AUTHORIZED FOR COMMIT AND PUSH TO develop**。最终 `verify:all` 13 阶段通过，静态资源治理门禁与资源证据合同通过；历史失败样本保留在 candidate measurements，不删除或改写。
- 候选预算与 relative threshold 仍需维护者接受；Windows Job Object 实现存在，但未在真实 Windows 主机验证。未将 candidate 标记为 accepted。
## 限制与未验证项

- Windows 真实进程树回收、Windows 资源采样和 Linux/macOS CI 完整版本矩阵未运行。
- Accepted Budget 为空（唯一 owner 为 `resource-ratchet.json`）；本轮 candidate ceiling 与 relative threshold 需维护者审查，不得自动转绿或覆盖历史。
- 单次 RSS 采样存在波动；旧缓存身份样本曾出现 warm 高于 cold，最终 identity v2 样本为 cold 422.0 MiB、warm 385.5 MiB，但两个单点仍不能单独证明稳定下降。
- 最终 `pnpm test:coverage` 四个分组全部通过；294 文件合并门禁结果 Lines `76.17%`、Statements `72.04%`、Functions `75.09%`、Branches `66.75%`，全部高于既有阈值。
- 本轮未触发 install、release、live SSH、TUI soak 或交互式 watch；这些任务以登记、profile 和显式边界治理。
- 最终 `verify:all` 13 阶段通过；两个真实 Chromium 套件通过。测量曾把已退出但尚未回收的 zombie 计为残留，采样器已显式读取 `stat` 并排除 zombie；修正口径后窄测通过。

## 后续事项

- 维护者审查 candidate budgets、例外和正式 acceptance；通过前资源门禁只拥有静态 ratchet 与诊断义务。
- 在 CI 的 Ubuntu/Windows/macOS lane 复测资源采样、进程回收与证据完整性。
- 根据最终复测更新本报告和 current candidate measurements；不得修改 historical 与 previous-recorded 记录。
- 本次获授权 commit 并 push 至 `develop`；不 tag、不 release、不发布 npm。
