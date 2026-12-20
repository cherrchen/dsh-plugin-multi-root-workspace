---
schema: 1
id: review-2026-12-20-stage-6-features-remote-recheck
type: review
status: recorded
lang: zh
date: 2026-12-20
baseline: fda25baf41c9a5a33582c7762db4996da8cda947
result: blocked
---

# S6-5 整改候选复审与 Windows 发起端复验

## 范围与结论

**BLOCKED**。[上一轮复审](./2026-12-20-stage-6-features-remote-acceptance.md)要求核对生产接线与迁移证据。[整改报告](../reports/2026-12-20-stage-6-features-remote-remediation.md)的 CI 身份与结果相符，但 [INV-REMOTE-009](../contracts/remote-environments.md) 与[冻结集成设计](../target/architecture/integration-v1.md)要求 WSL2 Bridge 在来宾内持有连接。复审基线的私有组合根尚未提供该路径。下表记录首次处置，后续工作树整改见文末。

## 发现

| 级别 | 候选行为 | 处置 |
| --- | --- | --- |
| P0 | [组合根](../../packages/distribution/src/internal/feature-composition.ts)把 Windows 未选择状态当作无发起端约束。活动状态只读取后端标签和代次。B 和 C 共用 Host OpenSSH，实际启动还可按 PATH 解析 | 固定 B 的 ssh 和 ssh-keyscan，重读受保护部署日志并重新证明，复查版本和代次。未选择、切换中、证明失效或 C 选择均拒绝使用本机通道 |
| P0 | [选择管理器](../../packages/features/src/internal/remote-windows.ts)仅在显式 false 时拒绝 WSL，缺少 ACK 仍可进入部署 | 要求启用、Bridge 支持和 ACK 均为 true。默认组合缺少来宾连接端口，准备 C 时返回 deferred。C 正向接线仍阻塞 |
| P1 | [远端入口](../../packages/features/src/remote.ts)刷新挂载和扫描、保存主机密钥时未检查活动后端 | 无可用后端时撤下工具，拒绝主机密钥 I/O。补充开关缺失、未挂载、零扫描与零保存断言 |
| P1 | [迁移表](../../scripts/acceptance/entry-migration.json)的 ACC-PLAT-017 把 WSL 部署指向 B 摘要测试。ACC-REMOTE-011 把 Bridge 通信映射到通用扫描输入校验 | 前者改指原生枚举及缺失发行版拒绝测试，仅覆盖负向。后者尚缺真实 Bridge 扫描协议证据。175 条引用可解析，无法认定 175 条行为等价 |
| P1 | ACC-HOST-014 的外部应用适配器、控制器与预览安装入口都指向同一个 Web 组合测试。该用例只创建 web Host，未断言 Desktop 四项原生能力 | 需要分别核对目录选择、reveal、外部打开和原生保存的可用性及降级。真实制品交互仍属 S6-6，当前映射不足以证明私有入口已等价迁移 |

## 证据与复现

- 查验 [CI 50608777366](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50608777366) attempt 1，41 个作业全部成功。下载三平台 authority-runtime 制品，identity.txt 均为提交 `5c9bbf60f50ca0108169228b895263e51edd9e53` 和树 `db9a6ed6620abcafa86c74a4999306ce0834636d`。三个阶段退出 JSON 均为 PASS，certification=false。到复审基线的差异仅为报告及双语索引。
- 逐条比对本次修正后的 175 条映射与旧候选制品，按文件和名称去重得到 88 项测试。8 份 Windows 分组制品共 29 个版本，逐版本有 171 条映射匹配通过记录。其余 4 条映射共用 [locale-parity](../../tests/locale-parity.spec.ts)，按 [Ubuntu 限定清单](../../scripts/ci/ubuntu-only.json)在 ubuntu-latest 第 1 组的 4 个版本中核实通过。17 条映射共用同一个 Web 组合测试。此核对仅证实旧候选执行过同名测试。
- 追踪 [Windows 部署端口](../../packages/adapters/src/internal/windows-initiator-ports.ts)的 install、prove 和 record，再检查[传输适配器](../../packages/distribution/src/internal/feature-adapters.ts)的 open、scanCandidates 和 spawnBound。部署过程没有建立供这些操作使用的来宾会话。
- 本地 macOS 上运行远端合同、传输桥、Authority 远端授权、组合根、Windows 端口和 Helper 生产集成六个套件，74 项通过、2 项原生 Windows 测试跳过。另跑 Remote、SSH、Authority、OPS 四个套件，57 项通过。验收工具自测 95/95。`pnpm workspace:build`、`pnpm typecheck`、`pnpm lint`、`pnpm acceptance:check` 通过，lint 保留两条既有 require-yield 警告。
- `env -u GIT_CONFIG_COUNT pnpm test:coverage` 四组及合并门禁通过，4369 项通过、441 项跳过，其中 runtime 组 74 项全部跳过。features-s65 行 82.62%、语句 74.61%、函数 88.25%、分支 66.68%。`imports:check` 与 `resources:check` 通过，资源检查保留 4 条警告。
- `pnpm acceptance:stage-exit --stage S6-5` 通过，共享断言 62/62、运行义务 8/8、运行测试 32/32、映射 175/175、新增 8/8。下游 41 条 NOT_RUN，认证 0/287。

