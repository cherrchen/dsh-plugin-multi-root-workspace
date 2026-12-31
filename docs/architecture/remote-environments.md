---
schema: 1
id: arch-remote-environments
type: architecture
status: current
lang: zh
date: 2026-12-30
---

# 架构：SSH 远端环境

## 职责与边界

SSH 远端环境把已登记的远端目录接入同一 Session，提供两类能力：

1. 显式工具 `remote_copy` 与 `remote_bash`，在已登记根上做有界复制与受限命令。
2. Files 页签中的只读浏览、预览、搜索与下载，按绑定分别开启。

边界：远端能力默认关闭；插件不修改上游 SSH 包，只通过可选 peer 与公开服务接入。当前只开放个人 SSH；团队托管与 hardened broker 不发布。Windows 不能作为远端目标；Windows 发起端是独立的实验性后端。原生透明远端执行（G6）不在当前架构内。

## 组件与依赖

| 组件 | 源码 | 职责 |
| --- | --- | --- |
| 远端工具行 | `src/remote/tools.ts` | 开关、兼容/品牌/控制面检查、注册 `remote_copy` / `remote_bash`、卸载 |
| 控制面 | `src/remote/plane.ts`、`src/remote/manifest.ts` | 部署清单、远端域、就绪状态与能力投影 |
| 连接与环境 | `src/remote/ssh-environment.ts`、`src/remote/personal/` | 个人 SSH 连接、主机身份、Helper 与凭据边界 |
| 复制 | `src/remote/transfer.ts`、`src/remote/local-sink.ts` | 有界分帧、无覆盖发布、内容核验 |
| 命令 | `src/remote/exec.ts`、`src/remote/ssh-exec-backend.ts` | 受限远端命令、取消与退出状态 |
| Files 服务 | `src/remote/files-service.ts`、`src/remote/files-contract.ts`、`src/remote/files-search.ts` | 列举、预览读取、搜索与下载端点 |
| 客户端 | `src/client/files-tree/`、`src/client/file-preview/`、`src/client/` | 远端行、预览 Viewer、连接与绑定管理 UI |
| Windows 发起端 | `src/remote/initiator/`、`src/remote/wsl-*` | B（Windows OpenSSH）与 C（WSL2 Bridge）后端及部署记录 |
| 兼容与加载 | `src/compat/ssh-packages.ts`、`src/compat/dsh-version.ts` | 可选 peer 分类、SSH allowlist 与按需加载 |

依赖方向：tools → plane/manifest → environment/connection；files-service 只依赖控制面授权与 owned SFTP 通道；client 只依赖面板 RPC 契约，不 import SSH 传输代码。

## 数据流与生命周期

**开启。** 用户在设置中显式开启并确认风险；plane 读取部署清单，校验 SSH 兼容门禁、provider 品牌与部署检查，然后挂载工具行。关闭时卸载工具并关闭控制面。

**连接与绑定。** 用户添加个人连接，验证主机密钥，安装/检测 Helper；随后把一个远端目录绑定为当前工作区的远端根。普通 Root 登记会实际连接并验证目录存在性与对象身份，执行前复验 `verifiedTarget`，变化即 `withheld`。只有 Files 的 `stable-path` 能力才是部署断言，不能推广到全部绑定；未登记或已撤销端点拒绝。Helper 安装分阶段记录：远端已安装/已校验与 Host 已登记分别记录；`config-commit` 失败表示远端成功但本地登记失败，不改变已保存连接；不确定结果不重发写操作。

**工具调用。** 每次 `remote_copy` / `remote_bash` 在 Registry 排序准入；复制校验源/目的根、相对路径、大小、暂存与无覆盖发布；取流结束后三探测复核源对象（父 realpath、目标 realpath、目标 lstat），真实状态应答（不存在、改型、内容或时间漂移）记 `source-changed`，传输丢失或请求中断仍归 `source-connection-lost` / `cancelled` / `transfer-timeout` / `admission-changed`，不误报为漂移；失败提示按结果的 staging 字段有界表述，`residual`（含回执丢失而零残留）与 `unknown` 只提示可能残留并要求先核实归属，不宣称已清理或仍在位；命令在已打开且通过最终准入的连接上 spawn，输出与超时有界。取消在最终发布/spawn 前复查；结果不明不重放。

**Files。** [Authority 的有序准入](../../packages/authority/src/admission.ts)在同一工作区和 SSH 环境内核对当前登记摘要、目标证明与部署。摘要须唯一匹配，请求不得携带本地目标。四种操作均需读取权限和 `directoryListing=stable-path`。内部标识只供受信调用方匹配意图，不能当作新增的公开工具或授权证明。

| 操作 | 内部标识 | 意图 | 另需独立确认 |
| --- | --- | --- | --- |
| 列举 | `remote_list` | `list` | 无 |
| 搜索 | `remote_search` | `search` | `fileSearch=stable-path` |
| 预览 | `remote_preview` | `preview` | `filePreview=stable-path` |
| 下载 | `remote_download` | `read` | `fileDownload=stable-path` |

