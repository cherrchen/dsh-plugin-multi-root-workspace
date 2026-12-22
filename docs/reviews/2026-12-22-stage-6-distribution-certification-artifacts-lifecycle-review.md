---
schema: 1
id: review-2026-12-22-stage-6-distribution-certification-artifacts-lifecycle-review
type: review
status: recorded
lang: zh
date: 2026-12-22
baseline: f7e1e99e90062709c82f233a5e5871cb3e879d36
result: blocked
---

# S6-6B/C/H 双制品、生产隔离与升级回滚自审（工作树候选）

## 范围与结论

审查对象为分支 `feat/refactor-distribution-certification`、HEAD `f7e1e99e90062709c82f233a5e5871cb3e879d36` 的未提交工作树：`scripts/build-artifacts.mjs`、`scripts/lib/artifact-parity.mjs`、`scripts/check-packed-types.mjs`、`scripts/lib/build-metafile.mjs`、`scripts/lib/production-isolation.mjs`、`scripts/check-production-isolation.mjs`、`scripts/lib/packed-lifecycle.mjs`、`scripts/verify-packed-lifecycle.mjs`、`scripts/smoke-packed-dual-behavior.mjs`、`scripts/lib/dsh-runtime.mjs`、`scripts/lib/coverage-denominator.mjs`、`scripts/check-coverage-denominator.mjs`、`scripts/merge-coverage.mjs`、`scripts/ci/verify-s66-evidence.mjs`、`tsdown.config.ts`、`vitest.config.ts` 及对应工程测试。结论：**本轮 S6-6B/C/H 可本地推进的实现、负例、覆盖率分母审计与真实制品生命周期验证已落实；S6-6 仍为 BLOCKED**，因为本机未执行同提交三平台 CI、真实 Web/Desktop/TUI/CLI Host 认证、TUI 精确 npm 制品/源码映射与最终提交候选绑定。

## 发现

### 第一轮：架构与实现一致性

1. `tsdown.config.ts` 仅增加构建 metafile 插件，不改变 host/wsl-bridge/client 输出字节；重建前后 `libDigest=c56ecbefc5308da107a327f2367a13747f953c9c69970a341bcfd5380af81e82` 保持一致，metafile 无时间戳/绝对路径并规范化 pnpm store 路径。
2. `scripts/lib/artifact-parity.mjs` 不再把 alias 类型消费伪装成 scoped：`verifyPackedTypes` 从 tgz manifest 推导包名，分别安装到真实 `node_modules/<name>` 并编译全部公开子路径；真实双制品各 293 声明、20 公开导出通过。
3. `createDualArtifacts` 的 manifest 记录 source/toolchain/metafiles/dependencyGraph/artifacts/normalized 溯源；`verifyArtifactPair`/`check-artifact-parity` 校验 provenance、metafile 强制存在、sealed tarball 摘要与隔离摘要，不依赖包内清单自证。
4. `check:production-isolation` 用 AST 与 metafile 联合检查，不依赖源码字符串匹配：88 个 packed 可执行 chunk 全部可达，测试模块/图纸交集为 0，条件导出、隐藏 hook、环境白名单、动态目标、sourcemap 与额外成员均机械判定。
5. `coverage:denominator` 明确区分全局分母与静态排除，424 个生产文件对账为 417 required + 7 静态排除；`vitest.config.ts` 使用同一策略，未降低阈值或删除覆盖分组。

### 第二轮：安全、授权与隔离

- 未修改产品授权模型、Registry/Scope 单一数据源、默认关闭状态、安全拒绝语义或兼容 allowlist；本轮变更集中在构建、制品、测试和验证设施。
- packed 审计拒绝静态 optional peer/SSH 导入（保留已登记的 WSL bridge 协议与 Auto Review lazy fork 例外）、未知环境开关、非字面量动态 eval/import/require、测试/实验路径、隐藏 hook 标识与未公开 chunk；两包均零失败。
- 篡改负例覆盖缺失成员、非允许成员变异、alias 增加隐藏 hook chunk/条件导出、额外未公开子路径、混装/重复/符号链接漂移；均被结构校验或真实 consumer 导入拒绝。
- 生命周期脚本拒绝仓库内、操作者 home 及真实 `~/.dsh` scratch root；只操作隔离 scratch home；真实 tarball 复制到短临时路径并校验原 sha256，避免 pnpm `ERR_PNPM_ENAMETOOLONG` 同时保持原制品不变；结束时删除 scratch tree，`DSH_ENGINEERING_KEEP=1` 才显式保留。
- 持久化种子检查只证明升级/回滚/重装/卸载不破坏存储文件；真实 Authority、SQLite、tombstone、撤销不恢复、high-water/rollback 兼容向量由既有真实集成套件覆盖，不将安装连续性冒充 Authority 运行认证。

### 第三轮：验收证据与门禁真实性

