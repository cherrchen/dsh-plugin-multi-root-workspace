---
schema: 1
id: target-features-v1
type: target
status: draft
lang: zh
date: 2026-12-12
---

# 既有能力的用例与路由

## 范围与依据

E-09。对应[保留合同](../contracts/behavior-v1.md)。每个用例进入 HostContext → Application → Authority → 能力 Adapter，副作用遵循[执行协议](./execution-v1.md)，事件只有重读和失效作用。下列编号后缀沿用各组 INV，逐项验收索引见[追踪矩阵](../../plans/active/2026-12-12-stage-5e-trace.md)。

## 目标规格

### Workspace

application/workspace 接收经验证的 [command](../../../src/command.ts) 与面板输入。list 调用 refresh，按 key 顺序读取全量、重解析、重判几何、发布只读 View。Registry 独占 setAdditionalRoots，setRegistryAuthority 仅发可用性。新增、复活、改级、别名、技能、重排、删除均在[事务](./storage-v1.md)重读，不能以 UI 排序消除冲突。默认上限 16，最多 64，计所有状态，存量超限不阻止处置。新增检查绝对路径、目录、主根等同或重叠、重复、互含、保护目录双向几何；拒绝码沿用 [REG](../../contracts/root-registry.md)。有效 cwd 不重键，reveal 仅当前可解析的本地目标。监听者收到 revision 重新取 View，Session dispose 关闭订阅与旧 incarnation。

### Files

features/files 通过注入的 LocalTree、RemoteTree 和 Viewer Adapter 路由，协议继承[严格字段及预算](../../../src/remote/files-contract.ts)与[接口参考](../../reference/protocols-and-interfaces.md)，浏览器不接触 SSH。

| FILES | 输入与执行 | 离场与错误 |
| --- | --- | --- |
| 001 | (Session epoch,面板,RootRef,incarnation,相对组件) 建树；展开、选中、分页、watch 均同键 | 代次变化取消旧请求，迟到帧丢弃 |
| 002 | 主根原生；附加根按[上游树 fork](../../../src/client/files-tree/FORK.md)懒加载、changes 刷新，搜索和预览导航同根。fileAddressFor 省略 cwd，菜单传 sessionId+绝对路径，按 canOpen 外开 | 返回主根释放接管；结构缺失不伪造原生控件 |
| 003 | remoteFiles.list 校验 read + directoryListing=stable-path，SSH I/O 前和交付前分别有序准入，限定条数、编码与入站字节 | 部署断言不能证明运行目标；二次失效丢整页 |
| 004 | remotes.waitForAuthorizationChange 只订阅 digest、grant 与 incarnation，独立并发和 TTL | 过期重订阅，无 OPENDIR、stat、远端轮询 |
| 005 | 按现有错误码判授权失效，关闭 provider 回主根 | 单次格式、权限、超时、取消和超预算留在行内 |
| 006 | list 前提另加 fileSearch 与 sftp-search-v1；owned SFTP 做预算 DFS，只读根内 ignore | 未遍历完整记 incomplete，命中或编码上限记 truncated，允许同时成立 |
| 007 | list 前提另加 fileDownload 与 sftp-download-v1；start/next/cancel 拉取，校验 offset、块长、最终空帧与 sha256 后交 Blob | 取消清流，保存移交不可逆，Host 不落用户路径 |
| 008 | 独立 filePreview=stable-path、sftp-binary-v1，remoteFiles.read 单通道整读，双向 2 MiB。随机 UUID 指向内存资源，最多 8 个活记录、4 个内容视图、2 个在途读取，侧栏/浮窗先查目的地，共用只读 Viewer | 过大整次拒绝，撤销显示过期；不进 ctx.resources，不开编辑、diff、watch、LSP 或外开 |
| 009 | 远端专用菜单只接引用，动作前重新 remotes.list；复制路径只拼 Host 发布的绝对前缀和相对组件 | 菜单能力缺失行惰性，不解释成本地路径 |
| 010 | 严格 schema 双向验证，二进制 attachment 独立校验，固定码 | 拒绝未知字段、伪造路径、异常原文 |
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

### Worktree、Review、OPS

