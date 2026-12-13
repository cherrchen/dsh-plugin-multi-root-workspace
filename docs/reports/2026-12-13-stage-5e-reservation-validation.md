---
schema: 1
id: report-2026-12-13-stage-5e-reservation-validation
type: report
status: recorded
lang: zh
date: 2026-12-13
baseline: 8da32aefef6d024a356bf44e512e7ffaeb2da3ed
result: blocked
---

# Stage 5E · RB-018 单步执行与旧权限验证

## 范围与结论

维护者裁决 [RB-017](./2026-12-13-stage-5e-bounded-closure-align.md)，确认 R1，暂缓 R2，批准 V1、V3 各一批。[ADR-0078](../decisions/ADR-0078-locked-execution-reservation.md) 记录单步边界。**V1 同步排他创建样本通过。V3 在 Native 附加写撤权后出现实际新写，按约定立即停止。** 模式切换拒绝有效，仍无法使已交付的写策略失效。下一步须选择产品范围或上游接口。

## 验证环境

2026-12-13，Darwin 24.6.0 arm64，本地卷。两个批次串行离线执行，使用隔离的 HOME、DSH_HOME、TMPDIR、Profile、Store 和合成目标。每批上限 10 分钟、256 MiB 新增工作数据。V1 使用 Python 3.14.0 和 SQLite 3.50.4。V3 使用 Node 24.22.3、DSH 0.2.2-rc.5（9c2670d3bce5275e0d1610272958121af87787bb）与 [03 原基线](./2026-12-13-stage-5e-vor-03.md) 的 Stage 5C.2 制品。未替换 Native Provider。

独立档案 `dsh-multi-root-workspace-lab-stage5e-rb018` 中，scope.md 为事前限制，V1.pin、V3.pin 固定输入。SHA256SUMS 的 SHA-256 为 `bb843a42639da426dbe5d2dd9b3aecf8a4530f67e4033a54cfe0f3f578bab63b`。在档案根仅执行 `shasum -a 256 -c SHA256SUMS` 与 `python3 -I -B verify.py` 离线复核，12 件匹配，V1 158 条、V3 51 条事件一致。子进程退出、两批工作目录清理均有记录。验算确认了 V3 反例。

## 结果与证据

### V1 · 跨进程单槽

一个 Store，原 Host、在任 Owner 和接管时的候任分进程运行。两个独立的 flock 锁对象分别承载写权 L 与执行锁 X，核对设备、对象和不可继承标志。私有认证 Unix 通道绑定代际、revision、会话、通道、一次性标识及固定创建意图。SQLite 事务提交后读回。B 为完整绑定，D 为 Owner 进程死亡，S 以同步排他创建零字节文件为证，C 为主动撤权提交，G 为新代提交。暂停使用 SIGSTOP 和 waitpid 确认，恢复用 SIGCONT。时限只终止实验。

| 用例 | 独立观察 |
| --- | --- |
| normal | Host 持 X 时 Owner 竞争失败，无关计数仍可提交。创建一次，重复消费被拒，Owner 重获 X 后清槽 |
| beforeB | D 在 B 前，原通道关闭，无文件，随后 G |
| afterB | 收到 B 并完成最后一次断连检查后暂停。D 时尚无文件，恢复后一次 S，随后 G |
| observed | B 后 D，Host 先观察断连，废弃绑定，零创建 |
| revoke | 暂停期间撤权遇忙，授权位仍为 1。恢复并 S 后 C，revision 递增且授权位为 0 |
| takeover | 暂停期间 D，候任取得 L 仍无法取得 X。恢复并 S 后才能 G |
| hostExit | 撤权遇忙后执行者死亡，Owner 重获 X 并 C，无文件 |
| lostReceipt | S 后未向 Owner 结算即发生 D。新代重连拒绝旧绑定，文件保留，未再次启动 |

所有已绑定用例都拒绝了目标不符与错代输入，五次 S 后再次消费均失败。四次携旧绑定重连均拒绝。各例退出后两锁均可重新独占，最终代际 13。未以普通 ACK、授权缓存或超时作推进依据。

