---
schema: 1
id: target-storage-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# SQLite、可信身份与恢复协议

## 范围与依据

E-04。对应 [TGT-IDENTITY、TGT-ROOT-REGISTRY、TGT-AUTHORITY](../contracts/behavior-v1.md)。现行输入见[介质清单](../../reference/persistence-and-migrations.md)、[Registry](../../../src/registry.ts)与[旧租约](../../../src/registry-lease.ts)。下列为逻辑 DDL 草案，不迁移现库。实验 schema 2 不被解释为生产格式。

## 目标规格

### 数据边界

Index 与每个 Store 独立，均在专用进程以 node:sqlite 单连接打开。只接受本地支持锁与持久同步的文件系统。应用标识区分两种文件，要求精确 application_id、user_version、DDL 指纹与兼容向量。新建设置 user_version=1，升级逐版独占事务，未知更高版本不开写。每连接检查 foreign_keys=ON、trusted_schema=OFF、journal_mode=WAL、synchronous=FULL、temp_store=MEMORY，禁用扩展。Store 使用一个 writer，不用 ATTACH 实现跨库提交。

```sql
-- identity.sqlite，仅协调映射
CREATE TABLE binding(
 profile TEXT PRIMARY KEY, locator BLOB NOT NULL UNIQUE,
 anchor BLOB NOT NULL UNIQUE, store TEXT NOT NULL UNIQUE,
 epoch INTEGER NOT NULL CHECK(epoch>0),
 phase TEXT NOT NULL CHECK(phase IN ('reserved','active','rebinding','retired')),
 source_store TEXT, operation TEXT UNIQUE
) STRICT;

-- 以下均在一个 registry.sqlite，s 为本库唯一 store
CREATE TABLE meta(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), s TEXT NOT NULL UNIQUE,
 gen INTEGER NOT NULL CHECK(gen>=0), rev INTEGER NOT NULL CHECK(rev>=0),
 owner_instance TEXT NOT NULL, lease_nonce BLOB NOT NULL,
 binding_epoch INTEGER NOT NULL, semantics INTEGER NOT NULL,
 protocol INTEGER NOT NULL, activation INTEGER NOT NULL,
 phase TEXT NOT NULL CHECK(phase IN ('pending','live','retired','quarantine'))
) STRICT;
CREATE TABLE host_run(
 run TEXT PRIMARY KEY, process_instance BLOB NOT NULL, install BLOB NOT NULL,
 binding_epoch INTEGER NOT NULL, last_gen INTEGER NOT NULL, domains BLOB NOT NULL,
 version INTEGER NOT NULL CHECK(version>0), binding_digest BLOB,
 phase TEXT NOT NULL CHECK(phase IN ('held','admitted','uncertain','draining','retired')),
 retirement_proof BLOB,
 CHECK((phase='retired')=(retirement_proof IS NOT NULL)),
 CHECK(phase<>'admitted' OR binding_digest IS NOT NULL)
) STRICT;
CREATE TABLE workspace(
 s TEXT NOT NULL REFERENCES meta(s), p BLOB NOT NULL,
 legacy_checked INTEGER NOT NULL CHECK(legacy_checked IN (0,1)),
 PRIMARY KEY(s,p)
) STRICT;
CREATE TABLE root(
 r TEXT PRIMARY KEY, physical BLOB, proof_kind TEXT NOT NULL,
 CHECK((proof_kind='legacy')=(physical IS NULL))
) STRICT;
CREATE TABLE member(
 s TEXT NOT NULL,p BLOB NOT NULL,m TEXT NOT NULL,r TEXT NOT NULL REFERENCES root,
 spelling BLOB NOT NULL, alias TEXT, alias_id TEXT, position INTEGER NOT NULL,
 added_at TEXT NOT NULL, skills INTEGER NOT NULL CHECK(skills IN (0,1)),
 PRIMARY KEY(s,p,m), UNIQUE(s,p,r), UNIQUE(s,p,alias_id),
 FOREIGN KEY(s,p) REFERENCES workspace(s,p)
) STRICT;
CREATE INDEX by_root ON member(r);
CREATE TABLE access_grant(
 s TEXT NOT NULL,p BLOB NOT NULL,m TEXT NOT NULL,canonical BLOB NOT NULL,
 access TEXT NOT NULL CHECK(access IN ('inherit','read-only','read-write')),
 incarnation TEXT NOT NULL UNIQUE, PRIMARY KEY(s,p,m),
 FOREIGN KEY(s,p,m) REFERENCES member(s,p,m) ON DELETE CASCADE
) STRICT;
CREATE TABLE remote_grant(
 s TEXT NOT NULL,p BLOB NOT NULL,env TEXT NOT NULL,rid TEXT NOT NULL,
 digest BLOB NOT NULL,incarnation TEXT NOT NULL UNIQUE,target BLOB NOT NULL,
 actions BLOB NOT NULL,state TEXT NOT NULL CHECK(state IN ('registered','withheld','revoked')),
 PRIMARY KEY(s,p,env,rid),FOREIGN KEY(s,p) REFERENCES workspace(s,p)
) STRICT;
CREATE TABLE commits(
 rev INTEGER PRIMARY KEY,gen INTEGER NOT NULL,request TEXT NOT NULL UNIQUE,
 actor TEXT NOT NULL,plan BLOB NOT NULL,kind TEXT NOT NULL,scope_digest BLOB NOT NULL,
 UNIQUE(request,rev)
) STRICT;
CREATE TABLE consumption(
 nonce BLOB PRIMARY KEY, request TEXT NOT NULL UNIQUE REFERENCES commits(request),
 capability_digest BLOB NOT NULL
) STRICT;
CREATE TABLE receipt(
 id TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, rev INTEGER NOT NULL UNIQUE,
 result_digest BLOB NOT NULL, summary BLOB NOT NULL,
 FOREIGN KEY(request,rev) REFERENCES commits(request,rev)
) STRICT;
CREATE TABLE migration(
 op TEXT PRIMARY KEY,source_digest BLOB NOT NULL,source_rev INTEGER,
 stage TEXT NOT NULL CHECK(stage IN ('pending','imported','sealed','conflict')),
 cursor BLOB, evidence_digest BLOB
) STRICT;
CREATE TABLE export_decision(
 op TEXT PRIMARY KEY, dest TEXT NOT NULL UNIQUE, source_rev INTEGER NOT NULL,
 request TEXT NOT NULL UNIQUE REFERENCES commits(request),
 selection BLOB NOT NULL, payload_digest BLOB NOT NULL
) STRICT;
```

