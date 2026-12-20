---
schema: 1
id: report-2026-12-20-stage-6-features-remote-windows-verification
type: report
status: recorded
lang: zh
date: 2026-12-20
baseline: 46f45beb0fa67fd9dbced0eae4702a26115a998c
result: blocked
---

# S6-5 Windows 原生专项验证与部分阻塞处置

## 范围与结论

**BLOCKED，部分子项关闭。** 据维护者提供的 Azure Windows 验证记录整理。分支为 `feat/refactor-features-remote`，基线树为 `38af80da2e710d180a36c028e556da30254ace1a`。本轮 Windows 改动限于测试及报告。以下关闭范围对应[上轮复审](../reviews/2026-12-20-stage-6-features-remote-recheck.md)的具体缺口，保留两个 P0 的实机验证要求。S6-5 仍 pending。

## 验证环境

- Windows Server 2022 Datacenter Azure Edition x64 20348.6019，Standard_B2ats_v2，2 vCPU、约 1 GiB 内存。未暴露 VMMonitorModeExtensions 和 SLAT，WSL 与 Virtual Machine Platform 未启用。无隔离 Linux SSH 目标。
- System32 OpenSSH 9.5p2、非 MSIX PowerShell 7.5.4、Node 24.22.3、pnpm 11.25.0、Git 2.56.1.windows.2、Chromium Headless Shell 156.0.8078.4。冻结安装成功，锁文件未变。
- 使用独立长路径 TMP/TEMP 避开 8.3 拼写，ACL 夹具父目录具有 D:AI 继承标志。PowerShell 5.1 安装服务报 1639，改用 pwsh 安装并验证 B9 broker，kernel:probe 返回 windows-acl: ok，结束后卸载。未放宽产品校验。
- 据现场记录，13:35 UTC 前后 CPU credits 耗尽后主机被限速。下列超时保留实际失败状态，未独立复核宿主指标。

## 结果与证据

### 复审缺口处置

| 上轮事项 | 本轮处置 | 证据及边界 |
| --- | --- | --- |
| P0 后端分流 | 关闭 B 本机部署与重载子项 | [原生端口](../../tests/integration/adapters-windows-initiator.integration.spec.ts) 8 通过、1 跳过。固定三项 System32 摘要、PATH 诱饵排除、真实 Host Helper 协议 3 与摘要、篡改拒绝通过。[组合根](../../tests/integration/features-composition.integration.spec.ts)验证受保护 CAS、选择重载及漂移拒绝。未验证实际远端进程与 C 隔离 |
| P0 C 的启用与 ACK | 共享拒绝分支有证据，实机阻塞保留 | Windows WSL 初始化 13、部署 10、Bridge runtime 57、[传输](../../tests/contracts/features-remote-bridge.spec.ts) 4 项通过。夹具未证明真实来宾持有连接 |
| P1 未选择仍挂载或访问主机密钥 | 关闭该逻辑缺口 | [远端合同](../../tests/contracts/features-remote.spec.ts) 56 项通过，覆盖默认关闭、未选择不挂载、零扫描和零保存、客户端伪造部署事实与跨会话拒绝 |
| P1 ACC-PLAT-017、ACC-REMOTE-011、ACC-REMOTE-018 | 仅关闭映射引用与共享断言核对 | 175/175 映射、新增 8/8 可解析。原生枚举拒绝、来宾扫描协议、确认前保持旧代及确认后失败永久退役有分层证据。真实 C 与双向切换仍待验证 |
| P1 ACC-HOST-014 | 关闭独立探测和 Web 隔离子项 | [Host 测试](../../tests/integration/lifecycle-hosts.integration.spec.ts) 7/7。选择目录、reveal、openInApp、nativeSave、window 独立探测，缺失、异常与释放后为 NOT_RUN。拒绝伪造 windowId 和 Web native-save。未认证 Electron 制品交互 |

### 原生回归和工程门禁