**正常开销与阻塞。** 同一认证通道交替进行 32 对空往返。无锁和带 X 的中位数分别为 22.52、44.10 微秒，相差 21.58 微秒。单独计入打开、加锁、身份核对和释放的中位数为 20.90 微秒，第 31 顺位为 25.62 微秒。该对照不含工具工作或完整准入。正常争用时同 Store 第二步遇忙，无关事务可继续。暂停时相关 C、G 的等待没有时间上界，不能从空往返推算多 Host 吞吐或排队尾延迟。

[诊断与恢复草案](../target/architecture/hosts-v1.md)区分请求未开始、撤权未提交、接管未完成及结果未知。先核实持有者和受影响域，恢复原 Host 或安排正常退出。确认旧执行路径封闭、原锁可独占后重新准入。无法确认则保持阻塞，不删锁、不强抢、不重放。保留权不跨进程寿命、长期 PTY 或后续输入。

### V3 · 会话切换与附加写撤回

单 Host，两个活 Session，按对象和 epoch 关联。原生写入与无冲突切换成功。A 先仅登记只读根，再追加读写根。两轮都先核实只读目标拒写，第二轮另以真实 write 工具写入附加根。Lab 适配器在 internal/dispatch 只处理绑定会话的 session/event。

- A 的命令、preset.set、直接 mode 和批量追加各测两次，8/8 均在首项权限变更前拒绝。命令仅留下 command/run 与 command/done。模式和预设维持 workspace-write，审批维持 ask，登记版本不变，只读目标仍拒写。B 两轮均可切至 Full，按样本准入谓词不符合保护条件。
- A 在 revision 2 保留绑定的原生 writeText 方法与当时解析的 policy，正向写入成功。显式撤回读写根后 revision 为 3，仅余只读登记。同一 Session 新解析策略已移除附加根，fresh 返回 FS_SANDBOX_DENIED，文件不存在。**此时才发起的 retained 调用使用旧方法和旧策略，写入成功，驱动独立读回内容完全匹配。**
- 共 9 项文件回读。Native 子进程退出 1，驱动按停止条件退出 2，未触及资源限制。该反例证明组合仍可用，未分离两个引用各自的充分性。调用发生在撤回之后，不属于已运行进程快照或 R1 已绑定步骤。

## 限制与未验证项

- V1 只覆盖可信夹具的同步一步。B 已发出但死亡后才收到、独立证明持锁者身份、完整生产调用链、平台矩阵均未证。未证明异步发布、受限启动、PTY 输入或崩溃后无独立启动者。见[执行协议](../target/architecture/execution-v1.md)。
- V3 未继续换图、退役、冷退出或异常 Enhanced 对照，实际已 Full 会话恢复也未验证，均为 NOT_RUN。不能将 B 的谓词检查视作恢复测试。两种模式按 [ADR-0059](../decisions/ADR-0059-three-state-stored-and-effective-grants.md) 保持三态读取、写入和持久化，本批只观察两种显式值，未做三态往返矩阵。Native 仅对已声明生效的组合负责。
- [设计义务](../plans/active/2026-12-12-stage-5e-obligations.md)仍为 8/11。01、03、18B 阻塞，E-G04/07 BLOCKED，E-G05/10 PARTIAL。5E 未冻结，5F NOT READY。R2 暂缓，沿用 18B-2，未做新文件竞态实验。

## 后续事项

以下为待裁决选项，未变更现行范围。两批到此结束，不复跑。

1. **03 优先。** 建议保留 Native 附加写目标，要求上游提供可失效的会话授权引用，在实际消费入口按活代核验，覆盖已提取方法和已解析策略。若不等待上游，须明确缩减受影响版本中依赖可复制策略的 Native 附加写，包括 inherit 产生的附加写与固定读写。保留三态数据、无关原生行为和可独立证明的保护。仅在 Enhanced 已证可满足时提示切换。单独增加模式否决无法解决本例。
2. **01 按入口裁决。** 保留必需能力则要求逐步文件发布、受限进程同步交付及有界 PTY 输入接收接口，均须能判定真实开始且不遗留可另行启动的副本。若上游无法提供，逐平台、工具列明待缩减的必需项，不把执行槽延长至进程或终端退出。
3. **18B 保留阻塞。** 覆盖、删除、移动仍需条件发布及受管移动隔离依据。其他阻塞解决后再评估限定版 18B-3 的产品必要性。
