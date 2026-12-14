---
schema: 1
id: target-integration-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# 装配图、Host 专属与业务集成

## 范围与依据

E-01/02、03、04、08、09 在共享设计外的实现。继承[领域](./core-v1.md)、[控制端口](./ports-v1.md)与[集成合同](../contracts/extensions-v1.md)。

## 目标规格

### 装配全景

```text
用户 → Host contribution → Management Plane → Application → Authority facade
工具 → Host dispatch → Composition Gate → admission ──────────┘
                                 Follower → authenticated transport → Live Owner
                                 Owner ──────────────────────────────┘
                     Store queue → domain decision → Registry transaction
原 Host → Enforcement.withOperation → 原调用 → fs / runner / PTY
控制启动器 → Activation Coordinator → 冷启动组合 → Host capability probe
```

管理面在默认 patch 中注册设置、命令、根管理和 Native 的受控入口，先探测后开放用例。Coordinator 只管理意图和本次装配，不持有 grant。Authority 独占共享授权判定。执行适配器按 [E-05](./execution-v1.md) 在原 Host 按独立操作准入。投影允许传播延迟，事件只触发重读。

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

VOR-04 用共享 R 的两个成员验证独立性，VOR-15 用同名主根跨 Store 反证，VOR-16/17 追到[能力用例](./features-v1.md)。[接口](./ports-v1.md)规定调用方向；[依赖图门禁](../../../scripts/check-import-graph.mjs)须对未来实际树验证 SCC、入口可达性及平台隔离。

### E-03 业务端口

```ts
interface GitInventory {
  discover(primary:Anchored,b:Budget):Task<readonly {id:Id; proof:Hash; kind:'A'|'B'}[]>
  recheck(key:Key,id:Id,proof:Hash):Result<'same'|'stale'|'missing'>
}
type Endpoint = {origin:OriginRef; env:Id; root:Id; incarnation:Id; digest:Hash}
interface RemoteStream extends Owned {
  pull(offset:U64,limit:number,b:Budget):Task<Uint8Array>
  finish(b:Budget):Task<{size:U64; sha256:Hash}>
}
interface SshPort {
  pinHost(selection:Opaque,b:Budget):Task<readonly {type:string; fingerprint:Hash}[]>
  open(endpoint:Endpoint,b:Budget):Task<Owned & {handle:Opaque}>
  read(handle:Opaque,path:Relative,purpose:'preview'|'download'|'copy',b:Budget):Task<RemoteStream>
  list(handle:Opaque,path:Relative,b:Budget):Task<readonly {name:string;dir:boolean}[]>
  publishNew(handle:Opaque,stage:Id,digest:Hash,b:Budget):Task<Hash>
  spawnBound(handle:Opaque,call:Id,policy:Hash,b:Budget):Task<Id>
}
```

| 端口 | 约束 | 验证 |
| --- | --- | --- |
| GitInventory / trusted-fd ← Worktrees | 只读，发现快照按批失效，队列内重查归属，歧义 stale；不启动 git | [归属](../../../tests/worktrees-common-owner.spec.ts) |
| SshPort / personal ← Remote | pinHost 只给候选；open 需唯一已确认密钥和 live binding；handle 绑定端点与动作，流单读者、按偏移，断连 unknown，关闭回收临时文件 | [远端](../../../tests/remote-tools.spec.ts)、VOR-17 |

SSH 相对引用中的 member 只映射该 handle 的远端 root，不查本地目录。

### E-04 跨 Store 复制

Fork/Copy 在未发布的新 Store 分批准备用户勾选的本地快照。源 Owner 在最终事务逐项重读，排除失效或降权项，不采纳新增或自动提高级别。确认绑定选择上界及仅可剔除规则；其他变化重新确认。目标 staging 预存已选超集且不可服务。源同事务提交 export_decision（只留最终成员 ID、版本和摘要清单）、sourceRevisionAtCommit、回执和一次消费。目标按源回执筛选并核对，不能还原则保持 pending。源提交是分叉点，此后独立。发布前目标原子删未选项、核验摘要、封存 op 并激活；无源提交的孤立 staging 不开放。重启不能重新从已变化的源生成子集。

