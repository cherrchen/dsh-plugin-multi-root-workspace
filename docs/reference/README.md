# 技术参考（Reference）

English: [README.en.md](./README.en.md)

## 这里存放什么

稳定的参考资料，例如：

- configuration reference；
- API reference；
- schemas；
- protocols；
- file formats。

## 不应该存放什么

- Proposal 或 Target Design；
- brainstorming 与临时讨论；
- 开发计划；
- 尚未确定的设想。

这里只放已经确定、相对稳定的事实性参考内容。

## 当前状态

- [multi-environment-baseline.md](./multi-environment-baseline.md) — 多执行环境 G0 的可重复取证入口、公开工具接缝、SSH 兼容检查落点与待测 SFTP 原语清单。
- [multi-environment-control-plane.md](./multi-environment-control-plane.md) — 多执行环境 G1a 远端控制面：部署清单格式、远端记录域、`remote-1` IPC 入口、Host 侧准入与拒绝码。
- [multi-root-skills-seams.md](./multi-root-skills-seams.md) — 附加根 Skills 的 Session、原生 ID、Effective CWD、文件解析、Settings 与 Web 接缝源码事实及可复现原型方法。
- [auto-review-compatibility.md](./auto-review-compatibility.md) — Auto Review `0.2.1-rc.2` 的上下文、来源分类、工具调度时机与外部兼容接缝调研。
- [auto-review-0.2.2-migration.md](./auto-review-0.2.2-migration.md) — Auto Review 从 `0.2.1-rc.2` 之后到 `0.2.2-rc.5` 的版本拓扑、源码代际差异、被消费接缝变化与多基线分组结论。
- [multi-root-workspace-research.md](./multi-root-workspace-research.md) — 上游官方仓库 Workspace / Sandbox / 插件体系现状调研快照（master `c291e7961a`；§8 为"不改上游"机制的补充调研）。

## 推荐命名

使用小写中划线命名，例如：

```text
<topic>.md
```

- [dsh-0.2.1-migration.md](./dsh-0.2.1-migration.md) — DSH 0.2.1 三个上游 tag 的接口、安全不变量与 Worktree 约束审查。
- [dsh-0.2.2-migration.md](./dsh-0.2.2-migration.md) — DSH 0.2.1-rc.4、0.2.1-rc.5 与 0.2.2 各发布的接口与安全契约审查（sessionProjections 注入、工具执行拆分、additionalWritableRoots、Node 24 要求，rc.2 的 SandboxPreparationError、registerWritableRoot、workspaceFiles.search 与 dsh-error 共享基类，以及 rc.3 的新会话行 HOC 槽、`workspace.picker` Factory 与可选实验 bundle `dsh-deepseek-chat-import`）。
- [dsh-0.2.3-migration.md](./dsh-0.2.3-migration.md) — DSH `0.2.3` 行的接口与安全契约审查：`alpha.2` 的 Session workspace root 安全影响、`workspace-root/change` 事件、cordis 4.2 双根 API、客户端复刻变化、Node 24.22.3 与 Auto Review 联合集合扩展；`alpha.3` 的工具注册表 / `writeBytes` / side 会话 / React 19 / 动态 Client 包与 Slot DOM 根（`alpha.1` 源码对照保留，该发布不可启动、不纳入合同）。
- [dsh-0.3.0-migration.md](./dsh-0.3.0-migration.md) — DSH `0.3.0` 行的接口与安全契约审查：`alpha.1`/`rc.1` 两版同源、`dsh-tools` 的 environment→host 改名与 fail-open 风险、Session 状态迁入 `ctx.sessionData`、投影注册表对 provider 的注入依赖、SSH 隔离栈与 Auto Review 联合集合、OPS 维持 `0.2.*` 与沙箱内测试噪声；`rc.2` 增量（文档体系重构与 Computer Use 转正，消费接缝无行为变化、无适配分支）与 `rc.3` 增量（Computer Use 默认开启、approval timeout 与 chat preset 工具收窄，消费接缝无可适配行为变化）；`rc.4` 增量（bash 工具 `description` 在运行时可选、终端调用卡片模型随之调整，插件消费的接缝无行为变化、无适配分支）；`rc.5` 增量（pwsh 工具 `description` 执行期可省略、shell 调用卡片把转入后台任务的命令视为无终态，插件消费的接缝无行为变化、无适配分支；精确支持随 `v0.1.31` 发版）。
