---
schema: 1
id: ref-platform-capabilities
type: reference
status: current
lang: zh
date: 2026-12-08
---

# 平台能力基线：内核沙箱、发起端与远端文件

## 范围与适用版本

本文记录当前实现（插件 `0.1.26`，基线 `develop@22c16446`）在各平台上的实际能力、准入方式与证据边界。普通本地能力适用于精确 allowlist 中的全部发布（`0.1.5-rc.2` 至 `0.2.3-alpha.4`）；SSH 远端能力只适用于 `SUPPORTED_SSH_RELEASES`（`0.2.2-rc.1` 至 `0.2.3-alpha.4`）。上游机制引用固定到 tag `dsh-v0.2.3-alpha.4`（commit `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`）。

证据标签：

- **UNIT**：源码与单元/组件测试入口存在；本阶段未重新运行。
- **CI-RECORDED**：CI 配置或历史 CI 记录覆盖；不代表当前 HEAD 已通过。
- **ARCHIVED-LIVE**：历史实机/真实 Host 证据；点时间材料。
- **NOT_RUN**：没有可引用的执行证据。
- **PARTIAL**：只覆盖部分平台、账户形态或威胁模型。

本文不复制授权语义；本地授权、Full-access 与一次性提权的不变量由[本地授权合同](../contracts/local-authorization.md)拥有。

## 技术参考

### 本地内核沙箱

| 平台 | 方言 | 机制与强制范围 | 代码入口 | 验证状态 |
| --- | --- | --- | --- | --- |
| macOS | Seatbelt | `sandbox-exec -p <SBPL>`；上游 `(allow default)(deny file-write*)` 加可写 `subpath` 授予。插件在 `workspace-write` 下克隆已观测的 allow form，追加附加根、否定写入边界与 Full-access 的受限 profile。**只限制写入；读取与网络不受限。** | `src/dialects.ts`、`src/sandbox.ts`、上游 `packages/sandbox/sandbox-local/src/profiles.ts` | UNIT + ARCHIVED-LIVE；历史 Darwin arm64 探针记录见 `docs/reference/ssh-review-20261111-evidence.json` |
| Linux | bubblewrap | mount namespace：根只读 bind、私有 `/tmp`、`/dev`、`/proc` 与 PID namespace；附加根为可写 bind。否定写入用后置只读 bind，祖先 self-bind 阻止 rename 逃逸；无法表达时 fail closed。**只限制写入。** | `src/dialects.ts`、`src/sandbox.ts`、上游 `profiles.ts` | UNIT + PARTIAL；历史 CI 曾因 GitHub Actions user-namespace 策略改用 Landlock，后续 Debian 全量运行记录过原生 bwrap 成功 |
| Linux | Landlock | launcher 白名单联合：`--ro /`、`--rw /dev/null`、`/tmp` 与各根。无法从可写授予中减去被拒绝的子树，重叠即拒绝；因此 Full-access-minus-denies 不使用 Landlock。上游可能按 ABI 报告 `partial` enforcement。 | `src/dialects.ts`、`src/sandbox.ts`、`@deepseek-ai/node-addon-system/landlock-run` | UNIT + CI-RECORDED/PARTIAL；未在本阶段重新执行 |
| Windows x64/ARM64 | windows-acl root-set runner | 独立 Node 进程经 `--upstream-runner` 加载上游 `AclSandbox`；root-set SID 授予写权限，workspace-write 授予工作区、附加根与私有临时目录。**只限制写入**；读取、网络、进程可见性仍不受限，NTFS hardlink 与低完整性读取是已知部分边界。 | `src/windows-profile.ts`、`src/windows-runner.ts`、`src/windows-runner-contract.ts`、上游 `packages/sandbox/sandbox-windows-acl/src/index.ts` | UNIT + ARCHIVED-LIVE/PARTIAL；原生矩阵记录过 39 PASS / 2 环境 skip |
| Windows | Ambient deny-token runner | Full-access 下的“ambient 减已登记写入否定”：受限 token、deny-only 普通组、常驻 deny ACE、受保护后代、owner/parent guard、祖先路径钉住、hardlink/reparse 预检。拒绝 UNC、设备与非本地根。TOCTOU 保证只覆盖预检失败，不覆盖所有并发外部竞态。 | `src/windows-profile.ts`、`src/windows-deny.ts`、`src/compat/windows-deny-preflight.ts`、`src/compat/windows-path-guard.ts` | UNIT + ARCHIVED-LIVE/PARTIAL |
| 所有平台 | 未知/歧义方言 | 无法识别 argv 形状时抛 `DialectUnrecognizedError`，再转换为 `SandboxUnavailableError`；不退回“只授予主根”或未受限执行。平台无 runner 时同样 fail closed。 | `src/dialects.ts`、`src/sandbox.ts` | UNIT；结构性安全，不是实机声明 |