## 限制

新增[组合根原生回归](../../tests/integration/features-composition.integration.spec.ts)使用临时 Helper 文件和模拟传输验证部署重载及漂移拒绝，尚未在 Windows 执行。当前环境未运行 WSL2 正向部署、真实远端旅程或修正后的完整 CI。旧提交的结果不能覆盖本次修改。

## 处置与复核

保留 S6-5 pending。补齐来宾持有的 Bridge 连接、扫描、文件和受限执行端口，在隔离 Windows/WSL2 上验证 B/C 分流、部署与切换、证明漂移和旧代退役。核对 ACC-HOST-014、ACC-PLAT-017、ACC-REMOTE-011 及 ACC-REMOTE-018 的实际断言后，在新候选同一提交重跑三平台阶段退出和完整 CI，再复审关闭。

### 后续本地整改

- [组合根](../../packages/distribution/src/internal/feature-composition.ts)已按[私有架构说明](../architecture/features-remote.md)接入受信别名解析和来宾传输。[Bridge 协议测试](../../tests/wsl-bridge-runtime.spec.ts)连接实际 RPC 服务端与模拟远端管理器，验证清单解析及摘要、Files、SFTP 写入、Helper 目录证明与执行票据不可重放。[传输测试](../../tests/contracts/features-remote-bridge.spec.ts)验证退役后旧句柄和读取流拒绝访问、本机 opener 零调用。
- ACC-REMOTE-011 改指来宾扫描能力、目标、密钥与 ACK 校验。ACC-REMOTE-018 改指确认成功、确认后证明或记录失败及永久退役。ACC-HOST-014 改指 [Desktop 独立探测](../../tests/integration/lifecycle-hosts.integration.spec.ts)。ACC-PLAT-017 的原生枚举和拒绝测试仍属负向证据，另设显式启用的原生正向测试。真实桌面交互、完整制品和跨平台认证不由这些测试推定。

### 隔离 Windows 复验入口

- 使用可重建的 Windows x64 测试机，安装 System32 OpenSSH 和 WSL2。发行版使用独立非 root 默认账户、ext4 家目录、受支持的 Node 和 OpenSSH。预置隔离 Linux SSH 目标、来宾别名、唯一已核实的 known_hosts 密钥及已验证的协议 3 Helper。专用可写测试根放置 `fixture.txt`。使用测试专用凭据，禁止将私钥或密码写入夹具、日志或仓库。
- 在该环境构建同一候选的 `pnpm build` 和 `pnpm workspace:build`。仅在专用测试进程为 [Windows 端口集成套件](../../tests/integration/adapters-windows-initiator.integration.spec.ts)设置 `DSH_TEST_S65_WSL`。其值为 JSON 对象，来宾字段为 `distribution`、`node`、`npmCli`、`ssh`、`alias`，目标字段为 `host`、数字 `port`、`user`、`fingerprint`、`root`、`nodePath`、`helperPath`、`sha256` 和 `treeSha256`。两个摘要分别来自远端 Helper 入口和安装树。测试会在该发行版安装新一代 Bridge。
- 运行 `pnpm exec vitest run tests/integration/adapters-windows-initiator.integration.spec.ts tests/integration/features-composition.integration.spec.ts`，核对原生用例实际执行。正向用例使用内存日志隔离测试状态，检查 B → C → B、证明篡改拒绝、真实扫描与目录列举、Helper 目录证明和受限执行，以及随机文件发布、重复发布拒绝和清理。另验受保护文件存储重载与漂移拒绝。记录提交、树、平台、发行版、运行版本和脱敏断言，结束后销毁一次性资源。当前原生结果为 `NOT_RUN`。

### 本轮本地复验

- 六个定向套件 133 项通过、4 项跳过。补充 Desktop 释放状态与原生测试步骤后复跑两套，12 项通过、3 项跳过。工作区检查与构建、类型检查、导入、资源、lint、兼容性、打包均通过，保留两条既有 lint 警告与四条资源提示。
- 首轮覆盖率运行中修改了端口，分组间语句位置不同，合并失败。固定代码后完整重跑 `env -u GIT_CONFIG_COUNT pnpm test:coverage`，四组通过，4374 项通过、442 项跳过（runtime 组 74 项全跳过）。合并门禁通过，全局行覆盖率 78.72%，features-s65 行 82.61%、语句 74.61%、函数 88.26%、分支 66.67%。
- 初次 smoke 的跨仓库 Git diff 文本断言失败。以 `env -u GIT_CONFIG_COUNT pnpm smoke` 复跑，compose 58、behavior 137、journey 98 项全通过。相同环境下 `pnpm test:browser` 的面板 3 项、远端树 2 项通过。
- 验收工具检查及自测 95 项通过。日常迁移回归、证据和矩阵检查通过。显式 S6-5 阶段退出 PASS，共享断言 62/62、运行义务 8/8、运行测试 32/32、到期映射 175/175、新增 8/8。仍有 41 条下游映射未运行，正式认证为 0/287。待隔离 Windows 与同一候选提交的完整 CI，保持 BLOCKED。
