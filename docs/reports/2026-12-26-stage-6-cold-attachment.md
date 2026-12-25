---
schema: 1
id: report-2026-12-26-stage-6-cold-attachment
type: report
status: recorded
lang: zh
date: 2026-12-26
baseline: 13ca96676cd1c445f50ef7b7e83b6ba56aef0862
result: blocked
---

# Stage 6-R 冷启动与跨平台复验

## 范围与结论

接续[生产接线复核](2026-12-25-stage-6-remediation.md)，本次核对受控冷启动、旧介质排他和三平台 CI。Stage 6 保持 blocked。

## 验证环境

本机为 macOS、Node 24.22.3 与 pnpm 11.25.0。测试使用独立临时 Profile、原生租约、SQLite 及进程间通信。远端观察限于 GitHub Actions 对应提交。

## 结果与证据

13ca9667 的 [CI 51826764748](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51826764748) 观察到 Ubuntu 与 Node 26 异平台请求先建库再拒绝，Windows 生命周期因临时目录非规范拼写失败。建库调用现透传请求平台，Windows 隔离夹具使用原生规范路径。受控重开补入旧域锁竞争、目录替换、意外旧文档、同代 Follower 和事务内失锁回滚测试。该批次验证不转签其他提交。

本地首次七组测试通过 115 项、跳过 1 项。加入 COMMIT 前租约复查后，十一组通过 247 项、跳过 3 项。重开遇到旧域争用时不推进代次，释放后 Owner 取得第 2 代，Follower 同代附着。出现额外旧文件时拒绝，移除后第 3 代恢复。目录替换后连接失效。事务内释放租约时，下一代读到未变的绑定 epoch。

### 7f103e37 复验与后续整改

[CI 51828126961](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51828126961) 的三条授权车道、Node 26、两条 Ubuntu 和 macOS 精确版本检查通过。Windows 完整版本检查在 VOR-04 第一次添加 junction 时返回 identity-unverified。该步骤错误要求接受 NTFS reparse。后续用例分别断言 junction 拒绝和真实目录共享，保留 POSIX 链接改向，并对原目录替换检查旧写入、文件及 grant。

本机干净检出通过 verify:all、覆盖率、浏览器、兼容、许可、S6-6 出口和双包行为检查。覆盖率运行 2026-12-25T18-33-28-719Z-7559 通过 4,928 项、跳过 449 项。另跑三项不联网 SSH 前置拒绝及三项 OpenSSH 回环，全部通过。受管进程的 Owner 在第 3 代已连接，两种包的 Native Ready 正例均因 capability-missing 失败。严格 rc.5 检查的 317 条记录全为旧提交，覆盖 0/215。此处不计远端在途认证。

诊断归档 stage-6-r-round11.zip 的 SHA-256 为 `59c53b3ffdd92aa1e65b46d0d5903d152f7e3e0355bce15579ad4df03c70cb63`。解压到空目录，按 SHA256SUMS 校验后运行 `python3 replay.py <对应干净检出>`，已复验 74 个成员及源码摘要。

后续工作树加强受控证明丢失时的事务回滚和发布拒绝，五组测试通过 130 项。证据复核套件通过 35 项。独立临时仓库按 15 片恢复 6,150 条合成待审记录，紧凑索引 10,584,172 字节。末条截断时未发布目录，修复后重新打开仍为 0 条采信。该规模验证不覆盖实际组合适用性、独立复核和产品断言。

### 826ae0a2 复验

[CI 51831546106](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51831546106) 的 Windows 授权与完整版本车道均通过。Ubuntu 生命周期和 Node 26 遇到 duplicate filesystem UUID。生命周期在前一测试步骤的临时卷卸载后运行，迁移夹具直接使用系统临时目录。后续 CI 调整按步骤创建独立卷，保留 UUID 唯一性校验和同 UUID 双卷拒绝测试。

本机 verify:all、覆盖率、浏览器、兼容、许可、双包行为、生命周期和 S6-6 出口通过。普通测试通过 4,932 项、跳过 449 项，行覆盖率 80.26%、分支覆盖率 70.24%。双包受管 Ready 仍因缺少强制能力失败。三项离线拒绝、三项回环、Web 与 TUI 驱动及待审分片恢复复验通过。诊断归档 stage-6-r-round12.zip 的 SHA-256 为 `ff8f01a2eab468d8eb5c1d45d5c59ac4638dc4546959ce39c846e45cea0df84a`，同法复验 84 个成员及源码摘要。

授权门面双进程探针确认 Follower 有已批准且未提交的计划，接收 SIGINT 后取消。首次错误地在撤回凭证再提交后继续查证，连接已断开。复验先按 request 查询，回执为空，重复取消返回 not-found，撤回凭证提交返回 authority-changed 并断开。临时目录中文件及 SQLite 业务表计数未变。信号处理和退出码由探针提供，不能证明 HOST-019 的 CLI 行为。

### 756a1b18 复验与 Web 驱动诊断

`stage-6-r-round13.zip` 的 SHA-256 为 `0465565e0853edb937f696957f6d61f3533e743e3106032462ce2043c2bb8694`，恢复复核 104 个成员。CI 51834640943 的 Linux 认证作业通过，单平台 29/29，未覆盖其余平台。该提交的隔离实测仍缺六项 Ready 能力，产品门禁保持 blocked。

历史 CI 51828126961 的 Darwin 原件为 43/46。HOST-010 Native 打开时已选中默认会话，HOST-018 两种模式的安装面未追踪分块。使用 756a1b18 的 CI scoped 包与仓库外 rc.5 Web Host，旧驱动复现 HOST-018 失败，HOST-010 常速通过。工作树修订后 HOST-018 双模式通过。慢速试验首轮出现路由已处理错误，改为等待处理完成后，延迟首次点击三秒观察到一个真实创建请求被暂缓，HOST-010 通过。上述诊断不转签为候选认证。

## 限制与未验证项

离线停写保证、普通安装、执行投影和强制能力仍缺完整证明。现有工作流仅在旧重构分支触发原生认证，导致 develop 手动运行遗漏非 CLI 车道。后续工作流沿用批准的 rc.5 选择和严格门禁，在 develop 手动运行时加入这些车道。旧运行不能证明修改后的结果。
