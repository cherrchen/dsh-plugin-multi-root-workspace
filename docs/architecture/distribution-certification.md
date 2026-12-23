---
schema: 1
id: arch-distribution-certification
type: architecture
status: current
lang: zh
date: 2026-12-22
---

# 架构：发行认证执行器、封存证据与能力注册表（S6-6E/F/G）

## 职责与边界

本页描述 S6-6E/F/G 当前已实现的认证执行、证据封存、能力注册表六关与正式认证门禁结构；产品运行结构与组合根接线分别由[本地多根工作区](./local-workspace.md)、[生产接线架构](./distribution-production-wiring.md)拥有，冻结验收分母由[Stage 6 实施计划](../plans/active/2026-12-14-stage-6-implementation-plan.md)与验收登记拥有。

边界：

- 认证要求槽位与覆盖以冻结验收矩阵/认证目标为唯一来源；不删减、不合并、不扩大排除。当前矩阵展开 6,150 项、19 个目标，派生 559 个要求槽位。
- 只有通过校验并绑定当前 commit、当前 Git tree 与当前双制品 manifest 的封存 PASS 记录才能成为能力证据或 `SUPPORTED`/`CONDITIONAL` 判定；不从历史绿测、源码夹具、共享逻辑或设计登记推导认证。
- 工作树 dirty 时认证执行器拒绝执行与封存，正式门禁同时拒绝 dirty 树；用户可见的 `SOURCE_MAPPING_UNVERIFIED`（TUI 精确 `0.20.2` 源码映射）不得被任何选项、环境变量或记录提升为已认证。
- 本页描述的是“设施现在如何工作”，不声明 S6-6 已关闭。当前 0/19 目标、0/559 槽位认证，能力注册表 0 SUPPORTED / 55 UNVERIFIED，正式门禁预期失败，S6-6 仍为 BLOCKED。

## 组件与依赖

| 组件 | 源码入口 | 职责 |
| --- | --- | --- |
| 封存记录模型 | [`packages/distribution/src/internal/certification.ts`](../../packages/distribution/src/internal/certification.ts) | 定义记录 schema/类型、精确目标与制品身份字段、检查项形状、规范化摘要与校验规则；供执行器、覆盖与能力输入共用 |
| 认证注册表与封存 | [`scripts/lib/certification.mjs`](../../scripts/lib/certification.mjs) | 读取目标与双制品 manifest、校验封存记录与跨身份拒绝、持久化单用例记录（`persistCertificationRecord`）、计算目标/槽位覆盖与状态报告 |
| 要求槽位派生 | [`scripts/lib/certification-requirements.mjs`](../../scripts/lib/certification-requirements.mjs) | 从冻结验收矩阵、认证目标、阶段登记与用例条目生成 559 个确定性要求槽位；矩阵错误时 fail-closed |
| 执行器 | [`scripts/lib/certification-execution.mjs`](../../scripts/lib/certification-execution.mjs)、[`scripts/certify-host.mjs`](../../scripts/certify-host.mjs) | `pnpm certification:certify` 入口；执行前置校验、精确目标/提交/树/制品/tarball/运行时校验、短路径 staging、子进程环境脱敏、驱动加载与逐用例运行/封存/覆盖重算 |
| 认证车道 | [`scripts/certification/lanes.json`](../../scripts/certification/lanes.json)、[`scripts/run-certification.mjs`](../../scripts/run-certification.mjs) | 声明 19 条精确目标车道；`artifact`/`status`/`lanes` 模式只调用精确目标的 `certify-host.mjs`，缺失前置条件诚实报告 BLOCKED/NOT_RUN/UNVERIFIED |
| Host 驱动 | [`scripts/lib/certification-drivers/web.mjs`](../../scripts/lib/certification-drivers/web.mjs)、[`desktop.mjs`](../../scripts/lib/certification-drivers/desktop.mjs)、[`tui.mjs`](../../scripts/lib/certification-drivers/tui.mjs)、[`cli.mjs`](../../scripts/lib/certification-drivers/cli.mjs) | 分别支持 Web 27、Desktop 23、TUI 23、CLI 21 个必需用例；真实 packed 安装/内容摘要、精确运行时身份、真实 Host/UI/PTY/CLI 探测、平台探测 `ACC-PLAT-001` 至 `ACC-PLAT-018`、allow/deny/zeroSideEffect 检查与诚实阻断。Desktop 的 native 独验通过真实面板 dialog 加临时附加根观察 reveal/open-in-app；TUI 0.20.2 仅声明 zh/en，其余 locale 作为安全降级观察，非 DSH kernel 安全缺席按命令响应而非输入回显判定 |
| 认证覆盖检查 | [`scripts/check-certification.mjs`](../../scripts/check-certification.mjs) | `pnpm certification:check` 只读核验目标、与槽位覆盖、冲突、陈旧制品记录与 manifest；`--require-certified` 仅在 19/19 且无缺口时成功 |
| 能力输入 | [`scripts/lib/capability-inputs.mjs`](../../scripts/lib/capability-inputs.mjs) | 从已校验封存 PASS 记录、当前 commit/tree、当前双制品 manifest 与 [`capability-surfaces.json`](../../scripts/certification/capability-surfaces.json) 派生上下文/证据；当前 surfaces 的 docs/UI 矩阵全部 UNVERIFIED 且声明 5 个 `knownUnsupported` |
| 能力目录与六关 | [`scripts/lib/capability-catalog.mjs`](../../scripts/lib/capability-catalog.mjs) | 生成能力注册表（`.engineering/certification/capability-registry.json`）；schema、completeness、evidence、condition、consistency、regression 六关与 SUPPORTED/CONDITIONAL/UNSUPPORTED/UNVERIFIED 四判定 |
| 能力命令 | [`scripts/check-capabilities.mjs`](../../scripts/check-capabilities.mjs) | `pnpm capabilities:generate`（支持 `--allow-not-run` 诚实生成）、`capabilities:check`（六关诊断）、`verify` 模式 |
| 正式门禁 | [`scripts/check-formal-certification.mjs`](../../scripts/check-formal-certification.mjs) | `pnpm certification:gate` 严格只读门禁：干净提交/树、当前 manifest、19/19 认证、能力六关绿且声明与封存证据一致 |
| S6-6 证据校验 | [`scripts/ci/verify-s66-evidence.mjs`](../../scripts/ci/verify-s66-evidence.mjs)、[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) | CI `s66` 车道执行可执行认证车道、诚实能力生成、能力/认证/正式门禁报告与阶段退出；共享 `gate` 校验同提交三平台证据、真实封存引用与诚实部分认证 |