### E-08 入口与运行身份

| Host | 贡献与交互 | 启动和结束依据 |
| --- | --- | --- |
| Web | bare loader 行保留 dsh.client；Connection RPC /multi-root-workspace；sidebar.footer.action、conversation.hero.options、工作区菜单打开同一 Dialog；Files slot 与 Settings | Lab SP-01 Web 热装和冷启；Cordis ctx.effect 逆序撤 RPC、slot 和 listener。重启提示由受控 DSH 启动器处理，刷新浏览器不算重启 |
| Desktop | 共用 Web 渲染；目录选择、reveal、外部应用、窗口与原生保存分别探测，窗口 ID 只作呈现范围 | 相邻 Electron 91e91d3b apps/desktop/src/main.ts:115,1219 有 app.relaunch 与退出路径。必须核对隔离 Profile、后端退出、tray、单实例和新启动参数；不能推断公开插件 API 可传 overlay |
| dsh-TUI | 精确 0.20.2，声明 Scene、commands.invoke 范围、托管 input/select/confirm、Status 与 Settings page；ctx.inject 等待 tuiSettingsSections.register，在 fiber 内注册并保留 disposer | Lab SP-24、SP-28B 和冻结 management.ts:1041 证明部分入口。经实际 dsh-tui entry 启动，退出后由同 Profile 受控 launcher 重开；不得把裸 DSH 当 TUI。kernel 变化先撤贡献 |
| CLI/Commands | ctx.commands.register 绑定真实 Agent，保留 /workspace-folders、/add-dirs，英文结构化诊断；管理命令请求模式、状态和修复 | rc.5 apps/cli/src/profile-boot.ts:212 起解析 bundle、Profile、home 和 overlay 层；DSH --profile、受控 --patch 组合只由启动器生成。Ctrl-C 取消未提交计划，关闭 stdio 观察者，结果不明按 request 查证 |

### 业务入口对照

| 业务 | Web / Desktop | TUI 键盘等价路径 |
| --- | --- | --- |
| 根管理 | 选择目录、列表刷新、增删、访问、alias/alias-id、排序、Skills、reveal | Workspace Scene 行操作、目录输入/选择、筛选、上下移动、查看绝对路径并请求宿主 reveal |
| 迁移与运行 | 模式设置、影响列表、重启确认、升级与恢复、Copy/Fork/Rebind | Settings 同字段，Status 展开每实例详情，命令进入逐页计划并确认或取消 |
| Files | 树、切根、导航器、搜索、watch、菜单、预览、保存、打开方式 | 树 Scene，快捷键回到根、查找、刷新、行操作；只读内容分页、停靠或独立视图，保存交受信目的地选择；本地打开走宿主公开候选 |
| Agent、Skills、LSP | 对话中的指令/撤销、Skill picker、仓库路由诊断 | transcript、命名空间命令与技能选择、诊断页显示服务所属根；相同后端触发 |
| Worktree | passive 提示、Dialog 逐项修改、忽略/稍后、专用清理 | 非阻塞 Status 提醒，按键打开候选列表、逐项变更与清理复核 |
| SSH | 受保护设置页管连接、密钥、指纹、Helper、B/C 切换；工作区管绑定和动作 | 同域安全表单、选取本机密钥引用、指纹核对、部署进度、风险确认与授权页面；禁止把秘密交给普通命令输入或 transcript |
| Review / OPS | 组件行、设置卡、风险告知、审查和活动结果 | 设置与插件详情同用例，显式风险 Dialog，结果只读页含 incomplete 和重试原因 |

