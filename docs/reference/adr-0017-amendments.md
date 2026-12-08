---
schema: 1
id: ref-adr-0017-amendments
type: reference
status: historical
lang: zh
date: 2026-10-13
---

# ADR-0017 修订记录

## 范围与适用版本

本附录是 [ADR-0017](../decisions/ADR-0017-three-state-root-access-and-sandbox-modes.md) 的修订历史与实现细节，覆盖 2026-10-13 至 2026-10-16 的十次修订，适用于 ADR-0017 声明的全部支持版本（DSH `0.1.5-rc.2` 至 `0.2.1-alpha.2`）。决策、拒绝理由与关键约束仍以 ADR 正文为准；本附录逐字保留各修订原文与详细论证。

## 技术参考

### 修订：Windows Full-access 局部只读重新纳入 B9（2026-10-13，Amendment）

用户撤回本 ADR 中 Windows 新机制的延后范围。本节取代上表 Windows 行的「延后并显式拒绝」决定，历史 Phase 1 结论保留。

Full-access 的 Windows profile 改为选择插件独立 runner 的 `--mode danger-full-access --deny-root`；令牌、deny ACE、owner / parent / token 防绕过与生命周期按 [ADR-0019](../decisions/ADR-0019-windows-token-attributes-and-conditional-acls.md)。权限仍从同一 scope 的 `deniedRoots` 读取，Windows enforcement 仍为 `partial`，缺失能力或路径不满足原生前置条件时拒绝启动。Landlock 的决定不变。原生证据与验收状态只维护于路线账本。

### 失效登记的负授权修订（2026-10-13）

本节取代前文「deny 集只含 available」的决定。Registry 经同一 `setAdditionalRoots()` 写端口发布 available、missing 与 redirected 的有效登记，后两者带 `withheld`，不授予成员资格或写权限。`deniedRoots` 独立按登记策略、工具 cap 与 **recorded canonical 路径**生成；目录消失、刷新或重启不能解除仍登记的只读边界。仅显式移除登记或经校验修改策略才撤回对应负授权。Invalid 记录仍不发布；重新解析不把拒写边界或写授权转移到 redirect 的新目标。fs 直接检查负授权路径，不依赖成员投影。

**Invalid 记录的负授权同样不发布（PR #12 评审订正）**：一条连 grant 字段都解析不出的记录，其 deny 声明本身也不可信——只发布「能确认的部分」等于发明一条记录里没有的边界。因此 invalid 记录不携带任何投影：不授予、也不拒写；Full-access 下其曾登记的路径恢复 ambient 可写。这是有意的取舍而非疏漏：能写坏存储的攻击者本就有 ambient 权限（store 在 `$DSH_HOME` 内，受限 Full-access 下本就受 deny 保护），而损坏面由 `list` / 面板的 `invalid` 状态显著报告。若未来要保留部分可解析记录的 deny 边界，应以单独字段实现，不能借多 grant 字段歧义记录重建语义。

缺失路径的内核启动若不能表达该负授权必须失败关闭，不能因无法挂载路径而裸启动。既有进程仍保留启动快照。

### 面板与模型说明修订（2026-10-13）

面板响应的 `mode` / `effectiveAccess` 由活会话在宿主派生，只作展示，客户端不能上传授权事实；兼容旧响应缺字段时不猜测有效权限。每根并列显示登记策略与当前有效权限，工具 cap 单列说明。继承与固定读写之间两向切换都在某个模式下扩权，因此均要求确认。模型拓扑在三个模式下均列出配置的工具 cap。

### 进程诊断与 Linux 后端修订（2026-10-13）

Full-access 包装保留受限 prefix 对应的 `enforcement`、`denialSignatures` 与 `runnerFailureRules`，在 shell execution 的公开 `result()` / PTC 返回结果上补事实；execution 身份、调用上下文、缓存和同步/异步形状不变。runner 初始化失败优先于 kernel denial，不把信号退出或成功恢复的命令标为拒绝。`proc.sandbox` 的私有 jobs 事实仍是上游限制，不伪造未观测的进程事实。

