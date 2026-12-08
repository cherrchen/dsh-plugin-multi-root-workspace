---
schema: 1
id: report-2026-12-08-verification-baseline
type: report
status: recorded
lang: zh
date: 2026-12-08
baseline: ce24ea23b8a235c68c17fc39c1fcc0e3710fb300
result: pass-with-limitations
---

# 验证基线重建：测试盘点、覆盖率与证据矩阵

## 范围与结论

本报告记录 2026-12-08 Verification Rebaseline 阶段的初始基线与已执行的验证。结论：全仓测试可复现且当前 0 失败；77 条合同不变量中有 61 条存在直接断言入口、16 条仍受平台或真实环境限制；全仓行覆盖率 76.15%；构建、打包、安装、三个 smoke 与 Auto Review 四车道在本机通过；依赖图门禁从人工声明变为可执行检查，并纠正了“运行时循环：无”的旧结论。

维护者复核 P3 修正后通过并验收（2026-12-08）；本报告为闭包报告。本阶段未修改生产代码、产品语义、安全策略、兼容范围或默认行为。新增的是测试、测试基础设施、验证映射与文档；唯一的生产工具修复是删除 `scripts/check-docs-format.mjs` 中一个未使用变量（lint 阻断项，无行为变化）。

## 验证环境

- 仓库：`develop@ce24ea23b8a235c68c17fc39c1fcc0e3710fb300`；开始时工作树干净，`develop` 与 `origin/develop` 同步。
- 主机：macOS arm64（Darwin 24.6.0）。
- Node：`24.22.3`（满足 `0.2.3` 行 `engines: ^24.22.3 || >=26.13.1`）；默认 shell 的 `24.18.0` 只用于启动 pnpm，最终验证以 `mise exec node@24.22.3 -- ./node_modules/.bin/vitest` 直接运行。
- pnpm：`11.25.0`；开发 pin DSH `0.2.3-alpha.4`。
- 内核：`kernel:probe` 报告 Seatbelt 可用；bwrap 与 Landlock 不可用。

## 结果与证据

### 测试盘点

| 项 | 结果 |
| --- | --- |
| 测试文件 | 物理 227 个：225 个 `*.spec|e2e` 加 2 个 `*.browser.tsx`；当前 Node lane 收集 223 个（225 中排除 `tests/auto-review/legacy/` 两文件） |
| 用例 | 3,737 收集；3,314 passed / 423 skipped / 0 failed |
| 文件结果 | 196 passed / 27 skipped / 0 failed（223 个收集） |
| 浏览器配置 | `test:panel-browser` 只包含 `tests/client-panel.browser.tsx`（1 文件 / 3 passed）；`vitest.remote-tree-browser.config.ts` 是独立配置，未接入 package script 或 CI（记为缺口） |
| 耗时 | 初始基线 60.9s（整改前）；后续在 60.7s（空载）到 101.8s（与另一 lane 并发）之间变化，不作为性能门禁 |
| 重复职责 | Auto Review 两代同名用例（不同 lane）与 docs 格式检查镜像；无同行为无意义重复 |

跳过分类：Windows/WSL 294、live/external 77、kernel/platform 23（本机无 bwrap/Landlock）、OPS/platform 9、其他环境探针 20。跳过是平台或外部环境的真实缺口，不记为通过。

### 合同验证映射

| 项 | 结果 |
| --- | --- |
| 合同 | 8 份，77 条 `INV-*` |
| 证据状态 | 61 `verified` / 16 `partial` / 0 `unverified` |
| 测试入口 | 103 个唯一文件，175 条链接；全部路径存在 |
| 状态调整 | `INV-REVIEW-007` 由 `partial` 改为 `verified`（origin 键控、移动目录与缺失对象拒绝均有直接断言；live-store 成员资格不是当前验收条件） |
| 仍为 `partial` | 仅因真实 SSH/SFTP、Windows/WSL 实机、Linux 内核方言、OPS 宿主或生产语言服务器；无一条因缺少单元级断言 |

`partial` 清单：INV-LOCAL-004、INV-LOCAL-006、INV-LOCAL-009、INV-CTX-009、INV-FILES-003、INV-FILES-007、INV-REMOTE-005、INV-REMOTE-006、INV-REMOTE-007、INV-REMOTE-009、INV-REMOTE-011、INV-OPS-003、INV-OPS-005、INV-OPS-008、INV-WORKTREE-006、INV-REG-007。

### 覆盖率基线

