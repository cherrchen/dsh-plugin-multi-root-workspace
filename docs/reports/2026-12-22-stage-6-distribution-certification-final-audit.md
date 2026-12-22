---
schema: 1
id: report-2026-12-22-stage-6-distribution-certification-final-audit
type: report
status: recorded
lang: zh
date: 2026-12-22
baseline: f7e1e99e90062709c82f233a5e5871cb3e879d36
result: blocked
---

# S6-6 制品与认证最终候选独立审计报告（工作树候选）

## 范围与结论

本轮在分支 `feat/refactor-distribution-certification`、HEAD `f7e1e99e90062709c82f233a5e5871cb3e879d36`、Git tree `17eb7cf4fa0d8f028a580d28088d1f4045524a2b` 的未提交 dirty 工作树上，对 S6-6A 至 S6-6H 的代码、双制品、生产隔离、迁移登记、能力六关、认证执行器、证据校验与 CI 门禁进行独立审计和整改。审计发现并整改了存储根旧拼写安全回退、声明文件闭包、生产隔离数据/脚本扫描、packed 生命周期子进程环境、覆盖率分母、迁移新增符号与 S6-6 原生观察登记、能力目录 schema、封存记录归档校验、证据封闭校验及 TUI 源码映射伪造等缺口，并重新生成双制品与本地证据。

**结论：S6-6 仍为 BLOCKED，不满足正式关闭条件；Stage 6 整体不满足正式关闭条件；当前工作树候选不满足后续兼容适配及最终发布前提。** 已通过本地实现与工程校验的项目与因真实 Host/平台/干净提交缺失而阻塞的项目分别列在下方；`acceptance:stage-exit --stage S6-6` 仅证明登记与本地共享逻辑门禁，不是正式认证，不写入 `accepted`。本轮未提交、未推送、未合并、未打 Tag、未发布，未修改上游 `deepseek-harness`、冻结目标、已接受 ADR、冻结分母、历史 `migrationCommit`、公开 exports、默认关闭状态或存储格式。

## 验证环境

- 主机：macOS arm64（Darwin 24.6.0），Node `v24.22.3`，pnpm `11.25.0`；DSH 开发 pin 为 `0.2.3-alpha.4`。工作树未提交，`gitIdentity` 标记 source `dirty=true`。
- 本机可用双制品：构建 key `2d614e27efc2c923368a5f3da978e827e7ce5ee6c353c166aba7f378806d29d0`，`inputDigest=55306c53d3a536824a98a50224b9b14b29649bf2442d35c21a1e124482c820bc`，`libDigest=694d6a4162deb23235dfbc43fbf2e1cfc4d6a9cc28f9bb713b4d80135adc2f71`，双制品归一化摘要 `f3174f5d6db37eb4bf3a1d7f576e7e8a293996106b0157758ea7de2eb8265049`（554 成员），隔离摘要 `364abcf36bf80ff8f459adbd3c2625024f919751f015c130e2cd463a4f82e33d`。路径位于被忽略的 `.engineering/artifacts/dual/`，不纳入制品或正式证据。
- 不可用或未提供的外部资源：精确 DSH `0.2.2-rc.5` 与 29 版本 support-matrix 运行时、真实 Desktop `dsh-electron` 应用路径、精确 TUI `0.20.2` npm tarball 与 PTY bridge、Linux/Windows 原生执行环境、Windows B/C 发起端与 WSL Bridge 真实宿主、真实 SSH 主机与凭据。

## 结果与证据

### 1. 生产入口与 41 条迁移