PTC 接缝改为公开 `ctx.ptcRuntime.run()`，不包装实现类的私有 `execute`。旧版 shell 的公开 `run` / `start` 同样包装（前台 run 不经过 start/execute），普通 shell、PTY 与 PTC 仍从同一 scope 取策略；真实组合冒烟及安装副本同时验证 Full-access 主根/ambient/固定读写允许、只读拒写和结果事实。

Landlock 的 allowlist 无法实现 Full-access 子树减法，该组合不再直接判 unsupported，而是选 bubblewrap mount 后端：主机根原样读写、只读根单独 ro-bind。不带 workspace-write 的 PID、proc、device 或 tmpfs 替换，保持其他区域的原模式。该路径需要宿主安装且可执行 bubblewrap；不可用按 runnerFailure 报告，绝不裸启动。选择新后端时结果诊断同时切为 bubblewrap 的实际方言，不能保留 Landlock EACCES 拼写。bwrap 的 workspace-write temp mask 下注册的只读树也以 ro-bind 显式恢复读取。

**如实记录**：该回退不在 profile 层预探测 bubblewrap 是否安装——`restrictedExecution` 只借 `confine` 的 read-only 骨架变换 argv，bwrap 缺失要到子进程 spawn 时才以 ENOENT / runnerFailure 形态出现。行为是 fail closed（绝不裸启动），但用户看到的报错是「进程启动失败」而非「后端不可用」；诊断质量限制已知，不混淆为权限拒绝。

### 外部审查返工修订（2026-10-14，PR #12 评审）

评审复现了两个 Full-access P1 绕过；修复设计经用户批准，另有一个本批一并修复的 Linux 可用性问题。

#### 权限未知不等于没有限制（P1）

**复现**：两个 stack 共用同一 store，第二个 `registry-contended`、发布空 scope，deny 集为空——Full-access 的 fs fence 与进程 fence 都把它读作「没有限制」，可以覆写另一进程登记的 `read-only` 根。**决定**：scope 新增 `authority: 'available' | 'unavailable'` 事实，注册表在构造（覆盖 config-invalid 与 acquire 前）、`enterContended` / `enterStorageFailed`、以及 `releaseAuthority` 转场开头标记 `unavailable`，`openDomain` 发布完全部存储记录后才标记 `available`。该事实不可用时：

- fs fence 把 `danger-full-access` 降为上游 `workspace-write` 语义——可写集 = `writableRoots({...policy, mode:'workspace-write'})`（主根 + 平台 temp），不并入 scope 的 writable 成员；
- 进程 fence 不再走 restricted profile，而是用 `clampedExecution`（以 `['true']` 探一次 `workspace-write` 的 `super.confine`、保留其 profile 前缀与 enforcement / denialSignatures / runnerFailureRules）把 shell / PTC / PTY 的 ambient 执行钳进上游 workspace-write confine；
- 模型拓扑在 Full-access + authority 不可用时固定陈述降级句（`REGISTRY_UNAVAILABLE_NOTE`），其他模式与零根仍不贡献；
- `workspace-write` 与 `read-only` 模式不变：那里 scope 本就为空，不追加授予。

**取舍与残余**：降级是有意的近似——「主根 + temp」是上游本身可证可授的最大安全集，比「拒绝一切执行」可用、比「放行 ambient」安全。残余已记录：该进程内 Full-access 进程写不了 `read-only` 根（好），但也写不了其它进程合法登记的 `inherit` / `read-write` 根（收窄，接管后恢复）；模型与面板看到的是陈述而非新模式名。

#### Full-access 不得沿用旧 FsTarget（P1）

**复现**：先 resolve 一个普通目录内的文件，再将其父目录替换为指向 `read-only` 根子目录的符号链接，`writeText(oldTarget)` 用启动前的 targetKey 通过 deny 检查并覆写被保护文件（workspace-write 本来就重解析，所以只有 Full-access 有洞）。**决定**：`checkedTarget` 只在「`danger-full-access` 且 deny 集为空」时返回调用方 target（逐字节保持上游零根行为）；其余情形一律 `resolve(target.displayPath)` 取新 target、以 `fresh.targetKey` 跑 deny 检查，并把 `fresh` 交给实际 mutation——检查的身份与写入的身份始终同一个，Full-access 与受限模式一致。