p 是无损词法编码，r 为不变引用，跨 Store 不解析。写者在授权事务 COMMIT 前检查受影响成员恰有一个授权、无孤儿、alias 及几何满足分类规则、变更恰有一条匹配回执。外键只保证一个方向。物理锚以带版本的严格联合编码，拒绝多余字段、未知 provider、非法 digest 长度和无效枚举。重复或损坏旧项以索引和源摘要隔离，保留原件供用户逐条处理，不把损坏集合部分导入后宣告成功。远端授权独立表采用原绑定语义；个人连接、凭据、Worktree 提醒仍在各自非授权域，缺失或摘要不合不得恢复 grant。

### 运行登记与接管清点

host_run 保存受管风险，不保存授权。Owner 按 [E-05](./execution-v1.md) 在顺序器内以短事务核验任期、进程实例和旧 version，CAS 改写并递增 version，不推进 grant rev。domains 编码已核验的 Domain 集合及可重建的范围明细。每项关联原始 Key、保护或增量用途、工具和目标范围、可能独立消费的路径及版本。不可解码不作空集。Coordinator.run 仅供启动对账。

| 转换 | 持久化和恢复规则 |
| --- | --- |
| 首次发布前 → held | 认证 HostRun，先记录拟承担的域及进程身份。无增量且未承诺的干净实例无需登记。held 无权执行 |
| held → admitted | 核对活绑定并与 closing 同序，先提交登记版本再开放。答复丢失按可能已开放处理，按同一实例重查。扩域同规 |
| 失联 → uncertain，退出 → draining | 保留原风险域。断线、超时、换代或卸载不清行。旧会话与队列须先封闭新准入 |
| 缩域或 retired | Owner 核验针对旧版本的撤防记录，涵盖注册、副本、旧引用、延迟任务和输入通道均不能另办新准入，按 CD-A09 单列存量进程，保护已交接或显式结束且原生组合干净。亦可核验进程及可代执者退出。仅清已证域，全部结束才写 retirement_proof，旧运行登记不可复用。共享 grant 不变 |

