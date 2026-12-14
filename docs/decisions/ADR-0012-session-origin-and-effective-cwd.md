# ADR-0012: Session 原始项目与当前执行目录分离

## Status

Accepted

## Date

2026-10-10

## Context

DSH `0.2.1-alpha.2` 新增 `workingDirectory` 和实验性 Worktree 服务。原生文件工具、bash、PTY 和 LSP 开始使用可变执行目录，而 `sandboxPolicy.workspaceRoot`、Workspace Files scope 和 Session header 仍以原始项目为边界。动态 cwd 解决相对路径解析，不能替代多根授权。上游差异与源码定位见[接口审查](../reference/dsh-0.2.1-migration.md)。本决策扩展 ADR-0001、ADR-0008、ADR-0010 和 ADR-0011 的 cwd 假设，不更换授权模型。

## Decision

### 身份、解析与授权

| 概念 | 当前实现的唯一来源 | 用途 |
|---|---|---|
| Session 原始项目（sessionOriginRoot） | `session.header.cwd` → `sandboxPolicy.resolve({ session }).workspaceRoot` | canonical Registry 主键、Primary root、面板 authority |
| 当前执行目录（effectiveCwd） | 上游 `workingDirectory.get/ensure(session/agent)`；旧宿主使用 header cwd | 新操作的相对路径和默认 cwd；不是授权来源 |
| Additional roots | Registry 验证后经 `multiRootScope.setAdditionalRoots()` 发布 | 显式授权的附加目录 |
| authorizedRootSet | `writableRoots(policy)` + 当次 scope 中可用的 Additional roots | workspace-write 修改范围，包含上游平台临时区；read-only 不增加写授权 |

不新增 cwd 持久化表，也不包装 `workingDirectory.set()`。`ensure()`、持久化 `working-directory/change`、恢复缺失 cwd 和 resume projection 均归上游。切入附加根、普通子目录或未登记目录不改变主根、Registry key 或根集合。上游可以把 cwd 设置到未授权目录，因为 stat/read 并非写授权；之后的写入仍被原始 policy + scope 拒绝。文件读取仍继承上游各模式的公开读取边界，插件没有引入额外的读取 ACL。

### LSP

新版工具以 effective cwd 作为 query 的 `workspaceRoot`，该请求没有 Session 字段。`tools/execute` 的公开 around-dispatch waterfall 在 AsyncLocalStorage 中携带调用 Session；scope 查询用 header 原始项目（header 缺失时使用 sandboxPolicy 的部署 fallback；两者均缺失则拒绝），相对 filePath 用传入的执行目录，canonical target 决定所属根。不能根据 cwd 搜索任意 Session 或注册表：两个会话可以共享 cwd 而拥有不同主根。

同一根的查询继续交给上游 stdio provider 池化；切换 cwd 不创建另一份项目身份。未授权路径交回上游时使用原始主根与绝对目标，避免把相对路径误解成主根内同名文件。非工具直接 query 保留原公共接口语义。旧宿主没有 around-dispatch seam 时此监听不产生行为，其原生工具本来就传 header cwd。

### 指令

成功的 `tool/call` / `tool/result` 配对仍是唯一 touch 成功判据。相对路径在 call 发生时捕获上游 effective cwd；原生工具执行中的 `fs/observed` 提供真实 canonical target 时优先采用它，覆盖 `ensure()` 恢复和并发 cwd 变化。执行上下文与状态均按 Session 隔离，不以当前全局 cwd 推导。

发现继续钉在附加根，global display path 不作为项目相对路径接受；即使 `$DSH_HOME` 或共享 agents home 位于已登记根内，也不由插件重复加载全局候选。解析目标与读后路径身份再校验，异步 I/O 后再次检查 scope：已撤销或 redirect 的根不投递新规则，旧规则明确撤销。

插件在 native pre-step 完成后检查这一批消息的 `agent-instructions` baseline metadata；同一绝对文件、同一完整 SHA-1 content digest 已由 native 消息表示时，不再添加一份插件副本，但仍登记自己的根范围，以便后续显式撤销。没有可验证 metadata 或文本不同就正常投递，绝不从提示词 prose 推断 authority。

投递状态区分插件投递与 native 代投递；native 的 `remove` 按代投递时记录的 display scope 使对应 digest 失效，baseline 替换则使全部 native 代投递 digest 失效（新项目可能复用同名 scope 而没有 remove）。失效保留绝对 scope 和已考察 nested 目录，即使补发因预算或构造失败延后也会重试；本批消息仍表示同一绝对文件与完整内容时继续去重，否则下一步由插件补发。native 撤回不使插件自身投递的 digest 失效。插件自己的 scope/digest 不因 cwd 变化清空；上游主动重新呈现其 baseline 属于上游协调行为，历史文本不被修改。

### 面板与 Workspace Files

面板仍只提交 live `sessionId`，host 的 Primary root 始终来自 header。`RootsView.effectiveCwd` 是可选显示字段，在根列表之外展示「当前执行目录」，不能用于文件树 root-entry 或任何 Registry mutation。Session catalog 可订阅时切换会清空旧 view、菜单与编辑状态并重新 list；旧请求回包须同时匹配 request epoch 和 Session id。文件树已有相同 Session identity 检查。旧客户端可忽略新字段。

