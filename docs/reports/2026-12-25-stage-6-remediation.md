---
schema: 1
id: report-2026-12-25-stage-6-remediation
type: report
status: recorded
lang: zh
date: 2026-12-25
baseline: c466333ba9d0692c03c98514f0698b03f9bee1a7
result: blocked
---

# Stage 6-R 整改与生产接线复核

## 范围与结论

**BLOCKED**。[整改计划](../plans/active/2026-12-25-stage-6-remediation.md)的 R1 存在生产实现缺口。R2–R12 的局部通过不能关闭整体。保留分期签认、冻结目标与 pending。

## 验证环境

macOS arm64，Node 24.22.3，pnpm 11.25.0。工作树基于上述提交，基树 7b8cf8b34c31719ea69c7c94006ab1f54fe7847d。开发依赖 0.2.3-alpha.4，认证范围仍为 0.2.2-rc.5 与 TUI 0.20.2。没有本轮候选、正式双制品、同提交 CI 或维护者签认。

## 结果与证据

### R0、R2、R4 历史与候选分离

[旧候选补证](./2026-12-25-stage-6-product-recheck.md)所述压缩包 SHA-256 与登记一致，内部 124 项摘要全部复算。运行 51635291883 的三份索引含 394 条、38 个不同 ID。readSealedDirectory 重读并对照 CLI 输出、命令渲染、拒绝检查、包、HostRun 和 Tree，ACC-HOST-022 共 35 条，去重后 34 条与复核事件摘要相符。观察者和复核者的文字标识不能单独证明其独立身份，原结论只保留在原规格。

追踪修订后旧登记按预期触发 specCommit 失败。原目录整体保存于 `.engineering/s6r/history-c466/.engineering/acceptance`。历史规格经[移交工具](../../scripts/transfer-acceptance.mjs)导出至 `.engineering/s6r/export-c466`，在单分支干净检出恢复 34 条，导出和恢复的索引 SHA-256 同为 `2d9ab98309f328a8699c521eeff90f5b26412c4065e1ff8c4d23c5f7af9bc522`。按[操作步骤](../development/stage-6-testing.md)从整改树运行工具，使用原规格检出作校验根。旧受测提交与登记规格提交分别是 3106e51a 和 c466333b。

[产品对账](../../scripts/check-stage6-product.mjs)按 5F、Stage 6、CI、Release 分别核出 12/26、246/917、22/66、7/21 例与断言，228 个义务均关联用例。输出 cases、obligations、expansions 分别供逐断言、VOR/X 与适用性复核。当前规格独立运行零条。6,150 条展开只供设计核查。没有把静态复核、具名测试和既有认证记录换算成新增产品证据。

原提交重跑 verify-s66-evidence，11/11 目标、215/215 槽位，三平台两包分别逐字节相等。汇总 SHA-256 为 `cb274220382aa95034932d2ef2bf31bc3bfaa76ccc1d89eb649b36039f1d659b`。scoped 包为 `e4ec1bb5ef719b3c520e0ccd4fbb624ba9cad09b140fa888b8f70af43049442a`，alias 包为 `89952704e701abc934aa5ca018c5392c3bbfa415138668a1473e338c2a8c8d3f`。

### R1 架构复核

[冻结清单](./2026-12-14-stage-5e-freeze.md)逐文件 SHA-256 一致。以下按[目标目录](../target/README.md)文件简称定位，状态针对已检查条款。撤权与普通文件语义按 ADR-0081、0082 取代的条款判断。

