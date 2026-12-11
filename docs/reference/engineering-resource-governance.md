---
schema: 1
id: ref-engineering-resource-governance
type: reference
status: current
lang: zh
date: 2026-12-11
---

# 工程资源治理参考

## 范围与适用版本

本参考拥有构建、测试、覆盖率、打包与完整验证的资源策略事实：默认并发、进程隔离、增量与制品复用、覆盖率合并入口，以及可重复的资源测量口径。适用于本机开发、`pnpm verify:all` 与 CI；不改变产品功能、公共类型、安全合同、兼容范围或验收阈值。

当前仓库是单包 workspace；构建阶段仍按依赖拓扑串行执行，后续拆分为多包时直接复用同一策略与执行入口。命令 owner 是[构建、测试与发版门禁](../development/build-test-release.md)，覆盖率阈值 owner 是[验证门禁](../development/verification-gates.md)。

## 技术参考

### 统一资源策略

`scripts/lib/resource-policy.mjs` 解析环境变量并冻结策略。默认值面向低内存主机；本地、`verify:all` 与 CI 使用同一解析器。

| 变量 | 作用 | 默认 |
| --- | --- | ---: |
| `DSH_WORKSPACE_CONCURRENCY` | 轻量构建/测试分组并发 | `1` |
| `DSH_TEST_MAX_WORKERS` | 单元测试 Vitest workers | `2` |
| `DSH_HEAVY_CONCURRENCY` | Integration/E2E/Runtime/Browser 分组并发 | `1` |
| `DSH_BROWSER_CONCURRENCY` | 浏览器 Vitest workers | `1` |
| `DSH_COVERAGE_MERGE` | 分组原始覆盖率合并与统一门禁 | `1` |
| `DSH_ARTIFACT_REUSE` | 构建与打包制品复用 | `1` |
| `DSH_PROCESS_CLEANUP` | 阶段退出后回收遗留子进程 | `1` |

非正整数或非 `1/0/true/false` 的布尔值会被拒绝，不会静默回退。`DSH_ARTIFACT_REUSE=0`、`pnpm build --fresh` 与 `pnpm verify:all --fresh` 是独立干净构建路径；提高并发不会改变测试集合、覆盖率分母或门禁。

### 构建与声明流水线

`pnpm build` 调用 `scripts/build.mjs`。命中制品记录时直接复用；否则串行启动三个独立进程：

1. `scripts/build-declarations.mjs`：按 `tsconfig.host.json`、`tsconfig.client.json` 生成 `.d.ts`，运行 Auto Review 声明装配与 `scripts/assemble-declarations.mjs`。
2. `scripts/build-bundle.mjs`：清理旧 JS chunk 后由 `tsdown` 打包；不强制更换 bundler。
3. `scripts/verify-declarations.mjs`：检查 `lib/types` 的导出目标、相对引用与仓库源码路径泄漏。

声明保持模块化结构，不做单文件 DTS bundling。两个项目各自使用 `node_modules/.cache/types/*.tsbuildinfo` 增量状态；`pnpm typecheck` 使用独立缓存文件执行 `--noEmit`，不会污染构建的增量状态。缺失输出的项目会被显式冷启动，避免 tsc 因残留 `tsBuildInfoFile` 而跳过 emit。装配阶段把声明中的相对 `.ts`/`.tsx` specifier 改写为 `.js`，使 NodeNext 消费者解析到同名 `.d.ts`。

`scripts/check-packed-types.mjs` 从真实 tarball 解包到 `.engineering/packed-types/` 下的临时消费者，逐个子路径导入全部公共 export 并运行 `tsc --noEmit`；同时检查打包声明不含 `src/` 路径、相对引用都有对应成员。

### 测试分组与覆盖率合并

`scripts/lib/test-groups.mjs` 定义对默认 Vitest include 完全、互斥的划分：

