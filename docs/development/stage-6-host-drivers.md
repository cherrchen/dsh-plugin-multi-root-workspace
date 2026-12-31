---
schema: 1
id: dev-stage-6-host-drivers
type: development
status: current
lang: zh
date: 2026-12-31
---

# Stage 6 真实 Host 驱动预验

## 用途与前提

按[测试设施](./stage-6-testing.md)准备隔离目录、精确运行时和双包。按[冻结用例](../../scripts/acceptance/cases/5f-d-host.json)区分产品断言和当前认证槽位。开发预验不生成正式接受记录。

## 操作流程

### Web 与 Desktop

Web 的模式往返检查在页面首次导航前注册欢迎对话框处理器，重载沿用同一处理器。选择 Enhanced 和恢复 Native 均须观察到本次保存模式的重启提示。保存偏好不证明已完成激活。Web、Desktop、TUI 按[命令渲染](../../src/command.ts)分别识别普通和受管输出，受管空态同时核对主根、添加指引、零计数和模式声明。抛出的异常、含异常类名及冒号的诊断不能凭稳定快照通过。存储不可用必须匹配命令返回类型和对应诊断。受管 CLI 与 TUI 识别命令名前缀后的固定码，允许追加请求 UUID。普通诊断保留冒号和说明。普通启动的 Enhanced 实效检查记为 `not-run`，即使偏好往返、重载或重开成功也不能通过。保留已观察到的失败。受管实效须按[冷启时序](../target/architecture/activation-v1.md)另验。

HOST-018 的安装面检查从唯一定义 `getProductionRuntime` 的 `runtime-*.js` 沿平铺目录中的静态 ESM 导入和转出解析标识符。缺件、越界、链接、歧义入口或解析失败均拒绝。该检查仅补充冷启动、偏好保存、重启提示及伪造请求拒绝的真实观察。

Web 认证在隔离的 en-US 浏览器中先暂缓同源 `/api/session/create`，记录等待请求数，要求面板显示精确的无会话文案且根列表不存在。关闭面板后放行原请求，等待路由处理完成，再通过 Host API 创建测试会话。不得伪造响应或用已选中的默认会话替代无会话观察。活会话列表等待浏览器实际发出的 list 和根列表可见，核对会话、请求与响应 RPC ID、完整主根及面板显示的路径。

HOST-001 在真实会话比较命令与面板，再核对拒绝前后的存储摘要和完整视图。浏览器负测仅在隔离页面截获目标 RPC，以同一请求号交叉返回 list 视图和 reveal 形状的测试值。核对安装包解码器和英文界面错误提示，不启动文件管理器。没有已登记行时保留 reveal 未执行。该负测不证明 Host 成功处理 reveal 或受管 Store 的授权、回执和 marker 计数。

在已构建的 rc.5 独立副本运行 [HOST-001 回环测试](../../tests/engineering/host001/check.mjs)（`node tests/engineering/host001/check.mjs`）。测试使用临时 HOME 和测试审批，按 Native、Enhanced 顺序启动。只有静态回退时，面板 POST 返回 405。[受管入口](../../src/production/launcher.ts)装配命令后，[面板](../../src/command.ts)须同时获得 Connection 与 WebServer 才注册。客户端走真实 HTTP，核对移动工作目录后的主根、命令与面板行、无凭据拒绝、四种输入拒绝、前后视图和 Registry 副本计数。只在交叉解码负测中替换已匹配请求号的应答值。八语言提示由 jsdom 和测试 Toast 组件验证，真实浏览器、打包部署和独立审批仍需另验。

在 macOS 的配套 rc.5 独立副本完成离线构建与打包，令 `PLAYWRIGHT_BROWSERS_PATH` 指向已有的 Chromium 缓存，运行 [浏览器预验](../../tests/engineering/host001/browser.mjs)（`node tests/engineering/host001/browser.mjs <本次构建的可信本地包.tgz>`）。入口核对 DSH 开发依赖与递归运行依赖、包内构建文件和临时 Profile 中的安装摘要。各轮使用隔离浏览器目录，网络限于回环。普通 Web 负对照要求真实加载客户端、选中会话并显示 HTTP 405。该对照成功仅表示复现静态回退。

