---
schema: 1
id: report-2026-12-12-stage-5e-readiness
type: report
status: recorded
lang: zh
date: 2026-12-12
baseline: 8da32aefef6d024a356bf44e512e7ffaeb2da3ed
result: blocked
---

# Stage 5E 检查点、关闭评估与 5F 入口索引

## 范围与结论

**Stage 5E BLOCKED，Stage 5F NOT READY。** 十个工作包均有可审查草案。11 项架构义务中 7 项满足各自的设计条件，VOR-01/02/03/18 尚缺关键机制证明。未冻结、未验收、未启动 5F 或实施。此记录是阻塞评估，不是验收报告。

## 验证环境

工作树基于 develop@8da32aefef6d024a356bf44e512e7ffaeb2da3ed。5D [验收基线](./2026-12-12-stage-5d-acceptance.md) a83a7cd9d00fb11c41b45f7730028fb2644f92dc 保持 CLOSED / PASS WITH LIMITATIONS。见[入口复核与决定](../plans/active/2026-12-12-stage-5e-design.md)。本地 Node 24.22.3、pnpm 11.25.0。治理检查针对工作树，未运行同提交 CI。定向实验单列于 B。

## 结果与证据

### Checkpoint A · 草案可审查

| 工作包 | 位置 | 判定依据 |
| --- | --- | --- |
| E-01 | [行为](../target/contracts/behavior-v1.md)、[领域](../target/architecture/core-v1.md) | 形成草案。唯一 WorkspaceKey、三对象分离，独立授权；A09 与 A11 单一 owner |
| E-02 | [总图、目录、依赖与 exports](../target/architecture/core-v1.md) | 形成草案。私有 pnpm 包、按能力装配、独立副作用边界；无迁包 |
| E-03 | [接口](../target/architecture/ports-v1.md) | 形成草案。受信端口、预算、释放与失败契约；受限代执实现仍受 B 阻塞 |

RB-001 由维护者明确批准。仅新增 target 及配套规则，[Documentation Skill](../../.agent/skills/documentation/SKILL.md) 定义 draft、按已接受 Git 基线冻结、版本化修订与实施转正。入口表与验收历史未改。规格当前均为 draft。

### Checkpoint B · BLOCKED

2026-12-13 暂停时的增量见 [ALIGN-02 双向 Host 报告](./2026-12-13-stage-5e-vor-02.md) 与[重启交接](../plans/active/2026-12-12-stage-5e-design.md)。下列原检查点的双 Native 证据已补充异构样本，四项设计阻塞和 Exit Gates 判定不变。

| 工作包 | 位置 | 判定依据 |
| --- | --- | --- |
| E-04 | [DDL 与故障模型](../target/architecture/storage-v1.md) | 事务、消费、恢复和创建期合同具备设计；防复用、真实挂载及旧 Writer 启动隔离仍受限 |
| E-05 | [Authority 与 Execution](../target/architecture/execution-v1.md) | RB-006 有条件批准。仅同锁内的最终原语可用顺序证明；同步句柄、崩溃托管、异构限制传播仍有缺口 |
| E-06 | [生命周期](../target/architecture/lifecycle-v1.md) | 正交状态与意图消费可判定；异常组合的完整拒绝路径尚未证明 |

冻结 takeover 证明同 Profile/Store 的双 Native 特定路径。safety-composition 的判定拒绝和 ready 虚报并存。rc.5 的 sandboxPolicy 生成快照后才执行文件工具，terminal_send 后台任务在前台检查后才写入。单次预检或通知既不能排除旧策略，也不能证明 Owner 死亡后无人继续执行。已运行进程不自动终止。

[ALIGN-01 分项报告](./2026-12-13-stage-5e-vor-01.md) 已记录独立 Lab 的 macOS 最小验证。A1 有外部替换反例，A2 验证了部分句柄转送，A3 的独立持有主端对照仍有失权窗口。以下证据仍缺，新增实验须另行授权。

1. **01** 对每种授权敏感步骤标出最后可排队点、真正开始原语和失权窗口；证明崩溃时未开始者不会启动，已有 PTY 的主端、回收、取消与原生业务语义可保留。
2. **02** 证明所有相关实例的注册不可跳过，失联与新 Host 加入期间存在不可绕过的锁闭或可信退出证明，限制可在 COMMIT 前安全落实。
3. **03** 证明无 Provider、无管理 row、直接服务调用及 HMR 空窗时仍有先于副作用的拒绝入口或可验证的安全退出。仅有工具 waterfall 不够。
4. **18** 给出各平台可靠的卷与对象代次、防复用和替换窗口依据，明确不能实施的文件系统；未经批准不得将未证明的限制改成支持范围缩减。

