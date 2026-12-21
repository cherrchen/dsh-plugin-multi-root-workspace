---
schema: 1
id: report-2026-12-21-stage-6-distribution-certification-implementation
type: report
status: recorded
lang: zh
date: 2026-12-21
baseline: fa4e3de0fe761a7aca2429c01018d4c50288e391
result: blocked
---

# Stage 6 S6-6 制品与认证实施及验证报告（候选，阻塞）

## 范围与结论

**候选实现已提交，阶段结论 BLOCKED。** 分支 `feat/refactor-distribution-certification` 从 `develop@fa4e3de0fe761a7aca2429c01018d4c50288e391` 建立；当前实现候选为 `705bf60293190fbbe6e426d75a523a833640a713`（树 `f305c9e8464282905853c2acab5a9ed490f7b082`）。已交付双完整制品构建/归一比较/packed 双制品验证、封存认证记录与认证执行器、能力目录六关实现与正反例、41 条到期映射登记、S6-6 阶段退出登记、三平台 CI `s66` 证据车道与同提交验证器，以及 Auto Review 生产入口的私有 feature 接线。

本阶段未满足关闭条件，未正式关闭、未写入 `accepted`、未合并 `develop`/`main`、未发布或打 Tag。阻塞项为：S6-6A 完整生产入口与唯一组合根切换未完成；真实 Web/Desktop/TUI/CLI 与三平台制品认证为 0/19；能力注册表六关因缺少真实上下文与证据未通过（0 SUPPORTED / 55 UNVERIFIED）；真实制品升级、卸载、重装与回滚尚未取证。

## 验证环境

- 本机：macOS arm64（Darwin 24.6.0）、Node `v24.22.3`、pnpm `11.25.0`。
- 开发 pin 与安装树：DSH `0.2.3-alpha.4`；重构对照 `0.2.2-rc.5`；未修改上游、兼容 allowlist、公开 exports、默认关闭状态或存储格式。
- 治理：新增命令均已登记 `scripts/engineering/task-registry.json`；未降低覆盖率阈值、跳过必需用例、扩大排除或伪造认证分母。
- 完整 CI：[run 50853510486](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50853510486)（attempt 1，候选提交 `705bf60293190fbbe6e426d75a523a833640a713`，树 `f305c9e8464282905853c2acab5a9ed490f7b082`）44/44 作业成功，包含 `releases`、Node 26.13.1、32 个版本分组、3 个平台脚手架、3 个 Authority 运行时、3 个 S6-6 车道与 `gate`；已下载并检查 42 个产物：116 个版本组合全部成功（29 版本 × 4 镜像；Node 22.19.0/24.9.0/24.22.3 分别 76/28/12 条），实际运行 `stage-exit` 产物三平台均 `S6-6 PASS`（41/41 映射、1/1 新增、共享 3/3、运行义务 5/5 与 8/8 测试），`verify-s66-evidence.mjs` 对三份证据校验通过。

## 结果与证据

### 工作包状态