依赖方向：执行器与检查脚本依赖共享记录模型、冻结验收矩阵与认证目标；驱动依赖执行器提供的短路径 staging 与运行时上下文；能力输入依赖认证注册表校验结果；正式门禁依赖认证覆盖、能力目录与双制品 manifest。不引入第二套记录格式或替代目标来源。

## 数据流与生命周期

**手动 CI 专项。** 手动调度 CI 时，三平台 `s66` 在隔离目录安装精确 DSH 0.2.2-rc.5，分别执行 Darwin Seatbelt（ACC-PLAT-010）、Linux bwrap（ACC-PLAT-001）、Windows ACL（ACC-PLAT-004）。每个平台的两种包名均须有封存 PASS，单项结果写入 `cli-rc5.json`。证据包随附存在的认证索引和逐例归档。汇总时另从完整 lane 核对两个包名各自的 ACC-HOST-005 封存记录，防止隔离预检全部阻塞时仅靠单项冒烟通过。Linux 使用真实 HOME 外且祖先目录受保护的临时目录。逐例验证清理后，由普通用户清除该临时目录中的工具缓存，最后以父目录权限移除空目录。Windows 的 rc.5 CLI 按包名串行执行两个完整计划，各自遵守单命令时限并共享追加式注册表。任一命令失败即失败，只有两个计划全部封存通过且联合复算完成才能认证。单项成功不代表整个目标通过。

**要求与执行。** `buildCertificationRequirements` 从冻结矩阵、`scripts/acceptance/certification.json`、`scripts/acceptance/stage-6.json` 与验收用例生成确定性要求槽位。`runCertifyHost` 校验目标、当前 commit/tree（dirty 即拒绝）、当前双制品 manifest 中两个制品的 tarball SHA-256/字节数/source commit/tree、精确 DSH 运行时、驱动导出（`HOST`、`SUPPORTED_CASES`、`preflight`、`runCase`）与要求覆盖。每个用例在隔离短路径 staging 中安装真实 packed 制品并执行真实探测，得到 allow/deny/zeroSideEffect 等检查项后经 `persistCertificationRecord` 逐例封存到 `.engineering/certification/`；覆盖按当前封存记录与要求槽位重新计算。

**车道与状态。** `scripts/run-certification.mjs` 的 `artifact` 模式只运行双制品静态/一致性检查；`status` 输出当前覆盖与阻塞；`lanes` 按 `lanes.json` 依次运行 19 个精确目标车道并汇总。缺少真实前置条件的车道返回 `BLOCKED`/`NOT_RUN`/`UNVERIFIED`，无替代品；TUI 记录始终标记 `SOURCE_MAPPING_UNVERIFIED`。