Node 24.22.3，V8，`src/**`；排除 vendored upstream、另一 Auto Review 代际与独立进程入口。

| 指标 | 全仓 |
| --- | --- |
| Statements | 72.02%（22,210 / 30,836） |
| Branches | 66.74%（15,582 / 23,346） |
| Functions | 75.07%（4,277 / 5,697） |
| Lines | 76.15%（18,832 / 24,730） |

| 分组 | Lines | Branches | Functions |
| --- | ---: | ---: | ---: |
| core-auth（roots/scope/fs/sandbox/dialects/providers/registry/operation/lease/process-fence） | 92.1% | 80.9% | 93.5% |
| context（instructions/skills/lsp/review-context） | 92.1% | 77.9% | 94.0% |
| workspace-files（workspace-files/files-search/contract/command） | 90.7% | 80.8% | 97.2% |
| remote-core（files-service/transfer/exec/tools/manifest/protocol/plane/records） | 78.7% | 63.9% | 77.1% |
| client（Node 可观测部分） | 87.5% | 76.7% | 80.7% |
| remote-all（含 Windows 专有文件） | 62.3% | 52.3% | 60.4% |
| auto-review（排除 vendored） | 90.3% | 91.2% | 88.7% |

低覆盖集中在平台专有代码：Windows personal/initiator/ACL（0–20%）、`registry-lease-win32`（19%）、浏览器专属 `Folder.tsx`（Node 覆盖率中为 0；panel-browser 配置只覆盖 `client-panel.browser.tsx`，未覆盖该文件）与独立进程入口（`windows-runner`、`wsl-bridge-entry`、`auto-review/entry`）。这些由条件 Windows CI、浏览器配置或 smoke 覆盖，不能与本机可测代码混为一个阈值。

### 安全回归与负路径

新增直接断言：

- `tests/registry.spec.ts`：`single` JSON backend 的 `backup-and-skip` 差异特征测试。当前行为是记录 schema 损坏后整域不可用、损坏字节未移走；测试固定现状，并在上游提供 `backupRecord` 后要求替换。
- `tests/remote-personal.spec.ts`：POSIX `CredentialStore` 根保护。缺失根创建为 0700（含 `keys`/`secrets`）；拒绝 group/other 可访问目录、符号链接与非目录根。

复核确认已有断言覆盖：根状态与授予目标、可写集合与工具封顶、fs fence 空根直通、Full-access 与一次性提权、provider 品牌门禁、Registry 队列并发、单 owner/follower、受保护路径、Files withheld 边界、远端失权二分、OPS 生命周期、Worktree 清理身份、Auto Review 指纹与回退。

### 兼容、平台与制品

| 项 | 结果 |
| --- | --- |
| 兼容契约 | `compat:check` 通过；29 本地 / 8 SSH / 14 Auto Review；allowlist、peer、dev pin、安装树一致 |
| CI 计划 | 24 组 × 3 个无条件镜像 = 29 版本 × 3；Windows 仅在 `DSH_WINDOWS_CI=1` 时追加 8 组 |
| Node 分桶 | 22.19.0 / 24.9.0 / 24.22.3；新增 Node `26.13.1` 开发 pin lane（本机 3,314 passed / 423 skipped / 0 failed，三个 smoke 58/137/98） |
| macOS | 全量 Vitest + Seatbelt 必需子集 127 passed / 15 skipped + 面板浏览 3 passed |
| Linux/Windows/WSL | **NOT_RUN**（本机）；依赖 CI 记录与真实 runner |
| Live SSH | **BLOCKED**：缺少 `DSH_MULTI_ROOT_SSH_LIVE`/broker 配置与目标主机；77 个 live/external 用例跳过 |
| 构建 | 69 个 ESM 文件；双端 typecheck 通过 |
| 打包 | `pack:check` 414 个成员，产物完整 |
| 安装/行为 | `smoke:packed` 从 tarball 安装后 136 项 behavior 通过 |
| Smoke | compose 58/58、behavior 137/137、journey 98/98，0 跳过 |
| Auto Review | `auto-review:fork` 通过；`smoke:auto-review` web/headless × 开关四车道通过 |
| 全量门禁 | 整改后最终 `verify:all` 通过：3,314 passed / 423 skipped；compose 58、behavior 137、journey 98；pack 414 成员与 packed behavior 136 通过 |

### 架构与依赖图

新增 `scripts/check-import-graph.mjs`、`tests/import-graph.spec.ts`，接入 `imports:check` 与 `verify:all`；`pack:check` 增加 optional peer 静态导入检查。