| 目标与章节 | ADR | 源码、观察与义务 | 判定 |
| --- | --- | --- | --- |
| behavior 授权真源 | 0061、0067 | src/registry.ts 仍启用旧 Authority，VOR-04、15 | CONFLICT |
| extensions 文件效果 | 0081、0082 | execution 的 file-effects 与路径重验，X03–08 缺跨平台效果 | PARTIAL |
| core 聚合与寿命 | 0060、0067 | productionIdentity 已区分 HostRun，Store 仍按描述散列，VOR-04 | PARTIAL |
| ports 控制面 | 0057、0062 | createRootAuthorityFacade 的 propose、receipt、submit 仍拒绝，VOR-11 | PARTIAL |
| storage 数据边界 | 0061、0071 | startAuthorityHost 的 SQLite、IPC 有专项验证，生产端未调用，VOR-12、14、21 | MISSING |
| operations 文件意图 | 0068、0081 | authority/owner.ts 重验已补，未贯穿全部 Host，VOR-01 | PARTIAL |
| execution 控制权 | 0076、0083 | execution/runtime 与进程入口需验证在途与退役，X01、09–13 | PARTIAL |
| operation-capabilities 入口 | 0072、0079 | native、enhanced 缺完整权限和拒绝矩阵，VOR-05、23 | PARTIAL |
| activation 冷启 | 0058、0083 | distribution/launcher 有冷启逻辑，VOR-20 未复核 | IMPLEMENTED BUT UNVERIFIED |
| lifecycle 分离状态 | 0065、0070 | createProductionRuntime 固定 native，VOR-22、24 | PARTIAL |
| integration 装配 | 0057、0066 | createManagedHost 接入兼容门面，缺 Owner/Follower 调用链，VOR-02、03 | CONFLICT |
| features Workspace | 0057、0069 | createFeatureComposition 业务桥接，VOR-16、17 缺实际远端 | PARTIAL |
| hosts 运行身份 | 0063、0074 | 管理组合固定 web，VOR-08、09、10 缺真实交互闭环 | PARTIAL |
| distribution 消费面 | 0064、0073 | 双包来源检查拒绝未提交工作树，VOR-13、19 | BLOCKED |
| capabilities Schema | 0075 | 能力检查缺候选绑定证据，VOR-25 | BLOCKED |

独立检查构建图及两包 JS 均发现 openAuthorityStorage 与 createRootAuthorityFacade。Host metafile 中 registry.ts 有渲染代码，SQLite store 有可达代码，但 Owner、Follower 和 IPC transport 未出现在可达渲染模块中。[既有兼容路径](./2026-12-22-stage-6-distribution-certification-production-entry-convergence.md)不能证明 SQLite 真源已接通。[存储目标](../target/architecture/storage-v1.md)要求受控安装、旧域同锁、明确 Profile 认领、摘要和 sealed。缺少旧写入方隔离证明时不可擅自切换或双写。

### R3、R5、R6、R9 追踪和安全修复

- 历史映射 1,218 条中 resolved 330、unresolved 774、not-applicable 114，另有新增 29。e4a9bbe5 后外平台拒绝与 Windows 本机实现分离，保留拆出的 POSIX 权限及符号链接测试。运行引用从 250 到 251，静态回查 137 条共享关联及 33 项运行义务。追踪自测 35 项、IPC 专项 13 项通过。未将未解析记录消项。
- [工作区回归](../../tests/integration/authority-workspace.spec.ts)覆盖真实 SQLite、严格 peer、Enhanced 文件效果、A 降权后 B 仍能写与重定向。首次沙箱端点失败，沙箱外四处会话竞态先红，修复后五文件 75 通过、1 跳过。Host 和投影仍含测试输入，VOR-04 保留未签认。
- [实例回归](../../tests/integration/production-identity.spec.ts)补 HostRun、连接与 Session epoch，创建失败、销毁重建、同 ID 和排队旧引用先红后绿。业务消费者随之改用活对象代次。以上没有补齐 X01–13 的首拒、内核效果与并发历史。

回归运行 2026-12-25T11-55-28-363Z-30964 共 4,892 项通过、450 项跳过。251 条引用在对应文件和末级测试名精确命中，137 条共享关联有同名通过项。330 条已解析映射中 327 条命中通过项；CORE-052 的 ext4、CORE-053 的 NTFS、PLAT-017 的 WSL 分支仅跳过。不得以此替代对断言语义和实际平台的验证。

### R7、R8、R10、R11 运行记录