上游 `SandboxProvider` 与 `LocalSandboxProvider` 的服务键、`confine(argv, policy)` 形状与 profile 构造固定到 `dsh-v0.2.3-alpha.4` 的 `packages/sandbox/sandbox/src/index.ts` 与 `packages/sandbox/sandbox-local/src/{index,profiles}.ts`。插件通过 `src/compat/sandbox-confine.ts` 保持同步/异步返回形状，不把 `confine` 统一包成 Promise。

### 强制范围的关键区分

- **fs fence 与内核沙箱不是同一层。** `src/fs.ts` 在进程内对文件 mutation 检查同一 scope 与 fresh canonical target；`src/containment.ts` 使用词法包含与 `dev/ino` 祖先回退处理别名。读路径不受 fence 限制。
- **只读根 ≠ 读隔离。** 只读根仍可读、仍可路由，只是不进入 `writableRoots`；经批准的一次性 Full-access 提权可在该次调用解除只读根与工具上限拒绝，但不解除 `protectedHome`。
- **工具上限只收窄写入。** 工具名取自 `tools/execute` dispatch 上下文，绝不读取模型参数；嵌套只收窄；非法配置使所有附加根写入被拒。
- **TOCTOU 仍是路径型边界。** 登记只在当前 canonical 路径仍等于 `recordedPath` 时授予；Windows 在 ACL 初始化前后复检根。没有消除同 UID 的检查/使用竞态。
- **Windows 能力按 root set 授予。** 每个根集合使用自己的 capability SID；绝不把主根 SID 作为所有附加根的通用授权。网络/设备路径在 profile 拓宽与 ambient deny 中被词法拒绝；这不是通用网络沙箱。
- **平台临时区不对称**：Seatbelt 包含平台临时区；bwrap/Landlock 只授予字面 `/tmp`，不一定包含 `tmpdir()`。parity 断言限定为“附加根集合与模式”。

### Full-access 与失权

`danger-full-access` 下上游 shell/PTC/PTY 可能跳过 `ctx.sandbox.confine`，因此 `multi-root-process-fence` 包装 `ctx.subprocess.spawn` / `spawnTerminal`、`ctx.shell.execute`（以及仍暴露的 `run` / `start`）与 `ctx.ptcRuntime.run` 的公开方法。只有带 `DSH_PTY_SESSION_ID` 的 agent PTY 受约束；用户面板终端直通。DSH 0.2.3-alpha.4 默认关闭的实验性终端组件存在上游限制。其 Agent 面板入口未传递该标记，插件不会补判身份。启用该组件时，不能依赖此围栏保护该入口访问的只读附加根。存在拒写边界或 Registry authority 不可用时，进程被限制为主根可写（无共享临时区）；Landlock 与 Windows ACL 无法表达 ambient-minus-subtree 时在启动前 fail closed。

### SSH 远端能力

当前公开构建只提供个人（personal）托管；团队与 hardened broker 是历史设计，不随包发布。个人模式意味着本机 Host 持有凭据，同一 OS 账户下的进程可能访问这些凭据。

