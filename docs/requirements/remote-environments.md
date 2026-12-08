---
schema: 1
id: req-remote-environments
type: requirement
status: current
lang: zh
date: 2026-12-08
---

# 需求：SSH 远端环境（可选、实验性）

## 目标与范围

本需求定义 SSH 远端环境的用户可见能力与验收边界。它是产品的可选能力：当前实验性、默认关闭，目标形态是未来稳定发布，但时间、范围与验收门槛未定（见[产品定义](./product-definition.md)与[当前路线图](../roadmap/current.md)）。

范围内的用户旅程：

- 用户在插件设置中显式开启 SSH 远端环境，阅读并确认风险。
- 用户添加个人 SSH 连接，验证主机身份，安装或检测 Helper，并选择是否允许命令执行。
- 用户把一个远端目录绑定并登记为当前工作区的远端根，选择允许动作、传输方向与 Files 能力断言；远端根没有逐根 access 三态。
- Agent 通过 `remote_copy` / `remote_bash` 在已登记根上执行有界操作，每次调用经过 Registry 准入。
- 用户在 Files 页签中只读浏览远端根，并按绑定开启预览、搜索与下载。
- Windows 用户可选择 Windows OpenSSH 或一个受信 WSL2 发行版作为发起端（实验性、默认关闭）。

范围外：团队托管与 hardened broker 档位的产品承诺、Windows 作为远端目标、原生透明远端执行（G6）、任意远端路径或任意主机的临时访问。

## 功能需求

| ID | 需求 | 验收要点 | 合同 / 证据 |
| --- | --- | --- | --- |
| FR-REMOTE-001 | 总开关：SSH 远端环境默认关闭；开启需显式操作与风险确认；关闭后卸载远端工具并关闭控制面。 | 默认组合不注册远端工具；关闭后调用报错 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-001/004 |
| FR-REMOTE-002 | 连接管理：用户可添加、编辑、移除个人 SSH 连接，验证主机密钥，管理密钥与已知主机。 | 主机身份不符在建连前拒绝 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-011/012 |
| FR-REMOTE-003 | Helper 与依赖：检测 Node、安装/修复 Helper；依赖修复写当前 Profile 并要求重启，不热激活。 | 失败给出可诊断原因，不悄悄换后端 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-002/010；[ssh-dependency-operation](../../src/remote/ssh-dependency-operation.ts)、[tests/ssh-dependency-operation.spec.ts](../../tests/ssh-dependency-operation.spec.ts) |
| FR-REMOTE-004 | 绑定与根：远端目录只能通过既有连接与绑定登记为远端根；普通 Root 登记实际连接并验证目录/对象身份，执行前复验 `verifiedTarget`，变化即 `withheld`。只有 Files 的 `stable-path` 能力是部署断言。 | 未登记/已撤销端点拒绝；路径不能越出根；目标变化即撤销 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-004/005/009；[Files 浏览](../contracts/files-browsing.md) INV-FILES-003 |
| FR-REMOTE-005 | 工具：仅在开关开启、SSH 兼容门禁通过、控制面就绪且 provider 品牌/部署检查通过后挂载 `remote_copy` / `remote_bash`；默认 patch 不含该行。 | 默认与 packed profile 不出现远端工具 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-004 |
| FR-REMOTE-006 | 准入：每个远端操作在 Registry 排序准入；撤权后新操作拒绝，在飞操作可完成；请求结果不明不自动重放。 | 撤权/失联/超时行为可区分 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-005 |
| FR-REMOTE-007 | 复制：`remote_copy` 只接受已登记的源/目的根与相对文件名，有大小、并发、超时与暂存预算；无覆盖发布与内容核验。 | 只读目的、越界、已存在目标拒绝 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-006 |
| FR-REMOTE-008 | 命令：`remote_bash` 在受限远端环境中执行，输出与超时有界；取消在最终 spawn 准入前复查。 | 未打开连接/未通过准入不得 spawn | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-007 |
| FR-REMOTE-009 | Files 浏览：远端根可在 Files 页签只读浏览；`directoryListing: 'stable-path'` 与 `read` 同时成立才可选。 | 无断言时行不可选；错误码按合同二分 | [Files 浏览](../contracts/files-browsing.md) INV-FILES-003–005；[SSH 远端](../contracts/remote-environments.md) INV-REMOTE-008 |
| FR-REMOTE-010 | 预览：独立的 `filePreview: 'stable-path'` 断言；单文件完整读取、2 MiB 封顶、不透明资源、只读。 | 超限整次拒绝；撤销后显式过期 | [Files 浏览](../contracts/files-browsing.md) INV-FILES-008 |
| FR-REMOTE-011 | 搜索与下载：独立的 `fileSearch` / `fileDownload` 断言；有界搜索与拉式下载，标志可区分。 | 未开启时不可用；sha256 不符不交付 | [Files 浏览](../contracts/files-browsing.md) INV-FILES-006/007 |
| FR-REMOTE-012 | Windows 发起端：B（Windows OpenSSH）与 C（WSL2 Bridge）各自独立证明，不互相借用证据或回退。切换分两阶段：部署/证明失败且尚未切换时不写新记录；确认切换后旧代次立即退役，新代次证明失败保持不可用，不回退。 | 两阶段行为可区分；不静默换后端 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-009 |
| FR-REMOTE-013 | 平台与诊断：SSH 兼容门禁独立于本地兼容结论；缺包、错版、能力不足与结果未知分别报告。 | 缺 SSH 不影响本地 profile | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-003/010 |