**后端证据。** 执行器在清理隔离目录前对 SQLite WAL、flock、Unix socket、Windows 命名管道复用平台探针，独立要求允许、拒绝和无副作用断言，探针不替代 Host 自身的断言。请求参数不能充当后端证据。CLI 的 ACC-PLAT-017/018 可验证本机 OpenSSH 客户端和拒绝路径，不能证明 SFTP 传输或 WSL Bridge 成功；没有相应正向操作时不封存为这些后端的 PASS。

**Web 认证。** ACC-HOST-018 在 Chromium 中打开实际安装包的设置卡，选择 Enhanced、重载、确认偏好保留，再切回 Native，并核对实效标记。ACC-PLAT-016 在混装和不支持版本的 Web 子进程结束、输出流关闭后读取拒绝诊断。启动 URL 先到不代表诊断已输出，输出溢出或清理超时不能判为成功。

**能力注册表。** 默认生成器以 `checkCertificationRegistry` 的逐目标裁定为准。未认证目标的部分 PASS 保留上下文、原始证据和链接，规则仍为 UNVERIFIED。只有正式分母全部通过且输入无错误时，才从同一已认证目标的证据生成正向规则。单平台可保留已认证目标的裁定和证据链接，不能发布全局支持声明。 `capability-inputs.mjs` 读取已校验封存记录，仅接受绑定当前 commit/tree 与当前 manifest 的 PASS，并映射到目标上下文/证据；TUI 未验证源码映射记录保持未验证上下文。`capability-catalog.mjs` 的 `generateCatalog` 生成注册表，`runSixGates` 依次执行 schema、completeness、evidence、condition、consistency、regression；`check-capabilities.mjs generate --allow-not-run` 在缺少真实运行证据时诚实生成含 UNVERIFIED 的目录，`check` 报告缺口并失败。

**Darwin 和 Linux CLI。** 手动 CI 对两个已安装包执行 Native 案例和实际后端检查，完整执行计划和独立复算均须通过该平台的 CLI 目标。选择 OpenSSH 或 ssh-sftp 时，各案例先独立验证自身允许、拒绝与零副作用，再验证本机 OpenSSH、四个精确版本 SSH peer 及连接拒绝。ACC-PLAT-018 的 Seatbelt 检查仍只在 Darwin 执行。ssh-sftp 观察在私有临时目录中创建一次性密钥，仅允许本机回环、固定主机密钥和只读 SFTP 子系统。由已安装包的客户端读取随机内容、验证摘要，拒绝删除后复验文件，停止子进程并清理目录。仅有 peer 解析或 OpenSSH 拒绝记录不能计为 SFTP 传输，也不能替代 Windows、Web 或远端工具授权证据。

**正式门禁与 CI 证据。** `check-formal-certification.mjs` 重新校验 Git 身份、双制品 manifest、19/19 认证覆盖与能力六关/证据链接，不写任何文件。CI 的 `releases` 在 Linux 只构建一次双制品。构建与工具链平台保留 Linux，执行平台由运行进程和封存记录分别核验。三平台 `s66` 在校验提交、树、字节数与 SHA-256 后重定位制品路径，复验隔离、安装、真实生产组合与卸载。汇总时还要逐包比对三平台原始字节摘要。总门禁的 `--aggregate` 逐条复验索引、不可变记录、事件归档、构建摘要及 CLI 探测引用，按冻结槽位重算各分片裁定与联合覆盖，上传 `s66-coverage`。按[分支基线](../development/verification-gates.md)运行，重构分支将非 rc.5 的 DSH 目标记为 NOT_RUN，保留独立 TUI 及正式认证分母。执行认证车道后生成诚实能力目录与门禁报告，再由 `verify-s66-evidence.mjs` 校验三平台同提交证据：只接受带真实封存记录引用的诚实部分认证，拒绝伪造认证、跨提交/树、缺失或过期证据及能力门禁失败时的 `SUPPORTED` 声明。

## 失败与安全边界

