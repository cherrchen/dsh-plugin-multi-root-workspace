---
schema: 1
id: ADR-0065
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0014"]
amended_by: ["ADR-0070","ADR-0076","ADR-0083"]
---

# ADR-0065：组合健康门禁与不完整 Provider 组合的显式失效

状态说明：Accepted（Stage 5D 维护者授权，2026-12-12）。本决定把既有 fail-closed 要求落到可判定的组合状态上；「完整组合」的具体定义属于目标合同增量，受验证义务约束。

## 背景

ADR-0014 的品牌门禁解决「外来 provider 占用键」：任一外来 provider 时拓宽授权的行不启动、scope 为空。Stage 5C.2 的安全复验发现更强的缺口：混合或部分初始化组合（branded fs + native sandbox、branded fs + 缺失 sandbox）仍能继续返回授权判定，因为门禁按「单键是否 branded」判断，而不是按「组合是否完整一致」。

维护者要求：完整、匹配、可信的 Provider 组合才允许宣称 Ready；混合或缺失必须进入明确失效状态，禁止授权放宽。SG-03 已用真实负路径证明修复后的行为：mixed/partial 组合下 `evaluateAccess` 返回 `provider-brand-mismatch`、`allowed=false`，且状态不会伪装成双品牌。

## 决策

1. **Ready 是可推导声明，不是配置值。** 只有同时满足以下条件才允许对外声明 Ready（含 UI「运行中/已启用」语义）：Provider 组合完整、品牌/实现匹配、artifact 与 generation 一致、authority 可用、所需 Capability Set 已具备。
2. **完整组合要么全原生、要么全品牌。** Native：`ctx.fs` 与 `ctx.sandbox` 都是上游实现且未被插件替换；Enhanced：两者都是本插件品牌且来自同一 activation generation。禁止交叉。
3. **不完整组合进入显式失效状态。** 混合、部分初始化、缺失、schema 不兼容、artifact hash 不匹配时：不产生任何可授权运行态，授权判定返回可归因拒绝（`provider-brand-mismatch` / `capability-missing` / `core-schema-unsupported`），不写任何 marker 或 grant。
4. **禁止警告后继续。** 不得以「只记一条 warning 然后沿用旧 grant」处理组合异常；既有 read-write grant 也不得用于不完整组合。
5. **状态必须诚实。** 状态面必须分别报告 `brandedFs` / `brandedSandbox` / `sandboxProvider` / activation status / generation；不得在只有一半品牌时显示为已激活。
6. **恢复是显式动作。** 异常 Host 要么退出，要么保持 inert；恢复需要重新走受控冷启动或回到 Native 正常组合，不提供「热修复 provider」。
7. **门禁先于授权。** 组合判定发生在任何 grant 评估与工具 dispatch 之前；判定失败时不得到达 fs fence 或内核拼装。
8. **本决定不定义完整组合的枚举。** 「每个 Host × 平台 × Capability 需要哪些 provider/端口」由目标能力矩阵与合同增量定义，未列出的组合按不可用处理，不得推断为支持。

## 备选方案

- **按单键品牌判断（现状）。** SG-03 已证明会产生可授权的不完整组合。拒绝。
- **检测到混合后回退到 Native 语义。** 运行期回退等于热替换 Provider，且无法保证 Native 语义与当前 generation 一致。拒绝。
- **混合时保留只读、禁止写入。** 仍然是「以不完整组合提供授权判定」，且只读/可写的边界不可证明。拒绝。
- **把组合异常当作普通用户错误静默重试。** 会让失权窗口不可观测。拒绝。
- **在 UI 层拦截而不在执行层拦截。** 模型/工具可绕过 UI。拒绝。

## 后果

- 需要一份可执行的能力与组合矩阵；任何未覆盖组合默认不可用。
- 状态面与 UI 文案必须区分「未启用」「已请求未重启」「激活失败」「组合异常」，不能用单一指示灯。
- 负路径测试成为发布门禁的一部分：mixed、partial、missing、bad schema 都必须有真实工具级证据，而不是只测判定函数。
- 与 [ADR-0058](./ADR-0058-single-artifact-dual-activation.md) 的代际模型耦合：generation 不一致即视为组合异常。
- 恶意同 UID 代码直接改写存储仍不在威胁模型内（[ADR-0060](./ADR-0060-profile-identity-and-workspace-membership.md)）。

## 相关文档

- [ADR-0014](./ADR-0014-root-limit-and-provider-conflict.md)：被修订的品牌门禁。
- [ADR-0058](./ADR-0058-single-artifact-dual-activation.md)：双激活模式与代际。
- [ADR-0061](./ADR-0061-sqlite-authority-and-fencing.md)：authority 可用性与 fencing。
- [本地授权合同](../contracts/local-authorization.md)：INV-LOCAL-007/008/009。
- [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)：组合与能力矩阵的后续验证。
