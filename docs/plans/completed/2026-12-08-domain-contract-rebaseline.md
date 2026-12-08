---
schema: 1
id: plan-2026-12-08-domain-contract-rebaseline
type: plan
status: completed
lang: zh
date: 2026-12-08
acceptance: accepted
closure_report: report-2026-12-08-domain-contract-rebaseline
---

# 领域模型与行为合同重建（project-rebaseline）

## 目标与范围

在上一阶段 Product & Documentation Rebaseline 的成果上，建立维护者与开发 Agent 共同认可的领域语义与行为合同基线，使后续架构重构建立在明确的对象、身份、所有权、生命周期与可观察行为之上，而不是被当前 TypeScript 类型与模块结构束缚。

本计划是本次协作的协调记录（Living Decision Map 与调查证据）。正式规范只写入对应 owner；本计划不复制规范正文。

范围：

- 核心领域概念、术语、身份、所有权、关系与生命周期。
- 现有五份行为合同的复核、修订与缺口补齐。
- 需求 → 合同 → 实现入口 → 验证证据的追踪（PRD/FR/NFR 双向；AC 由需求侧验收表单向链接证据）。
- 当前事实、已接受承诺、实现细节、技术债与未来语义的分类。
- 上一阶段遗留的、影响本阶段正确性的文档语义与状态不一致。

非范围：

- 生产代码、测试断言、运行时行为、默认权限、安全策略与兼容范围。
- Monorepo/package 结构、框架选型、Registry 新存储实现、Worktree 监控方案、SSH 传输层重构、客户端 UI 重构、Compatibility Adapter 最终接口。
- 提交、推送、合并、打 tag、release 或 npm publish。

## 基线与非目标

基线：

- 开发分支 `develop`，开始调查时 HEAD `94b5d3fb834465cf390c79c9e3bd05cc5f8d3541`，工作树干净。
- 上一阶段文档基线 `b02b81e82b2b64b65c0a1f4140334a301f0de26b`；上一阶段审查参考 `main@65b3e3d5`、`develop@94b5d3fb`。
- 本地环境：Darwin arm64，Node `v24.18.0`，pnpm `11.25.0`。该 Node 低于 `0.2.3` 行上游 `engines`，本轮只运行文档检查，不据此声明运行时覆盖。

事实来源与证据限制：

- 当前实现：`src/`、`tests/`、`cordis.patch.yml`、`package.json`。
- 已接受决策：`docs/decisions/ADR-*.md` 原文是历史记录；只核实是否仍有效，不改写正文。
- 历史计划、评审与证据：`docs/plans/**`、`docs/reviews/**`、`docs/reference/**` 中的点时间材料；引用其结论时必须注明历史属性。
- 文档治理：`.agent/skills/documentation/SKILL.md`、`.agent/docs-policy/schema.json`、`.agent/docs-policy/legacy.json`、`scripts/check-docs*.mjs`。

非目标与诚实边界：

- 不把当前实现中的偶然行为自动提升为永久产品承诺。
- 不把历史计划中的点时间断言升级为已验证的当前事实。
- 不为了文档完整而编造未知语义；未确认内容留在本计划。
- 不把单平台或 mock 证据写成跨平台、真实环境验收。

知识性质在调查与记录中使用：`Current Fact`、`Existing Commitment`、`Proposed Semantics`、`Accepted Target`、`Implementation Detail`、`Technical Debt`、`Historical Constraint`、`Unknown`。这些标签只用于分析与协调，不新增文档状态枚举。

## 任务与依赖

决策地图（`DCR-NNN` 在本计划内单调分配，不复用）：

