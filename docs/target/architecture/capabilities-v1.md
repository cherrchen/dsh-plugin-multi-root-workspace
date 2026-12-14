---
schema: 1
id: target-capabilities-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# 能力注册表与操作准入规格

## 范围与依据

E-07，ADR-0072/0075/0076/0077/0079/0080/0081 与 [TGT-CAPABILITY](../contracts/behavior-v1.md)。本页定义未来唯一机器源的 v1 格式和解析算法，不生成任何支持声明。打包前认证清单与制品摘要外置绑定，避免包内文件引用自身 hash。

## 目标规格

### Schema

UTF-8 JSON，禁止重复键、未声明字段、循环引用和隐式默认类型。Id、Hash 等见[端口](./ports-v1.md)。能力 ID 符合 `^[a-z][a-z0-9]*([.][a-z][a-z0-9]*)+$`，只描述可观察保证；改变保证分配新 ID，旧 ID 留退役记录。数组集合去重，所有引用必须存在。

```ts
type Cap = Brand<'capability'>
type Certification = {id:Id; mode:Mode; host:'web'|'desktop'|'tui'|'cli';
  dsh:string; hostVersion:string; os:'darwin'|'linux'|'win32';
  osBuild:string; arch:string; node:string; abi:string; packageName:string;
  version:string; tarball:Hash; core:Hash; adapter:Hash; provider:Hash;
  runtime:Hash; source:'verified'|'SOURCE_MAPPING_UNVERIFIED'}
type Fact = 'session.workspaceWrite'|'targets.pinned'|'dispatch.known'
  |'run.covered'|'peer.current'|'dialect.subtracts'|'backend.proved'
  |'composition.intact'|'binding.current'|'target.unrestricted'
type Condition = {fact:Fact; equals:boolean}|{all:Condition[]}|{any:Condition[]}
type Verdict = {status:'SUPPORTED'; evidence:Id[]}
  |{status:'CONDITIONAL'; evidence:Id[]; when:Condition; otherwise:string}
  |{status:'UNSUPPORTED'; basis:string}
  |{status:'UNVERIFIED'; gap:string}
type Rule = {id:Id; contexts:Id[]; cap:Cap; replaces?:Id; verdict:Verdict}
type Evidence = {id:Id; report:Hash; revision:string; contexts:Id[]; caps:Cap[];
  scope:'portable'|'native'; cases:Id[]; negative:Id[]; result:'pass'|'partial'|'fail'|'not-run'}
type Need = {operation:string; contract:string; all:Cap[];
  extra:{when:Condition; require:Cap[]}[]; denialScope:'operation'|'root'|'tool'|'session'|'host'}
type Catalog = {schema:1; contexts:Certification[];
  definitions:{id:Cap; guarantee:string; owner:string; kind:'mandatory'|'optional'|'operation';
    platforms:('darwin'|'linux'|'win32')[]; nativeProof:boolean}[];
  rules:Rule[]; requirements:Need[]; evidence:Evidence[]}
type Denial = {code:string; contract:string; missing:Cap[];
  scope:Need['denialScope']; remedy:string; requiredMode?:'enhanced'; correlation:Id}
interface CapabilityResolver {
  compile(catalog:Catalog,context:Id):Result<ReadonlyMap<Cap,Verdict>>
  narrow(context:Id,probe:Opaque,epoch:U64):Result<ReadonlySet<Cap>>
  require(operation:string,call:Id,epoch:U64):Result<true>
}
```

上下文全字段精确匹配，版本无范围，哈希为小写 64 hex。CLI 作为独立启动入口时独验，嵌入命令使用所在 Host 上下文。source 字段表示制品来源映射；runtime 是独立实测身份。制品内执行规则按逻辑构建指纹绑定，外部认证记录由发布门禁将实测 tarball 与该指纹一一比对，运行态核验可信安装清单，无法确定来源的映射不得提升能力。

### 基础词典和要求

下列每个 ID 独立取值。M 所有受管操作必需，O 缺失只摘除对应能力，P 在相关调用强制。静态上下文必须为所有适用 ID 显式给值，缺证写 UNVERIFIED。当前无可发布的 SUPPORTED 记录。

| 类 | ID | 需要证明的事实或附加条件 |
| --- | --- | --- |
| M | identity.origin、composition.guard、authority.live、store.private | 可信 Session 来源、完整组合且拒绝入口存活、实时任期及严格 peer、介质私有 |
| M | admission.ordered、dispatch.bound | 本次准入与变更受序、真实工具与嵌套绑定 |
| P | identity.root | 18A 卷与授权目录重验，不包含叶对象或修改 |
| P | grant.scoped | Native 增量来源、新准入隔离、失效与退役 |
| P | grant.fixed、grant.deny、grant.cap、home.protect、approval.once | 固定可写、负授权、逐工具交集、home 胜出、当次精确豁免 |
| P | files.local、context.instructions、skills.route、lsp.route | 以活成员和正确仓库路由 |
| P | host.confirm | 可信用户路径 |

| operation | all（另加 M） | extra |
| --- | --- | --- |
| add/access/restore | host.confirm | 本地授予、恢复或扩权要求 identity.root 和当前有效目标。降级仍重分类，不要求目标在线。收紧按 E-05 预封闭，保存档位不要求文件发布能力 |
| refresh/remove/revoke/alias/order/skills | 无额外通用项 | 按真实动作检查成员与目标，恢复正授权须 identity.root，需确认的动作加 host.confirm，撤销不要求失踪根仍在线 |
| files/tree/search、instructions、skills、lsp | 分别 files.local、context.instructions、skills.route、lsp.route | 涉及外开、启动或保存须叠加对应能力，远端不得选用本地规则 |

