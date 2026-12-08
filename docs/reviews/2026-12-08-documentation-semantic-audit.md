---
schema: 1
id: review-2026-12-08-documentation-semantic-audit
type: review
status: recorded
lang: zh
date: 2026-12-08
baseline: b02b81e82b2b64b65c0a1f4140334a301f0de26b
result: fail
---

# 文档重写：新旧表意一致性审查

## 范围与结论

审查 75 份非 legacy Markdown，基线 `b02b81e82b2b64b65c0a1f4140334a301f0de26b`。旧需求/架构/开发流程/SSH 指南按 RB-008 作为基线；同路径迁移文件与基线对比，ADR/计划仅作补充证据。

**结论：不通过。** 48 项语义差异：高 17、中 30、低 1。问题在授权、兼容、安全与操作承诺，不在文字风格。清理 legacy 前先修订高严重度项。

| 严重度 | 数量 | 主要风险 |
| --- | ---: | --- |
| 高 | 17 | 三态持久化、Session 身份、withheld/deny、零根失权、进程围栏、Files 边界、共享 Registry、提权、Windows 前提、SSH 输出与发起端生命周期 |
| 中 | 30 | Auto Review、Skills、搜索/下载、旧绑定迁移、安装升级、协议协商、路线遗漏、验证映射 |
| 低 | 1 | Worktree 清理限定 |

## 发现

### A. 本地核心与 Registry

#### AUD-001 高｜三态 grant 字段被错误合并
- 新：`contracts/local-authorization.md` INV-LOCAL-001；`contracts/root-registry.md` INV-REG-004/拒绝表。
- 旧：旧需求 §7.9、旧架构 §7、ADR-0013/0017；`src/roots.ts:104-145`。
- 旧意是 `recordedPath`=inherit、`readOnlyRecordedPath`=read-only、`readWriteRecordedPath`=read-write，恰好一个 grant 有效；新文把 `recordedPath` 当读写授予。固定读写记录会被误判，并破坏旧版降级安全。恢复三字段与判据。

#### AUD-002 高｜Session origin 不变被写成 cwd 不变
- 新：`requirements/local-workspace.md:18`、`requirements/product-definition.md` PRD-001、`architecture/local-workspace.md` “会话”。
- 旧：旧需求 §7.11b、ADR-0012 修订、`src/compat/session-directory.ts`。
- 身份固定于 `session.header.cwd`，无 live Session 才回退 `policy.workspaceRoot`；后者自 `0.2.3-alpha.1` 是有效工作目录，可移动。新文称 cwd 保持主根不变，混淆身份与执行目录。分列 origin/effective cwd/上游执行边界，明确动态 cwd 不改身份与授权。

#### AUD-003 高｜一次性 Full-access 提权例外及条件缺失
- 新：`contracts/local-authorization.md` INV-LOCAL-002/005/006；`architecture/local-workspace.md` 安全边界。
- 旧：ADR-0036 Decision 1–7；`tests/escalation-override.spec.ts`。
- 唯一例外要求当前 dispatch 的 `allowed-once`、reason 前缀、callId 匹配且 standing mode 低于 Full-access；只解除本次根 access 与工具上限。新文笼统写“任何写入都不得获得”“仍然拒绝”。补成立条件、不可解除的 home/失权边界及调用生命周期。

#### AUD-004 高｜三类可信 deny-only 边界遗漏
- 新：`contracts/local-authorization.md` INV-LOCAL-010/拒绝表；`architecture/local-workspace.md` 根状态异常。
- 旧：旧需求 §7.11a、ADR-0027/0028；`src/roots.ts:599-690`。
- `membership-conflict`、存量 `protected-path`、存量 `primary-overlap` 均成员 withheld 但保留可信 deny；只有结构性 invalid 才不发布边界。新文未区分，按文理解会丢弃负授权。补回三类状态。

