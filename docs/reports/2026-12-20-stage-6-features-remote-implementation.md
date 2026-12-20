---
schema: 1
id: report-2026-12-20-stage-6-features-remote-implementation
type: report
status: recorded
lang: zh
date: 2026-12-20
baseline: a509363048c8e8b40796496e5f32aaf4ed3c97db
result: pass-with-limitations
---

# Stage 6 S6-5 业务与远端实施及验证报告（候选）

## 范围与结论

**IMPLEMENTED CANDIDATE — PASS WITH LIMITATIONS（本地验证）。** 在 `develop@a509363048c8e8b40796496e5f32aaf4ed3c97db`（S6-4 关闭提交）建立 `feat/refactor-features-remote`，交付 `packages/features` 六个冻结入口、`packages/adapters` 真实 Node/文件系统/Git/SSH/Windows 端口、`packages/distribution` 唯一组合根与 Host feature 路由，以及 `scripts/acceptance` 的 S6-5 迁移、门禁与平台观察登记。按授权范围未正式关闭 S6-5、未写入 `accepted`、未合并 `develop`/`main`、未启动 S6-6、未发布/打 Tag、未修改上游包、公开 npm 入口、兼容矩阵、默认关闭状态或存储格式。正式产品认证与 `acceptance:evidence`/`acceptance:matrix` 保持 `NOT_RUN`、`certification: false`。

S6-5 范围落实如下：

- `features/files`（`./files`）：本地/远端文件树、节点身份（root ref + 相对路径 + session/incarnation）、列表/搜索/刷新、读取、下载、只读 opaque Preview 资源、Reveal/Open in App 能力探测与客户端协议；远端 Files 独立授权、双阶段准入、逐块重验。
- `features/context`（`./context`）：拓扑快照、Additional-root Instructions 用户上下文、agent pre-step 准备/交付/撤回/撤销、Skills 发现隔离调用、LSP 路由拒绝与清理；`instructionsBudget` 动态设置接入。
- `features/worktrees`（`./worktrees`）：Git 元数据发现、A/B/歧义候选、提示等待与失配 lost、Registry 串行变更、sidecar 归属、B 类清理资格与失败关闭。
- `features/review`（`./review`）：Auto Review 精确发布、fork gate/loader 状态机、上下文构造/分区/指纹、双阶段准入与撤权/换根失效。
- `features/ops`（`./ops`）：实验性 OPS Compatibility 精确版本与显式设置门禁、代次 token、正文前守卫与结果交付前复验、观察者不修改结果、关闭回退；默认关闭，保留原生围栏独立。
- `features/remote`（`./remote`）：SSH 个人模式挂载五条件、manifest/连接/绑定/授权、Files 独立 opt-ins、复制/执行、主机密钥、远端管理 Settings 通道、租约/清理，以及 Windows OpenSSH/WSL 两阶段发起端按 origin 归属。
- Host/客户端/设置/国际化接线：Web/Desktop/TUI 共用严格 feature panel 路由与活 Session/epoch 绑定；设置单入口 `applySettings`；拒绝客户端注入 authority/dispatch/channel 标记；预览与下载资源按会话归属。

## 验证环境

- 本机：macOS arm64（Darwin 24.6.0）、Node `v24.22.3`、pnpm `11.25.0`。
- 基线：`feat/refactor-features-remote` 从 `develop@a509363048c8e8b40796496e5f32aaf4ed3c97db` / S6-4 验收提交 `9b7818727ce50b56c65dae78eb882889725c87e8` 建立。
- 版本：DSH 重构对照 `0.2.2-rc.5`，开发 pin 与安装树 `0.2.3-alpha.4`；兼容 allowlist 与根包公开入口不变。
- 覆盖治理：`features-s65` 组纳入 `packages/features/src/**/*.ts`（26 文件），`core-auth` 等既有阈值不变；没有降低阈值、豁免、skip 或分母缩减。
- 完整 CI：候选提交推送后触发 `ci.yml` 的三平台完整作业并在同提交复核阶段退出 JSON；本地结果不替代跨平台制品认证。

## 结果与证据

### 阶段退出与验收门禁

`pnpm acceptance:stage-exit --stage S6-5` 本地输出：

| 项目 | 结果 |
| --- | --- |
| shared-logic `dueAssertions` | 执行 62，通过 62，失败 0 |
| `runtimeObligations` | 8/8 义务，32/32 登记测试通过 |
| S6-5 到期迁移映射 | 175/175 resolved，pending 0（100 个验收用例、60 个历史来源路径） |
| S6-5 新增入口 | 8/8 resolved，pending 0（总 additions 28，含既有 20） |
| 下游未到期 | S6-6 41 条保持 `NOT_RUN` / pending |
| `acceptance:evidence` | `status=NOT_RUN`、`certification=false`、0/287、runs=0 |
| `acceptance:matrix` | `status=NOT_RUN`、`certification=false`、287 cases / 19 targets / 6150 expansions |

其他本地门禁结果：

