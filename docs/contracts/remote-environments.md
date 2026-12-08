---
schema: 1
id: contract-remote-environments
type: contract
status: current
lang: zh
date: 2026-12-08
---

# 合同：SSH 远端环境

## 范围

本合同法规定 SSH 远端环境的执行侧不变量：开关与挂载、个人凭据边界、兼容门禁、绑定与逐操作准入、复制与命令、远端 Files 的委托边界、Windows 发起端与失败分类。

不覆盖：Files 树、预览、搜索、下载的具体 UI 与预算（见[Files 浏览合同](./files-browsing.md)）、根注册表本地语义（见[根注册表合同](./root-registry.md)）、部署安装器的操作步骤。

覆盖需求：PRD-012；FR-REMOTE-001–013；NFR-REMOTE-001–007；NFR-002、NFR-004–008。

## 行为合同

**INV-REMOTE-001 默认关闭。** 默认组合不启用 `remoteEnvironments`，不挂载 `remote-tools` 行，不建立任何远端连接；开启需要显式设置与风险确认。关闭后卸载远端工具并关闭控制面。

**INV-REMOTE-002 个人凭据边界与业务输出。** 个人模式下，SSH 凭据由本机 Host 持有；凭据、私钥、socket 票据、原始 SSH 诊断与捕获异常不得进入模型上下文、面板投影、错误文本或日志。业务命令的 stdout/stderr 是工具结果，默认各 64 KiB、合计最多 128 KiB 预览返回模型，可受部署上限约束；它们与凭据类信息分开处理。团队与 hardened broker 档位当前不开放；未开放时不得降级为个人模式。

**INV-REMOTE-003 兼容门禁独立。** SSH 能力只在 `SUPPORTED_SSH_RELEASES` 内开放；该集合必须是 `SUPPORTED_DSH_RELEASES` 的后缀。缺包、错版、平台不符或私有副本只使 SSH 缺席，不改变本地兼容结论，也不使用 `warn` 绕过。

**INV-REMOTE-004 挂载条件。** 远端工具行只在开关开启、SSH 兼容门禁通过、provider 品牌检查通过、控制面就绪且部署检查通过后挂载。默认与 packed profile 不出现 `remote_copy` / `remote_bash`；未挂载时调用为工具不存在，不进入正文。

**INV-REMOTE-005 逐操作准入。** 每个远端操作在 Registry 排序准入；撤权后新操作拒绝，在飞操作可完成。请求结果不明时不自动重放；取消在最终发布或 spawn 准入前复查。

**INV-REMOTE-006 复制协议。** `remote_copy` 只接受已登记的源/目的根与相对文件名；每次操作重新准入，校验大小、并发、超时与暂存空间。发布必须有无覆盖原语与内容核验；缺少所需证据时在传出内容前拒绝该方向。只读目的、越界、已存在目标与 local→local 均拒绝。

**INV-REMOTE-007 命令协议。** `remote_bash` 只在已打开且通过最终准入的连接上 spawn；输出、超时、取消与退出状态有界。未打开连接、未通过准入、旧代次或已撤销端点不得 spawn。

**INV-REMOTE-008 远端 Files 委托。** 浏览、预览、搜索与下载分别由独立绑定断言控制，执行侧不变量归 Files 合同；远端控制面只提供授权元数据、列举、读取与传输原语，不得绕过 Files 合同的双准入或有界读取。

**INV-REMOTE-009 Windows 发起端独立与两阶段切换。** B（Windows OpenSSH）与 C（WSL2 Bridge）各自完成证据链后才能打开远端授权域；一个后端失败不得回退到另一个。切换分两阶段：部署/证明失败时尚未切换，不写新记录；用户确认切换后旧代次立即退役，新代次若证明失败保持不可用，不回退到旧代次。部署记录、受信行与运行时路径不接受客户端提交的 pin 或“已部署”事实。

**INV-REMOTE-010 失败分类与信息最小化。** 缺包、错版、能力不足、未登记、已撤销、连接失败、超时、取消与结果未知必须可区分；传输层异常折叠为固定错误码，不透传原始 SSH 文本、凭据或文件内容。

**INV-REMOTE-011 管理主机密钥扫描。** 管理界面扫描可返回 1–16 个候选主机密钥；每个候选只含类型与指纹，不暴露原始 known_hosts 行；扫描拒绝 option injection 与非目标主机。扫描结果不是授权，保存前仍需用户确认。

**INV-REMOTE-012 主机密钥保存与连接绑定。** known_hosts 解析、保存与连接绑定要求恰好一个可解析密钥；保存的主机密钥与实际解析不一致时以 `host-key-mismatch` 在建连前拒绝。连接、密钥与 known_hosts 的管理只通过受保护的 Settings 通道；客户端不提交 hostKey 行、私钥或凭据。

## 拒绝与失效