受管预验沿用测试审批和确认，把 Web App 与插件的原始加载行装配到夹具。浏览器创建会话时指定本机 API 返回的工作区，随后核对所选会话、主根、命令、面板路径和只读状态。Native 登记一次，Enhanced 重启后复读。每次只改一个 list 请求字段，检查真实拒绝、英文提示、无路径行、恢复后的完整视图及前后 Store、旧目录和附加根快照。测试不替换服务端应答。临时 Profile 采用离线解包，未验证正式部署审批、安装器、其他语言的浏览器提示或整个 Profile 无写入。

### CLI

在 POSIX 上为每个版本准备配套依赖和已构建的独立副本。在对应副本根目录运行 [HOST-019 离线预验](../../tests/engineering/host019/check.py)，保留 Python 断言。

```sh
python3 tests/engineering/host019/check.py 0.2.2-rc.5
python3 tests/engineering/host019/check.py 0.2.3-alpha.4
```

普通 CLI 入口仅验证冷态配置从零行变为三行。受管测试使用夹具批准，直接调用 Commands。前台 PTY 在计划挂起后发送 Ctrl-C，取消后只查原请求一次。另库对照忽略首次提交应答，再查同一请求的唯一回执。监督器清退码 0 不能证明交互式 CLI 收到 SIGINT 后退出码为 130。忽略应答不能证明真实传输中断，前后快照也无法排除中途写入后恢复。

HOST-019 在 rc.5 和 alpha.4 各自的专用空 Store、隔离主根与空候选目录运行。受管 POSIX 子进程在 [serveInstalledHost](../../src/production/launcher.ts) 捕获部署方法前绑定[取消探针](../../scripts/lib/certification-drivers/cli-plan.mjs)的 `confirmRoots`，保留部署方的 `lookupApproved`。在 `start` 内用同一会话调用 `run`。探针只发起一次 `/add-dirs`，核对挂起的计划、请求与初始视图，再通过 `planPending` 通知隔离终端发送 Ctrl-C。未到挂起就退出时通知为 false。子进程收到 SIGINT 后用同一命令服务取消原计划。核对确认信号中止、取消应答、原命令错误码、目录戳及其直接条目和前后视图。用独立时限查原请求回执，迟答无效，丢失答复且查不到回执时仍为未知，禁止重交。后读失败须保留已见提交、矛盾应答或目录变更。管理进程确认退役后用 `inspectRetiredCliStore` 只读检查修订、提交、回执、消费、授权与成员。[前台 PTY 回归](../../tests/engineering/certification-cli-plan.spec.ts)向隔离进程组写 Ctrl-C 字节并检查回执查询顺序，命令服务由夹具提供。独立复核仍需实际受管终端中断、退出码和副作用原件。Windows 控制台另验。

HOST-022 的[普通启动探针](../../scripts/lib/certification-drivers/cli-command.mjs)在子进程内检查空态、添加、有根列表、未知子命令和拒绝后的复读。未知子命令包括长输入和多字节输入。按[命令渲染](../../src/command.ts)核对英文新增指引、固定码和有界提示。仅保存固定操作标签、结果类型、输出摘要和旧目录观察，命令参数、异常消息和进程输出不进入证据。未注册命令保留 `not-run`，已观察到的回显、异常、拒绝前后列表或旧目录变化保留失败。

旧 `storages` 的目录摘要只描述普通目录。缺失、普通文件、链接、读失败或超限均不能证明目录未变。第二次冷启用旧位置的普通文件作对照，列表仍可能成功。状态命令、不可用文案和部署撤回均不能证明 SQLite 拒读。受管见证须由独立部署绑定本次运行的真实 Registry，核对读取与拒绝前后的数据库、WAL 和复读状态。不可读场景还需同次拒读事实和实际列表回复；若冷启未就绪，命令仍未测。普通驱动缺少这些见证时保持 `blocked`，不能给出受管零副作用通过。见[驱动回归](../../tests/engineering/certification-cli-cases.spec.ts)。