| ID | 问题 | 类别 | 依赖 | 状态 | 记录 / owner |
| --- | --- | --- | --- | --- | --- |
| DCR-001 | Workspace 身份与附加根成员归属：成员集合由什么身份界定 | ALIGN | 无 | applied | 本计划 §DCR-001；owner 产品定义 PRD-001、`contracts/local-authorization.md` INV-LOCAL-011 |
| DCR-002 | 根登记、成员资格与访问授予的领域边界 | AUTO | DCR-001 | applied | [领域模型](../../reference/domain-model.md) |
| DCR-003 | 本地附加根与远端根绑定是否同一领域对象 | AUTO | DCR-001、DCR-002 | applied | [领域模型](../../reference/domain-model.md) |
| DCR-004 | 合同覆盖缺口与新合同 owner 划分（Session/Workspace、Worktree、Client、Auto Review、OPS、Compatibility） | ALIGN | DCR-001–003 | applied | Worktree/Auto Review/OPS 三份合同；索引与领域模型 |
| DCR-005 | 需求 → 合同 → 实现 → 证据追踪与证据状态口径 | AUTO | DCR-004 | applied | 需求表合同列；合同范围覆盖需求行 |
| DCR-006 | 上一阶段准入复核与协调记录修正 | AUTO | 无 | applied | 本计划 §准入复核 |
| DCR-007 | Worktree 生命周期领域语义（发现、识别、建议、登记、跟踪、移除、清理） | AUTO | DCR-001、DCR-003 | applied | [领域模型](../../reference/domain-model.md)；[Worktree 合同](../../contracts/worktree.md) |
| DCR-008 | Environment 与 Connection 的领域对象边界 | AUTO | DCR-001、DCR-003 | applied | [领域模型](../../reference/domain-model.md)；[SSH 合同](../../contracts/remote-environments.md) |

工作顺序：调查 → 就绪的 ALIGN 节点一次只问一个 → 决定落实最小 owner → 运行检查 → 更新本图 → 下一个就绪节点。AUTO 工作可先于 ALIGN 完成，但不得跨过未解决的前置依赖发布规范内容。

### 准入复核（DCR-006，applied）

对上一阶段做有限复核，不重开全量审计：

- **48 项语义审计整改**：`docs/reviews/2026-12-08-documentation-semantic-audit.md`（result: fail）与 `docs/reports/2026-12-08-documentation-semantic-audit-fixes.md` 的映射一致；抽查高严重度项已落在当前 owner：三 grant 字段（`contracts/local-authorization.md` INV-LOCAL-001）、origin/effective cwd 分列、一次性提权、三类 deny-only、零根安全提示、Files withheld、远端两阶段切换。
- **治理门禁**：`pnpm docs:check` 通过，78 份 v2 checked、176 份 legacy skipped（当时）；`docs:check` 已接入 `.github/workflows/ci.yml`；legacy ratchet 176/176 文件哈希全部匹配，无刷新哈希。ADR-0045 迁移后当前为 86 checked / 175 legacy skipped。
- **RB-002 与 RB-008 关系**：RB-002 决定按能力域拆分并保留历史材料；RB-008 决定旧需求/旧架构/旧开发工作流/旧 SSH 指南保留为不可改写的审计基线。两者一致，未见冲突。
- **协调记录与路线图**：修正上一阶段计划中“批次 5 进行中”的过时状态，并记录语义审计与整改报告；路线图 RM-0006 的迁移状态更新为“首轮迁移与语义审计整改完成，外部审计与验收待确认”。
- **English 索引**：11 份子目录英文 README 在语言选择行下重复了一行多余的「中文」链接；`docs/contracts/README.en.md` 还缺少四份合同的索引项。已修正，属编辑问题，不改变规范。
- **仍依赖 Legacy 承载的当前行为**：Auto Review、OPS、客户端交互、Worktree 生命周期、Registry IPC 线协议细节仍主要由历史需求/架构、ADR 与用户指南承载。这是真实的合同覆盖缺口，进入 DCR-004，不在本阶段开始前假装已覆盖。

未发现需要中止本阶段的高严重度未决问题；上述缺口以明确依赖记录。

### DCR-001 — Workspace 身份与附加根成员归属（applied）

类别：ALIGN。状态：applied（2026-12-08 维护者答复，选 A）。

**问题。** 一个附加根登记集合属于谁：属于“由主根路径拼写界定的目录工作区”、属于“某个持久 Workspace 实体”，还是属于“单个 Session”？该选择决定领域模型中 Workspace 是否存在独立身份，以及 Registry、面板、多 Host 与未来架构的键。

**当前实现事实（`Current Fact`）。**

