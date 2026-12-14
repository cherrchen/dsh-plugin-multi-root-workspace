---
schema: 1
id: target-operation-capabilities-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# 执行与集成能力展开

## 范围与依据

E-07 的增补输入。遵循[共享准入](../contracts/behavior-v1.md)和[效果约束](../contracts/extensions-v1.md)。

## 目标规格

### E-07 执行及集成能力

沿用[同一注册表](./capabilities-v1.md)的 Schema、M、展开和六关。下列定义及用例在全量编译时合并，不能与共享子集分别授权。

| 类 | ID | 需要证明的事实或附加条件 |
| --- | --- | --- |
| P | host.restart、host.cleanup | 受控启动、贡献退役 |
| P | fs.path、fs.bound | 实际路径与原生意图检查。专属对象另验绑定 |
| P | fs.staging、fs.exclusive、fs.residue | 可信建父与暂存来源、排他发布、清理归属 |
| P | fs.overwrite、fs.delete、fs.move.paths | 按名写、删除、两端移动与部分结果分证 |
| P | ptc.snapshot、ptc.admit | 持久程序环境的启动快照覆盖、新程序逐调用准入且不可改派 |
| P | fs.managed.delta | 受管协作不得借插件交接越权，核实路径、来源、进程与实际域差异 |
| P | process.confine、process.admit、pty.snapshot、pty.owner | 等价内核方言、启动准入、不可变快照、存量终端归属 |
| O | worktree.proof、review.snapshot、ops.guard | Git 归属、审查复核、OPS 正文前拒绝 |
| O | ssh.control、ssh.exec、ssh.copy、ssh.windows、ssh.wsl | 独立连接与授权、最终命令、无覆盖复制、B/C 分证 |
| O | remote.list、remote.search、remote.preview、remote.download | 各自绑定断言与端点，禁止从列表推出其他能力 |
| P | session.full.veto | 保护依赖阻止进入 Full 时必需，按 [E-06](./activation-v1.md) 证明首项变更前拒绝及会话隔离 |

| operation | all（另加 M） | extra |
| --- | --- | --- |
| fork/migrate | host.confirm、identity.root | 校验授予范围、旧写者隔离与迁移冲突 |
| write/edit/apply_patch | identity.root、fs.path、fs.managed.delta | 排他新建加 fs.exclusive，按名写或编辑加 fs.overwrite。无条件写覆盖原生可达的缺失及已存在分支，不伪造排他意图。补丁合并所有子操作，包括下行 |
| delete/move | identity.root、fs.path、fs.managed.delta | 删除加 fs.delete，移动加 fs.move.paths，分步移动叠加实际目标写和源删除，须有删源前检查点 |
| bash/pwsh/run_code/terminal_open | process.confine、process.admit | 涉及受管文件协作加 fs.managed.delta，PTY 加 pty.snapshot，保留环境的 PTC 加 ptc.snapshot |
| 持久 PTC 再提交 | ptc.snapshot、ptc.admit | run.covered 必须为真，若实际新建 worker 则另走启动规则 |
| terminal_send | pty.snapshot、pty.owner | 原终端归属及存续可证，前后台同规。M 约束本次受管派发，不再对原进程授根或要求 run.covered |
| remote_bash、remote_copy | ssh.control，分别加 ssh.exec、ssh.copy | Windows 加选定后端，本地发布叠加对应文件效果要求 |
| 远端列举、搜索、预览、下载 | ssh.control 和各自 remote 能力 | 对应 [Files 前置](./integration-v1.md)，Windows 同上 |
| Worktree、Auto Review、OPS | 各自 O 项 | 产生授权或执行时叠加实际操作需求 |
| 依赖阻止 Full 的保护准入与会话转换 | session.full.veto | 仅对目标 Session 展开，仍需当前策略的真实拒写能力 |
| mode、disable、uninstall | 分别 host.restart、host.cleanup、host.cleanup | 涉及恢复写授权须 host.confirm |

### E1 分项认证

按 [E-03/04](./operations-v1.md) 的 FileIntent 逐效果展开所有行。建父或暂存加 fs.staging，清理加 fs.residue，专属对象另加 fs.bound，不得按 path 放行。targets.pinned 依据相应单位核实根、端点、原意图与必要的对象条件。对普通叶在指定检查点求值。平台、卷、后端、调用方式和变体分别取证。

- 分别验原生版本与编辑冲突、同路径普通换叶、危险链接与已观察到的改派、原生回退、源与目的抢占、分步部分结果、未知结果、暂存及清理归属。rc.5 外层一次 moveFile 无法插入删源重验，该接法的分步变体 UNSUPPORTED。
- 对受管组合记录无插件基准、已承诺限制、实际可变输入、交接点和消费方权限。能把被拒动作交给更高权限调用者的组合须消除该路径或拒绝，不以全窗口竞态消除作为通过条件。保留独立进程和旧快照对照。
- 0082 后 fs.object、fs.create、fs.stage、fs.replace、fs.replace.entry、fs.unlink、fs.rename、fs.cleanup、fs.managed 退出展开。新 ID 从 UNVERIFIED 开始，按具体证据更新，旧证书不迁移。