原生 Workspace Files 的 session scope 仍是 header cwd，其协议相对路径保持项目相对；附加根树继续用明确 root-entry，未因动态 cwd 改写协议含义。

### Worktree 与进程快照

不实现或替换 Worktree 服务。checkout 内 `.agents/worktrees/` 是已授权根的后代，普通 `.git` 文件指向共享 gitdir（不是目录 symlink）；只有 gitdir 也在既有可写集合中时创建/修改合法。在 Additional root 中创建使用 Session 原始 policy 和附加根 grant，切回后所有注册仍属于原始项目。

外部 gitdir、逃逸 symlink、未登记 repository 或未授权的自定义 pool 不能通过扩大权限解决。上游失败/取消可能留下 branch 或 checkout，插件不登记、不自动清理它们。删除当前 checkout 后上游 `ensure()` 恢复 header origin；显式登记的附加目录消失仍由 Registry 的 missing/redirected 机制处理。

已启动进程/PTY 保留自己的 cwd 与内核授权快照。Registry 撤销影响后续 fs 调用和 confine，不承诺回收已运行进程的能力；要回收旧快照，应结束旧进程再启动。新服务没有同步修改旧 shell 的 `cd`。

## 修订：B9 下 authorizedRootSet 的 read-only 行（2026-10-13，Amendment）

Status 保持 **Accepted**；Session origin、effective cwd、LSP 身份、指令 touch 与进程快照语义不变。决策表中 `authorizedRootSet` 行的「read-only 不增加写授权」按 B9 合同收窄为：`read-only` 会话不再增加**继承**授权的写权限，但显式 `read-write` 登记根在该模式下仍获得写授权（见 [ADR-0017](./ADR-0017-three-state-root-access-and-sandbox-modes.md) 九格矩阵）。已启动进程保留启动快照、Registry 撤销只影响后续调用的约定不变。

## 修订：面板工作目录标签（2026-10-24，Amendment）

`RootsView.effectiveCwd` 仍仅用于显示。面板不再单列当前执行目录，而在匹配根的别名旁显示「当前Agent工作目录」标签：先匹配目录本身，再匹配最近的列表祖先；无匹配时不显示标签。主根显示名称改为「主要工作目录」。此展示不改变 Session 身份、Registry 主键或授权集合。

## 修订：上游把 policy root 改为有效工作目录（2026-11-22）

Status 保持 **Accepted**；Session 原始项目、有效 cwd、授权集合与面板显示语义不变，但上游在 DSH `0.2.3-alpha.1` 打破了本文「Session 原始项目 = `session.header.cwd` → `sandboxPolicy.resolve().workspaceRoot`」的等价关系：`dsh-sandbox-policy` 现在把 `resolve({session}).workspaceRoot` 设为 `workingDirectory.get(session) ?? header.cwd`（有效工作目录），`dsh-api-workspace-files` 的 live Session scope 也随之使用该有效根。

本文的决策不变，身份来源改为显式推导：

| 概念 | 来源 |
|---|---|
| Session 原始项目（sessionOriginRoot） | `session.header.cwd`（唯一定义；没有 live Session 时才回退 `policy.workspaceRoot`） |
| 上游执行边界 / 路径基 | `sandboxPolicy.resolve({session}).workspaceRoot`（有效目录，随 Host 移动） |

实现集中在 `src/compat/session-directory.ts` 的 `originDirectory` / `policyOriginRoot`；`src/scope.ts`、`src/registry.ts` 的准入键、`src/instructions.ts`、`src/review-context.ts`、`src/command.ts`、`src/workspace-files.ts`、`src/process-fence.ts` 用原始目录作 Registry/scope 键，`src/sandbox.ts` / `src/dialects.ts` 继续用 `policy.workspaceRoot` 做执行与内核轮廓。

上游把主边界移到有效目录是有意语义（Host 的 Worktree 服务在 checkout 内工作需要边界随 cwd 移动），插件不把主边界强钉回原始目录；插件的保证只针对自己发放的授权：附加根成员、`read-only` 拒绝与 `toolAccess` 上限必须继续按原始目录生效。因此未登记目录的写由上游 policy 决定，而「身份、附加根授权、指令撤销、面板主根」不随 cwd 改变。

安全理由（按有效拼写查表的后果，而不是可用性问题）：Host 移动 Session 目录后，按有效拼写查 scope 表得到空集，`deniedRoots` 与 `toolAccess` 上限随之丢失；若新目录落在已登记的 `read-only` 附加根内，`workspace-write` 会话可能获得该根写权限。`workspace-root/change` 事件（stateVersion 3）与旧 `working-directory/change` 都在 resume 重放中接受。回归测试见 `tests/working-directory.e2e.ts`；上游差异见[0.2.3 接口审查](../reference/dsh-0.2.3-migration.md)。

## 修订二：不可用 authority 的 clamp、冷会话 origin 与恢复边界（2026-11-22）

外部复核指出三个同源缺口，修复都围绕「有效目录不是身份」：