| 情形 | 结果 |
| --- | --- |
| 总开关关闭 | 不挂载工具、不连接远端；调用报工具不存在 |
| 宿主不在 SSH allowlist / 缺包 / 错版 | SSH 缺席；本地 profile 不受影响 |
| 控制面未就绪、清单无效、provider 品牌冲突 | 不挂载远端工具 |
| 端点未登记、已撤销、未声明或环境不符 | 准入前拒绝 |
| 只读目的、越界路径、目标已存在、local→local | 复制拒绝；目标字节不变 |
| 连接丢失、超时、取消 | 按合同分类；结果不明不重试 |
| Broker 无目录流、Helper 无 fd-bound 列举 | 浏览失败关闭；不伪造列表 |
| Windows 后端部署/证明失败，尚未确认切换 | 不写新记录，旧代次继续；不换后端、不静默降级 |
| Windows 后端已确认切换后证明失败 | 旧代次立即退役，新代次保持不可用，不回退 |
| 凭据、私钥、socket 票据或原始 SSH 诊断即将进入投影/日志 | 拒绝该投影/日志路径；不输出敏感内容 |
| 保存的主机密钥与实际解析不一致 | `host-key-mismatch`，在建连前拒绝 |

## 验证映射

| ID | 行为断言 | 实现入口 | 测试入口 | 证据状态 |
| --- | --- | --- | --- | --- |
| INV-REMOTE-001 | 默认关闭；开启/关闭的工具挂载与卸载 | [src/remote/tools.ts](../../src/remote/tools.ts)、[src/remote/plane.ts](../../src/remote/plane.ts) | [tests/remote-tools.spec.ts](../../tests/remote-tools.spec.ts)、[tests/remote-tools-switch.spec.ts](../../tests/remote-tools-switch.spec.ts) | verified |
| INV-REMOTE-002 | 凭据/私钥/socket 票据/原始诊断不出现在模型/投影/错误；业务输出按预算返回 | [src/remote/personal/](../../src/remote/personal/)、[src/remote/ssh-environment.ts](../../src/remote/ssh-environment.ts)、[src/remote/exec-tool.ts](../../src/remote/exec-tool.ts) | [tests/remote-personal.spec.ts](../../tests/remote-personal.spec.ts)、[tests/credential-store-lease.spec.ts](../../tests/credential-store-lease.spec.ts)、[tests/remote-tools.spec.ts](../../tests/remote-tools.spec.ts) | verified |
| INV-REMOTE-003 | SSH 支持集合是本地 allowlist 的后缀 | [src/compat/dsh-version.ts](../../src/compat/dsh-version.ts)、[src/compat/ssh-packages.ts](../../src/compat/ssh-packages.ts) | [tests/ssh-compat.spec.ts](../../tests/ssh-compat.spec.ts)、[tests/optional-peers.spec.ts](../../tests/optional-peers.spec.ts) | verified |
| INV-REMOTE-004 | 只在全部条件成立后挂载远端工具 | [src/remote/tools.ts](../../src/remote/tools.ts)、[src/remote/capabilities.ts](../../src/remote/capabilities.ts) | [tests/remote-tools.spec.ts](../../tests/remote-tools.spec.ts)、[tests/patch.spec.ts](../../tests/patch.spec.ts) | verified |
| INV-REMOTE-005 | 逐操作准入；撤权/失联/超时行为可区分 | [src/remote/tools.ts](../../src/remote/tools.ts)、[src/remote/manifest.ts](../../src/remote/manifest.ts) | [tests/remote-exec.spec.ts](../../tests/remote-exec.spec.ts)、[tests/remote-journey.e2e.ts](../../tests/remote-journey.e2e.ts)、[tests/remote-faults.live.e2e.ts](../../tests/remote-faults.live.e2e.ts)、[tests/remote-ssh.live.e2e.ts](../../tests/remote-ssh.live.e2e.ts) | partial |
| INV-REMOTE-006 | 复制无覆盖发布、逐字节核验与拒绝边界 | [src/remote/transfer.ts](../../src/remote/transfer.ts) | [tests/remote-copy.spec.ts](../../tests/remote-copy.spec.ts)、[tests/remote-journey.e2e.ts](../../tests/remote-journey.e2e.ts)、[tests/remote-local-transfer-admission.spec.ts](../../tests/remote-local-transfer-admission.spec.ts)、[tests/remote-ssh.live.e2e.ts](../../tests/remote-ssh.live.e2e.ts) | partial |
| INV-REMOTE-007 | 命令只在已打开且最终准入的连接上 spawn | [src/remote/exec.ts](../../src/remote/exec.ts)、[src/remote/ssh-exec-backend.ts](../../src/remote/ssh-exec-backend.ts) | [tests/remote-exec.spec.ts](../../tests/remote-exec.spec.ts)、[tests/remote-exec-root-identity.spec.ts](../../tests/remote-exec-root-identity.spec.ts)、[tests/ssh-loopback.e2e.ts](../../tests/ssh-loopback.e2e.ts)、[tests/remote-ssh.live.e2e.ts](../../tests/remote-ssh.live.e2e.ts) | partial |
| INV-REMOTE-008 | 远端 Files 端点受 Files 合同约束 | [src/remote/files-service.ts](../../src/remote/files-service.ts)、[src/remote/files-contract.ts](../../src/remote/files-contract.ts) | [tests/remote-files-service.spec.ts](../../tests/remote-files-service.spec.ts) | verified |
| INV-REMOTE-009 | Windows B/C 独立证明、不互相回退 | [src/remote/initiator/](../../src/remote/initiator/)、[src/remote/profile-guard.ts](../../src/remote/profile-guard.ts) | [tests/windows-ssh-initiator.spec.ts](../../tests/windows-ssh-initiator.spec.ts)、[tests/windows-ssh-initiator-host.spec.ts](../../tests/windows-ssh-initiator-host.spec.ts)、[tests/wsl-deployment.spec.ts](../../tests/wsl-deployment.spec.ts)、[tests/windows-openssh-runtime.spec.ts](../../tests/windows-openssh-runtime.spec.ts)、[tests/wsl-bridge-runtime.spec.ts](../../tests/wsl-bridge-runtime.spec.ts) | partial |
| INV-REMOTE-010 | 失败分类可区分且不透传敏感文本 | [src/remote/protocol.ts](../../src/remote/protocol.ts)、[src/remote/result-guidance.ts](../../src/remote/result-guidance.ts) | [tests/remote-protocol.spec.ts](../../tests/remote-protocol.spec.ts)、[tests/remote-reason-sanitize.spec.ts](../../tests/remote-reason-sanitize.spec.ts) | verified |
| INV-REMOTE-011 | 扫描返回 1–16 个候选；只含类型/指纹；拒绝注入与非目标 | [src/remote/initiator/management-host-key-scan.ts](../../src/remote/initiator/management-host-key-scan.ts)、[src/remote/initiator/wsl-bridge-wire.ts](../../src/remote/initiator/wsl-bridge-wire.ts)、[src/remote/initiator/windows-openssh-runtime.ts](../../src/remote/initiator/windows-openssh-runtime.ts) | [tests/windows-openssh-runtime.spec.ts](../../tests/windows-openssh-runtime.spec.ts)、[tests/windows-ssh-host-key-scan.spec.ts](../../tests/windows-ssh-host-key-scan.spec.ts)、[tests/remote-personal.spec.ts](../../tests/remote-personal.spec.ts) | partial |
| INV-REMOTE-012 | known_hosts 解析/保存/连接要求唯一密钥；不一致拒绝；管理走受保护通道 | [src/remote/ssh-environment.ts](../../src/remote/ssh-environment.ts)、[src/remote/personal-endpoints.ts](../../src/remote/personal-endpoints.ts)、[src/remote/personal-contract.ts](../../src/remote/personal-contract.ts) | [tests/ssh-environment.spec.ts](../../tests/ssh-environment.spec.ts)、[tests/remote-personal-ops.spec.ts](../../tests/remote-personal-ops.spec.ts)、[tests/ssh-config-link-symlink.spec.ts](../../tests/ssh-config-link-symlink.spec.ts)、[tests/binding-resave-idempotent.spec.ts](../../tests/binding-resave-idempotent.spec.ts)、[tests/windows-ssh-environment-save.spec.ts](../../tests/windows-ssh-environment-save.spec.ts) | verified |

