---
schema: 1
id: review-2026-12-14-stage-5f-verification-review
type: review
status: recorded
lang: zh
date: 2026-12-14
baseline: 053bfd5c504de7522084050d86a0f5a78b555d68
result: pass-with-limitations
---

# Stage 5F 全量验证与验收设计独立复核

## 范围与结论

本复核为 Stage 5F 的独立验证，Reviewer 不隶属 5F-A–5F-E 任一工作包。范围：主计划与验收模型、两份追踪投影、5F-B/5F-C/5F-D/5F-E 四份分册、Stage 6 实施计划、Stage 5F 验收报告、`scripts/acceptance/` 机器可读登记（`model.json`、`obligations.json`、`certification.json`、五份 case 分片）、`scripts/check-acceptance.mjs` 与 `tests/check-acceptance.test.mjs`；输入为 Stage 5E 冻结与签认记录、5E 义务登记与追踪矩阵、5D 验证义务与合同增量登记、ADR-0057–0083 修订链与 15 份冻结目标。复核基线 `053bfd5c504de7522084050d86a0f5a78b555d68`，目标冻结基线 `b8b6cc95108d5e6431540e040065c4886e457d2d`。

方法：不依赖文档自述。逐条运行要求命令并记录实际输出；用 git 对比与 SHA-256 复核冻结输入与源码边界；用独立脚本从冻结的 5E 追踪矩阵、5D 验证义务登记与 5D 合同增量登记重新统计分母并与登记逐 ID 集合比对；按 owner、引用、展开、适用性、证据类别、认证目标重新计算覆盖；抽查 40 余条用例的断言可判定性与安全专项入口；核对文档门禁、索引与字节预算。Reviewer 全程只读，仅新增本文件，未修改任何交付物，未执行 commit / push / tag / release。

**结论：PASS WITH LIMITATIONS。** 0 项阻塞级发现；8 项非阻塞发现（3 项中、5 项低，见下）。全部指定门禁实际通过，冻结输入零改动，分母、owner 覆盖与 AR-07 展开经独立复核一致，无证据升级、无覆盖缩减、无冻结正文或 ADR 正文漂移。发现的非阻塞问题集中在四份分册/报告/登记的陈述一致性、12 个义务的目标合同映射与冻结 5E 投影不一致且无裁决记录、验收模型 §3 与 §5 的 `inherited` 口径冲突，以及少量文档与注册表卫生问题；均不需要重做设计，但应在维护者签认前修正或明确裁决。

通过项摘要：`acceptance:check`、`acceptance:test`、`docs:check`、`docs:format:check`、`agents:check`、`resources:check`、`oxlint`、`git diff --check` 全部通过（详见“证据与复现”）；15 份冻结目标与 5E 冻结报告 SHA-256 逐一相等；228/228 义务有 owner 分片用例；64 RETAIN INV、15 分域 AC、6 工程 INV 的展开对象 85/85 均有 AS-IS 合同、真实存在的实现与测试入口、inherited 状态与平台范围；287 条用例的 `target_status` 全部为 `pending`，1030 条断言中 390 条 `deny` 全部写明可观察 `effect`；19 个认证目标全部被用例引用。

## 发现

无阻塞级发现。以下 8 项非阻塞发现按严重度排序；均给出行号与命令证据，不重复“证据与复现”中的完整命令输出。

### F-01（中）5F-E 分册的验收、风险与收尾段落仍记录已修复的门禁冲突和 14 个 error

