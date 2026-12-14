---
schema: 1
id: report-2026-12-14-stage-5e-full-acceptance
type: report
status: recorded
lang: zh
date: 2026-12-14
baseline: 4bc1e0be0990b190721a9597222b2928de4fe23b
result: pass-with-limitations
---

# Stage 5E · RB-025 全量设计最终验收报告与 Stage 5F Readiness

## 范围与结论

**全量架构设计 11/11，建议 PASS WITH LIMITATIONS，提交维护者最终验收。** 维护者已接受 [RB-024](./2026-12-14-stage-5e-protection-lifecycle-align.md) 及 LC-3 剩余风险。[ADR-0083](../decisions/ADR-0083-protection-lifecycle.md) 已生效为目标决策。按 [5D AR-05](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md) 的设计条件，VOR-03 已有可判定的组合状态、受管执行拒绝路径与恢复方案。未发现必须先新增通用宿主退役接口的设计缺口。

**E-G01–09 按设计范围通过，E-G10 PARTIAL。** 全量设计可送审。5F 输入已整理，正式入口 NOT READY。计划仍为 acceptance pending。15 份目标均为 draft，停止限定冻结准备。无运行认证、产品缩减或后续阶段授权。

## 验证环境

- 送审对象为 develop@`4bc1e0be0990b190721a9597222b2928de4fe23b`，父提交 `acc24e137f845e7de09a2360761513915368295f` 是原签认基线。本报告随后的索引与交接提交不改变目标正文。继承 [5D 验收](./2026-12-12-stage-5d-acceptance.md) 和 [5E 主计划](../plans/active/2026-12-12-stage-5e-design.md) 的 AS-IS、冻结 PoC、Lab 与 TUI 输入，来源未证仍记未证。
- 静态核对 DSH 开发版 0.2.3-alpha.4@`da0d9842537f4ce472691d53ad9467eaa5a0b0a8` 和 0.2.2-rc.5@`9c2670d3bce5275e0d1610272958121af87787bb`。实验结果仅引用 [RB-023](./2026-12-14-stage-5e-vor-03-final-poc.md)，报告 SHA-256 为 `3c3150874135eb6afc6d1ee7fbf077d22db304612da1fc755df1369d377a9fa4`。原始清单及事件索引沿用该报告，无新增运行、跨版本推断或上游更改。

## 结果与证据

### VOR-03 与 X01、X02、X13

