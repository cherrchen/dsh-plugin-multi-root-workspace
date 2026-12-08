---
schema: 1
id: guide-ssh-remote-overview
type: guide
status: current
lang: zh
date: 2026-12-08
---

# 个人 SSH 远端环境：连接、绑定与工具

[中文](./ssh-remote-overview.md) ｜ [English](./ssh-remote-overview.en.md)

## 用途与前提

个人 SSH 是默认关闭的实验性功能。开启后，Agent 可以通过 `remote_copy` 和 `remote_bash` 操作已登记的远端目录。本机 DSH Host 持有 SSH 凭据；同一操作系统账号下的进程可能访问这些凭据。

前提：

- 远端目标仅支持 **Linux / macOS**；Windows 目标不支持。
- 宿主必须在 SSH 支持矩阵内（当前 `0.2.2-rc.1` ～ `0.2.3-alpha.4`），并安装四个同版官方 SSH 可选包。
- Windows 发起端是独立、默认关闭的实验性准入面：必须显式选择 Windows OpenSSH 或受信 WSL 发行版，且每个后端自己的证据齐全后才生效。

## 使用方法

### 开启

1. 侧栏 **插件** → **Multi-root Workspace** 详情页。
2. 在设置卡中打开 **SSH 远端环境**（实验性标签），阅读风险确认并勾选。
3. 通过「SSH 远端 → 管理」或「工作区目录 → 管理 SSH 远端」进入管理界面。

### Windows 发起端（仅 Windows Host）

1. 先选后端类型：未选择（停用）、Windows OpenSSH（不使用 WSL）或 WSL（Linux 发行版）；选 WSL 后再选发行版。候选是本机已安装的用户发行版与受信配置中精确登记的发行版，系统发行版不出现。
2. 若所选发行版还没有 Bridge，按三步引导填入 `node` / `ssh` / `npm` 的绝对路径，由 Host 部署包内锁定版本的 Bridge；部署后仍需确认切换。
3. 切换分两阶段：部署/证明失败且尚未确认切换时不写新记录，旧代次继续；确认切换后旧代次立即退役，活动连接可能断开，新代次若证明失败保持不可用，不回退到旧代次。B（Windows OpenSSH）与 C（WSL Bridge）互不借用证据。
4. “已保存选择”不等于“已准入”；以界面显示的当前生效身份与后端状态为准。不要手工编辑边车或复制他人运行时目录。

| 能力 | B：Windows OpenSSH | C：WSL Bridge |
| --- | --- | --- |
| 托管 Link | 校验受保护派生配置；用户 `config` 必须是 ACL 安全、无重解析点、无额外硬链接、无 UTF-8 BOM 的普通 NTFS 文件 | 仅当前支持 Link 的 Bridge 把所需托管材料发布到选定发行版的私有 Linux 文件系统，不同步其他发行版 |
| 访问密钥/密码 bootstrap | 原生 OpenSSH + 一次性受保护 Askpass；密码为 1–4096 字节有效 UTF-8，不含 NUL/CR/LF | 需 Bridge 提供 access-key capability；不支持该能力的 Bridge 不可用 |
| 旧 Bridge | 不适用 | 可继续运行已支持工具，但没有管理面/Files；须显式部署新 Bridge，不自动升级 |
| Files | 复用 owned SFTP | 需新 Bridge 的 Files 能力；每端点独立 token/SFTP |
| guest 临时文件 | 不适用 | 托管浏览使用一次性私有 guest 文件；正常结束清理，异常中止不保证清理 |

Link 先备份用户配置，再在首行写入一条 `Include`；结果不确定时保留备份，不自动恢复。POSIX 跟随 dotfile symlink（含悬空链接）并修改链接目标；Windows 不跟随重解析点。托管 `ssh_config`、`known_hosts` 与 `askpass.sh` 位于受保护凭据根。

### 安装、升级并重启依赖

确认开启后，若当前 Profile 的 SSH 四包未就绪，界面会打开依赖修复对话框：

