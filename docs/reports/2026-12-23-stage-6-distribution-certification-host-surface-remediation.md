---
schema: 1
id: report-2026-12-23-stage-6-distribution-certification-host-surface-remediation
type: report
status: recorded
lang: zh
date: 2026-12-23
baseline: a2f45b16294e30bdd7fa8aff4f427f3cef04e680
result: blocked
---

# S6-6 宿主入口与制品认证阻塞整改报告（Darwin 精确候选）

## 范围与结论

本轮在分支 `feat/refactor-distribution-certification`、候选提交 `a2f45b16294e30bdd7fa8aff4f427f3cef04e680`（Git tree `149294b31f614886e146c039f806204b73f9a8c6`）上，继续整改 S6-6 的真实 Host 认证阻塞。冻结目标、已接受 ADR、验收分母、授权模型、存储格式和公开合同未修改。

**结论：S6-6 仍为 BLOCKED，未满足正式关闭条件。** 已修复的宿主入口和认证执行器使四个 Darwin 精确目标的全部必需用例获得真实封存 PASS 证据；但 Enhanced 激活入口仍未实现，alias 制品与其他声明后端槽位未执行，Linux/Windows、support-matrix、真实 SSH 主机和 TUI 源码映射仍未验证，19 个认证目标均为 0/19、certification=false。

## 验证环境

- Darwin arm64（`Darwin 24.6.0`），Node `v24.22.3`，pnpm `11.25.0`。
- 精确 DSH `0.2.2-rc.5` 隔离运行时位于仓库外 `/tmp/dsh-cert-runtime-rc5`，避免仓库祖先 `node_modules` 污染宿主包解析；本地按精确版本补装四个 SSH optional peer 以运行 `ACC-PLAT-018`。
- 精确 TUI `@deepseek-harness-tui/dsh-tui@0.20.2` npm tarball：SHA-256 `f289a94805d4e233c64ff5faa3be3dc2f3652581bf73f0f906182ec3a7449ba3`；`SOURCE_MAPPING_UNVERIFIED` 固定保留。
- 真实 Desktop 应用 `/Applications/DeepSeek Harness.app`，版本 `0.2.2-rc.5`。
- 双制品构建 key `a54c91b1d617303bf8fb6d6a1a9b39df023ff0d61e53209c6332eae9806be7f3`，归一清单 557 成员，归一化比较摘要 `8007ab4d5ad113a424346296e9996a3e083f294cd8bde29d58731f06c60e7dd5`；scoped/alias tarball SHA-256 分别为 `40c2b656ed618b3ef4cae056ba1a02e6afaa520c69b7be01ab65bbdafa118938` / `ffdd45d4f84475e466b9f933b75e606fef43cd93f14f8c600d882e7d3ea9a1c1`。

## 结果与证据

### 生产入口与宿主表面

- TUI：`src/command.ts` 通过软注入 `tuiSettingsSections` 注册 `multi-root-skills` 设置分区，标题如实声明 Native-only 与模式变更需重启；帮助表补齐 `revoke/sort/restore/confirm/cancel`；`revoke` 复用 remove 写路径，`sort` 复用 Registry `move`，`restore/confirm/cancel` 在没有受信本地交互时返回固定拒绝且零写入。
- 客户端：设置卡与触发按钮声明 Native-only 激活事实；Workspace Folders 对话框附加根行在宿主提供 open-in-app 适配器时渲染上游 `OpenInAppAction`；`data-multi-root-mode="native"` 仅声明真实提供的模式。
- 认证驱动：TUI 命令响应等待与根列表比较归一化，实时响应取最新错误块，PTY bridge 关闭时容忍 EPIPE；TUI `0.20.2` 仅将 `zh/en` 作为本地化要求，其他 locale 验证安全降级，非 DSH kernel 按命令响应而非输入回显判定缺席；Desktop 通过真实面板 dialog 与临时附加根观察 reveal/open-in-app。

### 封存认证结果（候选提交 `a2f45b1629`）

40 条真实封存 PASS 记录，均为 native 模式、seatbelt 后端、scoped 制品：

| 目标 | 已封存用例 | 要求槽位覆盖 |
| --- | --- | --- |
| `CT-web-darwin-rc5` | 11/11 | 14/21 |
| `CT-desktop-darwin-rc5` | 10/10 | 13/18 |
| `CT-tui-darwin-0202` | 13/13 | 16/21 |
| `CT-cli-darwin-rc5` | 6/6 | 9/15 |

`pnpm certification:check`：有效记录 40 条，0/19 目标认证，52/559 槽位覆盖，0 冲突；缺失槽位为 Enhanced、alias 制品与其余声明后端。`pnpm acceptance:evidence` 仍为 `NOT_RUN`、0/287、`certification=false`。`pnpm capabilities:generate --allow-not-run` 生成 4 个上下文、220 条规则、7 条证据，能力四态为 `SUPPORTED=0 CONDITIONAL=0 UNSUPPORTED=0 UNVERIFIED=55`，六关因 completeness/consistency 失败。

### 工程门禁

通过：`pnpm docs:check`、`pnpm lint`、`pnpm typecheck`、`pnpm test`（4 组全部通过）、`pnpm acceptance:check`、`pnpm acceptance:test`、`pnpm acceptance:migration`、`pnpm acceptance:evidence`、`pnpm acceptance:matrix`、`pnpm acceptance:stage-exit --stage S6-6`、`pnpm pack:check`、`pnpm compat:check`、`pnpm workspace:check`、`pnpm imports:check`、`pnpm coverage:check`、`pnpm resources:check`、`pnpm resources:gate -- --static`、`pnpm smoke:packed:dual`。`acceptance:stage-exit` 的 PASS 仅覆盖本地登记/共享逻辑门禁，明确 `certification=false`。

## 限制与未验证项

- Enhanced 激活入口未提供，Native-only 证据不得外推；`enhanced` 槽位保持缺失。
- 仅执行 scoped 制品、seatbelt 后端；alias 制品、`flock`、`sqlite-wal`、`unix-socket`、`openssh`、`ssh-sftp` 等声明后端槽位未覆盖。
- Linux/Windows 原生运行、support-matrix 29 版本、Windows B/C 发起端与 WSL Bridge、真实 SSH 主机与凭据未执行。
- TUI `SOURCE_MAPPING_UNVERIFIED` 保留，等待维护者独立裁定。
- 未推送、合并、打 Tag 或发布；未写 `accepted` 或修改 Stage 6 关闭状态（修复已提交到 S6-6 开发分支本地）。

## 后续事项

- 由维护者裁定 Enhanced 激活预期与 TUI 源码映射处置；在此之前不得生成 SUPPORTED 或关闭 S6-6。
- 在真实 Linux/Windows/support-matrix 和远端宿主补齐其余 19 个目标的真实运行证据，并执行同提交三平台 CI 与最终 gate。
