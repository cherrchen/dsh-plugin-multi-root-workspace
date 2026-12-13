---
schema: 1
id: report-2026-12-13-stage-5e-scoped-acceptance
type: report
status: recorded
lang: zh
date: 2026-12-13
baseline: 8da32aefef6d024a356bf44e512e7ffaeb2da3ed
result: pass-with-limitations
---

# Stage 5E · RB-020 限定范围设计验收报告

## 范围与结论

**建议签认 S01–S08 的限定设计，PASS WITH LIMITATIONS。** 维护者已接受 [RB-019](./2026-12-13-stage-5e-upstream-scope-review.md)，批准分期和合同修订。本报告只判定[分期清单](../plans/active/2026-12-13-stage-5e-scope.md)列出的设计能否在既定前提下独立说明正常结果、失败和恢复。验收待维护者签认，目标仍为 draft。没有批准冻结、进入 5F 或 6、实施或提交。

**全量 Stage 5E 仍 BLOCKED，8/11。** 尚缺 VOR-01 真实交付、03 持续保护与 Native 增量失效、18B 单步发布与受管并发。具备管理与读取设计不能满足完整跨仓读写目标。对任何实际组合，若仍能产生未封闭的增权或遗留承诺，相关管理或业务路径一并阻塞。限定范围和全量当前均未达到阶段移交条件。

