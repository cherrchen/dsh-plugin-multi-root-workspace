---
schema: 1
id: review-2026-12-22-stage-6-distribution-certification-final-audit-review
type: review
status: recorded
lang: zh
date: 2026-12-22
baseline: f7e1e99e90062709c82f233a5e5871cb3e879d36
result: blocked
---

# S6-6 最终候选独立自审记录（工作树候选）

## 范围与结论

审查对象为分支 `feat/refactor-distribution-certification`、HEAD `f7e1e99e90062709c82f233a5e5871cb3e879d36`、Git tree `17eb7cf4fa0d8f028a580d28088d1f4045524a2b` 的未提交工作树，覆盖 S6-6A 生产接线与 41 条迁移、S6-6B/C 双制品与 packed 安全、S6-6E 能力六关、S6-6F/G 认证执行器与证据校验、S6-6H 升级回滚及三平台 CI 约定。**结论：本地实现与负向门禁已完成本轮整改并通过可执行的本地校验；未发现未整改的本地 P0/P1 代码缺口，但 S6-6 仍为 BLOCKED。** 阻塞原因是 S6-6A 仍有未替换根入口、工作树 dirty 无法封存正式认证、19 个真实 Host/平台目标缺少精确运行时/制品/宿主且 TUI 源码映射未验证。Stage 6 整体不满足正式关闭条件；当前候选不满足最终发布前提。

## 发现

### 第一轮：架构与实现一致性

1. **生产入口与迁移映射。** 复核 `scripts/acceptance/entry-migration.json` 的 41 条 S6-6 到期映射（13 个历史来源路径）、1,218 条历史映射和 29 条 additions；修正新增入口 `targetSymbols` 与真实包导出不一致、`src/compat/ssh-packages.ts` 的 ACC-PLAT-018 目标测试，确保每条 due 映射有唯一的目标测试名与真实生产 seam。历史 `migrationCommit` 未改写。
2. **旧存储根分类安全回退。** `src/roots.ts` 的兼容拼写回退现已先规范化为指针，再拒绝保护根、主根、相等边界与重叠成员；避免 `.`/`..` 等非规范拼写绕过 canonical redirect 判定或成员冲突分类；`tests/roots.spec.ts` 覆盖正反例。
3. **打包声明闭包。** `scripts/assemble-declarations.mjs` 将 195 个私有 workspace specifier 转为包内 `lib/types/_workspace/` 相对声明；`check-packed-types` 验证 412 个声明文件与 20 个公开导出消费，两个真实 tgz 不依赖未发布 workspace 链接。
4. **S6-6 阶段退出登记。** 修正 native observation 冻结断言字段为 `sha256`，并在 `scripts/lib/acceptance-migration.mjs` 校验三平台原生观察的完整性、断言摘要与运行义务测试；`acceptance:stage-exit --stage S6-6` 本地通过且明确 `certification=false`，不被解释为阶段关闭。

### 第二轮：安全、授权与隔离

1. **生产隔离扫描面。** `scripts/lib/production-isolation.mjs` 现在扫描 JSON/metafile 数据与 `runtime/`/`scripts/` 可执行文件，拒绝隐藏 hook、测试模块与未批准环境变量表达式；批准环境变量的表达式作用域受限于已登记文件/函数。真实双制品审计结果：91 个 chunk、483 个模块、0 测试模块、19 个批准环境变量、45 个动态入口且全部可达。
2. **packed 生命周期残留隔离。** `scripts/lib/packed-lifecycle.mjs` 的测试子进程环境将 `HOME`/`DSH_HOME` 等谱系变量指向临时 profile，防止误写开发者主目录或造成残留漏扫；`tests/engineering/packed-lifecycle.spec.ts` 覆盖嵌套子进程。两个真实 tgz 的安装、升级、回滚、卸载、重装、损坏/中断恢复与残留扫描均通过。
3. **驱动子进程凭据清理。** CLI/Desktop/TUI 驱动环境统一剥离凭据/令牌/密码/cookie 类变量，保留的精确运行时探测只使用非敏感路径；preflight 对 dirty 树、缺失精确运行时、缺失 Desktop/TUI 制品诚实返回 BLOCKED，不执行或伪造封存。
4. **封存与证据校验。** `scripts/lib/certification.mjs` 读取并重校验归档记录文件与 SHA-256；`capability-catalog.mjs` 的 schema 拒绝未知/重复规则定义；`verify-s66-evidence.mjs` 重算隔离摘要，拒绝非空测试模块、独立 npm 安装失败、artifact parity 隔离不一致、跨提交/过期/冲突记录及伪造的 TUI 认证，关闭了“通过测试自身 fixture 暴露伪造认证”的缺口。`tests/engineering/s66-evidence.spec.ts` 的封闭性测试已改为断言 TUI 无源码映射认证被拒绝。
5. **覆盖率分母。** `scripts/lib/coverage-denominator.mjs` 不再将被排除的生产文件计入 `covered`；`pnpm coverage:denominator` 保持 424 文件、417 required/covered、25 zero-hit、7 排除、0 unaccounted。
6. **CI dirty-tree 防护。** `.gitignore` 忽略工作流证据目录 `s66-evidence/`，构建/制品缓存继续使用忽略目录；正式认证与门禁在 dirty 树 fail-closed，当前未提交工作树不会产生正式封存。

