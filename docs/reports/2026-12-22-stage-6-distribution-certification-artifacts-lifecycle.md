---
schema: 1
id: report-2026-12-22-stage-6-distribution-certification-artifacts-lifecycle
type: report
status: recorded
lang: zh
date: 2026-12-22
baseline: f7e1e99e90062709c82f233a5e5871cb3e879d36
result: blocked
---

# S6-6B/C/H 双制品、生产隔离与升级回滚实施报告（工作树候选）

## 范围与结论

本轮基于分支 `feat/refactor-distribution-certification`、HEAD `f7e1e99e90062709c82f233a5e5871cb3e879d36` 的未提交工作树，专项实施 S6-6B（双完整发行制品）、S6-6C（生产隔离与 packed 安全）、S6-6H（升级、迁移、回滚与兼容），以最新 S6-6A/D 生产入口迁移为基线。未修改上游 deepseek-harness、冻结目标、已接受 ADR、验收分母、历史迁移签认或 repo 发布版本；未提交、未推送、未打 Tag、未发布，也未将 S6-6 写入 accepted。

**结论：S6-6B/C/H 的可本地执行实现、测试与真实制品验证已完成本轮范围；S6-6 仍为 BLOCKED。** 本机只有 Darwin 24.6.0 / Node 24.22.3；未取得三平台同提交 CI `gate`、19 个真实 Host 认证目标、TUI 精确 npm 制品与源码映射，或最终提交候选 SHA/Git tree。当前工作树为 dirty 状态（report 生成时 `source.dirty=true`），以下所有证据只绑定该工作树及真实构建出的两个本地 tgz，不能当作正式发布或阶段关闭证据。

## 验证环境

- 主机：macOS arm64（Darwin 24.6.0），Node `24.22.3`，pnpm `11.25.0`。
- 仓库状态：分支 `feat/refactor-distribution-certification`，HEAD `f7e1e99e90062709c82f233a5e5871cb3e879d36`，工作树未提交且 dirty。全部结果为本机真实执行；未触发同提交 CI，未做跨平台/真实 Host 认证。

## 结果与证据

### 真实双制品身份

最终本地生产构建与双制品由 `node scripts/build-artifacts.mjs --json` 从同一次不可变 `lib/` 生成：

| 项 | 值 |
| --- | --- |
| 工作树 HEAD / tree | `f7e1e99e90062709c82f233a5e5871cb3e879d36` / `17eb7cf4fa0d8f028a580d28088d1f4045524a2b`（dirty） |
| 构建目录 | `.engineering/artifacts/dual/d55de680cb2c2013ff733973ae36e589a571a3f1a9789f671b4cc560259d4128/` |
| build key | `d55de680cb2c2013ff733973ae36e589a571a3f1a9789f671b4cc560259d4128` |
| inputDigest / sourceDigest | `6cfbff266ed48402a04f50ba203dcbe0a56f84ee55725932d8713b442b19c4d5` / `43d0107044b479a6c7204f3f3047ed91bd49cb21c7c8e06fe6b02210f02ba2a0` |
| libDigest | `c56ecbefc5308da107a327f2367a13747f953c9c69970a341bcfd5380af81e82` |
| scoped tgz | `@dsh-electron/dsh-plugin-multi-root-workspace@0.1.26`；sha256 `7d5f32f238eba02695076e94778065e355533c3f529d8313fba7434888717c77`；1,904,978 bytes |
| alias tgz | `dsh-plugin-multi-root-workspace@0.1.26`；sha256 `f65ccd5652fe524692cbf58e5aed7e4f8b07ba7189d34435012ef6ca3d2135d2`；1,904,967 bytes |
| 归一化清单 | 435 成员；Core 摘要 `359e114048f4cf2035656232c95a952c18b1ababd549280ec244584242bf96d1` |
| 允许差异 | 仅 `package/package.json`、`package/cordis.patch.yml`、`package/lib/client.js`；类型/模式/大小/摘要归一比较通过 |
| 溯源 metafile | host `b56679ac6af570e44ed6810d3f274f00228e7bed3e2cc095c8a76d90b2da2f2e`（23 entries / 86 chunks / 287 modules）、wsl-bridge `2681891cec00355ef448d3ee440fc222fe22628f00498df32b3f7d3e6f8fb803`（1/1/47）、client `a5fc296a3f90eb42b951b7a36c107a963aa8e4013720736c83de0b23f04cd890`（1/1/149） |
| 依赖图 / 隔离 | `moduleCount=421`、`testModules=0`、隔离检查 3/3 通过；`isolation.summaryDigest=364abcf36bf80ff8f459adbd3c2625024f919751f015c130e2cd463a4f82e33d` |