### 2026-12-13 续审 · 登记、入口与发布

仅复核原记录和源码。两个独立 Lab 的 SHA256SUMS 摘要与 [ALIGN-01](./2026-12-13-stage-5e-vor-01.md)、[ALIGN-02](./2026-12-13-stage-5e-vor-02.md) 一致，60/60、29/29 文件通过。两份 pin.mjs 输出与各自 pin.json 无差异。verify.cjs 核对 3 轮各 5 条轨迹，verify.mjs 核对两种排列各 3 轮、每轮 24 次 write 和同一组 30 个模型场景。没有复跑夹具。

| 义务 | 可区分的因果顺序 | 不能从样本推出的结论 |
| --- | --- | --- |
| 02 → 03 | 两种 Owner 排列都能在 A 的 write 派发处拒绝并保留 B 主根操作。冻结 management.ts:930–944 在 committed 之后才撤注册。冷启、单端封闭、双端封闭三个候选均由驱动拒绝送交 | 未在真实事务中证明“先登记者进名单，后加入者不能越过 closing”。本地拒绝、模型直接访问对端内存、事后刷新都不能证明持续锁闭。post 无新确认，不能通过恢复验收 |
| 03 → 02 | rc.5 的 guard 可随 scope 移除，dispatch 有默认工具体。SG-03 的判定拒绝与状态虚报可同时发生 | [逐入口分析](../target/architecture/lifecycle-v1.md)中，只要还有一条可独立消费旧权限的路径，该 Host 就不能为整个受影响域签发有效封闭证明。插件完全缺席时也不能靠插件自报失效 |
| 18 → 01 | 同一持锁进程能安排授权提交与同步调用顺序，外部替换却不参与该锁。A1 命中被换掉的目的名，没有更换授权目录的观测 | [目录锚与本步对象](../target/architecture/storage-v1.md)分别待证。SP-20B 的 case-only 补测不能证明重挂载后防复用，排他创建也不能覆盖替换、删除和双端移动 |

### 2026-12-13 续审 · 进程和终端

按 [ADR-0068 第 5–7、10 项](../decisions/ADR-0068-revocation-and-in-flight-timing.md)分别审查。核对[产品定义](../requirements/product-definition.md) PRD-003/008、[本地需求](../requirements/local-workspace.md) FR-LOCAL-004/005/012、NFR-LOCAL-002/004 与[本地授权](../contracts/local-authorization.md) INV-LOCAL-004/006/009，未找到 Authority 崩溃后原 PTY 必须无损续接的明确承诺。没有依据主动终止、默认遗失资源或新增无损恢复承诺。

| 边界 | 已见到的现象 | 尚缺的证据 |
| --- | --- | --- |
| 已运行与准备中 | A2 已运行者在撤权后继续，confine 后仍未启动者被拒；流控、偏移、取消、退出与范围等待仅有句柄子集正例 | 实际受限目标何时创建、启动中死亡是否留下延迟启动者、原调用者的同步句柄语义、跨代去重和后代范围。不能把包装程序 PID 或返回句柄当作目标启动 |
| 崩溃后的实际存续 | A3 普通 bash 退出，忽略 HUP 样本仍继续并自行退出；新任另建终端 | 不能判定退出原因或归为主动 kill。需分别证明谁持有主端、谁排水、谁等待前台组和后代、何时回收。新任 Ready 与直接子进程结束均不能证明旧范围已清空 |
| 后续输入 | A3 在夹具出队时拒旧票，新票可写；独立 Supervisor 在死亡与收到通知间写出 gap | 原启动快照须仍被覆盖，旧代引用不能复用。提前锁闭可处理计划内变更，不能覆盖突然死亡。心跳、超时、异步通知都留有间隙 |

**新增静态发现。** 从 Lab 的 tooling/dsh-0.2.2-rc.5 安装树中，以 @deepseek-ai/dsh-subprocess-local 为解析起点核对 node-pty@1.2.0-beta.15。以下两份 JS 摘要为本次读取所得，原 pin.json 只列相关原生件及 DSH 源码，未单独固定这两份 JS。此分析不追改原始轨迹。