- live 默认跳过 80 项。隔离专项首次 2 过 1 失败，解除本机 IPC 限制后 3 项连接前拒绝均通过。34 项需隔离 SSH 或 Broker，43 项需 Windows/WSL。独立 OpenSSH 回环 3 项另计。修复跨进程误杀、异常目录误判为空及清理归属。未验收真实远端故障路径。
- manual 的 LIFE-013、HOST-011 至 014、020、021 均无新独立结论。Linux Desktop 不在 rc.5 认证范围。四域最终复审未启动。[S6-6 限定签认](./2026-12-25-stage-6-distribution-certification-closure.md)没有将 ACC-HOST-012 的人工义务转为通过。HOST-025 仅适用 alpha.4，HOST-019 包含两版。需按产品验收和认证各自范围确认阶段适用性，未启动额外认证。
- [TUI 驱动](../../scripts/lib/certification-drivers/tui.mjs)原来只检查正向摘要前缀。现核对正式 npm 完整性并提交替代输入。本机实际预检拒绝裸 DSH、插件包、同名变更包、错误摘要和错误来源。未证明三平台真实启动、重开与无签证。PLAT-017、HOST-001、019 仍需按业务断言独立观察。
- 两个 require-yield 警告由共享 parkedWatch 消除。动态和静态重复引用已统一。手动测量警告针对跨环境基线、Skills 测量、发行渠道及发行说明，分别依赖专用环境、手动采样和发行输入，保留原资源检查。execution 共享模块已在 core-auth 分母，Windows 专属模块仍参加全局统计。
- smoke 首次及重试均在 Web bash 的 Git diff 失败。继承的 Git 配置计数与过滤后的键值不一致。仅本地旅程去掉继承的配置元组，compose 58、behavior 141、journey 98 全过。分期退出 S6-6 共享 3、运行义务 5、测试 8 通过。

### 工作树诊断与失败历史

使用 3106e51a 的 scoped 包和修改后的驱动进行本机诊断。两者身份不同，只用于定位故障。

- Web 首次安装身份与内容通过，未取得主根。换短目录、再传入相同版本 CLI 后，未授权、空会话和伪造主根均返回 HTTP 405。注入 storePath 和 effectiveCwd 时未取得拒绝码。快照前后一致不能证明请求到达解码器。现行 src/command.ts 的 panel/bad-request 与 HOST-001 指定的 invalid-arguments 或 session-stale 不同，保留合同冲突，不改公开错误码。
- TUI 首轮启动、帮助、退出与重开完成，组合和准入失败。改用完整报告匹配只读根，禁止将回显、两次缺行或来源探针计为业务拒绝。
- 验收设施测试 105 项通过，包括同组合的冲突裁决、未决重试及多跳重试。覆盖率首轮因任务登记缺失失败，修复登记后的一轮运行中新增 TUI 反例先于驱动更新加载，4,892 通过、450 跳过、1 失败。许可清单按生成器更新 WSL 文件名，未改许可策略。

### 复验和裁决

- 工程链 20261225121918-74852 完成文档至 pack 共 18 步。build:artifacts 对未提交工作树返回 1。两份未认证的诊断包对应构建键 37b740b0a35f，归一化 557 项，清单的 isolation.ok 为真。正式 parity、production isolation、双包行为、生命周期和能力签证仍无有效结果。
- 更新 Web 拒绝检查后的覆盖率运行 2026-12-25T12-30-07-710Z-67075 四组通过，4,894 通过、450 跳过。行 80.11%、语句 75.25%、函数 80.24%、分支 69.99%。428 文件中必计 421、排除 7，15 个零命中含 12 个零语句文件及 Windows IPC、native-win32、wsl-bridge-entry。251 条运行引用全部命中，未改变 774 项 unresolved。浏览器另跑 5 项通过。lint、typecheck、docs 和 agents 复验通过。
- Host 目录置于工程下时，五个直接依赖均为精确 rc.5，解析链仍能命中开发树的 dsh-lsp 和 dsh-lsp-stdio alpha.4。实际启动报混装。移到仓库外后，诊断包的真实 Web 主根、401、未知会话和空态检查通过。四项拒绝均为 panel/bad-request，注入 storePath 和 effectiveCwd 时未返回根行，两次快照各自相同。**ALIGN-R-HOST-001** 由[现行错误 envelope](../reference/protocols-and-interfaces.md)与[冻结用例](../../scripts/acceptance/cases/5f-d-host.json)的区别触发。未替维护者改码或判定等价。跨端点解码和完整授权副作用仍缺证。
- 仓库外精确 Host 的 Native/Seatbelt 复跑中，未认证工作树 scoped 包与 3106e51a scoped 包各自通过 HOST-023 驱动的 19 项检查，添加后列表观察到只读根，启动、退出、重开及替代输入检查通过。相同两包各自的 Web HOST-001 驱动通过 13 项、失败 4 项。诊断摘要不包含成对完整 PTY transcript 或独立签认，未计为正式运行。混装运行与修正后的运行分别保留。
- [整体检查](../../scripts/check-stage6-product.mjs)返回 1，BLOCKED。部分归档中的 product.json 保存 287 例及设计展开，verification.json 列出 VOR、X 的逐断言索引和 7 项手工责任。VOR-13、19 的 CI 关联未验，Release 关联保留。coverage.json、test-trace.json、local-pair.json 与各 Host 诊断记录按自身运行身份解读。wrapper 退出码仅说明诊断脚本结束，以每份 JSON 的 status 判断实际结果。