1. **不可用 authority 的进程 clamp**：`clampedExecution()` 原先把 `policy.workspaceRoot`（有效目录）作为唯一可写根，而文件径 `src/fs.ts` 在 `authority === 'unavailable'` 时只授 `scope.primaryRoot`。Session 移动后进程可获得有效目录写权限，超出 fail-closed 降级边界。现在 clamp 用 `policyOriginRoot()` 推导原始主根（无 live Session 时回退 policy root，与 fs 一致）；Windows ACL 的 profile 交叉校验仍使用 policy root（上游 profile 的实际 workspace），只有 graft 的授权根用原始主根。
2. **冷会话 Files 身份**：upstream 对 stored Session 的 wire root 取投影缓存中的有效目录，插件却在没有 live Session 时回退 wire root 查 Registry。现在 `workspace-files` 优先读 `sessionPersistence.stat(id).header.cwd`，按请求缓存一次；不可证明时仍回退 wire root。
3. **恢复后重放边界**：`multiRootInstructions.snapshot()` 每次都以全量 `snapshotEvents()` 重放，恢复后新事件会被 legacy `working-directory/change` 链重新解析（0.2.3 宿主已忽略该事件）。现在每个 Session 只重放一次，并且只重放本进程首次观察时的「恢复前缀」；此后活动由 live 监听按 `effectiveDirectory` 处理。历史段仍按当时 cwd 解析。

同时修正 Windows ACL widen 调用：第 4 个交叉校验参数必须是上游 profile 的 workspace（有效 policy root），Registry 授权仍从原始主根取得。回归见 `tests/sandbox-multi-root.spec.ts`（Windows）、`tests/authority-boundaries.spec.ts`、`tests/workspace-routing.spec.ts` 与 `tests/instructions.spec.ts`。

## 修订三：准入快照与 Files 降级边界（2026-11-24）

Registry 在等待准入前捕获 Session 原始根。登记查询、操作 scope 和不可用时的进程 clamp 共用这份身份。操作回调按当次记录的 Session ID 匹配快照，会话在等待期间释放时仍使用原始根。

有效目录作为 wire root 的宿主必须从 live Session 或持久化头取得 Files 原始项目。持久化查询失败时拒绝本次请求，后续请求可以重试。旧宿主继续使用其原始根 wire 语义。共享 Registry 不可用时，原生列表按实际选中目录检查原始根边界，原生搜索按实际搜索根做同样的检查。已知的 withheld 边界继续生效。

## 修订四：目录代际探针的第三代读面（2026-12-14）

DSH `0.3.0` 把 Session 状态注册迁入 `ctx.sessionData`：`SessionProjectionRegistry` 的 `inject = ['sessionData']`，`checkpoint()` 与 `ProjectionCheckpoint*` 被删除，投影快照新增 `meta`（含注册时的 `stateVersion`）。不变量 13 依赖「Host 注册 working-directory 投影时的 `stateVersion`」区分 `1`（0.2.2 行事件代）与 `3`（`0.2.3` 起）；旧探针只调用 `registry.checkpoint()`，在 0.3.0 上会退化为链尾比较（安全但削弱「进入附加根又返回」的归因）。

现在 `src/compat/session-directory.ts` 依次探测三种公开读面：`getProjections`、`getProjectionsFromCache` 的 `meta.workingDirectory.stateVersion`，最后是旧 `checkpoint()`；仍然只认 `1`/`3`，读不到就退回链尾比较。探针仍是结构探测（不比较发布字符串），且新读面要求 `sessionData` provider 存在——这只影响 Host 组合与测试夹具，不改变 Registry/scope 的 origin 身份规则。

## Alternatives Considered

- 用 effective cwd 替换 policy root / Registry key：会隐式授权并错配持久化，拒绝。
- 自建 cwd 状态或替换 bash / PTY / Worktree 服务：重复上游持久化与生命周期，拒绝。
- 全局按 cwd 反查 Session：Session 共用目录时串扰，拒绝。
- 改写上游指令 prose 或把文件内容抬升到 systemPrompt：既不可靠，也破坏上下文层级，拒绝。

## Consequences

原 provider 架构、lease、精确门禁、方言观测克隆和未知方言 fail-closed 保留。新增适配均集中在 `src/compat/`；carrier barrel 不静态加载可选新服务。

安全检查仍是路径身份与上游文件操作/内核 runner 的组合，不能把多次 realpath 声称为跨任意敌对 rename 的原子事务。TOCTOU 边界与已启动进程快照是继承的限制，不能以扩大授权或 full-access fallback 规避。完整执行证据和未覆盖平台只记[路线账本](../plans/active/2026-09-12-multi-root-workspace.md)。

## Related Documents

- [架构](../architecture/multi-root-workspace.md)
- [ADR-0007：Registry authority lease](./ADR-0007-registry-authority-lease.md)
- [ADR-0009：精确版本门禁](./ADR-0009-dsh-compat-contract.md)
- [ADR-0010：附加根指令](./ADR-0010-additional-root-instruction-scope.md)
- [ADR-0011：多根消费方](./ADR-0011-multi-root-workspace-consumers.md)