两个制品均由同一次构建的干净 staging 重打包；每个包均独立包含完整功能、模式、管理入口、launcher、类型声明与 runtime 工件；没有包外链接、Lab、外接 Core、环境变量定位依赖或 workspace 依赖。`provenance` 同时记录 `source`（commit/tree/dirty/complete/sourceDigest）、`toolchain`（lockfileSha256/compiler/node/abi/platform/arch/inputDigest/libDigest/flagsDigest）、`metafiles`、`dependencyGraph`、两个 artifact 摘要与归一摘要，供外部 verifier 独立复核，不把包内清单当自证。

本地证据归档于 `.engineering/certification/artifacts/`（gitignored，路径和 SHA-256 如下；仅绑定本工作树）：

| 证据文件 | SHA-256 |
| --- | --- |
| `artifact-parity.json` | `230df7fe2d55aff3d4177bdfc96ccc670ddd1fd53d6adbd50acb743987b5e0cd` |
| `certification-artifact.json` | `037f93910a21b9fce026cc46d669d0f61281c3f6e09164623c7b296d60a0433a` |
| `coverage-denominator.json` | `e3b98f3eeac9e6fcdb8fb433811735530696d31762bfa8e4092745fce4ebd0aa` |
| `packed-dual-behavior.json` | `c5407beb3849856aec46e7c0ee50d7b14167e9e9b475861abcb737f0a0b63e13` |
| `packed-dual.json` | `5cc1935ed093ae0dba1d38850b8027621cc539ff64239fe4f14f1428613724d0` |
| `packed-lifecycle.json` | `9dba1152526866baa2d3365b4d2056fd771c7db0084c5f65469a1e90d35dee2b` |
| `production-isolation.json` | `408aa72f052eeb4963aa9f8cf90b147c7885b460142dd2bbb2374293e6f81313` |
| `coverage/coverage-final.json` | `85df151e54a3d27604610043aac9f1da447ae929f2eefaf56b40dadaf41c6ea3` |
| `coverage/coverage-summary.json` | `bb0b58f520168a97b2f54bdce6c4b5cb8b773c43d05f67376936739bbf7d4e3f` |

### S6-6B：完整消费者行为与类型回归

新增/加固实现：

- `scripts/check-packed-types.mjs`：从 tgz 的 `package/package.json` 推导实际包名（不再硬编码 scoped 名称），分别以 `@dsh-electron/...` 与 `dsh-plugin-...` 名称安装、导入全部公开 `exports` 子路径并执行 `tsc --noEmit`；同时校验 `types`/`default`/`import` 条件目标存在。真实双制品各通过 293 个声明文件、20 个公开导出。
- `scripts/lib/artifact-parity.mjs` / `scripts/check-artifact-parity.mjs`：导出子路径和条件白名单校验、scoped/alias 条件映射一致性、归一成员与 Core 字节比较、隐藏 hook/条件导出负例、篡改成员负例、最小 peer 消费、provenance 与 metafile 强制校验；`smoke:packed:dual` 验证两个隔离消费者的公开 import、未公开子路径（`ERR_PACKAGE_PATH_NOT_EXPORTED`）、17 个 loader rows、客户端 module-loader id、最小 peer 导入（27 个 optional peers 均未被公开导出静态要求）、混装/重复/符号链接漂移、缺失成员、变异成员及隐藏 hook 条件导出负例。
- `scripts/smoke-packed-dual-behavior.mjs`：对两个真实 tgz 分别在隔离 `$DSH_SMOKE_HOME` 中经真实 `dsh plugin add` 安装，并运行完整 `scripts/smoke-behavior.mjs` 行为 battery（空根 pass-through、provider 身份、read-only/workspace-write、附加根、真实宿主编排、supported 行为）；两个子进程均退出 0，临时 home 与 `.dsh-smoke` 夹具均清理。
- `scripts/verify:packed:lifecycle`：见 S6-6H。

### S6-6C：生产与测试构建图隔离、负例与覆盖分母