#### bwrap 对缺失 deny 根改用 `--ro-bind-try`（已由后续 P1 修订取代）

`--ro-bind <missing recordedPath>` 会让 bwrap 启动即失败（"Can't find source path"），于是一个被删除的 `read-only` 根会打断 Linux 上**所有** Full-access shell（以及它位于 temp 下时的 workspace-write）。**决定**：`denyProfileArgs` 与 `restrictProfileArgs`（含 landlock→bwrap 分支）对 deny 根一律使用 `--ro-bind-try`：源缺失时跳过该 bind 而不是让整个命名空间启动失败。`--ro-bind / /` 的方言识别与 grant bind（`--bind` / `--ro` / 各类 `--rw`）不动。**残余**：Full-access 进程可以在 bwrap 命名空间里重建被删目录并写入——fs fence 仍按 `recordedPath` 拒写，该残余是可接受的进程面缺口，与「missing 根不解除只读边界」的登记语义并存。

#### cordis.patch.yml 注释订正

进程 fence 行注释此前写 `ctx.ptcRuntime.execute`；代码包装的是公开 `run`（私有 `execute` 不作为跨包接缝）。注释已改为 `ctx.ptcRuntime.run`，并补记未知 authority 的 Full-access 降级。

回归：`tests/b9-review-regressions.spec.ts`（反转的两条 P1 复现）、scope / registry-lease 的 authority 状态断言、process-fence 的 clamped prefix 与 unresolvable-terminal 断言、dialects 的 `--ro-bind-try` 期望、prompt-context 的降级句。

### 缺失 deny 根必须失败关闭（2026-10-14，PR #12 最新 P1）

本节取代上述 `--ro-bind-try` 决定。fs fence 只约束进程内文件工具，不能兜底 shell、PTC 或 Agent PTY 的写入；把缺失源跳过会让可写的父挂载暴露同一路径，命令可重建目录并写入，因此该残余违背「missing 根不解除只读边界」的不变量。

`denyProfileArgs` 与 `restrictProfileArgs`（包括 Landlock 转 bubblewrap）对拒写根统一使用强制 `--ro-bind R R`。路径在登记后或 profile 构造后消失时，由 bubblewrap 在执行目标命令前拒绝启动；不做先 stat 再可选挂载，不放行裸命令，也不授予父目录额外权限。目录恢复后同一 profile 可再次启动，ambient 写入与该根拒写的边界保持原状。代价是缺失根会阻断依赖该拒写挂载的新进程；用户可恢复目录，或显式移除登记。

回归：`tests/missing-deny-root.spec.ts` 覆盖 Full-access bwrap、Landlock fallback 与 workspace-write 可写父挂载三种构造，固定强制挂载拼写；Linux 原生用例在构造 profile 后删除根，验证启动失败、命令未执行、目录未重建，并验证恢复目录后的 ambient 可写与只读根拒写。原生执行前先探测 bubblewrap，沿用已有 kernel-runner 必须执行/显式跳过规则。现有 process-fence 测试同步强制挂载期望。

### 用户终端直通与 `$DSH_HOME` 负授权修订（2026-10-14）

评审返工的两项用户产品决策，覆盖本节之前 `spawnTerminal` 的 env 标记机制与 deny 集构成。

#### 面板用户终端任何模式都不受本插件约束

**问题**：原机制用 `env.DSH_SESSION_ID` 恢复会话，但上游 `dsh-api-terminal-controller` 给面板终端 spawn 时同样盖 `DSH_SESSION_ID: agent.id`——按该标记识别会把**用户**终端一并 confine。决定按用户定案：沙箱保护的是 agent 行为，面板终端是用户行为，本插件任何模式都不介入。

