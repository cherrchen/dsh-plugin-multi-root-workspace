---
schema: 1
id: index-docs-architecture
type: index
status: current
lang: zh
date: 2026-12-22
---

# 架构（Architecture）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录描述当前实现的职责、组件、数据流、生命周期与失败边界。架构文档描述“现在是什么”，不存放未来设计、计划或历史取舍；未实现的提案不得写成当前结构。

## 文档索引

- [本地多根工作区](./local-workspace.md)：provider 替换、scope、registry、消费方与失败边界。
- [Agent 上下文](./agent-context.md)：拓扑快照、附加根指令、Skills 与 LSP 路由。
- [领域与应用核心（S6-1）](./domain-application-core.md)：纯领域身份/几何/访问/能力规则、应用端口、根管理用例与视图投影。
- [Authority 与存储（S6-2）](./authority-storage.md)：私有包中的 SQLite 事务/回执/恢复、平台 Lease 与物理身份、认证 IPC、Owner/Follower 与迁移/Profile 基础。
- [受管安装与冷启动](./managed-installation.md)涵盖私有发行包检查、预留与恢复、旧域认领及受管监督器。
- [执行适配（S6-3）](./execution-adapter.md)：私有包中的 Native 方案 A、Enhanced 双 Provider 与内核方言、X03–X08 文件效果、X09–X13 进程/Agent PTY/PTC 围栏及 `withOperation`/CD-A09 时序。
- [生命周期、组合健康与 Host 装配（S6-4）](./lifecycle-composition.md)：私有包组合健康、运行绑定、能力六关、激活协调、真实 Host 接线、逐入口拒绝及 LC-1 至 LC-4 退役/恢复；根包生产入口按 [生产接线架构](./distribution-production-wiring.md) 部分委托，正式认证保持 NOT_RUN。
- [根包生产入口与发行组合根接线（S6-6A）](./distribution-production-wiring.md)：根包 `src/production/` 共享运行时、真实 Registry 授权翻译、剩余入口的 package 生产 seam 与兼容适配器边界；本地入口收敛完成，S6-6 仍 BLOCKED。
- [发行认证执行器、封存证据与能力注册表（S6-6E/F/G）](./distribution-certification.md)：认证要求槽位与覆盖、执行器与四类 Host 驱动、封存记录、证据闭环、能力六关与正式认证门禁；当前 0/19 认证、能力保持 UNVERIFIED，S6-6 仍为 BLOCKED。
- [受管观察核验与证据限制](./distribution-managed-observation.md)
- [业务功能与远端（S6-5）](./features-remote.md)：六个 features 私有入口、真实 Node/Git/SSH/组合根接线、Host 路由、远端 Files/Preview 独立授权与 Windows 发起端。
- [Registry authority 服务](./registry-authority-service.md)：多 Host 共享存储、IPC、接管与故障处理。
- [Files 浏览提供方](./file-browsing-providers.md)：本地附加根与 SSH 远端的文件树、预览、搜索与下载。
- [SSH 远端环境](./remote-environments.md)：远端控制面、连接/绑定、工具、Files 与 Windows 发起端。
- [远端文件预览](./remote-file-preview.md)：按 provider 分派的只读预览、资源地址与读取管线。
- [历史归档索引](../reference/historical-archive.md)：MVP 时期旧架构、旧需求与旧开发文档的固定提交入口；不再作为当前依据。

远端环境的详细控制面协议与历史部署证据仍由参考文档与 ADR 承载；当前实现结构以上述架构文档与 `src/remote/` 源码为准。

## 维护规则

- 当前结构与历史/未来设计分开；被替代的设计移入历史文档或 ADR，不在当前文档中并存。
- 每个组件写明源码入口；数据流与生命周期必须能对应到实际代码。
- 失败与安全边界单独成节，说明拒绝、降级与不可证明的情形。
- 引用源码或测试时使用相对链接，路径必须存在。
- 修改后运行 `pnpm docs:check`。
