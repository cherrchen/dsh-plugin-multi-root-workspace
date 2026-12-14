---
schema: 1
id: plan-2026-12-14-stage-5f-feature-regression-acceptance
type: plan
status: active
lang: zh
date: 2026-12-14
acceptance: accepted
closure_report: report-2026-12-14-stage-5f-closeout
---

# Stage 5F-C 业务回归验收规格

## 目标与范围

本册拥有 Stage 5F-C（Feature Regression Acceptance）的验收设计：把 5F-C 名下的 105 条冻结义务映射到 90 条独立验收用例，并说明分组、展开、证据与判定规则。验收模型、字段语义与覆盖规则归 [Stage 5F 验收模型](./2026-12-14-stage-5f-acceptance-model.md)；逐用例定义只存在于 [5f-c-feature.json](../../../scripts/acceptance/cases/5f-c-feature.json)，本册不复述断言，避免第二个规范事实源。
覆盖域：Context（拓扑快照、指令注入/撤销/撤回、预算、Resume）、Skills（发现、命名空间、逐根/全局开关、调用重验）、LSP（仓库路由）、Files/Search/Preview（本地树接管、withheld 边界、远端浏览/搜索/下载/预览/行菜单/线协议）、Worktree（发现、候选、提示生命周期、显式登记、清理、线协议、默认关闭）、Auto Review（精确联合合同、只读上下文、reviewer 指令隔离、快照、回退、实现隔离）、OPS（默认关闭、版本范围、代次、正文前保守拒绝、原生围栏独立、观察者、关闭披露、延期范围）、SSH（总开关、连接与主机密钥、准入、复制/命令、Windows 两阶段、错误分类、凭据边界、远端 Files 四断言）。
结论：`node scripts/check-acceptance.mjs --shard 5F-C` 返回 OK；本分片覆盖 105/105 义务，其中 58/58 RETAIN INV 与 8/8 本分片分域 AC（AC-LOCAL-007、AC-REMOTE-001–007）均有展开用例，VOR-16、VOR-17 各有跨域回归用例。全部用例 `evidence.target_status` 为 `pending`，不产生运行取证、平台认证或 SUPPORTED 声明。

## 基线与非目标

入口基线 `053bfd5c504de7522084050d86a0f5a78b555d68`，目标冻结基线 `b8b6cc95108d5e6431540e040065c4886e457d2d`；输入为 [5E 冻结记录](../../reports/2026-12-14-stage-5e-freeze.md)、[5E 义务登记](./2026-12-12-stage-5e-obligations.md)、[5E 追踪矩阵](./2026-12-12-stage-5e-trace.md)与 [5E 范围清单](./2026-12-13-stage-5e-scope.md)，机器可读输入为 [model.json](../../../scripts/acceptance/model.json) 与 [obligations.json](../../../scripts/acceptance/obligations.json)。
非目标：不修改冻结目标正文、已接受 ADR、现行合同与需求正文；不修改生产源码与测试源码；不启动 Stage 6；不产出运行证据、平台矩阵或发布结论；不重写 5F-A 的追踪投影；不代写其他分片用例。本分片不声明任何组合已认证，`partial` 继承状态只记录基线参照，`verified` 也不升级为目标行为证据。

## 任务与依赖

### 用例组织与分组

分片固定为 `5F-C`，存储于 `scripts/acceptance/cases/5f-c-feature.json`；ID 前缀按域唯一分配：`ACC-CTX`、`ACC-FILES`、`ACC-REMOTE`、`ACC-WORKTREE`、`ACC-REVIEW`、`ACC-OPS`。用例 `shard` 均为 `5F-C`，前缀与分片登记一致，不跨分片复用 ID。

| 域 | group | 用例数 | 覆盖义务 | 用例编号段 |
| --- | --- | --- | --- | --- |
| Context / Skills / LSP | context、skills、lsp | 15 | CTX 10 INV、PRD-004/006/007、FR-LOCAL-007/008/010/011、VOR-16 | ACC-CTX-001–015 |
| Files / Search / Preview | files | 14 | FILES 11 INV、PRD-005、FR-LOCAL-009、FR-REMOTE-009/010/011 | ACC-FILES-001–014 |
| SSH 远端环境 | remote | 28 | REMOTE 12 INV、PRD-012、FR-REMOTE-001–013、NFR-REMOTE-001–007、AC-REMOTE-001–007、VOR-17 | ACC-REMOTE-001–028 |
| Worktree | worktree | 11 | WORKTREE 9 INV、PRD-009、FR-LOCAL-013 | ACC-WORKTREE-001–011 |
| Auto Review | review | 10 | REVIEW 8 INV、PRD-010、FR-LOCAL-014 | ACC-REVIEW-001–010 |
| OPS | ops | 12 | OPS 8 INV、PRD-011、FR-LOCAL-015、AC-005、AC-LOCAL-007 | ACC-OPS-001–012 |