#### AUD-005 高｜主根重叠记录的拒写优先规则缺失
- 新：`contracts/local-authorization.md` INV-LOCAL-001/拒绝表；`contracts/root-registry.md` INV-REG-003。
- 旧：ADR-0028 Decision 2–3；`src/roots.ts` `primaryOverlap`。
- 身份查找不 realpath，但几何/执行仍 canonicalize；存量 grant 与当前 canonical 主根重叠时 deny-only，主根换链不能丢拒写。新文只保护记录集可查找。补回该规则并区分身份与几何。

#### AUD-006 高｜架构遗漏 `multi-root-process-fence`
- 新：`architecture/local-workspace.md` 组件表。
- 旧：旧架构 §5、ADR-0017/0029、`cordis.patch.yml`、`src/process-fence.ts`。
- Full-access 下 shell/PTC/PTY 可绕过 `ctx.sandbox.confine`，独立围栏负责 restricted/clamped profile、失权钳制及 agent/user PTY 区分。新表从 registry 直接列到 instructions/LSP/Files。补组件与职责。

#### AUD-007 中｜无准入 mint 复用条件被压缩
- 新：`architecture/registry-authority-service.md` “不继承旧授权”。
- 旧：基线同路径文档、ADR-0035、`src/scope.ts` `captureMint`/`rememberProfile`/`permitsMintedProfile`。
- 仅本进程 `clamped`/`read-only` profile 可在铸造发布有效期内复用，且 cap 一致；跨发布 in-flight、过期准入、ambient mint 不得入台账，OPS 不享受该台账。新文只保留 publication 条件。补形态、cap、戳记、过期帧与 OPS 排除。

#### AUD-008 中｜legacy canonical-key 迁移与防复活标记缺失
- 新：`contracts/root-registry.md` INV-REG-003。
- 旧：ADR-0028 Decision 5 及修订、旧架构 §7。
- v0.1.14 及之前的 canonical-key 记录首次串行访问时复制到原拼写 key；清空后保留空记录阻止旧根复活。新文只写一律按原拼写键控。补迁移窗口与清空标记。

#### AUD-009 中｜Worktree sidecar 能力协商缺失
- 新：`architecture/registry-authority-service.md` “线协议”。
- 旧：基线同路径文档；`src/authority/protocol.ts:100-229`。
- `hello` 第二参数协商 `promptsRoot`；旧 owner 无能力时普通 Registry 仍可用，Worktree 返回 `worktree/not-available`；新版目录不一致拒绝握手。新文未承载。补协商、旧 peer 降级与不匹配拒绝。

#### AUD-010 中｜路线图收窄既有后续方向
- 新：`roadmap/current.md` “后续路线”。
- 旧：旧需求 §4 P3、历史路线图。
- 未开始方向还包括 Registry observer、TOCTOU 文档收紧、SDK API、上游通用 Filesystem Scope Seam；新文仅留导入/导出、G6、文档归档。以“另行立项”补回。

#### AUD-011 中｜Worktree 主 checkout 授权 A 遗漏
- 新：`requirements/product-definition.md` PRD-009、`requirements/local-workspace.md` FR-LOCAL-013。
- 旧：旧需求 §7.18、ADR-0039。
- linked primary 在 `workspace-write` 下可确认登记主 checkout，授权源码树与共享 Git 元数据；只读/Full-access 不提示；默认 pool 因 `primary-overlap` 无 A。新文只写其他 worktree。补触发、范围、共享开关与限制。

#### AUD-012 中｜`isolate-profiles` 被写成面板等价入口
- 新：`requirements/local-workspace.md` FR-LOCAL-002。
- 旧：旧架构 §7 命令段。
- 它是宿主侧维护动词，不在面板 RPC 集合；新文与根管理并列并称面板有等价入口。限定为命令能力。

### B. Agent 上下文、Skills 与 Auto Review