#### Build metafile 与 packed 语义审计

- `scripts/lib/build-metafile.mjs` 在 tsdown 每个输出面的 `generateBundle` 记录 entry/chunk/module/import/external import 图，规范化仓库相对路径与 pnpm store 段，去除时间戳，原子写入 `.engineering/metafile/{host,wsl-bridge,client}.json`；不修改生产 chunk 字节（同一 `libDigest` 与输出哈希保持）。
- `scripts/lib/production-isolation.mjs` / `scripts/check-production-isolation.mjs` 联合审计三份 metafile 与两个真实 tgz：
  - 88 个 packed 可执行 chunk 全部由公开 exports、`cordis.patch.yml` 或独立 runtime entry 可达，不可达为 0；两面 metafile 与 packed 清单互相核对。
  - 测试/实验路径、未导出测试文件、测试模块与生产/测试图交集均为 0；禁止 sourcemap、嵌套 `node_modules`、隐藏测试 hook、未公开子路径。
  - 通过 AST 检查所有 packed 可执行代码的标识符、属性键和字符串字面量：`testhook`/`fault-injection`/`authorization-bypass`/`transaction-pause`/`takeover-barrier`/`debug-hook` 等隐藏 hook 零命中；`eval`、非空 `new Function` 零命中；空 `new Function("")` 仅作为已登记能力探测。
  - 环境读取仅允许 19 个批准名称：`DISPLAY, DSH_HOME, DSH_KOFFI_PATH, DSH_MULTI_ROOT_COMPAT, DSH_SSH_SECRET_FILE, DSH_SUBPROCESS_CONTROL, HOME, NODE_OPTIONS, NODE_PATH, PATH, ProgramData, SSH_ASKPASS, SSH_ASKPASS_REQUIRE, SystemRoot, TEMP, TMP, USERPROFILE, WINDIR, WSL_DISTRO_NAME`；未知或禁用名称拒绝。
  - 动态 import/require 目标均有明确来源；仅批准 Auto Review lazy fork、`pathToFileURL` 宿主锚定 optional module、host SSH importer、`payload.native` 原生插件与非字面量 `require` 例外；WSL bridge 仅静态引用已构建的 `@deepseek-ai/dsh-ssh/protocol`，其余 SSH/optional peer 静态导入全部拒绝（Auto Review 两个 lazy bundle 继续沿用 check-pack 的已登记例外）。
  - 条件导出目标逐一验证存在且为 canonical public entry；合成负例覆盖缺失条件目标、未知条件、隐藏 hook 条件导出、额外未公开 chunk、失败的类型导出。
- `scripts/check-production-isolation.mjs --json` 在最终真实双制品上 `ok: true`、`failures: []`。

#### Coverage 分母审计

- 新增 `scripts/lib/coverage-denominator.mjs` 与 `scripts/check-coverage-denominator.mjs`，`vitest.config.ts` 的 coverage exclude 改为共享策略；`scripts/merge-coverage.mjs` 在四组合并及全局阈值通过后自动执行分母审计。
- 对合并后的 `coverage/coverage-final.json`：424 个当前生产文件划分为 417 required + 7 静态排除；417 全部出现在合并分母（其中 25 个 zero-hit 文件仍按 0 计入）、7 个排除（4 个独立 runner/process 入口、2 个 vendored upstream、当前 pin 非活跃 Auto Review legacy 代际）均指真实生产文件；unaccounted=0、extra=0，临时豁免文件不存在/必须为空数组。任何缺失、额外、过期排除或非空 waiver 均失败。
- `pnpm coverage:check` 保持 424 文件完整分类，阈值与 6 个安全分组阈值未降低。完整 `pnpm test:coverage` 的最终结果见下方验证表。

### S6-6H：真实制品安装、升级、回滚、中断恢复与残留

新增 `scripts/lib/packed-lifecycle.mjs` 与 `scripts/verify-packed-lifecycle.mjs`；`scripts/lib/dsh-runtime.mjs` 的恢复路径改为从安装源实际 package.json 推导包名/版本，支持 alias 包。两个真实 tgz 分别在仓库外隔离 scratch home 中执行真实 `dsh plugin add/remove`：