[5F-E 工程与制品门禁规格](../plans/active/2026-12-14-stage-5f-engineering-gates.md#L83) 第 83 行称“当前 `--shard 5F-E` 仅余 14 个 error，全部来自验收模型与门禁脚本自身的不一致”，第 89–90 行列两条“规则冲突”，第 101 行称“等待 Lead 对两处验收模型与门禁不一致的最小修复裁决”。这些陈述与当前仓库状态矛盾：`node scripts/check-acceptance.mjs --shard 5F-E` 实际输出 `covered=15` 与 `OK`（exit 0）；`scripts/acceptance/model.json` 的 `axes.evidenceClasses` 已含 `artifact`（第 154 行），`scripts/check-acceptance.mjs` 的 `needsExpansion` 已把工程 INV 计入（第 289–291、401–402 行），两处冲突均已由 Lead 修复。影响：维护者若按分册阅读会得到与 [5F 验收报告](../reports/2026-12-14-stage-5f-acceptance.md#L27) 相反的“未裁决/未通过”状态；这是本次唯一一处“文档陈述与实测相反”的实质不一致。判定为非阻塞：登记、门禁、报告与复查输出均正确，修正为文本更新，不改变分母、断言或设计。建议在维护者签认前更新该分册的“验收与验证”“风险与回滚”“收尾”三段，记录冲突已修复与当前 `OK` 输出。

### F-02（中）12 个义务的目标合同映射与冻结 5E 追踪矩阵不一致，且无裁决记录

以 [5E 追踪矩阵](../plans/active/2026-12-12-stage-5e-trace.md) 为冻结输入逐行比对 `scripts/acceptance/obligations.json` 的 `target` 字段：86 条需求中 80 条一致，6 条不一致；6 条工程 INV 全部不一致。具体如下（冻结列取 5E 追踪矩阵需求表，登记列取 `obligations.json` 对应行）：

| 义务 | 冻结 5E 追踪矩阵 | obligations.json | 证据位置 |
| --- | --- | --- | --- |
| NFR-007 | TGT-HOST | TGT-ENG | 5E 追踪矩阵第 210 行；`obligations.json` 第 128 行 |
| NFR-LOCAL-008 | TGT-HOST | TGT-ENG | 5E 追踪矩阵第 242 行；`obligations.json` 第 160 行 |
| AC-LOCAL-004 | TGT-IDENTITY | TGT-LOCAL-AUTH | 5E 追踪矩阵第 246 行；`obligations.json` 第 164 行 |
| AC-LOCAL-005 | TGT-AUTHORITY | TGT-LOCAL-AUTH | 5E 追踪矩阵第 247 行；`obligations.json` 第 165 行 |
| AC-LOCAL-006 | TGT-DISTRIBUTION | TGT-LOCAL-AUTH | 5E 追踪矩阵第 248 行；`obligations.json` 第 166 行 |
| AC-LOCAL-007 | TGT-HOST | TGT-LOCAL-AUTH | 5E 追踪矩阵第 249 行；`obligations.json` 第 167 行 |
| INV-ENGINEERING-RESOURCE-001–006 | TGT-ENG | TGT-DISTRIBUTION | 5E 追踪矩阵第 281 行称“全部接 TGT-ENG → distribution”；`obligations.json` 第 104–109 行；5D 合同增量登记第 191 行 CD-A08 目标为 TGT-ENG |

附带观察：AC-LOCAL-005/006/007 的展开用例 contracts 同时列了冻结目标与 TGT-LOCAL-AUTH，AC-LOCAL-004 只列 TGT-ROOT-REGISTRY 与 TGT-LOCAL-AUTH，NFR-007/NFR-LOCAL-008 用例只列 TGT-ENG，未引用冻结目标 TGT-HOST。影响：`check-acceptance.mjs` 只校验目标键“存在且被 case 引用”，不校验与冻结投影一致，因此该差异不会使门禁失败；但这属于未裁决的追踪映射差异，使 [5F 追踪投影](../plans/active/2026-12-14-stage-5f-trace.md) 无法体现 5E 的原始主责连接。判定为非阻塞：冻结正文、分母、覆盖、证据与 `target_status` 均未受影响，部分差异（如 NFR-007 的最小侵入语义更接近 TGT-ENG）可能是对 5E 粗分类的有意修正。建议二选一：按冻结 5E 映射回填并重生成投影，或在验收模型/验收报告中记录最小 ALIGN 理由；无论哪种，都应让门禁能发现同类偏差。

### F-03（中）验收模型 §3 的 inherited 适用范围与 §5、5F-G03 及门禁实现冲突

[验收模型](../plans/active/2026-12-14-stage-5f-acceptance-model.md#L62) 第 62 行规定 `evidence.inherited` 仅 RETAIN INV 与 15 条分域 AC 的展开用例填写；同文第 76 行（§5）又要求 6 条工程 INV 的展开用例同时给出“继承证据状态”，[主计划](../plans/active/2026-12-14-stage-5f-design.md#L77) 5F-G03 也把 6 工程 INV 纳入展开，`check-acceptance.mjs` 第 287–292 行已把 `eng` 计入 `needsExpansion`。[5F-E 分册](../plans/active/2026-12-14-stage-5f-engineering-gates.md#L89) 第 89 行记录的“规则冲突一”正是这一处：代码已按 §5/5F-G03 修复并允许工程 INV 记录 inherited，但模型 §3 的文本没有同步更新。实测 6 条工程展开用例 inherited 为 partial×4、verified×2，均只作 AS-IS 合同基线参照，`target_status` 仍为 `pending`，不构成证据升级。影响：规则文本自相矛盾，后续 Stage 6 或复查可能据此误拒/误放。判定为非阻塞，建议把模型 §3 改写为“RETAIN INV、15 条分域 AC 与 6 条工程 INV 的展开用例”，或明确记录工程 INV 为经裁决的扩展。

### F-04（低）验收报告存在三处编号与计数口径不一致

（1）[5F 验收报告](../reports/2026-12-14-stage-5f-acceptance.md#L18) 第 18 行写“5F-G09/G10 为维护者审查动作”，但 5F 主计划的验收门禁只有 5F-G01–G08（主计划第 75–82 行），全仓无 5F-G09/G10 定义，属悬空编号。（2）报告第 56 行写“仅 25 条用例使用 `planned_implementation`/`planned_tests`”；逐字段统计确为 `planned_implementation` 25 条、`planned_tests` 25 条，但按“使用任一 planned 字段”的并集为 31 条（5F-A 1、5F-B 5、5F-D 14、5F-E 11），表述不精确。（3）`ACC-GOV-005` 的 `planned_implementation` 指向已存在的 `scripts/acceptance/certification.json`，与模型“planned 字段只登记 Stage 6 才创建的文件”的语义不符。均为低严重度陈述/登记口径问题，不影响门禁与覆盖；建议在报告中改为精确口径并清理该 planned 字段。

### F-05（低）追踪投影残留 LaTeX 行内标记

[5F 追踪投影](../plans/active/2026-12-14-stage-5f-trace.md#L176) 第 176 行正文写作 `\texttt{pnpm acceptance:check}`，既不是 Markdown 行内代码，也会在渲染时原样显示反斜杠文本；应为反引号包裹的 `pnpm acceptance:check`。`docs:check` 与 `docs:format:check` 不检查行内标记，故未拦截。建议修正；不影响投影新鲜度门禁。

### F-06（低）model.json 的 $schema 指向不存在的文件

`scripts/acceptance/model.json` 第 2 行声明 `"$schema": "./model.schema.md"`，但 `scripts/acceptance/` 下只有 `cases/`、`certification.json`、`model.json`、`obligations.json`，不存在 `model.schema.md`，该引用悬空。建议删除该键或在同一目录补 schema 文档；两种做法均不影响门禁。

### F-07（低）Stage 6 计划未显式映射 VOR-04

[Stage 6 实施计划](../plans/active/2026-12-14-stage-6-implementation-plan.md#L30) 的阶段退出条件与测试设施覆盖 24/25 项 VOR（VOR-01/02/03 与 VOR-05–25 均出现，含简写列表）与全部 X01–X13；唯 VOR-04（WorkspaceKey 与跨 Workspace 授权独立、两 Host 交叉写/撤销/降权）在全文未出现。影响有限（S6-1 的 domain Key 与 S6-2 的存储/授权语义隐含覆盖），但 5F 报告“每项 VOR 的 5F 验收入口……在登记与分册中可查”的 Stage 6 承接在计划正文中无法逐项核对。建议在 S6-1/S6-2 退出条件补 VOR-04 及对应 case 引用。

### F-08（低）12 个文件缺少末尾换行，且门禁未拦截

以下文件末字节不是换行：`docs/development/verification-gates.md`、`docs/plans/README.md`、`docs/plans/README.en.md`、`docs/reports/README.md`、`docs/reports/README.en.md`、`package.json`、`scripts/engineering/task-registry.json`、`scripts/verify-all.mjs`、`docs/plans/active/2026-12-14-stage-6-implementation-plan.md`、`docs/reports/2026-12-14-stage-5f-acceptance.md`、`scripts/check-acceptance.mjs`、`tests/check-acceptance.test.mjs`。其中前 8 个是既有文件，基线版本以 LF 结尾，本轮回退为无换行（git diff 显示 “\ No newline at end of file”）；`git diff --check` 不检查 EOF 换行，故本次要求运行的命令实际通过。判定为非阻塞的文件卫生问题；建议恢复末尾换行并让后续门禁显式检查。

## 证据与复现

以下命令均在仓库根目录、Node v24.22.3 下实际执行，输出为原样摘录。

| 命令 | 实际结果 |
| --- | --- |
| `node scripts/check-acceptance.mjs` | `shards=5 cases=287 obligations=228 covered=228`；`deltas=21 invariants=77 requirements=86 engineering=6 vor=25 x=13`；`OK`，exit 0 |
| `node --test tests/check-acceptance.test.mjs` | `tests 13` / `pass 13` / `fail 0` |
| `node scripts/check-acceptance.mjs --shard 5F-A/5F-B/5F-C/5F-D/5F-E` | 分别 `covered=8/95/105/17/15`，五片均 `OK`、exit 0 |
| `node scripts/check-docs.mjs` | 全部检查 `[PASS]`，`0 errors, 0 warnings` |
| `node scripts/check-docs-format.mjs` | `Passed: 296 checked document(s) (108 legacy skipped)` |
| `node scripts/check-agents.mjs` | `10772/16384 bytes`、`71/180 effective lines`、`budget passed` |
| `node scripts/check-engineering-registry.mjs` | `82 tasks, 0 error(s), 4 warning(s)`（4 项为既有 manual measurement warning） |
| `npx oxlint` | `Found 2 warnings and 0 errors`（均为 `src/client/files-tree/face.ts` 既有 `require-yield`，该文件不在本轮改动内） |
| `git diff --check` | 无输出，exit 0 |

冻结输入与源码边界：

- `git diff --name-only 053bfd5c504de7522084050d86a0f5a78b555d68 -- docs/target docs/decisions docs/contracts docs/requirements` 输出 0 行；15 份冻结目标与 `b8b6cc95108d5e6431540e040065c4886e457d2d` 逐字节 `cmp` 结果为 `checked=15 mismatched=0`，且 15 个 SHA-256 与 [5E 冻结报告](../reports/2026-12-14-stage-5e-freeze.md#L38) 的冻结清单逐一相等（例如 behavior-v1 `ec6c6326…`、extensions-v1 `51135fcb…`、storage-v1 `6952bc85…`）。ADR-0057–0083 共 27 份文件存在，0081/0082/0083 为 accepted，0078/0080 为 superseded，与 5E 冻结记录一致。
- `git status --porcelain` 仅显示预期改动：8 个既有文件（plans/reports 的 README 中英文件、`docs/development/verification-gates.md` 与 `package.json`、`scripts/engineering/task-registry.json`、`scripts/verify-all.mjs` 三个门禁接线文件）与新增的 5F 交付物；`src/` 与既有 `tests/*.spec.ts` 零改动，唯一新增测试为 `tests/check-acceptance.test.mjs`。
- 独立重算的分母（与冻结 5E 追踪矩阵、5D 验证义务登记、5D 合同增量登记逐 ID 集合比对，全部零缺失/零多余）：Delta 21（`CD-A01–A12`、`CD-AM-01–08`、`CD-RP-01`，21 条 target 与 5D 增量登记逐条一致）；产品 INV 77（LOCAL 11、REG 8、CTX 10、FILES 11、REMOTE 12、WORKTREE 9、REVIEW 8、OPS 8；处置 64 RETAIN/12 AMEND/1 REPLACE，77 条处置与 Delta 反向映射逐条一致）；工程 INV 6；需求与 AC 86（PRD 12、FR 29、NFR 23、AC 22，其中 AC-LOCAL 8 + AC-REMOTE 7 = 15 条分域 AC）；VOR 25（架构 11、发布 10、平台 3、常规 1，与 5D 登记逐条一致）；X 13；15 份冻结目标。

覆盖、展开与证据纪律（独立脚本统计）：

- 287 条用例（5F-A 12、5F-B 109、5F-C 90、5F-D 43、5F-E 33），ID 全局唯一、前缀/分片/文件一致、必填字段与前置条件/断言非空；owner 覆盖 228/228，零未覆盖、零“仅跨分片覆盖”、零无引用用例（governance 用例也各有义务引用）。
- 展开对象 85（64 RETAIN INV + 15 分域 AC + 6 工程 INV）全部有展开用例：实现/测试入口全部指向当前仓库真实文件（`evidence.implementation/tests` 缺失路径 0），inherited 状态与平台范围齐备；85 个展开对象中仅 ACC-CORE-015 同时承载 INV-REG-002 与 AC-LOCAL-004，与 5F-B 分册“11 条用例承载 12 个展开单元”一致。
- 断言 1030 条，其中 `deny` 390 条且 100% 带可观察 `effect`；1028 个不同断言文本（仅 2 条重复），前置条件文本 516 个且零重复，抽查 40 余条未发现模板复制或不可判定表述。
- 证据层级 integration 167、e2e 50、unit 19、static 12、ci 12、live 12、packed 8、manual 7；scope shared-logic 232、per-platform 29、per-host 14、per-mode 8、per-artifact 4；所有 per-* 用例对应轴恰一值。inherited 仅出现在 85 条展开用例（verified 59、partial 26），其余 202 条无 inherited；全部 287 条 `target_status=pending`，无 SUPPORTED 或目标 verified 声明。
- 认证矩阵 19 个 `CT-*` 目标全部被 5F-D 用例引用（共 138 次，均值 7.3）；轴取值覆盖 4 Host、3 平台、4 精确版本、3 制品、12 后端；14 个目标为 Native+Enhanced、5 个 CLI 目标仅 Native（与 5F-D 分册第 59 行对 ADR-0063 第 7 项的限定一致）；TUI 三平台目标与全业务/全配置用例（ACC-HOST-007/008/009/017/021/023）保留；未列入组合的 UNVERIFIED 禁止推断规则在 5F-D 分册第 91 行与用例断言中均有明文。

安全专项抽查（要求的安全责任均有可判定入口）：X01 由 ACC-EXEC-033、ACC-LIFE-010 覆盖（异常撤除、直调/旧引用拒绝、显式冷恢复、EXP-03B 不升级）；X02 由 ACC-EXEC-034（Native 单次增量、rc.5 分版限定、不登记 Session 写根）；X13 由 ACC-EXEC-024/025 覆盖（持久复用启动上界、私有对象隔离、release/state-lost、静态限制保留）；旧权限隔离与无残留增权见 ACC-EXEC-062（旧绑定/复制策略/代理新调用无写入、无 spawn、无 admit）与 ACC-EXEC-035–037（一次 mutation 一次准入、父级限制求交、一次性审批精确范围）；跨 Host 不取交集见 ACC-LIFE-020；结果未知不重放见 ACC-EXEC-030/031；显式冷恢复见 ACC-LIFE-034 与 ACC-EXEC-033。历史反例与限制（EXP-03B FAIL、SG-03 状态虚报、V3 旧策略反例、X13 静态、TUI `SOURCE_MAPPING_UNVERIFIED`、NOT_RUN）在 5F 报告与用例断言中原样保留。

文档治理：`docs/plans/README.md` 与 `docs/reports/README.md` 已索引全部 5F/Stage 6 交付；两份 `.en.md` 的 `source_sha256` 与中文源文件实测 SHA-256 相等（plans `5014e6e2…`、reports `484777f2…`）；`check-docs` 的 Markdown 链接、语言对、绝对路径、计划生命周期、ADR 命名与空文档检查全部 `[PASS]`；追踪投影新鲜度由 `acceptance:check` 强制，手改即失败。5F 报告中的 `docs:check`、`resources:check`、`oxlint`、`git diff --check`、用例数与断言数等自述与本次实测一致（除 F-04 的三处口径）。

## 限制

- 本复核是设计阶段复核：Stage 6 未启动，287 条用例的真实执行、证据归档与状态回填均未发生，本文件不对任何目标行为、平台或制品作运行结论；这不构成缺陷，是 5F 的既定边界。
- 由于门禁为静态检查，部分性质只能人工核对且未被机器门禁兜底：15 份冻结目标的逐字节一致性、12 处目标合同映射与冻结 5E 投影的一致性、分域 AC 的 AS-IS 合同键（门禁只对 RETAIN INV 与工程 INV 强制 AS-IS 合同，分域 AC 由用例内容自觉携带）、`checkPathsExist` 对不含 `/` 的字符串条目的启发式放行、以及“缺失展开/未知能力”两类拒绝没有对应的负向夹具。建议把这些补进门禁或后续验收工具，减少对人工复核的依赖。
- `acceptance:check` 与 `acceptance:test` 目前只接入本地 `pnpm verify:all`；`.github/workflows/ci.yml` 的 releases 任务与 `scripts/ci/gate.mjs` 未执行验收门禁，因此同提交 CI 不会发现验收登记腐化。5F 计划只说“CI 由同一提交的 gate 承担最终验收”，未承诺 CI 运行新门禁；若要“设计登记不腐化”，需在 Stage 6 或后续变更中把 `acceptance:check` 接入 CI 的 releases/gate 链。
- 本次为设计层抽查：机械检查覆盖全部 287 条用例的结构与引用，断言可判定性只抽查 40 余条；未在本机运行 Windows/Linux/TUI/Desktop/SSH/packed 或任何平台矩阵，5F-D 的认证目标仍为 NOT_RUN/UNVERIFIED 设计声明。
- F-02 的映射差异是否属于对 5E 粗分类的有意修正，需维护者裁决；Reviewer 不自行修改登记，也不把该差异判定为合同正文漂移（冻结目标与 ADR 正文经 git 与 SHA-256 复核为零改动）。
- 5F-E 分册的陈旧陈述说明“文档门禁 0 error”不等于语义新鲜；文档门禁通过不能替代对本文件的发现的人工复核。

## 处置与复核

**处置。** 本复核不修改任何交付物；仅新增本文件，并将 task-5 置为完成。结论维持 PASS WITH LIMITATIONS，不升级为 PASS：并非因门禁失败（全部门禁实测通过、分母与冻结输入完整），而是因为 F-01–F-03 属于必须在维护者签认前修正或明确裁决的陈述/映射问题，F-04–F-08 属于可低成本修复的文档与登记卫生问题。

**建议的责任与顺序。** （1）5F-E 责任人（或 Lead 代改）更新 5F-E 分册第 83/89–90/101 行，确认两处冲突已修复且 `--shard 5F-E` 为 `OK`；（2）Lead 裁决 F-02：按冻结 5E 映射回填 12 个 `target` 与相应 case contracts，或在验收模型/报告中记录最小 ALIGN 理由并说明为何未沿用 5E 主责映射；（3）Lead 同步模型 §3 的 inherited 范围（F-03）；（4）修复 F-04–F-08（报告编号与计数、trace 行内标记、`$schema` 悬空、Stage 6 增加 VOR-04 承接、恢复末尾换行）。上述修改不影响 287 条用例的断言、分母与 `target_status`，不需要重跑实验或冻结新版本。

**复核方法。** 修正后按原入口复查：`node scripts/check-acceptance.mjs`（预期 `covered=228`、`OK`）、`node --test tests/check-acceptance.test.mjs`（预期 13/13）、`node scripts/check-docs.mjs`、`node scripts/check-docs-format.mjs`、`node scripts/check-agents.mjs`、`node scripts/check-engineering-registry.mjs`、`npx oxlint`、`git diff --check`；若登记或投影变更，先 `node scripts/check-acceptance.mjs --write-trace` 重生成两份投影；用 `git diff --name-only 053bfd5c… -- docs/target docs/decisions docs/contracts docs/requirements` 继续确认冻结输入为零改动。修正完成后应新增一条后续 review 记录复核结论，而不是改写本历史记录。Stage 6 的启动仍须维护者单独授权；本文件不构成运行认证或发布许可。
