---
schema: 1
id: ADR-0064
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0002","ADR-0009"]
amended_by: ["ADR-0071","ADR-0073"]
---

# ADR-0064：双完整 npm 制品、自包含发行与独立版本认证

状态说明：Accepted（Stage 5D 维护者授权，2026-12-12；依据 Round 4 ALIGN D01/D05、SP-26 LD-D-03/04 与 Stage 5C.2 双发行等价性证据）。

## 背景

ADR-0002 规定出树耦合策略（只允许包入口导入、精确 pin、升级 smoke），ADR-0009 把它变成代码契约（精确 allowlist、启动门禁、适配层）。当前只发布一个 scoped 包 `@dsh-electron/dsh-plugin-multi-root-workspace`，且默认替换 Provider 行。

新方向要求：同源码双完整 npm 制品（scoped 与 unscoped），两套制品都安全默认安装；同一 Profile 禁止双 Core 激活；完整制品自包含，不依赖 Lab 目录或外部实验 Core；本轮重构固定 DSH `0.2.2-rc.5`，其他版本后续独立认证，不直接继承旧兼容矩阵。

## 决策

1. **同一源码、两个完整制品。** `@dsh-electron/dsh-plugin-multi-root-workspace` 与 `dsh-plugin-multi-root-workspace` 由同一构建产生，文件集与行为除名称、包作用域与身份字段外等价；不得维护两份实现或两份配置。
2. **两套都安全默认安装。** 默认 patch 只插入管理面，不 disable/insert provider 行；Native 为默认；Enhanced 只能经受控冷启动激活。任何「装上就替换 Provider」的默认行为都不允许。
3. **同一 Profile 禁止双 Core 激活。** 两个制品、旧名包或同制品的两份副本在同一 Profile 内必须在 Core 激活前被拒绝或去重；拒绝发生在任何 owner、grant 或写入之前。
4. **自包含。** 制品不得依赖 Lab 目录、外部 Core 路径、运行时环境变量指向包外、或未声明的可选依赖；安装后仅凭包内容与声明的 peer 即可运行。
5. **本轮固定 rc.5。** 重构以 DSH `0.2.2-rc.5` 与 TUI source pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0` 为基线；其他 DSH 版本必须单独认证，不因旧矩阵包含而自动支持。
6. **兼容门禁仍是前置条件。** 精确 allowlist、混装检测与适配层继续存在；新架构下门禁的「安全相关行缺席」语义按 [ADR-0058](./ADR-0058-single-artifact-dual-activation.md) 调整，但不得放宽为警告。
7. **升级与回滚有界。** 升级保留 Store 与 Stored Grant，不产生混合代际；回滚只在 schema 兼容范围内成立，不兼容制品以 `core-schema-unsupported` 拒绝且不破坏既有 Store。
8. **名称是目标，不是预约。** 包名与作用域是发行目标，不代表公共 Registry 的占用承诺；发布前仍需维护者授权。
9. **不依赖上游接受。** 不提交上游 Issue/PR 作为交付路径；上游若未来提供接缝，按新版本独立认证，不回填旧结论。

## 备选方案

- **只发 scoped 包，unscoped 作为别名。** 不满足「双完整制品」的批准方向，且别名会共享同一份代码身份，无法独立安装验证。拒绝。
- **两个包各自维护分支。** 行为漂移与双倍验证成本，违反「同源码」。拒绝。
- **默认安装即替换 Provider（旧行为）。** 与 Native 默认、HMR 保留、native 入口不可拦截的事实冲突。拒绝。
- **把 Lab Core 作为可选依赖随包引用。** 违反自包含，安装后不可复现。拒绝。
- **沿用 29 版本兼容矩阵作为新架构承诺。** 旧矩阵是对旧 Provider 替换形态的验证，不覆盖新执行路径。拒绝。
- **在同一 Profile 允许两个制品同时激活。** 双 owner / 双 Store，无法保证单一真源。拒绝。

## 后果

- 构建与发布需要「同一源码 → 两次装配 → 等价性校验」，`pack:check` 与冒烟必须覆盖两套制品。
- 兼容范围短期收窄到 rc.5，已支持的其他版本用户需要等待独立认证；这是有意的证据边界。
- 名称切换涉及旧名冲突检测与迁移，旧名包必须被识别为冲突而不是静默共存。
- 回滚承诺受限：只能回滚到 schema 兼容版本，其余情形要求显式迁移或重装。
- 制品自包含使 Lab 与 PoC 目录永远不能成为运行时依赖。

## 相关文档

- [ADR-0002](./ADR-0002-upstream-coupling-policy.md)、[ADR-0009](./ADR-0009-dsh-compat-contract.md)：被修订的耦合与兼容契约。
- [ADR-0058](./ADR-0058-single-artifact-dual-activation.md)：双激活模式。
- [ADR-0065](./ADR-0065-composition-health-gate.md)：组合健康门禁。
- [兼容矩阵](../reference/compatibility-matrix.md)：旧矩阵的现状与适用范围。
- [构建、测试与发布](../development/build-test-release.md)：制品与门禁流程。