1. 没有持久 `Workspace` 实体。Registry 存储域为 `version: 1`、`single` layout、一张 `roots` 表，键是主根键；值是该主根的记录数组（`src/registry.ts` 的 `multiRootDomainSpec`、`persistedPrimaryRoot`、`PersistedPrimaryRoot`）。
2. 主根键由 `primaryKey(session.header.cwd)` 产生：`path.resolve` 的词法绝对化，Windows 下小写；不做 `realpath`（`src/roots.ts` `primaryKey`、`src/compat/session-directory.ts` `originDirectory`）。同一 canonical 目录的不同拼写（符号链接拼写 vs 实际路径）得到不同的键。
3. 每个 Session 解析 scope 时，用 Session origin 的 `primaryKey` 取记录集；`effective cwd` 只是显示与相对路径基，不参与身份（`src/scope.ts` `project`、`resolve`）。
4. 远端根绑定同样按 `primaryKey(binding.primary) === primaryKey(session 主根)` 过滤（`src/remote/endpoint-candidates.ts`、`src/registry.ts` 远端准入）。
5. 多 Host 共用同一存储时，同一主根键的记录集由唯一 authority 排序，其他 Host 成为 follower；因此同键的 Session 与 Host 共享成员（ADR-0024/0025）。
6. 登记在 Session 结束后继续存在；删除目录只产生 `missing`/`redirected`，不删除记录（`src/roots.ts` `classifyStoredRoots`）。
7. Worktree 提示 sidecar 也按 workspace key 落盘（`cordis.patch.yml` 的 `promptsRoot`）。

**历史文档与已有决策。**

- 产品定义 PRD-001/PRD-008、FR-LOCAL-001 已承诺“登记后新 Session 的 scope 包含该根”和“多 Host 唯一 authority”，即成员按目录工作区跨 Session、跨 Host 共享，而不是 Session 私有。
- 产品定义首段写 Primary Root “保持 DSH 原有 `workspace.path`”，但插件实际身份来源是 `session.header.cwd`；本计划不假设两者在上游永远相等。
- ADR-0012 决定 Session origin 固定于 `session.header.cwd`，有效 cwd 不是授权来源；ADR-0028 决定按上游主根拼写键控、移除单进程模式；ADR-0008 决定面板权威由 live Session 派生。
- 测试入口：`tests/registry.spec.ts`、`tests/scope.spec.ts`、`tests/shared-registry.spec.ts`、`tests/shared-registry-multiprocess.e2e.ts`、`tests/remote-registry.spec.ts`、`tests/scope-preview.spec.ts`。

**不确定性。** 现有文档没有把“不同词法拼写 = 不同工作区”“同一拼写跨 Session/Host 共享”“主根改名后新拼写是另一个工作区”写成产品级领域语义；它们是当前实现事实与安全决策的后果，还是维护者认可的产品承诺，尚未确认。

**选项。**

| 选项 | 含义 | 优点 | 代价 |
| --- | --- | --- | --- |
| A. 目录键派生工作区（现状） | 无 Workspace 实体；成员属于 `(store, primaryKey(header.cwd))`；同拼写跨 Session/Host 共享，不同拼写分离 | 与现有安全模型、Registry、面板、远端绑定一致；无迁移 | 符号链接拼写不共享；主根改名后记录集需按原键管理；未来若要多拼写需重设计 |
| B. 持久 Workspace 实体 | 稳定 workspace id；主根 canonical 目录为属性；Session 绑定 workspace；成员挂 id | 支持改名/多拼写；长期模型更完整 | 需重设 rename/redirect 安全规则、存储迁移、多 Host 协商与面板权威；属于未来语义变更 |
| C. 会话作用域 | 成员属于单个 Session，共享需显式链接 | 隔离最强 | 与 FR-LOCAL-001、PRD-008 冲突；用户需重复登记；产品需改写 |

**影响范围。** 应用 owner 为产品定义 PRD-001、本地需求 FR-LOCAL-001、架构会话段、`contracts/local-authorization.md` INV-LOCAL-011 与 `contracts/root-registry.md` INV-REG-003。

**维护者决定（2026-12-08）。** 选 A：Workspace 是目录键派生的工作区，没有独立持久实体；成员按（存储介质, 主根词法拼写）归属，同拼写在多 Session 与共用存储的 Host 之间共享，不同拼写分离，主根改名或换链不迁移记录。

应用：`docs/requirements/product-definition.md` PRD-001、`docs/requirements/local-workspace.md` FR-LOCAL-001、`docs/architecture/local-workspace.md` 会话段、`docs/contracts/local-authorization.md` INV-LOCAL-011 与拒绝表、`docs/contracts/root-registry.md` INV-REG-003 的交叉引用。

验证：`pnpm docs:check` 通过（79 checked / 176 legacy skipped）、`pnpm docs:format:test` 8/8 通过、`git diff --check` 通过。直接测试入口 `tests/scope.spec.ts`、`tests/registry.spec.ts`、`tests/shared-registry.spec.ts` 已运行：3 文件、149 passed（2026-12-08，Darwin arm64，Node 24.18.0）。未运行平台矩阵与 live 环境。

