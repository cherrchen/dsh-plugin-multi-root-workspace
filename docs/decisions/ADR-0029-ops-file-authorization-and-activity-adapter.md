---
schema: 1
id: ADR-0029
type: adr
status: accepted
lang: zh
date: 2026-10-31
---

# ADR-0029: OPS 文件写入兜底、统一授权桥与附属根文件活动适配

**接受范围**：仅接受默认关闭、显式启用的实验性保守兜底、Phase A live 及受限 Review；P5 未实现的完整兼容恢复无限期延后，不纳入本次最终验收。

用户于 2026-11-05 明确要求完成 P6 与限定范围最终验收，排除 P5 剩余功能，并要求未来仅以实验性功能开放。本节及下方最终范围覆盖早期 Proposed 草案；未实现方案不因本 ADR 状态改变而获准或被声明完成。精确版本与平台证据仍以进度总账为唯一来源，不扩大 DSH allowlist、不改默认值、不作稳定支持或发布承诺。

**日期**：2026-10-31 创建；2026-11-01 独立审计及计划复核时为 Proposed；2026-11-05 按用户最终范围限定接受。

## 背景

### 1. 目标与证据基线

本提案按以下顺序处理：

1. Multi-Root 为 OPS 自行执行的 Native/Rust 文件写入提供可落实的拒写兜底。
2. 修复 OPS 活动没有触发附属根**子目录指令发现路径**的问题，包含 live、resume 与 Auto Review 的同源重建。
3. 修复可写附属根被 OPS 自有预检拒写的问题；不得以切换全局 Full-access 换取局部可写。
4. 重新界定 toolAccess、权威不可用、Bash/PTC 与异步生命周期风险，分别规定证据和修复责任。

基线、commit、平台、原始证据和测试限制统一在[兼容性审计](../reviews/dsh-ops-compatibility-audit.md)，本 ADR 不建立另一份版本支持矩阵。对象是 MR v0.1.13、OPS 当前本地 0.5.0-alpha3 快照及其 0.4.4 对照；统一动态宿主为 DSH 0.2.0-rc.2/macOS arm64。MR 开发 pin 的 DSH 0.2.2-alpha.2 超出当前 OPS peer 范围，不能据此承诺兼容。

审计已经确认：Full-access + 显式只读附属根下，原生 fs 写入被拒，实际发布的 ops_write_file 可修改该根文件。OPS 的 ctx.fs.resolve/stat 和 fs/observed 是观察用途，实际写入由裸 Rust Worker 完成，不经过 MR 的 writeText/editText 或 confine。

后续无副作用 dry-run 又确认了三个误拒预检：WW+inherit、WW+固定RW、RO+固定RW；MR writableRoots 含目标根，而 OPS 在 Worker 启动前拒绝。主根对照 dry-run 正常，所有目标文件哈希保持不变。这里确认的是**预检误拒**，不是宣称三种模式都完成了真实写入测试。见审计 §11。

### 2. 两个不同问题需要两个接缝

**安全兜底**需要使 OPS 实际执行进程承受 MR 的写边界。只在工具入口做一次字符串路径检查，无法覆盖 replace/batch 动态枚举、move 的两端、副作用、链接变化及执行中路径替换。

**误拒修复**需要 OPS 自有授权算法接受宿主授权。即使 MR 给 Worker 更宽的合法 kernel grant，OPS 在启动前已经拒绝的请求仍不会运行。当前 OPS public integration/options 没有替换 execution/files 授权算法的 hook；不能把一个拟议接口写成现有能力。

另有关键差别：OPS 当前 deny_roots 属于 credential read/traversal fence。将 MR **写入** deniedRoots 填入该字段，会让只读附属根连读取都失败，违反既有契约。

### 3. 约束

