---
schema: 1
id: plan-2026-12-14-stage-5f-host-platform-matrix
type: plan
status: active
lang: zh
date: 2026-12-14
acceptance: pending
---

# Stage 5F Host 与平台认证矩阵

## 目标与范围

本文拥有 Stage 5F-D 工作包的 Host 与平台认证设计：Native/Enhanced 两模式 × Web/Desktop/TUI/CLI 四 Host × Darwin/Linux/Windows 三平台 × 精确 DSH/TUI 版本 × 后端 × 制品的适用性矩阵，以及矩阵背后的义务分域、用例分组、证据合同与覆盖结论。机器可读登记位于 [5f-d-host.json](../../../scripts/acceptance/cases/5f-d-host.json) 与 [certification.json](../../../scripts/acceptance/certification.json)；逐用例断言只存在于登记，本文只写理由、分组、覆盖与结论，并以 case ID 引用。

覆盖 13 条义务：CD-AM-08（三 Host 共享校验与端点形状）、CD-A05（三 Host 同级、TUI 业务等价与制品级认证）、VOR-06（Linux 原生安全适配）、VOR-07（Windows 原生安全适配）、VOR-08（Desktop 专属生命周期与真实 Web UI 交互）、VOR-09（TUI 全业务、配置、清理与非 DSH kernel 缺席）、VOR-10（TUI 制品来源与运行时认证）、VOR-21（strict peer 人工路径与 Windows peer 认证）、NFR-004（精确兼容 allowlist）、NFR-008（平台诚实）、AC-004（不支持或混装退化为未装）、NFR-LOCAL-006（可用性与本地化）、AC-LOCAL-008（八语面板与降级可诊断）。

设计只消费冻结输入：行为归 [TGT-HOST](../../target/contracts/behavior-v1.md)、[TGT-CAPABILITY](../../target/contracts/behavior-v1.md)、[TGT-DISTRIBUTION](../../target/contracts/extensions-v1.md) 与现行 [根注册表合同](../../contracts/root-registry.md)、[本地授权合同](../../contracts/local-authorization.md)；机制归 [Host 管理](../../target/architecture/hosts-v1.md)、[集成](../../target/architecture/integration-v1.md)、[能力](../../target/architecture/capabilities-v1.md)、[发行](../../target/architecture/distribution-v1.md)、[存储](../../target/architecture/storage-v1.md) 与 [执行](../../target/architecture/execution-v1.md)。

## 基线与非目标

入口基线 `053bfd5c504de7522084050d86a0f5a78b555d68`，目标冻结基线 `b8b6cc95108d5e6431540e040065c4886e457d2d`，输入为 [5E 冻结记录](../../reports/2026-12-14-stage-5e-freeze.md)、[设计义务登记](2026-12-12-stage-5e-obligations.md) 与 [验收模型](2026-12-14-stage-5f-acceptance-model.md)。版本事实以 [兼容矩阵](../../reference/compatibility-matrix.md) 为准，平台能力以 [平台能力基线](../../reference/platform-capabilities.md) 为准，配置键以 [配置字段表](../../reference/configuration.md) 为准。

非目标：不修改冻结目标正文、已接受 ADR 正文、现行合同与需求、生产源码与测试源码；不运行任何认证；不产出 SUPPORTED 或 Ready 声明；不修改 `model.json`、`obligations.json` 与门禁脚本；不把单平台、单版本、单 Host 或单制品结果外推到其他轴；不因 GUI-only 差异把 TUI 能力自行标 N/A；不以源码测试冒充 npm 制品认证。

全部用例的 `evidence.target_status` 为 `pending`；`inherited` 只出现在 AC-LOCAL-008 的展开用例（ACC-HOST-020、ACC-HOST-021），取值为 `partial`，表示现行 locale parity 与 client 断言存在、真实 Host 渲染与人工语言评审在基线为 NOT_RUN（见[平台能力基线](../../reference/platform-capabilities.md)的限制节）。

## 任务与依赖

### 认证轴与目标口径

`certification.json` 的每个目标固定 `host`、`platform`、`dshVersion`、`artifact`、`modes`、`backends` 六个轴值，取值域由 `model.json` 拥有；共 19 个目标，覆盖 4 Host、3 平台、4 种版本取值、3 制品与 12 个后端，全部被至少一条 5F-D 用例引用（每目标平均 7.3 条）。下表 N=Native、E=Enhanced。