### DCR-002 — 根登记、成员资格与访问授予的领域边界（applied）

类别：AUTO（已有合同与代码决定，不需要新的产品选择）。状态：applied（2026-12-08）。

调查证据：`src/roots.ts` 的 `RegisteredRoot`/`RootStatus`/`classifyStoredRoots`；`src/registry.ts` 的 `add`/`setAccess`/`remove`；`src/scope.ts` 的 `project`；合同 INV-LOCAL-001/002/010/011 与 INV-REG-003/004/005。

结论：

- 登记是持久记录（`id` + canonical `path` + 恰好一个授予字段 + 访问级别 + 元数据）；登记不是授权。
- 授予由“授予目标 + 访问级别”组成；每次解析校验当前 canonical 仍等于授予目标，否则 `redirected`。
- 成员资格是 `available` 登记的投影；只读根是成员；有效可写集合按调用派生（成员 ∩ 模式/访问级别 ∩ 工具上限）。
- 拒绝边界来自仍存在登记的授予目标，负授权不创造正向授权；在 `missing`/`redirected`/`membership-conflict`/存量 `protected-path`/`primary-overlap` 下保留，结构性 `invalid` 不发布。
- 显式移除同时结束成员资格与拒绝边界；revive 保留原 id 且只能回到原授予目标；移除后重新添加是新 id。
- 根引用（id/path/ordinal/entry）是寻址，不是身份。

### DCR-003 — 本地附加根与远端根绑定（applied）

类别：AUTO（ADR-0030 已决定实现分域，不需要重新选择）。状态：applied（2026-12-08）。

调查证据：`src/remote/records.ts`（独立远端域、严格记录、`grantState`）、`src/remote/contract.ts`（`RemoteGrant`、`RemoteGrantState`）、`src/remote/manifest.ts`（binding 的 `actions`/`transfers`/能力断言）、ADR-0030、合同 INV-REMOTE-002/005/008/009。

结论：

- 两者共享 Workspace 键与用户词汇，但不是同一领域对象：本地附加根进入 scope、指令、LSP 与 Skills；远端根绑定不进入 `setAdditionalRoots`，是显式工具与 Files 的授权端点。
- 本地根有三态访问；远端权限跟随当前 Session 模式、最高 workspace-write，绑定声明操作能力，但没有逐根三态。
- 远端绑定身份是 Workspace 键 + `environmentId` + `rootId` + binding digest/incarnation；状态为 `registered`/`withheld`/`revoked`，由当前 manifest 决定。
- 连接不可用不撤销 grant，但阻止新操作；环境切换不改变 Session 或 Workspace 身份。
- 领域概念共享不等于运行时接口、存储表或模块结构统一。

应用：新增 `docs/reference/domain-model.md`，把 DCR-001–003 的已确认语义写成领域词汇参考，并在 `docs/reference/README.md` 与英文索引登记。该文件不是行为合同，不重复拒绝码与验证矩阵。

### DCR-004 — 合同覆盖缺口与新合同 owner 划分（applied）

类别：ALIGN。状态：applied（2026-12-08 维护者答复，选 A）。

调查证据与候选：

- **Worktree**：当前用户行为在 `guide/user/worktree-suggestions.md`、ADR-0039/0045 与 FR-LOCAL-013；无 `INV-*` 合同与验证映射。
- **Auto Review**：当前行为在 `guide/user/auto-review.md`、ADR-0021/0022/0040、`src/compat/auto-review-contract.ts` 与 FR-LOCAL-014；无独立合同。
- **OPS 兼容**：当前范围与“无限期延后清单”的唯一真源仍是 ADR-0029（历史决策记录），没有当前 owner；用户指南也没有 OPS 页。
- **Client interaction**：面板权威与端点形状已在 INV-REG-008；Files 接管/降级已在 INV-FILES-002/005；其余 UI 入口、宽度与本地化主要是架构/指南与 ADR，是否值得独立合同需判断。
- **Session/Workspace**：身份已由 INV-LOCAL-011、INV-REG-003 与领域模型覆盖，不需要新合同。
- **Compatibility**：准入与退化已由 INV-LOCAL-008、INV-REMOTE-003 覆盖；版本事实属于 reference，不需要新合同。

待决：是否为 Worktree、Auto Review、OPS 兼容（以及是否包括 Client interaction）建立独立合同 owner；还是把其中部分并入现有合同。