| 阶段 | scoped | alias |
| --- | --- | --- |
| install（真实 tgz） | 成功；profile dependency/bundle 含实际包名，真实路径在 scratch home 内，安装文件 manifest 与 tgz 逐字节/模式一致，公开根导出可加载 | 同左，按 alias 包名 |
| upgrade | 从真实 tgz 派生 `0.1.27`（只改 `package.json.version` 并经 `pnpm pack` 重打包；其他成员字节/模式逐一校验一致），真实 add 成功并加载 | 同左，派生 alias `0.1.27` |
| rollback | 添加真实 `0.1.26` tgz 回滚成功，旧 `0.1.27` 内容无残留 | 同左 |
| uninstall | `dsh plugin remove <name>` 退出 0；profile dependency/bundle 移除、安装目录消失 | 同左 |
| reinstall | 再次添加真实 tgz，干净激活且无重复安装 | 同左 |
| failure interruption | 损坏/截断 tarball 在干净 profile 上真实 add 失败（exit 1）；保留的可恢复 profile 经真实 tgz add 恢复；另构造受控中断态（安装目录缺失但 dependency/bundle 仍在）并由真实 add 修复 | 同左 |
| final remove & residue | 两个 profile 最终 remove 成功；48 项扫描后残留 0（包目录/清单、临时文件、归档均无） | 46 项扫描后残留 0 |
| persistence / cleanup | 种子 `storages/multi_root_workspace.json` 与无关持久 marker 在 install/upgrade/rollback/uninstall/reinstall/failed recovery/final remove 各检查点字节一致；scratch tree 已删除（`removed=true`, `kept=false`） | 同左 |

派生包仅作为真实安装源的升级/回滚夹具，不改变仓库版本；真实 Authority/storage schema、三态/撤销语义、Authority wire/fencing、tombstone 不恢复与 rollback 兼容向量由既有真实 SQLite 集成套件（`tests/integration/authority-owner.spec.ts`、`tests/integration/migration.spec.ts`、`tests/integration/lifecycle-retirement.integration.spec.ts`、`tests/integration/lifecycle-activation.integration.spec.ts`、`tests/contracts/migration.spec.ts`、`tests/contracts/authority*.spec.ts`）在本地全量回归中执行；本报告不把安装生命周期连续性冒充为 Authority 运行认证。

已知 DSH CLI/pnpm 行为：深层 tarball 路径可触发 pnpm store 索引 `ERR_PNPM_ENAMETOOLONG`，两个新 runner 均把真实 tgz 复制到短临时路径并校验原 sha256 后再安装；损坏 tarball 失败后 profile 仍保持可恢复 skeleton；profile 默认不安装 host peer，加载探针通过 profile cwd 的 `createRequire` 与 host peer 解析钩子执行。

### 本机验证结果

