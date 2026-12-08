---
schema: 1
id: ADR-0023
type: adr
status: accepted
lang: zh
date: 2026-10-23
---

# ADR-0023: 附加根 Skill 发现、命名空间与按需调用

状态说明：Accepted（2026-10-23，源码审查与架构原型验证后定案）。

接受的是产品规则和下述实现方案。生产实现已落地并随 `v0.1.10` 发版；原型验证与生产验收分别记账。原 Proposed 中的 Session 绑定、内部 ID、Settings、迁移与加载生命周期问题已有明确方案；额外发现的 Effective CWD 原生发现旁路也纳入决策。源码事实见[接缝调研](../reference/multi-root-skills-seams.md)，实际执行结果与未覆盖范围只记[路线账本](../plans/active/2026-09-12-multi-root-workspace.md#multi-root-skills-架构验证2026-10-23)。最终验收与发布准备按[开发计划](../plans/completed/2026-10-23-multi-root-skills.md)完成，不能把架构原型通过写成功能已完成。

## 背景

[Issue #17](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/issues/17) 报告：以 A 为主根、B 为附加根时，B 的 `.dsh/skills` 不进入原生 Skill Catalog 或 Slash Menu；以 B 新建会话则可以发现。现有插件为附加根补充了指令、LSP 和文件浏览，但尚无 Skill 发现行。文件访问许可与项目能力发现是不同的范围，不能仅因工具能够读取 B，就假定上游会把 B 的 Skills 当作该会话的项目能力。

本次拟增加附加根的原生 Skill 发现与按需调用。与 [ADR-0010](./ADR-0010-additional-root-instruction-scope.md) 的指令投递不同，Skill 首轮只提供名称、描述等目录元数据，正文在调用时加载；不依赖成功文件 touch 或 `working_directories()` 后才发现。

Issue 原提案建议默认关闭、主根优先处理同名，并预期 SkillProvider 可直接覆盖原生 Slash Command。后续产品讨论改为按登记权限初始化布尔开关、始终使用 Root 命名空间，并为 Web 提供独立补全与 Host 调用解析。本文采用后续规则，保留 Issue 作为问题来源。

本次以全部受支持 tag 的源码审查与开发 pin 的发布包原型检验接缝。源码定位、差异和公开 API 边界统一见[接缝调研](../reference/multi-root-skills-seams.md)；原型不修改上游，也不注册为生产插件。外部 CLI 仅为讨论背景，不构成本插件的兼容性或安全依据。

## 决策

### 1. 发现范围与首轮行为

- 仅从已登记、可用且启用 Skills 的附加根发现 `.dsh/skills` 和 `.agents/skills`。
- 范围由 Session Origin / Primary Root 决定，遵循 [ADR-0012](./ADR-0012-session-origin-and-effective-cwd.md)，不随 Effective CWD 改变。
- 启用根的 Skill Catalog 必须在首次模型步骤前可用；首轮不完整注入 `SKILL.md` 正文，也不自动执行 Skill。
- 优先复用原生 SkillProvider、`skill` 工具和按需加载能力，保留 `modelInvocable` / `userInvocable` 策略。两种发现目录内的元数据解析、同根同名优先级和异常文件处理须核对原生规则，不另起一套未经验证的解析语义。
- 不修改上游 `packages/**`；草稿高亮的已知限制不构成修改上游 `ui-conversation` 的理由。

### 2. Root Skill 开关

Registry 新增持久化布尔字段 `skillsEnabled`，只允许 `true / false`，不引入第三态 `auto`。新增 Root 按**登记权限**一次性初始化：

```ts
const skillsEnabled = access !== 'read-only'
```

| 登记权限 | 新增 Root 的 Skills 默认值 |
| --- | --- |
| `inherit` | 开启 |
| `read-write` | 开启 |
| `read-only` | 关闭 |

用户可以手动切换，包括为只读 Root 开启 Skills。该开关只控制 Skill 能力，不改变该 Root 的读写权限。

| 操作 | `skillsEnabled` 结果 |
| --- | --- |
| 手动切换 Skills | 持久化用户选择 |
| 实际修改 Root 登记权限 | 重置为新权限对应的默认值 |
| 显式设置与当前相同的登记权限 | 保留用户选择，不触发重置 |
| 普通会话 SandboxMode 改变 | 保留用户选择 |
| revive 不指定权限，或显式指定相同权限 | 保留用户选择 |
| revive 显式改为不同登记权限 | 重置为新权限对应的默认值 |
| 修改显示 Alias、排序、刷新或目录暂时不可用 | 保留用户选择 |

例如 `inherit + Enabled` 改登记权限为 `read-only` 后变为 Disabled；用户随后可以手动改回 Enabled。删除登记后重新新增按新增规则初始化；不能将其与保留稳定 Root 身份的 revive 混同。

### 3. 全局开关与配置入口

新增 `multi-root-skills` Host 行，其 Config 的 `enabled` 默认为 `true`。这里的 `enabled` 是功能配置，不是禁用整个 Multi-root Workspace bundle。

逻辑发现条件为：

```ts
function canDiscoverSkills(globalEnabled: boolean, root: RootStatus): boolean {
  return globalEnabled && root.state === 'available' && root.skillsEnabled
}
```

此式以可信 Session、可用 Registry Authority、兼容与 provider 门禁通过为前提，不能拿一个客户端 Root 对象直接作为授权证据。全局关闭不改写任何 Root 的持久化选择；重新开启后各根恢复原值。全局与 Root 开关均只影响附加根 Skills，不影响主根原生 Skills、`AGENTS.md`、LSP、文件浏览或既有沙箱权限。

| 设置 | 入口 | 归属 |
| --- | --- | --- |
| Enable additional-root Skills | Settings → Plugins → Multi-root Workspace 插件详情 | `multi-root-skills` Config |
| 每 Root 的 Skills 开关 | 现有 Workspace Folders Dialog | Registry |
| 查看、编辑 `aliasId` | 现有 Workspace Folders Dialog | Registry |

全局开关不在 Workspace Folders Dialog 重复。旧宿主的设置入口按 Compatibility 节适配。Config 修改必须让 Host 与各 Session 的 Client Catalog 失效并动态生效，不能以重启应用作为正常生效机制；关闭后也不能仅隐藏 UI 而继续允许旧引用调用。

### 4. Root Alias 与命名空间

在现有 Registry 中增加独立的 `aliasId`，职责与显示 Alias 分开：

| 字段 | 示例 | 用途 |
| --- | --- | --- |
| `id` | UUID | 稳定 Root 身份 |
| `alias` | `Repo A - Backend` | 用户显示名称 |
| `aliasId` | `repo-a-backend` | 用户可引用的 Skill 命名空间 |

`aliasId` 自动生成时对 Alias（缺省用目录名）作 NFKD、小写化，将非 ASCII 字母数字的连续片段换成 `-` 并去除两端连字符；基础名最长 32 字符，结果为空用 `root`。先保留全部已有合法值；对缺失值按稳定 Root id 的码点顺序分配，冲突时追加 `-` 加 Root id 的 SHA-256 前 12 位。若仍冲突则明确拒绝，不重命名已有登记。显示顺序保持原样。用户编辑值须为最长 48 字符的非空 kebab-case，并在同一主根内唯一；唯一性覆盖仍在册的不可用根。生成后持久化，修改显示 Alias 不自动改变它，刷新或重启不得重新分配。

用户调用格式固定为：

```text
主根：         /skill-1
附加根 repo-a： /repo-a:skill-1
附加根 repo-b： /repo-b:skill-1
```

附加根始终使用命名空间，即使没有重名；不覆盖主根或其他根的 Skill。增删其他 Root、排序和修改显示 Alias 不改变已有引用。显式修改 `aliasId` 后旧 Alias 不再解析到该登记；需要同步失效 Catalog、补全、预览及调用缓存，不能保留隐式重定向继续调用。历史消息只保留展示，不赋予当前调用权。

原生 Registry 和原生 `skill` 工具均拒绝冒号名称。内部 ID 定为 `mr-<digest>-<skillName>`，其中 digest 为 `SHA-256(canonicalPrimaryRoot + NUL + root.id)` 的完整小写十六进制摘要；不依赖 aliasId 或显示顺序。模型的原生 Catalog 与 `skill({ name })` 使用这个合法 ID，用户使用 `/aliasId:skillName`。内部 ID 因而会出现在模型 Catalog 及原生工具日志中；本决策只要求它不成为重复的原生 Slash 候选，不承诺从所有可见文本中隐藏它。

原生 Provider 投影保留真实 `modelInvocable`，将桥接条目的 `userInvocable` 固定为 false，从而退出原生人类目录和原生 `/internal-id` 注入入口。原始两项调用策略保存在受校验的发现记录中；自定义 Alias Resolver 和 Client Catalog 按原始 `userInvocable` 判断，因此 user-only Skill 仍可由用户调用，model-only Skill 不会经 Alias 开放。调用时以重新读取的策略再判断，内部 ID 本身不提供授权。

桥接候选使用最低优先级，不能覆盖任何已有原生 Skill；若精确内部 ID 被其他贡献占用，模型入口服从原生 winner 并对附加根的冲突给出诊断，不强行夺取名称。用户命名空间仍由稳定 Root 身份定位，不依靠原生 ID 反解文件路径。

### 架构与数据流

模块职责、Session 隔离、Effective CWD 发现旁路、缓存与撤销生命周期、Web UI 范围的完整设计移至 [ADR-0023 实现与验收细节](../reference/adr-0023-details.md)。核心约束保留如下：

- 单一聚合 SkillProvider + Host Alias Resolver + Client Slash Source；Registry 仍是唯一持久数据源，`setAdditionalRoots()` 仍是 Scope 唯一根写入口，Catalog 只是投影与缓存。
- 会话身份取自原生 `SkillViewOptions.scope` 的 live Agent；冷目录用请求级 ALS，不按 cwd 反查会话。
- 包装 SkillRegistry 公开 `snapshot()` / `get()` 与冷 `SessionSkillCatalog.list()`，把附加根 cwd 的原生发现归回 Origin，封住开关旁路。
- 失效以 Origin、Root id、登记边界、generation 与观察版本为键；提交前重验，撤销后不得继续加载。

#### 4. 生命周期、缓存与撤销

缓存键、失效事件与提交前重验的完整设计见附录“架构”节；核心约束已在上文摘要中保留。

### 安全约束

完整安全论证见 [ADR-0023 实现与验收细节](../reference/adr-0023-details.md) 的“安全”节；关键约束：

- Root 身份不漂移：发现、调用与预览均从 Registry / Scope 重验当前 canonical 授权目录。
- 候选文件不得逃逸附加根 Skill 目录；正文读取前后重验路径、成员资格与调用策略。
- 模型与用户入口分别遵守 `modelInvocable` / `userInvocable`；内部 ID 与客户端参数不构成授权。
- Skills 不扩权：开启只读根的 Skills 不增加 `writableRoots`，后续工具调用仍经 sandbox、per-tool cap 与进程 fence。
- 门禁与 authority 不被旁路；正文按用户上下文投递，不提升为 system authority。

### 兼容性与迁移

完整兼容矩阵、Settings 结构适配、旧记录迁移与降级边界见 [ADR-0023 实现与验收细节](../reference/adr-0023-details.md) 的“兼容性”节。关键约束：

- 支持集合以 `src/compat/dsh-version.ts` 为唯一真源，版本差异归 `src/compat/` 结构探测。
- Settings 按宿主能力走 `installSection` / Config 表单 / `settingsScope` 等结构适配；包名、legacy namespace 与 Host 行 ID 是不同身份。
- 旧记录保持 domain v1，缺失 `aliasId` / `skillsEnabled` 由 authority 在 open 后、首次发布前迁移并先落盘；`refresh()` 不写盘。
- 旧 schema 会剥离未知 metadata，不承诺 Skills metadata 无损降级。

### 验收条件

A1–A13 验收矩阵与 Proposed 阶段问题结论移至 [ADR-0023 实现与验收细节](../reference/adr-0023-details.md) 的“验收标准”节。本 ADR 的 Accepted 状态不代表验收完成；生产执行结果、平台覆盖与剩余项只记路线账本。

## 备选方案

| 方案 | 不采用的理由 |
| --- | --- |
| 所有附加根默认关闭、仅 opt-in | 与本次产品共识不符；采用登记权限决定初始值，保留用户独立控制 |
| Root 开关三态 `auto / true / false` | 增加状态与解释成本；两态持久值及权限实际变化时重置足够表达当前规则 |
| 持续按有效写权限计算 Skills 开关 | 会让 SandboxMode 或工具 cap 改变能力发现，并丢失用户手动选择 |
| 主根优先、附加根按登记顺序覆盖同名 | 增删和排序会改变引用指向；固定命名空间允许并存 |
| 用显示 Alias 直接作命名空间 | 改显示名称会破坏引用；独立 `aliasId` 可校验、可持久化 |
| 首轮完整注入所有 `SKILL.md` | 增加上下文成本，偏离原生按需加载，也混同指令与 Skill |
| 仅增加 SkillProvider，不做调用解析与 Web 接缝 | 原生名称拒绝冒号，而且 native effective-cwd 发现可以绕过单独的 Provider 开关 |
| 用禁用整个 bundle 实现全局开关 | 会同时关闭多根其他功能，偏离开关作用域 |
| 修改上游草稿扫描器或复制整套 Skill 执行系统 | 不满足出树边界，或承担不必要的双轨执行与权限维护成本 |

## 后果

用户得到稳定、可预测的附加根命名空间；权限只决定初始值，后续可独立控制。代价是 Registry metadata、迁移、Session 传播、双端缓存、Settings 与原生 Skill 生命周期必须协同，不能只注册一个扫描器就宣称完成。

第一阶段接受草稿内没有原生高亮；已发送引用按普通文字展示（见 2026-10-24 产品修订）。默认启用的旧登记会产生用户可见行为变化，必须在功能发布时说明。观察、扫描与缓存使用统一预算；平台性能与完整集成成本仍需实施阶段验证。

本 ADR 不改变现有已发布功能的说明，也不新增已完成进度或发布承诺。实现及平台执行证据后续归现有[路线账本](../plans/active/2026-09-12-multi-root-workspace.md)，发布内容归双语 CHANGELOG。

## 相关文档

- [Issue #17：附加根不参与技能发现](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/issues/17)
- [ADR-0004：Registry 持久化与验证](./ADR-0004-root-registry-persistence-and-validation.md)
- [ADR-0005：出树 Client 传输](./ADR-0005-out-of-tree-client-transport.md)
- [ADR-0007：Registry Authority lease](./ADR-0007-registry-authority-lease.md)
- [ADR-0008：面板 Session authority](./ADR-0008-panel-session-derived-authority.md)
- [ADR-0009：DSH 兼容性契约](./ADR-0009-dsh-compat-contract.md)
- [ADR-0010：附加根指令范围](./ADR-0010-additional-root-instruction-scope.md)
- [ADR-0012：Session Origin 与 Effective CWD](./ADR-0012-session-origin-and-effective-cwd.md)
- [ADR-0017：三态登记权限与 SandboxMode](./ADR-0017-three-state-root-access-and-sandbox-modes.md)
- [Git 插件 Settings 适配源码](https://github.com/cherrchen/dsh-plugin-git/blob/main/src/compat/dsh-client-settings.ts)
- [ADR-0023 实现与验收细节（附录）](../reference/adr-0023-details.md)
