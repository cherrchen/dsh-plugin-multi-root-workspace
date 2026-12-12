---
schema: 1
id: ADR-0057
type: adr
status: accepted
lang: zh
date: 2026-12-12
---

# ADR-0057：内部 Monorepo、领域化 Ports/Adapters 与 Host 无关共享 Core

状态说明：Accepted（Stage 5D 维护者授权，2026-12-12）。本决定只固定工程组织原则，不冻结包布局、目录名、TypeScript 接口或构建工具；那些属于 Stage 5E 目标规格。

## 背景

现状是单包 out-of-tree 插件：`src/` 内按文件名横向分层，Host、授权、Registry、文件与远端能力混在同一构建单元。Stage 5C.2 把 Round 4 的共享 Core 内嵌进同一制品，用真实 Host、TUI 与双发行验证了「Host Adapter 与业务 Core 分离」可行：同一 Core 同时服务 Web profile、TUI 与 CLI，且授权只经一条 use case 路径。

但 PoC 的组织方式是纵向切片（`src/stage5c2/core/*`、`providers/*`、`management.ts`），不是长期模块边界：领域逻辑、平台方言、Host 集成与证据夹具仍互相可达，缺少可执行的依赖方向约束。若把 PoC 目录结构当成目标架构，会把实验切口固化成产品结构。

维护者已批准的方向是：Internal Monorepo、Ports & Adapters、按业务领域与能力划分职责、Capability 模块化与 Environment-aware Architecture、共享业务逻辑、Host/UI Adapter 不拥有独立授权真源、Out-of-tree only。

## 决策

1. **单一内部 monorepo。** 交付树是一个 pnpm workspace 私有 monorepo；不以多仓拆分，也不 fork 上游仓库。
2. **按业务领域与能力划分模块。** 模块边界跟随领域：身份与成员、授权与访问级别、Registry authority 与持久化、执行适配（fs/sandbox/进程）、文件与预览、远端环境与传输、Agent 上下文（指令/Skills/LSP）、Worktree、Auto Review 与 OPS 适配、Host 集成、发行与兼容。
3. **Ports & Adapters。** 领域用例只依赖端口接口（存储、authority、执行、环境、Host 通道）；平台与 Host 由 adapter 实现。Adapter 负责翻译与接线，不复制领域判定。
4. **Host/UI Adapter 不含授权真源。** Web、Desktop、TUI 及命令面都是同一 Core 的投影；每个 Adapter 只能请求用例、渲染结果，不得自行计算可写集合、缓存 grant 作为判定依据或维护第二份授权状态。
5. **Environment-aware，而不是按环境分叉代码。** 本地与远端环境共享领域模型与用例；能力差异由环境能力声明与端口实现表达，不用 `if (remote)` 分支重写授权逻辑。
6. **Capability 模块化。** 可选能力（SSH、Auto Review、OPS、Worktree）以模块装配，默认关闭；缺失模块只让该能力缺席，不改变核心授权判定。
7. **Out-of-tree only。** 不修改上游 `deepseek-harness` 任何包；不把上游接受 Issue/PR、上游新增接缝作为交付前置条件；需要上游缺失能力时只记录为产品限制或本地适配。
8. **本决定不预先规定** 包数量、包名、目录层级、模块间 import 规则的具体形式、构建编排与测试分组；这些在 Stage 5E 规格中定义，并由依赖图门禁落实。

## 备选方案

- **维持单包横向分层。** 构建简单，但无法表达模块边界，也无法约束「Adapter 不得持有授权」；PoC 已经证明纵向切片的可达性会掩盖越界依赖。拒绝。
- **多仓拆分。** 跨仓原子变更、版本对齐与 CI 成本高，且与「内部 monorepo」的批准方向冲突。拒绝。
- **Fork 或 patch 上游。** 违反 out-of-tree 红线与不依赖上游接受的前提。拒绝。
- **每个 Host 独立实现业务逻辑。** 会产生多个授权真源与行为漂移，直接违反「共享业务逻辑」与「单一真源」。拒绝。
- **先定完整包布局再写代码。** 会把未经证据的形状固化；Stage 5D 明确不提前确定 Monorepo package 布局。拒绝。

## 后果

- 模块边界可以用依赖图、分层断言与契约测试锁定；`imports:check` 类门禁从「解析正确」升级为「方向正确」。
- 同一 Core 服务全部 Host，行为一致性与测试复用提高；Host 专属证据仍必须单独取得。
- 构建与发行复杂度上升：同一源码要装配两个完整制品，需要明确产物装配规则与自包含校验。
- 在 Stage 5E 定稿前，实现不得引入与新边界冲突的临时目录；PoC 的 `stage5c2` 结构只作为证据，不作为目标。
- 需要新增「Adapter 不得成为第二真源」的评审检查项与后续验证义务（见验证义务登记表）。

## 相关文档

- [ADR-0058](./ADR-0058-single-artifact-dual-activation.md)：单制品双激活模式的运行时分界。
- [ADR-0063](./ADR-0063-host-integration-and-acceptance-split.md)：Web/Desktop/TUI 的 Host 集成与验收分层。
- [ADR-0064](./ADR-0064-dual-complete-artifacts-and-version-certification.md)：双制品发行与版本策略。
- [本地核心架构](../architecture/local-workspace.md)：当前 Provider 与 scope 结构。
- [本地授权合同](../contracts/local-authorization.md)：授权不变量与验证映射。
- [阶段 5D Living Plan](../plans/active/2026-12-12-stage-5d-architecture-decision-closure.md)：本决定的执行与证据索引。