| 检查 | 结果 |
| --- | --- |
| `node scripts/build-artifacts.mjs --json` | PASS；真实双制品构建、435 成员归一比较、类型消费、provenance 与隔离审计通过 |
| `node scripts/check-artifact-parity.mjs --json` | PASS；normalizedDigest 与 manifest 一致，provenance/metafile/隔离摘要复核通过 |
| `node scripts/check-production-isolation.mjs --json` | PASS；两个 tgz 均 88 可达 chunk / 0 unreachable / 0 test module / 0 failure |
| `node scripts/smoke-packed-dual.mjs --json` | PASS；两个隔离消费者 20 公开导出、条件导出与最小 peer、负例矩阵通过 |
| `node scripts/smoke-packed-dual-behavior.mjs --json` | PASS；两个真实 tgz 各运行完整 behavior battery（scoped 8.7s、alias 8.7s） |
| `node scripts/verify-packed-lifecycle.mjs --json` | PASS；两个真实 tgz 全部步骤成功，残留 0，scratch cleanup 完成 |
| `node scripts/run-certification.mjs --lane artifact --json` | exit 0（`lane=artifact`、`status=NOT_RUN`、`certification=false`）；5 项 artifact checks 全部 `pass`；19 个 Host 目标仍未运行、无已认证目标；`coverage.status=NOT_RUN` |
| `tests/engineering/{artifact-parity,packed-consumer,production-isolation,packed-lifecycle,coverage-denominator,coverage-map,s66-evidence}.spec.ts` | 7 files / 72 tests PASS |
| `pnpm test` | PASS；4 个 Node 分组全部通过，0 failed（5,096 cases: 4,647 passed / 449 platform-conditional skipped） |
| `pnpm test:coverage` | PASS；4 个 Node 分组通过，全局 417 文件 lines 79.71% / statements 74.85% / functions 79.70% / branches 69.72%；六组安全阈值全部通过；分母审计 424 total / 417 required / 417 covered / 25 zero-hit / 7 excluded / 0 unaccounted / 0 extra |
| `pnpm coverage:denominator` | PASS（424 total / 417 required / 417 covered / 25 zero-hit / 7 excluded / 0 unaccounted / 0 extra） |
| `pnpm docs:check` / `docs:format:test` / `agents:check` / `agents:test` / `lint` / `typecheck` / `workspace:check` / `workspace:build` / `imports:check` / `resources:check` / `resources:gate -- --static` / `coverage:check` / `compat:check` / `acceptance:check` / `acceptance:test` / `acceptance:migration` / `acceptance:evidence` / `acceptance:matrix` / `acceptance:stage-exit --stage S6-6` | 全部 PASS；`acceptance:evidence` 仍为 `NOT_RUN`、`certification=false`；`acceptance:matrix` 保持 287 cases / 19 targets / 6,150 expansions（`status=NOT_RUN`、`certification=false`）；`acceptance:stage-exit` 41/41 到期映射、3/3 shared assertions、5/5 obligations / 8/8 tests 通过，`certification=false` |
| `pnpm test:panel-browser` / `pnpm test:remote-tree-browser` / `node scripts/ci/s65/regression.mjs` | 全部 PASS；真实 Chromium 两个套件各 1 group passed；S6-5 日常回归 `status=PASS`、`certification=false` |
| `pnpm verify:all` | PASS；27 个 stage 全部 pass，total 572s，build/pack 复用（`builds=0/7`、`packs=0/4`）；包含 test、smoke、pack、双制品构建/parity/隔离/packed 行为/生命周期、auto-review 四车道 |

## 限制与未验证项

- 当前工作树未提交，所有 digest 只绑定工作树；HEAD 仍是 `f7e1e99e...`，无新候选提交 SHA/Git tree。任何后续源码、脚本、测试或配置变化都必须重建并重新取证。
- 本机只有 Darwin；Linux/Windows 原生平台一致性、Windows runner/ACL/Job/broker、WSL2 Bridge、SSH 真实主机、TUI 0.20.2 精确 npm 制品与 source mapping 未在本地执行，必须由同提交三平台 CI/真实 Host 车道补齐。
- `certification:run --lane artifact` 只证明制品检查，不代表 19 个认证目标通过；`acceptance:evidence` 仍为 `NOT_RUN`、`certification=false`，`capabilities:check` 仍缺真实证据。
- `verify:packed:lifecycle` 的升级源是从真实 tgz 派生并只改 version 的 packed 夹具，不等于发布过的下一版本；Authority/store 语义与回滚向量由已有真实集成测试覆盖，未在安装后的真实 profile 中再次运行 DSH Host 生命周期。
- 本机 `pnpm verify:all` 首次运行时，四个测试分组均通过后，过程清理将 PID 被系统复用的 `cloudd` 误判为残留并以退出码 1 结束；本轮未修改 `scripts/lib/process-supervisor.mjs`，同一工作树重跑 27/27 stage 全部通过。该本机 flake 仍需后续独立治理，不影响上述测试结果但不得忽略。
- 本轮未触发同提交 CI；S6-6 阶段整体和 Stage 6 仍为 BLOCKED。

## 后续事项

1. 固定最终提交候选 SHA/Git tree，重建两个完整 tgz 并重新取得 provenance、隔离、行为、生命周期与覆盖率证据。
2. 在 Darwin/Linux/Windows 原生 CI 取得同提交 `s66` 与 `gate` 证据，核对 `verify-s66-evidence` 拒绝缺失/篡改/跨提交/跨平台漂移。
3. 完成 19 个认证目标的真实 Host 运行，尤其是 Web/Desktop/TUI/CLI、Windows runner/ACL/Job/broker、WSL Bridge、SSH 真实主机与 TUI 精确 npm 制品/源码映射；未取得真实资源前保持 BLOCKED/NOT_RUN/UNVERIFIED。
4. 在真实 Authority/storage 集成套件之上完成最终候选的升级/回滚/残留与兼容验证，更新阶段关闭登记后再申请独立复审。