**机制**：agent PTY 与用户终端的结构差别在 env——全部 11 个受支持版本的 `dsh-terminal-bash` backend 启动 agent PTY 时经 `childEnvironment` 盖 `DSH_PTY_SESSION_ID: spec.sessionId`（与 `DSH_SESSION_ID: spec.owner.id` 并列），而面板 controller 只盖 `DSH_SESSION_ID`。`spawnTerminal` 包装据此判别：`DSH_PTY_SESSION_ID` 缺席 → 用户终端，任何模式直通；存在 → 按 `DSH_SESSION_ID` 恢复会话与策略，受限时前缀 argv，会话不可解析且 `hasActiveDenyRoots()` 时 fail closed 拒 spawn。`ctx.terminals` 本身不包装：`optional-persistent-terminals` 组 `isolate: terminals` 使 registry 在 web profile 上不可达，共享 `spawnTerminal` + env 判别同时覆盖隔离与未隔离两种挂载。

**marker 合同升为启动断言（PR #12 评审订正）**：`DSH_PTY_SESSION_ID` 是判别 agent 与用户终端的唯一事实，env 键不是导出符号，单靠版本或导出探测无法确认它仍被盖章——backend 一旦停盖，agent PTY 会被误判为用户终端而在受限 Full-access 下静默直通（fail-open）。因此 `multi-root-compat` 门禁在注册服务前运行 `src/compat/pty-marker.ts` 的内容探针：经 `@deepseek-ai/dsh` 锚点解析已装 backend 的发布产物并核验其中仍写入该 marker。backend 缺席时合同空虚成立（无 backend 即无 agent PTY）；backend 在而 marker 不可确认（未写入或源码不可读）时判 `unverifiable`，拒绝整个插件装载而非放行——与 `mixed`/`incomplete` 同级，`DSH_MULTI_ROOT_COMPAT=warn` 不可放宽，升级车道的「装载被拒」本身就是该版本破坏合同的证据。

**已知保守性**（如实记录）：`hasActiveDenyRoots()` 是全 store 级判断——任一 primary 存在显式只读根、或 authority 不可用时即返回 true。一个携带死会话标记的 agent PTY 因此在所有 primary 上被拒 spawn，而非仅所属 primary；该路径只覆盖会话已消亡的异常场景，方向是 fail closed，有意不做每主根细粒度判别。

#### `$DSH_HOME` 在受限 Full-access 下加入 deny 集

**决定**：scope 配置新增 `dshHome`（patch 行以 `dshHomePath()` 注入；非绝对路径日志报错并忽略）。`resolve()` 在 `danger-full-access` 且（registry/工具 cap 派生的 deny 集非空 **或** authority `unavailable`）时把 canonical home 追加进 `deniedRoots` 并以 `protectedHome` 暴露；`workspace-write` / `read-only` 与零根健康 authority 的 Full-access 都不追加（保持零根直通）。主根位于 home 内时 deny 胜出（Full-access 下主根不可写），不做剔除。fs fence 对 home 命中给出专用拒写文案；进程 fence 的 restricted / clamped prefix 自动携带该 deny——`clampedExecution` 改为 `(policy, deniedRoots, signal)`，按 workspace-write 分支同一规则把 deny 集 graft 到探针 profile 上（POSIX 用 `denyProfileArgs`，Windows 用 `widenWindowsProfile(…, [], denied, primary)`），`DialectUnrecognizedError` → `SandboxUnavailableError` fail closed（含 Landlock 在主根为 `~` 等不可表达情形）。模型拓扑在 `protectedHome` 存在时固定陈述「`$DSH_HOME` 目录下写入被拒」并打印绝对路径。

**Windows 风险如实记录**：Windows 路径的 deny 经 `runWindowsDenied` 对 deny 根整树递归写入**持久化** deny ACE（含父目录 `FILE_DELETE_CHILD` / `WRITE_DAC` 防移除守卫），拆卸时**不撤销**——ACE 只匹配 broker 为该根派发的 deny-only 组 SID，ambient 进程不受影响，但 `$DSH_HOME` 全部节点 ACL 被长期改写、每次受限 spawn 都要整树 `readdir`+`SetSecurityInfo`；任一节点不可写/不可改 DACL 时整个 spawn 在启动前 fail closed。`$DSH_HOME` 内含 storages/、lease 文件、profiles 与宿主自身工件——宿主进程不在受限令牌内不受影响，但该持久化 ACL 写入量与节点失败面是本轮已知的平台代价，未另造机制。

