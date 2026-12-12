---
schema: 1
id: report-2026-12-11-stage-5c2-production-integration
type: report
status: recorded
lang: zh
date: 2026-12-11
baseline: 38b4aba52f21d5c4280607cf9ed03212b4e4678e
result: pass-with-limitations
---

# Stage 5C.2 生产集成 PoC 验证报告

## 范围与结论

本报告记录 Stage 5C.2 有限生产集成在正式仓库 `feat/refactor-poc` 上的执行结果。候选把 Round 4 Final 的共享 Core 内嵌进同一插件包，新增 Native（默认，保留上游 `ctx.fs`/`ctx.sandbox`）与 Enhanced（受控冷启动，品牌化 Provider）双激活模式、SQLite 唯一授权真源、Strict IPC、plan-bound capability、真实历史 Registry 迁移、TUI Settings/Owner-Follower，并以同一源码生成 scoped/unscoped 两套完整 tarball。

结论：**选定机制在 macOS POSIX + 固定 DSH `0.2.2-rc.5` + 固定 TUI `0.20.2` 的代表性切片上成立**。最终候选见 [2026-12-12 Final Closure](./2026-12-12-stage-5c2-final-closure.md)；本报告保留为主体实验记录。本轮在 `develop@38b4aba5` 重建候选并**重跑全部核心 lane**；新增真实 PTY 正向 confinement（原 BLOCKED）、真实历史 Registry 迁移、Owner 崩溃接管、路径替换撤权与完整生命周期证据。**无条件 Stage 5D Readiness 仍为 NOT READY**：Windows/Linux 原生、真实 Desktop GUI、Files/Search/Skills/LSP 新 Core 路由与完整 77 INV 未验收。限定范围（macOS POSIX + 指定 TUI 代表性切片）为 READY WITH CONDITIONS，见 §5。

## 验证环境

