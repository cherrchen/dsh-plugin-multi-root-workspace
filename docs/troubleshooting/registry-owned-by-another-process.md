---
schema: 1
id: ts-registry-owned-by-another-process
type: troubleshooting
status: current
lang: zh
date: 2026-12-08
---

# 第二个 DSH Host 无法使用根登记（共享 authority）

## 症状

- 共用同一个 `$DSH_HOME` 的第二个 DSH Host（Desktop + CLI、两个 profile 指向同一 home）里，Folders 面板或 `/workspace-folders list` 显示登记不可用，错误码 `registry-contended`，文案类似「owned by another DSH process」。
- 该 Host 的附加根全部不授予，沙箱退化为仅主根；添加/删除失败。
- 第一个 Host 的登记与授予仍正常。

正常情况不应出现上述症状：默认共享 authority 下，第二个 Host 应成为 follower，通过内核认证 IPC 继续读取与使用附加根，而不是全部失权。

## 适用范围

多个 DSH Host 共用同一 `$DSH_HOME` 的机器。共享范围限同机器、同 OS 用户、同锁命名空间与同物理介质；网络盘、跨机器、不同用户、容器间不同挂载视图不在合同内。

## 诊断

1. 确认两个 Host 使用同一个 `$DSH_HOME`、同一版本的插件与同一介质路径。
2. 看第二个 Host 的 authority 状态：正常应为 `follower` 且 epoch 与 owner 一致；`contended` 表示拿不到 lease 且共享服务不可确认。
3. 检查 IPC 前提：POSIX 需要 `SO_PEERPIDFD` 与正常的非沙箱 Host；Windows 限同登录会话。外层沙箱、受限 token 或缺失 peer 身份接口会使 follower 安全退化。
4. 看 `$DSH_HOME/storages/multi_root_workspace.lock`（POSIX；Windows 为 named semaphore，文件可能不在）与 `sharedStorageRoot` / `leasePath` 是否指向同一目录。
5. 若错误是 `unknown-state` 或结果不明，先对账，不要重放 mutation；必要时重启持锁的 Host。

## 原因

共享 authority（ADR-0025）规定：只有持有 store-wide 内核 lease 的进程打开 JSON domain；其他 Host 是 follower，经内核认证的本机 IPC 提交管理操作与逐操作 admission。`sharedStorageRoot` 是必填的；单进程模式已移除（ADR-0028）。follower 连接被接纳不等于恢复：断线前跟踪的主根要逐 key 重新同步，全部落地才算完成。

`contended` 只在无法取得 lease 且共享服务不可确认时出现。常见原因：owner 是旧版本、没有 IPC；两个 Host 版本或介质不一致；外层沙箱/受限 token 使 peer 认证失败；`SO_PEERPIDFD` 缺失的旧 Linux 内核；Windows 不同登录会话；自定义 `leasePath` 与介质目录不一致。`unknown-state` 表示已打开 domain 的写入状态不可证明，必须隔离到重启，不能换一个内存快照继续。

### Issue #24 的历史 hot-fix

第二个 `dsh-tui` Host 曾因 Skills 查询反复 `setRegistryAuthority(false)` 通知而持续刷新并 OOM。修复后只在 `available` / `unavailable` 真正变化时通知；这不改变 lease 重试、接管或 fail-closed 语义。回归入口为 `tests/skills-authority.spec.ts`。

## 解决方案

1. 不要先关闭 owner。先让 follower 重试（`list` / 面板「重试」）；正常共享 authority 下它应重新连接并恢复。
2. 对齐两个 Host 的插件版本、`$DSH_HOME`、`sharedStorageRoot` 与 `leasePath`；自定义锁路径必须在介质同一目录下。
3. 若 follower 运行在外层沙箱、受限 token 或缺少 `SO_PEERPIDFD` 的旧内核上，改在正常 Host/CI 运行；不要关闭生产认证来“修好”它。
4. 若 owner 是旧版本或 IPC 不可用，升级/重启 owner；它退出或崩溃后 kernel 释放 lease，等待者经 `refresh()` 接管并产生新 epoch。
5. 若已进入 `unknown-state`，重启持锁的 Host，让它从磁盘重新打开；不要重放结果不明的 mutation，先对账。
6. 拆除顺序仍是：排空 mutation → 关闭 domain → 释放 lease。

## 验证与回退

- 恢复后第二个 Host 应为 `follower`，epoch 与 owner 一致，附加根重新可用；follower 不直接写介质。
- 回退：停止新 Host 或恢复原 owner；失权期间只允许主根回退、保留拒绝边界，不使用共享 temp。
- 相关合同与架构：[根注册表合同](../contracts/root-registry.md)、[Registry authority 架构](../architecture/registry-authority-service.md)、[ADR-0025](../decisions/ADR-0025-shared-registry-authority.md)、[ADR-0028](../decisions/ADR-0028-upstream-primary-identity-and-shared-only-registry.md)。
