---
schema: 1
id: target-capabilities-v1
type: target
status: draft
lang: zh
date: 2026-12-13
---

# 能力注册表与操作准入规格

## 范围与依据

E-07，ADR-0072/0075/0076/0077/0078/0079/0080 与 [TGT-CAPABILITY](../contracts/behavior-v1.md)。本页定义未来唯一机器源的 v1 格式和解析算法，不生成任何支持声明。打包前认证清单与制品摘要外置绑定，避免包内文件引用自身 hash。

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
| M | admission.handoff、dispatch.bound | 最终有界移交受序、真实工具与嵌套绑定 |
| P | fs.pinned、fs.create、fs.stage、fs.replace、fs.unlink、fs.rename、fs.cleanup | 根与单步对象、排他新建、固定暂存、预期替换、预期删除、原子双端移动及归属清理分证 |
| P | fs.replace.entry | 只证限定版 18B-3 的目录项等价覆盖，不继承 fs.replace 的对象证据 |
| P | grant.revocable | Native 方案 A 的来源、逐步消费、失效与退役保证 |
| P | ptc.snapshot、ptc.submit | 持久程序环境的启动快照覆盖、后续程序受序且有界接收 |
| P | fs.managed | 受管移动及进程协作不越权，不能仅以同一插件队列为据 |
| P | grant.fixed、grant.deny、grant.cap、home.protect、approval.once | 固定可写、负授权、逐工具交集、home 胜出、当次精确豁免 |
| P | process.confine、process.launch、pty.snapshot、pty.submit | 等价内核方言、受序启动、不可变快照、单次有界发送与重验 |
| P | files.local、context.instructions、skills.route、lsp.route | 以活成员和正确仓库路由 |
| O | worktree.proof、review.snapshot、ops.guard | Git 归属、审查复核、OPS 正文前拒绝 |
| O | ssh.control、ssh.exec、ssh.copy、ssh.windows、ssh.wsl | 独立连接与授权、最终命令、无覆盖复制、B/C 分证 |
| O | remote.list、remote.search、remote.preview、remote.download | 各自绑定断言与端点，禁止从列表推出其他能力 |
| P | admission.reservation | 依赖 R1 时须证执行锁、一次消费、代际排他、故障恢复及具体接口无晚启动者 |
| P | session.full.veto | 保护依赖阻止进入 Full 时必需，按 [E-06](./lifecycle-v1.md) 证明首项变更前拒绝及会话隔离 |
| P | host.confirm、host.restart、host.cleanup | 可信用户路径、受控启动、贡献退役 |

| operation | all（另加 M） | extra |
| --- | --- | --- |
| add/access/fork/migrate/restore | host.confirm | 本地授予、恢复或扩权要求 fs.pinned 和当前有效目标。降级仍重分类，不要求目标在线。收紧按 E-05 预封闭，保存档位不要求文件发布能力 |
| refresh/remove/revoke/alias/order/skills | 无额外通用项 | 按真实动作检查成员与目标，恢复正授权须 fs.pinned，需确认的动作加 host.confirm，撤销不要求失踪根仍在线 |
| write/edit/apply_patch | fs.pinned、fs.managed | 依步骤要求 fs.create 或 fs.replace，限定目录项变体使用 fs.replace.entry。暂存与清理另加 fs.stage、fs.cleanup。补丁取子操作并集 |
| delete/move | fs.pinned、fs.managed | 删除加 fs.unlink，原子移动加 fs.rename，分步移动合并目标写和源删除要求 |
| bash/pwsh/run_code/terminal_open | process.confine、process.launch | 涉及受管移动竞争加 fs.managed，PTY 加 pty.snapshot，保留环境的 PTC 加 ptc.snapshot |
| 持久 PTC 再提交 | ptc.snapshot、ptc.submit | run.covered 必须为真，若实际新建 worker 则另走启动规则 |
| terminal_send | pty.snapshot、pty.submit | run.covered 必须为真，前后台同规 |
| files/tree/search、instructions、skills、lsp | 分别 files.local、context.instructions、skills.route、lsp.route | 远端不得选用本地规则 |
| remote_bash、remote_copy | ssh.control，分别加 ssh.exec、ssh.copy | Windows 加选定后端，本地发布叠加对应文件步骤 |
| 远端列举、搜索、预览、下载 | ssh.control 和各自 remote 能力 | 对应 [Files 前置](./features-v1.md)，Windows 同上 |
| Worktree、Auto Review、OPS | 各自 O 项 | 产生授权或执行时叠加实际操作需求 |
| 依赖阻止 Full 的保护准入与会话转换 | session.full.veto | 仅对目标 Session 展开，仍需当前策略的真实拒写能力 |
| mode、disable、uninstall | 分别 host.restart、host.cleanup、host.cleanup | 涉及恢复写授权须 host.confirm |

