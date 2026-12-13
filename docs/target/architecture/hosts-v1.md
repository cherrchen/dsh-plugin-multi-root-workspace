---
schema: 1
id: target-hosts-v1
type: target
status: draft
lang: zh
date: 2026-12-13
---

# Host 集成、交互与清理

## 范围与依据

E-08。以 [TGT-HOST](../contracts/behavior-v1.md) 和[配置字段表](../../reference/configuration.md)为基准。所有客户端使用同一 Application views 和操作判别表。下表区分已观察接缝与拟实现交互，均不作新认证。

## 目标规格

### 入口与运行身份

| Host | 贡献与交互 | 启动和结束依据 |
| --- | --- | --- |
| Web | bare loader 行保留 dsh.client；Connection RPC /multi-root-workspace；sidebar.footer.action、conversation.hero.options、工作区菜单打开同一 Dialog；Files slot 与 Settings | Lab SP-01 Web 热装和冷启；Cordis ctx.effect 逆序撤 RPC、slot 和 listener。重启提示由受控 DSH 启动器处理，刷新浏览器不算重启 |
| Desktop | 共用 Web 渲染；目录选择、reveal、外部应用、窗口与原生保存分别探测，窗口 ID 只作呈现范围 | 相邻 Electron 91e91d3b apps/desktop/src/main.ts:115,1219 有 app.relaunch 与退出路径。必须核对隔离 Profile、后端退出、tray、单实例和新启动参数；不能推断公开插件 API 可传 overlay |
| dsh-TUI | 精确 0.20.2，声明 Scene、commands.invoke 范围、托管 input/select/confirm、Status 与 Settings page；ctx.inject 等待 tuiSettingsSections.register，在 fiber 内注册并保留 disposer | Lab SP-24、SP-28B 和冻结 management.ts:1041 证明部分入口。经实际 dsh-tui entry 启动，退出后由同 Profile 受控 launcher 重开；不得把裸 DSH 当 TUI。kernel 变化先撤贡献 |
| CLI/Commands | ctx.commands.register 绑定真实 Agent，保留 /workspace-folders、/add-dirs，英文结构化诊断；管理命令请求模式、状态和修复 | rc.5 apps/cli/src/profile-boot.ts:212 起解析 bundle、Profile、home 和 overlay 层；DSH --profile、受控 --patch 组合只由启动器生成。Ctrl-C 取消未提交计划，关闭 stdio 观察者，结果不明按 request 查证 |

先由 Host 读取实际 Profile 目录、加载器安装身份和 Session 对象，将客户端 sessionId 对应到当前通道可用的 live Session。失配拒绝，无 Session 显示空态，不能传 primaryRoot、Store、effective cwd 选权。请求与回包按[现行接口](../../reference/protocols-and-interfaces.md)逐端点验证，新增计划动作见[端口](./ports-v1.md)。管理请求显式 add 候选路径只描述待授予目标。isolate-profiles 保持宿主维护命令，不开放面板端点。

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

Web、Desktop、TUI 与命令分栏展示共享设置和[本 Host 保护状态](./lifecycle-v1.md)，按会话列出限制与恢复入口。登记和停用前明确提示“只读设置已保存。本 Host 保护未生效时，原生 Full 仍可写入。已启动进程保留原权限”。首次生效时列出未追溯的既有进程风险。无法联系时标为未知，不沿用其他实例的 Ready。插件完全缺席时无法显示提示，相关风险也须进入交付说明。清理未确认、撤权未提交及已提交但界面待刷新分别显示。

两模式都从同一 View 读取并可提交三态变更。确认前区分将保存的值、本端可执行范围和不支持原因，回执后重新取值。Native 能力不足不隐藏档位。仅保存成功不显示附加写或拒写已生效，相关收紧未提交时保留旧值并显示受影响域。能力证据缺失不提示切模式。见 [Native 方案 A](./ports-v1.md)。

[03B](./lifecycle-v1.md) 拒绝仅在发起 Session 显示原因及原模式，撤销乐观显示，说明保护仍生效。默认保留现状，显式安全退役须说明影响范围并单独确认。仅在目标端有能力时提供 Enhanced 冷启。不得自动重试、改全局默认或删除共享授权。