- **修复 1（P1）**：`verifyPackedTypes` 原先把 alias tarball 安装到 scoped 路径，alias 类型消费证据不真实；已改为实际包名并以负例测试拒绝名称不匹配。
- **修复 2（P1）**：缺少 ACC-ART-008 所要求的 `scripts/check-production-isolation.mjs` 与生产/测试图隔离审计；已实现 metafile + packed AST 审计，新增 18 项测试，真实双制品 0 failure。
- **修复 3（P1）**：`smoke:packed` 只覆盖单 tarball，双制品缺少完整行为 battery 与真实生命周期；已新增 `smoke:packed:dual:behavior` 与 `verify:packed:lifecycle`，两包均真实安装、启动/导入、升级、回滚、卸载、重装、损坏失败恢复、受控中断修复和残留扫描。
- **修复 4（P1）**：s66 证据校验原先不检查 `artifact-parity.json`、`packed-dual.json`，也不校验 provenance、隔离与跨平台依赖图/隔离摘要；已补齐 verifier 与 8 项测试，并新增 production-isolation/behavior/lifecycle 证据校验。
- **修复 5（P1）**：覆盖分母审计缺失，且 `packages/execution/src/windows-runner.ts` 与当前 pin 非活跃 Auto Review legacy 代际未在静态排除策略中明示；已新增共享策略、合并门禁集成与负例测试，真实 coverage 424 对账为 417/25/7/0/0。
- **修复 6（P2）**：`check-artifact-parity` 初版隔离摘要返回结构错误及 provenance 包装字段错误，已修正并复跑真实双制品通过。
- **修复 7（P2 测试）**：新增 keyed provenance artifacts 兼容测试时缺少 `readFileSync` 导入，已修正并通过。
- **未关闭项**：工作树 dirty，无最终候选提交 SHA/Git tree；未运行同提交三平台 CI；真实 Host/TUI/Desktop/Web/CLI 与 Windows/Linux 原生认证仍为 NOT_RUN；`certification:check` 仍 0/19；`acceptance:evidence` 仍 NOT_RUN；`capabilities:check` 仍缺真实证据。

## 证据与复现

- 双制品身份与摘要见 [S6-6B/C/H 实施报告](../reports/2026-12-22-stage-6-distribution-certification-artifacts-lifecycle.md)；本地关键命令包括 `node scripts/build-artifacts.mjs --json`、`node scripts/check-artifact-parity.mjs --json`、`node scripts/check-production-isolation.mjs --json`、`node scripts/smoke-packed-dual.mjs --json`、`node scripts/smoke-packed-dual-behavior.mjs --json`、`node scripts/verify-packed-lifecycle.mjs --json`、`node scripts/run-certification.mjs --lane artifact --json`、`pnpm test:coverage`、`pnpm coverage:denominator`、`pnpm verify:all`。
- 7 个工程测试文件（artifact-parity、packed-consumer、production-isolation、packed-lifecycle、coverage-denominator、coverage-map、s66-evidence）72 项测试通过；真实双制品与生命周期报告位于 `.engineering/certification/` 及 `.engineering/artifacts/dual/d55de680cb2c2013ff733973ae36e589a571a3f1a9789f671b4cc560259d4128/`。覆盖率分母审计在 `pnpm test:coverage` 中实际执行并输出 424 total / 417 required / 417 covered / 25 zero-hit / 7 excluded / 0 unaccounted / 0 extra。
- `pnpm verify:all` 最终以 27/27 stages 通过（572s，build/pack 复用）；两个 Chromium 浏览器套件与 S6-5 日常回归通过；`acceptance:stage-exit --stage S6-6` 通过但其 `certification=false`、`acceptance:evidence=NOT_RUN`，19 个真实 Host 认证目标仍未运行。

## 限制

- 当前工作树 dirty，无最终提交候选 SHA/Git tree；全部证据只绑定当前工作树，后续任何代码/脚本/测试变化必须重建并重取。
- 本机只有 Darwin；Linux/Windows 原生语义、Web/Desktop/TUI/CLI 真实 Host、TUI 精确 npm 制品/源码映射、SSH 真实主机均未运行；`certification:check` 仍 0/19，`acceptance:evidence` 仍 NOT_RUN、`certification=false`，能力注册表仍缺真实证据。
- 生命周期升级使用从真实 tgz 派生且仅改 version 的 packed 夹具；真实 Authority/storage schema、撤销不恢复与 rollback 向量由已有真实集成套件覆盖，不能把安装连续性冒充 Authority 运行认证。

## 处置与复核

- 结论：S6-6B/C/H 实现与真实制品证据可交付维护者独立复审；**不满足 S6-6 或 Stage 6 正式关闭条件，不满足发布前提**。后续须固定最终提交候选、重取同提交三平台 CI 与真实 Host 认证，并完成 Stage 6 其余阶段责任。