回归：process-fence 的 agent/user 终端分轨断言（controller 形状直通、backend 形状受限/钳制、不可解析会话 fail closed）、scope 的 `protectedHome` 全触发矩阵、b9-review-regressions 的 home 拒写（含主根位于 home 内）、patch 行 `dshHome`、prompt-context 的 home 陈述句。

### 临时区与反向包含修订（2026-10-15）

本节取代前述未知 authority 的「上游 workspace-write（主根 + temp）」降级。共享临时区允许合法登记只读根，读不到登记表的进程不能证明这些 grant 安全。authority 不可用期间，**Full-access 与 workspace-write 均只授予主根写权限**，不授予共享临时区；read-only 不变。fs 从同次 scope 取主根；sandbox 从上游 read-only 骨架仅 graft 主根，保留同步/异步返回形状与实际后端诊断。Full-access 的 shell / PTC / Agent PTY 仍经同一 clamped prefix。主根本身位于临时区时，仅其子树可写，临时区兄弟目录仍不可写。接管后正常 grant / deny 恢复，用户终端仍直通。

sandbox 在 confine 入口捕获一次 scope，避免异步 profile 探测后混用另一份权威快照；新进程沿用启动时权限快照的既有语义。模型在 Full-access 与 workspace-write 下均陈述仅主根可写且共享临时区不可写；权威未知时不呈现旧成员的 grant。

拒写与授予的相交判断改为**双向包含**。不仅 deny 在 grant 下，grant 在 deny 下也必须限权：例如 home 包含主根，或已登记的只读根包含平台临时区。Seatbelt 追加祖先 subpath deny，bubblewrap 在 grant 后强制 ro-bind deny 根；Landlock 与 Windows allow-token profile 无法减法，两个方向的重叠都拒绝启动。Windows read-only 骨架 graft 主根时同样检查该重叠，不能因原 mode 为 read-only 而漏判。缺失 deny 源仍失败关闭，不改用可选挂载。

回归见 `tests/authority-boundaries.spec.ts`：双真实 registry stack + 临时区只读根的 write/edit、两种可写模式、接管与显式移除、四后端主根授权、双向相交和 Seatbelt/bwrap 原生执行；Windows 原生主根授权与容量回归在 `tests/windows-native.e2e.ts`。执行证据统一记路线账本。

### 祖先目录改名不得解除拒写（2026-10-15，PR #12 评审 P1）

**复现（macOS 原生 sandbox-exec 已验证）**：受限 Full-access profile `(version 1) (allow default) (deny file-write* (subpath "$T/parent/root"))` 下，直接写 `root/f` 被拒；但 `mv "$T/parent" "$T/parent2" && echo hacked > "$T/parent2/root/f" && mv "$T/parent2" "$T/parent"` 成功改写只读根。Seatbelt 只检查被操作路径本身，祖先目录在 subpath 之外；改名成功后 fs fence 的 deny 集仍记录旧 `recordedPath`，进程内 fence 同样放行——所以必须由内核在改名这一步就拒绝。bwrap 同理：`rename` 挂接点本身返回 EBUSY，但挂接点的祖先仍可被改名，被删路径由后续 profile 的 `--ro-bind` 落到重建的假目录上。

**决定**：deny 边界必须钉住拒绝根的每个祖先目录，使祖先改名（而非只改子树）不可能发生。