- 41/41 条 `dueStage=S6-6` 映射覆盖 13 个历史来源路径，均已定位到私有包生产 seam、目标测试与实际断言；`entry-migration.json` 保持 1,218 条历史映射与 0 条 pending，新增入口 29 条（S6-6 新增 1 条，`packages/distribution/src/internal/certification.ts`）。历史 S6-0–S6-5 的 `migrationCommit` 与冻结分母未改写。
- 本轮修正新增入口 `targetSymbols` 与真实包导出不一致之处，更新 `src/compat/ssh-packages.ts` 的 ACC-PLAT-018 映射到独立的生产兼容测试，并保持每条 due 映射的目标测试名唯一。
- `src/roots.ts` 的 `classifyStoredRoots` 兼容拼写回退先规范化为指针，并拒绝保护根、主根、相等边界与重叠成员，避免非规范拼写绕过 canonical redirect/冲突判定；`tests/roots.spec.ts` 增补正反回归。
- S6-6 阶段退出登记修正 native observation 的冻结断言字段为 `sha256`，并在 `scripts/lib/acceptance-migration.mjs` 校验原生观察覆盖和三平台完备性；`pnpm acceptance:stage-exit --stage S6-6` 通过本地登记门禁（41/41 映射、1/1 新增、共享逻辑 3/3、运行义务 5/5 组与 8/8 测试，`certification=false`）。
- S6-6A 仍为部分完成：`src/registry.ts` 的 Authority/storage、`src/command.ts`、`src/skills.ts`、`src/workspace-files.ts` 以及客户端其余装配仍保留根实现；instructions durable replay、remote transport/registry 状态机、`scope.opsProtection` permit/drain/owner 台账与 LSP compact/unavailable 回退仍为兼容边界。详见[生产接线架构](../architecture/distribution-production-wiring.md)。

### 2. 双制品、声明闭包、隔离与生命周期

- 从同一次不可变 `lib/` 构建生成两个完整制品：
  - scoped `@dsh-electron/dsh-plugin-multi-root-workspace@0.1.26`：2,062,265 bytes，SHA-256 `98a3533253f99c62805a28012948d18de8248321a0109f0781c9c54eff610c2f`；
  - alias `dsh-plugin-multi-root-workspace@0.1.26`：2,062,262 bytes，SHA-256 `1684554ce0415d426d9b40c96debf1fc72483d1fb8cd04e43b3e4662bae1ae67`。
- 归一比较 554 个成员，仅允许 `package/cordis.patch.yml`、`package/lib/client.js`、`package/package.json` 三处名称/loader/自身份差异；Core chunk 字节一致。
- 声明文件闭包将 195 个私有 workspace specifier 改写为包内 `lib/types/_workspace/` 相对声明，`pnpm pack:check` 验证 412 个打包声明文件与 20 个公开导出；两个真实 tgz 的类型消费与公开导出导入通过，未公开子路径返回 `ERR_PACKAGE_PATH_NOT_EXPORTED`。
- `pnpm check:production-isolation`：host/wsl-bridge/client metafile 483 个模块，两个 tgz 各 91 个可执行 chunk 均可达（unreachable=0），测试模块/测试路径为 0，环境变量批准集合 19 项，动态 import/require/eval 审查 45 项；JSON/metafile、runtime/scripts 文件与运行时隐藏 hook 均纳入扫描，生产与测试图隔离通过。
- 双制品独立消费者检查通过 `pnpm smoke:packed:dual`、`pnpm smoke:packed:dual:behavior`；两包分别执行真实安装、派生 0.1.27 升级、回滚、卸载、重装、损坏 tarball 失败恢复、受控中断修复、最终移除与残留扫描（`pnpm verify:packed:lifecycle`，残留 0），并补强子进程 HOME/DSH_HOME 谱系隔离测试。
- 覆盖率对账（`pnpm coverage:check` / `pnpm coverage:denominator`）：424 个生产文件分类，417 required/417 covered、25 zero-hit、7 明示静态排除、0 unaccounted、0 extra；排除文件即使出现 Istanbul 记录也不计入覆盖分母。

### 3. 能力注册表、正式认证与证据校验