| 项 | 值 |
| --- | --- |
| 仓库 / 分支 | `dsh-multi-root-refactor-poc` / `feat/refactor-poc` |
| 交付基线 | `develop@38b4aba52f21d5c4280607cf9ed03212b4e4678e`（2026-12-12 重建并重跑） |
| 冻结 AS-IS 证据基线 | `c258c02630b493e187a11e8984d2c4b475925c74` |
| 主机 | macOS 15.8 (24H23) arm64 |
| Node / pnpm | `v24.22.3` / `11.25.0`；`node:sqlite` 3.54.1 |
| DSH | `0.2.2-rc.5`（Lab `tooling/dsh-0.2.2-rc.5`，只读运行时） |
| TUI | `@deepseek-harness-tui/dsh-tui` `0.20.2`，source pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0`，本地 source tarball；npm↔source 映射仍 UNPROVEN |
| 隔离 | 每个 lane 独立 `HOME`/`DSH_HOME`/Profile/control 目录；夹具在 `results/**/fixture`，`DSH_HOME` 在 `/tmp` |
| 并发约束 | 所有构建/测试串行；`pnpm test` 使用仓库默认 `testWorkers=2`、`workspace=1`、`heavy=1`；未与其他 agent 的进程共享工作树 |

候选身份（`dist/stage5c2/READY.json`，复制到 `results/READY.json`）：

| Edition | 名称 | tarball SHA-256 | installed digest | core SHA-256 |
| --- | --- | --- | --- | --- |
| scoped | `@dsh-electron/dsh-plugin-multi-root-workspace@0.2.0-stage5c2` | `434333e65f897678be8b737836dec84561714436bdc50cc2e177fa7f1c81c205` | `91aab8c1ae41efc91df38c0231d14dbf0449f372949247bd9c04b037fd6ed3b9` | `d5dd8a7a5682e303dc1a88d9d6db1ed7b79b158b55c05ac0727ab8e9655a1a06` |
| unscoped | `dsh-plugin-multi-root-workspace@0.2.0-stage5c2` | `35324cbd0ca11daf5c5e32ca83204ab03b4bff1fb7e5162b35e15a849733647f` | `06a2f5f98af24061382c0feaead1a2513f9177087b7f32476747f1496a2b25d9` | `808ea4180d6d66976b0f3f94d665c33760c2d561b62680230a344d8ea727c3e1` |
| legacy generation | `@dsh-electron/dsh-plugin-multi-root-workspace@0.1.26` | `2c3b122fd22da306a2a536538529478093902e5e7a12ec6063b7226cd654a908` | — | — |

`results/READY.json` SHA-256：`8bd330642d6ae0515288f2da1c6021e3db419eab08166422f2a6ca409af146f6`。

## 结果与证据

### IP-01 Production Lifecycle

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| IP-01-01 自包含 packed 制品，不依赖 Lab `coreDir`/外部 Launcher | PASS | `lifecycle-summary.json`：安装包内无 `process.env.STAGE5C2_CORE_DIR`、无 Lab 路径；`bin/activate.mjs`/Host 从包内 `lib/stage5c2` 载入 |
| IP-01-02 Native 安全安装：默认 patch 只插管理面，`fs-sandbox`/`sandbox` 保留 | PASS | `lifecycle/logs/dump-config.txt`：`stage5c2-management` + `artifactName`；`fs-sandbox`/`sandbox` 行未被 `disabled` |
| IP-01-03 Enhanced 受控冷启动：intent→停止→consume→overlay→品牌 Provider | PASS | `final-enhanced/lane.jsonl`：`Stage5c2EnhancedFileSystem`/`Stage5c2EnhancedSandboxProvider`，generation 1 |
| IP-01-04 Desired/Effective 分离、pendingRestart、运行期不热换 Provider | PASS | `final-enhanced` 断言 `running_host_stays_native`、`pending_restart_reported`；TUI `Restart required` |
| IP-01-05 版本升级保留 Store/授权，无混合代际 | PASS | `lifecycle-summary.json`：`0.2.0-stage5c2→0.2.1-stage5c2` 后 `installed.version=0.2.1-stage5c2`，storeId 与 grant revision 1 保留 |
| IP-01-06 禁用/卸载写 `uninstalled` marker；重装需显式确认 | PASS | `lifecycle-summary.json`：remove 后重装 `reinstallConfirmationRequired=true`；`confirm-reinstall` 后 false |
| IP-01-07 坏制品/不兼容 schema fail-safe，Native 仍可启动 | PASS | `lifecycle-summary.json`：`requiredCoreSchema:3` 制品 → `core-schema-unsupported` inert；inventory 仍为原生 Provider |
| IP-01-08 无关普通插件真实 v1→v2 HMR | PARTIAL | 未在本轮最终候选重跑；Lab SP-26 `sp26-hmr-probe` v0.1.0→0.2.0 与 `evidence/stage5c2/results/lifecycle` 同源机制，保留为历史证据 |
| IP-01-09 Desktop 重启引导 | NOT_RUN | 本机真实 Desktop 使用真实 profile，无法证明隔离；保留 `restartGuidance` 人工入口与 handoff |
| IP-01-10 坏 overlay/缺依赖/部分初始化恢复 | PARTIAL | 坏 schema 失败恢复 PASS；坏 overlay/缺依赖未在最终候选重跑（Lab SP-26 LD-E-03 为历史证据） |

### IP-02 Identity & Migration

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| IP-02-01 Host-derived ProfileContext、identity/index/authority 一次性 provision | PASS | `fork-final.json`、真实 Host bootstrap；`state.json` 不存授权 |
| IP-02-02 真实 `multi_root_workspace.json` 迁移：`readOnlyRecordedPath`→read-only，`readWrite...`→read-write，`recordedPath` 预览为 read-write 并由用户确认 | PASS | `final-native/lane.jsonl`：3 entries、`ro=read-only`、`rw=read-write`、`inherit=read-write`；sourceHash/planDigest 记录在 lane summary |
| IP-02-03 迁移幂等、不同 source 冲突、崩溃恢复 | PARTIAL | 二次迁移 `alreadyMigrated=true`；不同 source/crash 由 Core pending marker 与 Lab 证据覆盖，未在最终候选注入 kill |
| IP-02-04 Rename/rebind 保持 Store ID 与 authority，copy 拒绝 | PASS | `fork-final.json`：`rename_rebind_preserves_store_id`、`rename_preserves_authority` |
| IP-02-05 Fork 新 Store ID、默认继承有效本地授权 | PASS | `fork-final.json`：`fork_new_store_id`、`fork_inherited_selected_grant` |
| IP-02-06 提交期重读最新源授权，排除撤销/降权 | PASS | `fork-final.json`：`fr03_revoked_grant_not_inherited` |
| IP-02-07 并发身份登记/rename/fork | PASS（登记） | `identity-concurrency.json`：4 个真实子进程并发初始化同 Home 的不同 Profile，4 个 active identity、4 个唯一 storeId |
| IP-02-08 Windows reparse/case-only rename | NOT_RUN | 需要原生 Windows；handoff 保留 |

### IP-03 Registry & Authority

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| IP-03-01 SQLite 唯一授权真源（grants/settings/commits/receipts/projection） | PASS | 真实 Host grant/revoke revision；TUI/CLI 均经同一 use case |
| IP-03-02 生产 Strict IPC：同 UID、非受限 peer、challenge/HMAC、profile/store 绑定 | PASS（macOS）/NOT_RUN（Windows） | TUI Owner + follower probe：`attached=true`、generation/revision 一致；未 capability 的 follower 变更 `capability-required` |
| IP-03-03 Live Owner、第二 Host follower、Owner 崩溃后接管 | PASS | `takeover-summary.json`：第二 Host 为 follower；SIGKILL owner 后 follower→owner（generation 1→2），同 storeId，grant/write/revoke 继续生效 |
| IP-03-04 事务级 Fencing、暂停/事务中 kill、WAL/sidecar 回滚 | PARTIAL | Core `verifyOwner`/marker/fencing 有 Lab AU 证据；最终候选未注入事务中断 |
| IP-03-05 Capability `planDigest` 不可省略且必须精确匹配 | PASS | `capability-final.json`：空 digest `capability-invalid`；错 plan `capability-scope-mismatch` 且 revision 0 |
| IP-03-06 one-shot capability 原子消费 | PASS（并发切片） | `fencing-final.json`：同一 capability 两个并发 grant，恰好 1 fulfilled、1 `capability-used`，revision 只进 1 |
| IP-03-07 DB/WAL/SHM 创建期 0600、目录 0700、危险旧文件 fail-closed | PASS（macOS） | `fencing-final.json`：authority.db/-wal/-shm 600、lease.lock 600、authority 目录 700、identity DB 600 |
| IP-03-08 平台锁/IPC/事务一致 | PARTIAL | macOS POSIX PASS；Linux container-limited 为 Lab 证据；native Linux/Windows NOT_RUN |

### IP-04 Enforcement Integration

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| IP-04-01 Native 保留真实上游 Provider | PASS | `final-native/lane.jsonl`：inventory `SandboxedFileSystem`/`LocalSandboxProvider` |
| IP-04-02 Native fs：grant 后 write 允许，根外拒绝，revoke 后立即拒绝 | PASS | `final-native/lane.jsonl`：write/edit allow；`FS_SANDBOX_DENIED`；revoke 后 denied |
| IP-04-03 Native bash：同一 writable set | PASS | `final-native/lane.jsonl`：extra 内 `OK`；外部 `Operation not permitted` + `sandbox.denied=true` |
| IP-04-04 Enhanced 品牌 fs+sandbox 同时激活，缺失/坏 activation fail closed | PASS | `final-enhanced/lane.jsonl`；provider journal `enhanced-fs-constructed` |
| IP-04-05 Enhanced read-only 下固定 read-write 根仍可写，主根/外部拒绝 | PASS | `final-enhanced`：`read_only_fixed_grant_allowed`；主根/ deny 均 `FS_SANDBOX_DENIED` |
| IP-04-06 Enhanced full-access 下 protected/deny 仍拒绝 | PASS | `final-enhanced`：`protected-home`；granted/primary 允许 |
| IP-04-07 路径替换 → `redirected`，撤销授予 | PASS | `final-enhanced`：grant 后换目录，写 `FS_SANDBOX_DENIED`；`providers.log` code `redirected` |
| IP-04-08 不支持合同显式拒绝，禁止宽松 fallback | PASS | `final-native`：read-only 下 read-write grant 与 protected add 返回 `native-contract-unsupported`、`requiredMode=enhanced`，无写入 |
| IP-04-09 PTY/bash 正向 confinement | PASS（ macOS POSIX，shell PTY） | `pty/pty-probe.json`：真实 `terminal_open`（pid）；`terminal_send` 写 granted 根成功，写未授予/外部路径 `Operation not permitted`；`terminal_read`/`terminal_close` 正常 |
| IP-04-10 跨 Workspace/Host 隔离 | PARTIAL | 独立 Profile store/identity 与 TUI follower 同 Profile PASS；跨 Profile 拒绝仍为 Core/Lab 证据，未在本轮真实 Host 重跑 |
| IP-04-11 edit/apply_patch/move/delete 每个 mutation | PARTIAL | Native 真实 `edit` 在 grant 根内 PASS、根外 `FS_SANDBOX_DENIED`；当前 DSH profile 不挂载 `apply_patch`/`move`/`delete`（`UNKNOWN_TOOL`），未以无效工具调用冒充通过 |

### IP-05 TUI Vertical Slice

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| IP-05-01 固定 TUI 真实 PTY 渲染 Settings 页与五字段 | PASS | `tui-settings-result.json`：真实 node-pty/@xterm/headless；section `Multi-root Workspace` |
| IP-05-02 Desired Mode 编辑、Core 持久化、重启回显 | PASS | `tui-settings-result.json`：编辑后 `desired=enhanced/effective=native`；重启后 TUI `Restart required`、`/multi-root status` 一致 |
| IP-05-03 TUI Owner + follower 持续 IPC，revision 一致 | PASS | `tui-follower-result.json`：`attached=true`；grant 后 grants 可见，revoke 后空；未 capability 变更 `capability-required` |
| IP-05-04 添加 Root→真实工具允许→撤权→拒绝 | PASS（代表性拆分） | TUI 键盘 `/multi-root grant/revoke` 真实提交；同 artifact 的 Host lane 真实 write/bash/PTY allow/deny |
| IP-05-05 revision 一致、贡献清理 | PARTIAL | revision/generation 与 grants 一致 PASS；TUI 卸载后的贡献清理未在最终候选重跑 |
| IP-05-06 非 DSH kernel 安全缺席 | NOT_RUN | 未切换 Claude/Codex kernel；不推断 |

### IP-06 Distribution & Platform

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| IP-06-01 scoped tarball 独立安装并 `--dump-config` 生效 | PASS | `lifecycle/logs/dump-config.txt`；`artifactName` 正确引用 |
| IP-06-02 unscoped tarball 独立安装并真实 Host 运行 | PASS | 全部 final native/enhanced/PTY/TUI lane |
| IP-06-03 双新名/旧名同 Profile 在 Core 激活前拒绝 | PASS | `lifecycle-summary.json`：双装后 `legacy-package-conflict` inert，无 Core owner/grant |
| IP-06-04 旧版本兼容与真实历史数据迁移 | PARTIAL | legacy tarball 生成、冲突拒绝与真实 JSON 迁移 PASS；未用旧 Host 写新数据再升级的完整 v1→v2 旅程 |
| IP-06-05 升级/回滚代际隔离 | PASS（升级）/PARTIAL（回滚） | 升级保留 store/grants；坏制品 fail-safe；未验证 schema-compatible rollback |
| IP-06-06 macOS packed 真机 | PASS | 所有 macOS lane |
| IP-06-07 Linux 原生 | NOT_RUN | 本机无 Linux 宿主；Docker 不可用；需要可复现 handoff |
| IP-06-08 Windows 原生 | NOT_RUN/BLOCKED | 无 Windows 宿主；WSL 不算 Windows |
| IP-06-09 真实 Desktop GUI | NOT_RUN | 运行中的 Desktop 使用真实 profile，不能证明隔离 |

### 计数

| 结果 | 数量 |
| --- | ---: |
| PASS | 36 |
| PARTIAL | 10 |
| BLOCKED | 0 |
| NOT_RUN | 6 |

计数按上表断言行统计；PARTIAL 不升级为 PASS，历史 Lab 证据不替代最终候选未跑项。原 Round 4 的 PTY 正向 BLOCKED 在本轮 macOS POSIX shell PTY 上关闭；平台缺口仍保留。

### 构建、类型、测试与文档门禁

| 命令 | 结果 |
| --- | --- |
| `pnpm build` | PASS（79 files，1.99 MB；build `d63bf8abb55e`，lib `8af73576322f`） |
| `pnpm typecheck` | PASS（host + client；declaration assembly skipped in typecheck-only） |
| `pnpm lint` | PASS（0 error；仅 2 条既有 `require-yield` warning） |
| `pnpm imports:check` | PASS（322 source files；无新 runtime cycle/unresolved/optional-peer leak） |
| `pnpm resources:check` | PASS（81 tasks，0 error；4 条既有 manual applicability warning） |
| `VITEST_MAX_WORKERS=1 vitest run tests/stage5c2-core.spec.ts --maxWorkers=1` | PASS（4/4） |
| `pnpm test` | PASS（4 groups；3369 passed / 423 skipped / 0 failed） |
| `pnpm test:coverage` | PASS（4 组；Statements 71.68% / Branches 66.43% / Functions 74.69% / Lines 75.84%） |
| `pnpm docs:check` | PASS（check-docs / check-docs-format / check-agents 全部退出 0；202 文档，108 legacy 跳过） |
| `pnpm pack:check` | PASS（310 declarations；20 public exports resolve） |
| `pnpm smoke:packed` | PASS（packed 行为电池 136 passed / 0 failed） |
| `pnpm verify:all` | 未重跑；由分项门禁与 CI `gate` 承担 |

### 证据索引

| 资产 | SHA-256 / 位置 |
| --- | --- |
| 证据索引 | [README.md](../../evidence/stage5c2/README.md)、[SHA256SUMS](../../evidence/stage5c2/SHA256SUMS) |
| 候选 READY | [READY.json](../../evidence/stage5c2/results/READY.json) `8bd330642d6ae0515288f2da1c6021e3db419eab08166422f2a6ca409af146f6` |
| 候选 SHA256SUMS | [SHA256SUMS](../../evidence/stage5c2/results/SHA256SUMS) |
| Native fs/edit/bash/PTY-negative lane | [lane.jsonl](../../evidence/stage5c2/results/final-native/lane.jsonl) `be653c8d3e8e749fe407d531b9247b5da43700c478f4ea96c1ee1fae5979a4e8`、[lane-summary.json](../../evidence/stage5c2/results/final-native/lane-summary.json) `a3223ff1939dd89084086c93c23a393ae0af1e75bbb91a49f8f90941554b8de5` |
| Enhanced branded/protected/replacement lane | [lane.jsonl](../../evidence/stage5c2/results/final-enhanced/lane.jsonl) `890a48446a312659e7a536539b0450e10df291e5b09e18d724bda4fb45b99a3c`、[lane-summary.json](../../evidence/stage5c2/results/final-enhanced/lane-summary.json) `567851526c91fba14d96f2cc4c74b0bbb40070996e82aa9b9c2dda04c51a6373`、[providers.log](../../evidence/stage5c2/results/final-enhanced/providers.log) `06ab5d79b19c2e42623e46f812a2abb70c64262ffda539e28544b7c7001bc2ef` |
| Lifecycle | [lifecycle-summary.json](../../evidence/stage5c2/results/lifecycle/lifecycle-summary.json) `9b8bbd9bdd7682669c6ea4a0295b156fad68edf438a82f106a7c2e9b069477b2` |
| Owner 崩溃接管 | [takeover-summary.json](../../evidence/stage5c2/results/takeover/takeover-summary.json) `44e857d6c9dd61adb6530716fbdcb14fec3af0d584639619e64e5d8baadc339d` |
| PTY 正向 confinement | [pty-probe.json](../../evidence/stage5c2/results/pty/pty-probe.json) `7490ea6d4669472a26e523ea8ce1c9abea25cd63cc0431f7aa637fd16ba39d67` |
| 能力负路径 | [capability-final.json](../../evidence/stage5c2/results/capability-final.json) `50b88730c3fdb61f5619a6492aa33f1f395596fe00c8946884c201e1ba34994b` |
| One-shot/失权/文件保护 | [fencing-final.json](../../evidence/stage5c2/results/fencing-final.json) `7c79fbd7f1bd0be8b6f78768a5cff4983b81eaf8bf1ea39d45b3304a39752d5a` |
| 并发身份登记 | [identity-concurrency.json](../../evidence/stage5c2/results/identity-concurrency.json) `b3bbbd92a3909b9ab6ccdf59e1191b51db2ddfc2bc01727ad33dad14f83b1d01` |
| Identity/Fork/Rename | [fork-final.json](../../evidence/stage5c2/results/fork-final.json) `91f26b5979fd7489ee6aea20fb487da6a954107e6c3dda6f78f0474bd771bfb5` |
| TUI Settings/持久化 | [tui-settings-result.json](../../evidence/stage5c2/results/tui-settings-result.json) `ccaa1190752406ed1a5d6f326f0eba3152b7bac3d38cc9475c09120b54eac407` |
| TUI Owner/Follower | [tui-follower-result.json](../../evidence/stage5c2/results/tui-follower-result.json) `f9099e926b1fca16d4d87f878beeff50748509fec54b6228caf152bed5c2c253` |
| 全量 INV 处置 | [inv-dispositions.tsv](../../evidence/stage5c2/results/inv-dispositions.tsv) `b5546d03dd83d98a3eecbf61405d22b77e671e22cc3d05efcc93e2d7c746f186` |
| Lab Round 4 Final | `../dsh-multi-root-workspace-lab/reports/round4-final-closure.md`（只读参考，不是本候选通过证据） |

复现主命令（所有 `HOME`/`DSH_HOME` 均为独立临时目录；`DSH` 指固定 `0.2.2-rc.5`）：

```sh
# 双发行
pnpm build
node scripts/stage5c2/build.mjs --no-build
# Core 负路径 / identity-fork / fencing / 并发身份
U="$PWD/dist/stage5c2/build/unscoped"; ART="dist/stage5c2/dsh-plugin-multi-root-workspace-0.2.0-stage5c2.tgz"; OUT=evidence/stage5c2/results
for lane in capability fork fencing identity-concurrency; do node evidence/stage5c2/harness/$lane-lane.mjs "$U"; done
node evidence/stage5c2/harness/native-lane.mjs   --artifact "$ART" --out "$OUT/final-native"   --dsh-bin "$DSH"
node evidence/stage5c2/harness/enhanced-lane.mjs --artifact "$ART" --out "$OUT/final-enhanced" --dsh-bin "$DSH"
node evidence/stage5c2/harness/takeover-lane.mjs --artifact "$ART" --out "$OUT/takeover"       --dsh-bin "$DSH"
node evidence/stage5c2/harness/pty-probe.mjs     --artifact "$ART" --out "$OUT/pty"            --dsh-bin "$DSH"
node evidence/stage5c2/harness/lifecycle-lane.mjs --scoped dist/stage5c2/dsh-electron-dsh-plugin-multi-root-workspace-0.2.0-stage5c2.tgz --unscoped "$ART" --staged dist/stage5c2/build/scoped --out "$OUT/lifecycle" --dsh-bin "$DSH"
# TUI：固定 TUI 源码与 node-pty/@xterm/headless；SP28B driver 只读参考
node evidence/stage5c2/harness/tui-lane.mjs --tui-tgz <tui.tgz> --artifact "$ART" --out "$OUT/tui" --dsh-bin "$DSH" --dsh-install <dsh-install> --tui-source <dsh-tui-src> --driver <SP-28B>/scripts/tui-pty-driver.mjs
```

## 限制与未验证项

- **平台**：Windows 原生、Linux 原生、真实 Desktop GUI 未运行；Linux 只有 Lab container-limited 历史证据，不能写成原生通过。
- **TUI**：固定 TUI 的 npm tarball ↔ source pin 映射仍 UNPROVEN；非 DSH kernel、全量 77 INV/8 parity、托管 Dialog ceiling 未验收。
- **PTY**：macOS POSIX `terminal_open`（shell 后端）真实打开并执行；`terminal_open type=bash` 返回 `NO_BACKEND`，不作为通过。正向 confinement 已由真实文件写入/拒绝验证，但 Windows/Linux PTY 未运行。
- **Enhanced 冷启动前置**：全新 `DSH_HOME` 上 `activate.mjs` 返回 `context-missing`，需要先真实启动一次该 Profile 的 Host 创建 ProfileContext，再停止并激活；该引导步骤尚未自动化，是本轮发现的可用性缺口。
- **Native 合同**：新默认组合保留上游 Provider，Files/Search/Skills/LSP 尚未路由到新 Core；`native-contract-unsupported` 显式拒绝 read-only 下 fixed-rw 与 full-access 下 protected，不静默放宽。该行为与 AS-IS `INV-LOCAL-007` 的品牌默认不同，属于 Stage 5C.2 限定 PoC，未改写合同。
- **同 UID 恶意代码**：Core 继续采用 D04 威胁模型；不承诺抵抗直接改写 SQLite 的任意同 UID 代码。
- **external volume**：macOS external volume 重挂载会改变 `dev`，触发 identity/index `*-replaced` fail-closed 假阳性；本轮用 `/tmp` `DSH_HOME` 规避，产品处置待定。
- **HMR**：未在本轮最终候选重跑；Lab SP-26 v0.1.0→0.2.0 证据保留为 PARTIAL。
- **迁移**：`recordedPath`（inherit）在固定 Core 中只能映射为 read-write；迁移通过显式 `/multi-root migrate` 与 plan digest 由用户确认，不自动执行。
- **全量门禁**：`pnpm test`（3369 passed / 423 skipped）、`pnpm docs:check`、`pnpm resources:check`、`pnpm imports:check`、`pack:check`、`smoke:packed` 与分组 coverage 见上/下；这是本机证据，不替代 CI `gate`。

### G-R4 重判

| G-R4 | 原判定 | 本阶段重判 | 依据 / 保留 |
| --- | --- | --- | --- |
| G-R4-01 | PARTIAL | PARTIAL | 支持入口（Native/Enhanced/TUI/PTY）与能力边界实测；Files/Search/Skills/context 新 Core 路由仍为未批准偏离 |
| G-R4-02 | PASS | PASS | 自包含 packed、Native 安全安装、Enhanced 冷启动、升级/禁用/坏 schema 失败恢复（macOS POSIX） |
| G-R4-03 | PASS | PASS | 单制品双发行、双包装 Core 激活前拒绝、升级代际 |
| G-R4-04 | PARTIAL | PARTIAL | POSIX identity/rename/fork/FR-03 PASS；Windows reparse/case NOT_RUN |
| G-R4-05 | PASS | PARTIAL | 创建期保护/原子 capability/live lease/takeover/strict IPC macOS PASS；native Linux/Windows 未跑 |
| G-R4-06 | PARTIAL | PASS（代表性） | TUI Settings 编辑/持久化/重启回显、grant/revoke、Owner/Follower；清理与非 DSH kernel 仍 PARTIAL/NOT_RUN |
| G-R4-07 | PARTIAL | PASS（代表性） | TUI Owner + follower + 真实工具 allow/deny（同 artifact，拆分 lane） |
| G-R4-08 | PARTIAL | PARTIAL | macOS packed PASS；Linux/Windows/Desktop 仍缺 |
| G-R4-09 | PASS | PASS | 本报告 + 断言矩阵 + 证据索引 + 保留项；未覆盖项未升级 |

### 受影响 INV 追踪

| INV | 本阶段影响 | 证据状态 |
| --- | --- | --- |
| INV-LOCAL-001/002 | 授权目标/可写集合由 SQLite Core 的 `grantRoot`/`admit`/`writableRoots` 重新执行 | 真实 fs/bash/edit/PTY allow/deny/revoke PASS；保留 AS-IS 合同未改写 |
| INV-LOCAL-003/007 | Native 默认不再品牌替换；空根直通与品牌门禁的 AS-IS 合同保持不变 | 新行为作为 Stage 5C.2 限定 PoC 记录，未升级为合同 |
| INV-LOCAL-009 | 单 Owner、Strict IPC、follower、接管、失权拒绝 | macOS PASS；Windows/Linux 未跑 |
| INV-REG-001/003/007/008 | SQLite 单写路径/身份键/Live Owner/命令与 UI 同 use case | 迁移、TUI、Host lane、并发身份、接管 PASS；事务中 kill/平台仍 PARTIAL |
| 其余 77 INV | 逐条状态在 [inv-dispositions.tsv](../../evidence/stage5c2/results/inv-dispositions.tsv)：9 条本阶段直接重证（R）、10 条仅 AS-IS 全量回归（A）、58 条新制品未挂载/未重证（N） | 不声明新制品覆盖；AS-IS 回归不等于新 Core 路由通过 |

## 后续事项

1. **Stage 5D Readiness**：无条件 **NOT READY**；限定 macOS POSIX + 指定 TUI 代表性切片 **READY WITH CONDITIONS**。维护者需书面接受平台/合同保留项，或补齐 Windows/Linux/Desktop 与 Files/Search/Skills/LSP 路由后再提升。
2. 安全关键缺口不得作为普通技术债延期：Windows/Linux 原生锁/IPC/文件保护、真实 Desktop 隔离、事务中 kill 与 HMR 重跑需要独立平台 lane。
3. 本机已跑 `pnpm test`、`pnpm test:coverage`、`pack:check`、`smoke:packed`；仍应由 CI `gate` 对同一提交给出最终验收。
4. external-volume `dev` 重挂载假阳性需要产品决策（rebind 指引或更稳定的卷身份）。
5. 未获授权不 commit/push/tag/release、不发布 npm、不合并 develop、不进入 Stage 5D/6。
