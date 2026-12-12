---
schema: 1
id: ADR-0058
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0001","ADR-0014"]
amended_by: ["ADR-0071","ADR-0072"]
---

# ADR-0058：单制品双激活模式、代际生命周期与 Native 显式拒绝

状态说明：Accepted（Stage 5D 维护者授权，2026-12-12；依据 Round 4 ALIGN A1–A3 与 Stage 5C.2 双模式证据）。

## 背景

ADR-0001 与 ADR-0014 的默认形态是「插件替换 `fs-sandbox` 与 `sandbox` 两个 provider 行，品牌门禁决定何时缺席」。Round 1–4 证明这条默认路径有两个结构性代价：任何 plugin 层面的 provider 替换都会与同 Profile 的其他插件 HMR 冲突；且上游 native 入口无法在 composition 前可靠拦截外来 provider-replacing 包。

维护者批准改为 **Single Artifact, Dual Activation Modes**：默认 Native（保留原生 `ctx.fs` / `ctx.sandbox`），Enhanced 由用户显式开启并经受控冷启动激活完整 Provider Replacement。Stage 5C.2 在真实 Host 上验证了 Native 默认安装、Enhanced 冷启动、Desired/Effective 分离、真实 HMR、坏 overlay 恢复与兼容回滚。

## 决策

1. **单一制品、两种激活模式。** 同一份代码与同一套 Core 支持 Native 与 Enhanced；模式不是两个包，也不是两套业务逻辑。
2. **Native 为默认。** 安装后默认不改写 `fs-sandbox` / `sandbox` 行；`ctx.fs` / `ctx.sandbox` 保持上游实现，插件通过已验证的原生接缝实施授权（writable-root 注册、工具能力封顶、sandbox policy 收窄）。Native 允许按已证实的官方生命周期重启，但不做危险 core replacement。
3. **Enhanced 由用户显式开启。** 用户通过设置或命令表达 Desired Mode；完整 Core 只在受控冷启动路径激活（持久 intent → 正常退出 → 新 Host 装配 overlay → 品牌化 Provider）。运行期不热替换 Provider。
4. **保留其他插件 HMR。** Native 与 Enhanced 都不得关闭全局 HMR 或强制整个 Profile startup-only；Enhanced 的代价只作用于本插件 Core 的装配时点。
5. **五层状态必须可区分。** Profile 级 Desired Mode、Host 级 Effective Mode、Activation Status（pending / active / refused / inert）、Running Generation、实际 Capability Set 分别建模与可查询；不得用一个布尔或一个字符串同时表达。
6. **Native 不支持的授权合同必须显式拒绝。** 无法由原生接缝等价表达的合同返回可归因错误并携带所需模式（例如 `native-contract-unsupported` + `requiredMode=enhanced`），不得静默放宽、不得静默忽略、不得虚报生效。
7. **Enhanced 保留完整高级授权能力。** Enhanced 不是 PoC 最小 Provider 的能力集合：逐根逐工具限制、protectedHome、单次提权、嵌套 dispatch 收窄、远端与受保护路径语义都必须保留；不得以「PoC 没做」缩减生产合同。
8. **代际装配 exactly-once。** 激活 intent 与 generation 只能消费一次；stale generation、artifact hash 不匹配、坏 schema、用户取消都必须安全拒绝且不产生半激活或半品牌组合。

## 备选方案

- **默认完整替换（始终 B2）。** 与同 Profile 其他插件 HMR 冲突，且上游 native 入口不可拦截；作为默认即把已知风险强加给所有用户。拒绝。
- **整个 Profile startup-only（C 方案）。** 稳定但牺牲其他插件 HMR，属于产品行为变化，且不解决 native 入口问题。仅保留为最后兜底，不作为默认。
- **运行期热替换 Core / Provider。** Round 1–3 已证伪：无法在既有 Host 生命周期内安全换装。拒绝。
- **Native 静默降级为「近似合同」。** 会把只读根、工具封顶等安全边界变成不可验证的口头承诺。拒绝。
- **为 Enhanced 单独发一个包。** 违反单制品与「同一源码双完整制品」的发行约束。拒绝。

## 后果

- 两种模式的授权表达力不同，必须有一份可执行的能力矩阵与「拒绝清单」；用户会看到「此合同需要 Enhanced」这类明确失败，而不是静默行为差异。
- 需要组合健康门禁与状态面（[ADR-0065](./ADR-0065-composition-health-gate.md)）：不完整、混装或不可信的 Provider 组合不得宣称 Ready。
- Native 默认减少了与第三方插件的冲突面，但削弱了插件对某些 contracts 的执行力；这是已批准的取舍，不是缺陷，必须以合同与义务记录。
- Enhanced 需要每个 Host 都提供可用的激活入口与重启引导（Web/Desktop/TUI），Host 集成义务见 [ADR-0063](./ADR-0063-host-integration-and-acceptance-split.md)。
- 模式切换只改变 Effective Grant，不改变 Stored Grant（[ADR-0059](./ADR-0059-three-state-stored-and-effective-grants.md)）。

## 相关文档

- [ADR-0001](./ADR-0001-provider-replacement-scope.md)、[ADR-0014](./ADR-0014-root-limit-and-provider-conflict.md)：被本决定修订的 Provider 替换范围与品牌门禁。
- [ADR-0065](./ADR-0065-composition-health-gate.md)：组合健康门禁与显式失效。
- [本地授权合同](../contracts/local-authorization.md)：INV-LOCAL-007/008 的当前形态。
- [兼容矩阵](../reference/compatibility-matrix.md)：精确版本门禁的现状。
