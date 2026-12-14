---
schema: 1
id: target-core-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# 共享领域模型与身份

## 范围与依据

E-01/02。输入为[目标行为](../contracts/behavior-v1.md)、[领域基线](../../reference/domain-model.md)、[现有依赖](../../reference/implementation-dependencies.md)与 [ADR-0057](../../decisions/README.md)。组织原则是让每个副作用有可替换的边界，保持领域判定唯一。

## 目标规格

### 聚合与寿命

| 类型与唯一键 | 字段和约束 | 创建、失效与归属 |
| --- | --- | --- |
| Profile(profileId) | 运行时 locator、物理锚、bindingEpoch、storeId、Desired 版本 | Host 解析后由 Identity Index 绑定；名称为可变属性。rebind 换 epoch、废旧连接；删除留退役记录 |
| Store(storeId) | 随机不可复用 ID，schema、generation、revision、phase | 单 Profile 独占，索引只协调。Registry 是授权聚合，回滚不换 ID |
| SessionOrigin(hostRun,sessionId,sessionEpoch) | header.cwd 原字符串、Profile 绑定、Agent 关联，effectiveCwd 单列 | live 对象产生，销毁即失效，ID 重用产生新 epoch。缺 session 的上游策略回退仅走原有非面板路径，不创造 Registry 身份 |
| WorkspaceKey | storeId + primarySpelling；逐字节无大小写折叠、无 Unicode 归一、无 realpath | Store 内唯一，空集合保留，主根换拼写创建另一键。拒绝无法无损编码的字符串 |
| Root(rootRef) | 不变的本地目录引用、可信物理锚或待补录标记 | 可多处引用；无访问级别，变目标创建新引用，不更新其他引用 |
| Membership(key,memberId) | rootRef、登记拼写、alias、aliasId、addedAt、序位、skillsEnabled | add 建立；refresh 派生可用性，remove 结束。重加不复用旧生命周期 |
| Grant(key,memberId) | 唯一 Stored、授予 canonical、锚关联、grantEpoch | 授予时固定；改访问级别更新 epoch；撤销删除，原标识永不再发 |
| Authorization Incarnation | bindingEpoch + key + memberId + grantEpoch + availabilityEpoch；远端另含 bindingDigest、部署代次 | Owner 在可用性丢失/恢复时换运行 nonce，接管也换；refresh 不写库。旧节点、下载、缓存即使路径相同也过期 |
| Revision / Generation | Store 内单调 64 位整数，线传规范十进制串 | 前者排序授权提交，后者隔离 Owner 任期。Host runningGeneration、activationId、配置版本各自独立，不拿 PID 或时间戳替代 |
| ExecutionSnapshot(runRef) | 发起 Host、Session、Key、环境、call、mode、限制集合、全部可写成员及 incarnation、原始登记版本、方言与审批结果摘要 | 成功启动后绑定不可变进程句柄，退出回收。无签发权，不可作为新准入票 |
| Environment(kind,id) | local 指本 Host 可证明的命名空间；ssh 指 Profile 的远端执行域、backend、policyDigest | 环境解析由可信 Adapter 完成，未经证明不翻译为本地 |
| RemoteConnection(profileId,environmentId) | endpoint、主机密钥指纹、凭据引用、deploymentEpoch、channelState | SSH 控制面持有；关闭失去连接而非自动删登记。RemoteBinding(key,environmentId,rootId) 另存 actions、verifiedTarget、digest、incarnation、状态，无本地三态 |

同一 Root R 分别被 (S,P) 的 m1 与 (S,Q) 的 m2 引用时，降权更新 WHERE key=(S,P) AND member=m1；m2 的 grantEpoch 保持不变。P 的登记链接换向只让 m1 失效。S 的 revision 推进可使 Q 的预检重算，禁止据此撤销 m2。同名 P 在另一个 Store 不能加入任一连接。身份变换用例与恢复顺序见[存储设计](./storage-v1.md)。

## 失效与限制

Host 发起时发现 Profile 复制、会话重用、未知环境或跨代投影均丢弃对应请求；不得借其他 Host 的能力或身份执行。模块缺失只能使依赖它的路径不可用，安全前置缺失进入[组合状态机](./lifecycle-v1.md)。不从实验目录导入。

## 验证与追踪

VOR-04/15。验证共享物理根的跨键独立性和同名主根跨 Store 的拒绝。端口见[控制面](./ports-v1.md)。