#### AUD-013 高｜零根合同排除安全降级提示
- 新：`contracts/agent-context.md` INV-CTX-002/拒绝表。
- 旧：旧架构 §6/§6.1；`src/scope.ts:672-687`；`tests/prompt-context.spec.ts:112-146`。
- 健康 authority、无额外 deny 时零成员贡献为空；authority unavailable 或 `protectedHome` 生效时仍必须提示。新文称没有任何 message 且等同未安装。区分健康零根直通与安全提示。

#### AUD-014 高｜拓扑合同遗漏有效授权陈述
- 新：`contracts/agent-context.md` INV-CTX-001；`requirements/local-workspace.md` FR-LOCAL-007。
- 旧：旧需求 §7.13、旧架构 §6；`src/scope.ts:288-331`；`tests/prompt-context.spec.ts`。
- 拓扑还须按模式、capped tools、平台陈述，点名工具上限、Windows partial/读取边界、Full-access 下只读拒写与 protected home。新文仅留分组/origin/后续约束。补回或引用对应不变量。

#### AUD-015 中｜Skills 冲突被过度承诺为拒绝该根
- 新：`architecture/agent-context.md`、`contracts/agent-context.md` 拒绝表、`guide/user/additional-root-skills.md`。
- 旧：ADR-0023、旧 `multi-root-skills-seams.md`；`src/skills/catalog.ts:66-80`。
- 跨根同名可命名空间并存；内部 ID 被占用只让该模型入口服从 native winner；alias 非法/重复才是配置错误。新文称名称冲突拒绝该根/技能。区分四种情形。

#### AUD-016 高｜Auto Review 被错误绑定主 Agent touch 规则
- 新：`guide/user/auto-review.md` 及英文对。
- 旧：ADR-0021、旧计划；`src/review-context.ts:104-115`；`src/instructions.ts:578-613`。
- reviewer 独立收集顶层、活动链、待审目标链及适用 effective-cwd 链；首次操作无 touch 也要考察，不写主 Agent delivery 状态。新文让其遵循主 Agent 投递规则。明确两条边界并同步中英文。

#### AUD-017 中｜Auto Review 关闭行为被写成无条件恢复官方审查
- 新：`guide/user/auto-review.md`、`requirements/local-workspace.md` FR-LOCAL-014；英文对。
- 旧：ADR-0022；`src/compat/auto-review-loader.ts:155-176`。
- 官方 owner 仅在 bundle 仍被选择且原配置允许时恢复；未选择/原 disabled 不自动启用；存活 Auto Session 按官方语义迁移 Full access。新文称恢复原生行为。补选择、原配置与 Session 迁移边界。

### C. Files 浏览

#### AUD-018 高｜本地 Files withheld 拒绝边界没有 owner
- 新：`contracts/files-browsing.md` INV-FILES-002；其他新合同未补。
- 旧：旧架构消费方段、ADR-0011；`src/workspace-files.ts:26-58,279-297,419-426`；`tests/workspace-routing.spec.ts`。
- 显式读取按登记拼写拒绝 withheld 路径；`list`/`changes` 检查请求拼写与 canonical 目标；`search` 检查 canonical 搜索根；已授权附加根不因主根落入 withheld 误拒。新合同把根授权整体排除。补逐操作不变量。

#### AUD-019 中｜本地打开/菜单/Viewer 调用契约压缩
- 新：`contracts/files-browsing.md` INV-FILES-002；`architecture/file-browsing-providers.md`。
- 旧：ADR-0015/0016/0042；`src/client/files-tree/providers/local.ts:208-250`。
- 本地地址为 `fileAddressFor(sessionId, undefined, absolutePath)`，省略 cwd；菜单 target 为 `{kind,value:{sessionId,path:absolutePath}}`；`canOpen` 来自公开 Viewer candidates。新文只写按根工作。补地址/target/cwd，避免主根同名误打开。

#### AUD-020 中｜本地 search 端点与身份归属缺失
- 新：`architecture/file-browsing-providers.md`。
- 旧：ADR-0041/0043；`src/files-search.ts:38-83`。
- 本地附加根搜索走插件 `search`，以 Registry `rootId` 定位；Host 派生主根、刷新 Registry、单次准入复核；状态按 `(tab,root)`/`(pane,root)`。新文本地 provider 只列 list/changes。补 search 数据流与状态归属。