**维护者决定（2026-12-08）。** 选 A：新增三份合同 `contracts/worktree.md`、`contracts/auto-review.md`、`contracts/ops-compatibility.md`；Session/Workspace 与 Compatibility 并回现有合同；Client interaction 不单设。

应用：三份合同及 `docs/contracts/README.md` / `README.en.md` 索引；`docs/reference/domain-model.md` 不重复合同正文。证据状态按现有测试入口标注，未运行平台/live 的能力标为 `partial`。

验证：`pnpm docs:check` 通过（当时 83 checked / 176 legacy skipped）、`pnpm docs:format:test` 8/8、`git diff --check` 通过；聚焦测试 11 文件、212 passed / 9 skipped（文件清单见交付报告）。

### DCR-005 — 需求、合同、实现与证据的追踪（applied）

类别：AUTO。状态：applied（2026-12-08 完成基线盘点与实施）。

盘点结果（当前工作树）：

- 需求侧共 86 个稳定 ID：`PRD-*`、`FR-LOCAL-*`、`FR-REMOTE-*`、`NFR-*`、`AC-*` 分布在 `product-definition.md`、`local-workspace.md` 与 `remote-environments.md`。
- 合同侧共 8 份行为合同（含新增三份），每份都有实现入口、测试入口与证据状态。
- ID 级追踪不足：合同正文只显式点名了 6 个需求 ID；`local-authorization.md`、`root-registry.md`、`remote-environments.md` 与索引没有点名任何 `FR/NFR`。文档级“相关文档”链接存在，但不能回答“这条需求由哪条不变量保证”。
- 合同验证映射的所有实现/测试链接均存在（脚本核对 0 个缺失）；证据状态与平台限制已在各合同内标注。

拟采用并已实施的最小方案（不新建集中式矩阵，避免第二真源）：

1. 在需求表增加“合同 / 证据”列：`product-definition.md` 的 PRD 与 AC 表、`local-workspace.md` 的 FR 与 NFR 表、`remote-environments.md` 的 FR 与 NFR 表。
2. 在每份合同的“范围”中列出其覆盖的需求 ID；同一不变量只由合同拥有，需求侧只链接。
3. 交付/发布级验收（G-DCR）保留在本计划与阶段报告，不进入需求表。
4. 不新建集中式覆盖矩阵；若维护者以后需要，再评估 reference 的成本与漂移风险。

实施结果：按范围展开后，`FR-LOCAL-001–016`、`FR-REMOTE-001–013`、`NFR-LOCAL-001–008`（`NFR-LOCAL-006` 由 `AC-LOCAL-008` 与用户指南承载）、`NFR-REMOTE-001–007`、`NFR-001–008` 均有合同或明确证据入口；合同侧 8 份均列出覆盖需求。AC 表保留证据状态并链接适用合同，不复制测试结果。

验证：`pnpm docs:check` 通过（83 checked / 176 legacy skipped）；合同与需求的本地链接 0 缺失。DCR-005 只改文档，未运行代码测试。

### DCR-007 — Worktree 生命周期领域语义（applied）

类别：AUTO（ADR-0039/0045 已决定，无需新的产品选择）。状态：applied（2026-12-08）。

调查证据：`src/worktrees.ts`、`src/worktrees/repository.ts`、`src/worktrees/common.ts`、`src/worktrees/sidecar.ts`、`src/worktrees/owner.ts`；合同 INV-WORKTREE-001–009；ADR-0039、ADR-0045。

结论：Worktree checkout 不是持久领域实体，也没有独立授权；发现只读元数据，候选不是成员。只有用户确认后才经正常根登记成为附加根（B 为普通 worktree 根，A 为主 checkout 根）。Sidecar 只跟踪 B 根的映射、忽略与提醒，不是授权。清理只针对缺失且身份未变的 B 根，必须用户显式确认。激活状态为 `unactivated` / `active` / `lost`，失效后只经显式操作重新检测。

应用：`docs/reference/domain-model.md` 新增「Worktree 与 Git 仓库」；行为不变量与验证映射由[Worktree 合同](../../contracts/worktree.md)拥有。

### DCR-008 — Environment 与 Connection 的领域对象边界（applied）

类别：AUTO（ADR-0030/0032/0049/0056 已决定，无需新的产品选择）。状态：applied（2026-12-08）。

