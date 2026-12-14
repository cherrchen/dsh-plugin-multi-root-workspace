---
schema: 1
id: target-lifecycle-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# 冷启动装配、组合健康与运行状态

## 范围与依据

E-06，引用 [TGT-LIFECYCLE](../contracts/behavior-v1.md)、[现行 Provider 接缝](../../reference/upstream-integration-seams.md)与 [Host 入口](./hosts-v1.md)。面向同一 Profile 下多个独立运行实例。切换一个 Host 不强迫其他 Host 立刻跟随。

## 目标规格

### 分离状态

```ts
type ProviderFact = {implementation:string|null; branded:boolean|null; generation:U64|null}
type State = {
  desired:{mode:Mode; version:U64; explicit:boolean}
  effective:Mode|null
  activation:'absent'|'pending'|'assembling'|'active'|'refused'|'inert'
  health:'starting'|'ready'|'degraded'|'invalid-composition'|'unavailable'
  running:{run:Id; generation:U64; activation?:Id; artifact:Hash; compositionEpoch:U64}|null
  providers:{fs:ProviderFact; sandbox:ProviderFact}
  protection:readonly Protection[]
  verified:{context:Hash|null; capabilityEpoch:U64; enabled:readonly string[]}
  authority:{role:'owner'|'follower'|'none'; gen?:U64; connected:boolean}
}
```

desired 由 Profile 设置版本化，其他按 HostRun。pendingRestart 从差异、待生效安装或合法待消费意图计算；activation=pending 不抹去当前 running。effective 取实际正常装配，失效时为 null 并保留 lastObserved 诊断。running.generation 由启动协调器按实例分配，区别于 Store gen。状态读取重算组合，包含 fs/sandbox 类型、双方品牌、各自 generation、制品、缺失能力与原因；禁止缓存 ready 字段授权。

| 检查顺序 | 通过判据 | 不通过 |
| --- | --- | --- |
| 起动前 | 解析真实安装、单一身份、精确版本及四维兼容 | 不创建 Core，诊断 duplicate-core 或 core-schema-unsupported |
| Native | 原生 fs-sandbox 与 sandbox-local 的装配来源、实现身份、当前引用、结构探针全匹配；无残余 overlay/claim | 仅无品牌不能证明原生，unknown 即 invalid |
| Enhanced | 冷启 claim 与两 Provider 持有相同私有 boot 引用，artifact、Core、HostRun、activation、generation 全等 | missing、partial、mixed、mismatched 即 invalid |
| 生命周期 | 当前实例未退出、入口与拒绝 guard 都有效，装配未被撤换 | inert，不允许调用 next |
| Authority | 当前连接、任期及绑定均可证明 | degraded，按失权规则收紧 |
| 强制能力 | [Mandatory](./capabilities-v1.md) 全部实际可用 | unavailable；可选能力缺失仅摘除能力 |
| 操作 | 每次准入复查上列、操作专属条件及当前授权 | 拒绝该动作，不把 Ready 当票 |

### 每个受管域的保护状态

Protection 使用 [E-03](./ports-v1.md) 的只读投影。Stored Configuration 从共享 View 读取，Host Effective Protection 从本机实际执行入口和当前登记版本推导。按运行实例、Key、活会话、限制与能力版本关联。收到新状态、服务失效或切换策略时撤销过期投影。状态字段不得驱动放行。

| 可核验条件 | 投影 | 可执行边界 |
| --- | --- | --- |
| 干净 Native 首次激活前或安全退役后 | inactive，已登记项注明保护未生效 | 仅原生权限 |
| 受管入口封闭且正在绑定 | pending | 不发附加权限，不宣称已保护 |
| 已登记 protect 或 both，限制实际安装且覆盖全部相关入口 | effective，列出受保护范围及拒绝项 | 按最新策略逐次准入。仅拒绝危险操作也须证明拒绝有效 |
| 旧图失效、断连或清理中，且已证持续封闭 | fenced，标明限制或清理原因 | 停新正权限，持续拒绝，允许已准入原操作完成，存量进程按 CD-A09 |
| 状态缺失、证据过期或不能核实封闭 | unknown，不显示保护生效 | 无法证实失效安全的受管路径禁止发布或须隔离退出 |

纯正权限域无额外保护声明，不以空 protection 数组推断安全。Ready 只回答运行健康，不能替代任何一行判断。正常模式切换 pending 仍按旧运行实例实际状态显示。

### 实例登记与运行绑定

Coordinator 的 run 表追踪启动与退出，不能据此判断谁仍能执行。真正影响限制提交的是 [Owner 登记](./storage-v1.md)。以下前置同时适用于 Native、Enhanced、Owner 自用、Follower 和再次连接。