#### AUD-021 中｜本地预览 Folder 自动重定向从指南消失
- 新：`guide/user/ui-entries.md` Files 段。
- 旧：基线 README/旧架构；`src/client/files-tree/navigator.tsx`。
- 预览附加根文件时 Folder 定位所属根；新文未提。补能力与旧宿主/槽位缺失时保持原生。

#### AUD-022 中｜RootSwitcher/本地搜索操作边界丢失
- 新：`architecture/file-browsing-providers.md` 限制节。
- 旧：ADR-0041/0043、基线 README。
- 接管期 Cmd+P 仍聚焦隐藏原生搜索；原生刷新快捷键只刷原生树，页头按钮刷接管树；第三方整页接管弹一次 info Toast。新文只写静默退化。补快捷键与 Toast 限制。

#### AUD-023 中｜合并开关旧绑定回填/重新保存语义遗漏
- 新：`guide/user/ssh-remote-files.md` 及英文对。
- 旧：旧 SSH 指南、ADR-0055；`src/client/ssh-draft.ts:219-243`。
- 已有 `read + directoryListing` 的旧绑定显示开启；保持开启并再次保存会补齐四项，已登记部分组合进入 withheld。新文只写勾选/取消改变身份。补旧绑定与重新保存规则。

#### AUD-024 中｜部署断言保护对象被缩短为路径稳定
- 新：`guide/user/ssh-remote-files.md`、`architecture/file-browsing-providers.md`。
- 旧：基线两份架构与旧 SSH 指南。
- 断言保护目标名/对象映射、祖先、挂载、符号链接与硬链接来源；SFTP v3 无 inode/fd-bound/ABA 防护，同名真实目录在操作间替换仍可能被访问。新文仅写路径稳定。补完整声明对象与示例。

#### AUD-025 中｜远端预览侧栏/浮窗入口遗漏
- 新：`guide/user/ssh-remote-files.md` 预览节。
- 旧：旧 SSH 指南、ADR-0054 P3；`src/client/files-tree/remote-row-menu.ts`。
- 行菜单在复制路径前提供侧栏/浮窗打开，沿用同一只读授权；新文未提。补入口与能力前提。

#### AUD-026 中｜搜索 `incomplete` 被收窄为预算问题
- 新：`contracts/files-browsing.md` INV-FILES-006；`guide/user/ssh-remote-files.md` 及英文对。
- 旧：基线 Files 架构 §12、ADR-0054；`src/remote/files-search.ts:21-63`。
- 遍历/忽略预算、不可读子树、列举漂移等均置 `incomplete`；只有命中/编码上限置 `truncated`。新文仅写预算。恢复部分文件系统结果。

#### AUD-027 中｜下载取消/失败与成功含义过宽
- 新：`guide/user/ssh-remote-files.md` 及英文对。
- 旧：旧 SSH 指南；`src/client/files-tree/remote-row-menu.ts:291-365`。
- Desktop 标签为“另存为”、Web 为 Download；目录行无下载项；移交后不再读远端且字节不可召回，Web 已开始下载不等于落盘。新文称失败/取消不产生本地文件。补 Desktop/Web、目录行、移交前后与落盘限定。

#### AUD-028 中｜Files 验证映射错误
- 新：`contracts/files-browsing.md` INV-FILES-005/007。
- 旧/实际：`tests/client-remote-files-client.spec.ts`、`remote-files-service.spec.ts`、`client-remote-row-menu.spec.ts`。
- INV-FILES-005 引用不存在的 `remote-files-client.spec.ts`；INV-FILES-007 的 `remote-copy.spec.ts` 测模型复制工具而非 `remoteFiles.download*`。修正路径与主要入口。

### D. SSH 远端环境