| 分组 | 文件 | 资源 |
| --- | --- | --- |
| `unit` | `*.spec.ts(x)`，排除 `*.integration.spec.ts` | `DSH_TEST_MAX_WORKERS` |
| `integration` | `*.integration.spec.ts` | 串行分组，1 worker |
| `e2e` | `*.e2e.ts`，排除 `*.live.e2e.ts` | 串行分组，1 worker |
| `runtime` | `*.live.e2e.ts` | 串行分组，1 worker |
| `panel-browser` | `vitest.panel-browser.config.ts` | `DSH_BROWSER_CONCURRENCY` |
| `remote-tree-browser` | `vitest.remote-tree-browser.config.ts` | `DSH_BROWSER_CONCURRENCY` |

`pnpm test` 运行四个 Node 分组；`pnpm test:browser` 串行运行两个浏览器分组；`pnpm test:panel-browser` / `pnpm test:remote-tree-browser` 保留为单分组入口。分组参数、单文件或 `-t` 过滤仍然直接交给一个 Vitest 进程，日常开发不需要完整流水线。

`pnpm test:coverage` 让每个 Node 分组独立采集 Istanbul JSON 原始覆盖率到 `coverage/.raw/<group>/coverage-final.json`；`scripts/merge-coverage.mjs` 按文件累加命中次数后生成最终 `coverage-final.json`、`coverage-summary.json`、HTML 与文本摘要，并用 `scripts/lib/coverage-thresholds.mjs` 的同一组阈值执行一次全局门禁。任一必需分组失败或原始文件缺失时，合并脚本不给出通过结论。

### 制品复用与资源测量

`.engineering/build.json` 记录输入摘要、平台/架构/Node 线、`lib/` 摘要与构建阶段；`.engineering/artifacts/<key>/` 保存 tarball 与打包摘要。输入摘要覆盖 `src/`、构建脚本、tsconfig、tsdown/Vitest 配置、`package.json`、`pnpm-lock.yaml`、打包资源与 README/许可证。复用必须同时匹配输入摘要、平台、架构、Node 线、`lib/` 摘要与 tarball SHA-256；不匹配即重建/重打。

`prepare` 也调用同一构建入口：全新安装时构建一次，随后 `pnpm build` 与完整验证复用该制品。`pnpm pack:check`、`pnpm smoke:packed` 与 Auto Review packed lane 共用该 tarball；`pnpm pack` 使用 `--config.ignore-scripts=true`，避免 lifecycle 在打包时再次构建。`pnpm clean` 删除 `lib/`、TypeScript 缓存、`coverage/`、`.engineering/` 与 `.test-logs/`。

`scripts/measure-resources.mjs` 在一次场景中采样整棵进程树：记录峰值进程树 RSS、峰值单进程 RSS、墙钟时间、构建/打包调用次数、测试执行次数、覆盖率结果、`lib/` 与 tarball 大小；冷构建与增量构建是独立场景。

## 来源与验证

- 策略与分组单元测试：`tests/engineering/engineering-resource-policy.spec.ts`。
- 构建/声明入口：`scripts/build.mjs`、`scripts/build-declarations.mjs`、`scripts/build-bundle.mjs`、`scripts/typecheck.mjs`、`scripts/verify-declarations.mjs`。
- 测试/覆盖率入口：`scripts/run-tests.mjs`、`scripts/merge-coverage.mjs`、`vitest.config.ts`。
- 制品与测量入口：`scripts/lib/artifact-store.mjs`、`scripts/lib/process-metrics.mjs`、`scripts/check-pack.mjs`、`scripts/check-packed-types.mjs`、`scripts/measure-resources.mjs`、`scripts/verify-all.mjs`。
- 验证记录：`docs/reports/2026-12-11-engineering-resource-governance.md`。

## 限制

- 进程树 RSS 是采样值：POSIX 每 250 ms、Windows 每 500 ms 一次，峰值可能低至一个采样间隔；报告不得把单进程 RSS 当作流水线峰值。
- Windows 采样依赖 PowerShell `Get-CimInstance`；进程组回收使用 `taskkill /t /f`，与 POSIX 的进程组语义不完全等价。
- 覆盖率合并只适用于 Node 分组；浏览器分组不进入 Node 覆盖率，保持原有证据语义。
- 制品复用仅在同一平台/架构/Node 线与同一输入摘要内成立；跨主机共享 `.engineering/` 不是受支持的用法。