| 工作包 | 状态 | 证据与缺口 |
| --- | --- | --- |
| PRE 基线/分母 | 完成 | `acceptance:check`：5 shards/287 cases/228 obligations；`acceptance:matrix`：6,150 expansions；`acceptance:evidence`：`NOT_RUN`、0/287、`certification=false`；1,218 历史映射、29 additions、S6-6 到期 41 条覆盖 13 个来源路径。 |
| S6-6A 生产入口/组合根 | 部分完成，阻塞 | `src/auto-review/entry.ts` 通过 `createAutoReviewFeature` 管理基线、fork 门禁与加载，`smoke:auto-review` 通过；纯判定已在 `roots.ts`/`containment.ts`/`compat/{dsh-version,llm-message,ops-settings,auto-review-contract}.ts` 委托私有包。其余根包公开入口仍运行旧实现，未接入 `packages/distribution` 唯一组合根；不满足阶段完成标准 1。 |
| S6-6B 双完整制品 | 工具与验证通过 | `build-artifacts` 从同一不可变 `lib` 生成两个 tgz：三个平台归一成员均为 416，允许差异仅 `package/cordis.patch.yml`、`package/lib/client.js`、`package/package.json`；CI 三平台 `build.inputDigest=47992d7792351ffa6c3c921f2089bc26941258a6d08d921e0503ba89dad88991`、`libDigest=363730667dbf6e42bc7d9d541ee0d55d292b5759305ec9b6a52f3b5b20801374`、归一摘要 `a734bf247dae959f5698ad742de16f6e0dd4ae0d3790281db440e737ed910f4c` 完全一致。各平台原始 tgz 摘要：darwin scoped `fa731a813875244a7c79004dcb52a680d13a1f46c725dedd52fe1fe204f02a29` / alias `8cf0a0f742b1d935abf745abfdeade012cc3b6c24645fab9277cb63b3f6ff619`；linux scoped `86b852c394a5db126029dd2a127e73488662bad4727dcf3f372fb682a1b35304` / alias `dd137fba0c2f63030e97ee5e374ac1a33f1ef2dc5e742d7caefc91827463e2c5`；win32 scoped `48b0473de463a5c83464510ef1777e0fb35c86d0f8137b0d3a7f60fcb085495d` / alias `fc262993ec9cfcff1b5a5241e8c27c2f2b0f8c31b307f8ba40dd6986e31386a8`；两个 tgz 的 types/import/default、公开导出与隔离消费者导入通过。 |
| S6-6C 生产隔离/packed 安全 | 部分完成 | 静态清单、路径/符号链接/未公开子路径、禁止文件与测试替身扫描、混装/重复/漂移/篡改负例在双制品上通过；受控升级/卸载/重装/回滚与完整跨平台 packed 行为仍待最终候选重取。 |
| S6-6D 41 条迁移 | 登记完成，生产链部分 | 41/41 映射指向对应私有包入口、符号与测试，新增 `packages/distribution/src/internal/certification.ts` 已登记；历史 S6-0–S6-5 映射、`migrationCommit`、冻结分母未改。因 S6-6A 未完成，不能宣称 41 条均经真实生产制品入口取证。 |
| S6-6E 能力注册表/六关 | 实现完成，门禁未通过 | Schema/Condition/Regression 通过；Completeness/Evidence/Consistency 失败（缺真实上下文/证据/文档 UI 矩阵）；四态统计 `SUPPORTED=0`、`CONDITIONAL=0`、`UNSUPPORTED=0`、`UNVERIFIED=55`。 |
| S6-6F Host/平台认证 | 阻塞 | 19 个精确目标在 `scripts/certification/lanes.json` 全部显式 `BLOCKED`；`certification:run --lane lanes` 为 `status=NOT_RUN`、`executed=19`、19 BLOCKED；无真实 Desktop/TUI/Web/CLI 制品认证；TUI `SOURCE_MAPPING_UNVERIFIED` 保留。 |
| S6-6G 验收执行/证据 | 本地与 CI 设施完成 | 封存记录/身份校验、证据污染拒绝测试、S6-6 阶段退出与 `s66` 三平台工作流及同提交验证器已实现；本地阶段退出 PASS。 |
| S6-6H 升级/回滚 | 部分完成 | 阶段退出运行义务包含生命周期退役/重装、rolled-back Store 高水位与 stale 计划拒绝测试并通过；真实双制品安装/升级/卸载/重装/回滚与残留检查未执行。 |

### 阶段退出与工程门禁

| 检查 | 结果 |
| --- | --- |
| `pnpm acceptance:stage-exit --stage S6-6 --json` | PASS：41/41 映射、1/1 新增、共享逻辑 3/3、运行义务 5/5（8/8 测试）、`certification=false` |
| `pnpm verify:all` | PASS（20 阶段：docs、acceptance、acceptance-test、acceptance-evidence、acceptance-migration、acceptance-matrix、coverage-map、lint、imports、workspace、workspace-build、typecheck、build、licenses、kernel、test、smoke、pack、packed、auto-review-fork、auto-review-smoke） |
| `pnpm test` | PASS：unit/integration/e2e/runtime 4/4 组 |
| `pnpm test:coverage` | PASS：global lines 79.57% / statements 74.68% / functions 79.49% / branches 69.62%；core-auth 94.95/91.82/96.53/87.22%；features-s65 82.90/74.89/88.63/66.99% |
| `pnpm smoke` | PASS：compose 58/58、behavior 137/137、journey 98/98 |
| `pnpm pack:check` | PASS：288 declarations、20 public exports 可解析；`smoke:packed` 行为 battery 通过 |
| `pnpm test:panel-browser` / `pnpm test:remote-tree-browser` | PASS（真实 Chromium，两组各通过） |
| `pnpm docs:check` / `docs:format:test` / `agents:check` / `agents:test` | PASS；333 文档检查 0 error/0 warning，AGENTS 预算通过 |
| `pnpm lint` / `imports:check` / `workspace:check` / `workspace:build` / `typecheck` / `resources:check` / `resources:gate -- --static` / `compat:check` | PASS；仅保留 2 条既有 `src/client` require-yield warning；106 资源任务 0 error |
| `pnpm build:artifacts` / `check:artifact-parity` / `smoke:packed:dual` | PASS：416 成员、packed types 双通过、负向安装拒绝通过 |
| `certification:run --lane artifact` / `certification:check` | artifact 车道 `status=NOT_RUN`、`certified=0/19`、`certification=false`；双制品检查两项 pass |
| `capabilities:check` | 预期失败（证据缺口）：Schema/Condition/Regression 通过，Completeness/Evidence/Consistency 失败，0/55 UNVERIFIED |
| `node scripts/ci/s65/regression.mjs` | PASS：共享 62/62、运行义务 8/8（35/35 测试）、5 项观察 |
| S6-6 CI `s66` 车道与 `gate` | PASS：[run 50853510486](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50853510486) 44/44 作业成功，`gate` 成功；三平台 s66 作业各自阶段退出 41/41、新增 1/1、共享 3/3、运行义务 5/5 与 8/8 测试、`certification=false`；下载 42 个产物并核对 116/116 版本组合（4 镜像 × 29 版本）；`verify-s66-evidence.mjs` 对三份证据校验通过，跨平台 input/lib/归一摘要一致 |