#### AUD-029 高｜业务命令输出被误禁止进入模型上下文
- 新：`contracts/remote-environments.md` INV-REMOTE-002；`architecture/remote-environments.md`；`requirements/remote-environments.md` NFR-REMOTE-001。
- 旧：`reference/ssh-remote-environments.md:199-213`；`src/remote/exec-tool.ts:48-56`；`tests/remote-tools.spec.ts:63-74`。
- 凭据、私钥、socket 票据、原始 SSH 诊断/捕获异常不得进入模型/投影/日志；业务 stdout/stderr 默认两路各 64 KiB、合计最多 128 KiB 预览返回模型。新文把“命令输出”与凭据并列禁止。拆开两类信息并引用输出预算。

#### AUD-030 高｜共享 Registry 正常 follower 路径被旧化
- 新：`troubleshooting/registry-owned-by-another-process.md`。
- 旧：基线同路径文档第 3–5 行。
- 当前默认共享权威，正常竞争者应成为 follower 并继续使用附加根；关闭 owner 是旧模式/无法恢复 IPC 的处置。新文把第二 Host 描述为全部不授予并建议关闭第一个进程。恢复 follower 路径、IPC/lease/上限/外层沙箱/`SO_PEERPIDFD` 诊断，以及结果不明先对账、unknown-state 重启持锁 Host。

#### AUD-031 高｜Full-access `$DSH_HOME` 保护范围表述缩窄
- 新：`guide/user/access-levels.md` 一次性提权段。
- 旧：基线 guide/README 与 access-levels。
- Full-access 下只要有只读根、工具封顶成员或失权，canonical `$DSH_HOME` 始终 deny；主根在 home 内时 deny 胜出。新文仅在提权段条件式提到。独立写明非提权调用也受保护，提权不能解除。

#### AUD-032 高｜Windows/Linux Full-access 运维前提丢失
- 新：`guide/user/access-levels.md`、`guide/installation.md`。
- 旧：基线 guide/README、根 README、仓库 Windows 规则。
- Windows 局部拒写需管理员安装 deny-token broker；Store/MSIX pwsh 被拒，须 MSI/ZIP 与 PATH；升级插件后重装 broker。Linux 即使选 Landlock，有 deny 的受限 Full-access 仍需 bwrap，缺失 fail closed。新文仅留 partial/路径限制。补安装、升级、PATH、bwrap。

#### AUD-033 高｜Windows 切换失败后“保持旧代次”与生命周期相反
- 新：`requirements/remote-environments.md` FR-REMOTE-012；`contracts/remote-environments.md` INV-REMOTE-009/拒绝表；`architecture/remote-environments.md`。
- 旧：旧 SSH 指南、ADR-0056；`src/remote/plane.ts:331-345,386-457`；`src/remote/initiator/contract.ts:55-68`。
- 部署失败尚未切换时不写新记录；确认切换后旧代次立即退役，新代次证明失败保持不可用且不回退。新文笼统称失败保持旧代次。改为两阶段语义。

#### AUD-034 高｜所有远端绑定被统称为部署断言
- 新：`requirements/remote-environments.md` FR-REMOTE-004；`architecture/remote-environments.md` “连接与绑定”。
- 旧：ADR-0030、旧 SSH 指南；`src/remote/plane.ts:887-925`；`src/remote/ssh-exec-backend.ts:73-100`。
- `stable-path` 是 Files 能力断言；普通 Root 登记仍实际连接并验证目录/对象身份，执行前复验 `verifiedTarget`，变化即 withheld。新文把部署断言推广到全部绑定。分开普通登记与 Files 断言。

#### AUD-035 高｜安装矩阵未区分本地支持与 SSH 子集
- 新：`guide/installation.md` 支持矩阵。
- 旧：`reference/ssh-remote-environments.md:13`、旧 SSH 指南；`src/compat/dsh-version.ts`。
- 本地 29 版，SSH 仅 `0.2.2-rc.1`～`0.2.3-alpha.4` 8 版且需四个同版可选包、默认关闭。新表只列本地矩阵，用户会误以为旧版也有 SSH。补子集/四包/默认关闭或明确链接。