- 300 个源文件；Host barrel 116、浏览器 115、Windows runner 7 个模块可达。
- 无未解析相对导入；Host barrel 静态图无 optional peer；runner 静态图只含 `node:`；浏览器入口无 `node:` 静态导入；无静态 SSH 导入（WSL Bridge 单独构建面的内联例外已文档化）。
- **两个真实运行时环**：`ssh-panel → wizard/add-binding → add-connection → add-remote → ssh-panel`；`windows-openssh-runtime ↔ windows-credentials`。作为特征化基线记录，门禁阻止新增；旧“运行时循环：无”的文档结论已更正。
- 三个 type-only SCC；`import type` 与 `typeof import()` 不计运行时边。

### 测试基础设施

- `pool: forks`，无自定义并发上限；全量 61s。
- 现有 `CaseReporter` 仅在 CI 参数下启用；默认 `dot` 输出不含跳过原因，`test.skipIf` 不产生 note。
- 正常结束由 `afterEach` 清理 Fixture；被中断/强杀的运行会留下 `.dsh-smoke` 目录（本轮发现 14 个历史残留）。
- 本轮没有足够证据排除 flaky；曾有一次全量运行因当时新增的 helper fixture 复制逻辑 `cpSync` EEXIST 失败，已定位为确定性的测试基础设施缺陷并修复，随后重跑 0 failed。该失败不是产品 flake，也不能用“两次均通过”概括。两条 `require-yield` lint warning 为既有代码。

### 阶段 4.5 复核补记（2026-12-08）

本报告记录的是 Verification Rebaseline 当天的执行结果；以下为后续有限收尾，不改写历史计数：

- remote-tree 浏览器配置已接入可执行入口 `pnpm test:remote-tree-browser`，并在 CI `releases` job 中与 `pnpm test:panel-browser` 一起运行；本机实跑 1 文件 / 2 用例通过。
- 覆盖率阈值的唯一 owner 明确为[验证门禁](../development/verification-gates.md)，[构建测试流程](../development/build-test-release.md)不再复制数值。
- `pnpm verify:all`、`pnpm test:coverage` 与 CI `gate` 的职责差异已写入上述两份文档；本机 `verify:all` 不等于 CI 完整验收。
- 本报告“限制与未验证项”中关于 remote-tree 配置未接入的表述保留为当天的点时间事实。

### 审计整改（2026-12-08）

| 发现 | 处置与证据 |
| --- | --- |
| 动态相对导入未解析 | `analyzeImportGraph` 现在解析动态相对导入并把缺失目标计入 `unresolved`；新增临时源码树负路径测试 |
| 报告误称两次全量均通过 | 已改为记录一次确定性 fixture 失败、修复与重跑结果，不再声称“两次均 0 failed”或无 flaky |
| 测试文件分母冲突 | 统一为物理 227、当前 lane 收集 223、legacy 排除 2；文件结果 196 passed / 27 skipped 对应当前 223 |
| 浏览器配置数量错误 | 明确 `test:panel-browser` 只收 1 个文件；remote-tree 配置未接入，记录为缺口 |
| `test:agent --` 参数转发 | 去掉一个前导 `--`；新增真实包装器定向运行与无效参数日志保留测试 |
| Agent 日志可能不存在 | 启动时创建日志并流式追加；无效参数与中断也保留已收集输出 |
| optional peer 清单不完整 | source 与 packed 检查均从 `package.json#peerDependenciesMeta` 派生 optional peer 集合；source 的 Host barrel 检查也按包名/子路径前缀匹配，新增 `dsh-llm/public` 负路径 |
| 裸 Node builtin 未识别 | 使用 `node:module.isBuiltin()`，同时识别 `fs` 与 `node:fs` |
| Auto Review packed 例外过宽 | 收窄为 `auto-review-current.js` / `auto-review-legacy.js` 两个入口；共享 chunk 不再豁免 |
| Node 26 跳过 helper 启动 | fixture 改为保留 pnpm 依赖链接并复制真实 dsh-ssh；Node 24 与 Node 26 均通过握手/漂移测试，取消版本跳过 |
| 旧开发文档阈值过期 | 在 development 索引与验证门禁中标注详细工作流 §3.1 为历史参考，阈值唯一 owner 为验证门禁 |
| 计划复制阈值/过期待办 | 计划移除阈值数字，只保留决定与链接；文档影响改为已落地 |
| 文档表述残留 | `Folder.tsx` 改为“Node 覆盖率为 0、panel-browser 未覆盖”；耗时标注为初始基线；runner 规则改述为 `isBuiltin`（裸名与 `node:`） |