- rc.5 experimental/tool-terminal/src/index.ts:261–269 的后台 job、terminal/terminal-bash/src/session.ts:287 的协议回复链和 :399 的交互写入是不同等待点。subprocess/subprocess-local/src/terminal.ts:141–144 调用底层 write，未等待底层逐字节确认。
- node-pty 的 lib/index.js:19,34 选择 UnixTerminal。lib/terminal.js:75–88（SHA-256 `771f5388103c3eb7bc698b589f41c08f06044d96de609eec45c9a79e4ee4fc00`）转入 _write。lib/unixTerminal.js:99,157–159,286–346（SHA-256 `63b605fb25c4e6d237493cd1799b01a8d880d89c78850108aae1853d04b4cdf0`）使用 CustomWriteStream。队列已有任务时新项只入队，队首走异步 fs.write，EAGAIN 经 setImmediate 重试，短写推进 offset 后继续。
- 因此存在待排除的顺序：第二项通过 terminal.write 检查并返回 → 限制提交 → 前项回调推动第二项首次写入。即使同一进程持锁，单包裹外层调用也不能证明 [E-05](../target/architecture/execution-v1.md) 的无延迟交付前提。这里是代码允许的顺序，未观测到 A3 在该内部队列上发生越界写。不能外推至 Windows 或其他版本。

### 执行架构比较 · 未选型

评价同一组条件：入口覆盖与跨 Host 封闭、实际开始顺序、原 Host 权限等价、在途范围与输入隔离。任何方案都另需满足物理身份条件，且不得把 SSH 凭据交给通用执行器。

| 候选 | 能解决的部分 | 决定性缺口与判定 |
| --- | --- | --- |
| Host 本地预检、Session 注册与通知撤销 | 沿用原生调用链，正常传播后可拒绝新请求 | A1 旧快照及 02 后置通知不能守住开始点。排除其作为独立保证 |
| 持锁 Owner 在本进程执行最终步骤 | 在稳定 Lease 下，真正同步且不可再排队的原语可与 COMMIT 排序 | 只保留为 RB-006 条件方向。未覆盖原生直接调用、异构权限复原、实际启动、Unix 写队列或崩溃回收 |
| Owner 独占写入，另有仅保管已运行资源的进程 | 可分开研究主端留存、输出排水与新输入拒绝 | 未证副本不能写、交接中断不丢资源、退出与 EOF 正确。还需先解决写后端排队，未采用 |
| 独立 Execution Supervisor 可写，缓存代次等失权通知 | 有计划的封闭可以等待对端应答 | A3 已否定缓存加通知足够。若提出其他机制，须先给出死亡瞬间旧写能力丧失的依据，不能把新代安装当成此前的阻断 |

先解决入口覆盖才能判断哪些实例可被计入屏障。文件发布与 PTY 交付分别保留独立阻塞，增加一层进程不会补齐其中任何一项。下一轮建议及授权边界见[设计计划](../plans/active/2026-12-12-stage-5e-design.md)。

### Checkpoint C · 集成草案已对账，继承 B 阻塞

| 工作包 | 位置 | 判定依据 |
| --- | --- | --- |
| E-07 | [能力](../target/architecture/capabilities-v1.md) | VOR-25 Schema、解析、六门禁设计完成；未认证格子不提升 |
| E-08 | [Host](../target/architecture/hosts-v1.md) | 四类入口与等价交互有映射；Desktop、TUI 专属接缝待证 |
| E-09 | [用例](../target/architecture/features-v1.md) | Files、Context、Skills、LSP、Worktree、Review、OPS、SSH 均保留；未将缺挂载视为删除 |
| E-10 | [双发行](../target/architecture/distribution-v1.md) | VOR-19 构建隔离及覆盖率非回退设计完成；无真实生产包验收 |

[追踪矩阵](../plans/active/2026-12-12-stage-5e-trace.md)覆盖 19 ADR、21 Delta、77 产品 INV 和 86 条需求及 AC；另列 6 项工程 INV。[设计义务登记表](../plans/active/2026-12-12-stage-5e-obligations.md)逐条列出 25 项 5E 机制、5F 验收设计与 6 执行责任。其中 04/11/12/15/16/22/23 的设计关闭仅限所列问题，不能作为依赖阻塞路径的放行证据。

### Exit Gates

