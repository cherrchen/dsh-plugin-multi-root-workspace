---
schema: 1
id: review-2026-12-14-stage-5f-verification-recheck
type: review
status: recorded
lang: zh
date: 2026-12-14
baseline: 053bfd5c504de7522084050d86a0f5a78b555d68
result: pass-with-limitations
---

# Stage 5F 复核意见 F-01–F-08 整改独立复核

## 范围与结论

本文件独立复核 [Stage 5F 独立复核意见](./2026-12-14-stage-5f-verification-review.md)（首轮结论 PASS WITH LIMITATIONS，F-01–F-08）的整改结果。Reviewer 不隶属 5F-A–5F-E 任一工作包，复核基线 `053bfd5c504de7522084050d86a0f5a78b555d68`，冻结目标基线 `b8b6cc95108d5e6431540e040065c4886e457d2d`。复核范围：F-01–F-08 逐项、[5F-E 分册](../plans/active/2026-12-14-stage-5f-engineering-gates.md)的陈旧结论、[验收模型](../plans/active/2026-12-14-stage-5f-acceptance-model.md)的 inherited 口径、[5F 报告](../reports/2026-12-14-stage-5f-acceptance.md)的编号与计数、[追踪投影](../plans/active/2026-12-14-stage-5f-trace.md)残留标记、[model.json](../../scripts/acceptance/model.json) 的 `$schema`、[Stage 6 计划](../plans/active/2026-12-14-stage-6-implementation-plan.md)的 VOR-04、全部改动文件的末尾换行、双语索引 `source_sha256`，以及新增的 frozen-projection 门禁。Reviewer 全程只读：仅新增本文件，未修改任何交付物，未执行 commit / push / tag / release。