用例按三类设计：66 条展开用例（58 条 RETAIN INV 各一条、8 条本分片分域 AC 各一条）、2 条跨域回归用例（VOR-16、VOR-17）、22 条业务与其他验收用例（含 AC-005；覆盖旅程、状态机、配置矩阵、错误分类与原有行为等价）。

### 展开规则与责任边界

每条 RETAIN INV 的展开用例同时给出：AS-IS 合同键（`contract-agent-context`、`contract-files-browsing`、`contract-remote-environments`、`contract-worktree`、`contract-auto-review`、`contract-ops-compatibility`）、目标合同键（`TGT-AGENT-CTX` 等）、真实存在的 `src/` 实现入口与 `tests/` 测试入口、`evidence.inherited` 状态、`applicability.platforms` 平台范围；满足门禁的 `expansion` 检查与模型第 4 节的证据要求。
分域 AC 展开按 5F-C owner 边界执行：AC-LOCAL-007 与 AC-REMOTE-001–007 由本分片展开；AC-LOCAL-001–006 与 AC-LOCAL-008 的 owner 是 5F-B、5F-D，本分片只引用其约束语义，不重复展开、不转移覆盖责任。若全量门禁在这些 ID 上报缺失，修复方为其 owner，不在本分片补写。
VOR-16 与 VOR-17 是跨域回归用例，验证按 incarnation 分派、换根丢弃旧帧、四个可选子系统独立失效与默认关闭；它们明确声明不替代逐条展开，避免用单条回归代表整组。
业务用例不引用 RETAIN INV 与分域 AC，因此不填 `inherited`；其断言聚焦展开用例未覆盖的旅程与状态组合，例如 ACC-CTX-011 的 cd 前后授权不变、ACC-FILES-012 的切根恢复、ACC-REMOTE-021–028 的开关状态机与预算边界、ACC-WORKTREE-010/011 的端到端与负路径、ACC-REVIEW-009/010 的启用回退与发布门、ACC-OPS-009/010 的正文前拒绝与设置矩阵。

### 证据合同与继承状态

`evidence.level` 分布：integration 62、e2e 14、unit 8、live 4、static 2；`evidence.scope` 为 shared-logic 86 与 per-platform 4（ACC-REMOTE-009、011、018、027 固定 win32）。每级按 `model.json` 的 `mandatoryByLevel` 填齐证据类；含 `deny` 断言的用例一律补 `negative-path`，且 `deny` 均写可观察的 `effect`（无写入、无 grant、无 marker、无 spawn、无回执、无传输帧），拒绝码或错误的可区分性写进断言。
`evidence.inherited` 只出现在 66 条展开用例：按现行合同验证映射取 `verified`（50 条）与 `partial`（16 条）。partial 覆盖依赖真实 SSH/SFTP 发布、宿主导航与保存对话框、真实 Windows/WSL 主机密钥与 known_hosts 布局、真实 Git 工作树、OPS 宿主/Worker 与 LSP 生产语言服务器的条目；Stage 6 必须补运行证据，不得用历史通过升级。全部用例不填 `targets`：认证目标矩阵与 `certification.json` 归 5F-D，本分片若引用未声明的 CT 会使门禁失败，因此该轴明确留在 5F-D。

### 依赖

依赖按序为：`obligations.json` 的 owner 字段决定本分片义务全集；`model.json` 的枚举、合同键、能力 active 集合与证据合同决定字段合法性；[check-acceptance.mjs](../../../scripts/check-acceptance.mjs) 的 `--shard 5F-C` 负责单分片自检，全量门禁另含 5F-A 追踪投影新鲜度与 5F-D 认证目标覆盖。本分片不在 `5f` 之外新增门禁参数，不修改分母，不新增能力。

## 验收与验证

