---
schema: 1
id: ADR-0066
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0025"]
amended_by: ["ADR-0076","ADR-0083"]
---

# ADR-0066：共享授权合同与按 Host 能力准入（异构 Host 共存）

状态说明：Accepted（Stage 5D ALIGN OD-02，2026-12-12；维护者采纳「修正后的 B1」）。本决定取代草案中的「活跃 Host 全局能力交集」：交集会让一个 Native Host 降低 Enhanced Host 的执行能力。

## 背景

双模式引入后，同一 Profile 可以同时被 Native 与 Enhanced Host 打开。ADR-0025 定义了多 Host 共享单一 Registry 权威与 follower 准入，ADR-0061 把介质、IPC 与代际具体化，但都没有回答：

- 同一 Profile 内不同模式 Host 并发时，谁可以判定授权？
- 较弱 Host 是否会成为绕过共享限制的入口？
- 新增安全限制时，尚未具备执行能力的 Host 如何处理？

Stage 5C.2 用同模式双 Host（owner/follower、接管）与单 Host 混合 Provider 负路径取得了证据，但异构 Native/Enhanced Host 并发未测。草案曾推荐「Profile 有效授权取活跃 Host 交集」，ALIGN 否决该形态：它会把「一个 Native Host 加入」变成对 Enhanced Host 的降级。

## 决策

1. **共享授权合同。** 同一 Profile 的 Native/Enhanced Host 并发共享唯一 Registry、Authority、Stored Grant 与 Workspace Membership（WorkspaceKey 见 ADR-0067）；模式不同不产生第二真源、不复制 grant。
2. **按 Host 能力准入。** 每个 Host 在 attach 时发布 Enforcement Capability，由可信运行时验证并绑定 Host Identity、Effective Mode、Provider Composition 与相关 Generation；不接受客户端、模型、配置文件或环境变量的自我声明。
3. **操作准入是四重合取。** 每次调用必须同时满足：共享授权合同、Workspace Membership、实时 Authority 准入、本 Host 的 Enforcement Capability。任一不满足即拒绝该调用，返回可归因原因（如 `capability-unsupported-on-host` + 所需能力），不得静默放宽或降级为更宽权限。
4. **不做全局能力交集。** 不因 Native Host 加入而降低 Enhanced Host 的独立执行能力；较弱 Host 的拒绝只作用于它自己执行的调用。Profile 的有效授权仍是共享 Stored Grant 的函数，不是活跃 Host 能力的函数。
5. **Owner/Follower 与 Mode 正交。** Native Host 可以是 Authority Owner 并为 Enhanced Follower 提供权威服务，但不会因此获得自身不支持的执行能力；反之亦然。接管规则只随 generation 变化。
6. **共享负授权对所有相关 Host 生效。** 只读根、撤销、受保护路径、拒绝边界等负授权必须跨 Host 生效，不能因某 Host 能力不足而消失；能力不足的 Host 必须拒绝相关调用，而不是放行。
7. **限制传播先阻断后生效。** 新增或变更安全限制时，必须保证能力不足的 Host 在限制生效时已被安全阻断（拒绝相关操作或保持 inert）；无法保证时，拒绝该变更或要求先处理不兼容 Host。不得让「旧 Host 尚未更新」成为放宽窗口。
8. **状态分离展示。** Desired Mode 是 Profile 级意图；Effective Mode 与 Capability Set 是 Host 级运行事实；分别展示，不得合并为单一状态或单一指示灯。
9. **强制验收。** 真实 Native/Enhanced 异构并发、双向 Owner/Follower、跨 Host 撤权、能力失效、限制传播与模式切换必须验证（VOR-02）；单 Host 混合 Provider 实验不能替代。

## 备选方案

- **活跃 Host 全局能力交集（草案推荐）。** 会让 Native Host 的加入降低 Enhanced Host 的执行能力，且把「Profile 有效授权」变成随活跃 Host 波动的量。拒绝。
- **独占 Enforcement Host 锁（B2）。** 最安全、实现简单，但同一 Profile 在 Web/TUI/Desktop 间切换会互相阻塞。拒绝。
- **禁止异构 Host 并发（B3）。** 直接破坏 TUI + Web 并行使用。拒绝。
- **统一到最弱 Host 能力下限（B4）。** 一个 Native Host 会长期拖低整个 Profile。拒绝。
- **由客户端或模型声明能力。** 不可信，等于把准入交给被准入方。拒绝。
- **能力不足时回退到 Native 语义。** 运行期换装与语义漂移，无法证明与 generation 一致。拒绝。

## 后果

- 需要可信的能力验证与发布机制：谁验证、如何绑定 generation、如何防止伪造与陈旧声明。
- 同一操作在不同 Host 上可能得到不同结果（Native 拒绝、Enhanced 允许）；UI 必须按 Host 解释原因与恢复路径。
- 限制传播成为变更管理的一部分：新增限制前要处理不兼容 Host（升级、阻断或下线），否则必须拒绝变更。
- 共享负授权的一致性需要跨 Host 编排测试，不能只测单 Host。
- Authority 与 Mode 正交意味着「Native Owner」是合法状态；状态面不能把 Owner 与 Enhanced 混为一谈。
- 与 ADR-0058（模式）、ADR-0061（authority/fencing）、ADR-0065（组合门禁）共同构成执行面。

## 相关文档

- [ADR-0025](./ADR-0025-shared-registry-authority.md)：被本决定补全的多 Host 共享模型。
- [ADR-0058](./ADR-0058-single-artifact-dual-activation.md)：双模式与五层状态。
- [ADR-0061](./ADR-0061-sqlite-authority-and-fencing.md)：Authority、IPC 与代际。
- [ADR-0065](./ADR-0065-composition-health-gate.md)：组合健康与显式失效。
- [ADR-0067](./ADR-0067-workspace-identity-extension.md)：WorkspaceKey 与成员/授权隔离。
- [本地授权合同](../contracts/local-authorization.md)：INV-LOCAL-007/009。
- [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)：VOR-02。
