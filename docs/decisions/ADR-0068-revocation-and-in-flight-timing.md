---
schema: 1
id: ADR-0068
type: adr
status: accepted
lang: zh
date: 2026-12-12
amends: ["ADR-0024"]
amended_by: ["ADR-0076","ADR-0078","ADR-0081"]
---

# ADR-0068：提交点撤权、实时准入与有界执行快照

状态说明：Accepted（Stage 5D ALIGN OD-03，2026-12-12；维护者采纳「修正后的 C1：Commit-point Revocation + Live Admission + Bounded Execution Snapshot」）。草案把事件同步当作主要机制；本决定明确同步只是加速，正确性必须来自 Authority 状态。

## 背景

DC-04 要求定义撤权、断连、Owner 死亡、接管、已准入操作及已运行进程的权限时序，覆盖 Native writable-root 注册、bash/PTY 与缓存失效。现有合同只说「失权、断线或无法证明边界时停止新的附加授权，保留拒绝边界，只允许主根回退」；领域模型说「已启动进程保留启动时的权限快照」。两者都没有回答：

- 撤权提交后，已准入但未开始的调用如何处理？
- follower 未及时收到事件时，是否会继续放行？
- 已运行 bash/PTY 在撤权后是否仍可被 Agent 继续写入？
- 接管时旧代际的在途操作如何被证明无效？

Stage 5C.2 的 SG-01/SG-02 用确定性屏障证明了「接管前过期授权不可用」「接管后恢复」，Native 撤权即时拒绝有 fs 级证据；但 bash/PTY 的撤权负路径与「已运行进程」语义没有独立证据。

## 决策

1. **逻辑生效点是 Authority 事务 COMMIT。** 撤权在 owner 的权威事务提交时生效；事件通知、缓存失效、writable-root 注销与轮询只是同步机制，不得成为授权正确性的唯一依据。
2. **每次准入必须可证明。** 提交后的新调用依据最新 Authority 状态准入；调用方必须能证明其依据的 revision / generation 仍是当前值，否则拒绝。
3. **已准入未开始：执行边界重验。** 排队中的调用在实际执行前重新验证授权、generation 与授权 incarnation；失效或无法证明时以 `stale-authorization` 类错误拒绝，不得以「已准入」为由继续。
4. **已开始的操作有界。** 已经开始且不可分割的文件操作可以完成当前操作；多步骤操作在后续授权边界重新准入，不获得永久授权。
5. **已运行 bash/PTY 保留启动快照。** 普通撤权、断连或接管不自动 kill 已启动进程；该限制必须写入合同与用户文档，不承诺即时撤回既有进程权限。
6. **PTY 不能成为持续绕过通道。** 对已启动 PTY 的后续 Agent 输入（如 `terminal_send`）必须重新验证其原始执行权限快照仍被当前授权覆盖；不覆盖时拒绝输入，并给出关闭或重新创建的引导。
7. **失权期间只收紧。** Authority 断连、失权、generation 变化或接管时，停止新增附加授权、保留既有负授权边界；合法恢复后重新准入，不自动复用失效凭证、缓存或旧代际句柄。
8. **不做 Profile 级 deny-all。** 不因一个 Workspace 的撤权中断无关 Workspace 的合法操作。
9. **确定性验收。** 必须覆盖：撤权提交与事件传播之间、已准入未开始、已运行 bash、PTY 后续输入、Owner 死亡与接管、新旧代际、跨 Host 授权失效（VOR-01/VOR-11）。
10. **进程终止是另一件事。** 主动 kill / 清理可作为未来显式的用户操作，不作为普通撤权的默认行为。

## 备选方案

- **以事件同步为正确性依据。** 事件丢失或延迟即放行，无法证明边界。拒绝。
- **撤权即 kill 已运行进程（原 C2）。** 语义最强，但跨平台进程归属、信号、竞态与误杀风险高；保留为未来显式操作。拒绝作为默认。
- **下一轮询周期生效（原 C3）。** 窗口不可控，与接管屏障期证据冲突。拒绝。
- **撤权后 Profile-wide deny-all（原 C4）。** 中断无关 Workspace 的合法工作。拒绝。
- **PTY 视为不可控快照、允许继续输入。** 会把一次性执行权限变成持续写通道。拒绝。
- **以「已准入」为永久豁免。** 准入是判定时点，不是永久凭证。拒绝。

## 后果

- follower 的判定不能只依赖本地缓存或事件；必须能证明 revision/generation 的新鲜度，实现上意味着每次准入带有可校验的权威版本。
- 事件系统仍然重要：它决定收紧的延迟上限，但不承担正确性。
- PTY 需要记录启动时的授权快照引用，并在每次输入时重验；否则必须禁用后续输入。
- 用户文档必须写清「撤权不终止已运行进程」与「PTY 输入会被重验」的边界。
- 测试需要确定性屏障与跨 Host 编排，不能用 sleep 或单进程模拟。

## 相关文档

- [ADR-0024](./ADR-0024-registry-operation-admission.md)：被本决定补全的准入与撤权顺序。
- [ADR-0061](./ADR-0061-sqlite-authority-and-fencing.md)：事务、generation 与接管。
- [ADR-0066](./ADR-0066-mixed-enforcement-hosts.md)：跨 Host 的能力与失效传播。
- [本地授权合同](../contracts/local-authorization.md)：INV-LOCAL-009。
- [根注册表合同](../contracts/root-registry.md)：INV-REG-007。
- [验证义务登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)：VOR-01、VOR-11。