[准入专项](../../tests/contracts/authority.spec.ts)覆盖换绑和撤销。SSH 准入不授予本地根权限，[私有执行投影](./authority-storage.md)仍限本地。Host 在 SSH I/O 前和交付前分别准入，核验实际连接、目标与端点能力。租约只观察授权元数据。详细时序与预算见[Files 浏览架构](./file-browsing-providers.md)和[远端预览架构](./remote-file-preview.md)。

[私有核验](../../packages/authority/src/protocol.ts)只供受信 Host 核对同一次 SSH 准入。Owner 在原队列内沿用 SSH 授权条件，先核验监督来源、原连接和有效登记。Follower 还要核对原监督票据，并确认登记和会话绑定的应答均来自原通道。两端根据原请求和当前绑定复算含全部拒绝边界的快照。分类行留在受信通道，主机只消费与本次调用匹配的准入、模式和能力摘要。业务入口取不到这些核验材料，也不建立本地执行帧。

[主机入口](../../src/production/root-gate.ts)只允许同一已装主机绑定一次适配器。各入口共用[调用标识](./managed-installation.md)的分配规则。核验沿用本次分配的 UUID 原拼写，改变大小写不能再次消费同一次应答。子操作须关联仍有效的原父调用，共用取消信号，截止时间不能延后。缺证、旧端、连接变化或复算不符时拒绝，不改走公开准入，也不另发本地请求。

远端入口要求原文件与沙箱服务均有插件品牌。监督 Native 使用原生服务的例外不适用于 SSH。Windows 还要核对本次实际选定的后端，不能根据操作系统名推定。缺少选定后端证明时，列举、搜索、预览、下载、命令与复制均不开放。

[受管 Files 核验](../../packages/features/src/remote.ts)由原 Host 的登记读取函数关联到 `bindInstalledSsh`。每次只消费原连接读取的一条记录和原会话引用，按本次用途向 Owner 核验。读取记录的预算、主机绑定、会话策略或连接变化时拒绝。

[Files 桥](../../packages/distribution/src/internal/feature-adapters.ts)将答复绑定到本次请求的预算对象、取消信号、截止时间、用途和端点。列举、预览读取和下载启动各消费一次答复。只有同次搜索遍历和同一下载的分块读取可以沿用该次准入。请求结束即失效，后续操作不能借用上次会话。搜索按 [ADR-0054](../decisions/ADR-0054-remote-file-browsing-parity.md) 读取忽略规则，包括根内和嵌套仓库的 `.git/info/exclude`。

受限 Files 的 SSH 适配器在 helper 打开或身份核验失败时，依次释放已取得的 helper 和原始连接，各尝试一次。清理异常不覆盖原拒绝原因。连接登记后，句柄释放、连接关闭和传输层关闭共同等待该连接的收尾。传输层开始关闭即拒绝新打开，等待在途打开与已登记连接收尾后只释放一次 SSH 端口。原始连接返回后和 helper 身份核验后均复查来源与预算，关闭或撤回后迟到的资源只清理、不交付。

预览读取取消或超时后仍可用原资源重新核验并重读。下载在同一句柄上完成目标探测、取流与逐块读取。结束、取消、超时或失联时，桥停止续读并依次释放流、连接和句柄。文件 CLOSE 未确认时不提交末帧；流、连接或句柄任一步骤未确认释放时不交付已读字节，但三个步骤仍依次各执行一次。清理期间保留传输记录，原调用、重复取消和并发关闭共同等待同一次释放；读流自身的重复清理也汇入进行中的 CLOSE。Files 在清理完成后才归还下载名额。即使末帧校验已通过，释放期间收到取消也不交付末帧。桥关闭汇入仍在取流、尚未登记传输的启动操作，迟到的流被拒绝并等待其释放完成。见[业务回归](../../tests/contracts/features-remote.spec.ts)和[传输回归](../../tests/contracts/features-remote-bridge.spec.ts)。

受管 Host 的外层 Files 入口仍需原始会话来源和专用派发。受管复制缺少 [ADR-0034](../decisions/ADR-0034-binary-transfer.md) 要求的同次双端准入，命令缺少原工具派发来源，均在连接前拒绝。现有复制流程在发布前复核两端登记摘要，这项检查不能替代 Owner 的双端准入。离线回归不证明实际部署或远端交付。

**Windows 发起端。** 选择 unset / Windows OpenSSH / 一个受信 WSL2 发行版；每个后端独立完成证据链后打开远端授权域。切换分两阶段：部署/证明失败且尚未切换时不写新记录，旧代次继续；用户确认切换后旧代次立即退役，新代次证明失败保持不可用，不回退到旧代次。切换只经受保护的 Host/Settings 确认通道，部署证明写入受保护 CAS 日志；活动后端与代次绑定已登记连接，代次变化或不可用使旧连接与授权失效。