- `ssh-deps-missing` / `ssh-deps-partial`：一键安装或修复；
- `ssh-deps-version`：升级到当前 Host 精确版本，只写当前 Profile；
- 无一键能力时复制命令，完全退出 Host 后在运行 DSH 的机器上执行；
- 只要本次真正写入了 Profile，就进入“需要重启”引导；重启后点“我已重启，重新检测”。

四种结果要区分：初次安装/补全完成（缺失或不完整的四包已按当前 Host 精确版本写入 Profile）、升级/重新对齐完成（Host 升级后旧版四包已重新对齐）、待重启（磁盘已对齐但当前进程仍加载旧依赖）、依赖已就绪（当前 Host 能解析四个同版包）。只要本次真正写入了 Profile，`ssh-deps-restart` 也直接进入重启引导；Desktop 提供重启能力时显示“重启 Host”，否则不显示假按钮，需完全退出并重启后点“我已重启，重新检测”。`ssh-deps-private`、`ssh-deps-resolution`、`ssh-host-unsupported`、`ssh-host-platform` 不能一键修复，按界面诊断处理。

### 设置连接

1. **准备凭据**：使用本机 `~/.ssh/config` 主机别名，或使用插件托管凭据（生成 ed25519、导入私钥、保存密码）。托管私钥只保存在本机受保护凭据根；Windows 可经一次性 Askpass 导入带口令私钥。
2. **添加连接**：填写显示名、远端平台与 `用户名@主机名:端口`；使用别名时端口由 `ssh -G` 解析。点击“扫描并测试连接”，选择一条主机密钥指纹并确认保存。
3. **连接设置**：按需安装访问密钥、Link 托管凭据到 `~/.ssh/config`、安装 Helper，并勾选“允许命令执行”/“允许文件传输”。

Helper 安装前提：远端为 Linux/macOS，Node.js ≥ 24.9.0，`npm` 可运行，且 `~/.dsh-helper/<version>` 可写；Windows 发起端还要求当前后端已接线，并有可用的已保存密钥或主机别名。

### 绑定目录到工作区

连接是插件全局的，目录绑定按当前工作区保存；此步必须在有活动会话的工作区面板完成。

1. 侧栏 **工作区目录** → 「远端工作目录」→ **管理远端 Root 绑定**。
2. **添加绑定**：选择连接，输入远端绝对路径或通过 SFTP 浏览；勾选允许动作（读取/写入/执行），按需勾选本地传输配对。
3. **确认登记**：核对摘要后点击“登记到工作区”；登记时会实际连接远端校验目录存在性与真实路径（不可为符号链接重定向）。

删除连接前先解除全部工作区绑定，否则报 `environment-in-use`。绑定权限或部署状态变化后进入 `withheld`，从行尾 `…` 菜单重新“登记”即可恢复。

### Windows 在线/离线管理边界

- **不拨 SSH**：连接状态/别名、绑定增改解、未引用连接删除、本机凭据 CRUD（生成/导入/删除）只读写本机受保护配置，不建立 SSH 连接。
- **需要已接线后端**：扫描主机密钥、保存连接、连接测试、安装/检测 Helper 需要当前已接线的 Windows OpenSSH 或 WSL Bridge；WSL 还需支持对应管理能力的 Bridge。
- **Settings 通道**：插件详情页的 Settings 管理无需活动会话，可管理全局连接与凭据，但拒绝 Workspace 绑定与浏览；绑定必须在有活动会话的工作区面板完成。

### Windows 个人存储

Windows 的个人配置默认位于 `$DSH_HOME/storages/multi_root_workspace.remote/personal.json`（插件私有的受保护子目录），POSIX 保持历史布局。缺失的存储按“空配置”读取；首次保存才创建受保护目录，绝不采纳或改写共享 `storages` 的继承 ACL。不可信或损坏的存储失败关闭并给出无路径诊断。

