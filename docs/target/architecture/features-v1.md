---
schema: 1
id: target-features-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# 成员管理与本地读取路由

## 范围与依据

E-09。对应[保留合同](../contracts/behavior-v1.md)。每个用例进入 HostContext → Application → Authority → 能力 Adapter，副作用遵循[执行协议](./execution-v1.md)，事件只有重读和失效作用。下列编号后缀沿用各组 INV，逐项验收索引见[追踪矩阵](../../plans/active/2026-12-12-stage-5e-trace.md)。

## 目标规格

### Workspace

application/workspace 接收经验证的 [command](../../../src/command.ts) 与面板输入。list 调用 refresh，按 key 顺序读取全量、重解析、重判几何、发布只读 View。Registry 独占 setAdditionalRoots，setRegistryAuthority 仅发可用性。新增、复活、改级、别名、技能、重排、删除均在[事务](./storage-v1.md)重读，不能以 UI 排序消除冲突。默认上限 16，最多 64，计所有状态，存量超限不阻止处置。新增检查绝对路径、目录、主根等同或重叠、重复、互含、保护目录双向几何；拒绝码沿用 [REG](../../contracts/root-registry.md)。有效 cwd 不重键。监听者收到 revision 重新取 View，Session dispose 关闭订阅与旧 incarnation。

### Files

features/files 通过注入的 LocalTree 和 Viewer Adapter 路由，协议继承[严格字段及预算](../../../src/remote/files-contract.ts)与[接口参考](../../reference/protocols-and-interfaces.md)，浏览器不接触 SSH。

| FILES | 输入与执行 | 离场与错误 |
| --- | --- | --- |
| 001 | (Session epoch,面板,RootRef,incarnation,相对组件) 建树；展开、选中、分页、watch 均同键 | 代次变化取消旧请求，迟到帧丢弃 |
| 002 | 主根原生；附加根按[上游树 fork](../../../src/client/files-tree/FORK.md)懒加载、changes 刷新，搜索和预览导航同根。fileAddressFor 省略 cwd | 返回主根释放接管；结构缺失不伪造原生控件 |
| 011 | [workspaceFiles](../../../src/workspace-files.ts) 的 stat/read/readBytes/readAll/readRelated 按登记拼写检查，list/changes 同查 canonical，search 验 canonical 搜索根 | 每次重验，withheld 拒绝；另一个已授权根不能因主根 withheld 被误拒 |

### Agent Context、Skills 与 LSP

| CTX | features/context 的 Adapter 和状态转换 |
| --- | --- |
| 001/002 | systemPrompt.context 只投影可用拓扑、origin、cwd 差异、实际模式、工具上限、平台限制。健康零根零贡献；失权或 home 保护仍发对应安全提示。使用上游请求快照，不 append 自定义事件 |
| 003/004 | [instructions](../../../src/instructions.ts) 在 agent/pre-step 之前准备顶层候选，首步前以带绝对来源的 user instructions 交付；session/event 按 callId 配对，仅成功 read/write/edit 加父链，下一步前交付 |
| 005/006 | Session 内按 root incarnation、相对目录、文件名及摘要去重，共享 64 KiB；内容变化重发。离场、失联目标和换向对已投递根发撤销，文件消失点名撤回，控制文案不占内容预算 |
| 007 | discovery 以已验证 projectRoot 为界，检查每个候选 canonical，排除 home、主根与祖先重复；AGENTS.md/CLAUDE.md 及 local 候选按现有设置顺序 |
| 008 | [Skills](../../../src/skills.ts) 对可用本地成员扫描 .dsh/skills 与 .agents/skills；全局默认开，逐根独立，别名冲突局部拒绝。首步前提供名称和描述，正文按需加载，调用 /alias-id:skill-name 时重验，主根命名不变，原生 ID 冲突保留 native winner。关闭注销 catalog 与观察者 |
| 009 | [LSP](../../../src/lsp.ts) 包装 query，绝对路径按已验证所属仓库选 workspace，保留原相对 cwd 解析；失权、歧义或远端不误路由，销毁映射 |
| 010 | dispose 清投递账本；resume 可重复告知，不能从历史成功记录恢复权威，OPS 需 live 证据 |

路由只输出候选，实际工具、外开、保存、启动、远端交付不由本层授权。交付时回到 [E-05](./execution-v1.md) 复核当前成员、环境、身份与读取权限，撤回与清理不能因失权跳过。

## 失效与限制

业务投影不持有执行权限。每次切根、换环境、关功能、断开和退出均先停止新请求，销毁对应订阅与未交付内容。不可逆移交及运行进程不作虚假撤回保证。受信通道或平台能力不足时显式拒绝，不省略目标业务。

## 验证与追踪

VOR-16。对照[路由](../../../tests/workspace-routing.spec.ts)、[指令](../../../tests/instructions.spec.ts)、[技能](../../../tests/skills-invocation.spec.ts) 区分读取、解析和实际执行。