- **worktrees 001–003**。默认关闭，使用现有设置有效性规则。GitInventory 只读可信 fd，不启动 Git。由 .git 指针、common、admin 双向关系及受信祖先构造 B 候选；linked primary 且 workspace-write 才能提示 A 主 checkout，核验回指并披露共享 Git 元数据。separate-git-dir 仅按可证布局发现 B，主根重叠拒绝。
- **004–009**。Session 进入一次 passive 查询，watch、重连、定时器不发 fresh。显式 fresh 产生一次性 promptIds 和 seenViewRevision，用户调整默认 inherit、忽略或推迟。确认只回传 ID 和动作，双端验形；Owner addNew 队列重验，prompt-stale 逐项跳过。sidecar 仅用于提示与归属；清理 B 须 path、rootAddedAt、身份匹配且确认缺失，仅删登记。A 与手动根普通移除。关闭作废 ID、停止 watcher、唤醒 waiter，不删已确认根。见[线合同](../../../src/worktrees-contract.ts)。
- **review 001–004**。默认关，组件行与设置卡同一选择门禁；按[精确映射](../../../src/compat/auto-review-contract.ts)动态加载一个冻结基线。先刷新 origin，独立取顶层、活动、待审目标与适用 cwd 指令链，保留 deny、工具与 OPS 事实，不改主投递状态。
- **005–008**。[review-context](../../../src/review-context.ts) 以单调指纹包住构建与 assertCurrent，身份对象缺失、非本地、预算或代次变化失败重试，不虚称现有 reviewer 另验 live-store 成员。关闭只在仍选中且原配置允许时恢复官方 owner，存活 Auto Session 按官方迁移 Full access；双基线分别编译、fork 差分。
- **ops 001–005**。[OPS Adapter](../../../src/ops-compatibility.ts) 只认精确允许的现代 0.2.* 和显式 true。开关换 epoch，使待处理活动与审查失效。scope 持有独立 global dispatch guard，失权所有模式、WW/RO 带 deny 在正文和结果存储前拒绝，准备可能已发生；Full 保护未就绪禁止启动。不按名称、cwd、stdin、旧 profile 台账豁免。进行中执行域保留 guard 至 settle。
- **006–008**。活动观察失败标 incomplete 并告警，不改工具结果；关闭停止新适配而保留原生围栏，告知 OPS 自身仍可能写只读根。仅保守 P6，后台、maintenance、完整兼容等延期项按[现行界限](../../contracts/ops-compatibility.md)。

### SSH / Environment

1. REMOTE-001–004。默认不挂工具、不连接。用户风险确认后检查 SSH 精确后缀、四个 peer 同源、授权部署与 Provider 前置；不因 Native 无品牌自动放宽现有品牌要求。personal 独立控制面，team/hardened、旧 Broker 或原生 environment 不透明回退均拒绝。Helper 分开记录远端安装、验证与 Host 登记，config-commit 失败只说明本机登记失败，不重放远端写。依赖修复只写当前 Profile，重启后重验。关闭先摘工具再排空服务。
2. 011/012。仅受保护 Settings 路径管理连接、主机密钥与本机凭据。扫描过滤参数注入和非目标，仅返 1–16 个类型/指纹，短期选择引用绑定目标。确认后要求唯一 known_hosts 密钥，连接前比对，否则 host-key-mismatch。Registry 只存连接引用与绑定摘要，SSH Adapter 在凭据所属 Host 打开连接，不将秘密放入 IPC、模型、日志或诊断。绑定经 live Workspace 端点，Settings 不执行绑定。
3. 005/008。登记实际连接核验 verifiedTarget，调用前再验环境、对象、部署、方向、actions、当前会话（最高 workspace-write），不一致 withheld。远端不进入本地 scope、Skills、LSP 或指令。连接不可用停止操作，不删除登记。stable-path 仅用于 Files 的独立部署断言。
4. 006。[transfer](../../../src/remote/transfer.ts) 限已登记端点和相对普通文件，排除 local→local；传出前证明方向、目的写、无覆盖原语与预算。分块计实际字节，受控 staging，取消与撤权在发布前复核，内容摘要匹配才无覆盖发布，失败清理自有临时物。
5. 007/010。[exec](../../../src/remote/exec.ts) 限已打开连接，prepare 后复核取消、授权和代次才发受限 spawn；stdout/stderr 各默认 64 KiB，总计最多 128 KiB，截断显式，异常只返固定码。传输失联或发布结果未知不重放。SSH 远端执行的在飞边界沿用 [REMOTE-005](../../contracts/remote-environments.md)，不能从本地 COMMIT 推断远端已执行；若排队请求无法限定到原合同边界，拒绝该后端。
6. 009。Windows B 固定 OpenSSH 与 Helper，C 由已 pin 的 WSL2 Bridge 持 guest 连接；Host 保留本地 I/O 和授权。预部署证明失败不切换，确认后 CAS 切换并永久退役旧代次；新代证明失败保持不可用。按字段应用受信行，禁 B/C 自动回退，Windows 目标不支持。

## 失效与限制

业务投影不持有执行权限。每次切根、换环境、关功能、断开和退出均先停止新请求，销毁对应订阅与未交付内容。不可逆移交及运行进程不作虚假撤回保证。受信通道或平台能力不足时显式拒绝，不省略目标业务。

## 验证与追踪

VOR-16/17。比对[路由](../../../tests/workspace-routing.spec.ts)、[指令](../../../tests/instructions.spec.ts)、[技能](../../../tests/skills-invocation.spec.ts)、[远端 Files](../../../tests/remote-files-service.spec.ts)、[复制](../../../tests/remote-copy.spec.ts)、[OPS](../../../tests/ops-compat.spec.ts)。所有 RETAIN 逐条继承，未挂载 PoC 的能力仍须真实回归。