- `pnpm certification:check`：当前 commit 无封存记录，`0/19` 目标、`0/559` 要求槽位、`certification=false`、`manifest=present`；`pnpm acceptance:evidence`：`NOT_RUN`、`0/287`、`certification=false`、无 shared-logic/runtime 接受记录。
- `pnpm certification:run --lane artifact`：5 项双制品检查（artifact parity、production isolation、packed dual、packed dual behavior、packed lifecycle）均 pass，但目标认证仍为 `NOT_RUN`、`certification=false`；`--lane status` 报告 manifest provenance `dirty=true` 与 0/19。
- `capabilities:generate`（诚实无证据目录）：0 个上下文、0 条规则、0 条证据、缺失 19 个认证上下文；四态 `SUPPORTED=0`、`CONDITIONAL=0`、`UNSUPPORTED=0`、`UNVERIFIED=55`。`capabilities:check` 因 completeness/evidence 预期失败；六关中的 schema 拒绝未知/重复定义，能力目录 schema 由 `checkFormalCertification` 与证据校验器共同执行。
- `pnpm certification:gate` 预期失败：dirty 工作树、manifest provenance dirty、认证记录 0/19、能力 completeness 与 evidence gate 未通过；未将任何历史绿测、共享逻辑或设计登记转为 `SUPPORTED`。
- Darwin 四个精确目标的 `certify-host --preflight-only` 均诚实返回 `BLOCKED`：Web/CLI 缺少精确 `0.2.2-rc.5` CLI 运行时（仅检测到 `0.2.3-alpha.4`），Desktop 缺少 `DSH_CERT_DESKTOP_APP*` 路径，TUI 缺少精确 npm tarball；四者同时因工作树 dirty 与 manifest provenance dirty 拒绝执行封存。
- 证据与记录加固：封存记录校验读取归档路径并重新核对 SHA-256，`checkCertificationRegistry` 复用记录校验并拒绝过期归档；`capability-catalog` 校验未知规则定义及重复/悬挂引用；`verify-s66-evidence.mjs` 重算隔离摘要，拒绝非空测试模块、独立 npm 安装失败、artifact parity 隔离不一致、伪造 TUI 认证（`SOURCE_MAPPING_UNVERIFIED`）及跨提交/过期/冲突证据；对应负例测试通过。

### 4. 本轮实际运行的工程检查

| 检查 | 结果 |
| --- | --- |
| `pnpm build` / `pnpm licenses:update` / `pnpm licenses:check` | PASS；构建 389e7a9cc899、lib `694d6a4162de`；`THIRD_PARTY_LICENSE` 当前 |
| `pnpm build:artifacts` / `pnpm pack:check` / `pnpm check:artifact-parity` | PASS；554 成员、412 打包声明、20 公开导出、两 tgz 归一一致 |
| `pnpm check:production-isolation` | PASS；483 metafile 模块、91 chunk、0 测试模块、19 环境变量、45 动态入口 |
| `pnpm smoke:packed:dual` / `smoke:packed:dual:behavior` / `verify:packed:lifecycle` | PASS；两包独立安装/升级/回滚/卸载/重装/中断修复/残留清理通过 |
| `pnpm acceptance:check` / `acceptance:migration` / `acceptance:matrix` / `acceptance:evidence` | PASS（evidence 为 `NOT_RUN`、0/287、`certification=false`）；矩阵 287 cases、228 obligations、19 targets、6,150 expansions |
| `pnpm acceptance:test` | PASS；99/99 |
| `pnpm acceptance:stage-exit --stage S6-6` | PASS（本地登记门禁，`certification=false`；不代表正式关闭） |
| `pnpm lint` / `typecheck` / `workspace:check` / `imports:check` | PASS；仅 2 条既有 `require-yield` warning；8 私有包方向与 424 源文件导入检查通过 |
| `pnpm resources:check` / `resources:gate -- --static` / `compat:check` | PASS；113 任务 0 error、4 条既有 manual applicability warning；静态资源门禁与兼容 allowlist 对齐 |
| `pnpm docs:check` / `docs:format:test` | PASS；345 份文档 0 error/0 warning，format 13/13，agents 预算通过 |
| `pnpm test:coverage` | PASS；4/4 组；global lines 79.74%、statements 74.89%、functions 79.73%、branches 69.75%；分母对账 417/417 |
| `pnpm test:panel-browser` / `test:remote-tree-browser` | PASS；真实 Chromium 两组均 1/1 通过 |
| `node scripts/ci/s65/regression.mjs` | PASS；shared 62/62、runtime 8/8（35/35 tests），`certification=false` |
| `pnpm coverage:check` / `coverage:denominator` | PASS；424 文件分类、417/417 required covered、25 zero-hit、7 排除、0 未对账 |
| `pnpm certification:check` / `certification:run --lane artifact` / `run --lane status` | `0/19`、`0/559`、`certification=false`；artifact 5 项检查 pass；status `NOT_RUN`（dirty manifest） |
| `pnpm capabilities:generate` / `capabilities:check` / `certification:gate` | 生成 0 SUPPORTED / 55 UNVERIFIED、19 missing；`capabilities:check` 中 schema/condition/consistency/regression 通过，completeness 缺 19 上下文、evidence 缺记录，预期失败；`certification:gate` 因 dirty、0/19 与能力门禁失败预期失败 |
| Darwin Web/Desktop/TUI/CLI 精确目标 preflight | 均 `BLOCKED`：缺少精确运行时/Host 制品且 dirty 树禁止封存 |
| `pnpm test` | PASS；4/4 组通过 |
| `pnpm smoke` | PASS；compose 58/58、behavior 137/137、journey 98/98 |
| `pnpm verify:all` | PASS；27 个阶段全部通过，606s；构建/打包复用 `2d614e27efc2`（builds=0/7、packs=0/4、testGroups=4） |