- **身份与工作树。** dirty 树、提交/tree 不匹配、过期或缺失双制品 manifest、tarball SHA-256/字节数/来源不匹配、运行时身份不符均前置拒绝；封存前复核身份，避免运行期间树变化导致跨身份记录。
- **Desktop 单实例。** 比较两次启动前后的进程、监听端口和配置摘要。仅计入实例进程树和 POSIX 启动进程组的 TCP 监听端点。两次均须观察到原实例的 CDP 监听，进程号不作为端口。
- **子进程隔离。** 制品 staging 使用短路径临时目录；子进程环境删除凭据/令牌变量并禁止重新引入；驱动在缺少真实 Desktop/TUI/平台/制品前置条件时返回 blocked/not-run/UNVERIFIED，不伪造 PASS。
- **记录与覆盖真实性。** 记录摘要规范化并校验检查项形状（deny 需拒绝码、side-effect 需零副作用）；跨目标、跨 commit/tree、跨制品或陈旧记录被拒绝；覆盖从槽位重新计算，不允许部分记录外推为整个目标认证。
- **能力声明约束。** 无封存 PASS 证据时所有能力保持 UNVERIFIED；`SOURCE_MAPPING_UNVERIFIED` 上下文永不 SUPPORTED/CONDITIONAL；已知 UNSUPPORTED 不能被无证据规则覆盖；正式门禁拒绝 dirty 树、非 19/19、能力门禁失败或证据链接不匹配的声明。
- **证据校验。** `verify-s66-evidence.mjs` 要求三平台齐全、同一 `GITHUB_SHA`/Git tree、摘要/依赖图一致及必需报告通过；重算并核验隔离摘要、隔离报告零测试模块、独立 npm 安装记录与 artifact parity；拒绝伪造 `certification=true`，部分认证目标必须携带真实封存记录引用。
- **记录与能力目录完整性。** 封存记录按归档路径重新读取并核对 SHA-256；能力目录 schema 拒绝未知/重复定义，正式门禁在非 schema 诊断时补全 schema 失败信息；TUI 源码映射未验证目标永不写成已认证。

## 兼容性与限制