证据状态说明：`partial` 表示覆盖依赖真实 SSH、真实 SFTP 发布、受限远端命令、或 Windows/WSL 实机环境；其余行存在直接断言入口。本表不把历史 live 证据升级为所有平台、账户隔离形态与版本的永久承诺。

## 相关文档

- [产品定义](../requirements/product-definition.md)：能力分层与未来稳定化方向。
- [SSH 远端需求](../requirements/remote-environments.md)：用户旅程与功能需求。
- [Files 浏览合同](./files-browsing.md)：远端浏览/预览/搜索/下载。
- [历史归档索引](../reference/historical-archive.md)：旧控制面与旧 SSH 参考的固定提交入口。
- [SSH 架构](../architecture/remote-environments.md)与[协议参考](../reference/protocols-and-interfaces.md)：当前控制面与协议事实。
- [ADR-0030](../decisions/ADR-0030-environment-and-root-identity.md) 至 [ADR-0034](../decisions/ADR-0034-binary-transfer.md)：环境身份、路由、后端、命令与传输。
- [ADR-0048](../decisions/ADR-0048-credential-broker.md)、[ADR-0049](../decisions/ADR-0049-ssh-custody-modes.md)：凭据托管档位。
- [ADR-0056](../decisions/ADR-0056-windows-ssh-initiator.md)：Windows 发起端。
