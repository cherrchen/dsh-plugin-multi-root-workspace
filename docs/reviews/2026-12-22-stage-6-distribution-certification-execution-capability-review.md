---
schema: 1
id: review-2026-12-22-stage-6-distribution-certification-execution-capability-review
type: review
status: recorded
lang: zh
date: 2026-12-22
baseline: f7e1e99e90062709c82f233a5e5871cb3e879d36
result: blocked
---

# S6-6E/F/G 可执行认证与能力注册表候选自审（工作树候选）

## 范围与结论

审查对象为分支 `feat/refactor-distribution-certification`、HEAD `f7e1e99e90062709c82f233a5e5871cb3e879d36` 的未提交工作树：`packages/distribution/src/internal/certification.ts`、`scripts/lib/certification.mjs`、`certification-requirements.mjs`、`certification-execution.mjs`、`capability-inputs.mjs`、`capability-catalog.mjs`、四个 `scripts/lib/certification-drivers/*.mjs`、`scripts/certify-host.mjs`、`scripts/run-certification.mjs`、`scripts/check-certification.mjs`、`scripts/check-capabilities.mjs`、`scripts/check-formal-certification.mjs`、`scripts/ci/verify-s66-evidence.mjs`、`scripts/certification/{lanes.json,capability-surfaces.json}`、`src/registry.ts` 及相关测试。结论：**未发现未整改的 P0 缺陷；本轮 8 项自审问题已修复；但真实 Host/平台证据、TUI 身份决策、S6-6A 完整性及干净提交封存仍为 P1/阻塞项，S6-6 不满足关闭条件。**

## 发现

### 第一轮：架构与实现一致性

1. 认证记录与覆盖共用单一模型：`packages/distribution/src/internal/certification.ts` 与 `scripts/lib/certification.mjs` 校验同一记录形状；`certification-requirements.mjs` 从冻结矩阵派生 559 个要求槽位，6,150 项展开与 19 个目标保持不变，执行器与 `certification:check` 使用同一槽位计算覆盖。
2. 执行器 `runCertifyHost` 只运行精确目标，先要求干净提交/树、匹配的当前双制品 manifest 与 tarball 身份、精确运行时与 Host 驱动，再逐用例经 `persistCertificationRecord` 封存；覆盖每次重算，不从部分记录外推目标。
3. 四个 Host 驱动的支持用例并集与 `buildCertificationRequirements` 要求逐项一致：Web 27、Desktop 23、TUI 23、CLI 21；驱动对缺失前置条件返回 `BLOCKED`/`NOT_RUN`/`UNVERIFIED`，不伪造 PASS。
4. 能力输入只读取通过校验并绑定当前 commit/tree 与双制品 manifest 的封存 PASS 记录；TUI `SOURCE_MAPPING_UNVERIFIED` 记录保持未验证上下文，永不生成 SUPPORTED；docs/UI 矩阵与 `knownUnsupported` 显式登记在 `scripts/certification/capability-surfaces.json`。
5. 正式门禁 `check-formal-certification.mjs` 严格只读，要求干净树、当前 manifest、19/19 认证、六关全绿与证据链接可回溯；`verify-s66-evidence.mjs` 校验同提交三平台报告并实跑证据一致性。

### 第二轮：安全、授权与隔离

- **子进程环境凭据再引入**：执行器在构造子进程环境时删除凭据/令牌变量，并避免从父环境重新引入；驱动安装、CLI/Web/Desktop/TUI 运行均在短路径隔离 staging 中进行，测试覆盖凭据不泄漏到子进程。
- **工作树变更封存竞态**：封存前复核当前 commit/tree 与记录绑定身份，记录产生期间工作树变化（dirty 或 tree 变动）即拒绝封存，避免跨身份证据。
- **Registry 诊断绝对路径泄漏**：`src/registry.ts` 对操作者可见的 storage/contended 诊断中的绝对 store/endpoint 路径脱敏，`tests/registry.spec.ts` 回归覆盖。
- **Web 实时根检查**：Web 驱动在真实浏览器会话中校验活跃根列表与授权变化，不使用静态 fixture 冒充 live root 状态。
- **Web UI 覆盖层干扰**：Web 驱动在探测前排除 UI overlay/对话框遮挡，避免把覆盖层导致的不可点击误判为功能通过或失败。
- **CLI launcher 命令行探测**：CLI 驱动通过真实启动器 `cmdlineArgs` 探测进程参数与入口，验证实际启动链而非仅函数调用。
- 授权模型、默认关闭状态、兼容 allowlist、公开导出与存储格式未改变；认证设施不在 dirty 树签封或把缺少前置条件升级为 PASS。

### 第三轮：验收证据与门禁真实性