**按实际操作展开。** 设计分期不修改 M。dispatch.bound 对管理动作验证真实 Host 入口及交互来源，对工具保留完整嵌套绑定。admission.handoff 分别证明 Owner 事务提交、只读结果的受序交付或实际执行 S。不能拿提交或投影证明替代发布、启动或输入证据。管理端与读取端没有隐含的进程或写工具调用。若实际调用这些入口，则追加全部相关要求。任何 Native 附加写在发布与消费时都需要 grant.revocable 和对应操作能力。Enhanced 不要求原生注册能力，仍须自证失效、同代拒绝和真实 S。参见[执行依赖矩阵](../../plans/active/2026-12-13-stage-5e-scope.md)。

依赖 R1 的每个独立开始点追加 admission.reservation，仍须 admission.handoff。仅凭锁样本一律 UNVERIFIED。写与进程类共享附加展开规则：固定读写突破会话需 grant.fixed，存在只读边界需 grant.deny，工具限额需 grant.cap，protectedHome 生效需 home.protect，使用当次审批需 approval.once。由 Core 根据可信输入先展开为确定的 operation 变体，再按 Need 求并，不能由客户端挑选较弱变体。涉及无插件权限、无 deny 的健康原生直通不依赖插件附加能力。诊断与安全退出不要求已 Ready。

### E1 分项认证

限定版 18B-3 依 [E-03](./ports-v1.md) 的可信 FileIntent.unit 选定单一变体。entry 只用于已存在本地普通叶的独立整份覆盖，叠加 fs.pinned、fs.managed、来源和清理要求。正例须证明原生 guard 通过且发布时等价。反例包括检查失败、链接或安全属性变化、对象级版本绑定、消失重建、来源变化、受管越界和编辑伪装。失败不降格。没有证据时 fs.replace.entry 为 UNVERIFIED，普通 rename 不能自证等价。其他替换保留 fs.replace。

18B-2 将原生意图、版本错误和检查后同对象内容竞争列为工具兼容性断言。各 fs 原语另验对象替换、链接、来源和受管竞态，不能以原生版本检查通过推导 fs.pinned 或 fs.replace。

平台、卷格式和原语必须与证据匹配。静态平台版本以 Certification 表达，具体卷和当次对象由 targets.pinned、backend.proved 结合 [E-04](./storage-v1.md) 重验。根身份通过不推出任何修改能力。仅一项条件不足，先拒该路径；若涉及必需能力则保留相应设计或交付阻塞。操作级 P 在该操作上强制，不能改作 O，空支持集不得满足产品验收。

| 范围 | 当前证据上限 | 仍需验证 |
| --- | --- | --- |
| Darwin | 受控 APFS 目录样本及新建对照 | 卷歧义、暂存来源完整性、原生版本检查、抢占、替换及受管并发 |
| Linux | 原语调查 | namespace 与挂载身份、按名替换及双端约束 |
| Windows | 原语调查 | 卷代次、reparse、case、共享句柄与实际修改相容性 |

所有平台按上表每个适用操作独立取值，缺证 UNVERIFIED。适用已知限制的独立外部移动不设验收项。旧草案 admission.current、fs.publish、fs.move、process.start、pty.input 及其派生项退役，不继承认证。保留对原生安全下限、仅限制登记、失联和异常组合的负向验证。

### Native 初始规则与变体

每个适用 context 独立物化，不能用下表直接产生正证书。基础能力之外，以“操作.权限特征”展开变体，目录漏项拒绝，不能用弱变体回退。为防同一能力在不同会话中被误提升，以下细分 ID 作为附加 requirement 写入同一注册表。