Settings 以[字段表](../../reference/configuration.md)逐键生成显示、编辑、校验、缺省和重启分类，覆盖工具上限、根数、恢复、指令预算与候选、Skills 全局、Worktree 等待与 debounce、Review、OPS、远端总开关和发起端。loader-only 路径与 wslRuntimePaths 只显示来源、状态及同级受信配置入口，不改成 Session 授权字段。存量键保持原可编辑性，新增 Desired 走 CAS，实效字段只读。面板覆盖现有八语，窄宽保留原因和确认动作。

### 确认与失效

操作意图 → Host 重取上下文 → Core 生成计划与影响摘要 → 展示目标、拼写、作用域、读写级别、其他会话、失效条件与已运行进程限制 → 用户明确确认 → 受信 callback 绑定 interaction → Owner 单次消费 → 回执驱动重新读取。禁止以客户端布尔值签发凭证。拒绝、Esc、关闭、确认通道不可用均无动作。TUI 超过托管 Dialog 容量按完整计划分页，按 planId 记录已阅页，禁止截掉关键信息；无法完整展示或保护输入时禁用该路径并保留交付缺口。CLI 不从模型参数、管道输入或自动 yes 取得确认。

每个 view 绑定 run、sessionEpoch、请求序号与 incarnation；迟到响应丢弃。投影分开显示[状态轴](./lifecycle-v1.md)、限制、建议、错误关联 ID 和结果是否未知。运行时 kernel 经可信服务确认是 DSH 后才能注册；切走先阻断请求，再取消计划、关闭资源、解除命令和设置；非 DSH 不安装 scope、工具或监听。禁用、卸载、窗口退出和 HMR 按所有权清理，不能关闭其他窗口的订阅。缺少可信 kernel 识别须缺席。

### 单槽阻塞与安全恢复

[单步保留权](./execution-v1.md) 的等待须在 Web、Desktop、TUI 与命令使用相同状态。当前观测与上次已知分栏。展示脱敏 Store、代际、受影响域、HostRun 短标识、步骤类型、等待原因和本地累计等待。不能核实的持有者标未知，不记录原始参数、路径、密钥、nonce 或输入。失去权威时只能显示本机证据。诊断通道不授权。

| 观测 | 对用户的含义与操作 |
| --- | --- |
| 取槽遇忙 | 本请求未开始。取消等待或稍后重新准入，不排入无界执行队列 |
| closing 等待原步骤或其他封闭证明 | 相关撤权未提交，不得显示已撤销。原 Host 恢复响应后可请求取消未开始步骤，已移交只等本步结算 |
| 已取写锁，等待执行锁 | 接管未完成，新代未开放。提示恢复暂停的执行 Host 或由用户安排其正常退出。不要删除锁文件、强抢、按 PID 推断或反复重启候任 |
| 持有者不明、介质异常或可能遗留执行者 | 保持受影响范围不可用。核实原执行者与代执路径均已封闭、原锁对象一致且可独占取得，不能核实则维持阻塞并导出脱敏诊断 |
| 结果未知 | 先核对权威回执及实际效果，不自动补发。正常恢复按新代握手、身份重验和必要的新计划确认执行 |

记录锁忙次数、实际持锁与等待时长、结算未明数及恢复结果，区分正常竞争和异常暂停。延迟告警不触发授权或强制解锁。原 Host 恢复时仍可能先完成合法保留步骤，退出按钮不等于取消成功。

## 失效与限制

Desktop 原生重启传递、TUI 全量配置、文件目的地及安全机密输入、非 DSH kernel 清理均未证实。没有等价能力不得自行标 N/A。Web 与 TUI 分验，同 Profile 并发另验。TUI 制品 tarball、源码证明、运行兼容分别记，Lab 自构建包摘要 6284c3ae6a4ee51b4b5c11b77b603d3bd8fd61b2a77740607c25c445418b4565 不能代认证 npm，剩余来源风险发布前 ALIGN。

## 验证与追踪

VOR-08/09/10/20/22/24。对照[Client 入口](../../../src/client/index.ts)、[命令](../../../src/command.ts)、[slot 探测](../../../tests/client-slot-probe.spec.ts)与[客户端锚点问题](../../troubleshooting/client-bundle-not-in-boot-graph.md)。Desktop 共用业务可引用 Web，专属退出、窗口、隔离 Profile 和重启须独验。
