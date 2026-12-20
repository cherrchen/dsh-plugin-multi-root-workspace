---
schema: 1
id: report-2026-12-20-stage-6-features-remote-remediation
type: report
status: recorded
lang: zh
date: 2026-12-20
baseline: 5c9bbf60f50ca0108169228b895263e51edd9e53
result: pass-with-limitations
---

# S6-5 整改、原生 Windows 与完整 CI 验证报告

## 范围与结论

**PASS WITH LIMITATIONS（整改候选的完整 CI 与三平台阶段退出通过，等待外部独立复审）。** 受测候选提交为 `5c9bbf60f50ca0108169228b895263e51edd9e53`（分支 `feat/refactor-features-remote`，树 `db9a6ed6620abcafa86c74a4999306ce0834636d`）。该提交包含本地整改 `9a8bddc83b618137d9b8b94f456305e69eabf210`、Windows 原生测试夹具修正 `a8a9964321371b3597dc0d2cb80f358da6a661de` 与 SSH Helper 测试版本车道修正 `5c9bbf60f50ca0108169228b895263e51edd9e53`。本报告与索引为受测提交后的纯文档增量，可用 `git diff --name-only 5c9bbf60..HEAD` 核对；未用文档提交替换代码证据，未关闭 S6-5、未合并、未发布、未启动 S6-6。

受测提交在 [ci.yml run 50608777366](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50608777366) attempt 1 上全部 **41/41** 作业成功，最终 `gate` 成功；完整矩阵覆盖 Linux（ubuntu-latest / ubuntu-22.04）、macOS、Windows 与 Node 22.19.0 / 24.9.0 / 24.22.3 / 26.13.1，以及 29 个受支持 DSH 精确版本。三份 `authority-runtime-{Linux,macOS,Windows}` 制品的 `s6-5-stage-exit.json` 均为 `PASS`，身份文件匹配受测提交与树，`certification=false`。

本次补齐的内容包括：真实受保护 SSH Helper 会话适配器与默认组合接线、Authority 远端授权摘要/目标校验、受保护 Host/Settings 确认与 Windows 切换通道、真实 OPS dispatch 守卫、Windows 发起端生产验证器与部署 CAS 日志、活动后端/代次绑定、以及原生 Windows 集成测试（System32 OpenSSH + Helper 摘要正向验证与漂移拒绝、WSL 枚举与缺失分布拒绝、Windows 保护目录 CAS/重启测试）。

## 验证环境

- 受测代码提交：`5c9bbf60f50ca0108169228b895263e51edd9e53`；树 `db9a6ed6620abcafa86c74a4999306ce0834636d`；分支 `feat/refactor-features-remote`。
- 完整 CI：[ci.yml run 50608777366](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50608777366) attempt 1，事件 `workflow_dispatch`，41/41 作业成功，`gate` 成功。
- 平台与版本：Ubuntu 24.04（ubuntu-latest）、Ubuntu 22.04（ubuntu-22.04）、macOS arm64、Windows x64；Node 22.19.0 / 24.9.0 / 24.22.3 / 26.13.1；DSH allowlist 29 个精确版本。
- 本地开发环境：macOS arm64（Darwin 24.6.0）、Node 24.22.3、pnpm 11.25.0。

## 结果与证据

### 完整 CI 与门禁

- `releases` 作业通过：`lint`、`docs:check`、`docs:format:test`、`agents:test`、`compat:check`、`resources:check`、`acceptance:check/test/evidence/migration/matrix`、`workspace:check/build`、`coverage:check`、面板与远端文件树浏览器套件、静态资源治理门禁均成功；8 项 foundation 命令记录为同一提交 `5c9bbf60f50ca0108169228b895263e51edd9e53`。
- 32 个 `verify` 作业通过：4 个镜像 × 8 组 × 29 个 DSH 版本（共 116 个镜像×版本结果）；Windows 8 组共 29 个结果全部成功，节点分布为 Node 22.19.0 19 个、Node 24.9.0 7 个、Node 24.22.3 3 个。Node 26.13.1 开发 pin 车道通过。
- 3 个平台安全脚手架作业通过：Linux / macOS / Windows 各 4 项检查，`status=PASS`、`mode=source-safety-scaffold`、`certification=NOT_RUN`。
- `gate` 作业通过：验证 41 个作业、116 个镜像×版本结果与 Authority 观测一致，无缺失、重复、失败或待定项。