#### AUD-036 中｜Windows 在线/离线管理操作与双通道边界遗漏
- 新：`guide/user/ssh-remote-overview.md`。
- 旧：旧 SSH 指南、`reference/ssh-remote-environments.md:98`；`src/client/ssh-panel.tsx:722-724,1305-1313`；`src/remote/personal/windows-endpoints.ts:823-839`。
- 状态/别名、绑定增改解、未引用连接删除、本机凭据 CRUD 不拨 SSH；扫描/保存/测试/Helper 要求已接线后端。详情 Settings 通道无需活动会话，但拒绝 Workspace 绑定/浏览。新文只写绑定需活动会话。补在线/离线表与 Settings/Panel 分工。

#### AUD-037 中｜Windows 个人存储首次初始化与 legacy 迁移未进入 owner
- 新：`guide/user/ssh-remote-overview.md` Windows 段。
- 旧：`reference/ssh-remote-environments.md:62-83`；`cordis.patch.yml:111-119`；`src/remote/personal/windows-store-migration.ts`。
- 新默认路径、首次写建私有目录、缺失读为空、不可信拒绝、`legacyPersonalPath` 一次性迁移且保留旧文件、WSL guest Link 重置均未写。补操作说明并链接故障条目。

#### AUD-038 中｜依赖修复结果分类与重启接缝压缩
- 新：`guide/user/ssh-remote-overview.md` 依赖修复段。
- 旧：旧 SSH 指南；`src/remote/ssh-dependency-operation.ts:56-73`；`src/client/ssh-dependencies.tsx:278-295`。
- 新文称“区分四种结果”却未定义，也遗漏 `ssh-deps-restart` 与 Desktop/手动重启差异。补结果定义及重启能力降级。

#### AUD-039 中｜旧 broker/team profile 停用与迁移入口未保留
- 新：`guide/user/ssh-remote-overview.md`。
- 旧：旧 SSH 指南、`reference/ssh-remote-environments.md:45-49`；`src/compat/remote-settings.ts:33-43`。
- 旧 team/broker 配置保持停用，需移除 `mode`/`manifestPath`/`team`/`broker` 等字段；新 owner 未说明。补迁移段与 reference 锚点。

#### AUD-040 中｜Helper 安装远端前提未进入概览
- 新：`guide/user/ssh-remote-overview.md` 连接设置。
- 旧：`reference/ssh-remote-environments.md:130`、旧指南；`src/remote/ssh-diagnostics.ts:45-56`；`src/remote/personal/windows-endpoints.ts:300-350`。
- 远端需 Linux/macOS、Node ≥24.9.0、可运行 npm、可写 `~/.dsh-helper/<version>`；Windows 还需后端已接线且有可用密钥/别名。新文只写安装 Helper。补前提。

### E. 开发流程、安装与故障排查

#### AUD-041 中｜Desktop 安装遗漏启用与冷启动
- 新：`guide/installation.md`。
- 旧：基线 README Desktop 段。
- GUI 安装后须点“立即启用”；Desktop 完全退出（含托盘）再开，Web 重启进程；热启用可能重复注册。新文只写安装/报错重启。补启用、冷启动与冲突说明。

#### AUD-042 中｜源码安装准备与 `pnpm dsh` 遗漏
- 新：`guide/installation.md`。
- 旧：基线 README、旧 guide/README。
- clone 后 `CI=true`、`pnpm install`、`pnpm build`；`dsh` 不在 PATH 时用 `pnpm dsh`。新文仅写先 build。补完整准备与替代入口，英文对同步。

#### AUD-043 中｜`isolate-profiles` INCOMPLETE 处置弱化
- 新：`guide/user/workspace-command.md`。
- 旧：基线 guide/README。
- INCOMPLETE 表示存在无法检查项，不得视为干净通过；新文仅称按报告处理再重跑。明确结论无效，先消除不可检查项。