- **Seatbelt**：deny 形式从 `(deny file-write* (subpath R)…)` 扩为 `(deny file-write* (subpath R)… (literal A)…)`，A 为被拒根的每个真祖先目录（不含文件系统根），`restrictProfileArgs`（Full-access）与 `denyProfileArgs`（workspace-write 的 covered 根）一致。literal 只拒绝对祖先目录本身的 file-write*（改名、chmod、touch、unlink），其子孙照常按 grant 判定——`touch $T/parent/sibling` 已实测放行。
- **bwrap**：把每个祖先做成命名空间内的挂接点（`--bind A A` 自绑），`rename(祖先)` 返回 EBUSY。`restrictProfileArgs`（含 Landlock→bwrap 回退）在 `--bind / /` 之后、全部 `--ro-bind R R` 之前按浅→深顺序放置；`denyProfileArgs`（workspace-write）只对严格位于可写 **bind** 挂载目标内的祖先自绑——`--tmpfs` 目标内的祖先不自绑（tmpfs 内的改名只搬动命名空间私有挂载、不伤宿主，而自绑反而会暴露并使可写 tmpfs 所遮蔽的宿主内容），可写目标之外（含挂载点自身）的祖先本就不可改名。ro-bind 仍保持最后，避免任何自绑遮蔽 deny。
- **Windows 不受影响（已被取代）**：deny ACE 写在目录对象上，`rootDenySid` 按路径确定，父目录改名不影响该对象上的 ACE——当时判断边界随目录走，不需要祖先钉扎。**本条已被 [ADR-0020](../decisions/ADR-0020-windows-normal-deny-groups.md) 的 Phase B 修订（2026-10-16）取代**：ACE 确随对象走，但改名把受保护子树搬到 recorded deny 集不覆盖的新路径——宿主 fs fence 只匹配登记拼写，新路径下的对象不再被其覆盖（shell→宿主新路径缺口，R1）——故 Windows 祖先钉扎实为必需并已由 ambient deny runner 实施。
- **Landlock→bwrap 回退**同享同一组 `--bind A A`。

**代价**：受限 Full-access 下进程对拒绝根（含 `$DSH_HOME`）的任一祖先目录本身失去写权限——不能 rename / chmod / touch 这些目录，例如 `$DSH_HOME` 为 `~/.dsh` 时受限进程不能改名家目录本身；祖先目录内的读写不受影响。该收窄是刻意的：改不掉祖先就搬不走拒写边界。Linux 侧假设（祖先自绑使 rename 失败）由 `tests/authority-boundaries.spec.ts` 的 bwrap 原生用例在 CI 上验证，本机无 Linux 环境不作原生断言。

回归：`tests/dialects.spec.ts` 的祖先字面量/自绑拼写与排序、`tests/process-fence.spec.ts` 的 deny 形式断言、`tests/authority-boundaries.spec.ts` 的 Seatbelt 原生改名拒绝（Full-access 与 workspace-write covered 根两路）——原生用例同测「祖先被改名失败 + 同父目录兄弟文件照常可写」。

### 负授权保留与顺序无关冲突（2026-10-16，分支安全审查 Phase A）

分支安全审查（[2026-10-16 分支安全审查与硬链接隔离修复计划](../plans/completed/2026-10-16-branch-security-review-and-hardlink-isolation.md)）在 `feat/sandbox-permision-harden` 上证实 R2、R3 两条 P1 真实可达，本节记录其定案修复；R1（Windows 祖先改名跨工具绕过）与 R4（硬链接 ACL 副作用）按该计划的 B/C 阶段另行实施，实施状态以路线账本为准。

#### read-only 的 deny 在 graft 之后应用（R2）

`widenForScope` 原先只在 workspace-write 分支调用 `denyProfileArgs`；read-only 分支 graft 完固定读写根即结束。一个无需手改存储即可构造的状态——子根登记只读后删除目录，再把仍存在的父根登记为固定读写——会让三个 POSIX 后端的 read-only profile 同时漏掉拒写边界：进程面可写、fs 面拒写。现在两种受限模式都先扩宽/嫁接、再对同一 deny 集应用 `denyProfileArgs`：Seatbelt 在 allow 之后追加 deny（last match wins），bwrap 沿用缺失根失败关闭的决定使用强制 `--ro-bind`（缺失源启动即失败），Landlock 无法表达「rw 祖先内的只读子树」仍抛 `DialectUnrecognizedError` 并转成 `SANDBOX_UNAVAILABLE`；windows-acl 此前已在 `widenWindowsProfile` 拒绝同一重叠。同步/Promise 返回形状与 `enforcement` / `denialSignatures` / `runnerFailureRules` 不变。