### 第三轮：验收、证据与发布边界

1. **能力四态与六关。** 能力目录只从绑定当前 commit/tree 与当前双制品 manifest 的封存 PASS 记录派生；当前无封存记录，生成结果为 `SUPPORTED=0`、`CONDITIONAL=0`、`UNSUPPORTED=0`、`UNVERIFIED=55`、缺失 19 个认证上下文。`capabilities:check` 因 completeness/evidence 缺证失败，`certification:gate` 因 dirty、0/19 与能力门禁失败而失败，均为预期 fail-closed。
2. **正式证据闭环。** `certification:run --lane artifact` 的五项双制品检查全部 pass，但目标认证保持 `NOT_RUN`、`certification=false`；`certification:check` 为 0/19 目标、0/559 槽位；`acceptance:evidence` 为 `NOT_RUN`、0/287。没有用 artifact 检查、共享逻辑、历史绿测或旧平台报告替代正式认证。
3. **TUI 约束。** TUI 目标保持 `SOURCE_MAPPING_UNVERIFIED`，任何认证记录/证据校验都拒绝将其计为 `certified=true` 或生成 `SUPPORTED`；需要维护者裁定时另提 ALIGN，不在本轮静默升级。
4. **验收分母与历史身份。** 287 用例、228 义务、19 认证目标、15 目标合同、25 VOR、X01–X13、64 RETAIN INV、15 分域 AC、21 Delta、1,218 历史映射、41 条 S6-6 到期映射均保持不变；`acceptance:check`、`acceptance:migration`、`acceptance:matrix` 通过，矩阵仍展开 6,150 项。

## 证据与复现

- 构建与制品身份：构建 key `2d614e27efc2c923368a5f3da978e827e7ce5ee6c353c166aba7f378806d29d0`；scoped SHA-256 `98a3533253f99c62805a28012948d18de8248321a0109f0781c9c54eff610c2f`；alias SHA-256 `1684554ce0415d426d9b40c96debf1fc72483d1fb8cd04e43b3e4662bae1ae67`；归一化 554 成员摘要 `f3174f5d6db37eb4bf3a1d7f576e7e8a293996106b0157758ea7de2eb8265049`。
- 复核命令：`pnpm build`、`pnpm licenses:check`、`pnpm build:artifacts`、`pnpm pack:check`、`pnpm check:artifact-parity`、`pnpm check:production-isolation`、`pnpm smoke:packed:dual`、`pnpm smoke:packed:dual:behavior`、`pnpm verify:packed:lifecycle`、`pnpm acceptance:check`、`pnpm acceptance:migration`、`pnpm acceptance:matrix`、`pnpm acceptance:evidence`、`pnpm acceptance:test`、`pnpm acceptance:stage-exit --stage S6-6`、`pnpm lint`、`pnpm typecheck`、`pnpm workspace:check`、`pnpm imports:check`、`pnpm resources:check`、`pnpm resources:gate -- --static`、`pnpm compat:check`、`pnpm docs:format:test`、`pnpm coverage:check`、`pnpm coverage:denominator`、`pnpm certification:check`、`pnpm certification:run --lane artifact`、`pnpm certification:run --lane status`、`pnpm capabilities:generate`、`pnpm capabilities:check`、`pnpm certification:gate`。
- 已复核的反例/负向结果：TUI 伪造 `certified=true` 被拒绝；证据测试模块非零、独立 npm 安装失败、隔离摘要不一致、归档摘要篡改、未知能力规则定义、过期/跨提交记录均被拒绝；dirty 树与缺失真实宿主/运行时的 preflight 返回 BLOCKED。
- 最终工程检查、`pnpm test`/`pnpm test:coverage`/`pnpm verify:all` 与浏览器套件的本轮结果见[最终审计报告](../reports/2026-12-22-stage-6-distribution-certification-final-audit.md)；未运行的检查不得据旧报告推断为当前通过。

## 限制

- 工作树未提交且 dirty，不能形成同提交正式候选；`certification:gate` 的 dirty 失败是安全行为，不应绕过。
- 真实 Web/Desktop/TUI/CLI 与 Darwin/Linux/Windows 认证资源未齐；TUI `SOURCE_MAPPING_UNVERIFIED` 未获维护者裁定；S6-6 与 Stage 6 均不能关闭。
- S6-6A 仍有根侧 Authority/storage、command、skills、workspace-files、客户端其余装配及兼容边界未收敛；不能宣称全部私有业务域已通过组合根完成生产替换。

## 处置与复核

- 已整改：roots 旧拼写安全、声明闭包、独立 npm 安装与生命周期隔离、生产隔离扫描、覆盖率分母、迁移映射与 S6-6 native 登记、能力 schema、归档/证据校验和 TUI 认证拒绝；对应专项测试与本地工程检查已复跑，新增断言保留在仓库测试中。
- 未整改/不阻塞本地开发但阻塞正式关闭：真实 Host/平台/精确制品与干净提交缺失；需按[最终审计报告](../reports/2026-12-22-stage-6-distribution-certification-final-audit.md)后续事项在授权范围内补齐。
- 本轮未写入 `accepted`、未合并、未推送、未打 Tag、未发布；停留在 `feat/refactor-distribution-certification` 等待维护者独立复审、干净候选授权及真实认证资源决策。
