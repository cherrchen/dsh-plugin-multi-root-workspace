---
schema: 1
id: ref-stage-6-engineering-foundation
type: reference
status: current
lang: zh
date: 2026-12-14
---

# Stage 6 工程基础参考

## 范围与适用版本

本文拥有 S6-0 的 workspace 工程契约、依赖图、验收证据登记、历史树追踪与精确矩阵操作入口。适用于 Stage 6 重构分支；行为基线固定为 DSH `0.2.2-rc.5`。产品行为、授权语义与发布支持范围不变。

目标设计见[装配图](../target/architecture/integration-v1.md)与[发行设计](../target/architecture/distribution-v1.md)；阶段边界见[Stage 6 实施计划](../plans/active/2026-12-14-stage-6-implementation-plan.md)。本文描述已实现的工程设施，不代表 Domain、Authority 或执行层已迁移。

## 技术参考

### Workspace 与公共面

`pnpm-workspace.yaml` 同时包含现有发布包与 `packages/*` 私有包。八个私有包为 `domain`、`application`、`authority`、`execution`、`features`、`adapters`、`hosts`、`distribution`，统一使用 `@dsh-plugin-multi-root-workspace/<package>` 命名，只通过各自 `package.json` 的 `exports` 暴露冻结目标入口。现有根包名称、`exports`、`files`、client loader 锚点与 `src/` 实现保持不变；私有包不进入发布 tarball。

S6-0 的包模块是显式空边界，不包含产品函数、I/O、Cordis 服务或占位业务返回。其用途是让 TypeScript、声明生成、workspace 解析与依赖门禁从首次迁移起覆盖真实包布局。静态允许方向为：

```text
distribution → {hosts, features, adapters, execution, authority} → application → domain
```

中间层也可直接依赖 `domain`。跨包导入只允许包名及已声明 exports；禁止相对跨包、`src/` deep import、未导出子路径和反向依赖。

### 工程入口

| 命令 | 职责 | 失败条件 |
| --- | --- | --- |
| `pnpm workspace:check` | 校验私有包、exports、依赖方向、构建配置与根发布面隔离 | 包缺失、非私有、入口或方向不符、根公共面漂移 |
| `pnpm workspace:build` | 按 Resource Policy 串行构建各私有包声明 | 任一包类型或声明生成失败 |
| `pnpm imports:check` | 扫描 `src/` 与 workspace 生产根，解析静态、动态、type 与 typeof 边，重算文件/包 SCC、入口可达和禁止边 | 新环、悬空导入、深导入、反向依赖、平台或 peer 边界违规 |
| `pnpm coverage:check` | 将全部生产源文件映射到既有覆盖分组或明确平台专有分组 | 新生产文件未归组；不改变既有阈值 |
| `pnpm resources:check` | 覆盖根与包脚本、verify 子任务和 CI 工程入口 | 未登记入口、依赖无效、策略旁路 |
| `pnpm acceptance:check` | 校验 287 条用例、228 项义务、19 个认证目标及冻结设计投影 | 分母、引用、展开、证据类别或追踪投影不符 |
| `pnpm acceptance:evidence` | 校验独立运行登记并生成汇总 | 错身份、缺证、未复核、跨轴或静态证据冒充运行证据 |
| `pnpm acceptance:migration` | 校验签认 Git 树历史路径与双向入口迁移映射 | 历史树不可读、来源丢失、到期目标缺失 |
| `pnpm acceptance:matrix` | 展开精确版本、能力子集、平台、Host、制品、模式和后端的适用交集 | 漏项、重复、跨轴外推或未声明排除 |
| `pnpm acceptance:test` | 运行验收门禁正负夹具 | 任一夹具失败 |

导入图缓存只保存解析记录；包方向、exports、SCC、可达性与禁止边在每次命中时重算。缓存身份包含 workspace 清单、规则、解析器与 TypeScript 版本。源文件读取按实际文件大小有界分配，不使用固定最大缓冲逐个文件复制。

覆盖率映射不降低阈值、不排除既有文件，也不把未执行文件当作已覆盖。迁移时按来源路径保留安全、上下文、Files、远端与客户端分母；平台专有文件必须具有明确替代证据类别。

### 独立运行证据

运行结果保存在被忽略的 `.engineering/acceptance/runs/`，与 `scripts/acceptance/` 的设计规格分离。每条记录绑定用例、规格提交、受测提交、run/retry、阶段、时间、执行入口、实际平台与架构、Host、精确版本、模式、制品、后端及变体。记录还包含逐断言预期/实际、独立观察、拒绝副作用、证据包摘要、复现步骤和复核结论。

写入采用追加/原子方式；重试关联前次记录，失败与原始证据不得覆盖。校验拒绝错身份、缺证、partial、未复核、跨制品拼接和静态证据升级。汇总将未执行项标为 `NOT_RUN`、未证组合标为 `UNVERIFIED`；单条 pass 不外推为整例、目标或支持矩阵通过。测试夹具不进入正式运行登记。

### 历史树与入口迁移

历史 `implementation` / `tests` 路径以维护者签认提交 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e` 的 Git 树对象校验；当前工作树继续校验 AS-IS 路径。`scripts/acceptance/entry-migration.json` 按用例 ID、入口类型与原路径关联目标包、入口、符号、测试路径/名称、迁移提交和状态。

映射允许拆分与合并，但每个历史来源与义务关联必须保留。未到期入口显式 pending；到期目标必须存在于受测提交且测试可发现。新增入口必须说明无历史来源。CI 获取签认树，不得用浅克隆缺失或当前文件存在替代历史校验。

### 精确矩阵与平台车道

矩阵以 DSH `0.2.2-rc.5` 为重构对照，`support-matrix` 展开为当前 allowlist 的精确版本，并按 SSH、Auto Review、OPS 等能力子集过滤。每条展开记录保留 Host、平台、架构、制品、模式、后端、认证目标与用例交集；无 CT 的必需用例单列。未声明组合保持 `NOT_RUN`，排除项必须附维护者裁决。

Darwin、Linux、Windows 车道独立计划、执行与归档。平台 harness 通过统一 Supervisor 拥有子进程、超时与清理；fake 端口只证明契约，不为平台签证。崩溃点、拒绝点和物理身份设施只提供可执行测试基础，不在 S6-0 实现 Authority 或执行行为。

## 来源与验证

- workspace 与图：`scripts/check-workspace.mjs`、`scripts/build-workspace.mjs`、`scripts/check-import-graph.mjs`、`scripts/lib/workspace-graph.mjs`。
- 覆盖与治理：`scripts/check-coverage-map.mjs`、`scripts/lib/coverage-map.mjs`、`scripts/check-engineering-registry.mjs`。
- 验收：`scripts/check-acceptance*.mjs`、`scripts/check-entry-migration.mjs`、`scripts/lib/acceptance-evidence.mjs`、`scripts/acceptance/stage-6.json`。
- CI 与设施：`scripts/ci/check-foundation.mjs`、`scripts/ci/platform-lanes.mjs`、`tests/support/` 与 `tests/engineering/` 的 S6-0 harness 测试。
- 点时间结果：`docs/reports/2026-12-14-stage-6-foundation-acceptance.md`。

## 限制

S6-0 不迁移业务源码，不实现 SQLite Authority、IPC fencing、执行适配、生命周期装配或双制品。空的包入口不是能力实现。本地单平台结果不代表 Darwin/Linux/Windows 全矩阵通过；CI 绿灯只证明其实际执行的同提交车道，不补造未运行证据。资源静态门禁不等同动态预算验收。
