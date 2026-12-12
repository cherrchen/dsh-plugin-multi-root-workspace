---
schema: 1
id: report-2026-12-12-stage-5c2-final-closure
type: report
status: recorded
lang: zh
date: 2026-12-12
baseline: 38b4aba52f21d5c4280607cf9ed03212b4e4678e
result: pass-with-limitations
---

# Stage 5C.2 Final Closure 验证报告

## 范围与结论

本报告记录维护者接受 Stage 5C.2 主体实验（PASS WITH LIMITATIONS）后批准的有限收尾。核心变更：统一 SQLite Registry 三态授权 `inherit / read-only / read-write`；Enhanced 保留完整三态语义；Native 将 `inherit` 运行时映射为 `read-write`，显式 read-only 不放宽；模式切换只改 Effective Grant，不改 Stored Grant；旧 Registry 无损迁移；Native 失权/撤权即时撤权；真实 HMR、事务/迁移崩溃恢复、坏 overlay 恢复、兼容回滚与双发行等价性。

结论：**FC-01、FC-02、FC-03 与 FC-05 的 macOS 工程门禁取得最终候选的真实证据；FC-04 的 TUI Settings/Follower 通过，但 Web Owner + TUI Follower 同一运行链路 BLOCKED。** 无条件 Stage 5D Readiness 仍为 **NOT READY**；限定 macOS POSIX + 指定 TUI 的结论需维护者接受平台与 Web 链路保留项后方可称 **READY WITH CONDITIONS**。52 项 IP 重判为 **38 PASS / 8 PARTIAL / 0 BLOCKED / 6 NOT_RUN**；另有一项 FC-04 链路 BLOCKED（不计入原 52 项）。

## 验证环境

| 项 | 值 |
| --- | --- |
| 仓库 / 分支 / HEAD | `dsh-multi-root-refactor-poc` / `feat/refactor-poc` / `38b4aba52f21d5c4280607cf9ed03212b4e4678e` |
| 主机 | macOS 15.8 (24H23) arm64；Node `v24.22.3`；pnpm `11.25.0`；`node:sqlite` 3.54.1 |
| DSH | `0.2.2-rc.5`（Lab `tooling/dsh-0.2.2-rc.5`；TUI 通过 PATH 使用同一 install） |
| TUI | `@deepseek-harness-tui/dsh-tui` `0.20.2`，source pin `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0`；npm↔source 映射 UNPROVEN |
| 隔离 | 每个 lane 独立 `HOME`/`DSH_HOME`/Profile/control 目录；证据中的用户绝对路径脱敏为 `<repo>`/`<tmp>`/`<home>` |
| 候选 | scoped `41750c2f92db78266bf66062113c6607475900d69123efd141e282efc3d7086f`（installed `d74eaa07d8305cbefd50382a89c774cfe06be76f2f57cd0d52cb6016165d8e77`，core `90b4e4ab1965f52edf657cae416b18199abc69c4ed13fadbebd44b772db9b5a2`） |
| 候选 | unscoped `b643691df990a2165fab5e98e22c0939b263951d3b090f80c16f3d16f8fba5ea`（installed `9bc3917760bb29d543e3fb19878cc44658d5a6978a4a3c3028b1f7a4f4baf0c9`，core `61dfb353fb78efe8ba6d49b53b7f6662701574f2d7658b04cba1863d5e4af311`） |
| legacy | `53298f85a8022887aa51815e2955754e27ccf4b8aebcbd8a7c2d1e9328a41edb` |
| READY | [READY.json](../../evidence/stage5c2/results/READY.json) `b6d4210cdf8d8bc395a8a83923a08e2d16f2797a3beae351f0b76c280d9b9547` |

## 结果与证据