判定单位为单条用例：前置条件固定组合、模式、Host、平台、后端、注入点与错误码；断言 `kind` 取 allow/deny/state/artifact/protocol/side-effect/absence/sequence，`expect` 写可判定的预期结果，不用“验证正确”“符合合同”等不可判定表述；否定路径必须能在观察点看到“没有发生”。
验收执行分阶段：58 条 INV 展开、7 条 AC-REMOTE 展开与业务用例在 `stage-6` 由生产实现与运行取证执行；ACC-REMOTE-014 与 ACC-REVIEW-002 是静态集合/合同检查，登记为 `static` + `5f`，只证明设计输入一致，不代替运行认证。
正向覆盖与负向覆盖成对设计：默认关闭、配置组合、状态转换、错误分类、清理与原有行为等价性各由不同用例承担，例如 ACC-REMOTE-001/013（默认不挂载）对 ACC-REMOTE-021（开关状态机）、ACC-FILES-003/005（双准入与失效二分）对 ACC-FILES-014（回退与行内错误）、ACC-WORKTREE-001（默认关闭）对 ACC-WORKTREE-010（登记旅程）、ACC-OPS-001（版本范围）对 ACC-OPS-003（正文前拒绝）。
需求追踪按 ID 落在用例的 `requirements` 字段，全部 45 条需求/AC 至少被一条本分片用例覆盖：PRD-004/006/007→ACC-CTX-001/008/009 与 ACC-CTX-011/013/014；PRD-005→ACC-FILES-002/012/013；FR-LOCAL-007/008→ACC-CTX-001/003–006/012；FR-LOCAL-009/010/011→ACC-FILES-002/012/013、ACC-CTX-008/009；PRD-009 与 FR-LOCAL-013→ACC-WORKTREE-001/010/011；PRD-010 与 FR-LOCAL-014→ACC-REVIEW-001/003/004/009/010；PRD-011 与 FR-LOCAL-015→ACC-OPS-001/009/010；PRD-012→ACC-REMOTE-001；FR-REMOTE-001–013、NFR-REMOTE-001–007 与 AC-REMOTE-001–007 分别落在 ACC-REMOTE-001–028 与 ACC-FILES-003/006/007/008；AC-005→ACC-OPS-011；AC-LOCAL-007→ACC-OPS-012。
自检结果：`node scripts/check-acceptance.mjs --shard 5F-C` 输出 `cases=90 covered=105` 并 `OK`；JSON 可被 `JSON.parse` 读取；本册与用例文件均通过 `node scripts/check-docs.mjs` 与 `node scripts/check-docs-format.mjs`。追踪投影由 5F-A 用 `--write-trace` 生成，本分片不写投影表体。

## 风险与回滚

继承 `partial` 的 16 条展开用例是本分片最大证据风险：真实 SSH、Windows/WSL、真实 Git 工作树、OPS 宿主/Worker 与生产 LSP 服务器若未在 Stage 6 覆盖，只能保持 `partial`，不得回填 `verified` 或由单平台外推。静态的 ACC-REMOTE-014 与 ACC-REVIEW-002 只证明集合关系与映射，不代表工具在真实宿主缺席或挂载。
跨分片依赖是第二风险：全量门禁依赖 5F-B/5F-D 的 7 条分域 AC 展开与 `certification.json`，以及 5F-A 的追踪投影；这些缺失会使全量门禁失败，但不应通过在本分片改写其他 owner 的用例或修改门禁来消除。若冻结输入与门禁规则冲突，最小修改建议交 Lead 裁决，不改 `model.json`、`obligations.json` 与门禁脚本。
回滚：删除本册与 `5f-c-feature.json` 即回到 5F-C 未登记状态，不影响现行合同、测试与发布流程；已冻结目标与 ADR 正文保持只读。

## 文档影响

新增本计划与机器可读用例文件；不修改 `docs/target/`、`docs/decisions/`、`docs/contracts/`、`docs/requirements/` 与生产/测试源码。追踪投影 `2026-12-14-stage-5f-trace.md` 与 `2026-12-14-stage-5f-trace-requirements.md` 由 5F-A 生成，本分片不手改。文档门禁以 `node scripts/check-docs.mjs` 与 `node scripts/check-docs-format.mjs` 为准。

## 收尾

5F-C 的验收设计完成：90 条用例覆盖 105/105 义务，58 条 RETAIN INV 与 8 条本分片分域 AC 全部展开，VOR-16/17 有独立回归，默认关闭、配置、状态、错误、清理与等价性均有成对正负用例。未取得任何运行证据或平台认证；Stage 6 启动前，本册结论只到“可判定、可执行、可复核”的设计就绪，不构成发布或支持声明。全量追踪与跨分片覆盖见[验收报告](../../reports/2026-12-14-stage-5f-acceptance.md)。