| 认证目标 | Host | 平台 | 精确版本 | 制品 | 模式 | 后端 |
| --- | --- | --- | --- | --- | --- | --- |
| CT-web-darwin-rc5 | web | darwin | 0.2.2-rc.5 | dsh | N+E | seatbelt、sqlite-wal、flock、unix-socket、openssh、ssh-sftp |
| CT-web-linux-rc5 | web | linux | 0.2.2-rc.5 | dsh | N+E | bwrap、landlock、sqlite-wal、flock、unix-socket、openssh、ssh-sftp |
| CT-web-win32-rc5 | web | win32 | 0.2.2-rc.5 | dsh | N+E | windows-acl、windows-job、sqlite-wal、named-pipe、openssh、wsl-bridge、ssh-sftp |
| CT-web-darwin-alpha4 | web | darwin | 0.2.3-alpha.4 | dsh | N+E | seatbelt、sqlite-wal、flock、unix-socket、openssh、ssh-sftp |
| CT-web-linux-supportmatrix | web | linux | support-matrix | dsh | N+E | bwrap、landlock、sqlite-wal、flock、unix-socket |
| CT-desktop-darwin-rc5 | desktop | darwin | 0.2.2-rc.5 | dsh-electron | N+E | seatbelt、sqlite-wal、flock、unix-socket |
| CT-desktop-linux-rc5 | desktop | linux | 0.2.2-rc.5 | dsh-electron | N+E | bwrap、landlock、sqlite-wal、flock、unix-socket |
| CT-desktop-win32-rc5 | desktop | win32 | 0.2.2-rc.5 | dsh-electron | N+E | windows-acl、windows-job、sqlite-wal、named-pipe |
| CT-desktop-darwin-alpha4 | desktop | darwin | 0.2.3-alpha.4 | dsh-electron | N+E | seatbelt、sqlite-wal、flock、unix-socket |
| CT-desktop-win32-alpha4 | desktop | win32 | 0.2.3-alpha.4 | dsh-electron | N+E | windows-acl、windows-job、sqlite-wal、named-pipe |
| CT-tui-darwin-0202 | tui | darwin | tui-0.20.2 | tui-npm | N+E | seatbelt、sqlite-wal、flock、unix-socket |
| CT-tui-linux-0202 | tui | linux | tui-0.20.2 | tui-npm | N+E | bwrap、landlock、sqlite-wal、flock、unix-socket |
| CT-tui-win32-0202 | tui | win32 | tui-0.20.2 | tui-npm | N+E | windows-acl、windows-job、sqlite-wal、named-pipe |
| CT-cli-darwin-rc5 | cli | darwin | 0.2.2-rc.5 | dsh | N | seatbelt、sqlite-wal、flock、unix-socket、openssh、ssh-sftp |
| CT-cli-linux-rc5 | cli | linux | 0.2.2-rc.5 | dsh | N | bwrap、landlock、sqlite-wal、flock、unix-socket、openssh、ssh-sftp |
| CT-cli-win32-rc5 | cli | win32 | 0.2.2-rc.5 | dsh | N | windows-acl、windows-job、sqlite-wal、named-pipe、openssh、wsl-bridge、ssh-sftp |
| CT-cli-linux-alpha4 | cli | linux | 0.2.3-alpha.4 | dsh | N+E | bwrap、landlock、sqlite-wal、flock、unix-socket、openssh、ssh-sftp |
| CT-cli-darwin-supportmatrix | cli | darwin | support-matrix | dsh | N | seatbelt、sqlite-wal、flock、unix-socket |
| CT-cli-win32-supportmatrix | cli | win32 | support-matrix | dsh | N | windows-acl、windows-job、sqlite-wal、named-pipe |

目标口径：`dsh-0.2.2-rc.5` 是目标基线发布，`dsh-0.2.3-alpha.4` 是开发 pin 与升级 lane，`support-matrix` 表示 29 个精确发布的 allowlist 认证 lane，`tui-0.20.2` 绑定 `@deepseek-harness-tui/dsh-tui@0.20.2` 与 source pin `cf77b3e`。`dsh-electron` 只绑定 Desktop，`dsh` 绑定 Web 与 CLI，`tui-npm` 绑定 TUI；同一 Profile 只允许一套有效 Core 身份。

