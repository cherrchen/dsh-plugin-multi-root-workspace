---
schema: 1
id: dev-build-test-release
type: development
status: current
lang: zh
date: 2026-12-08
---

# 构建、测试与发版门禁

## 用途与前提

本流程用于在本仓库开发、验证与发布插件。前提：Node 与 pnpm 按 `package.json` 的 `engines` / `packageManager` 安装；首次或改依赖后执行 `pnpm install`。详细历史命令、逐版本 CI 矩阵与平台记事仍保留在[详细工作流（历史版）](./plugin-development-workflow.md)；本文件是当前命令与门禁的简洁 owner。

## 操作流程

### 版本与工具链

- 开发 pin：DSH `0.2.3-alpha.4`、cordis `4.2.0-alpha.3`、schemastery `3.20.0-alpha.3`；支持矩阵是 `src/compat/dsh-version.ts` 的精确 allowlist，不是 semver 范围。
- Node：旧版回归 `22.19.0`；`0.2.2` 车道 `24.9.0`；`0.2.3` 及以后 `24.22.3`（上游 engines 为 `^24.22.3 || >=26.13.1`）。
- pnpm `11.25.0`；TypeScript strict + tsdown 逐入口 ESM；oxlint；vitest（`pool: forks`）；V8 覆盖率。
- 源码相对导入写 `.ts` 后缀，由 `rewriteRelativeImportExtensions` 与 tsdown 处理。

### 常用命令

```sh
pnpm install
pnpm compat:check       # allowlist / peers / dev pin / 安装树一致
pnpm lint
pnpm typecheck
pnpm build              # 类型产物 + host/client bundle
pnpm test               # 必须在 build 之后
pnpm test:coverage
pnpm test:panel-browser # 真实 Chromium 面板布局
pnpm kernel:probe       # 本机受限执行能力
pnpm smoke:compose
pnpm smoke:behavior
pnpm smoke:journey
pnpm smoke              # compose + behavior + journey
pnpm pack:check
pnpm smoke:packed
pnpm docs:check
pnpm verify:all         # lint→typecheck→build→licenses→kernel→test→smoke→pack→packed→auto-review:fork→smoke:auto-review
```

`verify:all` 故意不含 `compat:check`：升级车道需要在 allowlist 外的候选版本上跑完整矩阵，静态门禁会拒绝该树。CI 主车道在安装后先跑 `compat:check`。它包含 `auto-review:fork`（重放两代 Auto Review 基线差异并钉住上游哈希）与 `smoke:auto-review`（当前车道的 source/link、web/headless 顺序、默认零挂载、真实请求与重启）。

### 构建与测试顺序

`pnpm test` 必须在 `pnpm build` 之后：`tests/client-bundle.spec.ts` 断言构建产物 `lib/client.js`；`tests/windows-multi-root.spec.ts` 的原生用例加载 `lib/sandbox.js`，以便定位同目录的 `lib/windows-runner.js`。从 `src/` 加载 provider 不能作为发布制品的执行验证。`lib/` 被 gitignore；`prepare` 只预构建 JS，完整类型产物仍需 `pnpm build`。

覆盖率是全局下限（statements 64 / branches 59 / functions 68 / lines 68），只对完整套件有意义；过滤运行低于阈值不算失败证据。阈值应随覆盖率提升而上调，下调必须在同一变更说明原因。

### 冒烟

- `smoke:compose`：真实安装两个 profile，逐行比较 `--dump-config`；只允许 `fs-sandbox` / `sandbox` 变 `disabled` 与新增插件行，捕捉 disable 静默失效。
- `smoke:behavior`：进程内 boot 整棵配置树，比较空根时 fs/shell 与基线逐项一致；再注册一个附加根，断言 fs、宿主真实方言与受限 bash 的同权行为。
- `smoke:journey`：隔离 `$DSH_HOME` + 两个真实 Git 仓库，脚本化模型端点回放读/写/git diff/检查/根外拒绝；web 与 headless 双腿，断言落在世界状态与模型请求体。
- 三个冒烟都要求先 `pnpm build`；受限 bash 在无法嵌套内核沙箱的宿主上显式 skip 并打印原因。
- `smoke:packed` 把 tarball 装进隔离 `$DSH_HOME`，从安装副本跑 behavior battery；`DSH_SMOKE_KEEP=1` 保留现场。

### 打包与许可

`pack:check` 校验 tarball 成员、exports 目标、patch 引用模块与传递 chunk；`licenses:check` 要求 `THIRD_PARTY_LICENSE` 与 `package.json`、`lib/` 制品和 vendored 清单一致（需要先 build）。发布 tarball 只由开发 pin 构建。

## 检查与预期结果

- `pnpm compat:check` 通过：allowlist、`peerDependencies`、开发 pin 与已安装树四者一致。
- `pnpm verify:all` 通过：所有代码门禁、冒烟、打包与文档检查绿色。
- `pnpm kernel:probe`：能用真实 runner 的方言写入 `DSH_PROBE_VERIFIED_DIALECTS`，后续断言必须实跑；不能执行的方言按能力 skip 并给原因。
- CI `gate` 要求计划中每个镜像 × 精确版本的同 SHA 成功记录；缺失、重复、失败或取消都阻断。
- 发布前 `CHANGELOG` 与版本号已更新，`docs/roadmap/current.md` 的发布状态已同步。

## 失败处理

| 症状 | 处置 |
| --- | --- |
| `smoke:compose` 行差异多于预期 / boot 报 service 已注册 | 上游 patch 行 id 或名字变了；更新 `cordis.patch.yml` 与 `tests/patch.spec.ts` |
| bash 报 `SANDBOX_UNAVAILABLE` 且含 additional roots | 方言 profile 形状变了；更新 `src/dialects.ts` 的识别/克隆与测试，不静默降级 |
| `smoke:*` 提示 `lib/ is missing` | 先 `pnpm build` |
| `compat:check` 失败 | 按报错对齐四者；改 allowlist 必须同改 `peerDependencies`（ADR-0009） |
| `confine()` 结果被同步读取 | 一律 `await ctx.sandbox.confine(...)`；单测用 `tests/support/confine.ts` |
| 插件装上但行为等同未安装 | 宿主不在 allowlist 或核心包混装；见[版本不在支持矩阵](../troubleshooting/unsupported-dsh-release.md)，不要用 `warn` 绕过 |
| pnpm store 不一致或 `ERR_PNPM_IGNORED_BUILDS` | 按报错修 store / `allowBuilds`；CI 不受本地 store 影响 |
| 内核断言 skip | 本地正常；CI 由 `kernel:probe` 导出必需方言，skip 变失败 |

升级流程与候选版本验证见[详细工作流 §6](./plugin-development-workflow.md)；提升版本是人工行为，绿灯是证据不是授权。

## 相关文档

- [详细开发工作流（历史版）](./plugin-development-workflow.md)：逐版本 CI 矩阵、Windows/Linux 原生细节、Auto Review 与 TUI soak。
- [发版流程](./release-workflow.md)：版本号、tag、npm 与 GitHub Release。
- [产品定义](../requirements/product-definition.md)：支持矩阵与平台承诺。
- [本地核心架构](../architecture/local-workspace.md)：provider 行与组合结构。
- [SSH 远端架构](../architecture/remote-environments.md)：远端测试与 live 证据边界。