调查证据：`src/remote/manifest.ts`、`src/remote/plane.ts`、`src/remote/records.ts`、`src/remote/contract.ts`、`src/remote/ssh-environment.ts`、`src/remote/personal/`；合同 INV-REMOTE-001–012；ADR-0030/0032/0049/0056。

结论：Environment 是部署清单声明的远端目标身份（`environmentId` 不可复用，digest 绑定配置），不是运行时连接；Connection 是 Host 的运行时通道，不是 grant，连接失败不撤销已有绑定。远端根绑定身份为 Workspace 键 + `environmentId` + `rootId` + digest/incarnation，状态 `registered` / `withheld` / `revoked`，每次操作仍需有序准入。环境/后端切换不改变 Session 或 Workspace 身份；两阶段切换且不互相回退。当前只开放个人模式，团队/hardened 未发布且不得降级。

应用：`docs/reference/domain-model.md` 新增「Environment 与 Connection」；行为不变量与验证映射由[SSH 远端合同](../../contracts/remote-environments.md)拥有。

## 验收与验证

G-DCR 自检（详见[交付报告](../../reports/2026-12-08-domain-contract-rebaseline.md)）：

| Gate | 状态 | 要点 |
| --- | --- | --- |
| G-DCR-01 | pass-with-limitations | 核心身份/所有权/生命周期已定义；Auto Review/OPS/客户端领域对象按合同边界排除 |
| G-DCR-02 | pass-with-limitations | 8 份合同覆盖核心与可选能力；远端线协议与部分 UI 仍在 reference/指南 |
| G-DCR-03 | pass | 术语/身份一致，安全边界未削弱 |
| G-DCR-04 | pass-with-limitations | PRD/FR/NFR 与合同双向；AC 由需求侧验收表链接合同验证/证据；平台/live 证据仍为 `partial` |
| G-DCR-05 | pass | docs check 86/175、format 8/8、legacy 175/175 |
| G-DCR-06 | pass | 外部复核完成；R-01–R-04 已修复；维护者 2026-12-08 验收 |

每批执行 `pnpm docs:check`、`pnpm docs:format:test`、`git diff --check`；合同证据按需运行聚焦测试。Lint 通过不等于语义批准或运行时证据。

## 风险与回滚

- **把实现事实写成产品承诺**：领域模型必须区分 `Current Fact` 与 `Existing Commitment`；未确认处保留为候选。
- **把未来语义写进当前合同**：维护者批准的未来行为进入计划/决策或候选，不覆盖 `status: current` 合同。
- **过度建模**：不为每个类型建立对象；只保留有业务意义、身份与生命周期的概念。
- **合同重复**：同一不变量一个 owner，其他文档链接引用稳定 ID。
- **证据夸大**：存在测试文件不等于已运行；单平台不等于全平台。
- **Legacy 违规**：不编辑已接受 ADR 与历史计划的正文，不刷新旧哈希。
- 回滚：本计划与迁移文档均为工作树改动，可按文件还原；不涉及提交与发布。

## 文档影响

预期 owner：`docs/reference/domain-model.md`（已建立，覆盖 DCR-001–003 的已确认语义）、`docs/requirements/product-definition.md`、`docs/requirements/local-workspace.md`、`docs/requirements/remote-environments.md`、`docs/architecture/*.md`、`docs/contracts/*.md`、`docs/roadmap/current.md`，以及本计划与阶段报告。DCR-004 已新增 `contracts/worktree.md`、`contracts/auto-review.md`、`contracts/ops-compatibility.md`；后续不再凭候选清单预建空壳。

## 收尾

当前状态：DCR-001–008 全部 applied；G-DCR-01–05 自检已记录于[交付报告](../../reports/2026-12-08-domain-contract-rebaseline.md)；外部复核完成（0 Critical/High、15 Medium、6 Low；R-01–R-04 已修复），整改记录见[审计记录](../../reviews/2026-12-08-domain-contract-rebaseline-audit.md)；G-DCR-06 已由维护者验收（2026-12-08）。领域模型覆盖 Workspace、根与授权、Worktree、Environment/Connection；8 份行为合同具备实现/测试入口与证据状态；PRD/FR/NFR 与合同建立 ID 级双向链接，AC 由需求侧验收表链接证据。

验收结果：维护者已验收（2026-12-08）；本计划移入 `completed/`，`acceptance: accepted`，`closure_report` 为 `report-2026-12-08-domain-contract-rebaseline`；最终基线按维护者确认冻结。