### 自审与整改

独立自审记录见 [S6-6 候选自审](../reviews/2026-12-21-stage-6-distribution-certification-review.md)。完整 CI 结果与产物核验已记录于本报告“验证环境”与“阶段退出与工程门禁”，受测候选为 `705bf60293190fbbe6e426d75a523a833640a713`。已整改项：Auto Review contract 实现映射恢复字面值以保持 fork gate；子进程测试统一加载既有源码 resolver；清理 lint 错误与 finally 警告；发现首个候选的 Windows 构建因 pnpm 虚拟存储路径注释与 chunk 哈希漂移，归一化模块路径注释并让许可清单解析归一化路径，候选 `705bf602` 的三平台 `libDigest` 与归一摘要已一致；同步 `THIRD_PARTY_LICENSE`。未关闭项：S6-6A 生产入口切换、真实 Host 认证、能力证据闭环、真实制品升级回滚。未发现已交付设施中的未整改 P0；存在未完成 P1 阶段责任，因此结果标为 `BLOCKED`。

## 限制与未验证项

- **S6-6A 未完成**：根包 `src/fs.ts`、`sandbox.ts`、`registry.ts`、`scope.ts`、`command.ts`、`instructions.ts`、`worktrees.ts`、`remote/tools.ts` 等仍为旧生产实现；根包 `lib` 未包含 `createManagedHost`/`createFeatureComposition` 生产链；不能宣称所有已验收私有实现已接入生产消费路径。
- **正式产品认证**：`acceptance:evidence` 仍为 `NOT_RUN`、0/287、`certification=false`；`certification:check` 为 0/19；无真实 Web/Desktop/TUI/CLI 或三平台最终制品证据；不得用共享逻辑、源码测试或本地 macOS 结果外推。
- **TUI 身份**：精确 `@deepseek-harness-tui/dsh-tui@0.20.2` 的 tarball/integrity/runtime/source mapping 独立记录未取得，`SOURCE_MAPPING_UNVERIFIED` 仍保留。
- **能力注册表**：无真实认证上下文/证据，六关中的 Completeness、Evidence、Consistency 失败，所有能力保持 `UNVERIFIED`；未生成任何 `SUPPORTED` 声明。
- **升级/回滚**：现有共享集成与阶段退出运行义务通过不等于真实双 tgz 安装/升级/卸载/重装/回滚通过。
- 本报告是候选实现记录，不构成 S6-6 或 Stage 6 关闭登记，也不构成发布授权；候选提交验证与后续文档提交分别记录。

## 后续事项

1. 完成 S6-6A：把根包剩余公开入口与客户端 Files 身份、Registry/Scope/Authority、Host 组合根真实切换到 `packages/distribution`，补齐每个入口的正向/负向与 packed 证据，并重新审计 41 条迁移的生产可达性。当前受测候选与完整 CI 记录保留为 `705bf60293190fbbe6e426d75a523a833640a713`，本报告与自审记录为验证后新增文档，不改变阶段未关闭结论。
2. 在真实 Web/Desktop/TUI/CLI 与 Darwin/Linux/Windows 上执行 19 个精确认证目标，取得 TUI 精确 npm 制品身份并保留 `SOURCE_MAPPING_UNVERIFIED` 的维护者决策请求。
3. 用真实封存证据生成能力注册表，使六关通过且运行行为与声明一致；在此之前保持 0 SUPPORTED。
4. 补齐双 tgz 的升级、卸载、重装、回滚、失败中断与残留清理验证。
5. 以上变更完成后重新固定候选 SHA/Git tree 并重取同提交完整 CI 证据；等待维护者独立复审与正式关闭授权。