### FC-01 Lifecycle & Distribution

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| 真实 HMR v1→v2（同一 Host，无重启） | PASS | `hmr-summary.json`：v1 `0.1.0` → 安装 v2 后仍 `0.1.0` → profile reload 后 `0.2.0`；apply 2、dispose 1；pid 不变 |
| 坏 overlay/缺失依赖恢复 | PASS（部分初始化未注入） | `recovery-summary.json`：缺包 overlay 记录 `did not activate`/`ERR_MODULE_NOT_FOUND`，品牌 Provider 仍生效；同一制品 Native 重启成功，store/grant 保留 |
| Enhanced→Native 往返 | PASS | `lifecycle-summary.json`：effective enhanced→native；两次状态中 stored grants 完全一致 |
| 兼容回滚 | PASS | `lifecycle-summary.json`：0.2.1→0.2.0，storeId 与 grant revision 保留 |
| scoped 真实 Host 授权与激活 | PASS | `lifecycle-summary.json`：scoped 安装、dump-config、Native grant、Enhanced 冷启动均成功 |
| 双制品规范化等价 | PASS | `equivalence-summary.json`：lib/bin 文件集与字节一致；默认 patch/activation 归一化后一致；core-manifest 非身份项一致 |

### FC-02 Identity & Authority

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| 三态无损迁移 | PASS | `final-native`/`transaction-summary.json`：`recordedPath→inherit`、`readOnly→read-only`、`readWrite→read-write`；直接写 inherit 允许、read-only 拒绝 |
| 双模式映射与往返 | PASS | `final-native`：Native inherit 可写、read-only 拒绝；`final-enhanced`：workspace-write inherit 可写、read-only 会话 inherit 拒绝、显式 read-write 仍可写；`stored_access_survives_mode_switch` |
| 迁移冲突与崩溃恢复 | PASS | `transaction-summary.json`：迁移中 SIGKILL 后 `migration-pending` fail-closed；重试完成；不同 source `legacy-conflict` |
| 事务中断/提交后通知前恢复 | PASS | `transaction-summary.json`：COMMIT 后、通知前 SIGKILL；重开 revision 1、commit/receipt 各 1、admit 正常 |
| 旧代际拒绝 | PARTIAL | `fencing-final.json` 的 disposed handle 拒绝与 takeover generation 前进通过；未构造“仍存活的旧 generation owner”独立负路径 |
| DB/WAL/SHM 创建期保护 | PASS | `fencing-final.json` 600/700；`transaction-summary.json` 重开后 DB 仍 600 |

### FC-03 Enforcement Safety

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| Native 撤权即时拒绝 | PASS | `takeover-summary.json`：follower 收到 owner revoke 事件后同步撤销 writable-root 绑定，紧接写入 `FS_SANDBOX_DENIED`；`final-native` revoke 后 deny |
| 断连/Owner 死亡且尚未接管 | PASS（实现）/PARTIAL（观测窗口） | follower `onClose` 同步撤权并触发接管；`takeover-summary.json` 记录 owner 死亡、generation 前进及后续 allow/deny；本轮查询 role 时已接管，未把该写入归因于 stale follower |
| Enhanced 策略异常无宽松 fallback | PARTIAL（代码/负路径） | `sandboxPolicyFor` 无 catch-and-continue；authority 不可用抛错；full-access 下显式 read-only 强制收窄并拒绝写入；未注入 authority 异常作为独立负路径 |
| 路径替换 | PASS | `final-enhanced`：`redirected` 后写 `FS_SANDBOX_DENIED` |
| 逐根逐工具限制 | PASS | Native/Enhanced write/edit/bash/PTY；read-only/inherit/read-write 三态逐根验证 |
| 混合模式 Host / 跨 Workspace | PARTIAL | 同 Profile Native/Enhanced 由 takeover 与双 host 证据覆盖；跨 Profile 拒绝仍为 Core/Lab 证据，未在本轮真实 Host 重跑 |