平台、卷格式和原语必须与证据匹配。静态平台版本以 Certification 表达，具体卷和当次对象由 targets.pinned、backend.proved 结合 [E-04 根锚](./storage-v1.md)与[文件效果](./operations-v1.md)重验。根身份通过不推出任何修改能力。仅一项条件不足，先拒该路径；若涉及必需能力则保留相应设计或交付阻塞。操作级 P 在该操作上强制，不能改作 O，空支持集不得满足产品验收。

| 范围 | 当前证据上限 | 仍需验证 |
| --- | --- | --- |
| Darwin | 受控 APFS 目录样本及新建对照 | 卷歧义、暂存来源完整性、原生版本检查、抢占、替换及受管并发 |
| Linux | 原语调查 | namespace 与挂载身份、按名替换及双端约束 |
| Windows | 原语调查 | 卷代次、reparse、case、共享句柄与实际修改相容性 |

所有平台按上表每个适用操作独立取值，缺证 UNVERIFIED。适用已知限制的独立外部移动不设验收项。更早的 admission.current、fs.publish、fs.move、process.start、pty.input 及其派生项退役，不继承认证。保留对原生安全下限、仅限制登记、失联和异常组合的负向验证。

[RB-023](../../reports/2026-12-14-stage-5e-vor-03-final-poc.md) 的实测只说明单次参数通路。开发版 CLI 的 write/edit 和 rc.5 的 write 分开保留，未验证完整 grant.scoped 或产生 SUPPORTED。开发版单靠 Core disposer 退出不能满足 composition.guard，禁止用该组合认证持续保护。按 [E-06](./activation-v1.md) 分验仍可拒绝、被迫完全失控与清退证明。撤除样本不能证明后两者，也不能给其他 Host 或版本填值。

### Native 初始规则与变体

每个适用 context 独立物化，不能用下表直接产生正证书。基础能力之外，以“操作.权限特征”展开变体，目录漏项拒绝，不能用弱变体回退。为防同一能力在不同会话中被误提升，以下细分 ID 作为附加 requirement 写入同一注册表。

| 变体 | 必需细分 ID | rc.5 Native 初始状态与依据 |
| --- | --- | --- |
| read-only Session 固定写 | grant.fixed.readonly | UNSUPPORTED，sandbox/src/roots.ts 的 workspaceWritableRoots 返回空集合 |
| 受保护 Session 依赖拒绝切换 | session.full.veto | UNVERIFIED，[V3](../../reports/2026-12-13-stage-5e-reservation-validation.md) 仅证两个配置的活会话转换，不能满足 Full 内的 grant.deny 或 home.protect |
| Full 下需拒写 | grant.deny.full | UNSUPPORTED，fs-sandbox checkedTarget 的 Full 分支直通，bash-sandbox 也跳过 confine |
| 不能验证实际工具或目标 | grant.cap.unbound | UNSUPPORTED，Session 注册无法区分并发 dispatch |
| Full 下需保护 home | home.protect.full | UNSUPPORTED，原生 Full 无减去 home 的入口 |
| 使用登记增量 | grant.scoped | rc.5 仅 registerWritableRoot + disposer 的路径 UNSUPPORTED，见 [RB-019](../../reports/2026-12-13-stage-5e-upstream-scope-review.md)。其他未证路径 UNVERIFIED |
| workspace-write 单次原生文件增量 | grant.scoped、admission.ordered.native、grant.native.call | [单次策略](./operations-v1.md#e-05-调用链与拒绝点)的真实消费点隔离、无副本外流和调用绑定 UNVERIFIED，不能推给进程或其他方法 |
| 持久 PTC 复用 | ptc.snapshot、ptc.admit | 仅核对模式、主根与会话的复用路径不能证明覆盖，逐调用快照、增量环境隔离、release 及适用的 state-lost 传播 UNVERIFIED |
| workspace-write 新增根 | admission.ordered.native | UNVERIFIED。允许保留原生可写 policy 后独立直调的具体路径已有撤权后写入反例，该路径 UNSUPPORTED |
| Windows 依赖原生扩展根的进程 | process.confine.extra | UNSUPPORTED，rc.5 原生 Windows 进程忽略额外根 |
| PTY 后续输入 | pty.owner | UNVERIFIED，见 VOR-01 |

例：生成器将原生 Full 的拒写变体编码为如下 JSON 片段。该片段展示规则形状，context ID 为示例，不能导入为认证数据。

```json
{
  "id": "00000000-0000-4000-8000-000000000001",
  "contexts": ["00000000-0000-4000-8000-000000000002"],
  "cap": "grant.deny.full",
  "verdict": {
    "status": "UNSUPPORTED",
    "basis": "DSH 9c2670d3 packages/fs/fs-sandbox/src/index.ts:156-160"
  }
}
```

## 失效与限制

本页为设计输入，精确组合缺少正反证据时禁止产生支持声明。

## 验证与追踪

VOR-03/05/06/07/18/23/25，按[入口矩阵](../../plans/active/2026-12-13-stage-5e-scope.md)核验。