CLI 目标默认只认证 Native；唯一 CLI Enhanced 目标是 `CT-cli-linux-alpha4`，用于独立启动入口的 alpha.4 lane，因为 Enhanced 的 Desired Mode 与重启引导按 [ADR-0063](../../decisions/ADR-0063-host-integration-and-acceptance-split.md) 第 7 项只在 Web/Desktop/TUI 提供，CLI 缺失入口时只能声明 Native。后端按平台分列：Darwin 为 seatbelt、flock、unix-socket，Linux 为 bwrap、landlock、flock、unix-socket，Windows 为 windows-acl、windows-job、named-pipe，三者共享 sqlite-wal；SSH 相关后端为 openssh、ssh-sftp（POSIX 与 Windows B）与 wsl-bridge（仅 Windows C）。

### 三类义务分域

共享逻辑义务：CD-AM-08 的端点形状与共享校验（ACC-HOST-001–005、019、024）、三 Host 同级视图（ACC-HOST-006、018、024）、能力判定四值（ACC-PLAT-013）、精确 allowlist（ACC-PLAT-014）、混装分类（ACC-PLAT-015）与 SSH peer 解析（ACC-PLAT-018）。这些用例用一次逻辑级证据覆盖共享判定，但只对登记的逻辑断言生效，不得外推平台行为；平台后果另由 per-platform 用例承担。

真实平台义务：Linux（ACC-PLAT-001、002、003、008、011）、Windows（ACC-PLAT-004、005、006、007、012、017）与 Darwin（ACC-PLAT-009、010）各自独立取证，`evidence.scope=per-platform` 且 `applicability.platforms` 恰一值，禁止跨平台借用。Linux 覆盖 bwrap/Landlock 方言、flock、unix-socket、私有创建与 PTY；Windows 覆盖 root-set ACL、ambient deny、named-pipe、Job、DACL 私有创建与 B/C 发起端；Darwin 覆盖 audit token peer 与 Seatbelt 只限制写的诚实陈述。

Host 独有义务：Desktop 重启、后端退出、tray 与单实例（ACC-HOST-011/012/013）及原生集成（ACC-HOST-014）按平台独验；Web 真实交互（ACC-HOST-010）用真实浏览器；TUI 非 DSH kernel 识别与清理（ACC-HOST-009）、全业务键盘等价（ACC-HOST-007）与全配置（ACC-HOST-008）保留完整验收；CLI 冷启与命令面（ACC-HOST-019）按精确版本独验。Desktop 与 Web 共用的业务可引用 Web 证据，Desktop 专属不得由 Web 推断。

TUI 能力等价以 [集成目标](../../target/architecture/integration-v1.md) 的业务入口对照表为准，按 [ADR-0063](../../decisions/ADR-0063-host-integration-and-acceptance-split.md) 与 [ADR-0074](../../decisions/ADR-0074-tui-first-class-and-artifact-certification.md) 处理 GUI-only 差异：必须给出等价入口，确不适用须理由并经维护者认可，不得自行缩减支持范围；TUI 经 Host Adapter 使用共享 Core，不建立第二 Registry 或授权真源。

### 用例分组与覆盖

ACC-HOST 25 条：CD-AM-08 与 INV-REG-008 为 ACC-HOST-001–005、019、024；CD-A05 为 ACC-HOST-006–018、021、023、025；VOR-08 为 ACC-HOST-010–014；VOR-09 为 ACC-HOST-007–009；VOR-10 为 ACC-HOST-017、023；NFR-LOCAL-006 为 ACC-HOST-005、019–022、024；AC-LOCAL-008 为 ACC-HOST-020、021。

ACC-PLAT 18 条：VOR-06 为 ACC-PLAT-001–003；VOR-07 为 ACC-PLAT-004–006、017；VOR-21 为 ACC-PLAT-007–009；NFR-008 贯穿 ACC-PLAT-001–014、017、018，其中平台诚实专项为 ACC-PLAT-010–013、017；NFR-004 为 ACC-PLAT-014、015、017、018 与 ACC-HOST-025；AC-004 为 ACC-PLAT-015、016。

覆盖结论：owner 为 5F-D 的 13 条义务全部由 5F-D 用例覆盖；19/19 认证目标被至少一条用例引用；跨分片引用 INV-REG-008、NFR-LOCAL-004 与 X09、X10 只补充入口指向，不转移覆盖责任。AC-LOCAL-008 的展开用例为 ACC-HOST-020，同时给出 AS-IS 合同键 `contract-root-registry`、真实实现入口、真实测试入口、inherited 与三平台范围；ACC-HOST-021 把同一契约扩展到 TUI 与 Desktop。