## 限制与未验证项

- **无正式候选提交。** 当前工作树 dirty，不能取得同提交 `GITHUB_SHA`/Git tree、封存记录或正式 `gate`；必须先获授权提交并固定候选，再重新构建双制品与重取全部受影响证据。
- **S6-6A 未全域完成。** 未替换根入口与兼容边界见上，不能宣称所有已验收业务域已通过唯一组合根完成生产替换。
- **19 个认证目标全部未认证（0/19、0/559 槽位）**：缺少真实 Desktop 应用、TUI 0.20.2 精确 npm 制品/PTY、精确 `0.2.2-rc.5` 与 support-matrix 29 版本运行时、Linux/Windows 原生平台与 Windows B/C/WSL/SSH 真实宿主；`SOURCE_MAPPING_UNVERIFIED` 必须保留，需维护者决策独立 ALIGN。
- **能力注册表未通过六关**：completeness 缺 19 个上下文、evidence 无封存 PASS 记录；不得据本地 artifact 检查、共享逻辑或历史报告生成 SUPPORTED/CONDITIONAL。
- **验收证据与阶段退出**：`acceptance:evidence` 为 `NOT_RUN`、0/287；`acceptance:stage-exit --stage S6-6` 的 PASS 仅覆盖本地共享逻辑/运行义务与登记完整性，不是正式阶段验收；`certification:gate` 失败为预期 fail-closed。
- **CI 与剩余平台回归**：未触发 GitHub Actions，无同提交三平台 `s66`、Windows 专项、Node 26 矩阵、平台原生 runner 或最终 `gate` 证据；本机 Chromium 浏览器套件、`verify:all` 与 S6-5 回归已通过，不能引用旧报告或本机结果替代跨平台真实认证。

## 后续事项

1. 在授权范围内完成 S6-6A 剩余根入口切换与兼容边界收敛，保持单一组合根、授权来源和既有安全不变量。
2. 获得干净提交授权后固定候选 SHA/Git tree，重建并封存双制品，重新取得所有受影响本地/CI 证据。
3. 在真实 Web/Desktop/TUI/CLI 与 Darwin/Linux/Windows 环境补齐精确运行时/制品，执行 19 条认证车道并保留 TUI `SOURCE_MAPPING_UNVERIFIED` 的真实状态。
4. 以真实封存 PASS 证据生成能力注册表并通过六关、正式 `certification:gate` 与同提交三平台 CI `gate` 后再申请独立复审；不得提前写入 `accepted`、合并或发布。