### FC-04 TUI Integration

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| Settings 渲染/编辑/持久化/重启回显 | PASS | `tui-settings-result.json`：真实 PTY；`desired=enhanced/effective=native`，重启后 `Restart required` |
| TUI Owner/Follower revision 与三态命令 | PASS | `tui-follower-result.json`：grant `inherit` 后 follower 可见，`/multi-root status` 显示 `"access":"inherit"`，revoke 后清空 |
| Web Owner + TUI Follower 同一链路 | **BLOCKED** | 固定 TUI 启动器硬编码 `dsh-tui` profile；Web/TUI profile 不共享 Store；无模型凭据无法在 TUI 内发起真实工具调用。手交见 `handoff/web-owner-tui-follower.md` |
| 卸载清理/非 DSH Kernel | NOT_RUN | 未在最终候选重跑；不推断 |

### FC-05 Platform & Gates

| 项 | 结果 | 证据 |
| --- | --- | --- |
| macOS packed lane | PASS | Native/Enhanced/Lifecycle/Takeover/PTY/HMR/Transaction/Recovery/TUI 全部通过 |
| Linux 原生 | NOT_RUN | 无 Linux 宿主、Docker 不可用；`handoff/linux-native.sh` |
| Windows 原生 | NOT_RUN/BLOCKED | 无 Windows 宿主；WSL 不算 Windows；`handoff/windows-native.ps1` |
| 隔离 Desktop | NOT_RUN | Desktop 使用真实 profile，未证明隔离；`handoff/desktop-and-tui.md` |
| 工程门禁 | 见下表 | build/typecheck/lint/imports/resources/docs/test/coverage/pack/packed smoke |

### 52 项 IP 重判

| IP | 结果 | 依据 |
| --- | --- | --- |
| IP-01-01 | PASS | 自包含 packed，无 Lab/Core env 依赖 |
| IP-01-02 | PASS | Native-safe default patch |
| IP-01-03 | PASS | Enhanced 冷启动（scoped） |
| IP-01-04 | PASS | Desired/Effective/pending |
| IP-01-05 | PASS | 升级+回滚保留 store/grant |
| IP-01-06 | PASS | 卸载 marker/重装确认 |
| IP-01-07 | PASS | 坏 Core schema inert，Native 可启动 |
| IP-01-08 | PASS | 真实 v1→v2 HMR |
| IP-01-09 | NOT_RUN | Desktop 隔离 |
| IP-01-10 | PARTIAL | 坏 overlay/缺依赖恢复；部分初始化未注入 |
| IP-02-01 | PASS | Host-derived ProfileContext |
| IP-02-02 | PASS | 三态无损迁移 |
| IP-02-03 | PASS | 幂等/冲突/崩溃 pending |
| IP-02-04 | PASS | Rename/rebind |
| IP-02-05 | PASS | Fork 新身份/继承 |
| IP-02-06 | PASS | FR-03 撤销排除 |
| IP-02-07 | PASS | 并发身份登记 |
| IP-02-08 | NOT_RUN | Windows reparse/case |
| IP-03-01 | PASS | SQLite 唯一真源 |
| IP-03-02 | PASS | Strict IPC |
| IP-03-03 | PASS | Live Owner/接管 |
| IP-03-04 | PARTIAL | 事务 kill/迁移崩溃 PASS；WAL 回滚与旧代际独立负路径未注入 |
| IP-03-05 | PASS | planDigest 强制 |
| IP-03-06 | PASS | one-shot 原子消费 |
| IP-03-07 | PASS | DB/WAL/SHM/lease 0600 |
| IP-03-08 | PARTIAL | macOS PASS；Linux/Windows NOT_RUN |
| IP-04-01 | PASS | Native 上游 Provider |
| IP-04-02 | PASS | fs allow/deny/revoke |
| IP-04-03 | PASS | bash allow/deny |
| IP-04-04 | PASS | Enhanced 品牌 Provider |
| IP-04-05 | PASS | read-only 固定 read-write 根 |
| IP-04-06 | PASS | full-access protected/read-only |
| IP-04-07 | PASS | 路径替换 redirected |
| IP-04-08 | PASS | Native 显式拒绝 |
| IP-04-09 | PASS | 真实 PTY 正向 confinement |
| IP-04-10 | PARTIAL | 独立 Profile/Store PASS；跨 Profile 未重跑 |
| IP-04-11 | PARTIAL | edit PASS；apply_patch/move/delete 未挂载 |
| IP-05-01 | PASS | Settings 五字段 |
| IP-05-02 | PASS | 编辑/持久化/重启 |
| IP-05-03 | PASS | Owner/Follower revision |
| IP-05-04 | PARTIAL | TUI 命令+Host 工具 allow/deny；非同一 TUI 运行链路 |
| IP-05-05 | PARTIAL | revision/清理未在最终候选重跑 |
| IP-05-06 | NOT_RUN | 非 DSH kernel |
| IP-06-01 | PASS | scoped 安装/dump-config |
| IP-06-02 | PASS | unscoped 真实 Host |
| IP-06-03 | PASS | 双名冲突 |
| IP-06-04 | PARTIAL | legacy tarball/迁移 PASS；旧 Host 完整旅程未跑 |
| IP-06-05 | PASS | 升级+兼容回滚 |
| IP-06-06 | PASS | macOS packed |
| IP-06-07 | NOT_RUN | Linux 原生 |
| IP-06-08 | NOT_RUN | Windows 原生 |
| IP-06-09 | NOT_RUN | 真实 Desktop |