| 发起端 | 目标 | 机制与准入 | 证据状态 |
| --- | --- | --- | --- |
| POSIX macOS/Linux | Linux/macOS | 官方四包栈；`ssh -G` 身份解析与唯一钉住 host key；Helper 要求远端 Linux/macOS、Node ≥24.9.0、npm、可写 Helper 目录；exec 需要 Helper，transfer 使用独立 SFTP | ARCHIVED-LIVE/PARTIAL；POSIX live 测试需 `DSH_MULTI_ROOT_SSH_LIVE` 且非 Windows |
| Windows OpenSSH（B） | Linux/macOS | 固定 `%SystemRoot%\System32\OpenSSH\{ssh,ssh-keygen,ssh-keyscan}.exe`，不走 PATH；官方 Helper stdio RPC 与逐流 TLS-PSK relay；独立 SFTP。普通 managed 会话是 key-only、非交互，但保留本机 agent/identity 配置；访问密钥安装支持一次性密码 bootstrap（`PasswordAuthentication=yes`、单次尝试、`IdentityAgent=none`、`IdentityFile=none`）。禁用 agent forwarding、其他 forwarding 与 multiplexing | ARCHIVED-LIVE/PARTIAL；已安装 Web profile 记录过 16/16 SSH endpoint 与真实工具往返；Electron B 为 NOT_RUN |
| Windows WSL Bridge（C） | Linux/macOS | 显式选择用户发行版；版本锁定的 Bridge 部署进 guest；Host 保留 Registry/准入/本地 I/O，Bridge 拥有 guest SSH/Helper/SFTP；仅 WSL2 原生 ext4、x64/arm64；Host 生成 pin 与 ACK | ARCHIVED-LIVE/PARTIAL；Ubuntu 与 Debian 记录过独立 Web profile 旅程；Electron C、ARM64、WSL 全局关闭为 NOT_RUN |
| 任意 | Windows | 不支持；manifest 在连接与能力发布之前以 `windows-target-unsupported` 拒绝 | UNIT + 负向归档证据 |

B 与 C 各自证明独立证据链，不互相回退、不借用对方证据。Windows 发起端仍是实验性、默认关闭；WSL 选择与 Bridge 部署记录不进入 Settings 投影。

### 远端 Files 能力

| 能力 | 独立断言 | 上限/边界 | 证据状态 |
| --- | --- | --- | --- |
| 目录浏览 | `directoryListing: 'stable-path'` + `read` | 只读、list-only；无 watch/search/preview/menu/open-in-app；授权元数据租约失效整棵树 | UNIT + PARTIAL |
| 预览 | `filePreview: 'stable-path'` + `read` + 浏览 | 一次完整读取，无 stat/range；双方 2 MiB，超出整份拒绝；单个自有 SFTP 通道，初始/recheck/final 有序准入；opaque UUID 资源，不落盘 | UNIT + PARTIAL |
| 搜索 | `fileSearch: 'stable-path'` + `read` + 浏览 | in-root DFS：256 目录、20k 条目、512 命中、20s；`incomplete`/`truncated` 分列 | UNIT + PARTIAL |
| 下载 | `fileDownload: 'stable-path'` + `read` + 浏览 | 16 MiB、256 KiB 帧、2 并发、120s 总/12s idle、双方 SHA-256；不可逆原生保存移交 | UNIT + PARTIAL |

`filePreview` 的发行范围直接读取 `SUPPORTED_SSH_RELEASES`，没有第二张 preview 版本表；低于 SSH 浏览下限的宿主本来也不能选择远端根。UI 的合并“Workspace file features”开关会同时写入四个断言，但 Host 仍逐项独立判定。

### 验证边界

- CI 版本分组与 Windows 镜像选择见[兼容矩阵](compatibility-matrix.md)。Windows 版本组开关不控制平台安全脚手架、原生 Authority 和双制品的 Windows 作业。三者使用相同的目标分支选镜规则。Ubuntu 22.04 用于原生 bwrap 证据，latest 保留 Landlock。
- 每个版本运行源码/安装/compat/build、`registry:probe --required`、`kernel:probe`、Vitest、三个 smoke、pack 与 packed smoke；`gate` 要求每个计划镜像 × 版本都有成功结果。
- `kernel:probe` 只导出真正执行过的方言；已验证方言在测试中不可 skip，未验证方言允许显式 skip 并说明原因。
- 当前 HEAD 的 CI 结果未在本阶段重跑；历史运行不是当前提交证据。

