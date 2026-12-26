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

### 3ca696d0 复核与后续回归

历史 756a1b18 的 Darwin 认证最终 44/46，失败均为 HOST-018 的旧安装面检查。b9fb659b 修复驱动。3ca696d0 将调用方取消传到受管读取，真实 Follower 在绑定后或结果发布前取消、断连均拒绝，正常读取与 Owner 继续工作。双包实际正向 Ready 仍失败。

四域独立只读复核均未签认。A 指出普通安装仍可走 JSON、空 Index 初始化中断以及重复绑定竞争。B 指出同任期重建 Owner 自连接和远端授权读取的绑定窗口。C、D 指出旧包诊断身份、面板空态提示、Web 即时采样及实际激活未证。工作树后续修复用 3ca696d0 的隔离源码副本先复现再复验。Owner 重建后不再交付旧响应，新请求重新绑定成功。远端读取在排队前改变绑定原已拒绝，测试替身在快照读取期间改为 retired 或 rebinding 才复现旧结果。完全相同的绑定不再误伤并发读取，策略变更仍拒绝。五组回归 95 通过、1 平台跳过。

隔离浏览器对该提交的两份本地制品分别执行 HOST-010 Native 及 HOST-018 两种模式，共六次通过，按制品、模式、用例保存诊断。确认真实列表 RPC 与主根路径匹配。八语言空态提示改为说明有效权限与工具限制，面板和语言测试 105 通过。未证明运行模式已切换或获得受管执行能力。

该提交本地 verify:all 通过，覆盖率运行 4,940 通过、449 跳过。行、语句、函数、分支分别为 80.26%、75.37%、80.34%、70.25%。15 个零命中和 7 个既有排除单独保留。两组浏览器通过。七份同提交 CI 测试归档中三项本机平台跳过分别找到通过记录。CI 和本机的两个同名制品各有七份声明文件行序差异，按各自摘要独立验证。正式产品仍有 246 例 917 断言 NOT_RUN。S6-6 退出检查通过时 certification 为 false。

本机归档在忽略目录 `.engineering/s6r/`。先核对 SHA-256，解压至空目录执行 `shasum -a 256 -c SHA256SUMS`。在 3ca696d0 干净检出根目录用 Python 运行第一包内的 `replay.py .`，再在独立副本应用第二包内的 `diagnostic.patch`，按 `source-sha256.json` 逐件核对。第二包仅对应隔离诊断时的源码，后续移除未使用的导入、补充报告与提交后均需另行取证。

| 文件 | SHA-256 | 恢复结果 |
| --- | --- | --- |
| stage-6-r-round15.zip | `f7ea3f702fe0576e01023ec9cbc2249c8a1d8b2ae3229eb976b4af7ecac9c5e1` | 94 项校验，产品 BLOCKED |
| stage-6-r-round16-diagnostic.zip | `9dc9b2adbac40edfa669fa6c69e0afd089b0802dd54b21023635f764f9545c45` | 21 个文件复原，六次 Web 诊断 92 项检查通过 |

隔离重试另确认受保护布局建成、首次 Index DDL 前中断时，两个数据库均 0 字节，原操作重试返回 identity-missing。没有可区分首次中断与已用介质丢失的持久证明，禁止据空文件重建。

### d83b6dea 与 Desktop 复验

本机 `stage-6-r-round17.zip` SHA-256 为 `8cbcd7b40ba426a229250fd28ce0a60f8169f27c776cf86becd3f81fe583909c`，沿用上节第一包的恢复方法，在 d83b6dea 复验 118 项摘要。verify:all 通过，覆盖率运行 4,945 通过、449 跳过，行、语句、函数、分支分别为 80.27%、75.37%、80.34%、70.26%。本地与 CI 两组双包的 Web 010、018 诊断共 12 次通过。真实受管子进程 Owner 已连接，host_run 仍为零，正向 Ready 未通过。

3ca696d0 的 Darwin 原件为 45/46，Desktop HOST-018 Enhanced 未找到设置卡片。本机使用固定摘要的官方 macOS arm64 rc.5 安装包，原驱动未识别中文插件入口。独立目录试验曾出现 405 和控件禁用，短路径隔离试验返回 200，未证明路径长度为唯一变量。后续工作树驱动配 d83b6dea 双包各通过 16 项，观察到中文重启提示、invalid-arguments 及 Profile 摘要不变。限定复核后增加回滚、无关标题、空态冒充在线来源等拒绝检查。未据此判定真正重启、恢复或工具授权。

### 84e17ca3 的实测与会话复验