### 三平台 Authority Runtime 与阶段退出

下载并核对三份制品（均属于 run 50608777366 attempt 1）：

| 平台 | 制品 | 身份（commit / tree / runtime） | 阶段退出 |
| --- | --- | --- | --- |
| Linux | `authority-runtime-Linux-5c9bbf60f50ca0108169228b895263e51edd9e53-1` | `5c9bbf60f50ca0108169228b895263e51edd9e53` / `db9a6ed6620abcafa86c74a4999306ce0834636d` / `linux,x64,v24.22.3` | PASS |
| macOS | `authority-runtime-macOS-5c9bbf60f50ca0108169228b895263e51edd9e53-1` | 同提交与树 / `darwin,arm64,v24.22.3` | PASS |
| Windows | `authority-runtime-Windows-5c9bbf60f50ca0108169228b895263e51edd9e53-1` | 同提交与树 / `win32,x64,v24.22.3` | PASS |

三份 `s6-5-stage-exit.json` 一致：`stage=S6-5`、`current=S6-5`、`status=PASS`、`certification=false`、`errors=[]`；`sharedLogic` 62/62 通过；`runtimeObligations` 8/8 义务（32/32 测试）通过；S6-5 到期映射 175/175 resolved、pending 0；新增入口 8/8 resolved、pending 0；总历史映射 1218 / cases 287 / additions 28；下游 S6-6 41 条保持 `NOT_RUN`；`acceptanceEvidence` 保持 `NOT_RUN`、`certification=false`、0/287、runs=0；`nativeRegistration` 要求为 Linux/macOS/Windows 各 4 项且 `certification=false`。

### 原生 Windows 证据

从 8 个 Windows `ci-group-windows-latest-*` 制品逐项核对 `result.json` 与 `vitest-cases.json`：

- 29 个 Windows 版本结果全部成功，`platform=win32`，`sha` 均为 `5c9bbf60f50ca0108169228b895263e51edd9e53`。
- `tests/integration/adapters-windows-initiator.integration.spec.ts` 在 29 个 Windows 版本车道均执行并通过：固定 System32 OpenSSH 与真实 Helper 文件摘要的正向部署/证明/记录、篡改部署证据与 Helper 漂移拒绝、WSL 枚举与缺失分布拒绝、畸形/重复 pin 与恶意 proof 拒绝。
- `tests/integration/features-composition.integration.spec.ts` 的部署日志 CAS/重启与选择存储 CAS 测试在 29 个 Windows 版本车道均通过，使用受保护私有目录和 Windows 独占租约。
- `tests/windows-remote-multiprocess.e2e.ts` 的 owner/follower 认证与保护发布退役两进程用例在 29 个 Windows 版本车道均通过，提供真实 Windows 多进程身份与代次证据。
- Windows 全部 Vitest 用例统计为 77,563 passed / 26,508 skipped，无失败或待定用例；跳过项为平台排除或显式环境门控，未计为通过。

### CI 迭代记录

- `9a8bddc83b` 的 run 50605910268 在 authority / windows 暴露 Windows 临时目录未满足私有租约 ACL，两个 CAS 测试零成功写入；修复提交 `a8a9964321` 改用受保护平台夹具目录。该运行已取消，未作为证据。
- `a8a9964321` 的 run 50606731230 暴露新增 SSH Helper 生产集成测试未按受支持 SSH 发布门控且硬编码期望版本，在旧版本车道失败；修复提交 `5c9bbf60f5` 改用受支持版本门控和实际安装包版本。该运行已取消，未作为证据。
- 最终采信仅 run 50608777366（attempt 1，受测提交 `5c9bbf60f50ca0108169228b895263e51edd9e53`）的完整 41/41 结果与附件。