- **Host 驱动必需用例覆盖**：四类驱动的 `SUPPORTED_CASES` 与 `buildCertificationRequirements` 精确对账，测试锁定并集一致；未支持用例在前置/运行阶段拒绝，不静默跳过。
- **验证器部分认证对账**：`verify-s66-evidence.mjs` 允许诚实的部分认证目标，但必须携带真实封存记录引用；拒绝伪造 `certification=true`、跨提交/树、缺失证据、过期记录或能力门禁失败时声明 `SUPPORTED`。
- **核心产品修复**：Registry 绝对路径诊断脱敏已纳入回归测试；修复不引入第二授权源或改变拒绝语义。
- **未关闭项（P1/阻塞）**：无真实 Desktop/TUI/`0.2.2-rc.5`/29 版本 support-matrix/Windows/Linux/SSH 认证证据（0/19、0/559）；TUI 精确 `0.20.2` 制品与 `SOURCE_MAPPING_UNVERIFIED` 决策未取得；S6-6A 仍部分完成；dirty 工作树无法封存记录，无干净候选与同提交 CI，正式门禁 `certification:gate` 与能力六关均未通过。

## 证据与复现

- 报告与工作包记录见 [S6-6E/F/G 实施报告](../reports/2026-12-22-stage-6-distribution-certification-execution-capability.md)。
- 工程验证：13 个工程/Registry/命令测试文件 300 passed / 2 skipped；`acceptance:check` PASS（287 用例 / 228 义务）；`acceptance:matrix` 6,150 项展开 / 19 目标；`acceptance:stage-exit --stage S6-6` 本地 PASS 且 `certification=false`（41/41 到期映射、1/1 新增、5/5 运行义务）。
- 门禁诚实失败：`certification:check` 0/19、0/559；`capabilities:check` FAIL（0 SUPPORTED / 55 UNVERIFIED）；`certification:gate` FAIL（dirty + 0/19）；dirty 树 `certification:run --lane lanes` 19 个目标全部 `BLOCKED`/`NOT_RUN`（退出 0，诚实报告）。
- 工程链：`lint`（0 error，仅 2 条既有 `src/client` warning）、`typecheck`、`workspace:check`、`workspace:build`、`imports:check`、`resources:check`（113 任务 0 error）、`resources:gate -- --static`、`compat:check`、`pack:check`、`smoke:packed:dual`、`smoke`（compose 58/58、behavior 137/137、journey 98/98）、`test:panel-browser`/`test:remote-tree-browser`、`agents:test`（24/24）、`docs:check`（343 文档 0 error）/`docs:format:test`（13/13）、`s65/regression.mjs` 均 PASS。
- 全量测试与覆盖：`pnpm test` 4/4 分组通过（5,201 cases：4,752 passed / 449 skipped）；`pnpm test:coverage` 4/4 分组通过，merged global lines 79.76% / statements 74.89% / functions 79.74% / branches 69.77%，分母 424 = 417 required / 25 zero-hit / 7 excluded / 0 unaccounted / 0 extra。
- `pnpm verify:all` 重跑同一树 27/27 阶段通过（582s，build `ae315c` / lib `4489e806` / scoped tgz `af5bc42a`）；首次尝试因既有本地 `process-supervisor` PID 复用清理误报失败，未弱化门禁，详见实施报告限制。
- 驱动抽查（工程证据，非认证）：Darwin arm64 + DSH `0.2.3-alpha.4` + 重建 scoped tgz（sha256 `af5bc42a…`）；CLI `ACC-HOST-005/019/022/025` PASS，Web `ACC-HOST-025` PASS（真实 Chromium），Desktop/TUI 按缺失前置条件 blocked。
- 本地重建双制品 buildKey `ae315c509a3a148474bc74c107a52aeeffd3889c9eb36b0e6fa0b0bf65823ee2`；scoped/alias tgz 摘要与字节数见实施报告；均只绑定当前 dirty 工作树。

## 限制

本自审仅覆盖当前 dirty 工作树与当前本机环境，不替代维护者独立复审，不替代 19 个真实认证目标、真实 Desktop/TUI/`0.2.2-rc.5`/support-matrix/其他平台/SSH 认证，也不构成 S6-6 或 Stage 6 关闭登记。未触发同提交 CI，未提交/推送/发布。

## 处置与复核

维持 `S6-6` BLOCKED、`stagePlan.current=S6-6`，不写入 accepted，不合并 `develop`/`main`，不发布。后续需在干净提交上补齐真实 Host/平台证据并逐例封存记录，重新生成能力注册表使六关通过，运行严格正式门禁与同提交三平台 CI 证据校验，并完成 S6-6A 剩余生产入口；随后重新提交候选与复审。