### ALIGN-R-HOST-001 冻结要求复验

维护者随后指示完全按冻结要求执行。上述旧响应保留为整改前记录。[生产分派](../../src/command.ts)对 list 的空会话字符串与授权来源注入在查询会话前返回 invalid-arguments。[公开协议](../reference/protocols-and-interfaces.md)与 Web、Desktop 驱动同步。没有修改已接受 ADR 或冻结用例。

- [命令回归](../../tests/command.spec.ts)、合同及两个驱动测试文件共 136 通过、2 跳过。lint、类型与许可检查通过。正式构建仍因未提交来源拒绝。
- 新 scoped 诊断包 SHA-256 为 `ebfbb550fbb575b167eee0b15fd2affd2ace41f87f8368420bf65d24c2be9520`，Web 驱动 SHA-256 为 `93ba25c3e1f5ebb92095a6331c2d3a0d8176cf5d033d435ce968de3da88ac817`。在仓库外 rc.5、macOS、Native、Seatbelt 运行，记录 `.engineering/s6r/web-1798203285962.json`。17 项驱动检查全部通过，四类请求都返回 invalid-arguments。storePath 与 effectiveCwd 两项响应均无根数据，快照前后各自相同。
- 错误码裁决已落实。未在这份新包上重跑 Desktop、TUI、全量覆盖率和同提交 CI。命令与面板同一视图、跨端点错误呈现、marker 与 grant 的独立观察及完整复核仍未结清。下一批任务见[整改计划](../plans/active/2026-12-25-stage-6-remediation.md)。

### 续作实测与四域复核

本轮记录位于本地 `.engineering/s6r/round9/`。工作树基于 c466333b，诊断构建键 `85b15ed8bd7d`。四域由不同代理做只读复核，以下是复核发现与开发者复验。没有外部独立接受或维护者签字。

- A 存储。修复高水位 9 → 10 的字符串比较、恢复前落后一任被递增掩盖、已有绑定时空库重建以及直接封存沿用旧隔离证明的问题。真实 SQLite 覆盖原始来源抢占、旧副本重放、计划重放、空文件替换和封存前后 Owner 读取。见[迁移](../../tests/integration/migration.spec.ts)及[恢复](../../tests/integration/sqlite-recovery.spec.ts)。
- B 执行。退役 Runtime 不能再使用新代会话；操作帧查询区分创建者。排队调用与首次作用域领取分别验证调用编号和完整请求。[会话](../../tests/integration/production-identity.spec.ts)与[执行](../../tests/contracts/execution-runtime.spec.ts)回归通过。未证明所有已进入操作的退出和远端撤权。
- C Host。命令拒绝缺失或相对原始主根，保留帮助与独立 Profile 维护。Web 拒绝校验增加 HTTP、响应类型、请求编号、错误字段及 marker 检查。仓库外五包均为 rc.5，两个 LSP 未解析。scoped 包 SHA-256 为 `132495a856f3f690d791320e30dc36ec82b91608148b6ef4673e23168195c171`。Web 17/17、TUI 19/19 诊断通过。未补齐同视图、跨端点本地化、独立授权副作用、计划取消及完整成对 PTY 记录。Desktop 未运行。
- D 验收。已收紧入口图、裁决状态、身份空白及排除轴。按 246 例抽取 333 个用例与目标关联，含两项冻结排除，均可表示。合成移交按 8 片恢复 464 行、928 条断言、15,192,740 字节。9 片共 522 行触发 16 MiB 限制，未发布目录。该测试使用隔离夹具和 pending 记录，没有验证所有业务组合。历史 HOST-022 的 34 行、102 条命令输出与三平台原始记录复核一致，仍属旧候选。

### 续作工程结果与阻塞

