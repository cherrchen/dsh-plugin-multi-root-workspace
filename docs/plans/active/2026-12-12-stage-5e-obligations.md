---
schema: 1
id: plan-2026-12-12-stage-5e-obligations
type: plan
status: active
lang: zh
date: 2026-12-12
acceptance: pending
---

# 设计义务与关闭登记表

## 目标与范围

覆盖全部 25 条 VOR。各行关联实现规格、已知反例、拒绝方向与后续责任。

## 基线与非目标

沿用[设计计划](./2026-12-12-stage-5e-design.md)的输入与权限。仅做追踪，行为归[目标合同](../../target/contracts/behavior-v1.md)，实现归[目标架构](../../target/architecture/README.md)。不提升证据等级。

## 任务与依赖

### 逐项设计判定

合同组省略 TGT-，ADR 省略前缀并按四位读取。机制列给出唯一实现章节入口。设计关闭仅指满足[5D 分阶段条件](./2026-12-12-stage-5d-verification-obligation-register.md)中的本地设计问题；依赖未关闭时不可据此放行。

| ID | 合同 / ADR | 机制 | 5E | 依据、前提与失败 | 5F 验收设计 | 6 执行责任 |
| --- | --- | --- | --- | --- | --- | --- |
| VOR-01 | AUTHORITY/LOCAL-AUTH 0061/68/76/77/78/79 | [execution](../../target/architecture/execution-v1.md) | BLOCKED | [V1](../../reports/2026-12-13-stage-5e-reservation-validation.md) 同步创建验证 R1 排序。无槽的 [stale 与 gap](../../reports/2026-12-13-stage-5e-vor-01.md) 不豁免。不重验锁。X03–08 文件、X09 进程、X10/11 PTY 和 X12/13 PTC 分验真实交付与不逃逸 | B/D/S/C/G、失联作废、一次性、冲突与无关域、结果未知、诊断与恢复 | 逐平台锁和真实工具，正常并发与暂停、异常退出、无遗留启动者 |
| VOR-02 | LIFECYCLE 0066/68/76 | [execution](../../target/architecture/execution-v1.md) | 设计关闭 | B1/D1 按受管发布界定全集，双引用、能力绑定、风险域 CAS、ordered/local、封闭与恢复均有接口。[双向样本](../../reports/2026-12-13-stage-5e-vor-02.md)支持角色正交，post 自动恢复仍不合格。真实 S 与拒绝入口分别依 01/03 | 加入与 closing 竞争、仅保护、失联、冻结后迟到 ACK、缩域、退役、能力变化、接管确认 | 真实双向 Host 并发，事务前后核对旧权不可用、无全局交集和无关域可用 |
| VOR-03 | LIFECYCLE 0065/70/76/77/79 | [lifecycle](../../target/architecture/lifecycle-v1.md) | BLOCKED | A1 下 [v3 G](../../reports/2026-12-13-stage-5e-vor-03.md) 为原生保护缺口。v1 生效后 Full 写仍违规，[v2 不可判定](../../reports/2026-12-13-stage-5e-vor-03-entry-review.md)。[V3](../../reports/2026-12-13-stage-5e-reservation-validation.md) 切换 8/8 拒绝，旧 policy 组合撤权后直调写入，异常 Enhanced 未跑。X01 守卫未证。X02 选 Native A，覆盖正常异步消费，B 待证，C 未批。Enhanced 自有入口独立验。SG-03 虚报独立修复 | 未生效原生对照、双登记及仅限制下首项写前拒绝、另一 Session 不受影响、退役不改 Stored、混合/部分/错代/坏 schema、HMR 与清理 | 真实 write/edit/bash/PTY、直接服务与旧引用，异常受管路径无副作用，状态与恢复一致 |
| VOR-04 | IDENTITY 0060/67 | [core](../../target/architecture/core-v1.md) | 设计关闭 | 复合键及独立 grantEpoch。workspace-lane 仅跨 primary；共用 R 不传播另一成员的降权 | 两键同 R 加同键多 Session，对照改链及重加 | 两 Host 交叉写、撤销、降权与 redirected 独立性 |
| VOR-05 | LOCAL-AUTH 0059/72/79 | [execution](../../target/architecture/execution-v1.md) | 已分配 | fs-sandbox checkedTarget 与各方言；多目标漏一端即拒绝 | 双模式三态读写持久化，Native 分项实效与 Enhanced 完整执行，工具封顶、审批及三平台组合 | 含 patch/move/delete、PTC 与文件进程差分 |
| VOR-06 | CAPABILITY 0061/75 | [storage](../../target/architecture/storage-v1.md) | 平台待证 | Linux pidfd、flock、mount namespace 与 runner；容器不足，缺原语不开放 | 原生内核版本及能力缺失反例 | Linux 实机租约、IPC、私有创建、PTY、SQLite |
| VOR-07 | CAPABILITY 0061/75 | [storage](../../target/architecture/storage-v1.md) | 平台待证 | Windows 令牌与 DACL、重解析点与 case；未知拒开 | NTFS、ACL 继承和进程方言、B/C 独立夹具 | Windows 原生 root-set、身份、代际、管道及进程 |
| VOR-08 | HOST 0063 | [hosts](../../target/architecture/hosts-v1.md) | 已分配 | Electron relaunch 不证明后端退出，窗口关闭不作收据 | 共用与专属分栏，隔离 Profile、窗口、tray | Web 真交互及 Desktop 独立启动激活清理 |
| VOR-09 | HOST 0063/74 | [hosts](../../target/architecture/hosts-v1.md) | 已分配 | SP-24/28B 部分贡献；kernel 不明或敏感输入无保护即缺席 | 逐业务和配置键、托管 Dialog 上限与清理 | 真实 PTY、非 DSH、卸载重装和取消 |
| VOR-10 | DISTRIBUTION 0064/74 | [distribution](../../target/architecture/distribution-v1.md) | 来源未证 | 本地构建不能替换 npm 身份，未证来源风险另批 | tarball、源码、运行三份独立记录 | 精确 npm 摘要实测，来源证据或发布前 ALIGN |
| VOR-11 | AUTHORITY 0061/62/68 | [storage](../../target/architecture/storage-v1.md) | 设计关闭 | BEGIN IMMEDIATE、gen CAS、nonce 唯一与同库回执；SG-01 没有证明所有崩溃点。旧进程存活则不抢锁，外部副作用不纳入事务 | WAL、消费、提交、通知、迁移、存活旧代与并发重试 | 各平台逐点故障注入并核对回执和 revision |
| VOR-12 | AUTHORITY 0061 | [storage](../../target/architecture/storage-v1.md) | 设计关闭 | 专用进程固定掩码或创建 DACL；FR-01 仅 POSIX 样本。危险旧文件与未证驱动拒绝打开 | 首次观测、重建 sidecar、旧文件、父 ACL 和 umask 000/022/077 | 逐原生平台观察 DB/WAL/SHM、目录、锁和 Index |
| VOR-13 | DISTRIBUTION/ENG 0064/73 | [distribution](../../target/architecture/distribution-v1.md) | 已分配 | 单源码双 staging，清单漂移或漏生产文件阻断 | 全组分母、两包消费、同提交 CI 归并 | 两包全回归，CI gate 与覆盖结果同 SHA |
| VOR-14 | IDENTITY 0060/71 | [storage](../../target/architecture/storage-v1.md) | 已分配 | 旧域锁不能约束未来复启，未证启动隔离停 pending | 旧来源冲突、确认丢失、旧 Writer 再入、四维差一项 | 真实旧版迁移、撤销后兼容回滚及不兼容拒绝 |
| VOR-15 | AUTHORITY/IDENTITY 0060/61/62 | [execution](../../target/architecture/execution-v1.md) | 设计关闭 | 内核 peer、绑定 epoch、transcript、planDigest 四层匹配，错 socket 或跨库重放先拒。依赖可信同用户进程 | 同名 Profile、拷贝、跨 Store 与旧凭证、错误归因 | 真实 Host 互换请求和端点并检查无提交 |
| VOR-16 | FILES/AGENT-CTX 0057/63 | [features](../../target/architecture/features-v1.md) | 设计关闭 | workspaceFiles、agent/pre-step、skills、lsp.query 按 incarnation 分派，换根丢弃旧帧；不继承远端权限 | FILES 001–011、CTX 001–010 分别拆正负入口 | 真实 UI、远端、模型请求、撤回、Skill 调用和 LSP |
| VOR-17 | WORKTREE/REVIEW/OPS/REMOTE 0057/63 | [features](../../target/architecture/features-v1.md) | 已分配 | GitInventory、review fingerprint、OPS guard、SSH binding 独立失效，默认关 | WORKTREE 9、REVIEW 8、OPS 8、REMOTE 12 各自设计验收 | 真实开关、归属与清理、审查、OPS 和远端工具 |
| VOR-18 | IDENTITY 0069/76/77/80 | [storage](../../target/architecture/storage-v1.md) | BLOCKED | **18A 设计关闭**。pin/compare 与重现、替换、缺证分支可判定，[APFS](../../reports/2026-12-13-stage-5e-vor-18a.md) 仅限定样本。**18B 必需操作仍阻塞**。[祖先外移](../../reports/2026-12-13-stage-5e-vor-18b.md) 按 E1 排除，A1 external-swap 未证等价，X03–08 未解 | 18A 补录、rebind、复用及离线撤权。18B-3 普通整份覆盖授权等价正例、缺证和版本冲突拒绝。其余按 18B-2，分卷验受管并发 | 真实卷、namespace、case、reparse、替换及受管 Agent 竞态，核对原对象和替代对象 |
| VOR-19 | ENG 0073 | [distribution](../../target/architecture/distribution-v1.md) | 设计完成 | 冻结 testhooks.ts 不得进入生产，清单、图、语义和行为共同拒绝实验入口 | 两包篡改、条件导出、隐藏 Hook、覆盖分母与例外审计 | packed 负向测试、零临时豁免与溯源核对 |
| VOR-20 | LIFECYCLE 0058/65 | [lifecycle](../../target/architecture/lifecycle-v1.md) | 已分配 | dispose 不保证离线 marker，安装连续性缺失拒恢复 | 正常退出对比卸载、清理失败、重装取消 | 最终候选反复装卸并证明无残留授权 |
| VOR-21 | AUTHORITY 0061 | [execution](../../target/architecture/execution-v1.md) | 平台待证 | strict policy 无放宽；helper 不代表人工 Terminal，受限 token 拒绝 | 真实用户 Terminal、低完整性和受限对照 | 人工正路径与 Windows 双向认证 |
| VOR-22 | LIFECYCLE 0065/70/76/77 | [lifecycle](../../target/architecture/lifecycle-v1.md) | 设计关闭 | 状态函数按实际组合和 epoch 推导，pending 与 ready 独立；SG-03 反例下必须 invalid。工具阻断另依 03 | 三 Host 可达性、陈旧投影、重启和失权恢复 | 真实状态、工具失败和恢复同轨迹 |
| VOR-23 | LOCAL-AUTH/CAPABILITY 0058/72/76/79/80 | [capabilities](../../target/architecture/capabilities-v1.md) | 设计关闭 | rc.5 roots.ts 和 sandbox-policy 按操作取最小拒绝，未知不提示切换，不能以代执越权。完整拦截依 01/03 | 原生增量失效、分操作等价、目标可知性、切换否决与 Full 负授权分验、home、固定写、requiredMode 真值 | 逐 Host 与平台真实工具及无关功能对照 |
| VOR-24 | LIFECYCLE 0071 | [lifecycle](../../target/architecture/lifecycle-v1.md) | 已分配 | lifecycle-lane 的升级回环仅样本；无偏好 Native，旧意图不覆盖，通知关闭不消除限制 | 迁移冷启、一次通知、切换中断和保留偏好 | 实际旧用户旅程及回滚 |
| VOR-25 | CAPABILITY 0072/75 | [capabilities](../../target/architecture/capabilities-v1.md) | 设计完成 | 精确身份、四值、条件与显式差异。未知拒绝，证据不匹配禁止发布 | 六门禁各有正反例及变更影响清单 | 真实注册表、实机证据、运行收窄与声明一致性 |

## 验收与验证

11 项架构义务中，02/04/11/12/15/16/22/23 的指定设计问题已回答。01、03 和 18 的必需操作仍 BLOCKED。18A 不单独计数。19/25 的隔离与认证规格完成。[RB-019 上游依赖与产品范围复核](../../reports/2026-12-13-stage-5e-upstream-scope-review.md)区分 03 主动重放与正常异步消费、01 逐步交付和 18B 普通叶冲突。已批准[分期范围与依赖矩阵](./2026-12-13-stage-5e-scope.md)。S01–08 与全量 8/11 分开统计，原 25 项全部保留。

## 收尾

上述各项运行验收全部未关闭。RB-008–012 和 RB-018 限定批次已执行，03 与 18B 分别触发停止条件，18A 仅限定样本通过，见[决策地图](./2026-12-12-stage-5e-design.md)。同类实验结束。[RB-020 限定验收](../../reports/2026-12-13-stage-5e-scoped-acceptance.md)待签认。
