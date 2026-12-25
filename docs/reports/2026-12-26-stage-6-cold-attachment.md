---
schema: 1
id: report-2026-12-26-stage-6-cold-attachment
type: report
status: recorded
lang: zh
date: 2026-12-26
baseline: 13ca96676cd1c445f50ef7b7e83b6ba56aef0862
result: blocked
---

# Stage 6-R 冷启动与跨平台复验

## 范围与结论

接续[生产接线复核](2026-12-25-stage-6-remediation.md)，本次核对受控冷启动、旧介质排他和三平台 CI。Stage 6 保持 blocked。

## 验证环境

本机为 macOS、Node 24.22.3 与 pnpm 11.25.0。测试使用独立临时 Profile、原生租约、SQLite 及进程间通信。远端观察限于 GitHub Actions 对应提交。

## 结果与证据

13ca9667 的 [CI 51826764748](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51826764748) 观察到 Ubuntu 与 Node 26 异平台请求先建库再拒绝，Windows 生命周期因临时目录非规范拼写失败。建库调用现透传请求平台，Windows 隔离夹具使用原生规范路径。受控重开补入旧域锁竞争、目录替换、意外旧文档、同代 Follower 和事务内失锁回滚测试。该批次验证不转签其他提交。

本地首次七组测试通过 115 项、跳过 1 项。加入 COMMIT 前租约复查后，十一组通过 247 项、跳过 3 项。重开遇到旧域争用时不推进代次，释放后 Owner 取得第 2 代，Follower 同代附着。出现额外旧文件时拒绝，移除后第 3 代恢复。目录替换后连接失效。事务内释放租约时，下一代读到未变的绑定 epoch。

## 限制与未验证项

离线停写保证、普通安装、执行投影和强制能力仍缺完整证明。现有工作流仅在旧重构分支触发原生认证，导致 develop 手动运行遗漏非 CLI 车道。后续工作流沿用批准的 rc.5 选择和严格门禁，在 develop 手动运行时加入这些车道。旧运行不能证明修改后的结果。