**关闭、撤权与清理。** 停用先停止接纳新的 SSH 操作，取消并收束在途传输、连接和 Helper，再按依赖逆序拆除 fiber（sandbox → subprocess → fs → ssh → policy → projections）。`disposeAll()` 幂等，后续与并发重复调用共享同一完成；`open`、`openSftp` 与 `openTransferSftp` 在进入和异步完成后都检查关闭状态，关闭开始后才完成的连接立即释放并拒绝返回。传输先中止并等待收束，随后 Helper 与 SFTP 会话逐项独立清理；单个 Helper、SFTP 会话或 fiber 失败只记录带资源标识的警告，其余资源继续释放。personal 子树等到控制面就绪再挂载；配置保存更新现有管理器；环境授权身份变化只废弃该环境的 SFTP 与 Helper 代次；已无绑定引用的目录 Helper 在撤权复核后回收；其他环境与仍有效目录继续使用已有连接。设置写入走 Host `settings`，行必须通过 `settings.describe()` 读取实时值。

Windows 与 POSIX 的 `remote_copy` 纠错提示均由 [endpoint-candidates.ts](../../src/remote/endpoint-candidates.ts) 从当前会话的可用本地根、策略和已登记远端配对生成。提示不授予权限，重试仍执行完整准入。

## 失败与安全边界

- 默认组合不挂工具、不建连接；未挂载时调用为工具不存在。
- 缺包、错版、平台不符、清单无效、品牌冲突或控制面未就绪时 SSH 缺席；本地 profile 不受影响。
- 个人凭据由本机 Host 持有；凭据、私钥、socket 票据、原始 SSH 诊断与捕获异常不进入模型上下文、面板投影或日志。业务命令 stdout/stderr 是工具结果，按 64 KiB/路、合计最多 128 KiB 的预览预算返回模型。
- 复制在缺少无覆盖原语或内容核验时拒绝该方向；只读目的、越界、目标已存在与 local→local 拒绝。
- 在途远端命令从 spawn 句柄观察 cancel/timeout/授权变化并包含启动确认；owner 通知各 Host 重新准入，1s 复检，单次复检 5.5s 截止；终止原因固定为 `revoked` / `cancelled` / `timeout`，无法确认返回 `unknown` + reconcileId，不重放；启动确认前断连返回 `unknown` 且不发 terminate。
- Broker 无目录流、Helper 无 fd-bound 列举时浏览失败关闭；不伪造列表。
- Windows 后端失败不互相回退；部署记录与受信行不接受客户端提交的 pin 或“已部署”事实。
- 传输层异常折叠为固定错误码，不透传原始 SSH 文本。

## 兼容性与限制

- SSH 支持集合是本地 allowlist 的后缀；四类 SSH 包是可选 peer，缺包/错版只使 SSH 缺席。
- 个人模式是当前唯一开放档位；团队与 hardened broker 保留设计但不发布。
- Windows 远端目标不支持；Windows 发起端与 WSL 直接接入是实验性、默认关闭能力。
- 真实 SSH 路径、Windows/WSL 与部分账户隔离形态依赖 live 证据；未运行的组合不写成完整支持。
- 原生透明远端执行（G6）未实现；当前只有显式目标，不做 cwd 猜测。

## 代码与验证入口

- 实现：`src/remote/`、`src/client/files-tree/`、`src/client/file-preview/`、`src/compat/ssh-packages.ts`、`src/compat/dsh-version.ts`。
- 测试：`tests/remote-tools.spec.ts`、`tests/remote-tools-switch.spec.ts`、`tests/ssh-compat.spec.ts`、`tests/remote-protocol.spec.ts`、`tests/remote-exec.spec.ts`、`tests/remote-copy.spec.ts`、`tests/remote-files-service.spec.ts`、`tests/remote-files-search.spec.ts`、`tests/remote-journey.e2e.ts`、`tests/windows-ssh-initiator.spec.ts`、`tests/wsl-deployment.spec.ts`。
- live 证据：`tests/remote-ssh.live.e2e.ts`、`tests/remote-broker.live.e2e.ts`、`tests/remote-journey.live.e2e.ts`（需要部署与凭据，不在普通 CI 默认运行）。
- 门禁：`pnpm compat:check`、`pnpm test`、`pnpm pack:check`、`pnpm static-ssh-imports`（由测试入口覆盖）。

相关文档：[产品定义](../requirements/product-definition.md)、[SSH 远端需求](../requirements/remote-environments.md)、[SSH 远端合同](../contracts/remote-environments.md)、[Files 浏览合同](../contracts/files-browsing.md)、[历史归档索引](../reference/historical-archive.md)、[ADR-0032](../decisions/ADR-0032-upstream-ssh-backend.md)、[ADR-0049](../decisions/ADR-0049-ssh-custody-modes.md)、[ADR-0056](../decisions/ADR-0056-windows-ssh-initiator.md)。