### 改动与测试位置

- `packages/adapters/src/internal/{ssh-helper,host-ssh-package,windows-initiator-ports}.ts`、`packages/adapters/src/ssh.ts`、`packages/distribution/src/internal/{feature-adapters,feature-composition}.ts`、`packages/distribution/src/bootstrap.ts`、`packages/features/src/{remote,internal/remote-windows}.ts`、`packages/authority/src/{remote-grant,owner,admission,protocol}.ts`、`packages/hosts/src/internal/core.ts` 为本轮生产实现与接线。
- 回归测试：`tests/contracts/authority-remote-grant.spec.ts`、`tests/contracts/authority.spec.ts`、`tests/contracts/features-remote.spec.ts`、`tests/integration/features-composition.integration.spec.ts`、`tests/integration/adapters-windows-initiator.integration.spec.ts`、`tests/integration/ssh-helper-production.integration.spec.ts`、`tests/engineering/engineering-resource-policy.spec.ts`。
- 迁移与文档：`scripts/acceptance/entry-migration.json`、`docs/architecture/{authority-storage,features-remote,remote-environments}.md`、`docs/plans/active/2026-12-20-stage-6-features-remote-plan.md`。

本地检查点：整改过程中运行过 `pnpm workspace:build`、`pnpm typecheck`、`pnpm lint`（仅保留 2 条既有 `require-yield` warning）、`pnpm test:coverage`、完整 `pnpm verify:all`、`pnpm compat:check`、`pnpm test:panel-browser`、`pnpm test:remote-tree-browser`、`pnpm acceptance:*`、`pnpm docs:check` 与 `git diff --check`。最终受测提交 `5c9bbf60` 的完整门禁以同提交 CI run 50608777366 为准；提交前针对最终改动执行了 SSH Helper、Windows 发起端、远端绑定与组合根测试以及 `pnpm typecheck`、`pnpm lint`（仅 2 条既有 warning）。

## 限制与未验证项

- 正式产品认证未完成：`acceptance:evidence` 与 `acceptance:matrix` 保持 `NOT_RUN`、`certification=false`、0/287 认证用例已登记；三平台阶段退出与完整 CI 绿灯不等同于产品认证。
- 原生 Windows WSL Bridge 正向安装/切换证明未执行：本次原生 Windows 测试覆盖真实 `wsl.exe` 枚举、缺失分布拒绝、错误 pin/漂移拒绝与 Windows B 正向验证；需要独立隔离 WSL2 资产与 Node/npm/ext4 的正向 C 部署与切换证据仍为 `NOT_RUN`。
- 真实外部远端、真实用户凭据或生产远端资源未使用；SSH Helper 生产集成测试使用本地隔离 helper 进程与 loopback 测试资源，真实远端环境旅程未在本报告声明为已验证。
- 三平台 stage-exit 制品由 GitHub Actions 临时附件保存（默认保留期 7 天）；长期复核应在附件过期前归档其 SHA-256 与内容，或按仓库流程重新运行同一提交的完整 CI。
- 失败运行 50605910268、50606731230 均已取消且不采信；旧候选运行 50584748953 对应旧提交，已被本次运行取代，不得复用。

## 后续事项

1. 外部复审以受测提交 `5c9bbf60f50ca0108169228b895263e51edd9e53`、run 50608777366 attempt 1 及三份 `authority-runtime` 制品为准，复核后将报告与索引作为纯文档后续提交审阅。
2. 若外部复审通过，按维护者授权决定是否正式关闭 S6-5；关闭前保留 `acceptance:evidence` / `acceptance:matrix` 的 `NOT_RUN` 与 `certification=false`，不启动 S6-6、不合并、不发布。
3. 需要在未来阶段或独立隔离环境补足 WSL2 正向 C 部署/切换证明与真实远端受保护 Helper 旅程时，按冻结设计记录新证据，不复用本次运行替代新提交的验证。
