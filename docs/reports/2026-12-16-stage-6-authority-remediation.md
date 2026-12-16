---
schema: 1
id: report-2026-12-16-stage-6-authority-remediation
type: report
status: recorded
lang: zh
date: 2026-12-16
baseline: 23ce6d052a129e91331fdae4556178b4be1639b1
result: blocked
---

# S6-2 整改交接与剩余门禁

## 范围与结论

继续使用 `feat/refactor-authority-storage`。维护者接受[原候选报告](./2026-12-16-stage-6-authority-storage-acceptance.md)对应的主体实现与 [CI 49754986799](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/49754986799)。本轮扩展跨进程验证的提交为 `31776c39da461947c8639e9f0691f74f0bd7738e`，此后交接提交包含工程任务登记、原生路径夹具调整和文档。上述提交均未获最终阶段验收。

**S6-2 保持开放，S6-3 暂不就绪。** 未改动生产运行入口、上游包、冻结目标或 Accepted Baseline，未合并、发布或推进已接受阶段。DSH 重构基线保持 0.2.2-rc.5。保留 15 份冻结目标、287 条用例、228 项义务、19 个认证目标和原覆盖率门槛。没有申请 ALIGN。

## 验证环境

本地为 Darwin arm64、Node 24.22.3。平台任务运行于 GitHub Actions 的 Ubuntu、macOS、Windows 托管机。运行时依赖、卷能力与重构基线分别记录。单个环境通过只适用于该次观察。平台限制见[架构说明](../architecture/authority-storage.md)，验证口径见[门禁说明](../development/verification-gates.md)。

## 结果与证据

| 工作项 | 本轮进展 | 交接检查点 |
| --- | --- | --- |
| R01/R02 | `faeac6ab`、`f09c7a86`、`440f7041`、`8440a3fb` 接入 Windows 介质、Lease、命名管道、NTFS 身份及 Linux ext4 取证。Windows 子进程预加载改为文件 URL。 | [49781245375](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/49781245375) 的 Windows 任务通过。Ubuntu 目标卷 UUID 重复，按合同拒绝。后续专用任务新建独立 ext4 卷，不放宽重复判定。 |
| R03 | `89e6e109` 在 POSIX 受保护布局创建子进程加入目录 fd、mkdirat/openat 与对象核对。Windows 受保护布局从创建期提供 DACL。 | 继续核对独立 Lease、SQLite 建库入口与自动 sidecar 的创建期证明。普通工作区保持 D04 边界。 |
| R04 | `89e6e109` 增加部分缩域封印、部分退役、剩余域隔离、重加版本高水位与准入校验。 | 对照冻结合同复查重启后旧版本拒绝与并发顺序。实际 DSH 执行封闭未接线。 |
| R05 | `89e6e109` 接入迁移封存，`52033f14` 接入受控 Profile 选择、确认重建、接收库消费与回执。真实 SQLite 测试覆盖迁移重开、复制、重绑、目标变更与重复提交。 | 补改名、Index 发布中断、旧绑定退出证明、跨库恢复和反迁移确认审查。不得把接收库事务解释成跨库原子提交。 |
| R06 | 核心授权专项纳入 Owner、admission、plans、queue、restore、references 和平台 Lease。保留 90/88/90/78。 | 初次全量合并的专项行 89.84%、语句 85.40% 未达标，已增补合同测试。复测见下文。 |
| R07 | 显式阶段退出本地 PASS。到期历史映射 96/96，新增 6/6，共享断言 18/18，运行义务 12/12，测试 150/150。下游 448 条仍为 NOT_RUN。 | 独立验收登记 0/287，certification 为 false。平台测试附件仍需按验收协议独立复核。 |
| R08 | 复读原候选的进程监督、子进程回收与 Windows Job Object 实现。新增平台工作流并接入 CI gate。 | Windows shell 路径先分配 Job 再恢复执行。其他路径在根进程已退出时无法仅据返回值证明后代全部回收，需独立观察。最终同提交 CI 尚未建立。 |

[专用运行 49781626939](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/49781626939) 启用严格 Peer、跨进程接管、旧连接拒绝及未绑定 Profile 拒绝。每个平台的附件包含提交、树、运行环境与 Vitest JSON，macOS 另存阶段退出 JSON。按文件和用例名要求正例实际通过。Ubuntu 通过。Windows 五项原生专项通过，但跨进程读写和接管均返回 `identity-unverified: non-canonical Windows path`。交接时将临时根从 realpathSync 改为 realpathSync.native，与平台专项保持一致。该调整是否解决问题仍待新运行确认。若继续失败，比较进入 pin 前的盘符、分隔符、逐段大小写和句柄返回的名称，只记录差异类型，禁止放宽 canonical 比较。

## 限制与未验证项

全量复测发现 `scripts/ci/check-authority-runtime.mjs` 未登记，导致 unit 组的工程治理用例失败。交接提交补录 `ci:authority-runtime`，工程登记检查为 96 项、0 错误、4 条既有警告。原失败用例单独复跑通过。沙箱内重跑整份资源治理测试只通过 12/13，出现退出超时，需在允许进程监督的环境重跑。全量合并诊断按行、语句、函数、分支分别为全局 77.89/72.95/77.83/67.85%，核心授权 92.52/88.68/94.61/84.02%。因 unit 失败，合并器跳过门禁。最终候选必须从干净工作树重跑全量。

## 后续事项

1. 核对最新分支 HEAD 及专用工作流三项附件。优先修复实际失败，保留失败记录，核验 Windows 受限令牌、重解析点、大小写变化、USN 缺失与 Linux 挂载变更、重复 UUID 等边界。对真实能力作正负双向验证。
2. 审查 R03–R05 表中未验证项并补测试。按原安全职责复核分母，执行 `pnpm test:coverage`，检查四组合并与各专项。继续执行 `pnpm lint`、`pnpm typecheck`、`pnpm verify:all`、`pnpm compat:check` 和 `pnpm docs:check`。
3. 执行 `node scripts/check-stage-exit.mjs --stage S6-2 --json`，同时核验独立观察、负向缺失、保留和复现材料。按真实运行登记证据，保留未运行状态，不冒充独立审核者。
4. 全部整改后记录 `git rev-parse HEAD`，推送当前分支并以 `gh workflow run ci.yml --ref feat/refactor-authority-storage` 触发完整 CI。核对 headSha、gate、专项附件与清理结果，形成最终候选补充报告后交维护者决定。不得自行关闭 S6-2 或实施 S6-3。