延续 [ADR-0017](./ADR-0017-three-state-root-access-and-sandbox-modes.md) 的三态权限、[ADR-0024](./ADR-0024-registry-operation-admission.md) 的操作准入、[ADR-0025](./ADR-0025-shared-registry-authority.md) 的 owner/follower 及 [ADR-0010](./ADR-0010-additional-root-instruction-scope.md) 的指令语义：

- Registry → multiRootScope 仍是唯一根授权来源；适配器不维护第二张根表。
- Session origin 决定 Registry key；effective cwd 仅用于相对路径解析。
- 工具 cap 来自可信 dispatch 的 exec.name；嵌套只能收窄，调度外未知身份按现有合同收窄。
- write-deny 优先于 writableRoots、主根和 temp 的更宽授权；只读不等于禁止读取。
- Full-access 健康权威下保留一般外部路径可写；有局部限制时保留 protectedHome。权威不可用时不继承共享 temp grant。须区分实际降级路径：fs 保留 primary-only；共享 Registry 卸载后 admissionProof 仍在，无活跃 frame 的原生 confined/store spawn 被拒，不能宣称所有原生进程仍可 primary-only 执行。legacy 或仍有 fallback admission 的路径另行验证。
- 已准入操作可按当次快照完成；撤权不等待所有旧进程退出。不将这一设计重新解释成每一步都必须重新取得最新 Registry epoch。
- 过期授权不能供独立新操作、缓存 argv 或已过期异步后代复用。已有进程保留启动时内核快照的边界必须如实披露。
- 无 OPS、健康空 scope 且无工具限制时保持既有直通语义；用户自己的终端不纳入 Agent 限制。
- 不修改 DSH 上游包，不深导入 OPS 私有文件，不修改全局 sandboxPolicy、不把用户模式偷偷改成 Full-access。

## 决策

### 最终范围与无限期延后（2026-11-05）

#### 本次接受范围

- 保持 Registry → scope 唯一授权来源、tool cap 只收窄、同次 admission/profile 证明及同步 spawn 形状。macOS/Linux 的 FA 有 deny 时执行受限 Worker；Windows 同组合在准备前拒绝，不能把 Windows 早拒写成受限 Worker 可用。
- WW/RO 有 deny、全部模式失权及无来源后台启动沿用 P5 保守拒绝；误拒、legacy WW/RO PTC 启动前拒绝及缓存残留是显式限制。单独卸载 fence 不撤掉 scope guard，已进入调用按原保护排空；整个 scope 卸载不在持续保护承诺内。
- Phase A 仅消费可证明的实时成功目标，允许 partial 调用的合格子项驱动指令发现；恢复历史缺证、动态待审目标或快照变化时 Review 技术失败，不伪报 complete。Auto Review 自身仍只支持精确 `0.2.1-rc.2`，其开关独立。
- `multi-root-ops-compatibility.enabled` 默认 `false`，只有显式 `true` 启用，UI 使用独立“实验性”Tag，配置字段保留 experimental 标记；缺失设置服务不隐式启用。关闭时保留原生围栏，但 OPS 原有只读根绕过风险仍需用户知晓。

#### OPS 版本范围修订（2026-11-06）

维护者明确将本功能限制为 DSH `0.2.*`，不再适配 `0.1.*` 的 Settings UI。此项是功能开放策略，不是按版本猜测上游接口，也不改变主插件的精确支持矩阵：只有通过既有兼容与 provider 门禁、宿主版本属于 `0.2.*`、现代 Settings 服务可用且配置显式为 `true` 时，OPS 适配才启用。

- 删除 OPS 的 `installSection` / namespace Settings 分支；现代接口仍按 `configure` 能力结构探测。设置服务缺失、卸载或只有旧接口时，OPS 保持关闭。
- `0.1.*` 保留 Config 输入兼容，手工写入 `enabled: true` 不启用执行、活动或 Review 适配。该版本的字段不标为 volatile，因此现代 Settings 也不发布可编辑的 OPS namespace；客户端不绑定旧 `settingsScope`，表单 unavailable 时隐藏 OPS 卡片。Skills 的旧版设置不受影响。
- `0.2.*` 保持默认关闭、显式开启、开关代次失效和在途调用保护语义。Auto Review 自身的精确版本限制不变。
- 适配启用路径的集成测试只在 `0.2.*` 运行；旧版继续验证强制关闭、无设置入口及原生多根围栏，不把不适用的 OPS 启用路径记为通过。