首次分组运行 2026-12-25T14-11-06-566Z-87315 期间仍有代码变动，出现滚动位置、构建复用超时及排队调用编号三项失败。覆盖率运行 2026-12-25T14-20-59-378Z-75532 及本地总链内的第二轮普通测试 2026-12-25T14-32-40-310Z-14317 均复验通过。覆盖率运行 4,904 通过、450 跳过。按门禁表四舍五入，行 80.14%、语句 75.27%、函数 80.27%、分支 70.02%。421 文件中 15 个零命中，三个有语句的文件仍为 Windows IPC、native-win32 和 WSL bridge 入口。251 条运行引用和 137 条共享关联命中，774 项未解析及三个外平台跳过不变。

- 浏览器 5 项，smoke 58、141、98 项，验收自测 107 项通过。类型和构建首次遇进程清理 EPERM，重试通过。非联网前置拒绝 3 项通过，另 77 项 live 和 7 项 manual 无本轮结论。
- verify:all 运行 20261225142938-16075 前 18 步通过，build:artifacts 以未提交来源拒绝。日志外层脚本在修改过滤规则后收尾报错，保留子命令阶段摘要与失败。两诊断包各有相同的 Registry 与 runtime 分块。按 registry 单入口复算，Owner、Follower、IPC transport、SQLite Store、bootstrap 均未在可达图中找到。后两者在其他入口有渲染字节，不能证明生产调用。
- [整体核对](../../scripts/check-stage6-product.mjs)退出 1。活动登记为零，Stage 6 的 246 例为 NOT_RUN。现有兼容门面依然固定 Web/Native，旧 JSON 写入方未退役，未实现受控同锁迁移与生产唯一真源。跨平台及人工复核、完整 CI 移交重算、正式候选与同提交 gate 仍缺。维持 BLOCKED。

### 受控安装与附着复验

维护者授权提交与推送后，首批开发提交 24cfec3b3537d76346d7e499eb1eceef22be5c4c 与上轮 1,666 项文件摘要一致。双包构建和隔离检查通过，归一化比较摘要为 `78b67f5e6c37453692643293b4c7fa1b1aacf618e79b4f925283064671fe7b34`。此提交的包和本轮 Web 驱动在仓库外 rc.5、macOS Seatbelt、Native 下依次通过 18、22 项检查。真实命令与面板比较主根、首行序号、路径、权限与 Skills。登记只读根后重放四类来源伪造，核对 RPC、响应、存储快照和复读。统一内部 RootsView、全端点本地化、进程及授权副作用的完整观察仍未完成。

后续工作树按[存储架构](../architecture/authority-storage.md)拆分新装与附着。初次集成测试错误读取事务属性，25 项失败，改用持租约的 Store.info 后复验 89 项通过、1 项跳过。独立只读复核指出的高水位丢失、空索引、代次先后顺序、异构健康摘要、答复丢失、空认领、跨 Profile 复用和旧门面退役均补充拒绝或恢复测试。最终一组 12 个文件 203 项通过、2 项跳过。复现入口：

- `pnpm exec vitest run tests/registry-lease.spec.ts tests/integration/authority-workspace.spec.ts tests/integration/migration.spec.ts tests/integration/production-identity.spec.ts`。隔离介质使用真实内核锁、SQLite、APFS Profile 和 Cordis。测试安装控制面提供停写证明，未证明正式安装器排除旧写入方。
- `pnpm acceptance:test` 107 项通过。`pnpm acceptance:stage-exit --stage S6-6` 分期通过。当前记录为 0，矩阵展开 6,150 条，产品状态仍为 NOT_RUN。四域关闭签认、原生跨平台与人工责任没有转签。
- [生产交接](../architecture/distribution-production-wiring.md)仍为 PARTIAL。受控分支依赖夹具显式提供启动事实，尚无已安装 Host 的正式入口。旧兼容分支仍写 JSON。缺少生产迁移确认与退役、完整 Host 登记、工具执行投影和业务门面收敛。不可依据构建图变化关闭 R1。

### 严格进程复验和首轮失败

7a7c1f7c45fff2ed8d3338648cd27dab11304fa0 的 Host 构建图五个必需模块可达。实际产物缺少启动交接写入方。独立 D 域复核指出，图摘要不能证明进程调用，同提交 CI 也没有完成三平台产品移交。整体核对仍为 BLOCKED。verify:all 首轮因生成许可证中一个分块名过期退出。重新生成后许可证检查通过，依赖未变。覆盖率首轮有 6 项认证夹具因临时卷 ENOSPC 失败，单文件 16 项复跑通过。将本任务的临时 Host 迁至另一卷的仓库外目录，复核五个 Host 包均只解析本地 rc.5，两个 LSP 包均未解析。

