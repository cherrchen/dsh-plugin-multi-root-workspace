[中文](./README.md) ｜ [English](./README.en.md)

# Stage 5C.2 证据索引

制品身份：`dist/stage5c2/READY.json`（复制到 `results/READY.json`）。
Tarball：`dist/stage5c2/*.tgz`；哈希见 `dist/stage5c2/SHA256SUMS` 与 `results/SHA256SUMS.artifacts`。
完整文件哈希：`results/SHA256SUMS`（results 子树）与 `SHA256SUMS`（本目录全树）。

| 证据 | 含义 |
| --- | --- |
| `results/final-native/` | 真实 DSH rc.5 Native Host：自包含安装、真实历史 `multi_root_workspace.json` 迁移、read-only 合同拒绝、grant → write/edit → bash allow → 根外 deny → revoke → deny |
| `results/final-enhanced/` | Enhanced 受控冷启动、品牌 fs/sandbox、workspace-write/read-only 固定根/protected full-access、路径替换 `redirected`、真实工具 allow/deny |
| `results/lifecycle/` | scoped 安装与 dump-config、0.2.0→0.2.1 升级保留 store/grant、remove 后重装确认、坏 Core schema inert、双名冲突 |
| `results/takeover/` | 第二 Host follower；SIGKILL owner 后 follower→owner（同 storeId，generation 前进），继续 grant/write/revoke |
| `results/pty/` | 真实 `terminal_open`（shell 后端）、`terminal_send` 写 granted 根成功/外部 `Operation not permitted`、`terminal_read`、`terminal_close` |
| `results/tui/`、`results/tui-settings-result.json`、`results/tui-follower-result.json` | 固定 TUI 真实 PTY：Settings 编辑/持久化/重启回显、Owner/Follower revision、`inherit` 命令与无 capability 拒绝 |
| `results/transaction/` | COMMIT 后/通知前与迁移中 SIGKILL：commit/receipt 持久、migration-pending fail-closed、重试完成、不同 source 冲突 |
| `results/recovery/` | 坏 activation overlay/缺失依赖 loud 报告；品牌 Provider 仍生效；同制品 Native 恢复并保留 store/grant |
| `results/hmr/` | 无关插件 v1.0.0→v2.0.0 在同一 Host 内真实 HMR（profile reload，无重启） |
| `results/equivalence/` | scoped/unscoped lib/bin 字节与归一化 patch/manifest 等价 |
| `results/safety-transaction/` | COMMIT 前 SIGKILL 原子回滚；one-shot capability 未消费；旧代际 `authority-changed`；DB/WAL/SHM 0600 |
| `results/safety-takeover/` | 确定性接管屏障：Owner 死亡后、promotion 前 `FS_SANDBOX_DENIED`；释放后同 storeId/generation+1 接管 |
| `results/safety-enhanced/` | `grants` 表不可读注入：真实 write/bash/PTY 全部 fail-closed，无 marker |
| `results/safety-composition/` | mixed/partial Provider 组合：`provider-brand-mismatch`，`allowed=false`，无权限放宽 |
| `results/safety-workspace/` | 两个 Session 的 primary 互相隔离；read-only grant 仍拒绝写；revoke 后自身 primary 恢复 |
| `results/safety-web/`、`results/safety-tui/` | Web profile 独立 Host 与 TUI 独立 Host；Desktop 专属行为 `NOT_RUN` |
| `results/capability-final.json` | 缺失/不匹配 capability 被拒绝；plan digest 强制 |
| `results/fencing-final.json` | one-shot capability 恰好消费一次；已失权 Owner 拒绝；DB/WAL/SHM/lease 0600 |
| `results/identity-concurrency.json` | 四个子进程登记四个 Profile，身份无丢失 |
| `results/fork-final.json` | Rename/rebind/fork 身份与 FR-03 撤销授权排除 |
| `results/inv-dispositions.tsv` | 全部 77 条 INV：R（Stage 5C.2 直接重证）、A（仅 AS-IS 回归）、N（未挂载/未重证） |
| `handoff/` | 原生 Linux、原生 Windows、真实 Desktop/TUI 与 PTY 正向 handoff；本机 **NOT_RUN** |

复现 Core lane：

```sh
node evidence/stage5c2/harness/capability-lane.mjs "$PWD/dist/stage5c2/build/unscoped"
node evidence/stage5c2/harness/fork-lane.mjs       "$PWD/dist/stage5c2/build/unscoped"
node evidence/stage5c2/harness/fencing-lane.mjs    "$PWD/dist/stage5c2/build/unscoped"
node evidence/stage5c2/harness/identity-concurrency-lane.mjs "$PWD/dist/stage5c2/build/unscoped"
```

安全复验命令：

```sh
node evidence/stage5c2/harness/transaction-lane.mjs --package "$PWD/dist/stage5c2/build/unscoped" --out evidence/stage5c2/results/safety-transaction
node evidence/stage5c2/harness/takeover-lane.mjs --artifact <unscoped.tgz> --out evidence/stage5c2/results/safety-takeover --dsh-bin <pinned-dsh>
node evidence/stage5c2/harness/enhanced-lane.mjs --artifact <unscoped.tgz> --out evidence/stage5c2/results/safety-enhanced --dsh-bin <pinned-dsh>
node evidence/stage5c2/harness/composition-lane.mjs --artifact <unscoped.tgz> --out evidence/stage5c2/results/safety-composition --dsh-bin <pinned-dsh>
node evidence/stage5c2/harness/workspace-lane.mjs --artifact <unscoped.tgz> --out evidence/stage5c2/results/safety-workspace --dsh-bin <pinned-dsh>
node evidence/stage5c2/harness/web-lane.mjs --artifact <unscoped.tgz> --out evidence/stage5c2/results/safety-web --dsh-bin <pinned-dsh>
```

真实 Host / 生命周期 / 接管 / PTY / 事务 / 恢复 / HMR / 等价性 / TUI 命令见 Final Closure 报告的复现章节。TUI PTY driver 来自 Lab SP-28B（只读参考，不是制品运行时依赖）。Handoff lane 不是通过证据；必须在原生目标上执行并记录输出。