## 非功能需求

| ID | 需求 | 合同 / 证据 |
| --- | --- | --- |
| NFR-REMOTE-001 | 凭据边界：个人模式下凭据由本机 Host 持有；凭据、私钥、socket 票据、原始 SSH 诊断与捕获异常不进入模型上下文、面板投影或日志。业务命令 stdout/stderr 按预览预算返回模型。 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-002 |
| NFR-REMOTE-002 | 失败关闭：团队/hardened 档位未开放时不得降级为个人模式；Broker 无目录流时浏览失败关闭；未知端点、未知域与旧协议显式拒绝。 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-001/003/004/009/010 |
| NFR-REMOTE-003 | 有界资源：列举、预览、搜索、下载、复制与命令输出均有明确上限；超限拒绝或截断必须可区分。 | [Files 浏览](../contracts/files-browsing.md) INV-FILES-006–008；[SSH 远端](../contracts/remote-environments.md) INV-REMOTE-006/007 |
| NFR-REMOTE-004 | 兼容：SSH 支持集合是本地 allowlist 的后缀；四类 SSH 包是可选 peer，缺包/错版只使 SSH 缺席。 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-003 |
| NFR-REMOTE-005 | 平台诚实：Windows 远端目标不支持；Windows 发起端与 WSL 接入是实验性能力；真实 SSH 路径的覆盖以 live 证据为准。 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-009/010 |
| NFR-REMOTE-006 | 最小暴露：默认组合不挂远端工具、不启动控制面、不连接任何远端。 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-001/004 |
| NFR-REMOTE-007 | 可诊断：错误码固定且可区分，不透传原始 SSH 文本、凭据或文件内容。 | [SSH 远端](../contracts/remote-environments.md) INV-REMOTE-010 |

## 约束与非目标

- 硬约束：不修改上游 SSH 包；通过可选 peer 与公开服务接入。
- 当前只开放个人 SSH；团队托管与 hardened broker 不发布，也不能作为个人模式的回退。
- Windows 不能作为远端目标；Windows 发起端与 WSL 直接接入是实验性、默认关闭能力。
- 不实现原生透明远端执行（G6）、任意远端路径、远程端口转发或用户自定义传输协议。
- 不把一次部署的 live 证据升级为所有平台、所有版本、所有账户隔离形态的承诺。
- 预览、搜索、下载是三个独立断言，不互相继承。

## 验收标准

| ID | 验收断言 | 主要证据 |
| --- | --- | --- |
| AC-REMOTE-001 | 默认组合不注册远端工具、不连接远端；开启需要显式确认。 | `tests/remote-tools.spec.ts`、patch 文本断言 |
| AC-REMOTE-002 | 宿主不在 SSH allowlist、缺包或错版时 SSH 缺席，本地兼容结论不变。 | `tests/ssh-compat.spec.ts`、`src/compat/dsh-version.ts` |
| AC-REMOTE-003 | 未登记、已撤销、未声明端点与 local→local 复制在准入前拒绝。 | `tests/remote-journey.e2e.ts`、`tests/remote-exec.spec.ts` |
| AC-REMOTE-004 | 复制逐字节一致，目标已存在/只读/越界拒绝，无覆盖发布。 | `tests/remote-copy.spec.ts`、live 测试 |
| AC-REMOTE-005 | Files 浏览、预览、搜索、下载各自由独立断言控制；失效码与行内错误分开。 | `tests/remote-files-service.spec.ts`、`tests/remote-files-search.spec.ts` |
| AC-REMOTE-006 | Windows 发起端 B/C 各自证明，两阶段切换：未确认前失败不写新记录，确认后失败保持新代次不可用且不回退；WSL 部署记录与受信行按字段覆盖。 | `tests/windows-ssh-initiator.spec.ts`、`tests/wsl-deployment.spec.ts` |
| AC-REMOTE-007 | 凭据与密钥不出现在模型请求、面板投影与日志中。 | `tests/remote-personal.spec.ts`、`tests/remote-tools.spec.ts` |

真实 SSH 路径的验收以 live 测试与部署证据为准；未运行的平台与组合标为未验证，不写成完整支持。

## 相关文档

- [产品定义](./product-definition.md)：能力分层与未来稳定化方向。
- [当前路线图](../roadmap/current.md)：RM-0004/RM-0005。
- [SSH 远端合同](../contracts/remote-environments.md)：执行侧不变量与验证映射。
- [Files 浏览合同](../contracts/files-browsing.md)：远端浏览/预览/搜索/下载。
- [SSH 概览](../guide/user/ssh-remote-overview.md)与[Files 能力](../guide/user/ssh-remote-files.md)：用户配置步骤。
- [历史归档索引](../reference/historical-archive.md)：旧控制面参考的固定提交入口；当前协议见[协议与接口](../reference/protocols-and-interfaces.md)。
- [ADR-0032](../decisions/ADR-0032-upstream-ssh-backend.md)、[ADR-0049](../decisions/ADR-0049-ssh-custody-modes.md)、[ADR-0056](../decisions/ADR-0056-windows-ssh-initiator.md)。