[行为合同](../target/contracts/behavior-v1.md#tgt-lifecycle) 统一约束状态、执行和展示。按 [E-06 控制点](../target/architecture/activation-v1.md#逐入口拒绝与恢复) 复核以下路径。

| 检查对象 | 可以关闭的设计问题 | 必须保留的判据 |
| --- | --- | --- |
| X01 生效与异常 | 干净 Native 可独立运行。增强替换自首次可达默认拒绝。装配先检查来源、双引用、代际和实际覆盖，再登记和开放。混合、缺失、部分、错代进入 invalid-composition，坏 schema 在创建前拒绝 | write/edit 在实际委派或 Provider mutation 前复核。bash、pwsh、Agent PTY 在公开启动入口复核，包括 Full。失效时无工具效果、marker 或 grant。SG-03 错报 ready 仍为反例，必须显式冷恢复并验证正常调用 |
| X01 变化与撤除 | 用户明确结束走停接和清退。切换及更新保留旧图至交接，无关 HMR 继续。意外失效按仍可控制的入口拒绝，旧引用与未准入任务不得转交。正常退出核验实际停接，强杀分查可代执者 | 仅在 LC-3 的全部条件成立后才允许独立原生行为。unknown 不授权，失控不清 Owner 登记。须分验仅保护者、其他 Host、另一 Session、强制与正常路径，证明旧增量不能另用 |
| X02 原生附加写 | [单次委派](../target/architecture/operations-v1.md#e-05-调用链与拒绝点) 保留 Provider 和原生错误。开发版 write/edit、错误匹配、另一 Session、撤权后新调用拒绝及原调用完成有样本。rc.5 只有五次 write 对照 | 不采用有旧策略副本反例的 Session 登记。生产 Owner、审批、嵌套、其他包装、直调、Workflow 与分方法隔离未认证。原生 Full 无独立拒绝能力的组合仍不可声明该项保护 |
| X13 持久 PTC | 新 run 核对真实 runtime、owner、启动上界与本次 A。相同授权可继续同一环境。存量程序依 0081，下一程序独立准入。仅比较模式和主根的复用不合格 | 原生所有者可在撤防后重新命中带增量 worker 时禁止交付。增量环境按对象隔离的设计须验证代理、旧引用、并发、取消、release、状态丢失和显式恢复。两版均未运行 PTC |

**EXP-03B 原结论仍为 FAIL。** 开发版 macOS CLI 合成 Core 有正常退役、无关插件配置变化及部分装配对照。B-withdraw 第 14 条在请求退出后为 closing=true、returned=true、guarded=false。退出请求不能保证存活。检查对象为此前派发，没有新的 tools.execute 或受保护写入，无法确定全部控制消失的时刻。不能追认 LC-3、无残留或安全退役，也不推断在控新调用成功。rc.5 未运行 B。

**X13 接口依据。** 在两版 packages/ptc-runtime/ptc-runtime-node/src/execution.ts，开发版 94–132 行、rc.5 84–123 行均按对象关联 worker 并保留启动额外根。前者可因模式或主根变化销毁旧环境，后者拒绝不匹配。开发版 packages/core/tool-registry-ptc/src/ptc.ts:741–771 和 rc.5 packages/core/tool-executor-ptc/src/ptc.ts:671–687 的活 Agent 身份可跨调用持有。仅撤回包装不足。候选复用既有对象分区与 release，开发版另查 ptc-runtime/state-lost 的原所有者关联。禁止以新键暗中放弃旧状态。此为静态可行路径，实际隔离仍为 UNVERIFIED。

**具体阻塞触发条件。** 若必需入口在承诺期内先失去唯一拒绝点，须在真实操作前检查，做不到才需该域解绑前推迟或可靠停接。若替换削弱原生下限，须先在构造或调用点封住错误组合。若旧增量可独立复用，须在消费端隔离或失效旧绑定。任一必需变体证实无可行入口时，重开对应设计问题并提交最小接口裁决。不能用全拒绝、状态改名、授予用户同意或永久削减能力消除缺口。

### 原签认影响

[原签认](./2026-12-13-stage-5e-scoped-acceptance.md) PASS WITH LIMITATIONS 保持在父提交。八行逐字比对一致。沿用 [RB-021 差异](./2026-12-14-stage-5e-reconciliation.md#已签认条款的最小复审)和 [RB-022 复判](./2026-12-14-stage-5e-path-and-composition-review.md)，本轮仅核对四项共同前提。

| 条目 | 本轮差异检查 |
| --- | --- |
| S02 | 失控与 retirement_proof 分离。未证域保留 uncertain，COMMIT 前复核封闭，其他 Host 的授权不改 |
| S05 | 用户结束意图按本 Host 与作用域确认，启用前披露原生 Full 风险。切换、模型参数与静默配置均不能代替 |
| S06 | composition.guard 仍要求活入口。LC-3 后的独立原生行为不产生插件证书。失效和重新认证按实际上下文 |
| S07 | 仅确证封闭才报 fenced。无活观察时 unknown，核验后才 inactive。状态与真实拒绝分验 |

S01、03、04、08 的身份、存储、目录锚和读取路由未因本次裁决改变，未重复审查。原签认不自动覆盖新增正文。VOR-01、18 沿用已批准结论。

### E-G01–10 复判

| 门禁 | 判定 | 复核依据 |
| --- | --- | --- |
| E-G01 | PASS | 基线、授权、分版证据及反例可定位，历史 ADR 正文未改 |
| E-G02 | PASS | 两份行为合同按条款唯一归属。CD-RP-01、A01、A10 共用 TGT-LIFECYCLE，A07、AM-02 只消费 |
| E-G03 | PASS | 包与适配方向、受信端口、原生委派和真实入口分工明确 |
| E-G04 | PASS | 01/02/18 原判保留，03 现有实际拒绝位置、失效顺序和恢复条件。控制终点与风险清退分开 |
| E-G05 | PASS | 启动、转换、失效和退出都有可观测判据，证据不足的状态不可放行。实际覆盖待证 |
| E-G06 | PASS | Host、保留业务、双发行与平台差异均有归属，必需范围不变 |
| E-G07 | PASS | [义务表](../plans/active/2026-12-12-stage-5e-obligations.md) 01/02/03/04/11/12/15/16/18/22/23 共 11 项设计关闭。19、25 设计另列，25 项运行责任保留 |
| E-G08 | PASS | [矩阵](../plans/active/2026-12-12-stage-5e-trace.md)与 [S/X 清单](../plans/active/2026-12-13-stage-5e-scope.md)逐 ID 比对，分母未变 |
| E-G09 | PASS | 本地文档与静态治理通过。AS-IS 未改，15 份 draft 无 freeze_base |
| E-G10 | PARTIAL | 已有完整候选提交和入口清单，待全量签认、另行批准冻结、核验冻结提交及授权启动 5F |

### 完整冻结候选集合

以下 2 份合同与 13 份设计作为同一组审查。按候选提交的 Git blob 原始字节计算 SHA-256。共享安全前置、扩展条款与消费方一起核验。索引、ADR、计划和报告仅供引用，不纳入冻结文件。

| 文件 | 归属 | SHA-256 |
| --- | --- | --- |
| [behavior](../target/contracts/behavior-v1.md) | 共享行为、生命周期与准入快照 | `e63a8aedf1bd611ad4359b0fdc8f9cf6cfa88f1d58932e9ac371bfa45c82c13d` |
| [extensions](../target/contracts/extensions-v1.md) | 文件效果、集成和发行的补充条款 | `bdeaef4335df9464afae44155ad5b7d7bed42398de9fa4a45106551082844bf5` |
| [core](../target/architecture/core-v1.md) | E-01/02 领域、身份和依赖 | `d779bf4114b38e377414f09124057c1d57a17ddde0633eb4dfd27f004bc017eb` |
| [ports](../target/architecture/ports-v1.md) | E-03 端口、受信输入与只读投影 | `258663a8a656bd1199790f6dc977d852fd6af1161a588795c114faac77ce6f60` |
| [storage](../target/architecture/storage-v1.md) | E-04 私有存储、风险登记和根锚 | `ebe5b7309bd8d62e1bb0a392a8ab43fab8dc361219f714dd48d52b5a0dbaa391` |
| [execution](../target/architecture/execution-v1.md) | E-05 Owner 准入、限制提交及接管 | `0cdfab7fd9f99f5212eb6b67e579572f207e36662beb1a170dc1ab9a675da99f` |
| [operations](../target/architecture/operations-v1.md) | E-03/04/05 文件与进程实际消费点 | `a4b4e91afede5e5cd70f9325f72319463e061a462d74bd65b7a24294d97def31` |
| [lifecycle](../target/architecture/lifecycle-v1.md) | E-06 状态、退役和恢复 | `ccc6d410014cd8539cb1a87860240a8882d1e1399fcc4f5306e0d71d48743c18` |
| [activation](../target/architecture/activation-v1.md) | E-06 启动、组合与拒绝入口 | `085bebf6bdbec7a723fbed28f9cf67ca156305c6af66e26e882c88f7b039a828` |
| [capabilities](../target/architecture/capabilities-v1.md) | E-07 上下文、四值与认证规则 | `b693c5c15bcec1c10c57134acdb470b9f9eb25544f9f05d40e979f7943984145` |
| [operation-capabilities](../target/architecture/operation-capabilities-v1.md) | E-07 逐操作展开及失效 | `47cd1a92f3893f176068b7d4903c8145a6d97ff4dbcd2ce6735cbe26f6fb7705` |
| [hosts](../target/architecture/hosts-v1.md) | E-08 可信管理、确认与提示 | `9c3db159c9cd1a2a5797e5cbff92c8500b6e1bda695793fbfff5f7b7afe48daa` |
| [features](../target/architecture/features-v1.md) | E-09 本地业务和读取路由 | `e13ceb94674931e3fcc8cbfc9e8fa7a8f6a5bf9dcdf9abe2dcef51716c9649f7` |
| [integration](../target/architecture/integration-v1.md) | E-01–04/08/09 装配、分端与业务适配 | `f6a637e8994d351b77cdbe278d05ae1e299d5bc00566550a34401b950f5614a8` |
| [distribution](../target/architecture/distribution-v1.md) | E-10 双包、工程门禁和发布 | `3fcdd68a7c73547277d801ad77b0a2bcefa1764f641dbb061faa5b8722e53e6d` |

全组摘要 `d6d5b7848c8bef552b0d54e03c6380e2e566f1d8c15bc3b4d0cfbb92c946d65b`。ADR-0083、trace、scope、obligations 四件追踪输入摘要 `c0dfa24d085e6022e59c006a07d0a6624395ae9a592120b7b9ead98b56ac2024`。两组各自按仓库相对路径排序，将每件小写 SHA-256、两个空格、路径及 LF 拼接后再做 SHA-256。原签认基线和摘要均不替代正式冻结提交。

### 本地验证

候选提交前使用 pnpm 单次参数 `--config.verify-deps-before-run=false`。docs:check 283 份受检，108 份 legacy 跳过，零错误与警告，AGENTS 预算通过。docs:format:test 13/13、agents:test 24/24、resources:check 80 项、resources:gate -- --static、lint 和暂存差异检查通过。保留四项手动资源测量适用性警告及两项既有 require-yield 警告。提交后按 Git 对象核对 15 份文件与工作树一致。

## 限制与未验证项

维护者明确接受宿主完全撤走相关控制后，独立原生 Full 可能写入仍登记只读的目录。其他 Host 的有效保护继续，插件增权不得残留。已准入原操作与原进程、PTY 保留快照。该风险不豁免仍在控制范围内的受管动作。

未新增实验。生产工具、异常装配全矩阵、平台与介质、迁移、动态资源、双包及同提交 CI 为 NOT_RUN。保留 Native 按项实效、Enhanced 完整执行、两模式三态读写持久化和迁移。未将历史或静态结果用于支持声明。

## 后续事项

### Stage 5F Readiness

1. 请维护者对上述候选作全量设计验收。通过后另行批准冻结，按候选 SHA 和签认记录逐件核对正文及引用。任何实质差异先复判影响，再记录实际冻结提交。
2. 取得单独启动授权后，5F 以冻结版本、[原入口索引](./2026-12-12-stage-5e-readiness.md)、ADR-0057–0083 的有效修订链、21 项 Delta 和 25 项 VOR 为输入。逐条覆盖 77 产品 INV（64 RETAIN、12 AMEND、1 REPLACE）、6 工程 INV 和 86 项需求及验收 ID（12 PRD、29 FR、23 NFR、22 AC）。按 AR-07 完整展开 64 条 RETAIN。
3. 按 X01–13 的实际 Host、平台、版本、模式、后端与操作变体分别设计正反验收，优先保留异常撤除、真实工具拒绝及恢复、跨 Host 无残留和持久环境隔离。Stage 6 的实施与运行取证仍须另批。