#### UI 启用前风险确认（2026-11-06）

OPS 设置卡从关闭切到开启时复用宿主官方 `RiskConfirmation`：先显示当前操作误拒、Windows 执行边界、Linux batch/result、后台清理/缓存及持久活动缺失导致的 Review 限制，勾选已了解后才允许确认。确认前不发送 `enabled: true`，也不乐观显示已开启；取消、关闭、Esc 或遮罩关闭只丢弃本次待确认状态，不产生设置写入。每次重新开启都重新确认，关闭功能则直接保存。

等待期间表单替换、revision 变化、不可写、namespace 消失或已由其他客户端开启时，本次确认作废；保存失败保留未开启状态并提示重试。缺少官方确认组件时不允许经本设置卡开启。该机制只约束 UI 交互，不新增宿主授权协议，也不替代既有版本门禁或配置文件语义。

#### 无限期延后清单（唯一真源）

以下均未完成、无时间承诺、不作为本次 P6/最终验收门槛，不会在依赖接口出现后自动启动：

| 延后能力 | 继续保留的边界 |
| --- | --- |
| WW/RO 固定文件与 PTC 的正常可用性恢复 | 无法证明安全时继续准备前或启动前拒绝，不能通过切换 mode、改 workspaceRoot 或信任私有协议恢复可用性 |
| D3 统一写授权桥及合法附加根写入恢复 | 不创建无人消费的 provider；不修改 OPS host/envelope/Rust/batch，也不把读权限字段复用为写授权 |
| F07 Linux cache 前置声明与 batch/result 完整可用性 | 保留严格 argv 证明，拒绝 confine 后增加的未批准挂载，不以兼容性为由覆盖 deny |
| Phase B 持久活动及完整 resume/Review 恢复 | 不调用 DSH 禁止外部插件使用的实验记录 API，不普通 append、不私写日志；缺证保持技术失败 |
| 合法后台 Bash、maintenance/purge 与 Windows 受保护 Worker 准备 | 不按目录名、进程名、cwd 或私有 stdin 豁免；继续早拒/拒绝启动并接受缓存残留，不声明合法后台与清理已恢复 |

全功能 OPS 兼容及其完整验收随上述能力一并无限期延后。未来若重新启动这些能力，须另行明确授权并建立新的有限验收范围；即使实现，也只作为实验性能力开放，不能自动转为稳定功能。本次关闭的是已交付保守兜底计划，不隐含批准修改 OPS、扩大版本支持、发布 npm 或创建 tag。

#### 历史草案的解释

