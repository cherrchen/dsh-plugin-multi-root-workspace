---
schema: 1
id: ADR-0062
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0024"]
---

# ADR-0062：计划绑定的敏感操作确认凭证

状态说明：Accepted（Stage 5D 维护者授权，2026-12-12；依据 Round 4 ALIGN A4/A5 与 FR-02、SP-28B、Stage 5C.2 SG-01 证据）。本决定不规定凭证的 TypeScript 接口或 wire 编码。

## 背景

现状的 Registry 准入按操作类型与调用者身份判断，敏感变更（新增根、扩权、Fork、迁移确认）与普通设置共用「调用成功即生效」的路径。PoC 暴露两个问题：设置值可能被误当作授权输入；跨进程或重试时「确认过一次」无法与具体操作计划绑定，存在重放与范围漂移。

维护者批准：普通设置与实际授权分离；敏感业务变更由共享 Core 强制验证；确认凭证绑定具体操作计划。

## 决策

1. **设置不是授权。** 任何 settings 值（包括 Desired Mode、默认访问级别、UI 偏好）都不能单独产生、扩大或恢复授权；settings 编辑只经 Core 用例生效，且其结果不构成 grant。
2. **敏感变更必须携带确认凭证。** 新增根、扩权、Fork、迁移确认、接管后恢复写授权等操作，必须携带由 Core 针对具体计划签发的凭证；无凭证或凭证与当前计划不符时拒绝。
3. **计划绑定是强制的。** 凭证必须包含 `planDigest`，由 Core 对规范化后的操作计划计算；缺失即 `capability-invalid`，不匹配即 `capability-scope-mismatch`，且不产生任何记录变更。客户端不能自定义或省略 digest。
4. **一次性、事务内原子消费。** 凭证在同一事务内消费：恰好一次提交；并发重复消费返回 `capability-used`；提交前中断不消费、可重试；提交后中断不重复提交。
5. **消费标记不是判定源。** 凭证记录里的 `used` 字段只用于诊断与幂等，不得作为唯一判定；判定必须来自事务内的消费结果与当前 generation。
6. **凭证绑定 Profile 与 Store。** 凭证不能跨 Profile、跨 Store、跨 generation 使用；接管后旧凭证失效，需要新计划确认。
7. **单次 Full-access 提权独立。** `allowed-once` 提权（[ADR-0036](./ADR-0036-approved-escalation-override.md)）仍由 approval 结果产生，不能由确认凭证或设置伪造；反之，确认凭证也不能解除 `protectedHome`。
8. **UI 只呈现，不计算。** Host/UI 可以展示计划与后果，但摘要由 Core 计算；UI 不得裁剪、拼接或复用 digest。

## 备选方案

- **沿用「操作类型 + 调用者身份」准入。** 无法把确认绑定到具体计划，重放与范围漂移不可防。拒绝。
- **把 digest 交给客户端计算或允许省略。** 等于把校验交给被校验方；PoC 的 `capability-scope-mismatch` 负路径正是为此存在。拒绝。
- **提交后异步标记已消费。** 产生可重放窗口（SG-01 已证明事务前回滚不消费是正确形态）。拒绝。
- **用「用户已确认」布尔替代凭证。** 无法区分计划、无法绑定 Store、无法防并发。拒绝。
- **把敏感变更也放进普通 settings 写入。** 会让普通设置通道间接成为授权通道。拒绝。

## 后果

- 每个敏感用例都必须定义规范化计划与 digest 输入；计划内容变化即为新凭证。
- 多 Host 场景需要 Core 签发、follower 携带、owner 校验的闭环；跨进程测试成为常态。
- 需要明确「哪些操作属于敏感」，并以可执行清单而非注释维护；清单是合同增量的一部分。
- 幂等与重放语义必须在事务层证明，不能只靠应用层去重。

## 相关文档

- [ADR-0024](./ADR-0024-registry-operation-admission.md)：被修订的准入决定。
- [ADR-0036](./ADR-0036-approved-escalation-override.md)：单次提权。
- [ADR-0061](./ADR-0061-sqlite-authority-and-fencing.md)：事务、revision 与 receipt。
- [根注册表合同](../contracts/root-registry.md)：INV-REG-001/008。
- [本地授权合同](../contracts/local-authorization.md)：INV-LOCAL-006/009。