### 证据合同与取证层级

43 条用例的证据层级：integration 14、e2e 9、live 8、manual 6、ci 4、unit 2；范围：per-platform 16、per-host 14、shared-logic 9、per-artifact 4。全部 130 条断言中 44 条为 deny，均写明可观察缺席，并因此携带 `negative-path` 证据类；live、e2e、manual 用例另带 retention，ci 用例带 reproduction。

实现入口全部指向当前仓库真实文件，测试入口同理；TUI 与 Desktop 适配层及其真实 PTY/GUI 夹具在 Stage 6 创建，写入 `planned_implementation` 与 `planned_tests`（14 条用例含 planned_tests、11 条含 planned_implementation），不冒充现有入口。live、e2e、manual 用例保留 DB/WAL/SHM 整组、IPC transcript、进程表、PTY transcript 与 tarball 摘要等原始证据；ci 用例保留同提交可复现命令与投影。

## 验收与验证

本分片自检命令与预期：`node scripts/check-acceptance.mjs --shard 5F-D` 输出 `[acceptance] shards=5 cases=43 obligations=228 covered=17` 与 `[acceptance] OK`；`node scripts/check-docs.mjs` 零 error；两份 JSON 可解析；本文字节数小于 20000。

门禁负例（由 5F-A 的 `tests/check-acceptance.test.mjs` 覆盖）：目标未被用例引用、跨轴推断、per-platform 目标出现多个平台值、deny 缺 effect、target_status 非 pending、证据类缺失或 owner 义务未覆盖均必须失败。本分片不修改门禁，只消费其结果。

判定分界：5F-D 的通过条件等于设计完整，即 13/13 义务、19/19 目标、AC-LOCAL-008 展开、四轴单值约束与证据类别齐备，不等于任何运行认证。未列入 `certification.json` 的 Host×平台×版本×制品×模式组合一律为 UNVERIFIED，不得由相邻目标、同平台其他 Host 或历史绿测推断；这些组合属于 Stage 6 未运行矩阵，须在证据报告中如实标 NOT_RUN。Stage 6 才在真实 Host、平台、版本、后端与制品上执行，本登记保持 pending；历史绿测、Lab 自构建包与源码测试不得升级为认证证据。

矩阵完整性核对：Native 与 Enhanced 在 Web、Desktop、TUI 及 CLI alpha.4 lane 均有目标；三平台在每个 Host 上至少有一个目标；四个精确版本分别有目标；三个制品分别绑定对应 Host；12 个后端全部出现在目标中，且每个后端的真实平台义务有独立的 per-platform 用例。

## 风险与回滚

跨平台、跨版本、跨制品推断风险由 `evidence.scope` 单值约束、per-* 用例的轴集合与目标绑定共同阻断；“邻项通过即支持”的写法一律违规。TUI 制品来源仍未证明，`SOURCE_MAPPING_UNVERIFIED` 保留到发布前 ALIGN（ACC-HOST-017、ACC-HOST-023）；Desktop 的公开插件 API 是否可传 overlay 仍未知，须在 Stage 6 核对隔离 Profile、后端退出、tray、单实例与新启动参数。

制品取证分层：`model.json` 的 `axes.evidenceClasses` 已收录 `artifact`，与 `evidenceContract.mandatoryByLevel.packed` 对齐，`packed` 级别可用于 Stage 6 的制品取证；本分片 packed 用例数为 0 是取证分层选择，制品身份登记在 ci 与 release 阶段、packed 负例由 5F-E 承担，不构成门禁限制。

回滚：删除本分片新增的用例、认证目标与本文不影响现有合同、测试与发布流程；冻结目标、ADR、现行合同与生产源码保持只读。

## 文档影响

新增 `scripts/acceptance/cases/5f-d-host.json`、`scripts/acceptance/certification.json` 与本文；不修改 `docs/target/`、`docs/decisions/`、`docs/contracts/`、`docs/requirements/`、生产源码与测试源码。追踪投影、分片索引与验收报告由 Lead 在整合时生成与更新，本文不手改投影表体。

## 收尾

5F-D 交付完成：43 条用例、19 个认证目标、13/13 owner 义务覆盖、分片门禁零 error。后续由 Lead 运行 `--write-trace` 重生成追踪投影，5F-E 与 5F-A 交叉复核制品与治理衔接，Stage 6 按本矩阵执行取证。未 commit、push、tag 或 release，未启动 Stage 6。