1. **确定管辖。** 干净 Native 可保留原生行为，加载管理行、查询或仅持共享设置不产生执行资格。首次交付可用策略、注册、委托或声明实施限制前封住对应消费路径。旧运行残留未清或已替换 Provider 不属于干净实例。
2. **先登记再发布。** 对确定的增量或限制域按 [E-05](./execution-v1.md) 认证登记。即使只有只读限制也须登记。只有版本与已装配入口一致、无 closing 且答复有效才开放。失联、注销和崩溃均不自动撤销责任。
3. **分别固定两个引用。** HostLifecycle.inspect 在同一稳定装配期间取实际 fs 和 sandbox，分别核对服务来源、当前对象和安装摘要，引用只存本机。须能验证代理指向同一实例；构造器名称、共享 effective 文件和客户端字段不足。Native 两端无激活代次，Enhanced 两端须对上本次 claim。状态中未知字段用 null，保留各自的观测结果。
4. **区分版本。** running.generation 标记冷启；组合或 guard 变化立即废止 compositionEpoch 及其能力。verified.capabilityEpoch 随能力依据变化而推进，即使两个服务对象未换。Store gen 仅标识 Authority 任期。任一变化先关闭旧准入，作废用于新准入的旧 Stamp、未准入项和屏障证明；重连重新验证，不把相同摘要当连续性。按[限制提交](./execution-v1.md)复核后才对外开放。无法将远端引用失效与新准入排序时，该路径仍阻塞。

[双向样本](../../reports/2026-12-13-stage-5e-vor-02.md)中 Native 的 providerGeneration 为 null，Enhanced 为 1，共享状态却均报 1。两侧固定写结果不同可检验分端能力，不能证明 attach 时的身份和整个运行期间的连续性。

### 转换与恢复

| 事件 | 当前实例与动作 | 恢复前提 |
| --- | --- | --- |
| 安装、启用、无偏好迁移 | 默认仅管理行，Native starting；旧数据 pending 独立呈现，不阻塞 Host 启动 | 组合与安全前置满足；不兼容项一次通知并常驻诊断 |
| 显式切模式 | activation pending，原 effective 与 health 不变 | 正常退出及受控冷启动；取消只取消该意图 |
| 正常退出、再启动 | 关闭输入、观察者和资源，释放本任期；Desired 保留 | 新实例新证明；Enhanced 每次新 claim |
| 更新或回滚 | 新安装 staged，旧运行代际只用已验证旧图；出现混装立即 invalid | 核对四维和运行依赖，冷启后切换 |
| 明确结束或禁用 | 核实用户意图与限制范围，先封入口、撤注册与投影，取消未准入待办，保持必要 deny 到安全退役 | 原生无残留或冷退出，禁止热卸保护 |
| 明确卸载 | 受控管理路径先锁闭再退役安装身份，记录 uninstalled(profile,store,install,epoch)，清理贡献、连接和临时 overlay | 保留受保护数据，失去连续安装证明也按重装处理 |
| 重装 | activation inert，不恢复旧授权 | 用户重验计划，原子消费确认后解除退役，再完整装配 |
| 失权或断连 | health degraded，丢弃正缓存与旧任期凭据 | 重新握手、复核任期与能力、必要恢复确认。Ready 不转移终端归属，也不证明旧范围已清空，按 CD-A09 判定 |
| 异常组合或服务被替换 | 同步使旧 compositionEpoch 失效、封派发与句柄、清空可用能力，health invalid-composition | 仅显式健康冷启；退出前不可通过回填字段恢复 |

### 异常撤除及退出的观测

按 [LC-2 至 LC-4](../contracts/behavior-v1.md#tgt-lifecycle) 逐域区分执行控制、增量消费能力和 Owner 退役凭据。复用原投影，不增加持久状态。

| 事实 | 本端处理 | 其他端与恢复 |
| --- | --- | --- |
| 仅无关插件 HMR | 本代继续工作。触及依赖时按实际绑定变化作废旧版本，先停冲突入口 | 唯一依赖不可替换时保留旧图待冷启 |
| Core 部分失效、异常移除中 | 能控入口同步失活，保留拒绝。封闭有证才报 fenced，未知报 unknown | 失去观测撤去 ready 与 effective，显示最后已知原因和原生权限风险 |
| 宿主强制撤除全部相关控制 | 依 LC-3 界定后继动作，继续可做的清理。既有受管队列不得转交 | 无活证明保留 unknown 与 uncertain。仅在确认结束及原生无残留后才投影 inactive |
| 进程强杀 | 不等待死进程写退出标记，未完成的冷启 intent 不作成功消费 | 核实实际死亡及可代执者，未证不清风险，不自动重启或接管旧授权 |

显式结束一个域不等于整个运行退出。仍在服务的其他域继续使用各自的版本。离线卸载不能补造用户意图或清退证明。重连先按 [E-04](./storage-v1.md) 核对风险，再按对应恢复流程重新绑定。

## 失效与限制

这里只根据受信观测计算状态，不承担实际装配或执行。不能证明拒绝入口有效时，未承诺的域不得宣告生效。仍能控制的已有责任须保持封闭，不能退回未激活免责。切换、重启和卸载事件只表示已核验的结果。

## 验证与追踪

VOR-02/03/20/22/24。冻结 activation.ts:74 起为已有验证点，management.ts:1060 的文件存在检查不足以证明全部离线生命周期。冻结 evidence/stage5c2/results/safety-composition/composition-summary.json 中 mixed/partial 的判定均拒绝 provider-brand-mismatch，brandedFs=true、brandedSandbox=false 却报 status=ready。此 SG-03 反例须同时核对状态纠正、真实工具零副作用和显式冷恢复；样本未执行真实工具。对照[冲突测试](../../../tests/provider-conflict.spec.ts)与[运行协议](./execution-v1.md)复核恢复。
