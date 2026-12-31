---
schema: 1
id: dev-stage-6-external
type: development
status: current
lang: zh
date: 2026-12-30
---

# Stage 6 外部实证清单

## 用途与前提

用清单安排现场测试与人工观察，或核对一次运行中哪些声明已报告、跳过或缺失。

`product.live` 与 `product.manual` 分别投影[逐例选择表](../../scripts/stage6-trace/product.json)的组合、附证、前提、现场操作与逐断言原件要求。先由独立管理方核实[隔离安装和旧写入方持续排除](../architecture/managed-installation.md)，再由操作员在实际 Host 操作，独立观察人记录输入、结果、退出和恢复。每个必需组合分别按[独立运行证据](../reference/stage-6-engineering-foundation.md#独立运行证据)留存 JSONL、封套和观察摘要，其他组合保留适用性依据。清单不产生登记、认证或签认。

## 操作流程

在已安装依赖的检出中执行 `node scripts/collect-stage6-external.mjs`。该[采集驱动](../../scripts/collect-stage6-external.mjs)只报告环境变量名是否存在，隔离环境后用 Vitest 的 collect 展开 runtime 标题，不运行测试、读取现场描述符或启动后端。`runtime` 按相对文件和完整标题生成 ID，列出前置输入、定位行与观察项。SSH、Broker、Windows OpenSSH、私有 sshd、Helper 安装、切换与 WSL2 分开排期。三项 Debian 终止操作另需获准销毁的独占发行版。准备步骤计入声明数，不证明后续业务已运行。

传入 `--report <单次 Vitest JSON 文件>` 可在原检出中按文件和标题定位该次状态。每次只读一份原件，输出摘要、文件状态 `files`、套件计数 `suiteCounts`、断言计数、逐 ID 状态及未报项。含失败断言的文件必须失败。文件也可能因装载或钩子单独失败，此时保留套件失败和已有断言，未报 ID 仍列入 `missing`。

## 检查与预期结果

Vitest 4.1.12 把文件本身和嵌套套件都计入总数。每个文件先计一个根，再按该文件内各断言的 `ancestorTitles` 逐层统计不同的非空路径前缀。同一路径只计一次，跨文件分别统计。报告总数不得低于此下限。空套件、同名套件等可能无法从断言中区分，实际总数可以更高。

命令成功表示清单已生成。非空报告的 `runnerSuccess` 在套件和断言均无失败时才为真，全跳过也可能为真。状态未知、条目重复、计数或成功标记矛盾时停止，保留原件另查。报告、描述符和诊断留在独立受控环境，禁止归档秘密或本机绝对路径。运行[专测](../../tests/collect-stage6-external.test.mjs)用 `node --test tests/collect-stage6-external.test.mjs`。

[中途断连用例](../../tests/remote-faults.live.e2e.ts)在用例体内捕获失败时输出[本地诊断](../../tests/support/relay-fault-evidence.ts)。以随机运行 ID、Node、平台、架构和测试与观察器的磁盘源码 SHA-256 核对现场记录，另核对提交与制品身份。两端共用同一传输预算，种子大小和用例时限单列。步骤入口、回调到达、注入完成和复制返回或拒绝的毫秒数相对同一单调时钟起点，相邻差值包含本地等待。仅保留枚举内的状态和错误码，缺失或未识别值记为 `null`。复制结果的阶段与回调分列，返回字节数不代表线上流量。`interrupted=false` 只说明未记录注入完成，不能推断吞吐。外层超时或进程退出可能没有诊断。用 `vitest run tests/relay-fault-evidence.spec.ts` 离线核对合成失败与脱敏，不能替代现场实证。
