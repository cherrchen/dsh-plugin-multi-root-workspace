---
schema: 1
id: report-2026-12-13-stage-5e-vor-03-entry-review
type: report
status: recorded
lang: zh
date: 2026-12-13
baseline: 8da32aefef6d024a356bf44e512e7ffaeb2da3ed
result: blocked
---

# Stage 5E · VOR-03 首次可达、旧引用与会话策略复核

## 范围与结论

**VOR-03 仍 BLOCKED。** 在本次核对的 rc.5 外部 bundle 和 Profile patch 接口中，未找到一个可在管理行缺席时独立生效、覆盖所有受影响调用并在换图或策略变化后继续拒绝的控制点。最早的候选在宿主建树时，最晚仍须在具体动作开始前核验。仅有其中一端不能承诺已隔离。

本轮有一项证据纠正。[ALIGN-03](./2026-12-13-stage-5e-vor-03.md) 的 v2 状态断言读取了返回值不含的字段。该次结果不能用于判断会话限制是否安装。v1 的实际写入与 v3 等待期间的两次写入均有独立文件读回，不受此纠正影响。未改写原始报告或夹具。

## 验证环境

2026-12-13 只读源码与归档审查。路径和行号相对以下 Git 对象，用 git show 读取，未依赖相邻仓库当前分支。

| 输入 | 核对范围 |
| --- | --- |
| DSH dsh-v0.2.2-rc.5，9c2670d3bce5275e0d1610272958121af87787bb | 核对下列 35 份源码。相邻 Lab 的 rc.5 安装中 32 份逐字节一致，两个 desktop-host 文件和实验性 Python PTC 文件未安装，后者只作源码旁证 |
| Electron 91e91d3bc8413ef683581316a9e21e592a8b0dba | desktop-host 的 index.ts、cli.ts，CLI 的 profile-boot.ts 和 app-boot 的 index.ts 与上述 rc.5 对应文件一致。未验证打包运行时 |
| dsh-TUI 0.20.2，cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0 | 相邻 Lab 的缓存源码及自建包摘要与 [E-08](../target/architecture/hosts-v1.md) 记录一致。npm 映射仍为 SOURCE_MAPPING_UNVERIFIED |
| 冻结 PoC a484866c829d56931dab13d90a4f36b8a2b3636e | 对照 src/stage5c2/management.ts 与原实验 tarball 中的 lib/stage5c2/management.js。制品 SHA-256 与原报告一致。沿用原报告只读命令，23 件归档、三版 pin 和事件校验均通过 |

### rc.5 源码复核清单

下表每个包目录下取 src/，文件名均加 .ts。复核时读取同一提交各包 package.json 的 name，在原 Lab 的 tooling/dsh-0.2.2-rc.5/node_modules 下按该名称定位同名源文件，与 Git blob 比较。安装缺件不以其他版本补足。

| 目录前缀 | 包目录与文件 |
| --- | --- |
| apps | cli（bin、profile-boot），desktop-host（index、cli） |
| vendor | cordis（service、reflect、utils、fiber），loader（index） |
| packages/boot | app-boot（index、compatibility-preflight），hmr、plugin-manager（各 index） |
| packages | api/gateway（index），api/session-controller（agent），bundle/headless、bundle/web-app（各 index），acp/acp（index、session），sdk/server（index、server），subagent/subagent（manager），preset/agent-preset-registry（mount） |
| packages | core/session（index），core/tools（index、pipeline），fs/fs、fs/fs-sandbox（各 index），fs/tool-fs（write），sandbox/sandbox、sandbox/sandbox-policy、shell/bash-sandbox、terminal/terminal-bash（各 index），ptc-runtime/ptc-runtime-node（worker），experimental/ptc-runtime-python（index） |

## 结果与证据

### 哪些入口实际等待了什么

以下 DSH 包路径省略 packages/、src/ 与 .ts。区分入口建立、首个可能调用和实际写入。源码可达性不能当作本轮已发生的写入。