方法：不依赖整改自述。逐条读文件并用独立脚本重算：从 [冻结 5E 追踪矩阵](../plans/active/2026-12-12-stage-5e-trace.md)重新解析 21 Delta / 77 产品 INV / 86 需求 / 6 工程 INV 共 190 条目标映射并与登记逐 ID 比对；以内存副本复制登记并注入漂移，验证 [check-acceptance.mjs](../../scripts/check-acceptance.mjs#L228) 的 frozen-projection 检查真实拒绝；独立重建两份追踪投影表体并与文档逐字比对；按字节统计全部分母、证据分布、planned 与 inherited 计数、文件末尾换行与 SHA-256。全部要求命令在仓库根目录、Node v24.22.3 下实际执行。

**结论：PASS WITH LIMITATIONS。** 0 项阻塞级发现。F-01–F-08 中 6 项 FIXED（F-01、F-02、F-03、F-05、F-06、F-07），2 项 PARTIAL（F-04、F-08）；另发现 2 项新增低严重度问题（N-01、N-02）。全部指定门禁实测通过，冻结输入零改动，15 份冻结目标与冻结提交逐字节一致，分母与证据分布相对首轮零变化，12 条目标合同重对齐与冻结 5E 投影逐条一致且新增门禁能拒绝漂移，未引入合同漂移、证据升级或新的规范性第二事实源。未升级为 PASS 的唯一原因：F-04 的 planned 计数整改后仍写 25/25（并集 31），实测为 24/25（并集 30）；F-08 的 12 份文件中 [tests/check-acceptance.test.mjs](../../tests/check-acceptance.test.mjs) 仍缺末尾换行；另有主计划与报告两处 inherited 口径未随模型修正同步。上述均为低严重度陈述/卫生问题，不改变分母、断言、证据层级或 Stage 6 可执行性。

通过项摘要：`node scripts/check-acceptance.mjs` 输出 `cases=287 obligations=228 covered=228` 与 `OK`；`node --test tests/check-acceptance.test.mjs` 为 14 pass / 0 fail；`check-docs` 0 error / 0 warning；`check-docs-format` 296 份通过（108 legacy 跳过；本文件加入后复跑为 297 份）；`check-agents` 预算通过；`check-engineering-registry` 82 tasks / 0 error / 4 项既有 warning；`npx oxlint` 0 error（保留 2 项既有 `require-yield` warning）；`git diff --check` 无输出。

## 发现

0 项阻塞级发现；F-01–F-08 逐项结论如下，严重度沿用首轮定级。

| 发现 | 级别 | 本轮结论 | 核验要点 |
| --- | --- | --- | --- |
| F-01 5F-E 分册残留“等待裁决 / 仅余 14 个 error” | 中 | FIXED | 第 83、89–90、101 行已改为冲突已修复且 `--shard 5F-E` 为 `covered=15` + `OK`；实跑一致 |
| F-02 12 条义务目标合同与冻结 5E 投影不一致 | 中 | FIXED | 190/190 映射与冻结投影一致；新增 frozen-projection 检查拒绝 12/12 旧值；投影新鲜 |
| F-03 验收模型 inherited 口径冲突 | 中 | FIXED | 模型 §3、§5 已含 6 条工程 INV；门禁与实测一致（另见 N-01 残留） |
| F-04 报告编号、planned 计数、ACC-GOV-005 悬空 planned | 低 | PARTIAL | G09/G10 与 ACC-GOV-005 已修；planned 计数仍为 25/25（并集 31），实测 24/25（并集 30） |
| F-05 追踪投影残留 LaTeX 行内标记 | 低 | FIXED | 第 176 行已为反引号 `pnpm acceptance:check`；新文档 LaTeX 命令零命中 |
| F-06 model.json 的 `$schema` 指向不存在文件 | 低 | FIXED | `$schema` 字段已删除；同目录无 schema 文件，引用不再悬空 |
| F-07 Stage 6 计划未显式映射 VOR-04 | 低 | FIXED | S6-2 退出条件第 34 行与串行边界第 47 行显式写入 VOR-04；展开简写后 25/25 VOR 均出现 |
| F-08 12 个文件缺少末尾换行 | 低 | PARTIAL | 11/12 已恢复单个 LF；`tests/check-acceptance.test.mjs` 末字节仍为 `)`（0x29），无末尾 LF |

### F-01（中）FIXED

[5F-E 分册](../plans/active/2026-12-14-stage-5f-engineering-gates.md#L83)第 83 行已改为“33 条用例……`--shard 5F-E` 复跑为 `covered=15` + `[acceptance] OK`”，第 89–90 行记录两处规则修复（工程 INV inherited 计入 `needsExpansion`、`axes.evidenceClasses` 含 `artifact`），第 101 行收尾同步为“两处不一致已由 Lead 修复，本分片与全量门禁复跑零 error”。实测 `node scripts/check-acceptance.mjs --shard 5F-E` 输出 `covered=15` 与 `OK`（exit 0），与分册陈述一致；全仓未再出现“仅余 14 个 error”或“等待 Lead 对两处冲突裁决”的陈述；其余相关字样仅见首轮复核引述或一般性风险条款。

### F-02（中）FIXED

登记已按冻结 5E 投影回填 12 条目标，新增的 `validateFrozenProjection` 在每次 `validateAcceptance` 时逐条比对 190 条映射。独立解析冻结追踪矩阵得到 190 条映射，与 [obligations.json](../../scripts/acceptance/obligations.json) 的 190 条 target 比对：缺失 0、不一致 0、多余 0。以内存副本逐条回填 12 条首轮记录的旧值，门禁全部报 `frozen-projection` 错误并打印 `target X != frozen Y`；正确登记基线 errors 为 0。重对齐用例的 `contracts` 均含新目标键、无未知合同键，两份追踪投影与独立重建结果逐字一致，门禁无 stale 错误。

### F-03（中）FIXED

[验收模型](../plans/active/2026-12-14-stage-5f-acceptance-model.md#L62)第 62 行已改为“仅 RETAIN INV、15 条分域 AC 与 6 条工程 INV 的展开用例填写”，第 76 行 §5 亦明确工程 INV 的 inherited 只作基线参照；门禁 `needsExpansion` 计入 `kind=eng`，6 条工程 INV 用例 inherited 为 partial×4 / verified×2，`target_status` 均为 pending，无证据升级。该口径未同步到主计划与验收报告（见 N-01）。

### F-04（低）PARTIAL

三项中两项已修：报告第 18 行由“5F-G09/G10”改为“5F-G01–G08 全部成立”；`ACC-GOV-005` 已删除指向已存在文件的 `planned_implementation`，改为 `implementation: scripts/acceptance/model.json` 与 `tests/check-acceptance.test.mjs`。但报告第 57 行仍写“25 条用例含 `planned_implementation`、25 条含 `planned_tests`（并集 31 条）”，第 89 行 F-04 处置仍写“planned 并集改为 31”；独立逐字段统计为 `planned_implementation` 24 条（5F-B 5、5F-D 11、5F-E 8）、`planned_tests` 25 条（5F-D 14、5F-E 11）、并集 30 条（5F-B 5、5F-D 14、5F-E 11）。删除 ACC-GOV-005 的 planned 字段后未回写计数，故为 PARTIAL。

### F-05（低）FIXED

[追踪投影](../plans/active/2026-12-14-stage-5f-trace.md#L176)第 176 行现为“`pnpm acceptance:check` 校验……”，反引号行内代码替代了原 `\texttt{}`。对两份追踪投影与全部 5F/Stage 6 文档检索 `\texttt`、`\emph`、`\textbf`、`\begin{` 零命中（仅首轮复核原文保留被审对象的引述）。

### F-06（低）FIXED

[model.json](../../scripts/acceptance/model.json)第 2 行现为 `"schema": 1`，全文无 `$schema` 键；目录内不存在 `model.schema.md`，原悬空引用已消除。JSON 可被门禁正常解析。

### F-07（低）FIXED

[Stage 6 计划](../plans/active/2026-12-14-stage-6-implementation-plan.md#L34)第 34 行 S6-2 退出条件写入 `VOR-04/11/12/14/15/18`，并写明“同物理根跨 WorkspaceKey 授权独立用例”；第 47 行串行边界明确 VOR-04 的 WorkspaceKey 隔离由 `domain` 键控判定与 `authority` 事务共同保证。按 `VOR-xx/yy` 简写展开后 25/25 项 VOR 均在计划中出现，无缺口。

### F-08（低）PARTIAL

除本文件外，29 个改动/新增文件中 28 个以单个 LF 结尾、无多 LF；首轮点名的 12 份中 11 份已修复（含 8 份既有文件）。[tests/check-acceptance.test.mjs](../../tests/check-acceptance.test.mjs) 仍以字节 `0x29`（`)`）结束，末行 `})` 后无换行；文件 5032 字节。`git diff --check` 与文档门禁均不覆盖未跟踪 `.mjs` 的 EOF，故未拦截。

### 新增发现

**N-01（低）主计划与验收报告的 inherited 口径未随模型修正同步。** [5F 主计划](../plans/active/2026-12-14-stage-5f-design.md#L88)第 88 行仍写“inherited 仅限 RETAIN/分域 AC”，[5F 报告](../reports/2026-12-14-stage-5f-acceptance.md#L55)第 55 行仍写“仅 RETAIN/分域 AC 填 inherited”。实测 85 条 inherited 用例 = 5F-B 11（verified 7 / partial 4）、5F-C 66（50/16）、5F-D 2（0/2）、5F-E 6（2/4），其中 5F-E 的 6 条为工程 INV 展开，故“仅 RETAIN/分域 AC”已与整改后的模型 §3/§5、门禁行为及登记事实不符。根因是 F-03 只改模型两处，未同步这两处派生陈述。

**N-02（低）门禁 expansion 错误提示未覆盖工程 INV。** [check-acceptance.mjs](../../scripts/check-acceptance.mjs#L332)第 332 行的提示文本为 “RETAIN invariant / domain acceptance criteria cases must record the inherited AS-IS evidence status”，但该分支同样适用于 6 条工程 INV 展开用例。仅提示文本不精确，不影响判定与拒绝行为；建议改为三类对象并列。

### 整改是否引入新问题

- **合同漂移：无。** `git diff 053bfd5c… -- docs/target docs/decisions docs/contracts docs/requirements` 为 0 行；15 份冻结目标与 `b8b6cc95` 逐字节一致且 SHA-256 与 [5E 冻结报告](../reports/2026-12-14-stage-5e-freeze.md#L38)清单逐一相等。12 条 target 变化是向冻结 5E 投影回填，不是对合同正文的修改。
- **分母变化：无。** 21 Delta、77 产品 INV（64/12/1）、6 工程 INV、86 需求与 AC（12/29/23/22，分域 AC 15）、25 VOR、X01–X13、15 目标、228 义务、287 用例均与首轮一致；门禁冻结常量未放宽。
- **证据升级：无。** 287 条 `target_status` 全部 pending；inherited 仍为 verified 59 / partial 26（85 条）；断言 1030 条、deny 390 条且 `effect` 全备；level/scope 分布与首轮逐项相同；无 SUPPORTED 或目标 verified 声明。
- **第二事实源：未新增规范性来源。** frozen-projection 检查在运行时从冻结 5E 追踪矩阵派生映射，登记与用例断言仍只在 JSON 维护，追踪投影由登记生成。代码内的 6 条工程 INV→TGT-ENG 为冻结文档散文的常量转写（见“限制”），不承担规范地位。

## 证据与复现

以下命令均在仓库根目录、Node v24.22.3 下实际执行（输出为原样摘录）。

| 命令 | 实际结果 |
| --- | --- |
| `node scripts/check-acceptance.mjs` | `shards=5 cases=287 obligations=228 covered=228`；`deltas=21 invariants=77 requirements=86 engineering=6 vor=25 x=13`；`OK`，exit 0 |
| `node --test tests/check-acceptance.test.mjs` | `tests 14` / `pass 14` / `fail 0`（含新增 frozen-projection 负例） |
| `node scripts/check-acceptance.mjs --shard 5F-A/5F-B/5F-C/5F-D/5F-E` | 分别 `covered=8/95/105/17/15`，五片均 `OK`、exit 0 |
| `node scripts/check-docs.mjs` | 全部检查 `[PASS]`，`0 errors, 0 warnings` |
| `node scripts/check-docs-format.mjs` | `Passed: 296 checked document(s) (108 legacy skipped)`（本文件加入前；加入后 297） |
| `node scripts/check-agents.mjs` | `10772/16384 bytes`、`71/180 effective lines`、`budget passed` |
| `node scripts/check-engineering-registry.mjs` | `82 tasks, 0 error(s), 4 warning(s)`（既有 manual measurement warning） |
| `npx oxlint` | `Found 2 warnings and 0 errors`（`src/client/files-tree/face.ts` 既有 `require-yield`，非本轮文件） |
| `git diff --check` | 无输出，exit 0 |

冻结投影与独立重算：

| 核验 | 结果 |
| --- | --- |
| 冻结 5E 映射独立解析 | 表体解析 190 条（21/77/86/6）与登记比对：缺失 0、不一致 0、多余 0；`readFrozenTargets()` 返回 190 |
| 12 条首轮错值回填复验 | 逐条注入内存副本，12/12 触发 `frozen-projection`；如 `AC-LOCAL-004: target TGT-LOCAL-AUTH != frozen TGT-IDENTITY` |
| 两份追踪投影新鲜度 | 以登记与覆盖独立重建表体，与文档内 `ACCEPTANCE-TRACE` 块逐字相等（9413 / 6298 字节） |
| 证据写入面 | 仅当 `--write-trace` 时写两份投影；本次全部复跑未触发写 |

12 条重对齐（与冻结投影逐条一致，位置为冻结 5E 追踪矩阵行号）：

| 义务 | 首轮登记 | 整改后 | 冻结来源 |
| --- | --- | --- | --- |
| NFR-007 | TGT-ENG | TGT-HOST | [第 210 行](../plans/active/2026-12-12-stage-5e-trace.md#L210) |
| NFR-LOCAL-008 | TGT-ENG | TGT-HOST | [第 242 行](../plans/active/2026-12-12-stage-5e-trace.md#L242) |
| AC-LOCAL-004 | TGT-LOCAL-AUTH | TGT-IDENTITY | [第 246 行](../plans/active/2026-12-12-stage-5e-trace.md#L246) |
| AC-LOCAL-005 | TGT-LOCAL-AUTH | TGT-AUTHORITY | [第 247 行](../plans/active/2026-12-12-stage-5e-trace.md#L247) |
| AC-LOCAL-006 | TGT-LOCAL-AUTH | TGT-DISTRIBUTION | [第 248 行](../plans/active/2026-12-12-stage-5e-trace.md#L248) |
| AC-LOCAL-007 | TGT-LOCAL-AUTH | TGT-HOST | [第 249 行](../plans/active/2026-12-12-stage-5e-trace.md#L249) |
| INV-ENGINEERING-RESOURCE-001–006 | TGT-DISTRIBUTION | TGT-ENG | [第 281 行](../plans/active/2026-12-12-stage-5e-trace.md#L281) |

抽查 9 条受影响用例的 `contracts`：ACC-ENG-019（TGT-ENG、TGT-HOST）、ACC-ENG-020（+TGT-LOCAL-AUTH）、ACC-ENG-021（+TGT-DISTRIBUTION）、ACC-CORE-015（INV-REG-002 + AC-LOCAL-004，含 TGT-IDENTITY）、ACC-CORE-022（AC-LOCAL-005，含 TGT-AUTHORITY）、ACC-CORE-060（AC-LOCAL-006，含 TGT-DISTRIBUTION）、ACC-OPS-012（AC-LOCAL-007，含 TGT-HOST）、ACC-ENG-007/008（工程 INV 含 TGT-ENG 与 AS-IS 合同）。全部合同键在 `model.json.contracts` 内，未知引用 0，用例引用但不属于任何义务 target 的 TGT 键 0。

冻结输入与改动面：

- `git diff --name-only 053bfd5c… -- docs/target docs/decisions docs/contracts docs/requirements` 输出 0 行；15 份冻结目标逐一与 `b8b6cc95` 的 blob 字节相等，且 15/15 SHA-256 等于 [5E 冻结报告](../reports/2026-12-14-stage-5e-freeze.md#L38)清单（如 behavior-v1 `ec6c6326…`、extensions-v1 `51135fcb…`、storage-v1 `6952bc85…`）。冻结提交到入口基线之间 `docs/target` 仅 6 个 README 索引文件变化（5E 关闭提交的导航更新，非冻结正文）。
- `HEAD` 为 `053bfd5c…`；除本文件外，`git status` 的 29 个改动/新增文件全部在首轮界定的交付范围内；`src/`、既有 `tests/*.spec.ts` 零改动；无未跟踪临时文件。
- 文件末尾换行：除本文件外，29 个改动/新增文件 28 个恰一个 LF；例外为 `tests/check-acceptance.test.mjs`（末字节 0x29）。
- 双语索引：`docs/plans/README.en.md` 声明 `source_sha256:24c622fb…75e7` 与中文 `docs/plans/README.md` 实测 SHA-256 相等；`docs/reports/README.en.md` 声明 `e9bcb7d7…aaf4` 与中文 `docs/reports/README.md` 相等；`check-docs-format` 通过。

按字节重算的登记事实（与首轮对照）：287 条用例（12/109/90/43/33）、228/228 owner 覆盖、断言 1030、deny 390、inherited 85（59 verified / 26 partial）、19 个认证目标被引用 138 次、VOR blocking 11/10/3/1、展开对象 85 均有实现/测试/inherited/平台。除本轮目标重对齐本身外，相对首轮的计数变化仅为 planned 字段计数：删除 ACC-GOV-005 的 `planned_implementation` 后由 25/25（并集 31）变为 24/25（并集 30）。

## 限制

- 本复核是设计阶段复核：Stage 6 未启动，287 条用例的真实执行、证据归档与状态回填均未发生，本文件不对任何目标行为、平台或制品作运行结论，也不构成 Stage 6 或发布授权。
- F-04、F-08 的残留与 N-01、N-02 均为低严重度陈述/注册表卫生问题；本文件不修改交付物，故这些残留只能由后续提交修正并在新一轮复核或报告中确认，不能把本文件当作已修复证据。
- frozen-projection 检查从工作区读取冻结 5E 追踪矩阵（非按提交或哈希锁定），且 6 条工程 INV 的 TGT-ENG 以常量转写而非解析散文；若该冻结文档被绕过治理改写，门禁会随工作区内容移动期望值。冻结完整性目前仍依赖流程、git 基线与人工复核，属既有边界而非本轮新增。
- 文档门禁不检查 Markdown 正文的计数/口径自洽，也不检查未跟踪 `.mjs` 的 EOF 换行，故 F-04、F-08 类问题只能由人工或后续门禁扩展发现。
- `acceptance:check` 只接入本地 `verify:all`，同提交 CI `gate` 未执行该门禁；平台/版本/制品矩阵为认证目标声明而非运行结果，Darwin/Linux/Windows、Desktop/TUI、SSH、packed 等均未在本机运行。
- 复核以静态检查、独立脚本重算与内存副本负例为限；未运行 Windows/Linux/TUI/Desktop/SSH/packed，也未对 287 条用例逐条人工判定，断言可判定性按结构与抽样核对。

## 处置与复核

**处置。** 本复核不修改任何交付物，仅新增本文件并将 task-6 置为完成。首轮 8 项发现中 6 项确认修复，2 项部分修复，另立 2 项新增低严重度问题；均无阻塞。整改的核心风险（目标合同与冻结 5E 投影的漂移）已由回填加门禁双重闭合，并经独立负例证明门禁有效。

**建议的收尾修正（不影响本次结论的有效性）。** （1）更新 [5F 报告](../reports/2026-12-14-stage-5f-acceptance.md#L57)第 57 行与第 89 行为实测口径“`planned_implementation` 24 条、`planned_tests` 25 条（并集 30 条）”，并同步第 55 行“仅 RETAIN/分域 AC 填 inherited”为“RETAIN、15 条分域 AC 与 6 条工程 INV”；（2）同步 [5F 主计划](../plans/active/2026-12-14-stage-5f-design.md#L88)第 88 行的 inherited 范围；（3）为 [tests/check-acceptance.test.mjs](../../tests/check-acceptance.test.mjs) 补单个末尾 LF；（4）可选修正 [check-acceptance.mjs](../../scripts/check-acceptance.mjs#L332)第 332 行提示文本。上述改动不改变分母、断言与 target_status，不需要新冻结版本。

**复核方法与预期复跑。** 修正后按原入口复跑：`node scripts/check-acceptance.mjs`（预期 `covered=228`、`OK`）、`node --test tests/check-acceptance.test.mjs`（预期 14/14）、`node scripts/check-docs.mjs`、`node scripts/check-docs-format.mjs`、`node scripts/check-agents.mjs`、`node scripts/check-engineering-registry.mjs`、`npx oxlint`、`git diff --check`；若登记或投影再变更，先 `node scripts/check-acceptance.mjs --write-trace` 重生成投影；继续用 `git diff --name-only 053bfd5c… -- docs/target docs/decisions docs/contracts docs/requirements` 确认冻结输入零改动。本文件为历史记录，后续修正应新增复核记录或按流程更新报告，不改写本文件。

**结论维持 PASS WITH LIMITATIONS**：不升为 PASS，因存在 2 项部分修复与 2 项新增低严重度不一致；不判 FAIL，因全部门禁通过、冻结输入与分母未变、证据未升级、F-02 的修正机制真实有效，剩余问题均为可低成本修复的陈述与文件卫生问题。Stage 6 启动与发布仍须维护者单独授权。