严格双进程诊断发现 Follower 将完整 Origin 发给只收 OriginRef 的解绑操作。在发送端投影后，首次连接前准备本地候选的回归失败。缩小拒绝范围到已围栏或销毁状态后，合同和集成共 60 项通过。复建私有包再启两进程，严格 IPC 实测 Owner 与 Follower 同为第 1 代，接管为第 2 代，三次解绑后均报 session-stale。Identity 和 Registry 的 DB、WAL、SHM 六文件均为 0600、单链接。本次为提交后工作树诊断，观察运行中权限不追认创建瞬间保护，不代替真实安装或跨平台验证。

开发提交 22c92afe 的普通测试通过 4,916 项、跳过 450 项。打包前检查通过，双包构建在生产隔离处失败。后续整改合并原生加载路径，区分协议中的执行环境与进程环境，未扩大隔离许可。产品对账新增构建图摘要重算和当前双包来源复验。普通安装仍缺少向 Registry 传递受控启动信息的生产调用，不能以构建图替代运行证明。

### 双包复验与受控管理读取

开发提交 2c1636c032c6c9882266f5c2a14b483b04b5ba12 的两包各 556 项，隔离及来源检查通过。仓库外 rc.5 诊断为 Web 22 项、TUI 19 项通过，未转签。严格独立进程复验 Owner 与 Follower 同代、解绑拒绝及下一代接管。两包均未包含启动交接、安装建库和旧域锁定的调用，普通安装仍未接入。

维护者随后授权新增仅供 Host 的同版本只读管理投影及必要私有协议修订。变更范围见[存储架构](../architecture/authority-storage.md)。公开合同不变。此授权不涵盖执行准入、旧写入方排除证明或产品签认。

受控工作树测试经 Registry 实际建库、旧锁竞争、缺证拒绝、导入前后读取、交互批准、回执复查及关停后重开核对 sealed。另以监督器真实派生两个先后启动的 Native 子进程，Registry 首次和再次附着分别观察到 Owner 代次 1 与 2，未生成旧 JSON 或旧锁。入口和停写证明由隔离测试装配提供，普通消费包未获全链证明。

### 双包继承入口与复审整改

e96f26cc 的私有 launcher 未被声明入口引用，生产隔离拒绝。72176caa 改由 Registry 直接调用私有入口，双包各核对 560 项，隔离通过。仓库外 rc.5 中两包各观察首启、并发子进程和重开，命令与面板空态均通过。原驱动直接提供启动计划，用真实会话和注册回调，不证明普通安装或完整用户交互。

B、C、D 分域只读复审指出发布前证明失效、游标缺失、解绑失败、显示误报、继承路径及 CI 汇总问题。后续补充发布前校验、旧锁、迁移游标连续性、解绑失败回收和不可写显示。受管执行投影、Ready、普通安装、完整认证与独立签认仍未获证。

### 发布后隔离与迁移连续性

d7013488 的两包在仓库外分别观察到并发同代、重开到第 2 代和监督器继承到第 3 代。最后一次刻意在 Ready 前停止。读请求前后授权、回执、HostRun 和迁移行数一致。独立复查发现发布后停写证明失效仍可能留下活动绑定，且迁移摘要替换与 Profile 变更后的连续性验证不足。

后续工作树在安装返回前复核证明，观察失效时按完整绑定条件退役。迁移操作绑定源、证据、状态、计数与隔离摘要，改名和重新绑定保留该摘要。空列表和超限提示区分只读管理与可执行授权。未证明进程崩溃与索引写入失败同时发生时的恢复，仍保留阻塞。

### 受管连接与 Ready

0ccd4e9a 的双包各在第 3 代进入实际运行时，Owner 读取成功，生命周期却因旧 Registry 关闭而报 authority-unavailable。直接替换为上游 Provider 时缺少品牌，Registry 未挂载。保留两类失败原件。后续分开检查受管连接与强制能力。无认证上下文时不具备 Ready 条件。测试中的能力变更只验证状态机，不能作为正式能力证据。

## 限制与未验证项

本记录为工作树中间复核。R12 尚无正式同提交 CI、独立组合签认或维护者裁决。现有移交实现尚未证明完整分母规模的流式合并能力。当前不能证明全部目标、业务、平台、25 VOR 和 13 个入口闭环。
