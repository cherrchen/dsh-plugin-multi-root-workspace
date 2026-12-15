---
schema: 1
id: report-2026-12-14-stage-6-foundation-acceptance
type: report
status: recorded
lang: zh
date: 2026-12-14
baseline: 70deb15613bb99bc056c6fd5be50ede4a7e04422
result: pass
---

# Stage 6 S6-0 工程基础阶段验收

## 范围与结论

**S6-0 工程基础验收通过（PASS）。** 2026-12-15，提交 `70deb15613bb99bc056c6fd5be50ede4a7e04422` 通过[实施计划中的四项退出检查](../plans/active/2026-12-14-stage-6-implementation-plan.md#s6-0-交接与退出检查)和同提交 CI `gate`。`develop` 已从 `161b25b8` 快进至该提交并推送到远端。

验收范围限于工程基础、验收工具与 CI 接入。Stage 6 业务能力的运行取证、支持范围认证和发布验收仍待后续阶段完成。

## 验证环境

- Stage 6 Entry：`d7f94f2740ce29b075cd5be1dcaafa8759240038`。
- Stage 5F 关闭提交：`161b25b807f4b42828135dbbdf27345b225312b8`。
- 冻结目标：`b8b6cc95108d5e6431540e040065c4886e457d2d`。
- 签认设计：`eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e`。
- DSH 重构对照：`0.2.2-rc.5`；开发 pin 保持 `0.2.3-alpha.4`，未开展新版适配。
- 本地复验环境为 macOS arm64、Node `24.22.3`、pnpm `11.25.0`。跨平台结果以以下 CI 记录为准。

## 结果与证据

### 同提交 CI 与合并

[GitHub Actions 运行记录 49490164599](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/49490164599)显示，全部 38 个作业在首次执行时通过，包括基础检查与浏览器测试、Node 26 开发版本验证、32 个版本分组、3 个原生平台作业和最终汇总。

[最终 gate 日志](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/49490164599/job/152378997181)确认 29 个精确版本在 `ubuntu-latest`、`ubuntu-22.04`、`macos-latest`、`windows-latest` 上共 116 个组合全部成功。Darwin、Linux 和 Windows 的真实子进程安全测试均通过，覆盖正常退出、超时清理、崩溃和拒绝路径。Windows 实跑使用 Job Object。

### 工程结构

```text
packages/{domain,application,authority,execution,features,adapters,hosts,distribution}
  package.json / tsconfig.json / src/<frozen-entry>.ts
scripts/{check-workspace,build-workspace,check-import-graph,check-coverage-map}.mjs
scripts/acceptance/{model,obligations,certification,stage-6,entry-migration}.json
scripts/lib/{workspace-graph,coverage-map,acceptance-evidence,acceptance-migration,acceptance-matrix}.mjs
.engineering/acceptance/{index.json,runs/}   # 本地运行证据，gitignored
```

八个私有包统一使用 `@dsh-plugin-multi-root-workspace/<package>` scope，共 29 个显式 `export {}` 边界入口。根包仍为 `@dsh-electron/dsh-plugin-multi-root-workspace`；根 `name`、`exports`、`files`、`main`、`types`、`dsh.client` 与 `src/` 产品实现保持不变，私有包不进入发布 tarball。

### 本地实施与复验记录

下表保留实施期间的本地测量和检查结果。制品摘要和专项测试计数对应当次本地运行。

| 门禁 | 结果 |
| --- | --- |
| `pnpm lint` | PASS；2 个既有 `require-yield` warning |
| `pnpm typecheck` | PASS |
| `pnpm workspace:check` / `workspace:build` | PASS；重复构建均 emit，包本地构建亦验证 |
| `pnpm imports:check` | PASS；329 文件，2 个既有运行时环、1 个 type-only SCC |
| `pnpm coverage:check` | PASS；329/329 生产文件分类，45 个显式非覆盖文件 |
| `pnpm resources:check` | PASS；94 tasks / 0 errors / 4 个既有 manual warning |
| `pnpm resources:gate -- --static` | PASS；未评估动态资源证据 |
| `pnpm acceptance:check` | PASS；287 用例 / 228 义务 / 19 CT 目标 / 15 TGT 合同 |
| `pnpm acceptance:test` | PASS；53/53，四份 Node 测试全部接入默认门禁 |
| `pnpm acceptance:evidence` | NOT_RUN；0 runs / 0 accepted / 0 of 287 covered |
| `pnpm acceptance:migration` | PASS；签认树 1,218 映射 / 287 用例 |
| `pnpm acceptance:matrix` | 展开校验 PASS，18,640 个组合的运行状态为 NOT_RUN |
| S6-0 基础 Vitest | PASS；108/108 |
| `pnpm build` / `pack:check` | PASS；lib `482ec5af68bc`；tarball SHA-256 `3d8b3151a44e94d2…`；packed types 通过 |
| `pnpm install --frozen-lockfile --ignore-scripts --offline` | PASS；9 个 workspace projects |
| `git diff --check` | PASS |

### 维护者驳回项整改

初始候选 `34781cde` 因矩阵漏项、跨轴展开且缺少同提交 CI 记录被驳回。提交 `7dbbb073` 修复矩阵。独立复验逐项核对了 138 个用例与目标的声明组合，其中 136 个有展开结果，2 个有明确排除依据。

- `ACC-PLAT-017` 的 `CT-desktop-win32-rc5` 与 `CT-tui-win32-0202` 不再展开为 SSH 验证目标；两者以 `applicability.exclusions` 显式记录 `code: frozen-target-no-ssh-backend` 和冻结依据。Web/CLI SSH 目标继续展开。
- 矩阵按声明目标的规范精确版本逐项检查；无展开且无显式排除现在失败，排除不能替代可用展开。
- 排除码校验用例确实要求 SSH 能力、对应冻结目标确实缺少 SSH 后端；篡改目标后端、版本、目标 ID 或删除排除均有拒绝夹具。
- TUI 与 DSH 分支使用相同的 SSH 后端过滤；`support-matrix` 仍展开全部 29 个精确版本。

后续修复覆盖工作流变量作用域、归档测试夹具、Windows 进程与包管理器启动、Linux 隔离测试及文档路径。此前的[汇总失败](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/49473740389/job/152348796355)源于读取产物时遗漏镜像目录。`70deb156` 修正读取路径和回归夹具，使用真实 Ubuntu 第 1 组产物回放，4 个版本均成功汇总。

### 设施与负例覆盖

- workspace 发现、根公共面锁定、依赖方向、未导出 bare import、动态跨包相对导入、universal Node builtin、pnpm `-F` 旁路与包脚本治理均有拒绝夹具。
- 独立证据校验覆盖错身份、缺证、摘要不符、重试留痕、独立观察、deny 零副作用、失败断言、静态/夹具隔离与未复核拒绝。
- 历史迁移使用签认 Git 树批量校验；测试名必须实际注册，缺失目标、伪造名称、无效提交与无临时 `lib/` 场景均有夹具。
- CI 基础命令验证每条 SHA/平台并拒绝缺失、额外和重复键；平台车道固定 Node/pnpm，身份步骤校验 HEAD、入口父提交与祖先关系，不冒充密码学签名验证。
- harness 覆盖真实子进程正常退出、超时回收、PID 死亡、crash/refusal、预取消、字节界限、UTF-8 截断、Windows 启动失败与结构化 owned PID 侧信道。

## 限制与未验证项

- 三个平台的子进程安全测试只验证工程设施，业务能力认证仍为 `NOT_RUN`。
- 独立运行证据为空；18,640 条矩阵展开全部为 `NOT_RUN`，不构成支持声明或发布验收。
- 资源静态治理通过，但动态预算、历史测量复用和 accepted budget 未验收。
- 签认提交的密码学签名验证未配置信任签名人；当前只验证提交对象、直接父提交与祖先关系。
- 八个包仍为空边界，不代表能力已实现；后续迁移须保持根发布面兼容并逐阶段取证。

## 后续事项

S6-0 已满足 S6-1 的工程前置条件。S6-1 尚未启动，须经维护者另行授权。
