---
schema: 1
id: ADR-0063
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0005"]
amended_by: ["ADR-0074"]
---

# ADR-0063：Web/Desktop/TUI 一等公民与验收分层

状态说明：Accepted（Stage 5D 维护者授权，2026-12-12；依据 Round 4 ALIGN D06、Stage 5C.2 SG 的 Web/TUI 分离调整与 HOST-01/HOST-02 证据）。

## 背景

ADR-0005 把客户端定为出树 Web client 半部（Connection RPC + `sidebar.footer.action`）。产品随后增加了 Desktop，并要求指定 DSH-TUI（`@deepseek-harness-tui/dsh-tui`，source pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0`）成为一等公民。Stage 5C.2 暴露一个实际约束：固定 TUI 启动器硬编码 `dsh-tui` profile，Web 与 TUI 的 Profile 不共享 Store，且无模型凭据时 TUI 内无法发起真实模型工具调用。

维护者批准：Web、Desktop、指定 TUI 都是正式支持目标；Web 与 TUI 分离验收，不要求不同 Profile 共享 Registry 或完成 Web Owner + TUI Follower 联合链路；Desktop 共用 Host/业务能力可由 Web 验证替代，Desktop 专属行为仍保留独立验收义务。

## 决策

1. **三个正式 Host 目标。** Web、Desktop 与指定 dsh-TUI 都是支持目标；TUI 是一等公民，不是附属客户端。
2. **共享 Core，Host 只做 Adapter。** 三者使用同一身份、Registry、authority 与用例；Host Adapter 负责渲染、输入与激活入口，不得各自实现授权判定或持有独立 grant。
3. **Host 权威由 Host 派生。** Profile、Session origin 与 authority 键必须来自 live Host 状态；不接受客户端指名的 root、cwd 或 store。
4. **Web 与 TUI 分离验收。** 不要求两个不同 Profile 共享 Registry；不把「Web Owner + TUI Follower 同一运行链路」作为准入条件。各自必须在真实 Host 上完成自己的轨迹（设置、命令、授权变更、真实工具允许/拒绝）。
5. **Desktop 验收分层。** Desktop 与 Web 共用的 Host/业务能力可由 Web 证据替代；Desktop 专属的启动、窗口、原生集成、生命周期与隔离 profile 行为仍须独立验收，不得由 Web 推断。
6. **TUI 范围分阶段。** 本阶段要求 TUI 的真实 Settings 渲染/编辑/持久化/重启回显、Scene/Dialog 代表性交互、命令面授权变更与清理；全功能、全部配置项、非 DSH kernel 缺席与托管 Dialog ceiling 属于后续阶段义务，未完成前不得宣称。
7. **激活入口按 Host 提供。** Enhanced 的 Desired Mode 设置、重启引导与激活入口必须在每个正式 Host 可用；缺失入口的 Host 只能声明 Native 能力，不能静默假设用户会切模式。
8. **未验证不等于支持。** 未在真实 GUI/PTY 上执行的行为标 `NOT_RUN`，不得用拆分 lane、mock、容器或另一平台替代。

## 备选方案

- **只支持 Web，TUI 视为第三方。** 与「TUI 一等公民」的批准方向冲突，且会让 TUI 用户面对无授权的插件。拒绝。
- **要求跨 Profile 共享 Registry 以打通 Web+TUI。** 会把 Profile 隔离降级为可选，且需要新的授权语义；维护者已明确不要求。拒绝。
- **用 Web 证据替代全部 Desktop 行为。** 会虚报 Desktop 生命周期与原生集成。拒绝。
- **每个 Host 各自实现授权。** 制造多真源。拒绝。
- **现在承诺 TUI 全功能。** 当前只有代表性切片证据；承诺会超出证据。拒绝。

## 后果

- Host 验收矩阵从「Web 为主」变为「三 Host × 各自轨迹」，证据量与 CI 成本上升。
- TUI 的 Profile 绑定成为显式产品约束：用户需要在同一 Profile 内操作才能看到同一份授权，跨 Profile 不共享。
- Desktop 专属行为长期以 `NOT_RUN` 形式存在，必须由验证义务登记表持续跟踪，不能静默消失。
- Host Adapter 的「不得持有授权」成为评审检查项。
- 需要每个 Host 的激活入口与重启引导，否则 Enhanced 在该 Host 上不可用。

## 相关文档

- [ADR-0005](./ADR-0005-out-of-tree-client-transport.md)：被修订的客户端通道决定。
- [ADR-0006](./ADR-0006-client-ui-host-tokens.md)：客户端 UI 复用宿主 token。
- [ADR-0058](./ADR-0058-single-artifact-dual-activation.md)：双激活模式与重启引导。
- [ADR-0061](./ADR-0061-sqlite-authority-and-fencing.md)：Host 派生权威与 IPC。
- [Files 浏览合同](../contracts/files-browsing.md)：Host 侧浏览与失效语义。
