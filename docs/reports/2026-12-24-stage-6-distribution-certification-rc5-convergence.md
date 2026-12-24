---
schema: 1
id: report-2026-12-24-stage-6-distribution-certification-rc5-convergence
type: report
status: recorded
lang: zh
date: 2026-12-24
baseline: 2fb841a8db14c2d290e35f8526d2e6a26ac518d6
result: blocked
---

# S6-6 rc.5 认证矩阵收敛与真实 Host 驱动整改报告

## 范围与结论

本轮在 `feat/refactor-distribution-certification` 上继续 S6-6，目标是把重构分支正式认证范围收敛到 `DSH 0.2.2-rc.5`、补齐 Web/Desktop/TUI 真实驱动的已知证据缺口，并把真实 Host 证据收进同一提交的三平台 CI shard。冻结验收用例、已接受 ADR、公开合同、授权模型、存储格式与兼容 allowlist 未修改；`scripts/acceptance/model.json`、`certification.json`、`stage-6.json`、`cases/*.json` 保持原样，历史 19 目标/559 槽位矩阵完整保留。

**结论：S6-6 仍为 BLOCKED。** 本轮完成了认证范围治理、Web 远程后端真实验证、Windows TUI 平台专项、官方 Desktop rc.5 provisioning、CI 原生矩阵合并与 stale 双制品拒绝，但 Enhanced 真实激活入口在出树插件中仍不可实现，Linux Desktop 没有上游官方制品，TUI 源码映射仍需维护者 ALIGN，因此当前 profile 尚未达到 100% 覆盖，能力六关、formal certification 与 acceptance gate 仍不能通过。

## 验证环境

- Darwin arm64，Node `24.22.3`，pnpm `11.25.0`；本地工程验证在干净候选提交 `2fb841a8db14c2d290e35f8526d2e6a26ac518d6` 上进行。
- 官方 Desktop rc.5 制品（本轮实测下载并由 provisioning 固定 SHA-256）：
  - macOS arm64 zip：`deepseek-harness-0.2.2-rc.5-mac-arm64.zip`，字节 `362851939`，SHA-256 `388e6afbaf60df3e1e9871a25b6b105920a82b56ac66dcd451177aec70e04b09`。
  - Windows x64 NSIS：`deepseek-harness-0.2.2-rc.5-win-x64.exe`，字节 `299594368`，SHA-256 `6482e4cab56c389c9dfa643a8e1dbc8c051d8e73944c6fca4a649234de4a5a2d`。
- 上游源码核对基线：`deepseek-ai/deepseek-harness` `dsh-v0.2.2-rc.5`；Desktop 打包目标只声明 `mac-arm64`、`mac-x64`、`win-x64`。
- TUI 精确 npm 制品 `@deepseek-harness-tui/dsh-tui@0.20.2` 使用既有 SHA-256 `f289a94805d4e233c64ff5faa3be3dc2f3652581bf73f0f906182ec3a7449ba3`，源码映射仍固定 `SOURCE_MAPPING_UNVERIFIED`。

## 结果与证据

### rc.5 认证矩阵收敛

新增 [`scripts/acceptance/certification-profiles.json`](../../scripts/acceptance/certification-profiles.json) 与 [`scripts/lib/certification-profile.mjs`](../../scripts/lib/certification-profile.mjs)：

- `full`：冻结 19 个目标、559 个要求槽位，main 与未知 ref 默认使用，历史审计保持可读。
- `dsh-0.2.2-rc.5`：12 个目标（9 个 rc.5 Host 目标 + 3 个 TUI 0.20.2 目标）、233 个要求槽位；显式目标列表与冻结输入 SHA-256 固定，任何摘要或数量漂移 fail-closed。
- 被移出当前 rc.5 范围但保留在 `full` 的 7 个历史目标及 326 个槽位：`CT-web-darwin-alpha4`、`CT-web-linux-supportmatrix`、`CT-desktop-darwin-alpha4`、`CT-desktop-win32-alpha4`、`CT-cli-linux-alpha4`、`CT-cli-darwin-supportmatrix`、`CT-cli-win32-supportmatrix`（均为 `dsh-0.2.3-alpha.4` 或 29 版本 support-matrix 组合）。
- `--profile` 与 `DSH_CERT_MATRIX_PROFILE` 统一贯穿 `buildCertificationRequirements`、`check-certification`、`check-formal-certification`、`check-capabilities`、`run-certification`、`certify-host` 与 `verify-s66-evidence`；CI `s66`/`gate` 仅对重构分支 lane 自动选择 rc.5，main 选择逻辑不变。

