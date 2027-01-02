---
schema: 1
id: dev-stage-6-external
type: development
status: current
lang: zh
date: 2027-01-02
---

# Stage 6 外部实证清单

## 用途与前提

用清单安排现场测试与人工观察，或核对一次运行中哪些声明已报告、跳过或缺失。

`product.live` 与 `product.manual` 分别投影[逐例选择表](../../scripts/stage6-trace/product.json)的组合、附证、前提、现场操作与逐断言原件要求。先由独立管理方核实[隔离安装和旧写入方持续排除](../architecture/managed-installation.md)，再由操作员在实际 Host 操作，独立观察人记录输入、结果、退出和恢复。每个必需组合分别按[独立运行证据](../reference/stage-6-engineering-foundation.md#独立运行证据)留存 JSONL、封套和观察摘要，其他组合保留适用性依据。清单不产生登记、认证或签认。

[V/Z/M 执行入口](../../scripts/stage6-external.mjs)从冻结输入投影 246 例 917 断言、228 项义务、12 项 live、7 项 manual 及既有 runtime 声明。V 为集成预验与运行证据登记，Z 为同候选 CI、认证与产品对账，M 为真实环境与人工观察；三者零用例不等于通过，状态仍由实际执行与独立复核决定。真实环境前置包括隔离 SSH/Broker 部署与账户、Windows B 系统 OpenSSH、C 独占 Ubuntu 与获准销毁的 Debian WSL2、私有 sshd 描述符、三平台真实 Host、专用配置及独立人员。未获授权不得派发 CI、执行 live 套件、连接外部环境或进行人工签认。

## 操作流程

在已安装依赖的检出中执行 `node scripts/collect-stage6-external.mjs`。该[采集驱动](../../scripts/collect-stage6-external.mjs)只报告环境变量名是否存在，隔离环境后用 Vitest 的 collect 展开 runtime 标题，不运行测试、读取现场描述符或启动后端。`runtime` 按相对文件和完整标题生成 ID，列出前置输入、定位行与观察项。SSH、Broker、Windows OpenSSH、私有 sshd、Helper 安装、切换与 WSL2 分开排期。三项 Debian 终止操作另需获准销毁的独占发行版。准备步骤计入声明数，不证明后续业务已运行。

执行 `node scripts/stage6-external.mjs m --report <单次 Vitest JSON 文件>`（等价于 `m --collect --report <同一文件>`）可在原检出中按文件和标题定位该次状态。每次只读一份原件，输出摘要、文件状态 `files`、套件计数 `suiteCounts`、断言计数、逐 ID 状态及未报项。含失败断言的文件必须失败。文件也可能因装载或钩子单独失败，此时保留套件失败和已有断言，未报 ID 仍列入 `missing`。

执行 `node scripts/stage6-external.mjs [plan|check|v [--run-local]|z [--check]|m [--collect] [--report <文件>]] [--ledger <文件>]`。默认 `plan` 和 `check` 只读；`v --run-local` 顺序运行 acceptance:check、acceptance:matrix、acceptance:migration、acceptance:evidence check、acceptance:test 与两个外部专测，不写登记、不启动外部服务；正式证据须获授权后由 `v` 列出的 record、export、import 入口登记。`z --check` 输出提交、树、干净状态与冻结规格摘要，`--require-clean` 在脏树时非零；其 CI 派发与认证车道须另行授权。`m --collect` 委派采集驱动并转发输出；`m --report <文件>` 与 `m --collect --report <同一文件>` 等价，只读单次 Vitest JSON；`m --collect` 只报告环境变量名是否存在，不读取描述符或启动后端。

任何模式传入 `--ledger` 都先核对真实 17 包标识集合、分区合计 246 例 917 断言且各包断言数等于冻结登记，不修改冻结输入；缺失文件、坏账本或对账不符时在启动采集或其他动作前非零退出。该核对只证明包标识、用例分区与断言分母，不代表逐断言实证、独立观察、认证或签认，也不能证明历史责任归属。

## 检查与预期结果

Vitest 4.1.12 把文件本身和嵌套套件都计入总数。每个文件先计一个根，再按该文件内各断言的 `ancestorTitles` 逐层统计不同的非空路径前缀。同一路径只计一次，跨文件分别统计。报告总数不得低于此下限。空套件、同名套件等可能无法从断言中区分，实际总数可以更高。

命令成功表示清单已生成。非空报告的 `runnerSuccess` 在套件和断言均无失败时才为真，全跳过也可能为真。状态未知、条目重复、计数或成功标记矛盾时停止，保留原件另查。报告、描述符和诊断留在独立受控环境，禁止归档秘密或本机绝对路径。运行专测用 `node --test tests/collect-stage6-external.test.mjs tests/stage6-external.test.mjs`；前者核对 80 项 runtime、12 项 live 与 7 项 manual 清单及报告计数，后者核对 246/917、228 义务、11/215、19/559、V/Z/M 入口、真实 17 包标识集合与对账拒绝、m 采集前缺文件/坏账本非零退出、m --report 单独语法，并声明分母核对不代表逐断言实证且不能证明历史责任归属。

[中途断连用例](../../tests/remote-faults.live.e2e.ts)在用例体内捕获失败时输出[本地诊断](../../tests/support/relay-fault-evidence.ts)。以随机运行 ID、Node、平台、架构和测试与观察器的磁盘源码 SHA-256 核对现场记录，另核对提交与制品身份。两端共用同一传输预算，种子大小和用例时限单列。步骤入口、回调到达、注入完成和复制返回或拒绝的毫秒数相对同一单调时钟起点，相邻差值包含本地等待。仅保留枚举内的状态和错误码，缺失或未识别值记为 `null`。复制结果的阶段与回调分列，返回字节数不代表线上流量。`interrupted=false` 只说明未记录注入完成，不能推断吞吐。外层超时或进程退出可能没有诊断。用 `vitest run tests/relay-fault-evidence.spec.ts` 离线核对合成失败与脱敏，不能替代现场实证。

## 失败处理

缺少真实环境、授权、独立人员或原件时保持 `BLOCKED`/`NOT_RUN`。不得以本地门禁、模拟、环境变量名或运行器退出码替代实证；`plan`、`check` 失败时核对冻结输入漂移与参数，不改冻结登记来修复。传入 `--ledger` 的 `m --collect` 或 `m --report` 在账本缺失、损坏或对账失败时不得启动采集。
