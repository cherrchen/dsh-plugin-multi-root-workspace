---
schema: 1
id: report-2026-12-11-engineering-resource-governance
type: report
status: recorded
lang: zh
date: 2026-12-11
baseline: c258c02630b493e187a11e8984d2c4b475925c74
result: pass-with-limitations
---

# 工程资源治理：实施、资源对比与验收

## 范围与结论

本报告记录在 `develop` 的 `c258c02630b493e187a11e8984d2c4b475925c74` 基线上实施的独立工程资源治理。范围仅限构建、声明、测试、覆盖率、打包、制品复用与资源测量；不新增重构 Stage、不改变产品功能、公共接口、安全合同、平台兼容性或验收阈值，不提升版本，也未 commit/push/tag/release。

结论：默认低内存模式落地，构建阶段进程隔离，声明按 `tsc --emitDeclarationOnly → 装配 → packed 类型验证` 执行，测试按资源分组串行，覆盖率按分组采集后合并并只执行一次全局门禁，构建与打包在同一次验证中各执行一次。本机完整验收 `pass`；受平台与测量口径限制标记 `pass-with-limitations`。

## 验证环境

- 主机：macOS arm64（Darwin 24.6.0），8 vCPU，8 GiB 内存。
- Node `24.22.3`；pnpm `11.25.0`；开发 pin DSH `0.2.3-alpha.4`；`compat:check` 四者一致。
- 测量器：`scripts/measure-resources.mjs`，POSIX 每 250 ms 采样整棵进程树；峰值 RSS 是采样值，单进程 RSS 与进程树 RSS 分开记录。
- 基线提交：`c258c02630b493e187a11e8984d2c4b475925c74`；整改前数据在该工作树用同一采样器对旧入口测得。

## 结果与证据

### 实施内容

| 范围 | 结果 |
| --- | --- |
| 统一策略 | `scripts/lib/resource-policy.mjs`：默认 workspace `1`、test workers `2`、heavy `1`、browser `1`、coverage merge/reuse/cleanup 开启；非法环境值直接拒绝 |
| 构建 | `scripts/build.mjs` 串行启动声明、bundle、声明校验三个独立进程；命中摘要时复用；`--fresh`/`DSH_ARTIFACT_REUSE=0` 为干净路径 |
| 声明 | 两个 `tsc --emitDeclarationOnly` 项目各自使用 `tsBuildInfoFile`；装配把相对 `.ts` specifier 改为 `.js`；`verify-declarations` 检查 exports 与源码路径泄漏 |
| 测试 | `scripts/run-tests.mjs` 划分 `unit`/`integration`/`e2e`/`runtime` 与两个浏览器分组；重分组默认串行，进程退出后回收进程组 |
| 覆盖率 | 分组写 `coverage/.raw/<group>/coverage-final.json`；`scripts/merge-coverage.mjs` 按文件累加命中次数，再执行一次全局门禁；缺失分组失败 |
| 制品 | `.engineering/build.json` 与 `.engineering/artifacts/<key>/` 校验输入摘要、平台/架构/Node 线、`lib/` 摘要与 tarball SHA-256 |
| packed 类型 | `scripts/check-packed-types.mjs` 从真实 tarball 解包并让 `tsc` 解析全部 20 个公共 export、288 个声明文件 |
| 测量与入口 | `scripts/verify-all.mjs` 统一完整验证；`scripts/measure-resources.mjs` 记录峰值、墙钟、构建/打包/测试次数、覆盖率与制品大小 |
| 回归测试 | `tests/engineering/engineering-resource-policy.spec.ts` 13 例：策略、分组、合并、glob、进程表、制品摘要与缺失分组失败 |

### 整改前后资源对比

相同主机、相同仓库范围；冷构建先删除 `lib/`、TypeScript 缓存与 `.engineering/`。