| 目标 | 必需模式 | 声明后端 | 要求槽位 |
| --- | ---: | ---: | ---: |
| `CT-web-darwin-rc5` | 2 | 6 | 21 |
| `CT-web-linux-rc5` | 2 | 7 | 22 |
| `CT-web-win32-rc5` | 2 | 7 | 23 |
| `CT-desktop-darwin-rc5` | 2 | 4 | 18 |
| `CT-desktop-linux-rc5` | 2 | 5 | 18 |
| `CT-desktop-win32-rc5` | 2 | 4 | 17 |
| `CT-tui-darwin-0202` | 2 | 4 | 21 |
| `CT-tui-linux-0202` | 2 | 5 | 21 |
| `CT-tui-win32-0202` | 2 | 4 | 20 |
| `CT-cli-darwin-rc5` | 1 | 6 | 15 |
| `CT-cli-linux-rc5` | 1 | 7 | 18 |
| `CT-cli-win32-rc5` | 1 | 7 | 19 |

### 真实 Host 驱动与 CI

- **Web 远程后端**：从 `cli.mjs` 抽出 [`remote-fixtures.mjs`](../../scripts/lib/certification-drivers/remote-fixtures.mjs)，Web 与 CLI 共用真实 OpenSSH peer/连接拒绝、loopback 只读 SFTP 与 Windows guest SFTP/WSL Bridge 夹具；Web 对所选后端输出固定 `web-backend-{openssh,ssh-sftp,wsl-bridge}-*` allow/deny/零副作用检查，[`certification-execution.mjs`](../../scripts/lib/certification-execution.mjs) 仅在全部检查通过时接受后端证明。缺少 `sshd`/guest 等前提时返回 blocked/not-run，不生成 PASS。
- **Windows TUI**：`ACC-PLAT-007` 改为真实命名管道握手与受限 token 子进程拒绝（固定 `peer-rejected` + 零副作用），并分别观察无 `DSH_PTY_SESSION_ID` 的用户终端路径与受围栏 Agent 终端；`ACC-HOST-021` 扩展为逐 locale 的命令/状态/错误/确认/诊断语言回退检查，fallback 要求未知语言与恢复提示且不得声称 Ready；Windows 预检解析精确 runtime 的 `node-pty`/ConPTY。
- **Desktop provisioning**：新增 [`provision-desktop.mjs`](../../scripts/ci/provision-desktop.mjs)，固定下载官方 rc.5 macOS zip / Windows NSIS SHA-256，校验后解包或静默安装到调用方临时目录并输出 `DSH_CERT_DESKTOP_APP_<PLATFORM>`；Linux 明确返回不支持（上游无 Linux 制品）。Desktop 驱动新增 Linux `xvfb-run`/`lsof` 预检与需显式启用的 `DSH_CERT_DESKTOP_NO_SANDBOX=1`（仅测试 runner，默认关闭并在证据中记录）。
- **CI 矩阵**：`s66` 在 darwin/linux/win32 同作业内先跑 CLI 车道，再准备 Playwright、pinned TUI tarball、官方 Desktop 制品与 Windows disposable guest，执行 [`run-native-certification.mjs`](../../scripts/ci/run-native-certification.mjs) 逐用例覆盖 case/native/双制品/声明后端槽位并把封存记录并入同一平台索引；`gate` 按同一 profile 复算三平台联合覆盖。旧的独立 `s66-native` 作业已合并，避免出现 CLI 与 native 证据分属不同 shard 而无法联合复算。
- **P5 审计与 stale 制品**：全面盘点测试/认证入口（基线 402 个测试文件、39 个相关脚本入口）后修复了一个真实缺口——保留的 `.engineering/artifacts/dual/` 清单按 mtime 选取且只自校验，可能让旧提交或 dirty 构建通过独立 smoke/artifact 门禁。现在 [`artifact-parity.mjs`](../../scripts/lib/artifact-parity.mjs) 校验 provenance 必须与当前 clean checkout 的 commit/tree 一致，不匹配时明确失败并要求重新 `build:artifacts`。仍合法的 unit/fixture 源码导入与历史测量保留并分类。

