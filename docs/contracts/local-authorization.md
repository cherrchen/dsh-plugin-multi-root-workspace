---
schema: 1
id: contract-local-authorization
type: contract
status: current
lang: zh
date: 2026-12-08
---

# 合同：本地多根授权与执行

## 范围

本合同法规定本插件在本地工作区中的授权与执行不变量：主根与附加根的身份、三态访问级别、工具写上限、进程内 fs fence、内核沙箱、Full-access 负授权、Registry authority 与兼容门禁。

适用范围：发布的默认组合是冷 Native（行清单见[本地多根架构](../architecture/local-workspace.md#组件与依赖)），普通安装不装载 Registry、scope 或拓宽 provider，无附加根授权，也不自动迁移旧 JSON；本合同描述的是历史加宽组合与受管私有入口的行为，前者只以隔离测试夹具保留为非默认参考，相关导出代码行未退役，受管运行进程保留 LC1-4 下的既有控制，不宣称受管激活。冷默认只影响全新启动：升级不得在已运行的受保护组合内热替换图，必须等待经过验证的交接或冷退出，不宣称热保护已获证明。

不覆盖：SSH 远端环境的授权与传输（见远端合同）、Auto Review 与 OPS 的适配细节、UI 呈现与文案、安装与发布流程。

覆盖需求：PRD-001、PRD-003、PRD-008；FR-LOCAL-003–006、FR-LOCAL-012、FR-LOCAL-016；NFR-LOCAL-001–004、NFR-LOCAL-008；NFR-001–008。

## 行为合同

**INV-LOCAL-001 根身份与授予目标。** 一条根登记携带其被授予时的 canonical 目录，且恰好一个 grant 字段有效：`recordedPath` = `inherit`、`readOnlyRecordedPath` = `read-only`、`readWriteRecordedPath` = `read-write`。每次解析都重新校验当前 canonical 路径；一旦不再等于登记值，该根为 `redirected`，撤销授予，绝不把权限交给新目标。主根身份取 Session 原始目录（`session.header.cwd`）的原始拼写，不对主根重新 realpath；canonical 只用于几何与执行判断。存量 grant 与当前 canonical 主根重叠时按 `primary-overlap` 处理：成员 withheld，但可信的只读 deny 保留，主根被改名或换成链接不能丢掉该拒写边界。

结构性 `invalid`（缺少/多重 grant、非绝对、重复 id）不发布任何边界；但 `membership-conflict`、存量 `protected-path` 与存量 `primary-overlap` 是“边界完整、成员 withheld”的 deny-only 类：双方成员与写授权 withheld，每条明确的只读边界仍作为 deny 发布，展示顺序、move 与重启都不能撤销它。

**INV-LOCAL-002 可写集合。** 一次解析的 `writableRoots` 等于读写成员与工具上限的交集。`read-only` 根保留成员资格（可读、可路由、可浏览、可注入指令），除 INV-LOCAL-006 的单次提权外任何写入路径都不得获得它；`read-write` 根在只读会话中仍可写。只读不是读隔离。

**INV-LOCAL-003 fs fence 与空根直通。** 进程内文件系统 fence 只从同一份 scope 取授权。未登记附加根时，fence 的行为与上游逐项一致；空根不得产生额外的拒绝或改写。

**INV-LOCAL-004 内核方言一致。** Seatbelt、bwrap、Landlock 与 Windows root-set ACL 必须按同一份 `writableRoots` 拼装 grant；文件工具与受限进程对同一附加根的写行为一致。方言结构无法识别时响亮失败，不静默放宽。

**INV-LOCAL-005 工具写上限。** `toolAccess` 以工具名在真实 `tools/execute` dispatch 上下文（AsyncLocalStorage）中封顶；嵌套 dispatch 只能收窄，不能放宽；dispatch 之外配置非空即按封顶处理。唯一例外是 INV-LOCAL-006 的一次性提权，且只作用于该次 dispatch。工具身份只能来自上游 dispatch，不能来自模型参数。

**INV-LOCAL-006 Full-access 负授权与一次性提权。** `danger-full-access` 下，显式只读根与工具写上限仍然拒绝写入；一旦存在拒写边界（只读根或工具封顶成员）或 Registry authority 不可用，canonical `dshHome` 追加为 `protectedHome`，非提权调用同样受保护，主根位于 home 内时 deny 胜出。

唯一的例外是用户针对当前 dispatch 批准的 `danger-full-access` 一次性提权：approval 结果必须是 `allowed-once`，reason 必须以 `escalate sandbox to danger-full-access: ` 开头，callId 必须等于当前 dispatch 工具上限 store 的 callId，且 standing mode 必须低于 Full-access（standing Full-access 不能产生该标记；无法证明时 fail closed）。该标记只解除本次调用的只读根与 per-tool 封顶拒绝，不能解除 `protectedHome` 或失权降级；它随 dispatch 结束（含异步 settle）撤销，嵌套、兄弟与后续调用不继承。

**INV-LOCAL-007 Provider 品牌门禁。** `ctx.fs` 与 `ctx.sandbox` 必须带本插件品牌；任一外来 provider 占用这两个键时，拓宽授权的行不启动、scope 为空、注册表缺席，绝不把写权限交给外来实现。

维护者批准的 AGENTS.md 第 6 条有限例外只适用于[受管 Native 私有入口](../architecture/distribution-production-wiring.md)。必须同时具备受信安装证明、精确版本和实例的原生 fs-sandbox 与 sandbox-local、真实工具守卫及同一 SQLite Authority。任一项缺失或失效即拒绝。该入口不授予品牌，不挂载普通 Registry 扩权行，不允许 Enhanced、远程或普通安装借用。

**INV-LOCAL-008 兼容门禁。** 支持矩阵是精确版本 allowlist。宿主版本不在清单、核心包混装或安装树不完整时，注入 `multiRootCompat` 的安全相关行不启动，组合退化为“未装插件”。两个 provider 行是例外：它们不注入门禁，以保持 `ctx.fs` / `ctx.sandbox` 可用并退化为上游行为，避免死 profile。

**INV-LOCAL-009 Registry authority 唯一写者。** 同一存储仅持内核 lease 的 owner 打开域并排序 mutation 与新操作准入；follower 经内核认证的本地 IPC 访问，不直接写介质。失权、断线或无法证明边界时，停止新的附加授权，保留拒绝边界，只允许主根回退。

**INV-LOCAL-010 受保护路径与数量上限。** 新增与 revive 的候选 canonical 路径不得等于、位于或包含 `$DSH_HOME`、Registry 介质目录或 lease 目录；保护集合无法证明时拒绝。每个主根的存储记录数受 `maxAdditionalRoots` 约束；超限只拒绝新增，既有记录继续分类与授予。

**INV-LOCAL-011 Workspace 身份与成员归属。** 附加根成员集合属于（存储介质, 主根词法拼写）这一身份，不是单个 Session 私有：`primaryKey(session.header.cwd)` 相同的 Session 在 authority 可用时看到同一记录集，共用存储的多个 Host 也按该键共享。不同拼写是不同 Workspace：指向同一 canonical 目录的符号链接拼写与实际路径各自维护记录，不合并、不双向回退。主根改名或换成链接不会把记录迁移到新拼写；新拼写是一个没有登记记录的 Workspace。canonical 路径只用于几何、执行与 `primary-overlap` 判定，不用于合并 Workspace 身份。

## 拒绝与失效

| 情形 | 结果 |
| --- | --- |
| 登记目录被删除 | 根为 `missing`，不授予；目录恢复后一次 `refresh` / `list` 自动复原 |
| 登记目录或其链接链被替换 | 根为 `redirected`，撤销授予；不跟随新目标 |
| 记录结构损坏、缺少授予字段或声明多个 grant | 记录为 `invalid`，不发布成员投影；其不可信的边界声明也不发布 |
| 两条记录仅因 recorded 边界重叠冲突（`membership-conflict`），包括普通 Registry 兼容处理末尾分隔符或点段后识别出的重叠 | 双方成员与写授权 withheld，但每条明确的只读边界仍作为 deny 发布 |
| 存量记录落在受保护路径（`protected-path`）或与当前 canonical 主根重叠（`primary-overlap`） | 成员 withheld，可信 deny 边界保留；不因主根换链或列表顺序丢失 |
| 新增重复、嵌套、与主根重叠或受保护路径 | 分别以 `duplicate` / `nested` / `primary-overlap` / `protected-path` 拒绝 |
| 达到根数量上限 | `root-limit-reached`；既有记录不受影响 |
| 外来 provider 占用 fs/sandbox | 插件行不启动、scope 为空；不警告后继续 |
| 宿主版本或安装树不匹配 | 安全相关行不启动，行为等同未装插件；provider 行保持上游退化 |
| Registry authority 不可用 | 只允许主根回退；不授予附加根，不使用共享 temp，不把未知外部读当作已授权 |
| 同一主根拼写被多个 Session 或 Host 使用 | 共享同一记录集（authority 可用时）；不按 Session 复制成员 |
| 主根改名或换链后以新拼写进入 | 原拼写保留原记录集；新拼写不继承记录，需另行登记；不自动迁移 |

拒绝必须响亮且可归因；不得以静默授予、静默忽略或更宽权限作为降级。

## 验证映射

| ID | 行为断言 | 实现入口 | 测试入口 | 证据状态 |
| --- | --- | --- | --- | --- |
| INV-LOCAL-001 | 登记目标变化即撤销，不跟随替换后的目录或链接 | [src/roots.ts](../../src/roots.ts)、[src/scope.ts](../../src/scope.ts) | [tests/roots.spec.ts](../../tests/roots.spec.ts)、[tests/scope.spec.ts](../../tests/scope.spec.ts) | verified |
| INV-LOCAL-002 | 可写集合等于读写成员与工具上限的交集；只读根永不写入 | [src/scope.ts](../../src/scope.ts) | [tests/scope.spec.ts](../../tests/scope.spec.ts)、[tests/tool-access.spec.ts](../../tests/tool-access.spec.ts) | verified |
| INV-LOCAL-003 | 空根行为与上游一致；fence 只消费同一 scope | [src/fs.ts](../../src/fs.ts) | [tests/fs-parity.spec.ts](../../tests/fs-parity.spec.ts)、[tests/sandbox-passthrough.spec.ts](../../tests/sandbox-passthrough.spec.ts) | verified |
| INV-LOCAL-004 | 各方言按同一可写集合授权；文件与进程写行为一致 | [src/dialects.ts](../../src/dialects.ts)、[src/sandbox.ts](../../src/sandbox.ts)、[src/windows-runner.ts](../../src/windows-runner.ts) | [tests/dialects.spec.ts](../../tests/dialects.spec.ts)、[tests/sandbox-multi-root.spec.ts](../../tests/sandbox-multi-root.spec.ts)、[tests/parity-matrix.spec.ts](../../tests/parity-matrix.spec.ts)、[tests/authority-boundaries.spec.ts](../../tests/authority-boundaries.spec.ts)、[tests/missing-deny-root.spec.ts](../../tests/missing-deny-root.spec.ts)、[tests/windows-multi-root.spec.ts](../../tests/windows-multi-root.spec.ts) | partial |
| INV-LOCAL-005 | 工具上限只收窄；身份来自 dispatch 而非模型参数 | [src/scope.ts](../../src/scope.ts)、[src/compat/tool-context.ts](../../src/compat/tool-context.ts) | [tests/tool-access.spec.ts](../../tests/tool-access.spec.ts) | verified |
| INV-LOCAL-006 | Full-access 下只读根、工具上限与受保护 home 仍拒绝；单次提权范围受限 | [src/scope.ts](../../src/scope.ts)、[src/registry.ts](../../src/registry.ts)、[src/process-fence.ts](../../src/process-fence.ts) | [tests/escalation-override.spec.ts](../../tests/escalation-override.spec.ts)、[tests/b9-review-regressions.spec.ts](../../tests/b9-review-regressions.spec.ts)、[tests/process-fence.spec.ts](../../tests/process-fence.spec.ts)、[tests/apply-patch.e2e.ts](../../tests/apply-patch.e2e.ts) | partial |
| INV-LOCAL-007 | 外来 provider 使拓宽行缺席，scope 为空 | [src/providers.ts](../../src/providers.ts) | [tests/provider-conflict.spec.ts](../../tests/provider-conflict.spec.ts) | verified |
| INV-LOCAL-008 | 不支持或混装安装退化为未装插件，且不破坏 provider 服务 | [src/compat.ts](../../src/compat.ts)、[src/compat/dsh-version.ts](../../src/compat/dsh-version.ts) | [tests/compat.spec.ts](../../tests/compat.spec.ts)、[tests/optional-peers.spec.ts](../../tests/optional-peers.spec.ts) | verified |
| INV-LOCAL-009 | 单 owner 写介质；follower 经准入访问；失权安全退化 | [src/registry.ts](../../src/registry.ts)、[src/registry-lease.ts](../../src/registry-lease.ts)、[src/registry-operation.ts](../../src/registry-operation.ts) | [tests/registry-lease.spec.ts](../../tests/registry-lease.spec.ts)、[tests/shared-registry-multiprocess.e2e.ts](../../tests/shared-registry-multiprocess.e2e.ts)、[tests/registry-multiprocess.e2e.ts](../../tests/registry-multiprocess.e2e.ts)、[tests/remote-multiprocess.e2e.ts](../../tests/remote-multiprocess.e2e.ts) | partial |
| INV-LOCAL-010 | 受保护路径拒绝新增；超限只拒新增 | [src/roots.ts](../../src/roots.ts)、[src/registry.ts](../../src/registry.ts) | [tests/roots.spec.ts](../../tests/roots.spec.ts)、[tests/registry.spec.ts](../../tests/registry.spec.ts) | verified |
| INV-LOCAL-011 | 同拼写跨 Session/Host 共享记录；不同拼写分离；改名或换链不迁移 | [src/roots.ts](../../src/roots.ts)、[src/registry.ts](../../src/registry.ts)、[src/scope.ts](../../src/scope.ts) | [tests/scope.spec.ts](../../tests/scope.spec.ts)、[tests/registry.spec.ts](../../tests/registry.spec.ts)、[tests/shared-registry.spec.ts](../../tests/shared-registry.spec.ts) | verified |

证据状态说明：`verified` 表示存在针对该不变量的直接断言入口；`partial` 表示覆盖依赖平台、运行环境或仅覆盖部分路径。INV-LOCAL-004 在本机以真实 macOS Seatbelt 执行验证，Windows/Linux 内核 lane 未在本机运行；INV-LOCAL-006 的 macOS 真实围栏用例已执行，Windows/Linux 平台矩阵缺失；INV-LOCAL-009 的 macOS 跨进程 e2e 已执行，Windows lease/authority lane 未运行。本表记录生产 `src/` 入口的验证；S6-3 的私有执行适配实现与测试见[执行适配架构](../architecture/execution-adapter.md)与[候选验收报告](../reports/2026-12-19-stage-6-execution-adapter-acceptance.md)，在 S6-4 装配前不改变这些生产入口的证据状态，也不把一次历史通过升级为所有平台与版本的永久证据。

## 相关文档

- [产品定义](../requirements/product-definition.md)：产品边界与稳定承诺。
- [根注册表合同](./root-registry.md)：持久化、校验、生命周期与多 Host 准入细节。
- [本地核心架构](../architecture/local-workspace.md)：provider 替换、scope 与消费方结构；旧架构归档见[历史归档索引](../reference/historical-archive.md)。
- [Registry authority 架构](../architecture/registry-authority-service.md)：共享存储、IPC 与接管。
- [ADR-0013](../decisions/ADR-0013-per-root-and-per-tool-access.md)：三态访问与工具上限。
- [ADR-0017](../decisions/ADR-0017-three-state-root-access-and-sandbox-modes.md)：跨 SandboxMode 的根访问语义。
- [ADR-0025](../decisions/ADR-0025-shared-registry-authority.md)：共享 Registry authority。
- [ADR-0035](../decisions/ADR-0035-unadmitted-confined-spawn.md)：未准入 confined spawn 的边界。