| 本次已裁决 | 记录 | 仍须独立解决 |
| --- | --- | --- |
| 分期、Native A、保留 R1 | [ADR-0079](../decisions/ADR-0079-phased-execution-and-native-grants.md)、[最小接口](../target/architecture/ports-v1.md#native-方案-a-的最小宿主需求) | X01–02 的原生消费、失效及守卫。B 待验证和另批，C 未批准。Enhanced 可按实际自有路径解锁 |
| 限定版 18B-3 | [ADR-0080](../decisions/ADR-0080-equivalent-file-entry-replacement.md)、[CD-A11](../target/contracts/behavior-v1.md#tgt-identity) | X05 两种覆盖路径分证。X03–04、06–08 维持原约束。未启用原 R2 |
| 执行分项保留 | [ADR-0078](../decisions/ADR-0078-locked-execution-reservation.md)、[RB-018](./2026-12-13-stage-5e-reservation-validation.md) | V1 限定证据保留。文件、受限启动、PTY 输入和 PTC 后续程序分别定位实际开始 S，不重验锁 |

## 验证环境

- develop 基线见元数据。审查对象包括本次未提交的 [E-01–10 草案](../target/README.md)、[决策地图](../plans/active/2026-12-12-stage-5e-design.md)、分期清单及对应追踪记录。只读沿用 [5D 验收](./2026-12-12-stage-5d-acceptance.md)及 RB-019 的 rc.5 源码审查，开发版本不作兼容依据。
- 工作树识别用 SHA-256。清单为 `9ba2016ea3a43cb7b32f69f074e4bd62f4bcf86605f916217e2390e9d1c9429e`。十份 target 为 `21799626f61bf967f0d2149546120e8700634cc47f0883210b2f693d63ddebff`，按仓库相对路径升序拼接各 `*-v1.md` 的小写文件摘要、两个空格、相对路径和 LF 后再取摘要。两者均不能替代冻结基线。
- 方法为合同、端口、状态分支与既有证据交叉核对。下表案例为静态推演。未运行新实验、业务测试或平台验证。

## 结果与证据

### 逐项限定判定

各项结论均限于[清单中的纳入栏与共同前提](../plans/active/2026-12-13-stage-5e-scope.md#本期限定设计清单)。下列每项均有正向路径。拒绝路径用来检查授权边界是否闭合。

| 项 | 可签认的具体结果与入口 | 拒绝、恢复及证据边界 |
| --- | --- | --- |
| S01 身份与成员 | [E-02](../target/architecture/core-v1.md) 和 [Workspace](../target/architecture/features-v1.md#workspace) 由 HostContext.origin 从活 Session 取键。同 Store 同原始拼写共享确认后的成员，切换 cwd 不重键。命令和面板可列出、改别名、排序、调整 Skills 与移除 | 另一键对同一目录的授权独立。重叠、重复及超限新增拒绝，超限存量可处置。列表刷新只读，移除重加后旧视图失效 |
| S02 Registry | [E-04](../target/architecture/storage-v1.md#一个写者及重试) 的 Lease、单写队列与 BEGIN IMMEDIATE 下核验代际和当前记录。消费、变更、revision 与回执同库提交。提交后丢通知按请求查原回执并重读 | 未提交不消费，计划或代际失效须重新确认。旧 Owner 持锁时不抢占。驱动恢复无法对账时隔离。库内查证不涵盖文件与进程结果 |
| S03 三态 | [E-01](../target/contracts/behavior-v1.md#tgt-local-auth) 与 [E-03](../target/architecture/ports-v1.md#数据词典与控制面) 的 Change.access、MemberView.access、同一 Stored 枚举贯通。Native 保存 read-write 后可在 Enhanced 回读。反向保存 read-only、恢复 inherit 也不丢值 | Native 只读会话不能兑现固定写时保留原值并说明原因。新授予须确认有效目标。降级或撤销不要求根在线，仍须收紧屏障。迁移冲突或旧 Writer 不可隔离则暂停 |
| S04 根身份 | [E-04 目录锚](../target/architecture/storage-v1.md#目录授权锚的重验) 的 pin/compare 对照 canonical、卷、对象与防复用证据。原目标可信重现且授权仍有效时，刷新恢复可用性 | missing、withheld、redirected 分开。新目标重新授予，缺锚旧记录先确认补录。不能复活已撤销授权。[Darwin 样本](./2026-12-13-stage-5e-vor-18a.md)不外推到其他卷或发布 |
| S05 确认 | [E-03](../target/architecture/ports-v1.md) 的 propose → approve → submit 与 [E-08](../target/architecture/hosts-v1.md#确认与失效) 对齐。展示完整影响，受信用户确认，Owner 校验计划与交互来源后单次消费。TUI 逐页绑定同一计划 | 取消、计划变化、错库、过期、模型参数或无法完整展示均不提交。已提交但返回丢失走 S02 查证。真实端的可信输入与清理仍须分验 |
| S06 能力 | [E-07](../target/architecture/capabilities-v1.md) 的 compile、narrow、require 对精确组合和操作展开要求。原生健康空根无额外限制时直通。局部未证限于最小安全范围 | 缺事实不得上调。rc.5 仅注销注册无法满足 grant.revocable。换图或换代丢弃旧证据，重算后才可建议有明确覆盖的切换。未授予任何正证书 |
| S07 状态 | [E-06](../target/architecture/lifecycle-v1.md) 和 E-08 分列意图、运行组合、实时 Authority、操作可用性与本端保护。有效运行可同时待重启。保护未生效时说明原生 Full 风险 | [SG-03](./2026-12-12-stage-5d-acceptance.md) 的异常组合即使工具已拒绝也应报 invalid。断连停新增权并保留已有责任。证据不明不显示生效，异常装配须显式冷恢复。实际拦截仍依 X01 |
| S08 独立业务 | [E-09](../target/architecture/features-v1.md) 对应 [本地 Files](../../src/workspace-files.ts) 的树和读取、[指令](../../src/instructions.ts) 的用户级投递、[Skills](../../src/skills.ts) 名称解析及 [LSP](../../src/lsp.ts) 仓库选择。按活成员、代次及真实路径交付 | 换代丢弃迟到页，撤回失效指令，关闭 Skills 注销索引与监听，路由歧义不误选。重新取得有效视图后再交付。涉及保存、发起搜索进程、执行或远端能力须另判 |

### 跨范围核对

1. **可用路径。** 在满足管理面必需能力、无既有增量或保护冲突的域，从面板确认新增可用根，Owner 提交后由另一同键 Session 列表刷新，按当前成员读取并派发上下文。Native 的执行缺口只影响相应实效。不登记未经认证的写增量，不把保存回执显示为保护成功。
2. **不可切开的路径。** 同一变更若会收紧另一 Host 的活授权，[E-05](../target/architecture/execution-v1.md) 必须纳入并发加入者、只保护实例和旧消费通道。无法封闭则不能提交或宣告撤销成功。核实封闭或安全退出后复核计划。无关域仍按自身条件处理。
3. **执行分界。** 按 D04 和 [RB-019](./2026-12-13-stage-5e-upstream-scope-review.md)，V3 观察器主动复用两项引用不等同于普通 Agent 成功重放。正常文件任务跨等待点和持久 PTC 的后续程序各有独立消费风险。只注销、拒绝模式切换或延至冷启都不足。A 需要保留增量来源、在真实交付处消费和按贡献失效清退。Enhanced 不借用这项原生证明。
4. **覆盖分界。** 普通整份覆盖若原生检查成功，且效果处可证固定父、子名、来源、普通单链接叶与授权条件等价，允许同期保存被覆盖。原生版本失败仍返回原错误。编辑或补丁即使下沉到同一写方法也不能使用此例外。A1 external-swap 缺等价证据，不能改判。目录锚、受管移动、来源与真实开始仍逐项核对。

### 原门禁复判

沿用[初始检查点](./2026-12-12-stage-5e-readiness.md)和[执行复核](./2026-12-13-stage-5e-execution-review.md)的判据。限定列只说明本期可审查条款，不替换原门禁。

| 门禁 | 限定范围 | 全量结论 |
| --- | --- | --- |
| E-G01 | 基线、裁决及既有反例可追溯 | PASS |
| E-G02 | 目标合同各有唯一归属，新增例外有明确排除项 | PASS 草案 |
| E-G03 | 端口、入口与责任有归属，新增上游需求已标识 | PASS 草案 |
| E-G04 | 管理事务、根重验与受序读取可判定。涉及真实执行的封闭不得以此放行 | BLOCKED，01/03/18B |
| E-G05 | 状态判定、展示和失效分支可审。真实入口隔离单列 | PARTIAL，持续保护未证 |
| E-G06 | 各业务按实际副作用分界，Host 差异保留 | PASS 映射 |
| E-G07 | S01–08 均有本期设计依据。S 编号不参与原始计数 | BLOCKED，8/11 |
| E-G08 | 签认边界可反查原义务和增量，尚未展开 5F | PASS 追踪 |
| E-G09 | 新 ADR 明示修订关系，目标仍为草案 | PASS 草案治理 |
| E-G10 | PARTIAL，签认与可冻结的提交基线均缺 | PARTIAL，未移交 |

[原账](../plans/active/2026-12-12-stage-5e-obligations.md)设计关闭为 02、04、11、12、15、16、22、23。18A 不单计，19/25 设计完成另列。静态核对 S 8 项、X 13 项、VOR 25 项，以及[追踪表](../plans/active/2026-12-12-stage-5e-trace.md)的 21 项 Delta、77 条产品 INV 和 86 条需求及验收 ID，组内编号均唯一。6 条工程 INV 另列。

### 本次文档与静态门禁

Node 24.22.3、pnpm 11.25.0。沿用 [RB-018](./2026-12-13-stage-5e-reservation-validation.md) 的单次命令参数 `--config.verify-deps-before-run=false`。docs:check 检查 270 份、跳过 108 份 legacy，零错误、零警告，AGENTS 预算通过。docs:format:test 13/13、agents:test 24/24 通过。resources:check 80 项、0 错误，保留 4 项既有手动测量适用性警告。resources:gate -- --static 与 git diff --check 通过。未评估动态资源。对照修订前摘要，ADR-0076–0078 正文、RB-019 报告和 5D 义务表未改写。

## 限制与未验证项

- X01–13 按适用版本、模式、Host、平台、文件系统和实际后端独立复判。没有上游交付承诺或新能力认证。真实保护、跨 Host 封闭、文件和进程执行、平台、迁移、双包及发行矩阵均未在本次运行，记 NOT_RUN。
- 本报告未证明任何端的完整 Ready、运行安全或产品发布就绪。当前版本的稳定行为、兼容范围与默认开关不变。未新增执行设施。

## 后续事项

1. **先签认边界。** 建议维护者按 S01–08 纳入栏及不可拆前提签认，明确保留 X01–13。[Roadmap](../roadmap/current.md) 的 RM-0018 可单独推进，RM-0017 与 RM-0019 保留阻塞。
2. **准备可独立冻结的文件。** 按[文档治理](../../.agent/skills/documentation/SKILL.md)先界定共同不变量、管理和读取条款，分拆混有未通过执行条款的草案并复核入站引用。取得单独提交授权后生成可审查的草案提交，核对正文与验收范围。另获冻结批准后才可按文件记录真实 freeze_base。不能用本报告摘要或旧 HEAD 代填。
3. **后续阶段分别申请。** 获准进入限定 5F 后，优先展开同键共享与异键隔离、三态跨模式回读、提交丢应答、失踪根降级、错代确认、状态虚报和迟到帧的正反验收。对不可拆的保护责任保留跨范围回归。不得用缩小覆盖分母替代验收。
4. **实施建议，仅供后续授权。** 进入 6 且获实施许可后，先做身份、事务与确认，再接能力判定、状态和 Host 成员管理，最后接独立读取与路由。执行适配方按[依赖矩阵](../plans/active/2026-12-13-stage-5e-scope.md#执行依赖矩阵)并行准备原生接口需求和 Enhanced 自有接缝。每项取得所需保证后单独回到 5E 复判，再按通过范围申请后续阶段。保留最终必需能力，不用空支持集结案。