### G-R4 重判

| G-R4 | 本阶段 | 依据 |
| --- | --- | --- |
| G-R4-01 | PARTIAL | 支持入口与能力边界实测；Files/Search/Skills 新 Core 路由未迁移 |
| G-R4-02 | PASS | 自包含、Native 安装、Enhanced 冷启动、升级/回滚/坏 schema/HMR |
| G-R4-03 | PASS | 单制品双发行、双名互斥、升级/回滚代际 |
| G-R4-04 | PARTIAL | POSIX identity/rename/fork/FR-03；Windows NOT_RUN |
| G-R4-05 | PARTIAL | 三态/迁移/事务/接管/创建期保护 macOS PASS；Linux/Windows/WAL 回滚未跑 |
| G-R4-06 | PARTIAL | TUI Settings/Follower PASS；Web 链路 BLOCKED、清理/非 DSH kernel 未跑 |
| G-R4-07 | PARTIAL | TUI Owner+Follower 与真实工具拆分证据；Web Owner 同一链路 BLOCKED |
| G-R4-08 | PARTIAL | macOS packed PASS；Linux/Windows/Desktop 缺 |
| G-R4-09 | PASS | 报告+矩阵+证据索引；未覆盖项未升级 |

### 受影响 INV

| INV | 影响 | 状态 |
| --- | --- | --- |
| INV-LOCAL-001/002 | 三态存储、Native inherit→read-write、显式 read-only 不放宽 | 真实 fs/bash/edit/PTY allow/deny/revoke PASS；AS-IS 合同未改写 |
| INV-LOCAL-003/007 | Native 默认不品牌替换；空根/品牌门禁保持 | 作为 Stage 5C.2 限定记录，不升级为合同 |
| INV-LOCAL-009 | 单 Owner、Strict IPC、follower、接管、失权拒绝 | macOS PASS；事件同步撤权 |
| INV-REG-001/003/007/008 | SQLite 单写路径/身份键/Live Owner/同 use case | 迁移、事务、TUI、Host、接管 PASS；平台/WAL 回滚 PARTIAL |
| 其余 77 INV | [inv-dispositions.tsv](../../evidence/stage5c2/results/inv-dispositions.tsv)：9 R / 10 A / 58 N | 不声明新制品全量覆盖 |

### 工程门禁