#### AUD-044 中｜redirected 根恢复未区分原目标与新目标
- 新：`guide/user/workspace-command.md`。
- 旧：基线 guide/README、workspace-command。
- 只有恢复原 canonical 目标才自动恢复；授权新目标须 remove 后 add。新文称恢复目录/链接后 list 即可。补区分，防止理解为 refresh 可转移授权。

#### AUD-045 中｜`verify:all` 注释遗漏 Auto Review 门禁
- 新：`development/build-test-release.md`。
- 实际：`package.json` `scripts.verify:all` 还含 `auto-review:fork` 与 `smoke:auto-review`。
- 新 owner 未列，开发者可能误判覆盖范围。补全命令链与预期结果。

#### AUD-046 中｜OPS 剩余延期清单没有当前入口
- 新：`guide/user/README.md`、`guide/README.md`。
- 旧：根 README OPS 段、ADR-0029“无限期延后清单”。
- 合法写入、持久活动、后台 Bash/purge、Windows Worker 准备与完整兼容均延期；新指南无 OPS 页或链接。增加指南或明确链接 ADR 当前范围与唯一清单。

### F. 文档治理与低严重度

#### AUD-047 低｜Worktree 专用清理遗漏“受跟踪根”限定
- 新：`guide/user/worktree-suggestions.md` 及英文对。
- 旧：基线同路径指南。
- 专用清理只针对 B 类受跟踪 worktree 根；手动根与 A 根走普通 Remove。新文只写缺失且身份匹配。补资格范围。

#### AUD-048 中｜迁移记录计数矛盾且计划含不存在路径
- 新：`reports/2026-12-08-documentation-rebaseline.md`；`plans/completed/2026-12-08-documentation-rebaseline.md`。
- 报告称 75 checked/177 skipped，计划尾部称 42/204；当前盘点为 75 份非 legacy Markdown、177 个 legacy 路径。计划 RB-002 还列出不存在的 `architecture/files-browsing.md`、`contracts/compatibility.md`。统一最终计数，改实际 owner 或标为放弃候选。

## 证据与复现

1. 按 `legacy.json` 盘点 75 份新文档；同路径文件与 `b02b81e8` 对比字段、默认值、限额、错误码、触发条件与安全例外。
2. 保留的旧需求/架构/流程/SSH 指南按 owner 逐节映射；只记录承诺、边界、流程或验证映射变化。
3. 重大差异回读 `src/` 与 `tests/`，确认当前行为。
4. 新文档本地链接均有效；内联源码/测试路径除 AUD-048 两个预期路径外均存在。

重点样本：三态 `src/roots.ts:114-143`；cwd `src/compat/session-directory.ts`；零根 `src/scope.ts:672-687`；Files `src/workspace-files.ts`；搜索 `src/remote/files-search.ts:21-63`；下载 `remote-row-menu.ts`；SSH 输出 `exec-tool.ts`；Windows 切换与绑定 `src/remote/plane.ts`；验证链 `package.json`。

未计为缺陷：章节拆分、文字精简、实现细节移交 ADR、英文表达不同但语义一致、历史点时间证据未进入当前 owner。

## 限制

- 未运行文档门禁、测试、smoke、live SSH、Windows/WSL 或浏览器验收；本报告不是运行时验收。
- 未逐字审查全部 178 个 legacy 路径；历史 ADR/计划/大体积证据按治理定位抽样。
- 英文对仅核对行为差异，未做全库语言学审校；修订需同步中英文。
- 行号以当前工作树为准，符号名/小节名为稳定定位；“恢复旧说明”须以当前代码/测试校准。

## 处置与复核

1. 清理 legacy 前先修订高严重度项。
2. 中严重度按能力域修订新 owner；中英对同步，legacy 不改。
3. 合同/架构变化同步检查需求与指南。
4. 修订后运行 `pnpm docs:check` 与对应测试。
5. 本报告不授权删除、提交、打 tag 或冻结基线。
