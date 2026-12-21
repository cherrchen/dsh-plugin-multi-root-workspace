# 故障排查（Troubleshooting）

English: [README.en.md](./README.en.md)

## 这里存放什么

已经验证、具有重复价值的问题处理经验，每条记录通常包括：

- Symptoms（症状）；
- Root Cause（根本原因）；
- Diagnostics（诊断方法）；
- Verified Solution（已验证的解决方案）。

## 不应该存放什么

不要把所有一次性报错都记录进来。

只有预期会复发、且排查成本较高的问题才值得记录。

## 当前状态

- [client bundle 不进 web 启动图：bundle patch 只挂子路径行](./client-bundle-not-in-boot-graph.md) — footer 槽位注册静默失效的根因与修复。
- [面板报"无法连接到 dsh 主进程"（HTTP 405）](./panel-channel-http-405.md) — 通道注册被 cordis 服务解析静默吞掉的根因与修复。
- [登记远端目录报 `NO_CIPHER_MATCH`](./ssh-stream-cipher-boringssl.md) — Electron/BoringSSL 不实现上游固定的 GCM-PSK 套件，Host 在本地创建 TLS 上下文时失败；插件在两端追加 ChaCha20-PSK fallback。
- [面板 SSH 区块只显示“操作失败。”](./ssh-panel-operation-failed.md) — Schemastery volatile 字段泄漏成 `custodyMode` 对象，导致整个远端视图解析失败。
- [面板「添加附属工作区」只报“操作失败。”或目录选择器不可用](./folder-add-operation-failed.md) — 宿主组合只装了 `browse` 目录选择后端时，旧的 `uiWorkspace.pickDirectory()` 以 `directory-picker/unavailable` 拒绝；面板改为渲染上游 `directory.browser` Factory，缺失或失败时退回手输路径。
- [根目录登记被另一个 DSH 进程占用](./registry-owned-by-another-process.md) — 两进程共用 `$DSH_HOME` 时的 fail-closed lease 与接管方式。
- [Skills 长轮询占满浏览器连接池](./skills-changes-connection-pool.md) — 多个保留会话并发挂起 `skillsChanges` 时的 HAR 特征、与普通接口排队的关系，以及活跃会话单 watch 修复。
- [DSH 版本不在支持矩阵上](./unsupported-dsh-release.md) — `unsupported` / `mixed` / `incomplete` 三种判定、provider 不启动的原因，以及人工提升新版本的流程。
- [安装停在构建授权](./install-stops-at-build-approval.md) — GitHub 源码安装（或 `0.1.20` 及更早版本的 npm / tarball 安装）因构建脚本被 pnpm 拦下而失败，以及那一次 `allowBuilds` 表态怎么回；`0.1.21` 起 npm / tarball 不再需要。
- [DSH Desktop 安装后缺少 bundle 登记](./desktop-install-missing-bundle.md) — 插件页只写 `dependencies`、热启用撞上旧 provider 的重复注册，以及用 Desktop 自带 CLI 做 `remove` + `add` 的恢复路径。
- [Files 页签根选择器退化](./files-switcher-degraded.md) — 上游 `data-files-*` 钩子不是槽位契约；选择器退回菜单形态时的三态目检与修法。
- [启动器报 profile-core-mixed / profile-core-copy](./profile-core-mixed.md) — 旧版把共享上游包发成 `dependencies` 导致 profile 里出现第二份单例的根因与修法。

- [Socket / CVE 依赖告警](./dependency-security-alerts.md) — 直接依赖补丁、上游精确 pin 与 Host 根项目 override 的修复边界。
- [Windows 首次启用个人 SSH 报「远端配置文件路径或权限不可信」](./windows-personal-store-untrusted.md) — 共享 `storages` 的继承 ACL 撞上受保护个人存储合同；插件私有存储目录、首次初始化、旧存储迁移、诊断分类与 WSL Link 恢复。

## 推荐命名

使用小写中划线命名，例如：

```text
<symptom-or-topic>.md
```