- 未修改上游 deepseek-harness、公开 exports、默认关闭状态、兼容 allowlist、授权模型、存储格式或冻结验收分母；认证设施不进入产品运行授权路径。
- 在候选提交 `a2f45b16294e30bdd7fa8aff4f427f3cef04e680`（Git tree `149294b31f614886e146c039f806204b73f9a8c6`）上，已封存 Darwin 精确目标的 40 条真实 PASS 记录（native/seatbelt/scoped）：Web 11/11、Desktop 10/10、TUI 13/13、CLI 6/6。`certification:check` 当前有效记录 40 条，0/19 目标认证、52/559 槽位覆盖（Web 14/21、Desktop 13/18、TUI 16/21、CLI 9/15）；缺失槽位是 Enhanced、alias 制品与其他声明后端，不能外推为整目标认证。`acceptance:evidence` 仍为 `NOT_RUN`、0/287、`certification=false`；`capabilities:generate` 已生成 4 个上下文、220 条规则与 7 条证据，能力四态仍为 55 UNVERIFIED，六关因 completeness/consistency 失败；`certification:gate` 因非 19/19 预期失败。
- 未执行的阶段必需资源：Linux/Windows/support-matrix 运行时、真实 Windows B/C 与 WSL Bridge、真实 SSH 主机与凭据、真实 TUI 源码映射；Enhanced 激活入口未提供，Native-only 证据不得外推为 Enhanced。以上缺口使 S6-6 保持 BLOCKED，驱动抽查与部分封存记录不构成 19 个目标认证。
- TUI `SOURCE_MAPPING_UNVERIFIED` 固定保留，等待维护者决策。npm [发布证明](https://registry.npmjs.org/-/npm/v1/attestations/@deepseek-harness-tui%2fdsh-tui@0.20.2)指向 `55b33aea793f34e3cab48a5579f3e7595031e72e`，与 ACC-HOST-017 的源码基线 `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0` [相差 82 个提交](https://github.com/ccch1mneyyy/dsh-TUI/compare/55b33aea793f34e3cab48a5579f3e7595031e72e...cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0)。发布来源可核对，仍不能以该基线替代 npm 包。S6-6A 仍部分完成，S6-6 仍为 BLOCKED，正式关闭与发布需干净提交、真实 Host/平台证据、能力门禁通过、正式门禁通过、同提交三平台 CI 与维护者复审。TUI 0.20.2 的八语面板责任不等同于要求宿主产生八种翻译：`zh`/`en` 必须显示本地化文案，其他 locale 必须安全降级且无裸键或崩溃。

### 重构分支手动取证

手动 CI 对三平台 CLI 逐一复算双包覆盖。Windows 只在 GitHub 托管的临时 runner 上准备 WSL2 和只读 SFTP 样本。正式包和别名包都从当前模块所属的安装目录读取 Bridge 启动脚本与部署文件，禁止从相邻包回退加载。原生 OpenSSH 与已安装 Bridge 分别读取、尝试删除并重读校验；Bridge 还必须拒绝过期绑定。缺少后端或没有实际拒绝证据时不得通过。

重构分支的独立任务从冻结需求读取 Linux、Windows Web 和 TUI 的 Native 用例，使用同一候选双包、rc.5 CLI、Chromium 与摘要固定的 TUI 发布包。Windows 通过 ConPTY 运行 TUI，在同一临时虚拟机上按包摘要关联 B9 安装前的启动拒绝和安装后的受限写入。Linux 取证目录在 /tmp 以外，避免被 bwrap 隐藏或被 Landlock 临时写权限覆盖。Web 先验证无会话界面，再创建会话验证授权。任务保存逐例结果与封存记录，BLOCKED 不计覆盖，FAIL 阻止 gate。独立任务的结果需另行合并复算，不改变 TUI 源码映射、Enhanced 激活及正式认证条件。

## 代码与验证入口

- 核心实现：[`packages/distribution/src/internal/certification.ts`](../../packages/distribution/src/internal/certification.ts)、[`scripts/lib/certification.mjs`](../../scripts/lib/certification.mjs)、[`scripts/lib/certification-requirements.mjs`](../../scripts/lib/certification-requirements.mjs)、[`scripts/lib/certification-execution.mjs`](../../scripts/lib/certification-execution.mjs)、[`scripts/certify-host.mjs`](../../scripts/certify-host.mjs)、[`scripts/run-certification.mjs`](../../scripts/run-certification.mjs)、[`scripts/check-certification.mjs`](../../scripts/check-certification.mjs)、[`scripts/lib/capability-inputs.mjs`](../../scripts/lib/capability-inputs.mjs)、[`scripts/lib/capability-catalog.mjs`](../../scripts/lib/capability-catalog.mjs)、[`scripts/check-capabilities.mjs`](../../scripts/check-capabilities.mjs)、[`scripts/check-formal-certification.mjs`](../../scripts/check-formal-certification.mjs)、[`scripts/ci/verify-s66-evidence.mjs`](../../scripts/ci/verify-s66-evidence.mjs).
- 配置与声明：[`scripts/certification/lanes.json`](../../scripts/certification/lanes.json)、[`scripts/certification/capability-surfaces.json`](../../scripts/certification/capability-surfaces.json)、[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)。
- 驱动：[`scripts/lib/certification-drivers/web.mjs`](../../scripts/lib/certification-drivers/web.mjs)、[`desktop.mjs`](../../scripts/lib/certification-drivers/desktop.mjs)、[`tui.mjs`](../../scripts/lib/certification-drivers/tui.mjs)、[`cli.mjs`](../../scripts/lib/certification-drivers/cli.mjs)。
- 工程测试：[`tests/engineering/certification.spec.ts`](../../tests/engineering/certification.spec.ts)、[`certification-execution.spec.ts`](../../tests/engineering/certification-execution.spec.ts)、[`certification-coverage.spec.ts`](../../tests/engineering/certification-coverage.spec.ts)、[`certification-web-cases.spec.ts`](../../tests/engineering/certification-web-cases.spec.ts)、[`certification-desktop-cases.spec.ts`](../../tests/engineering/certification-desktop-cases.spec.ts)、[`certification-tui-cases.spec.ts`](../../tests/engineering/certification-tui-cases.spec.ts)、[`certification-cli-cases.spec.ts`](../../tests/engineering/certification-cli-cases.spec.ts)、[`capability-catalog.spec.ts`](../../tests/engineering/capability-catalog.spec.ts)、[`capability-inputs.spec.ts`](../../tests/engineering/capability-inputs.spec.ts)、[`s66-evidence.spec.ts`](../../tests/engineering/s66-evidence.spec.ts)；Registry 脱敏回归 [`tests/registry.spec.ts`](../../tests/registry.spec.ts)。
- 本轮独立审计：见 [最终审计报告](../reports/2026-12-22-stage-6-distribution-certification-final-audit.md) 与 [自审记录](../reviews/2026-12-22-stage-6-distribution-certification-final-audit-review.md)。
- 命令入口：`pnpm certification:certify`、`pnpm certification:run --lane artifact|status|lanes`、`pnpm certification:check`、`pnpm capabilities:generate`、`pnpm capabilities:check`、`pnpm certification:gate`、`pnpm acceptance:stage-exit --stage S6-6`；候选验证记录见 [S6-6E/F/G 实施报告](../reports/2026-12-22-stage-6-distribution-certification-execution-capability.md) 与 [自审记录](../reviews/2026-12-22-stage-6-distribution-certification-execution-capability-review.md)。