| 场景 | 墙钟（前 → 后） | 峰值进程树 RSS（前 → 后） | 峰值单进程 RSS（前 → 后） |
| --- | --- | --- | --- |
| 冷构建 | 9.9s → 9.8s | 1011.5 MiB → 625.5 MiB | 703.2 MiB → 539.0 MiB |
| 增量构建（输入未变） | 9.5s → 0.6s | 913.1 MiB → 227.7 MiB | 673.1 MiB → 170.6 MiB |
| 全量 Node 测试 | 101.8s → 185.5s | 1602.0 MiB → 905.3 MiB | 331.6 MiB → 353.4 MiB |
| 分组覆盖率 + 合并 | 未单独测量 → 201.9s | 未单独测量 → 845.5 MiB | 未单独测量 → 491.0 MiB |
| `verify:all` | 未单独测量 → 276.4s | 未单独测量 → 933.6 MiB | 未单独测量 → 535.0 MiB |

测试墙钟上升来自默认 workers 从主机的 8 降到策略的 2；峰值进程树 RSS 下降约 43%。增量构建的收益来自输入摘要复用，不再重复执行 tsc/tsdown。

### 调用次数与制品

| 项 | 整改前 | 整改后 |
| --- | ---: | ---: |
| 一次 `verify:all` 内正式构建 | 1 | 最多 1；`prepare` 已构建时后续为 0（最终树运行 0 次实际构建、4 次复用检查） |
| 一次 `verify:all` 内正式打包 | 3（`pack:check`、`smoke:packed`、Auto Review packed lane 各一次） | 1（其余复用；本次运行 4 次构建检查、3 次打包检查均复用） |
| 制品大小 | 未记录 | `lib/` 7.7 MiB；tarball 2,478,773 B |
| tarball SHA-256 | 未记录 | `289139d24053e05bc120e7c1073d0542e357acab011bdb3958a273dc3dced578` |
| 测试执行次数 | 1 个 Vitest 进程（全量） | 4 个 Node 分组进程（4 次执行）；浏览器另计 2 个进程 |

### 完整验收

- `pnpm verify:all`：13 个阶段全部 pass（docs、lint、imports、typecheck、build、licenses、kernel、test、smoke、pack、packed、auto-review-fork、auto-review-smoke）；带测量运行 276s，最终树复跑 289s。
- `pnpm test`：4 个 Node 分组通过；`3280 + 3 + 44 + 0` 通过，`287 + 62 + 74` 跳过（合计 3327 通过 / 423 跳过，较基线多 13 个新回归用例）。
- `pnpm test:coverage`：4 分组全部通过后合并；Lines `76.17%`、Statements `72.04%`、Functions `75.09%`、Branches `66.75%`，全部高于既有阈值；安全关键分组均高于对应阈值。
- `pnpm test:browser`：`panel-browser` 3/3、`remote-tree-browser` 2/2 通过。
- `pnpm compat:check`、`pnpm docs:check`、`pnpm lint`、`pnpm imports:check`、`pnpm typecheck`、`pnpm pack:check`、`pnpm smoke:packed` 均通过。
- `pnpm build --fresh` 通过；`pnpm pack:check` 连续运行时第二次复用同一 SHA-256 的 tarball。

## 限制与未验证项

- Windows 采样与进程组回收路径（PowerShell `Get-CimInstance`、`taskkill /t /f`）未在 Windows 主机执行；本机只验证了 macOS POSIX 路径。
- CI 的逐版本 × 平台矩阵未在本机运行；本报告不把本机通过升级为 CI `gate` 或跨平台承诺。
- 整改前的打包、覆盖率与 `verify:all` 未用同一采样器记录 RSS/墙钟；调用次数来自旧脚本结构，已按“未单独测量”标注，未伪造对比数字。
- 进程树 RSS 是 250 ms（POSIX）/500 ms（Windows）采样，峰值可能低至一个采样间隔；单进程 RSS 不代表流水线峰值。
- 覆盖率合并只覆盖 Node 分组；两个浏览器套件继续作为独立证据，不进入 Node 覆盖率。
- 分级阈值的差值与 2026-12-08 基线报告存在 0.01–0.02 个百分点漂移；阈值、排除规则与分母未改动。

## 后续事项

- 在 CI 的完整矩阵上复验 Windows 采样、进程回收与分组覆盖率合并；CI `gate` 仍是发布验收 owner。
- Monorepo 拆分时直接复用 `resource-policy`、`run-tests`、`merge-coverage` 与 `artifact-store`；拓扑排序的 workspace 并发由 `DSH_WORKSPACE_CONCURRENCY` 约束。