Settings 以[字段表](../../reference/configuration.md)逐键生成显示、编辑、校验、缺省和重启分类，覆盖工具上限、根数、恢复、指令预算与候选、Skills 全局、Worktree 等待与 debounce、Review、OPS、远端总开关和发起端。loader-only 路径与 wslRuntimePaths 只显示来源、状态及同级受信配置入口，不改成 Session 授权字段。存量键保持原可编辑性，新增 Desired 走 CAS，实效字段只读。面板覆盖现有八语，窄宽保留原因和确认动作。

### E-09 路由之后的请求

继承[成员与路由](./features-v1.md)。reveal 仅当前可解析的本地目标。FILES-002 菜单传 sessionId 和绝对路径，按 canOpen 外开。保存、执行技能、搜索子进程、服务启动和工具调用各按[实际操作](./operations-v1.md)重新准入。远端使用 RemoteTree。

| FILES | 输入与执行 | 离场与错误 |
| --- | --- | --- |
| 003 | remoteFiles.list 校验 read + directoryListing=stable-path，SSH I/O 前和交付前分别有序准入，限定条数、编码与入站字节 | 部署断言不能证明运行目标；二次失效丢整页 |
| 004 | remotes.waitForAuthorizationChange 只订阅 digest、grant 与 incarnation，独立并发和 TTL | 过期重订阅，无 OPENDIR、stat、远端轮询 |
| 005 | 按现有错误码判授权失效，关闭 provider 回主根 | 单次格式、权限、超时、取消和超预算留在行内 |
| 006 | list 前提另加 fileSearch 与 sftp-search-v1；owned SFTP 做预算 DFS，只读根内 ignore | 未遍历完整记 incomplete，命中或编码上限记 truncated，允许同时成立 |
| 007 | list 前提另加 fileDownload 与 sftp-download-v1；start/next/cancel 拉取，校验 offset、块长、最终空帧与 sha256 后交 Blob | 取消清流，保存移交不可逆，Host 不落用户路径 |
| 008 | 独立 filePreview=stable-path、sftp-binary-v1，remoteFiles.read 单通道整读，双向 2 MiB。随机 UUID 指向内存资源，最多 8 个活记录、4 个内容视图、2 个在途读取，侧栏/浮窗先查目的地，共用只读 Viewer | 过大整次拒绝，撤销显示过期；不进 ctx.resources，不开编辑、diff、watch、LSP 或外开 |
| 009 | 远端专用菜单只接引用，动作前重新 remotes.list；复制路径只拼 Host 发布的绝对前缀和相对组件 | 菜单能力缺失行惰性，不解释成本地路径 |
| 010 | 严格 schema 双向验证，二进制 attachment 独立校验，固定码 | 拒绝未知字段、伪造路径、异常原文 |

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

Desktop 原生重启传递、TUI 全量配置、文件目的地及安全机密输入、非 DSH kernel 清理均未证实。没有等价能力不得自行标 N/A。Web 与 TUI 分验，同 Profile 并发另验。TUI 制品 tarball、源码证明、运行兼容分别记，Lab 自构建包摘要 6284c3ae6a4ee51b4b5c11b77b603d3bd8fd61b2a77740607c25c445418b4565 不能代认证 npm，剩余来源风险发布前 ALIGN。

## 验证与追踪

VOR-08/09/10/20/22/24。对照[Client 入口](../../../src/client/index.ts)、[命令](../../../src/command.ts)、[slot 探测](../../../tests/client-slot-probe.spec.ts)与[客户端锚点问题](../../troubleshooting/client-bundle-not-in-boot-graph.md)。Desktop 共用业务可引用 Web，专属退出、窗口、隔离 Profile 和重启须独验。

VOR-16/17。比对[路由](../../../tests/workspace-routing.spec.ts)、[指令](../../../tests/instructions.spec.ts)、[技能](../../../tests/skills-invocation.spec.ts)、[远端 Files](../../../tests/remote-files-service.spec.ts)、[复制](../../../tests/remote-copy.spec.ts)、[OPS](../../../tests/ops-compat.spec.ts)。所有 RETAIN 逐条继承，未挂载 PoC 的能力仍须真实回归。