- Windows Authority 7/7、共享 Registry 31/31、lease 连续三轮 11/11、registry-multiprocess 3/3、Windows semaphore 与多进程各 2/2。Windows native e2e 38 通过，缺第二固定盘、Store 别名和令牌可绕过只读拒绝共 3 项环境跳过。原生适配器 33、多根 15、broker 21、SSH 文件 10、凭据 9 项通过。
- build、workspace:build、docs:check、agents:check、lint、typecheck、workspace:check、imports:check、resources:check、compat:check、pack:check 通过。lint 2 条、资源 41 条既有警告。smoke 58 + 144 + 98 全通过，面板浏览器 3 项、远端树 2 项通过。
- acceptance:check、acceptance:test（95/95）、acceptance:migration、acceptance:evidence、acceptance:matrix 通过。认证仍为 NOT_RUN、certification=false、0/287。
- 节流前首次 pnpm test 3960 通过、856 跳过。后一次暴露夹具时序问题。修复后定向 6 套 137 通过、1 跳过，最终完整运行两次在 unit 900 秒超时。test:coverage 未执行。S6-5 阶段退出共享 62/62，runtime 调用 120 秒 ETIMEDOUT，0/32。单跑 8 文件 69 通过、3 跳过不能替代门禁。

### 测试同步与本地复验

现场记录指向原 VM 的 `.test-logs/s65-windows-native/`、其中的 `2026-12-20-windows-remediation.patch` 及 `.test-logs/2026-12-20T13-01-33-529Z-7024/report.json`。本地未取得原补丁与日志。五个文件修改前摘要均匹配基线，按报告重建后仅组合根文件字节一致。其余四个文件须在新 Windows 候选重跑。下表保留原 VM 修改后的 SHA-256，便于追溯。

| 测试文件 | 原 VM 工作树摘要 |
| --- | --- |
| adapters-windows-initiator.integration.spec.ts | `03f1a3ace6a1e8b60db9d2e1572fa32bf863a00c39b1fb8cd8686702521942d4` |
| features-composition.integration.spec.ts | `f8469890515de08cccd343b0b09352cf0e2cc7ced25c547c245797e5c4c77bcb` |
| lifecycle-hosts.integration.spec.ts | `305d437169dcefe6875181a47bb788ee1e1da765508378eca5eb5b9573a1b360` |
| registry-lease.spec.ts | `ef727b79ee498f71edb31de6ab6ed8815421c8807868b050cd13968649a187b8` |
| registry-authority-child.ts | `4341332be15c5fbb6660d516d8ba709a3bfd479f83c41522b8565bd896af316c` |

- 仅[三进程选举](../../tests/registry-lease.spec.ts)要求[子进程](../../tests/support/registry-authority-child.ts)有限等待后台恢复，未调用 refresh，仍要求一个 active、两个 follower。组合根以 performance.now() 加测试偏移控制确认过期，避免慢 worker 使用固定时间基准。
- macOS 沙箱内 Registry IPC 测试出现 contended，类型检查清理子进程报 EPERM。沙箱外七套定向 90 通过、5 跳过，含选举的 lease 套件共三轮各 10 通过、1 跳过。typecheck 通过，lint 两条既有警告。显式 S6-5 阶段退出共享 62/62、runtime 8/8 及 32/32、映射 175/175、新增 8/8 通过，下游 41 条 NOT_RUN。仅为本地证据。

## 限制与未验证项

- Windows OpenSSH、password sshd、WSL Bridge live 分别跳过 8、7、22 项。真实 B 连接、读取、传输和受限执行，真实 C 安装、来宾 ACK、扫描、Files、SFTP、Helper 票据与清理均 BLOCKED / NOT_RUN。
- B → C → B、持久化重载、在途句柄与旧代失效、确认后漂移及不回退仍缺实机证据。Windows 最终全测、覆盖率、阶段退出及新候选同提交 CI 尚未齐备。旧运行 50608777366 不适用于此基线。

## 后续事项

在支持嵌套虚拟化、能持续提供 CPU 的隔离 Windows 主机按[原生复验入口](../reviews/2026-12-20-stage-6-features-remote-recheck.md)执行。分别归档 live 断言、工程门禁、同一 SHA 和树的三平台阶段退出制品与 CI gate。证据补齐前不进入最终关闭复审。
