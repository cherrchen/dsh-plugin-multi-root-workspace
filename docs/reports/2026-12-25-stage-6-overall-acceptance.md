---
schema: 1
id: report-2026-12-25-stage-6-overall-acceptance
type: report
status: recorded
lang: zh
date: 2026-12-25
baseline: c466333ba9d0692c03c98514f0698b03f9bee1a7
result: blocked
---

# Stage 6 整体验收与关闭审计

## 范围与结论

**整体关闭受阻（BLOCKED）。** [实施计划](../plans/active/2026-12-14-stage-6-implementation-plan.md)的七个子阶段均有签认，架构包、迁移登记和限定候选认证可追溯。按[独立运行记录规则](../plans/active/2026-12-14-stage-5f-acceptance-model.md#stage-6-独立运行记录)，本次可见的产品登记没有一条已复核运行，无法签认端到端行为。保留各阶段原判、冻结目标和整体 pending。兼容迁移、正式发布分别判断。

## 验证环境

macOS arm64、Node 24.22.3、pnpm 11.25.0。审计 develop 的上述提交，另在隔离检出复算受测候选。GitHub CLI 确认[运行 51635291883](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51635291883)成功且 head 为 `3106e51af72ade97fe92b66d70d39627fcd36181`。按审计提交查询未返回运行。两提交间 packages 与 src 无差异，验收脚本、登记、测试和文档有变，不能转签。

## 结果与证据

### 冻结基线与迁移

- 逐文件重算[冻结清单](./2026-12-14-stage-5e-freeze.md)的 SHA-256，15/15 一致。从 `b8b6cc95` 至审计基线，目标目录只改索引，决策目录无差异。ADR-0057–0083 中 25 项 accepted，0078、0080 保留 superseded。
- [阶段登记](../../scripts/acceptance/stage-6.json)的 7 个签认提交均为 HEAD 祖先。按阶段统计到期共享断言 137 条、运行义务 33 项，计数只说明登记规模。[入口追踪](../../scripts/acceptance/entry-migration.json)共 1,218 条，保留 674、迁移 544，另新增 29，pending 为零。S6-1 至 S6-6 的迁移/新增分别为 0/4、96/6、118/4、114/6、175/8、41/1。
- 对比 5F 签认 `eb2e1c8b`，义务与认证目标文件未变。模型增加基线追踪和架构轴等信息。用例差异限于 `7dbbb073` 为 ACC-PLAT-017 增加两个精确排除，Windows Desktop、TUI 目标未声明 SSH 后端，不能据此证明 B/C。保留 Web、CLI 责任。
- `acceptance:check` 通过，228/228 义务有静态映射，覆盖 21 Delta、77 INV、86 需求与 AC、6 工程项、25 VOR、13 入口。VOR 与入口交叉引用，不累加为新分母。

### 15 份目标的实现落点与跨阶段交接

按[合同](../target/contracts/README.md)与[架构清单](../target/architecture/README.md)对照源码、测试入口和阶段记录。下表区分已找到的实现与仍需在同一候选证明的行为。编号对应 [VOR 登记](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)。

| 冻结目标（省略 -v1） | 实现与阶段证据 | 待闭合的运行链 |
| --- | --- | --- |
| behavior、extensions、core、ports | [领域与应用](./2026-12-15-stage-6-remediation.md)的 domain 身份、几何、访问与 application 端口、用例、视图 | 04、05、18。不同 WorkspaceKey 同物理根隔离，路径替换与重挂载后重新判定，逐根逐工具效果 |
| storage、operations | [Authority](./2026-12-19-stage-6-authority-closure.md) 的 owner、follower、queue、migration、rollback 及 adapters 的 SQLite、IPC | 02、11、12、14、15、21。异构 Host、跨 Store 拒绝、事务崩溃与创建期保护、严格对端认证、旧版本迁移回滚 |
| execution、operation-capabilities | [执行适配](./2026-12-19-stage-6-execution-adapter-closure.md)的 native、enhanced、runtime 与 Windows runner | 01、03、06、07、23。组合异常、撤权、在途调用及原生边界，保留原报告的硬链接、低完整性、时序与锁限制 |
| activation、lifecycle、integration | [装配](./2026-12-20-stage-6-lifecycle-closure.md)中 distribution/bootstrap 连接 Authority、运行绑定、执行 Provider 和 Host，launcher 处理启动 | 20、22、24。健康降级、旧引用失效、冷恢复、模式切换与卸载重装不得复活旧授权 |
| features | [业务与远端](./2026-12-21-stage-6-features-remote-closure.md)的 files、context、worktrees、review、ops、remote 与 Git、SSH Adapter | 16、17。Files、预览、搜索、指令、Skills、LSP 与工作树、复审、OPS、SSH 全量保留行为，含撤销和负路径 |
| hosts、distribution、capabilities | [制品与认证](./2026-12-25-stage-6-distribution-certification-closure.md)的 Web、Desktop、TUI、命令入口、双包与能力六关 | 08、09、10、13、19、25。逐宿主交互和清理、制品来源、覆盖率非回退、生产隔离与注册表证据关联 |

[入口对照](../plans/active/2026-12-14-stage-5f-core-security-acceptance.md)还要求从 X01 异常撤防到 X02 Native 增量、X03–08 文件效果、X09 进程、X10–11 Agent PTY、X12–13 PTC 启动与复用，记录首拒点、在途撤权和实际副作用。阶段测试可定位实现，未见逐入口的独立产品复核记录。

### 候选认证与产品证据对账

按[复验步骤](./2026-12-25-stage-6-distribution-certification-recheck.md)使用本机留存的三平台归档在候选运行 `verify-s66-evidence.mjs --profile dsh-0.2.2-rc.5 --require-certified`。11/11 目标、215/215 槽位通过。汇总逐字节等于 CI 留存件（SHA-256 `cb274220382aa95034932d2ef2bf31bc3bfaa76ccc1d89eb649b36039f1d659b`），三分片各自的 scoped、alias 包均与候选一致。

逐一读取三个分片的 `certification/index.json`，按 caseId 去重并与五个用例文件连接。394 条 PASS 记录只涉及 38 个不同 ID，记录的 obligations 字段只出现 VOR-06/07/08/09/10/21。每条记录可证明的范围受制品、环境与断言限制。

| 5F 分组 | 设计用例 | rc.5 归档出现的不同 ID | 独立登记已覆盖 |
| --- | ---: | ---: | ---: |
| A 治理 | 12 | 0 | 0 |
| B 核心与安全 | 109 | 0 | 0 |
| C 业务 | 90 | 0 | 0 |
| D Host 与平台 | 43 | 38 | 0 |
| E 工程 | 33 | 0 | 0 |
| 合计 | 287 | 38 | 0 |

249 个 ID 未出现在这批归档中。D 组缺 ACC-HOST-012、025 与 ACC-PLAT-013、014、015，分别涉及 Linux Desktop、开发版本、能力判定、兼容白名单和混装退化。不能据此推断其他测试从未执行。反向抽查 ACC-PLAT-017 的 16 条记录（CLI 14、Web 2），可见后端读取探针与拒绝观察，仍需逐项关联部署未 ACK、切换 CAS、旧代永久退役等断言。

`acceptance:matrix` 给出 19 目标、6,150 项展开，含跨轴适用性信息，不能直接当作必跑次数。`acceptance:evidence` 的本地登记 runs=0、accepted=0、covered=0/287。该[汇总实现](../../scripts/lib/acceptance-evidence.mjs)固定输出 NOT_RUN 和 certification=false，命令成功只说明登记校验通过。应检查实际记录、组合和复核状态。登记保存在 Git 忽略目录，当前缺证不能排除另有外部归档。

### 本地复验

- 通过 `pnpm acceptance:check`、`acceptance:test`（100/100）、`acceptance:evidence`、`acceptance:migration`、`acceptance:matrix`、`imports:check`、`workspace:check`、`coverage:check`、`resources:check`、`lint` 和 `typecheck`。导入图扫描 427 个源文件。资源检查保留 4 条手动测量警告，lint 保留 2 条 require-yield 警告。
- 首次隔离检查拒绝旧制品。按当前提交执行 `workspace:build`、`build:artifacts` 后，`check:artifact-parity`、`check:production-isolation`、`smoke:packed:dual`、`smoke:packed:dual:behavior` 和 `verify:packed:lifecycle` 均通过，生命周期扫描 48 项、残留 0。
- 沙箱内首次构建、类型检查与阶段测试遇到进程清理 EPERM 或端点绑定失败。在沙箱外复跑通过。`pnpm acceptance:stage-exit --stage S6-6` 共享断言 3/3，运行义务 5/5，测试 8/8。

## 限制与未验证项

本次为结构、证据与关键调用链审计，未逐条重跑所有行为。未运行 full 19/559、完整覆盖率、全套浏览器、三平台新 CI 或发布流程。rc.5 不含 Linux Desktop，完整版本矩阵属于后续兼容与发布边界。main 增量见[分支登记](../plans/active/2026-12-14-stage-6-implementation-plan.md#delta-register)，不转用 main 的验证结果。

## 后续事项

1. **P0，验收负责人**。固定整体候选和适用组合，收集外部独立登记与原始证据。对 38 个 ID 核验断言、身份、摘要和重试链，对其余 249 个逐项查找来源或补跑。分别处理静态、共享逻辑与真实运行，不能批量转记 PASS。
2. **P0，各域与平台负责人**。按上表复核 25 VOR 和 X01–13，补齐必需负路径、副作用、回滚与跨 Host 记录。按组合列明通过、失败、未运行及有裁决的排除项，保留历史失败。必需缺口清零后再判整体关闭及目标转历史。
3. **P1，工程与兼容负责人**。独立维护整体对账，保留阶段退出原语义。修正 [IPC 入口注释](../../packages/adapters/src/ipc.ts)中 Windows 不可用的过时说明，实际已有[命名管道分支](../../packages/adapters/src/ipc/transport.ts)。逐项处理分支增量，发布前在最终候选重做有效支持范围与同提交 CI。