### 明确未验证项

| 项 | 状态 |
| --- | --- |
| Electron Windows OpenSSH B、WSL C | NOT_RUN；历史可行性记录没有建立 SSH 准入 |
| macOS / ARM64 完整 SSH 发起端矩阵 | NOT_RUN；旧 Darwin arm64 本地证据不是该矩阵 |
| 独立安装 OS 进程的 B/C 旅程 | NOT_RUN；已安装 Web profile 证据不等于该矩阵 |
| Windows B/C → macOS 目标 | NOT_RUN |
| GUI 人工 i18n / Electron GUI | NOT_RUN；键一致性与 Web Chromium 证据不等于人工 GUI 评审 |
| Desktop 原生 Save As / 远端 Files GUI | NOT_RUN |
| WSL Ubuntu terminate、WSL 全局关闭、部分 stdout 截断的 in-flight 单元 | NOT_RUN |
| Windows 第二块盘/外部 owner 原生用例、MSIX PowerShell ACL runner | 跳过，不是通过 |
| 远端 SFTP TOCTOU | PARTIAL；SFTP v3 缺少 inode/link-count 证明，同秒同尺寸重写与同 UID 写入依赖部署隔离 |
| 历史 broker/team/hardened custody | 仅历史；不随包发布 |

## 来源与验证

- 实现：`src/dialects.ts`、`src/sandbox.ts`、`src/fs.ts`、`src/containment.ts`、`src/process-fence.ts`、`src/windows-profile.ts`、`src/windows-runner.ts`、`src/windows-deny.ts`、`src/compat/windows-*`、`src/compat/ssh-packages.ts`、`src/remote/files-service.ts`、`src/remote/files-contract.ts`。
- 上游：`dsh-v0.2.3-alpha.4` 的 `packages/sandbox/sandbox/src/index.ts`、`packages/sandbox/sandbox-local/src/{index,profiles}.ts`、`packages/fs/fs/src/index.ts`、`packages/fs/fs-local/src/index.ts`。
- 测试与探针：`tests/dialects.spec.ts`、`tests/sandbox-multi-root.spec.ts`、`tests/parity-matrix.spec.ts`、`tests/windows-multi-root.spec.ts`、`tests/windows-native.e2e.ts`、`tests/remote-files-*.spec.ts`、`tests/remote-ssh.live.e2e.ts`、`scripts/check-kernel-runner.mjs`、`tests/support/kernel-runner.ts`。
- CI：`.github/workflows/ci.yml`、`scripts/ci/plan.mjs`、`scripts/ci/run-group.mjs`、`scripts/ci/gate.mjs`。
- 历史证据：`docs/reference/ssh-review-20261111-evidence.json`、`docs/reference/remote-macos-matrix-evidence-20261111.json`、`docs/plans/active/2026-11-25-windows-ssh-initiator-report.md`、`docs/plans/completed/2026-10-11-b4-b8-p2.md`。

本阶段只做只读源码与证据核对；没有运行测试、kernel probe、平台矩阵或 live SSH。上述 UNIT/CI-RECORDED/ARCHIVED-LIVE 标签不因本轮文档检查而升级。

## 限制

- 平台能力是当前实现事实，不是所有平台、账户形态与威胁模型的永久承诺；合同与验证映射以[本地授权合同](../contracts/local-authorization.md)和[SSH 合同](../contracts/remote-environments.md)为准。
- Windows 是发起端 Host，不是远端目标；Windows ACL 只限制写，不限制读、网络或进程可见性。
- 只读根不是读隔离；路径型沙箱仍有 TOCTOU 窗口。
- 历史证据不自动转化为当前 HEAD 或当前版本的执行证据；未验证项进入后续 Verification Rebaseline。
- 团队与 hardened custody 不在当前公开构建中；不要把历史 broker 文档当作当前配置参考。