旧默认位置 `storages/multi_root_workspace.remote-personal.json` 只在显式配置 `legacyPersonalPath` 且通过信任校验时一次性迁移，旧文件保留；显式自定义 `personalPath` 不迁移。WSL 托管 Link 在存储迁移或重置后需要按界面重新 Link。详见[Windows 个人存储故障](../../troubleshooting/windows-personal-store-untrusted.md)。

### 使用远端工具

模型只能通过 `remote_copy` 与 `remote_bash` 访问已登记的远端目录。

- 本地主根写作 `local:primary`（省略 `environmentId`）；附加根用登记的 `aliasId`；远端端点必须显式给出 `environmentId` 与绑定 `rootId`。
- `relativePath` 是根内单个普通文件的规范化相对路径，不能以 `/` 开头，也不能含 `.` 或 `..` 段。
- 复制只处理单个普通文件，目标必须不存在；以 0600 创建，不保留 mtime/可执行位，从不覆盖。多文件先打包为归档再复制。
- `remote_bash` 默认给 stdout/stderr 各 64 KiB 预览预算；可传 `maxOutputBytes`，受部署上限约束。大输出可重定向到已授权远端根内再分段查看。
- 失败结果包含稳定 `code`、`message` 与 `hint`；`unknown`、`admitted-may-start` 或 `scope: "unconfirmed"` 需要先对账再决定是否重试。`reconcileId` 用于核对本次操作。

## 行为与限制

- 每次调用前经过 Registry 两段准入（操作前准备 + 执行/发布前复核）；`read-only` 会话自动拒绝远端写入、命令执行与向远端复制。
- 远端目录必须先登记；文件发布采用临时暂存 + 校验 + 原子硬链接（不覆盖已有文件）。
- 当前只开放个人托管；团队与 hardened broker 档位不发布，也不能作为个人模式的回退。旧 team/broker 配置保持停用，需移除 `mode` / `manifestPath` / `team` / `broker` 等字段后才按个人模式重新配置；完整字段见[配置参考](../../reference/configuration.md)与[持久化与迁移](../../reference/persistence-and-migrations.md)。
- Windows 个人存储的首次初始化与 legacy 迁移见上文；不可信存储不自动修复。
- Windows 目标不支持；Windows 发起端与 WSL 接入是实验性能力。
- 关闭 **SSH 远端环境** 会卸载远端工具并关闭控制面；已启动的操作按准入与清理规则收尾。

## 故障排查

| 症状 | 处置 |
| --- | --- |
| `owner-without-remote-protocol` / 面板提示另一实例持有存储 | 另一个未开启 SSH 的 DSH 实例持有 `$DSH_HOME` 存储锁；退出后刷新 |
| `endpoint-unverifiable` | 确认 Host 在支持矩阵内，且四个 SSH 包同版 |
| `ssh-config-not-linked` | 存在托管凭据但尚未 Link；在「远端连接」点击“链接到 ~/.ssh/config” |
| `access-key-reconcile-required` | 用错误中的密钥编号在原主机核对 `authorized_keys` 后重试 |
| Helper 安装失败 | 查看失败阶段与建议；远端可能已改动时先检查安装目录与 npm 日志 |
| `helper-outdated` | 在对应连接重新安装 Helper；已登记 Root 保持有效 |
| `unknown` + `reconcileId` | 不自动重试；先到远端对账，再决定后续 |
| `invalid-arguments` | Registry 准入与 SSH/SFTP I/O 前已拒绝；按 `message`/`hint` 修正字段 |

## 相关文档

- [SSH 远端环境：Files 能力](./ssh-remote-files.md)：浏览、预览、搜索与下载。
- [SSH 远端合同](../../contracts/remote-environments.md)：执行侧不变量与验证映射。
- [SSH 远端需求](../../requirements/remote-environments.md)：用户旅程与验收。
- [SSH 远端架构](../../architecture/remote-environments.md)：控制面、连接与工具。
- [配置参考](../../reference/configuration.md)与[协议与接口](../../reference/protocols-and-interfaces.md)：当前配置、RPC 与错误码。
- [历史归档索引](../../reference/historical-archive.md)：旧 SSH 参考与旧详细指南的固定提交入口。