| 变体 | 必需细分 ID | rc.5 Native 初始状态与依据 |
| --- | --- | --- |
| read-only Session 固定写 | grant.fixed.readonly | UNSUPPORTED，sandbox/src/roots.ts 的 workspaceWritableRoots 返回空集合 |
| 受保护 Session 依赖拒绝切换 | session.full.veto | UNVERIFIED，[V3](../../reports/2026-12-13-stage-5e-reservation-validation.md) 仅证两个配置的活会话转换，不能满足 Full 内的 grant.deny 或 home.protect |
| Full 下需拒写 | grant.deny.full | UNSUPPORTED，fs-sandbox checkedTarget 的 Full 分支直通，bash-sandbox 也跳过 confine |
| 不能验证实际工具或目标 | grant.cap.unbound | UNSUPPORTED，Session 注册无法区分并发 dispatch |
| Full 下需保护 home | home.protect.full | UNSUPPORTED，原生 Full 无减去 home 的入口 |
| 使用登记增量 | grant.revocable | rc.5 仅 registerWritableRoot + disposer 的路径 UNSUPPORTED，见 [RB-019](../../reports/2026-12-13-stage-5e-upstream-scope-review.md)。其他未证路径 UNVERIFIED |
| 持久 PTC 复用 | ptc.snapshot、ptc.submit | 仅核对模式、主根与会话的复用路径不能证明覆盖，后续有界交付 UNVERIFIED |
| workspace-write 新增根 | admission.handoff.native | UNVERIFIED。允许保留原生可写 policy 后独立直调的具体路径已有撤权后写入反例，该路径 UNSUPPORTED |
| Windows 依赖原生扩展根的进程 | process.confine.extra | UNSUPPORTED，rc.5 原生 Windows 进程忽略额外根 |
| PTY 后续输入 | pty.submit.live | UNVERIFIED，见 VOR-01 |

例：生成器将原生 Full 的拒写变体编码为如下 JSON 片段。该片段展示规则形状，context ID 为示例，不能导入为认证数据。

```json
{
  "id": "00000000-0000-4000-8000-000000000001",
  "contexts": ["00000000-0000-4000-8000-000000000002"],
  "cap": "grant.deny.full",
  "verdict": {
    "status": "UNSUPPORTED",
    "basis": "DSH 9c2670d3 packages/fs/fs-sandbox/src/index.ts:156-160"
  }
}
```

### 解析、失效和六关

1. 编译时将每条公共规则仅展开到列举的 context ID。相同 (context,cap) 只允许一个基项和一个明确 replaces 该基项的子集差异，不按顺序或通配优先。覆盖提升需独立适用证据。重复基项、链式覆盖、悬挂或跨能力覆盖使整个注册表无效。缺项运行拒绝且发布检查失败。
2. 仅从可信探针获取布尔事实。条件为深度至多 8、至多 64 节点、非空 all/any 的无副作用树。缺失、未知或过期事实整式拒绝，不能把未知当 false 触发例外。CONDITIONAL 只在事实已齐且满足时启用。UNVERIFIED 和 UNSUPPORTED 永不进入运行集合。
3. 以 (context,HostRun,compositionEpoch,capabilityEpoch,authorityGeneration) 为缓存键。服务引用、配置、连接与安装变化立即清空，按[运行绑定](./lifecycle-v1.md)递增能力 epoch，重新 narrow 仍受原证书上限。实际执行时检查全部需要项、条件、[实时准入](./execution-v1.md)，每步重新判断；静态通过绝不代表已获授权。
4. 拒绝携带原因、合同、缺失能力、最小范围与修复建议。例：Native 只读会话的固定写返回 native-contract-unsupported、TGT-LOCAL-AUTH、grant.fixed、root；Full 无法减去 deny 时，已知目标拒相应写，无法推断 shell 目标则拒该工具调用。无法证明工具身份或 protectedHome 保护同理。仅在同平台同版本同 Host 已认证 Enhanced 可解决所有缺项且授权本身成立时返回 requiredMode；不得建议用切模式绕过撤权。

| Gate | 可机械判定的失败样本和输出 |
| --- | --- |
| Schema | 未知枚举、浮点版本、非法 ID、重复字段或摘要错误 → JSON pointer 与失败原因 |
| Completeness | 对照发布目标、入口清单和调用图，漏 context、能力、变体、deny 路径或定义未引用 → 差集 |
| Evidence | 重算报告摘要并核对提交、环境、制品、用例、正负断言、实际结论；partial、模拟平台、缺 marker 检查不能证明安全支持 |
| Condition | 枚举有限事实组合，验证满足、不满足、缺失及过期分支；禁止恒真、不可达、无拒绝码 |
| Consistency | 展开后唯一，已知不支持项不能被公共规则覆盖；校验 Mandatory、UI 建议、文档矩阵与运行编译结果一致 |
| Regression | 基线逐键差分，变更沿依赖反向闭包失效。复用须证明版本、制品差异不影响该断言；删除承诺、扩大支持或降级无决定记录则拒绝 |

## 失效与限制

解析器拒绝任意表达式、外部脚本和配置自证。无证据不生成猜测的认证条目。平台原语、Desktop 专属、TUI 来源和 npm 实测分开计量。宿主不能证明 guard 存活时，最小范围可能是整个受影响 Host。

## 验证与追踪

VOR-06/07/09/10/23/25。5F 需将每个定义绑定证据和反例，6 生成实际注册表并在两个 packed 身份验收。历史[兼容矩阵](../../reference/compatibility-matrix.md)不能替代目标认证。