[LC-3](../contracts/behavior-v1.md#tgt-lifecycle) 的控制终点不生成 retirement_proof。即使外部观测已回到原生，未证退役的旧域仍按 uncertain 保留。其他 Host 不据此清行或改级。

同一进程安全退役后重入须新运行绑定。部分退役保留其余域及版本，受影响域在新版核对前不得重开。缩域后保留旧域版本高水位，重加不能复用旧版本。限制提交在 BEGIN IMMEDIATE 后重算相关域和登记版本，比较持续封闭证明，禁止靠远端瞬时状态提交。接管推进 gen，将未退役记录按 uncertain 处理，核对受管代理，丢失旧通道和票据不代表已退出。未能确定的相关域不开放，原生启动清单不参与授权。

接管后，Owner 以本次接管时仍在库的 grant incarnation 标识待恢复范围，包含可产生附加写的 inherit。以同一 Store 的 commits.gen、kind、plan 和配套 consumption、receipt 判定本任期已确认的具体成员与授权版本。restore 的 plan 须保留规范选择清单，不能只存摘要。撤销或替换的授权不匹配，换代重新收紧；本任期新授予按自己的确认计划判定。refresh 不产生恢复凭证，host_run 不参与签发。

### 一个写者及重试

Store 写 Lease L 在同一可信介质保持唯一对象，不可转交、继承、替换或抢拆。旧协议、升级、回滚、rebind 与维护均须防止绕过 L。

1. 先持 Store 写锁 L，再开库恢复。绝不删除锁文件抢占。事务读 meta 并以旧 gen 为条件更新 gen+1、owner_instance 和本任期随机 lease_nonce，核对恰一行，提交后才发握手。主动退位先停收、按 [E-05](./execution-v1.md) 封闭新准入并排空事务，再将内存 Lease 单向置为 expired、关库、释放 L。L 由实际写进程持有，不跨 exec 继承。计数限于 SQLite 有符号 64 位非负域，溢出停机。Lease 与选主进程同寿命，POSIX 使用 flock，Windows 在同一受保护文件保持独占打开且不共享删除，严禁按超时另建锁。
2. 按 Workspace FIFO 进入同一 Store 顺序器；多键按有序键一次预订，禁止回调再排自己。BEGIN IMMEDIATE 后校验活 Lease、本库 s、binding_epoch、gen、phase、Actor。查询 request：相同主体、操作和规范计划只返回旧摘要，冲突拒绝。旧代请求一律 authority-changed；新连接用独立 receipt 查询，不重新执行。
3. 首次请求在事务内读取最新成员、拒写边界与 rev；重新采集对象、分类、计算候选、复核确认与当前限制。需要预阻断时先在事务外完成[阻断协议](./execution-v1.md)，入事务核对屏障版本。禁止在事务内等待用户、网络、插件代码或外部进程。
4. 条件 UPDATE meta SET rev=rev+1 WHERE singleton=1 AND s=? AND gen=? AND owner_instance=? AND lease_nonce=? AND rev=? AND phase='live' RETURNING rev；恰一行才继续。写 commits，敏感动作插入 consumption（nonce 冲突为 capability-used），写业务行、receipt，复核任期、外键和计数，COMMIT 后才通知。任一步失败 ROLLBACK，不用 INSERT OR REPLACE。refresh 只重算发布，不经过写分支。代际切换、普通投影或模式变动不伪造 grant revision。
5. 队列超限先拒，锁忙限时退避，超时取消未开始项。COMMIT 返回异常时停写，重开后按 request 查证；未知不自动重放。回执只存脱敏结果、主体绑定及摘要，不存凭证原文。达到容量预算前做受控维护，不能为回收空间遗忘防重记录。

| 崩溃位置 | 重开时依据 | 处置 |
| --- | --- | --- |
| BEGIN 前或写入中、消费后未提交 | 同库恢复后无该提交 | 不消费；仍同代且计划有效才可重试，否则重新确认 |
| WAL 已提交、checkpoint 前或通知丢失 | 同时有提交、消费和回执 | 只返回原回执，重建投影，禁止从主文件单独回滚 |
| checkpoint 中、磁盘满、损坏 | 保留 DB/WAL/SHM 整组，驱动恢复后 quick_check、foreign_key_check、rev 链与回执对账 | 不一致或同步能力未知即隔离，不删除 WAL 强开 |
| 旧 Owner 暂停仍持锁 | 新进程得不到内核 Lease | 超时拒绝接管；不以心跳、PID 或代际文件判死 |
| 恢复中再次死亡 | durable gen、phase、op | 重新竞争 L并推进任期，pending 不开放新准入 |

Receipt 的幂等边界仅覆盖本次库内变更。外部步骤无应答时区分未开始、已报告结果和未知。后者保留原调用关联，重新固定锚并核查可见状态，不能以库内回执、临时文件存在或缺失推断目标是否已发布。再次变更必须重新准入，见[发布时序](./execution-v1.md)。

### 创建期与物理锚

POSIX 在专用子进程首次创建前固定 umask 077，禁止在共享 Host 临时改进程掩码。自受信目录 fd 逐段 no-follow，核对 owner、ACL、类型和可替换祖先，mkdirat 0700，独占创建 DB/lease 0600，文件 nlink=1、CLOEXEC。拒绝默认 ACL 扩权。只有经验证会在该掩码及父目录下私有创建 WAL/SHM/journal/临时文件的驱动可写。打开前逐件 lstat 与句柄核对，打开后再查，危险原件拒绝，禁止事后 chmod 补救。首次建立、rename、封存需同步文件与父目录。Index 同规。

Windows 限已证本地卷，目录从创建时提供受保护 DACL，Owner SID 与受信系统主体最小权限，排除宽泛 ACE、意外继承与受限 Agent 写入，子文件有仅受信主体可继承的 ACE。CreateDirectoryW / CreateFileW(CREATE_NEW) 传 SECURITY_ATTRIBUTES、句柄不继承。每层 OPEN_REPARSE_POINT 检查、固定父目录句柄防重命名，核对卷、文件 ID、link count、owner、有效 ACL 与 token。SQLite 自动 sidecar 必须证明继承有效且不被显式描述符放宽，不能证明则禁开。不得用 POSIX mode 模拟。

| Provider | 登记与每次复验 | 不足处理 |
| --- | --- | --- |
| Darwin | 目录 fd 的卷 UUID、对象 ID、具备防复用语义的卷能力或等价证明，核对 canonical 与挂载点 | 仅 dev/ino、birthtime 或卷名不够；不能证明防复用时不可恢复正授权 |
| Linux | 固定 mount namespace，当前挂载映射至可信 fs UUID，比较含对象代次的 export handle，重新从原路径取证 | mount ID 只作当前定位；overlay、重复卷标识、无稳定 handle 均 withheld |
| Windows | Volume GUID 与卷身份、FileIdInfo、支持的防复用证据，逐段真实大小写及 reparse 标签核对 | 文件 ID 可复用时不能单独接受；case-only rename 不重键，canonical 变化拒绝 |

按[平台原语审查](../../reports/2026-12-13-stage-5e-vor-18.md)细分 proof_kind。每种证据绑定平台、格式、取证方法和版本，复验先检查相同语义，再比较卷和目录。能力缺失、格式不明或取证方法已不适用时返回 unprovable，不允许退回较弱字段。仅证据可比且明确不同才据此返回 changed。

- Darwin 候选检查 ATTR_VOL_CAPABILITIES 的格式有效位与能力位，确认 VOL_CAP_FMT_PATH_FROM_ID 适用于所取对象 ID，并核对返回属性及位宽。ATTR_CMN_GEN_COUNT 跟踪同一对象的数据变化，不作防复用依据。
- Linux 候选从原路径重新采集 handle 类型、长度和原始字节。先证明当前文件系统跨重挂载的对应规则，不解析未定义的代次字段，不依赖特权重新打开目录。临时 mount ID 不进入持久身份等式。
- Windows 对存活句柄比较完整 FileIdInfo；跨删除仍需独立连续性证明。仅有卷序列号和文件 ID 时保留不确定状态，不能降为 64 位索引。

不存在 → missing；不可核验 → withheld(reason=identity-unverified)；已知不符 → redirected；证明与原目标一致 → 重算当前授权。无效结构无边界，存量重叠/冲突保留可信 deny。授权不跟随新对象。历史纯路径补录显示原路径、当前对象和差异，用户明确确认后生成新记录代次与审计回执；不能证明历史连续性就按重新授予，不能以迁移名义背书。核验与实际 I/O 跨时刻的风险另见[执行](./execution-v1.md)。

#### 目录授权锚的重验

按 [ADR-0069](../../decisions/ADR-0069-physical-identity-and-remount.md)，PhysicalIdentity.pin 从原登记拼写重新解析，核对 canonical、当前挂载到所登记卷的可信映射、目录对象与防复用证据。compare 只回答此刻是否同一目标。旧 fd 仍可读、卷标相同或对象号恰好相同都不足。路径不存在须能确认缺失；权限错误、命名空间不明和取证失败不能伪装为 missing。

| 观察 | 授权和后续动作 |
| --- | --- |
| 卸载后路径消失，或挂载点仍在但无法辨别底层目录 | 确认缺失用 missing，身份不明用 withheld。若确证现路径指向别的目录则 redirected。均不改 Stored，不随路径自动换锚 |
| 原卷重挂且临时设备号变化 | 重新核对表中全部持久证据。same 还须重读原成员、有效 grant 及拒绝边界；只读刷新换 availabilityEpoch，不造新 grant，不跨越接管恢复确认 |
| 原目录删除重建、对象号循环复用、链接或 reparse 改向 | canonical 或物理身份确证变化则 redirected，证据不能排除复用则 withheld；新对象只能显式重新授予。Profile 本体变化另走 rebind |
| 单一成员拼写改变或某次 I/O 的目的文件被替换 | 只重验有关登记，不能据叶节点冲突改写共享 Root 或撤销另一 Workspace 的授权 |

SP-20B 与 R3-closeout 只观察路径与 dev/ino。[ALIGN-18A](../../reports/2026-12-13-stage-5e-vor-18a.md) 在受控 APFS 映像上观察到异卷同号和原卷换号。Darwin 候选从目录 fd 核对其挂载归属，按可信卷 UUID、完整 ATTR_CMN_FILEID 和 canonical 比较，dev 只用于当次核对。卷标识有歧义或无法排除回退时 withheld。原对象改名后 canonical 改变仍为 redirected。身份比较不恢复已撤授权，也不授予写能力。

上述样本未证明任意卷的持久身份或发布稳定性。Linux 的跨挂载 handle 与 namespace 对应、Windows 的卷及文件代次和 reparse 仍待独立举证。

### 恢复时拒绝授权复活

升级包与授权介质分离，安装切换只允许复用同一个最新 Store。正常提交确认给客户端前，在受保护的身份协调域推进每 Store 的高水位 (gen,rev,receiptDigest)，只用于检测回退。该记录不能恢复授权。高水位低于 DB 时，检验连续提交与上次摘要后才能追平；高水位超前、同 revision 摘要冲突、已绑定 Store 缺库或索引丢失均隔离，不能初始化空库冒用旧 ID。高水位写失败返回结果待查，不把已提交事务当回滚。记录由 Index 侧独立表保存，主键 store，字段为上述三元组，单调 CAS，首次空库以固定空摘要初始化。无法鉴别同时回滚的全盘副本，故拒绝以快照替换实现兼容回滚；不承诺抵抗恶意同用户重放整个介质。

### 跨域操作与迁移

Index 短事务先以 operation 预留唯一目标，退出索引事务后按 StoreId 序取所需锁，最后 CAS 发布 active。每次 attach 同验索引 epoch 和 Store meta；任何半状态均不可服务。重启仅按同一 operation 和摘要收敛，不采用最新目录猜测。Rename 先停旧入口并验证原绑定、原路径退出与显式 rebind 计划，索引置 rebinding，Store 变 epoch，最后发布新 locator；不明复制走独立新 Store。

旧 JSON 在所有原 Writer 停止且未来启动受控、取得旧域同一锁并验证介质后才可导入。共用旧域由显式 Profile 映射认领，来源不清不合并。记录 pending 与源文件摘要，按原拼写保留墓碑和旧版一次复制语义。三字段依次为 recordedPath、readOnlyRecordedPath、readWriteRecordedPath，对应 inherit、read-only、read-write；零或多值拒绝。相同 op+摘要继续，不同来源 legacy-conflict。导入本地与远端登记、复核计数和摘要、消费确认并 sealed，旧路径隔离后才开放。单独 lease 不防未来旧程序复启，缺少受控安装清单或无法排除旧 Writer 时停在 pending，Host 自身可启动。反迁移只能另行确认、从最新状态导出可无损表达的子集且禁止丢失拒绝语义，否则拒绝。执行层还须满足存储、授权语义、协议及激活兼容前置。

## 失效与限制

SQLite 不原子控制用户目录、子进程或另一库。持锁不证明外部动作已开始，时序另按 E-05。平台不能证明防复用、锁可靠、创建期权限或旧 Writer 隔离时分别阻塞对应路径。不能从 Lab FR-01 的 POSIX 结果推断全平台。

## 验证与追踪

VOR-02/04/11/12/14/15/18/24。核对冻结 core/secure-store.ts、transaction-lane.mjs、fork-lane.mjs 与 Lab FR-01–03。技术依据见 [SQLite WAL 的跨库限制](https://sqlite.org/wal.html)、[Windows 创建安全描述符](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew) 与 [Linux 文件句柄](https://man7.org/linux/man-pages/man2/open_by_handle_at.2.html)。
