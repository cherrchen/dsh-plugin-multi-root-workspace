---
schema: 1
id: report-2026-12-14-stage-6-foundation-acceptance
type: report
status: recorded
lang: zh
date: 2026-12-14
baseline: d7f94f2740ce29b075cd5be1dcaafa8759240038
result: fail
---

# Stage 6 S6-0 工程基础阶段验收

## 范围与结论

维护者已驳回候选提交 `34781cde8ed084196274f6fc9b99132db74ce041` 的验收：精确矩阵存在漏项与跨轴展开，且同提交 CI `gate` 尚无运行记录。当前结论为 **FAIL，等待复验**。本轮已修复矩阵展开并补充回归，但未合并、未推送 `develop`，未进入 S6-1；候选提交保持原状，修复尚未提交。

## 验证环境

- Stage 6 Entry：`d7f94f2740ce29b075cd5be1dcaafa8759240038`。
- Stage 5F 关闭提交：`161b25b807f4b42828135dbbdf27345b225312b8`。
- 冻结目标：`b8b6cc95108d5e6431540e040065c4886e457d2d`。
- 签认设计：`eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e`。
- DSH 重构对照：`0.2.2-rc.5`；开发 pin 保持 `0.2.3-alpha.4`，未开展新版适配。
- 本机：macOS arm64 / Node `24.22.3` / pnpm `11.25.0`。维护者复验时 `develop` 为 `161b25b807f4b42828135dbbdf27345b225312b8`，候选为 `34781cde8ed084196274f6fc9b99132db74ce041`；本轮矩阵修复位于候选之上的未提交工作树。

## 结果与证据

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

### 门禁结果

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
| `pnpm acceptance:matrix` | NOT_RUN；18,640 精确展开，SSH 能力仅落到 SSH 后端目标 |
| S6-0 基础 Vitest | PASS；108/108 |
| `pnpm build` / `pack:check` | PASS；lib `482ec5af68bc`；tarball SHA-256 `3d8b3151a44e94d2…`；packed types 通过 |
| `pnpm install --frozen-lockfile --ignore-scripts --offline` | PASS；9 个 workspace projects |
| `git diff --check` | PASS |

### 维护者驳回项整改

- `ACC-PLAT-017` 的 `CT-desktop-win32-rc5` 与 `CT-tui-win32-0202` 不再展开为 SSH 验证目标；两者以 `applicability.exclusions` 显式记录 `code: frozen-target-no-ssh-backend` 和冻结依据。Web/CLI SSH 目标继续展开。
- 矩阵按声明目标的规范精确版本逐项检查；无展开且无显式排除现在失败，排除不能替代可用展开。
- 排除码校验用例确实要求 SSH 能力、对应冻结目标确实缺少 SSH 后端；篡改目标后端、版本、目标 ID 或删除排除均有拒绝夹具。
- TUI 与 DSH 分支使用相同的 SSH 后端过滤；`support-matrix` 仍展开全部 29 个精确版本。

### 设施与负例覆盖

- workspace 发现、根公共面锁定、依赖方向、未导出 bare import、动态跨包相对导入、universal Node builtin、pnpm `-F` 旁路与包脚本治理均有拒绝夹具。
- 独立证据校验覆盖错身份、缺证、摘要不符、重试留痕、独立观察、deny 零副作用、失败断言、静态/夹具隔离与未复核拒绝。
- 历史迁移使用签认 Git 树批量校验；测试名必须实际注册，缺失目标、伪造名称、无效提交与无临时 `lib/` 场景均有夹具。
- CI 基础命令验证每条 SHA/平台并拒绝缺失、额外和重复键；平台车道固定 Node/pnpm，身份步骤校验 HEAD、入口父提交与祖先关系，不冒充密码学签名验证。
- harness 覆盖真实子进程正常退出、超时回收、PID 死亡、crash/refusal、预取消、字节界限、UTF-8 截断、Windows 启动失败与结构化 owned PID 侧信道。

## 限制与未验证项

- Windows/Linux 原生平台车道、Windows Job Object 实跑与完整 CI `gate` 未在本机执行，保持 `NOT_RUN`；macOS 源树安全脚手架通过不等于跨平台认证。
- 独立运行证据为空；18,640 条矩阵展开全部为 `NOT_RUN`，不构成支持声明或发布验收。
- 资源静态治理通过，但动态预算、历史测量复用和 accepted budget 未验收。
- 签认提交的密码学签名验证未配置信任签名人；当前只验证提交对象、直接父提交与祖先关系。
- 八个包仍为空边界，不代表能力已实现；后续迁移须保持根发布面兼容并逐阶段取证。

## 后续事项

**S6-1 Readiness：NOT READY。** 矩阵修复已通过本地门禁，但仍需维护者独立复验及同提交 CI `gate` 运行记录。进入 S6-1 须维护者明确授权；本阶段不自动启动后续业务迁移。