### 工程验证

本地已通过：目标工程 vitest 套件（profile、certification、capability、artifact-parity、desktop/web/tui/cli 驱动与 workflow 测试）、`pnpm lint`、`pnpm typecheck`、`pnpm compat:check`、`node scripts/check-acceptance.mjs`、`acceptance:matrix`、`resources:check`、`docs:check`（本节提交前随文档门禁复核）。同提交三平台 CI 结果、封存记录数量、能力六关与 formal/acceptance 输出以最终候选提交的 CI run 与 `s66-coverage` 制品为准，本报告不把未取得的 CI 结果写成通过。

## 限制与未验证项

- **Enhanced 真实激活闭环未完成**：Web、Desktop、TUI 三个正式 Host 都没有可用的真实激活入口。出树插件无法替换上游启动控制：Node 宿主 CLI 没有向插件暴露受控重启/子进程启动接口；Desktop 的 host child 由 Electron shell 以自有 `ipc` 通道启动并校验事件形状（上游 `apps/desktop/src/host-process.ts`），插件无法注入私有 boot claim。按 `activation-v1` 与 ADR-0058，环境变量、磁盘 effective 文件、symbol 名称或普通重启都不能充当激活依据，因此未伪造 Enhanced 记录；该能力需要上游提供重启/插件启动接缝或维护者调整产品语义。
- **Linux Desktop 不可认证**：上游 `apps/desktop/scripts/desktop-publish-targets.ts` 与 `desktop-build-paths.mjs` 只支持 `mac-arm64`、`mac-x64`、`win-x64`，官方下载源也没有 Linux 制品；`CT-desktop-linux-rc5` 保持 BLOCKED，需维护者裁定该平台范围或上游增加 Linux 打包。
- **TUI 源码映射**：`SOURCE_MAPPING_UNVERIFIED` 固定保留；npm 发布证明提交 `55b33aea…` 与 ACC-HOST-017 基线 `cf77b3ee…` 相差 82 个提交，需要维护者发布前 ALIGN，不能由本 Agent 改名。
- **P5 审计残留边界**：Host 入口、安装、用例与能力调用均使用安装后的 packed 制品；但 Desktop/TUI 的若干平台补充探针仍从 workspace 构建的 `packages/adapters/lib/*` 加载底层平台适配器，而不是从 packed 内部 chunk 解析。它们不构成旧实现回退（缺少模块时 fail-closed），但未直接绑定当前 artifact 字节；后续应改为经由安装制品公开入口或显式 artifact 解析。
- **未完成的运行证据**：Enhanced 槽位（Web/Desktop/TUI 各平台）、Linux Desktop、Windows Desktop 与 macOS Desktop 的真实 native 结果依赖最终 CI 实际执行；本轮未把任何 BLOCKED/NOT_RUN 记录计为覆盖。
- **认证门禁状态**：当前 rc.5 profile 仍缺 Enhanced / Linux Desktop / TUI 认证，能力 completeness/consistency 与 formal certification 预期失败；`acceptance:evidence` 仍为非 PASS。`main` 全量 19 目标兼容矩阵与历史归档未改动。

## 后续事项

1. 维护者裁定 Desktop/Web/TUI Enhanced 激活是否需要上游提供受控重启/启动通道，或调整正式产品语义。
2. 维护者裁定 `CT-desktop-linux-rc5` 的平台范围（上游无官方 Linux Desktop 制品）。
3. 维护者对 TUI 0.20.2 npm ↔ source 映射给出发布前 ALIGN。
4. 在上述阻塞解除后，补齐 rc.5 profile 的 12 个目标、233 个要求槽位并重新生成能力目录、formal certification、acceptance 与同提交三平台 CI。
