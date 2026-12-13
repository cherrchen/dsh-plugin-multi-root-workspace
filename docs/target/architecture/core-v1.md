---
schema: 1
id: target-core-v1
type: target
status: draft
lang: zh
date: 2026-12-13
---

# 共享 Core、领域模型与包依赖

## 范围与依据

E-01/02。输入为[目标行为](../contracts/behavior-v1.md)、[领域基线](../../reference/domain-model.md)、[现有依赖](../../reference/implementation-dependencies.md)与 [ADR-0057](../../decisions/README.md)。组织原则是让每个副作用有可替换的边界，保持领域判定唯一。

## 目标规格

### 装配全景

```text
用户 → Host contribution → Management Plane → Application → Authority facade
工具 → Host dispatch → Composition Gate → admission ──────────┘
                                 Follower → authenticated transport → Live Owner
                                 Owner ──────────────────────────────┘
                     Store queue → domain decision → Registry transaction
原 Host → Enforcement.start → LocalBoundary → fs / runner / PTY
控制启动器 → Activation Coordinator → 冷启动组合 → Host capability probe
```

管理面在默认 patch 中注册设置、命令、根管理和 Native 的受控入口，先探测后开放用例。Coordinator 只管理意图和本次装配，不持有 grant。Authority 独占共享授权判定。执行适配器按 [E-05](./execution-v1.md) 在原 Host 逐接口证明开始与提交、失权的顺序。投影允许传播延迟，事件只触发重读。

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

### 目标树和公共面

```text
pnpm-workspace.yaml
packages/
  domain/        identity/ geometry/ access/ capabilities/
  application/   ports/ workspace/ admission/ activation/ projection/
  authority/     ownership/ sequence/ confirmations/ peers/
  execution/     dispatch/ policies/ processes/ terminals/
  features/      files/ context/ worktrees/ review/ ops/ remote/
  adapters/      sqlite/ platform/ ipc/ dsh/ git/ ssh/
  hosts/         web/ desktop/ tui/ commands/ settings/
  distribution/  bootstrap/ loader/ client/ launcher/ manifests/
tests/           contracts/ integration/ packed/ platform/
scripts/         engineering/ lib/
```

私有包 exports 如下，路径皆相对于各包。模块间只通过列出入口，类型同样受限。箭头为静态允许依赖；运行期反向回调经 ports 注入。

| 包、exports | 具体职责及状态 | 可依赖包 | 测试边界 |
| --- | --- | --- | --- |
| domain `.` | Key、重分类、权限和能力纯函数，不读时钟 | 无 | 不变性、三态、冲突排列 |
| application `./ports ./use-cases ./views` | 定义语义端口、计划与投影、配置约束，调用 Owner 命令，不接触 SQL | domain | 内存端口与失效时序 |
| authority `./owner ./follower` | 任期、队列、凭证、实时读和提交，拥有订阅世代 | application、domain | 双进程、断连、崩溃 |
| execution `./native ./enhanced ./runtime` | 派发绑定、策略翻译、受限动作和句柄，无写库能力 | application、domain | 方言、原生拒绝、PTY |
| features `./files ./context ./worktrees ./review ./ops ./remote` | 各自持有短期订阅、资源、发现和业务编排，不互导实现 | application、domain | 每入口契约独验 |
| adapters `./sqlite ./platform ./ipc ./dsh ./git ./ssh` | 外部调用与严格编解码；平台句柄由创建者释放 | application、domain | 端口一致性与故障输入 |
| hosts `./web ./desktop ./tui ./commands ./settings` | 输入、渲染、清理；浏览器仅 views 与无 Node 的协议 | application、domain | 各 Host 真实交互 |
| distribution `./bootstrap ./launcher ./client` | 唯一 composition root，连接 use cases、ports、各行和清理栈 | 上述包，按环境分图 | packed 消费者与冷启 |

依赖图为 distribution → {hosts, features, adapters, execution, authority} → application → domain；中间层也可直接用 domain。application 以闭合命令联合定义 Owner API，authority 实现，execution 只接收受限任务；features 需要其他能力时使用窄投影或注入的只读服务。禁止 Core 依赖 Cordis、Node I/O、UI、全局 Locator、动态 deep import；禁止宿主重新拼装 scope。保持[现有 npm 入口](../../../package.json)的外部名称与类型兼容映射，内部子路径不自动变成公开 API。安装与检查见[发行设计](./distribution-v1.md)。

## 失效与限制

Host 发起时发现 Profile 复制、会话重用、未知环境或跨代投影均丢弃对应请求；不得借其他 Host 的能力或身份执行。模块缺失只能使依赖它的路径不可用，安全前置缺失进入[组合状态机](./lifecycle-v1.md)。不从实验目录导入。

## 验证与追踪

VOR-04 用共享 R 的两个成员验证独立性，VOR-15 用同名主根跨 Store 反证，VOR-16/17 追到[能力用例](./features-v1.md)。[接口](./ports-v1.md)规定调用方向；[依赖图门禁](../../../scripts/check-import-graph.mjs)须对未来实际树验证 SCC、入口可达性及平台隔离。
