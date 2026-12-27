---
schema: 1
id: dev-stage-6-remediation-ci
type: development
status: current
lang: zh
date: 2026-12-27
---

# Stage 6-R 临时开发检查

## 用途与前提

在 `develop` 迭代时，按改动范围选择检查。推送前核对末次提交消息和工作流的路径过滤条件。临时结果仅用于开发复核，完整验收仍需同提交的[正式 CI](../../.github/workflows/ci.yml)。在建立候选前，同步撤下临时工作流、本页及相关索引引用。

## 操作流程

### 专项回归

Stage 6-R 迭代可用[临时开发工作流](../../.github/workflows/s6r-dev.yml)。在 develop 推送的最后一条提交消息中写入 `[s6r-test]`，或在 Actions 已列出该工作流时选 develop 手动触发。七个独立作业并行验证 Authority、迁移、Linux 与 macOS 受管启动、Windows 原生 Authority 与受管启动、管理界面和驱动。管理作业要求两个面板套件中的四个迟到回执场景和一个仅移除 SSH 登记的场景各通过一次。Linux 的独立 ext4 卷、macOS 和 `windows-2025` 均运行 [Owner 登记回归](../../tests/integration/authority-owner.spec.ts)，核对同代幸存域与接管后的重新登记。该项跳过、重复或未通过均阻断作业。

上述三个系统还启用严格的本机对端校验，要求[三进程撤权与接管](../../tests/e2e/authority-process.e2e.ts)恰好通过一次。观察顺序可在作业日志按 `authority-recovery` 定位。三平台同时验证[独立子进程及默认严格策略](../../tests/integration/ipc-peer-auth.spec.ts)。各系统的[受管启动测试](../../tests/integration/lifecycle-activation.integration.spec.ts)须分别执行九个共享 Owner 变体，覆盖正常、故障和管理交接。每个指定项均须恰好通过一次。各作业复用 CI 的 rc.5 安装流程，单 worker 执行。漏跑文件、文件无通过项或测试失败均令作业失败。每个作业只归档 `focused.json` 中的提交、树、运行编号与尝试次数、环境、相对文件名、计数及指定回归的结果。Linux 驱动与 Windows 原生作业另核对退出码、子进程退出和测量回收。

Linux 迁移作业、macOS 和 Windows 原生作业逐项核对[安装与中断恢复](../../tests/integration/installation-recovery.integration.spec.ts)的八个场景，每项均须恰好通过一次。夹具使用真实旧锁、登记服务和 SQLite，并模拟批准端口。结果只说明这些边界下的拒绝与续办行为，不能证明生产部署已经获批或旧写入方永久停写。

### 双包检查

更改制品工作流、清单读取、分片复算或产品对账时，在 develop 的推送消息加上 `[s6r-media]` 可运行[临时双包检查](../../.github/workflows/s6r-media.yml)。该检查沿用开发 pin。在 Linux 干净构建一次，三个系统各自复算同一对归档、构建来源和真实运行环境，检查隔离、声明和实际安装消费。每次尝试分别保存构建记录与分步结果。缺失或失败的步骤不计通过。此作业不写入正式认证登记，候选前与临时开发工作流一起撤下。

### 工程门禁和环境清单

改动工程脚本、工程测试、客户端或两个面板套件时，可在 develop 推送消息中选择[临时工程检查](../../.github/workflows/s6r-engineering.yml)。`[s6r-baseline]` 使用开发 pin 复测资源治理、进程回收、能力六关、Skills 和八个隔离的 G0 配置。能力专项逐项要求通过，另存数量和测试标题清单的摘要。Linux 必须执行进程归属、命名空间、启动时刻、记录完整性和退出清理的指定回归。基线和 Linux 驱动作业都单独核对进程退出与状态读取同时发生时的处理，缺少独立退出事实、同号进程仍在或读取权限不明时均不得认定清理完成。`[s6r-ubuntu]` 独立复现 Ubuntu 第 1 组，使用 rc.5、Node 24.9.0 与原覆盖率和清理门禁。两项均按运行和尝试号保存摘要、计数及失败进度。配置文件和运行目录不随摘要上传。两项只提供开发验证，正式候选前撤下。

同一临时工作流的 `[s6r-platform]` 选项在三台托管运行器单独记录源码、系统、架构、Node、镜像和卷信息。Linux 另核实夹具盘，macOS 记录卷类型码。Windows 记录实际 Server 版本、系统 OpenSSH 客户端版本和 WSL 组件安装状态，不启动子系统。清单只用于安排后续实测，不能证明 WSL2、远端连接、内核隔离或任何认证用例已运行。

同一临时工作流的 `[s6r-remote]` 在独立的 `windows-2025` 托管运行器执行[远端环境清单](../../scripts/ci/s6r/remote-preflight.mjs)。只读取系统 OpenSSH 客户端、WSL 版本和默认配置、按版本统计的发行版数量及夹具工具的文件状态。工具非零退出记录为 `FAILED`，缺失记 `NOT_RUN`，采集错误使作业失败。清单完成只代表完成查询。未启动发行版、SSH 连接或 Broker，不能据此推断 B/C 后端可用。只有本次执行独占写入后才上传清单。已写入但采集不完整的记录随失败作业保留。

## 检查与预期结果

按提交、工作流、运行编号和尝试次数查找作业与归档。先核对实际运行的系统、版本和源码树，再逐项检查必需测试的结果。对照[验证门禁](./verification-gates.md)判定哪些检查仍须在完整 CI 重跑。

## 失败处理

缺失、跳过、取消或失败的必需项均保留原始状态。重试时另存运行编号和尝试次数，不合并不同尝试的结果。先按作业和步骤定位首个失败，再复跑相应检查。