| 命令 | 结果 |
| --- | --- |
| `pnpm build` | PASS（`da2c534eb108`；lib `c42de013fd87`） |
| `pnpm typecheck` | PASS |
| `pnpm lint` | PASS（0 error；2 条既有 warning） |
| `pnpm imports:check` | PASS |
| `pnpm resources:check` | PASS（81 tasks，0 error） |
| `pnpm docs:check` | PASS（见最终执行） |
| `vitest tests/stage5c2-core.spec.ts` | PASS（6/6） |
| `pnpm test` | PASS（4 groups；3371 passed / 423 skipped / 0 failed） |
| `pnpm test:coverage` | PASS（4 组；Statements 71.68% / Branches 66.43% / Functions 74.69% / Lines 75.84%） |
| `pnpm pack:check` | PASS（310 declarations；20 public exports resolve） |
| `pnpm smoke:packed` | PASS（136 passed / 0 failed） |

### 证据索引

| 资产 | SHA-256 |
| --- | --- |
| [README.md](../../evidence/stage5c2/README.md) / [SHA256SUMS](../../evidence/stage5c2/SHA256SUMS) | 全树索引 |
| [native lane summary](../../evidence/stage5c2/results/final-native/lane-summary.json) | `2188a759d9b72a1c030c7d8d261b30f704fdaebccd054b1c91d91088f9ba1292` |
| [enhanced lane summary](../../evidence/stage5c2/results/final-enhanced/lane-summary.json) | `f74c6b340e39b7c75b5334ac3caf77d9008f258c8c50d1d5b54a12abaf7cf178` |
| [lifecycle summary](../../evidence/stage5c2/results/lifecycle/lifecycle-summary.json) | `bf319a4f040e83a5a1994d4a2f23fafcdc6c350220b98538bf395a2b7e46462b` |
| [takeover summary](../../evidence/stage5c2/results/takeover/takeover-summary.json) | `575ab7320f224a3cc583acc4587ed7d7e884e4de003558967aa10ec40ba31c14` |
| [PTY probe](../../evidence/stage5c2/results/pty/pty-probe.json) | `af6820c3d3bc7567d7b224d16a30adc7126c30192f3bb42bcab06debeb2a4990` |
| [transaction summary](../../evidence/stage5c2/results/transaction/transaction-summary.json) | `d8394bdb251d99b31421b8df69cba3ca475956687f9189aa4e9238a827de59f3` |
| [recovery summary](../../evidence/stage5c2/results/recovery/recovery-summary.json) | `3a6e43bff1620ca59632595c8e17cf8ef15c9b4fdd24a6e41ba4566e296e932f` |
| [HMR summary](../../evidence/stage5c2/results/hmr/hmr-summary.json) | `124c0035af8983687c9eab8dd0efcc46e82b32adde161c59a5abd1f55ca331c1` |
| [equivalence summary](../../evidence/stage5c2/results/equivalence/equivalence-summary.json) | `0ab30dba21528b6590bce82820e3c4cad13882dff096d51e83e9cfb58711d97a` |
| [TUI settings](../../evidence/stage5c2/results/tui-settings-result.json) | `c584bed07170f85e4d14ea81bbee90ff4d1dea3f5f8fe208c74a9535662524b3` |
| [TUI follower](../../evidence/stage5c2/results/tui-follower-result.json) | `8d5588ca02371b651a935b776f69c412a69eb363e14dbd0f6208ba02c54c639a` |


### 复现主线