整改后复验：Node 24.22.3 与 Node 26.13.1 全量均为 **3,314 passed / 423 skipped / 0 failed**（3,737 收集）；覆盖率门禁通过；`verify:all` 退出 0；`imports:check`、`pack:check`、`docs:check`、lint（0 错误）、`git diff --check` 均通过。动态导入漏检、裸 builtin、`test:agent --`、无效参数日志、Node 26 helper fixture 均有新增回归测试。

## 限制与未验证项

- **浏览器**：`vitest.remote-tree-browser.config.ts` 未接入 package script 或 CI，本轮 **NOT_RUN**；`test:panel-browser` 只覆盖客户端面板 1 个文件。
- **平台**：Linux（bwrap/Landlock）、Windows（ACL/WSL）、Electron/GUI、macOS/ARM64 完整 SSH 发起端矩阵、独立安装 OS 进程与 Windows→macOS 目标均未在本机运行；历史 CI 记录不等于当前 HEAD 的运行时通过。
- **Live SSH**：没有真实主机、Helper 与 SFTP 目标；fake remote 测试只证明协议与失权逻辑，不证明真实传输。
- **Node 26**：已新增 CI lane 并在本机用 `26.13.1` 验证：typecheck/build/compat/imports 通过，全量 3,314 passed / 423 skipped / 0 failed，compose 58、behavior 137、journey 98 全通过。`tests/helper-entry-integrity.spec.ts` 在该 lane 运行并通过（fixture 保留 pnpm 依赖链接并复制真实 dsh-ssh，不再按版本跳过）；Node 26 的实验性全局 WebStorage 需要 `NODE_OPTIONS=--no-experimental-webstorage`。
- **Windows CI**：由仓库变量控制，不是无条件覆盖；未设置该变量时矩阵只覆盖三个 POSIX 镜像。
- **覆盖率**：百分比不是唯一质量指标。维护者已批准全局 lines 74 / statements 70 / functions 73 / branches 64 与五个安全关键分组阈值；平台专有文件不进入分组，详见[验证门禁](../development/verification-gates.md)。
- **未修复的生产缺陷候选**：`single` 后端无法 backup-and-skip（可用性，fail-closed）；`loadDeploymentManifest` 无 manifest 字节上限；Panel 响应只做格式校验、语义权威仍依赖 Host 端准入；两个源码级运行时环。均未修改生产代码。
- **测试漂移**：`tests/workflows.spec.ts` 在开始时因 CI 新增 `docs:format:test` 与 legacy ratchet 步骤而失败；已按实际工作流更新断言，未降低其他断言。`scripts/check-docs-format.mjs` 的未使用变量已删除，lint 恢复 0 错误。

### 维护者对齐（2026-12-08）

维护者已确认三项测试策略决定，并已落地：

- **覆盖率门禁**：采用“全局上调 + 安全关键分组”方案，阈值见[验证门禁](../development/verification-gates.md)；`test:coverage` 在当前树通过。
- **CI**：新增 Node `26.13.1` 开发 pin lane（compat/imports/typecheck/build/test/smoke），不复制 29 版本矩阵；最终 gate 要求 releases、verify、node26 三者成功。本机已按该 lane 的命令验证通过（全量 3,314 passed / 423 skipped / 0 failed；三个 smoke 58/137/98）。
- **Agent 输出**：新增 `test:agent`，默认 `test` 不变；完整日志写入 `.test-logs/`。

## 后续事项

1. **生产缺陷处置（ALIGN）**：两个运行时环、manifest 字节上限、`single` 后端 backup-and-skip 的修复授权与优先级；本阶段不修改生产代码。
2. **CI 平台**：Node 26 lane 已加入；Windows 仍按 `DSH_WINDOWS_CI=1` 条件启用，若需无条件覆盖应单独评估成本。
3. **Fixture 清理**：为被中断运行留下的 `.dsh-smoke` 目录增加按年龄清理或在 teardown 中清理。
4. **阶段验收（已完成）**：维护者已复核本报告、计划与合同映射；路线图已更新，计划已移入 `completed/`，`acceptance: accepted`。

本报告不构成平台矩阵的运行时通过或生产缺陷修复授权；覆盖率门禁已按维护者 2026-12-08 的决定落地，数值与分组见[验证门禁](../development/verification-gates.md)。