下文保留初始 Decision、评审记录及 P5 修订的历史；只有与本最终范围一致且有验证证据的实现部分被接受。初始完整兼容路线的退出条件不再作为本次门槛，也不伪造通过记录。技术验收矩阵、门禁与结果见[总账 P6](../plans/active/2026-09-12-multi-root-workspace.md#ops-p6-最终验收2026-11-05)。

### 决策摘要

Decision 的完整论证、分模式覆盖表、逐进程位点清单与验收矩阵见[实现细节](../reference/adr-0029-details.md)、[实现与验收](../reference/adr-0029-implementation.md)与[独立评审记录](../reference/adr-0029-review.md)。要点：

- **D1 写入安全兜底**：兜底放在执行域而非工具参数解析——在可信 dispatch 内为 OPS 固定文件 Worker 建立本次 profile/`restrictedExecution`，无法可靠建立时在产生副作用前拒绝。首期只对 Full-access（authority 健康且有 deny）新增保护；WW/RO 维持现状并披露。裸 Worker、partial enforcement 与 host 侧 result cache 准备分别验收。
- **D2 文件活动**：把一个成功调用正规化为零到多个成功文件目标，Native/PTC 共用同一正规化；Phase A 只消费可证明的 live 成功结果，Phase B 持久活动受 DSH 公开记录 API 门槛约束，缺证时 Review 技术失败而非伪报 complete。
- **D3 统一授权桥**：首选由 OPS 暴露逐操作 host write-authority 接缝，用同一次准入的 `additionalWritableRoots`/`writeDenyRoots` 取代单主根预检；桥缺席时 OPS 保持原行为，报错/未知拒绝。当前已发布 OPS 尚未消费该接缝，本仓库不能单侧消除误拒。
- **D4 绕过风险分项**：逐路径重判 Native/PTC/Bash/batch/purge 等组合，已确认者列证据与修复责任，未测者标 CODE_RISK，不再笼统称“OPS 全部权限失效”。
- **D5 职责边界**：固定文件兜底、WW/RO 路线、F07、Phase A/B 与误拒消除分别归属 MR/OPS/DSH；OPS 缺席时不加载其运行时代码。
- **D6 验收门槛**：三态×三模式×根位置的实写矩阵、逐项 partial effect、V1–V9 原型与两个加载顺序的证据；本轮没有适配器实现，未执行项不视为通过。

### P5 本仓保守兜底修订（2026-11-05，直接授权实施）

本节记录 P5 当时 ADR 仍为 Proposed 的直接授权实施；以下是用户当轮“不改 OPS、允许误拒、不允许只读附加根写入”授权下的实施边界，取代上文首期 WW/RO 维持现状的过渡规则，不表示 D3 或完整兼容已获验收。

- 兼容模式仍默认关闭，只有显式 `enabled: true` 激活。WW/RO 的当次 scope 有 deny（含 inherit 在 RO 下不可写、工具 cap）时，在 invoke/host 准备之前拒绝整次 OPS 执行调用；无 deny 且权威健康时沿用原链。三个模式失权时均拒绝执行，纯发现/SDK 发布除外。guard 的 preview 只作拒绝；执行阶段在同次 admission 内重新判断，不能拿 preview 放行。
- 不选择 D1.1d 的应用层信任路线，也不猜测 OPS 私有 temp/cache nonce。上述早拒牺牲正常读取和合法附加根写入的可用性，换取 host 准备也不触碰禁写根。
- scope 自身包装真实 `ctx.get('subprocess')` 的 `spawn`。在存在或无法排除 deny 时，没有当前保护域的同步启动交接，也没有同次 Registry admission 的精确 profile，则拒绝启动。不能按 Worker 文件名、cwd 或私有 stdin 判定授权；因此第三方调度外进程也可能受影响。`spawnTerminal` 的用户终端例外保持不变。
- process-fence 完成既有 argv/根身份校验后才作同步交接；该许可带 scope identity，返回时立即失效，异步后代不能复用。scope 拦截在单独卸载 fence 后仍存活；整个 scope 卸载仍属于插件未安装边界。在途已进入的调用保持原保护直至完成。多层公开方法包装的清理跳过已退役层，避免重装旧 guard 或破坏原属性描述符。
- 无独立 maintenance 接口时不恢复 purge 的可写性；安全拒绝并接受缓存残留。后台执行仍按既有边界拒绝，不伪造 launch/admission。
- 本机安装的 DSH `0.2.2-rc.1` Session 文档明确写明外部插件不得调用 `appendPluginRecord`。Phase B 保持关闭；不使用普通 append、私写 jsonl 或副作用日志替代。resume 缺证时 Review 继续技术失败。D3、F07 和合法后台恢复仍依赖公开上游合同。

实际阶段和平台验证结果只登记到[进度总账](../plans/active/2026-09-12-multi-root-workspace.md#进度总账)。

## 备选方案

| 方案 | 评估 |
| --- | --- |
| 只补ops_*工具名，忽略写入桥 | 能改善指令发现，不能封住已确认的裸Worker写入；不满足优先级 |
| 只在工具入口检查path | 单次检查不足以约束动态枚举及实际副作用对象；可用于保守早拒，不能替代最终执行边界 |
| 只给OPS Worker加kernel profile | FA执行兜底的候选；host准备仍未覆盖，WW bwrap有temp遮蔽；不能独自修复host预检误拒或声明全模式兼容 |
| 把MR deniedRoots传OPS deny_roots | 会禁止只读根读取/遍历；拒绝此复用 |
| 全局把policy改Full-access或临时换workspaceRoot | 改变主根/外部范围、Session origin与并发调用语义；拒绝 |
| 全部tools/execute无差别立即准备内核profile | 可能让纯读/无子进程工具因runner不可用而失效，增加大量准备开销；未经证据不采用 |
| 对任意subprocess按argv或env补推Session | 不能可靠确认Agent身份与授权；可能误伤用户终端并失去同步契约；拒绝 |
| MR同名接管整套OPS写工具或私有Worker协议 | 必须长期复制CAS、批处理、metadata与Outcome语义并跟随版本；不作为默认方案，若维护者选择需另行评审 |
| 只等待OPS上游、不做MR兜底 | 不能处理当前已安装版本的已确认缺口；不满足先保护的目标 |
| 永久禁用所有OPS写入 | 可作无法隔离时明确的保护退路，不能作为完整兼容最终方案 |

## 后果

- 正面：实际文件副作用、合法可写性和上下文触发各有明确修复路径；不会以“提示词里写了只读”代替强制执行。
- 成本：旧OPS保护模式可能多一次profile准备并产生额外拒绝；完整可用性取决于OPS公开桥。必须测量，不预先声称性能无影响。
- 成本：多目标持久活动需Schema、提交顺序、恢复和预算维护；该数据仅作为指令发现证据，不能承担授权真源。
- 边界：kernel限制可能改变OPS sidecar/cache写入可用性；只给确实需要的当前Session私有区域授权，不能为兼容而扩大到共享temp或DSH_HOME。
- 边界：新增平台或OPS版本仍需实际验证；热卸载、partial enforcement、持久job与已有进程快照都有独立支持边界。
- 当前状态：**本 ADR 保持未接受；没有创建实现PR，也没有改变任何provider、Registry或OPS实现。**

## 相关文档

- [OPS 实验性保守兜底已完成计划](../plans/completed/2026-11-01-ops-compatibility-adaptation.md)
- [兼容性审计及补充取证](../reviews/dsh-ops-compatibility-audit.md)
- [ADR-0002：上游耦合策略](./ADR-0002-upstream-coupling-policy.md)
- [ADR-0009：DSH兼容性合同](./ADR-0009-dsh-compat-contract.md)
- [ADR-0010：附属根指令范围](./ADR-0010-additional-root-instruction-scope.md)
- [ADR-0012：Session origin与effective cwd](./ADR-0012-session-origin-and-effective-cwd.md)
- [ADR-0013：per-root/per-tool权限](./ADR-0013-per-root-and-per-tool-access.md)
- [ADR-0014：provider品牌门禁](./ADR-0014-root-limit-and-provider-conflict.md)
- [ADR-0017：三态权限与SandboxMode](./ADR-0017-three-state-root-access-and-sandbox-modes.md)
- [ADR-0020：Windows局部拒写](./ADR-0020-windows-normal-deny-groups.md)
- [ADR-0021：Auto Review上下文](./ADR-0021-auto-review-context-companion.md)
- [ADR-0024：操作准入](./ADR-0024-registry-operation-admission.md)
- [ADR-0025：共享Registry权威](./ADR-0025-shared-registry-authority.md)