```sh
DSH=<pinned dsh 0.2.2-rc.5>; ART=dist/stage5c2/dsh-plugin-multi-root-workspace-0.2.0-stage5c2.tgz; OUT=evidence/stage5c2/results
pnpm build && node scripts/stage5c2/build.mjs --no-build
node evidence/stage5c2/harness/equivalence-lane.mjs --scoped dist/stage5c2/build/scoped --unscoped dist/stage5c2/build/unscoped --out "$OUT/equivalence"
for lane in capability fork fencing identity-concurrency; do node evidence/stage5c2/harness/$lane-lane.mjs dist/stage5c2/build/unscoped; done
node evidence/stage5c2/harness/native-lane.mjs   --artifact "$ART" --out "$OUT/final-native"   --dsh-bin "$DSH"
node evidence/stage5c2/harness/enhanced-lane.mjs --artifact "$ART" --out "$OUT/final-enhanced" --dsh-bin "$DSH"
node evidence/stage5c2/harness/lifecycle-lane.mjs --scoped dist/stage5c2/dsh-electron-dsh-plugin-multi-root-workspace-0.2.0-stage5c2.tgz --unscoped "$ART" --staged dist/stage5c2/build/scoped --out "$OUT/lifecycle" --dsh-bin "$DSH"
node evidence/stage5c2/harness/takeover-lane.mjs --artifact "$ART" --out "$OUT/takeover" --dsh-bin "$DSH"
node evidence/stage5c2/harness/pty-probe.mjs --artifact "$ART" --out "$OUT/pty" --dsh-bin "$DSH"
node evidence/stage5c2/harness/transaction-lane.mjs --package dist/stage5c2/build/unscoped --out "$OUT/transaction"
node evidence/stage5c2/harness/recovery-lane.mjs --staged dist/stage5c2/build/scoped --out "$OUT/recovery" --dsh-bin "$DSH"
node evidence/stage5c2/harness/hmr-lane.mjs --artifact "$ART" --fixture ../dsh-multi-root-workspace-lab/experiments/SP-26/fixtures/hmr-probe --out "$OUT/hmr" --dsh-bin "$DSH"
node evidence/stage5c2/harness/tui-lane.mjs --tui-tgz <tui.tgz> --artifact "$ART" --out "$OUT/tui" --dsh-bin "$DSH" --dsh-install <dsh-install> --tui-source <dsh-tui-src> --driver ../dsh-multi-root-workspace-lab/experiments/SP-28B/scripts/tui-pty-driver.mjs
```

## 限制与未验证项

- **FC-04 Web 链路 BLOCKED**：固定 TUI 启动器硬编码 `dsh-tui` profile，Web/TUI profile 不共享 Store；无模型凭据无法在 TUI 内发起真实工具调用。不得以拆分 lane 记为 PASS。
- **平台**：Linux/Windows/真实 Desktop 未运行；Docker 不可用，WSL 不算 Windows；手交脚本保留。
- **事务**：COMMIT 后/迁移中 kill 已实测；SQLite 事务内 WAL 回滚、旧 generation 存活 owner 独立负路径未注入。
- **Native 三态限制**：read-only 会话下 inherit/read-write 固定根、full-access 下显式 read-only 均显式拒绝；不静默放宽。
- **TUI**：npm tarball ↔ source pin 映射 UNPROVEN；非 DSH kernel、托管 Dialog ceiling 未验收。
- **混合模式/跨 Profile**：同 Profile 双 host 有证据；跨 Profile 拒绝仍为 Core/Lab 证据。
- **同 UID 恶意代码**：沿用 D04 威胁模型，不承诺抵抗直接改写 SQLite。
- **external volume**：macOS `dev` 重挂载会触发 `*-replaced` 假阳性，本轮用 `/tmp` 规避，产品处置待定。

## 后续事项

1. 维护者需书面接受平台（Linux/Windows/Desktop）与 FC-04 Web 链路保留项，方可把限定范围表述为 READY WITH CONDITIONS；否则维持 NOT READY。
2. 安全关键缺口不得作为普通技术债延期；Web+TUI 同 Store 链路需要 TUI profile 可配置或 Web/TUI 共 profile 的受控方案（ALIGN 后实施）。
3. 由 CI `gate` 对同一提交给出最终验收；本机通过不替代 CI。
4. 未获授权不 commit/push/tag/release、不发布 npm、不合并 develop、不进入 Stage 5D/6。
