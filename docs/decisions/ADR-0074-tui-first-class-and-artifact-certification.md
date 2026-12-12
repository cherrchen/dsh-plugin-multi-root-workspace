---
schema: 1
id: ADR-0074
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0063"]
---

# ADR-0074：TUI 一等公民与制品级认证

状态说明：Accepted（Stage 5D ALIGN OD-09，2026-12-12；维护者采纳「修正后的 I1：First-class TUI Support + Artifact-specific Certification」）。本决定补全 ADR-0063 的 TUI 范围与制品来源条款。

## 背景

ADR-0063 已把指定 dsh-TUI 列为正式 Host，并要求 Stage 6 交付全功能。但「全功能」的边界、GUI-only 功能如何映射、npm 制品与 source pin 的关系都没有成文规则。Stage 5C.2 在真实 PTY 下验证了 Settings、Follower 与命令面，但 npm tarball ↔ source pin 映射仍 UNPROVEN，全量设置、贡献清理与非 DSH kernel 未验收。

## 决策

1. **同为一级 Host。** 指定 `@deepseek-harness-tui/dsh-tui` 与 Web/Desktop 同级；当前开发基线 `0.20.2`，source pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0`。
2. **Stage 6 全业务能力。** 必须交付全部适用于 TUI 的业务能力、用户确认、配置项、生命周期与安全诊断；追求业务等价，不要求 GUI 交互形式一致。
3. **GUI-only 功能需等价入口。** 确实不适用的能力必须给出理由并获得维护者认可，不得自行缩减支持范围。
4. **共享 Core，不做第二真源。** TUI 经 Host Adapter 使用共享 Core；不建立独立 Registry、授权真源或安全判定逻辑。
5. **分离验收保留。** 不要求跨 Profile 联合运行；同 Profile 多 Host 遵循统一 Authority 与 ADR-0066。
6. **完整验证面。** Settings、命令、授权确认、模式激活、贡献注册与清理、插件禁用/卸载，以及非 DSH Kernel 下的安全缺席。
7. **三类身份分开记录。** Artifact Identity、Source Provenance、Runtime Compatibility 分别记录；支持矩阵绑定精确 npm 版本、制品摘要与实际运行证据。
8. **来源证明优先但不苛求。** 优先证明 npm tarball 与 source pin 的对应关系，但不强制第三方上游逐字节可复现；允许其他可信、可核验的来源证明。
9. **未证明即标记。** 来源映射未证明时标 `SOURCE_MAPPING_UNVERIFIED`；不得以源码测试冒充 npm 制品验证。允许对精确 npm 制品做完整认证，剩余来源风险须在发布前由维护者 ALIGN。
10. **版本独立认证。** TUI 后续版本不自动继承既有兼容证明。

## 备选方案

- **只支持 source build（I2）。** 来源清晰，但分发门槛高，与「一等公民」的可安装目标冲突。拒绝。
- **永久代表性切片（I3）。** 承诺与证据一致，但 TUI 用户会遇到未覆盖配置与清理缺口。拒绝。
- **立即承诺全功能、暂不验证来源（I4）。** 以声明替代证据。拒绝。
- **要求上游逐字节可复现构建。** 超出本产品可控范围，且会把交付阻挡在第三方工程实践上。拒绝作为强制要求。
- **TUI 独立授权实现。** 第二真源。拒绝。

## 后果

- TUI 验收矩阵需要覆盖业务等价、GUI-only 映射与清理，工作量上升。
- 制品来源成为发布前置：支持矩阵必须绑定精确 npm 版本与摘要；未证明时标 `UNVERIFIED` 并由维护者决定残余风险。
- TUI 与 Web/Desktop 共享 Core，行为一致性可复用测试；Host Adapter 的边界成为评审项。
- 非 DSH kernel 的缺席行为必须真实验证，不能推断。

## 相关文档

- [ADR-0063](./ADR-0063-host-integration-and-acceptance-split.md)：被补全的 Host 集成与验收分层。
- [ADR-0066](./ADR-0066-mixed-enforcement-hosts.md)：同 Profile 多 Host。
- [ADR-0073](./ADR-0073-production-artifact-isolation.md)：制品验证面。
- [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)：VOR-09、VOR-10。