#### 成员冲突：顺序无关、负授权保留（R3）

`classifyStoredRoots` 改为两遍：

- **第一遍逐条独立判定**：结构信任（id、唯一 grant 字段、recorded boundary 绝对、非网络/设备路径），并以 **recorded boundary** 判定主根重叠——先于 `path` 的 redirect 解析，不让攻击者可控的当前目标参与授权比较；之后才解析当前路径判 `redirected` / `missing` / `available`。
- **第二遍对全部结构有效记录的 recorded boundary 两两比较**（含 missing 与 redirected）：任一方向包含即双方判 `invalid`、`invalidReason: 'membership-conflict'`（内部字段，不持久化不上线）。冲突集合从第一遍快照构造，与迭代顺序无关；展示排序、`move`、alias、refresh 与重启都不能把一条明确的只读登记变成「没有边界」。

发布规则相应拆分：结构 invalid 的记录照旧不发布任何投影（连 grant 都解析不出的记录其边界声明不可信——前文 PR #12 订正的取舍不变）；成员冲突的记录以 withheld、仅负授权形式发布——成员资格与写授权都拿不到，但 recorded boundary 仍进入 `deniedRoots`。修复路径是操作者显式移除其中一条登记，在此之前拒绝放行两侧授予。

新增与复活的冲突校验和分类共用同一份结果：`registry.add` 对每条既有状态调用 `reservedRootBoundary`（结构有效记录的单一 recorded grant，含 missing、redirected 与 membership-conflict），并**按索引**精确豁免本次复活的同一行——按行而非按路径，同路径的其他记录仍保留其边界。该 helper 只从分类结果推导，不引入平行授权表；scope 的 deny 集仍只来自 `setAdditionalRoots` 单一写口。本节取代 ADR-0004 第 10 条「redirected 先于重叠判定」的顺序描述与「重叠者全部不授予且不保留 deny」的隐含结果，历史条目保留。

回归：`tests/roots.spec.ts`（reservedRootBoundary 各状态、三方重叠不依赖顺序、recorded boundary 先于 redirect 判主根重叠、损坏记录不进冲突遍）；`tests/registry.spec.ts`（missing/redirected 子根的两个包含方向拒绝新增、redirected 保留原边界、legacy 重叠两种展示顺序、move/alias/refresh/重启后 deny 不变、冲突根 withheld 且三模式 deny 保留）；`tests/sandbox-multi-root.spec.ts`（mock 上游 `confine` 的四方言 read-only 组合，sync/Promise 两形状：Seatbelt deny 在 allow 之后、bwrap 强制 `--ro-bind`、Landlock 与 windows-acl fail closed、无 graft 时逐字节直通）；`tests/b9-review-regressions.spec.ts`（重建缺失只读子根后，真实 `MultiRootFileSystem` 的 writeText/edit 仍拒绝、内容不变）。

## 来源与验证

各修订段内列出的回归入口为：`tests/b9-review-regressions.spec.ts`、`tests/missing-deny-root.spec.ts`、`tests/authority-boundaries.spec.ts`、`tests/dialects.spec.ts`、`tests/process-fence.spec.ts`、`tests/roots.spec.ts`、`tests/registry.spec.ts`、`tests/sandbox-multi-root.spec.ts`、`tests/windows-native.e2e.ts`。原生执行状态与平台覆盖只维护于[路线账本](../plans/active/2026-09-12-multi-root-workspace.md#b9附加根三态权限与跨-sandboxmode-执行一致性2026-10-13)。


## 限制

本附录保留历史修订原文：被较晚修订取代的条款（如 `--ro-bind-try`、未知 authority 的 workspace-write 降级）以较晚修订为准。Windows、Landlock 与 bubblewrap 的原生证据以路线账本为准；未执行组合不得宣称成立。