**组合认证范围。** composition.guard 的判据仍是每个受管调用具备完整组合和活拒绝入口。依 [LC-1 至 LC-4](../contracts/behavior-v1.md#tgt-lifecycle) 核对覆盖期，强制撤除后的纯原生请求不使用此能力。该例外不能为失效组合生成正证。旧证据须按实际作用域、退役与新准入隔离重新核验。

**按实际操作展开。** 设计分期不修改 M。dispatch.bound 对管理动作验证真实 Host 入口及交互来源，对工具保留完整嵌套绑定。admission.ordered 分别证明 Owner 事务提交、只读结果的受序交付或原调用准入 A。不能拿提交或投影证明替代发布、启动或输入证据。管理端与读取端没有隐含的进程或写工具调用。若实际调用这些入口，则追加全部相关要求。任何 Native 附加写在发布与消费时都需要 grant.scoped 和对应操作能力。Enhanced 不要求原生注册能力，仍须自证失效、同代拒绝和独立新准入。参见[执行依赖矩阵](../../plans/active/2026-12-13-stage-5e-scope.md)。

写与进程类共享附加展开规则：固定读写突破会话需 grant.fixed，存在只读边界需 grant.deny，工具限额需 grant.cap，protectedHome 生效需 home.protect，使用当次审批需 approval.once。由 Core 根据可信输入先展开为确定的 operation 变体，再按 Need 求并，不能由客户端挑选较弱变体。涉及无插件权限、无 deny 的健康原生直通不依赖插件附加能力。诊断与安全退出不要求已 Ready。

下游只能追加能力要求。未装配的独立执行路径不得在本集合内启用。退役与重认证按保证变化处理。admission.handoff、admission.reservation、grant.revocable、fs.pinned、process.launch、ptc.submit、pty.submit 及其派生项不得再用于签证。缺少执行变体定义时不得从共享表推定支持。

### 解析、失效和六关

1. 编译时将每条公共规则仅展开到列举的 context ID。相同 (context,cap) 只允许一个基项和一个明确 replaces 该基项的子集差异，不按顺序或通配优先。覆盖提升需独立适用证据。重复基项、链式覆盖、悬挂或跨能力覆盖使整个注册表无效。缺项运行拒绝且发布检查失败。
2. 仅从可信探针获取布尔事实。条件为深度至多 8、至多 64 节点、非空 all/any 的无副作用树。缺失、未知或过期事实整式拒绝，不能把未知当 false 触发例外。CONDITIONAL 只在事实已齐且满足时启用。UNVERIFIED 和 UNSUPPORTED 永不进入运行集合。
3. 以 (context,HostRun,compositionEpoch,capabilityEpoch,authorityGeneration) 为缓存键。服务引用、配置、连接与安装变化立即清空，按[运行绑定](./lifecycle-v1.md)递增能力 epoch，重新 narrow 仍受原证书上限。实际执行时检查全部需要项、条件、[实时准入](./execution-v1.md)，每次独立调用重新判断；静态通过绝不代表已获授权。
4. 拒绝携带原因、合同、缺失能力、最小范围与修复建议。例：Native 只读会话的固定写返回 native-contract-unsupported、TGT-LOCAL-AUTH、grant.fixed、root；Full 无法减去 deny 时，已知目标拒相应写，无法推断 shell 目标则拒该工具调用。无法证明工具身份或 protectedHome 保护同理。仅在同平台同版本同 Host 已认证 Enhanced 可解决所有缺项且授权本身成立时返回 requiredMode；不得建议用切模式绕过撤权。

| Gate | 可机械判定的失败样本和输出 |
| --- | --- |
| Schema | 未知枚举、浮点版本、非法 ID、重复字段或摘要错误 → JSON pointer 与失败原因 |
| Completeness | 对照完整发布目标、入口清单和调用图，漏 context、能力、变体、deny 路径或定义未引用 → 差集 |
| Evidence | 重算报告摘要并核对提交、环境、制品、用例、正负断言、实际结论；partial、模拟平台、缺 marker 检查不能证明安全支持 |
| Condition | 枚举有限事实组合，验证满足、不满足、缺失及过期分支；禁止恒真、不可达、无拒绝码 |
| Consistency | 展开后唯一，已知不支持项不能被公共规则覆盖；校验 Mandatory、UI 建议、文档矩阵与运行编译结果一致 |
| Regression | 基线逐键差分，变更沿依赖反向闭包失效。复用须证明版本、制品差异不影响该断言；删除承诺、扩大支持或降级无决定记录则拒绝 |

## 失效与限制

解析器拒绝任意表达式、外部脚本和配置自证。无证据不生成猜测的认证条目。平台原语、Desktop 专属、TUI 来源和 npm 实测分开计量。宿主不能证明 guard 存活时，最小范围可能是整个受影响 Host。

## 验证与追踪

VOR-06/07/09/10/23/25。5F 需将每个定义绑定证据和反例，6 生成实际注册表并在两个 packed 身份验收。历史[兼容矩阵](../../reference/compatibility-matrix.md)不能替代目标认证。