| Gate | 判定 | 边界 |
| --- | --- | --- |
| E-G01 | PASS | 基线、三项 ALIGN、证据范围与纠偏可追溯 |
| E-G02 | PASS（草案） | 领域与目标合同有唯一 owner，实施可行性另判 |
| E-G03 | PASS（草案） | 包、入口、依赖与端口已定位 |
| E-G04 | BLOCKED | 01/02/03/18，含代执与物理身份 |
| E-G05 | PARTIAL | 状态可判定，失效守卫覆盖未闭合 |
| E-G06 | PASS（映射） | 既有能力及 Host 均有去向，不代表运行支持 |
| E-G07 | BLOCKED | 7/11；19 和 25 已设计 |
| E-G08 | PASS（追踪） | 按 ID 对账，不免除 5F 逐条验收 |
| E-G09 | PASS（草案治理） | AS-IS 与历史只读，目标未冻结 |
| E-G10 | PARTIAL | 本地治理检查与正式入口分开；缺已冻结目标基线 |

### 本地验证

pnpm 首次自动依赖检查试图重装，因无 TTY 中止。使用单次参数 --config.verify-deps-before-run=false 保留工作区依赖，未改仓库配置、检查脚本调用范围或依赖树。docs:format:test 13/13（含 target 正负 fixtures），agents:test 24/24；resources:check 80 项、0 错误、4 项手动测量适用性警告，resources:gate -- --static 通过，未评估动态资源；lint 通过，原有 files-tree 两条 require-yield 警告。docs:check 通过，0 错误、0 警告，首轮 248 份受检文档、108 份 legacy 保持不变，AGENTS 预算通过。git diff --check 通过。

2026-12-13 补充验证。ALIGN-01 报告纳入后 docs:check 通过，249 份受检、108 份 legacy 跳过。docs:format:test 13/13、agents:test 24/24、resources:check 与静态资源门禁复跑通过，保留上述四项警告。独立 Lab 的清单和三轮事件校验通过，反例保留。此批次未改变 Exit Gates。

2026-12-13 续审后沿用相同的 pnpm 单次参数。docs:check 通过，250 份受检、108 份 legacy 跳过，0 错误、0 警告，AGENTS 预算通过。docs:format:test 13/13、agents:test 24/24、resources:check 80 项及 resources:gate -- --static 通过，保留 4 项手动测量警告。lint 通过，保留 2 项 require-yield 警告。git diff --check 通过。复核 E-G01–10 后判定不变，特别是 E-G04/07 仍 BLOCKED、E-G05/10 仍 PARTIAL。

## 限制与未验证项

未执行生产构建、覆盖率、双包、CI、浏览器、Desktop、真实 TUI、SSH、Windows、Linux 或 macOS 运行矩阵，均为 NOT_RUN。历史 Linux 容器结果仍为 partial。TUI 精确 npm 制品与源码仍 SOURCE_MAPPING_UNVERIFIED。无真实认证或启用声明。冻结 PoC 的 inv-dispositions.tsv 为 R=9、A=10、N=58，仅描述实验覆盖。

## 后续事项

### Stage 5F Entry Index · 未生效

- 起点沿用上述两份 Git 基线；冻结证据 feat/refactor-poc@a484866c829d56931dab13d90a4f36b8a2b3636e 与相邻 Lab Round 1–4。DSH 0.2.2-rc.5 / 9c2670d3bce5275e0d1610272958121af87787bb。TUI @deepseek-harness-tui/dsh-tui@0.20.2 / cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0。
- 继承 [ADR](../decisions/README.md) 0057–0075、[OD](../plans/active/2026-12-12-stage-5d-open-decision-register.md) 01–10、[Delta](../plans/active/2026-12-12-stage-5d-contract-delta-register.md) 21 项、[VOR](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md) 全部 25 项、RB-001/006/008/009 的限定及[规格目录](../target/README.md)。
- 依据[矩阵](../plans/active/2026-12-12-stage-5e-trace.md)为每个 INV、PRD、FR、NFR、AC 建独立验收入口，保留原[合同验证映射](../contracts/README.md)，包括 64 RETAIN、12 AMEND、1 REPLACE、7 产品 AC、8 AC-LOCAL 与 7 AC-REMOTE。禁止用代表性切片替代。
- 正式入口仍缺四项阻塞的可行性结论、维护者验收、冻结规格 Git SHA 及 5F 启动授权。不得填写虚拟 SHA 或把当前工作树当成冻结版本。
