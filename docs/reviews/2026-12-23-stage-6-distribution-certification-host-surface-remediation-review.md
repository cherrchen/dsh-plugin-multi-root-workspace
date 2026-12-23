---
schema: 1
id: review-2026-12-23-stage-6-distribution-certification-host-surface-remediation-review
type: review
status: recorded
lang: zh
date: 2026-12-23
baseline: a2f45b16294e30bdd7fa8aff4f427f3cef04e680
result: blocked
---

# S6-6 宿主认证阻塞整改自审记录（候选 `a2f45b1629`）

## 范围与结论

审查对象为 `feat/refactor-distribution-certification` 上候选提交 `a2f45b16294e30bdd7fa8aff4f427f3cef04e680`（tree `149294b31f614886e146c039f806204b73f9a8c6`）及其前序修复提交，覆盖 TUI 设置/命令入口、Desktop native 表面、Web/TUI native-only 声明、真实 Host 认证驱动、精确运行时隔离与封存记录。

**结论：本轮发现并整改的代码缺口已全部修复且通过对应门禁；S6-6 仍为 BLOCKED**，阻塞来自未实现 Enhanced、未执行的跨平台/support-matrix/真实远端责任以及 TUI 源码映射维护者裁定，而非本轮回归。

## 发现

### 第一轮：架构与实现一致性

1. **TUI 缺少真实业务与设置入口。** 原 `src/command.ts` 未注册 `tuiSettingsSections`，TUI 无法看到插件设置，键盘命令表也缺少冻结业务子命令。已注册 `multi-root-skills` 分区、补齐帮助表与 `revoke/sort/restore/confirm/cancel` 行为，真实 TUI 003/006/007/008/018 证言均封存通过。
2. **Desktop native 表面未被真实 UI 暴露验证。** 原真实 Desktop 观察只在首页检查 DOM；附加根行没有 open-in-app 控件，驱动也没有打开真实管理器 dialog。已在附加根行渲染宿主提供的 `OpenInAppAction`，并让驱动通过真实 dialog 临时附加根观察 reveal/open-in-app；Desktop 014 封存通过。
3. **Native-only 声明缺失。** Web/Desktop 客户端没有显式模式声明与重启指引，TUI 也没有 Native 限制文案。已用只读声明卡、`data-multi-root-mode` 与 TUI 设置标题如实声明当前生产 Host 仅提供 Native；没有伪造 Enhanced 入口。

### 第二轮：安全与授权审查

1. **指挥面没有新增授权旁路。** `revoke` 复用现有 Registry remove 写路径，`sort` 复用 Registry `move`，`confirm/restore/cancel` 无受信交互时直接返回固定拒绝且零写入，不构造第二套 Registry/Scope/Authority。
2. **Desktop open-in-app 沿用上游控制。** 对话框只传递宿主已有的 `OpenInAppAdapter`，不读取客户端路径、不构造启动命令；路径来自 Registry 视图中的规范根路径。
3. **认证运行时不再被仓库依赖污染。** 精确 DSH `0.2.2-rc.5` 运行时放在仓库外目录；测试驱动清理 PTY bridge EPIPE，避免清理阶段崩溃被误判为认证结果。

### 第三轮：验收与证据真实性审查

1. **TUI locale 结论按精确宿主能力收敛。** TUI `0.20.2` 只出厂 `zh/en`；驱动将其他 locale 作为安全降级/无裸键验证，不宣称八语 TUI 翻译；非 DSH kernel 缺席按命令响应而非输入回显判定。
2. **封存记录与候选身份一致。** 40 条真实封存 PASS 记录均绑定提交 `a2f45b1629`、tree `149294b31f6`、双制品 manifest 与精确运行时；`certification:check` 显示 40 条有效记录、52/559 槽位、0 冲突，未把部分记录外推为整目标认证。
3. **能力注册表没有从历史绿测生成 SUPPORTED。** `capabilities:generate --allow-not-run` 的四态仍为 55 UNVERIFIED；六关如实报告 completeness/consistency 失败。

## 证据与复现

- 修复提交链：`5f13ce02`、`f2676b8d`、`015c999e`、`0f5e4059`、`a2f45b1629`。
- 真实记录：Web Darwin 11 条、Desktop Darwin 10 条、TUI Darwin 13 条、CLI Darwin 6 条，全部为 native/seatbelt/scoped PASS；位于被忽略的 `.engineering/certification/`，记录摘要与归档可由 `pnpm certification:check` 复核。
- 门禁：`pnpm docs:check`、`pnpm lint`、`pnpm typecheck`、`pnpm test`（4 组全通过）、`pnpm acceptance:check`、`pnpm acceptance:test`、`pnpm acceptance:migration`、`pnpm acceptance:evidence`、`pnpm acceptance:matrix`、`pnpm acceptance:stage-exit --stage S6-6`、`pnpm pack:check`、`pnpm compat:check`、`pnpm workspace:check`、`pnpm imports:check`、`pnpm coverage:check`、`pnpm resources:check`、`pnpm resources:gate -- --static`、`pnpm smoke:packed:dual` 通过。
- 过程中发现并整改的回归：TUI PTY bridge 关闭后写信号触发 EPIPE；SSH 设置卡因 Native 声明行插在首位导致单测选择第一个 `.mrfw-skillsSettings` 失败；能力输入单测错误假设仓库永远无封存记录。

## 限制

- 未验证 Enhanced 激活（产品未提供入口）；未验证 Linux/Windows、support-matrix、真实 Windows B/C、WSL Bridge、真实 SSH 主机；TUI `SOURCE_MAPPING_UNVERIFIED` 保留。S6-6 与 Stage 6 均不满足正式关闭条件。

## 处置与复核

上述代码与测试缺口已整改并复跑对应门禁；未修改冻结目标、ADR 正文、冻结分母、历史 `migrationCommit`、公开 exports、默认关闭状态或存储格式；未提交到主分支、未合并、未打 Tag、未发布、未写 `accepted`。候选保持 `BLOCKED`，等待维护者对剩余跨平台/Enhanced/源码映射责任作出裁定。