本机 `stage-6-r-round19.zip` 的 SHA-256 为 `7639fc51b98e86b3a9872fafad00e807c12a89a1f39731496294594234a13eee`。按前述方法在 84e17ca3 复验 159 项摘要，覆盖率运行 4,948 通过、449 跳过，15 个零命中。两组双包分别通过 Web 010、018 共 184 项和官方 macOS Desktop 018 共 64 项诊断。同名包中的七份声明差异限定在枚举与请求字段顺序，摘要仍分开保留。

四次隔离旧装试验由子进程写入一个旧根。首轮错误地预期内部错误码，实际 Registry 返回通用不可用原因。复验未停写、空认领或摘要不符均未建库。子进程退出且认领有效后，导入和冷重开均为 imported，回执与 HostRun 为零，面板返回 storage-unavailable。改动源文件再恢复原字节均为 legacy-writer-not-isolated。夹具没有真实安装器的持续停写证明，也未提交确认。

[同提交 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51847921635) 的 Linux 非 CLI 车道 27/29 通过。HOST-010 的列表交换未匹配，HOST-020 缺少实际观察值。隔离双会话复现驱动选中另一空白会话。修复等待被延后的创建响应完成，关闭空态页面，在新浏览器上下文只认目标会话选中行，保留精确 RPC 和主根校验。空态文字缺失仍判失败。工作树使用该提交 CI 包复验 Web 010、020 和 018 Enhanced 通过，专项 34 项通过。不能据此断定当次 Linux 失败的唯一原因。

### 5208bef8 与安装器交接

本机 `stage-6-r-round20.zip` SHA-256 为 `a10ba8e7c9fab00cc51a1dec19c52d731e1b623015bfa2f3da7ab3a74e2cbdf9`，在 5208bef8 解压复验 152 项摘要。覆盖率运行 4,954 通过、449 跳过。本地与 CI 两组双包的 16 次 Web 诊断通过 252 项，4 次 Desktop 诊断通过 64 项，受管正向 Ready 仍为 capability-missing。[同提交 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51852872403) 的 Linux 29/29 和 Darwin 46/46 通过。首轮 Windows 在启动 Desktop 安装器时报告 spawn EBUSY，未生成 native-matrix 和 s66-meta。归档时同提交 Windows 重试尚在进行。

在独立副本延后写句柄关闭，复现写流 finish 时 closed 为 false 而下载摘要已经交付。改用 close，并核对读取及写入均结束。提前关闭和关闭错误均拒绝。专项 67 项通过。以本机固定摘要的官方 macOS 包作输入流，362,851,939 字节全部落盘且文件描述符释放后才交付，重命名后重读摘要一致。该试验未判定 Windows 文件占用的唯一成因。

### 受控安装和执行复验

`ab4db540` 的 [CI 51860217708](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51860217708) 全部 16 项通过。复算归档 `stage-6-r-round21.zip` 的 SHA-256 为 `47e63b7fbeeb2c0c69afab229fe27b55094cf9a4bfe6f96ff083150aecee9269`，恢复复核 161 项。该提交的 11 个目标和 215 个槽位不能转签后续代码。

`f40dcbc3` 的[同提交运行](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51887780149)在协议往返测试失败。私有 execution 操作缺少独立请求和应答样本，本地 verify:all 同样失败，覆盖率只生成报告。两种包的第 3 代 Owner 已连接并见一条运行登记，无 grant 或回执，六项能力未验证，正向 Ready 仍失败。严格双进程观察到 Owner 和 Follower 可读，写入只读根均返回 admission-denied。进程在首次建表前退出后，原操作可恢复，错误操作和截空两库均被拒绝。

在该提交的隔离副本复验发现，同一文件原地改写再截空、安装密钥原地变化，以及额外的 sqliteXaudit 表曾被错误接受。修订后首次建表前的三项变化均保留证明和两份零字节库，额外表在两库均被拒绝。随后补入首次 Store 建表、登记域版本、调用完整来源、会话生命周期及未提交计划清理的检查。八组专项 171 通过，1 项仅限 Windows。真实 SQLite 显示正常退役的版本为 3，退役证明 32 字节。失联后接管的旧运行仍为 uncertain。安装器回调模拟取消、错误摘要、隔离失效与确认封存，不作为用户人工签认。

以上仅证明相应修订和测试边界。Native 文件正例使用单独挂载的 DSH Provider 和测试准入检查。缺少强制能力时真实生产门面仍拒绝；普通安装、完整工具分派、受控安装器的真实交互面及 Enhanced 生产启动尚未验收。

## 限制与未验证项

离线停写保证、普通安装、执行投影和强制能力仍缺完整证明。现有工作流仅在旧重构分支触发原生认证，导致 develop 手动运行遗漏非 CLI 车道。后续工作流沿用批准的 rc.5 选择和严格门禁，在 develop 手动运行时加入这些车道。旧运行不能证明修改后的结果。