| 路径 | 观察和最早需要控制的位置 |
| --- | --- |
| CLI、Profile 与 Web | apps/cli 的 bin:26–42 从 Profile 分支调用 runProfile。profile-boot:247–262,305–357 由宿主组装层、提供启动服务并在 boot 返回后提交 appReady。boot/app-boot 的 index:1220–1256 在 Loader 创建后、根 Include 挂载前调用 prepare。此处有准备时机，但 RunProfileOptions 未把该回调交给外部 bundle |
| Web 连接与进程内调用 | bundle/web-app 的 index:218–258 延迟 URL 公告。api/gateway 的 index:235–255,309–324 在有 appReady 时延迟远端流监听，无此服务则直接监听。该等待没有封闭进程内直接调用。api/session-controller 的 agent:308–317,363–371 另有恢复已有 Session 的路径 |
| Desktop | Electron 的 apps/desktop/src/host-process.ts:210–211 启动独立后端。apps/desktop-host 的 index:27–46 以 resolvedProfile、空 patchFiles 调用 runProfile，仍装配 Profile 自身的补丁。cli:21–24 另走 runCli。只给命令行附加启动参数覆盖不了前一条路径。index:58–64 的停止还要等待 application 结果，窗口退出不能单独证明后端已停止 |
| dsh-TUI | TUI 的 src/dsh-adapter/host-entry.ts:46–75,192–196,229–245 可委托 dsh 子进程，也可在本进程选择 kernel 并组合。host-dsh.ts:901–922,948–961,998–1008 自行挂载根 Include、等待 Loader、审计并提交 appReady。host-access.ts:181–222,370–426 的根能力守卫有延迟安装路径，所查守卫约束根操作，未提供 Native 文件方法的逐次授权。只控制 runProfile 会漏本进程组合 |
| Headless、ACP、SDK | bundle/headless 的 index:322–326,385–396,420–424,456–465 在 apply 发起任务，等待 Loader 后可创建或恢复 Agent。acp/acp 的 index:96–100,373–391 在 apply 连接流并绑定请求，session:119,138 有创建和恢复。sdk/server 的 index:78–103 启动传输，initialize 等待 Loader，server:578–592 可恢复或创建。均须核对实际消费时机，不能把传输接通解释成已经派发 |
| 子任务与后续装配 | subagent/subagent 的 manager:834–864 另有委派策略和子 Agent 恢复。preset/agent-preset-registry 的 mount:191–215 创建独立子树，允许待依赖行。根 Include 的初始行清单不能单独证明后续子树和已排队工作受控 |

### 装配层候选为何不足

1. **挂载前审查。** boot/app-boot 的 index:758–803 和 compatibility-preflight:180–186 在创建根 Include 前处理 Profile 补丁。它们能检查拟挂载的行。实际启用和失败在后面发生。index:966–977,1173–1187 的必需清单不含管理行，非必需失败可仅警告。冻结管理行在 :160 提供 multiRoot，:1104 异步启动，:302–313 先设 ready 阶段再刷新并最终结束等待，失败路径也会结束等待。服务存在、阶段和 Promise 完成都不能单独证明拒绝已安装。
2. **按行依赖。** vendor/loader 的 index:128–134 和 vendor/cordis 的 fiber:308–323,603–627 支持在解析依赖前加入 inject，缺项可保持 PENDING。若让双 Provider 等待一个必须先查双 Provider 才能提供的服务，会形成依赖环。若只给命名消费者加依赖，清单外、后续创建或已持引用的调用者不因此受控。组隔离可区分服务作用域，不能自动撤回已经交出的对象。
3. **服务发布与引用。** fs/fs 的 index:104–107、sandbox/sandbox 的 index:207–211 经 vendor/cordis 的 service:42–58 在构造时注册。reflect:291–323 区分写入服务表、通知和移除。reflect:247–256 默认要求提供方 ACTIVE；显式非严格获取不检查该状态，:160–163 的无运行插件定义上下文也有非严格路径。故检查不能只从 ACTIVE 通知开始。属性访问的 internal/get 不覆盖所有取值方式。utils:158–163,181–200 的方法代理转发调用，未见逐次重新认证管理行的保证。不能由服务表删除推断旧方法必定不可用。
4. **工具与直接服务。** core/tools 的 pipeline:200–214,277–280,306–309 和 index:384–400 只在相关作用域实际注册时提供工具拒绝。fs/tool-fs 的 write:112–124 在工具体内另取最终策略并等待路径与意图。直接 fs 调用不经这些阶段。fs/fs-sandbox 的 index:80–87,156–160 接受传入策略，Full 直接放行目标。shell/bash-sandbox 的 index:85–100、terminal/terminal-bash 的 index:103–111、Node PTC 的 worker:287 和 Python PTC 的 index:1029–1030 均有 Full 不经 confine 的路径。不能统一依赖 confine 安装负授权。
5. **换图与退出。** boot/hmr 的 index:264–281 串行化参与者，:696–746 先移除再装替代项，最后通知。boot/plugin-manager 的 index:1312–1316,1349–1358 区分有无 HMR。boot/app-boot 的 index:369–395,410–427 在重新装配过程中可先停旧行，requiredIds 的检查发生在更新之后。通知、事后报错与卸载回调都没有证明第一次移除前已挡住旧请求。CLI 的 profile-boot:294–324 对信号有清理流程，仍需单独证明真实退出或所有可执行入口已封闭。