| 检查 | 结果 |
| --- | --- |
| `pnpm docs:check` / `pnpm agents:check` | PASS：325 文档检查 0 error/0 warning（108 legacy 保持跳过记账）；AGENTS 预算 10,772/16,384 bytes、71/180 lines |
| `pnpm lint` | PASS（仅保留 2 条既有 `src/client` require-yield warning） |
| `pnpm typecheck` | PASS |
| `pnpm workspace:check` / `pnpm workspace:build` | PASS：8 个私有包冻结 exports、依赖方向、构建与声明校验 |
| `pnpm imports:check` / `pnpm resources:check` | PASS：412 源文件无新增环/静态 SSH/optional-peer 泄漏；97 资源任务 0 error、4 既有 warning |
| `pnpm test` | PASS：unit / integration / e2e / runtime 4/4 组通过 |
| `pnpm test:coverage` | PASS：4/4 组；全局 lines 79.13%、statements 74.00%、functions 79.10%、branches 68.64%；`core-auth` 92.58/88.25/94.99/82.70%；`features-s65` 82.04/74.10/87.84/65.64% |
| `pnpm smoke` | PASS：compose 58/58、behavior 137/137、journey 98/98 |
| `pnpm pack:check` | PASS：制品完整，288 declarations / 20 public exports 可解析（保留已有 YAML tag warning） |
| `pnpm compat:check` | PASS：allowlist、peerDependencies、pin 与安装树一致 |
| `pnpm acceptance:check` | PASS：5 shards/287 cases/228 obligations |
| `pnpm acceptance:test` | PASS：95/95 |
| `pnpm acceptance:migration` | PASS：1,218 mappings；daily-regression 指向 S6-4，current=S6-5，candidate-stage-exit=NOT_RUN |
| `pnpm acceptance:evidence` / `pnpm acceptance:matrix` | PASS（均保持 NOT_RUN / certification=false） |
| `pnpm test:panel-browser` / `test:remote-tree-browser` | PASS：真实 Chromium 两组各通过 |

### 六个业务域与真实接线

- `packages/features/src/{files,context,worktrees,review,ops,remote}.ts` 与各自 `internal/*` 实现；跨域不互相导入实现，只依赖 application/domain 公共面与注入端口。
- `packages/adapters/src/{platform/feature-fs,git,ssh}.ts`、`internal/{ssh-*,git-layout,windows-initiator-ports}.ts` 承载真实文件系统、原子写入/取消清理、Git 元数据（不启动 Git 子进程）、OpenSSH/SFTP/known_hosts、SFTP 根 canonical 包含与 Windows 资产探测。
- `packages/distribution/src/internal/{feature-adapters,feature-composition,feature-gate}.ts` 与 `bootstrap.ts` 提供唯一生产装配、真实本地复制适配器、远端工具注册表分发、远端 Files 桥接（transferId 绑定/逐块 endpoint 重验）、Windows 默认端口、Host 严格路由、设置单入口和 `FeatureGate` 准入/派生 scope。
- `packages/hosts/src/*` 继续只做活 Session/epoch 绑定、协议解析、视图贡献与设置协议；不建立第二 Registry/Authority/Scope/授权数据源。

### 175 条迁移映射与 additions

- `scripts/acceptance/entry-migration.json` 保持 1,218 条历史来源映射；S6-5 到期 175 条逐项指向目标包导出、生产入口、实际测试文件与测试名，`status=migrated`、`migrationCommit=null`（待维护者独立验收后固化）；S6-6 41 条保持 pending。
- S6-5 的 8 条无历史来源新增入口按实际导出与真实测试登记，不登记空导出或仅测试可达占位；`pnpm acceptance:test` 验证 additions 的来源缺失、导出存在与测试发现。
- `scripts/acceptance/stage-6.json` 的 S6-5 `requiredEntries`、`dueAssertions`、`runtimeObligations`、`evidenceRequirements`、原生平台观察与覆盖率归属已通过正向/负向门禁测试；保留冻结分母与历史验收记录。

### VOR、RETAIN INV 与分域 AC

- VOR-16/17 的责任由 `features` 六域合同/集成测试与 Host/组合根准入回归覆盖；分域默认关闭、授权独立失效、跨域不互相改写保持。
- S6-5 相关保留 INV 与 15 项分域 AC 通过 shared-logic/真实集成/真实 Host/Git/文件系统/进程测试组合验证；S6-0 至 S6-4 既有阶段退出与三平台回归保持，未以共享逻辑替代真实 Host、进程、Git 或原生平台证据。
- 代码复核整改记录见 [S6-5 候选复核及整改](../reviews/2026-12-20-stage-6-features-remote-review.md)。

## 限制与未验证项

- 正式产品认证、`acceptance:evidence` 与 `acceptance:matrix` 仍为 `NOT_RUN`；`certification=false`，0/287 认证用例已登记通过。本地 macOS 结果不代表 Linux/Windows 原生平台认证。
- 未使用真实用户远端环境、凭据或生产数据；SSH 远端测试使用临时隔离目录、真实 loopback/夹具范围内的授权测试资源，Windows 原生 B/C 部署、WSL 部署与服务端证明未在本地 macOS 实机执行，须由同提交三平台 CI 与后续独立验证记录。
- 旧根包 `src/` 的公开入口、兼容范围、默认关闭状态与存储格式保持不变；完整发行包/双制品、根包整体迁移、S6-6 的 41 条后续映射与正式发布仍是 S6-6 责任。OPS 旧根包工具的真实完整派发接线随 S6-6 迁移，S6-5 已在私有组合根暴露 `runGuardedOps` 与守卫合同并验证状态机/复验语义。
- 完整 CI 链接、三平台阶段退出 JSON 与候选提交 SHA 以推送后同提交 `ci.yml` 记录为准；本报告不把本地绿色结果写成永久平台承诺。

## 后续事项

1. 在 `feat/refactor-features-remote` 推送候选提交并触发同提交完整 CI，核对 Linux/Windows/macOS 三平台阶段退出、平台产物与最终 gate；失败则修复后重新验证。
2. 在独立复审中复核 [S6-5 复核记录](../reviews/2026-12-20-stage-6-features-remote-review.md)、175 条迁移映射、新增入口与覆盖率专项，确认后再由维护者授权正式关闭 S6-5。
3. 保持 `stagePlan.current=S6-5`、S6-5 不写入 `accepted`、S6-6 41 条 pending；正式产品认证继续 `NOT_RUN`，不启动 S6-6、不合并、不发布。