### TUI

TUI 认证槽位继续绑定前端 `0.20.2`。驱动从实际 CLI 入口解析 DSH 包并核对声明的可执行文件，以唯一的 `tui-dsh-backend` 检查封存后端版本。能力目录的 `hostVersion` 取自 TUI 包，`dsh` 取自该检查。登记重算、能力目录生成和三平台聚合均核对后端与所选 profile 的基线。缺失该观察的历史记录须重新采集。

ACC-HOST-023 需要 DSH_CERT_BARE_DSH_TARBALL 指向裸 DSH 基线包。TUI 预检核对冻结 npm 完整性，实际传入替代包、同名改包、错误摘要及来源文件，记录各拒绝结果及配置目录前后摘要。首次和重开的 PTY 分别记录字节数、摘要、子进程退出状态及按序分段的脱敏文本。截断、缺少实际退出、残留进程或仅有桥接进程退出码均不能通过。重开列表须复现首次登记后的完整报告。TUI 添加根目录须从最新完整报告读取精确路径、数量和只读状态。命令拒绝比较前后报告，来源探针不能替代命令拒绝。Web 面板对客户端传入 storePath、effectiveCwd 的请求采集拒绝与操作前后状态，链接只记录目标摘要，不跟随。无法读取或截断时不得推断零副作用。

成功和失败分支都不保存逐帧内容或屏幕尾段。先对两次完整采集分别消除 ANSI 样式、遮蔽隔离路径与敏感字段，再分段。同一行含多个敏感赋值或裸值后可能续行时拒绝整对归档。任一份截断、含无法解释的控制序列或无法安全脱敏时，整对文本均不归档。缺证记为 `not-run`，已观察到的失败仍保留。

初始列表须同时出现准确主根和对应空态。全部命令探针按输入前、按回车前与响应后的顺序核对历史前缀、输入位置与回显后的连续新增回复。重复回复须在新回显后实际追加。历史移位、交错命令、回显消失或无法归属的重绘均保留缺证。固定码伴随原始异常或堆栈不能证明正常拒绝。按 140 列终端的实际单元宽度拼接满列换行的编号行，自动换行前实际写入的末列空格须保留。登记须核对完整路径、可用状态、只读权限、模式、Skills 和计数。

每次拒绝独立比较前后存储和配置摘要，并比较紧邻该命令的两次列表回复。普通空表以主根和完整空态两行结束，受管空表还须有与模式对应的零计数行。普通非空表必须保留完整可写摘要、模式说明及实际出现的仅登记提示、暂不可用行数和超限警告。按每行状态、权限和执行条件核对可写数。受管表同时核对每行模式、写入状态、Skills 和别名。[存量超限](../contracts/local-authorization.md)时仍比较所有行，普通表须有对应执行状态的警告，Native 和 Enhanced 表直接以模式计数行结束。截断或混合的报告保留缺证，后续拒绝不得借用更早的完整报告。完整但自相矛盾的写入声明不能证明登记、稳定或重开成功，与前一完整报告不同仍记录变化。重开仍单独核对首次登记。摘要或完整报告发生变化时，单项和事件记录失败及 `zeroSideEffect: false`。[用例筛选](../../scripts/lib/certification-drivers/tui.mjs)保留本轮已观察的副作用失败，其他用例的通过与缺证项不增加当前用例要求。目录摘要不能替代受管 Store 内部回执或授权观察。

## 检查与预期结果

运行 `pnpm exec vitest run tests/engineering/certification-{web-cases,desktop-cases,cli-cases,cli-plan,tui-cleanup,tui-cases}.spec.ts` 检查驱动。真实车道还须核对实际加载包、会话、命令和进程清理。出现 `initialization-required` 时保留原始诊断，向部署方核对受管安装与监督启动条件。不得使用测试批准或环境变量补齐证据。