### 双登记对照的证据纠正

- **v1 有实际写入，原因仍须分层。** 冻结 management.ts:175–187,794–814,831–856 在工具前按 Session ID 查限制。revision 未变且有 bindings 时可在重新读取当前策略前返回。workspace-write 下成功注册可写根才会留下该绑定。切换到 Full 不要求 Store revision 变化。此分支能解释为何同时登记读写根和只读根时可能跳过新限制。没有当时的 Map 命中记录，不能认定是唯一原因。
- **v2 的观察条件无法识别该限制。** v2/observe.mjs:107–115 等待 3200 ms 后要求同一条记录同时具有匹配的 sessionId 与拒绝码。management.ts:337–349,416,850–855 只把 Session ID 用作 Map 键，返回值数组丢弃键。制品 management.js:728,1501–1512 同样如此，带 ID 的 journal 与状态返回值是两个对象。因此即便限制存在也无法通过该断言。归档只证 refused=false 且未执行目标写入，无法判断刷新是否完成、该会话是否受限或写入能否成功。延长等待不能修正该判断。
- **v3 缩小了输入。** 单一只读根不会走出同一种可写绑定。N/C 的工具拒绝不能证明双登记已修复。G 的 PENDING 下仍有工具和直接调用两项 marker。N/C 缺 Full 直接调用对照，仍不能把 G 直接写入唯一归因于 PENDING。
- **异步更新还有独立风险。** core/session 的 index:1373–1389 不等待 session/created 回调返回的 Promise。sandbox/sandbox-policy 的 index:154,174–180,208–219,233–258 按真实 Session 对象登记，解析时请求模式优先于会话覆盖与默认值。冻结 management.ts:201–202,497–504,817–840,951–978 异步绑定、轮询并跨 await 注册，策略解析失败还有默认回退。看不到能在返回后排除旧策略迟到的完整比较。此项属静态风险，未记录新的运行反例。

## 限制与未验证项

只核对列出的源码、旧事件和制品。未运行 Host、安装补丁、修改上游或执行竞争实验。本轮实际提前取值、旧引用调用、HMR、卸载、退出、完整组合的 Full 直接调用、双登记复跑和全部新平台矩阵均 NOT_RUN。未证明所有可选扩展的启动入口完整，也未排除其他受信外层方案。[SG-03](../target/architecture/lifecycle-v1.md) 的状态虚报仍独立保留。

## 后续事项

将启动前隔离和运行期间的失效判据分别交给 [E-06](../target/architecture/lifecycle-v1.md)，未证明封闭的 Host 不得用于 [VOR-02](../plans/active/2026-12-12-stage-5e-obligations.md) 的限制提交证明。后续先审查候选如何覆盖所有实际入口及旧引用，再申请限定运行验证。复验双登记时须能关联同一活 Session 的实际决策、最终策略与独立文件观察，不得沿用 v2 匹配式。
