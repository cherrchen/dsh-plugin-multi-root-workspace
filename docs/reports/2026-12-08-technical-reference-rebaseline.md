---
schema: 1
id: report-2026-12-08-technical-reference-rebaseline
type: report
status: recorded
lang: zh
date: 2026-12-08
baseline: 22c16446e2e035ce163dd754d851f39d20faa505
result: pass-with-limitations
---

# 技术参考基线重建：交付记录与验收结果

## 范围与结论

本报告记录 2026-12-08 Technical Reference Rebaseline 的交付、验证与限制。结论：上游集成接缝、精确兼容矩阵、平台能力、持久化与迁移、协议与接口、配置参考、实现依赖均已建立 schema v1 owner；上一阶段报告的过时验收描述已修正；Worktree 合同中的实现策略候选与 17 条 `partial` 不变量的验证待办已记录。G-TCR-01–07 自检通过（部分带限制）；外部审计结论为**需修订后再验收**（0 Critical / 1 High / 11 Medium / 8 Low），H-01、M-01–M-11、L-01–L-07 已修订，L-08 无需整改；复核轮 R-L-01–R-L-03 编辑性修正完成。**G-TCR-08 已由维护者复核通过，本阶段已验收关闭。**

本阶段未修改生产代码、测试断言、兼容范围、安全策略、默认行为、合同语义、Schema 或文档治理规则。外部审计为只读静态审计，未修改文件；整改后复核结论为“实质整改通过”，本报告为闭包报告。

## 验证环境

- 仓库基线：`develop@22c16446e2e035ce163dd754d851f39d20faa505`；开始时工作树干净。
- 本地环境：Darwin arm64，Node `v24.18.0`，pnpm `11.25.0`。该 Node 低于 `0.2.3` 行上游 `engines`，本轮只作为文档检查与源码核对环境，不声明运行时或平台覆盖。
- 上游只读 checkout：`/Volumes/西数2T/Chen/deepseek-harness/deepseek-harness`；HEAD `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`（`dsh-v0.2.3-alpha.2`）。`dsh-v0.2.3-alpha.3` = `841f76d3c51966375ebed9b25512ebce4ac02079`；`dsh-v0.2.3-alpha.4` = `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`；三个 tag 均可在本机 checkout 解析。
- 文档门禁：`pnpm docs:check`、`pnpm docs:format:test`、`git diff --check`。
- 代码证据：只读源码、测试入口、构建配置与历史证据；未运行全量 `pnpm test`、平台矩阵、kernel probe、live SSH、Windows/WSL 实机、浏览器端到端或打包/安装验收。

## 结果与证据

### 交付物

| 交付 | 内容 |
| --- | --- |
| [上游集成接缝](../reference/upstream-integration-seams.md) | Provider 替换/lifecycle、Cordis 服务/事件/waterfall、文件系统与沙箱、导入解析、客户端槽/DOM/Fork、Auto Review、打包契约；10 个最危险接缝与使用规则 |
| [兼容矩阵](../reference/compatibility-matrix.md) | 29 个本地精确发布、8 个 SSH 发布、14 个 Auto Review 联合发布、包分类、开发 pin、能力子矩阵、判定顺序、静态门禁与 CI 车道 |
| [平台能力](../reference/platform-capabilities.md) | macOS Seatbelt、Linux bwrap/Landlock、Windows ACL/ambient deny、Full-access 围栏、SSH B/C/POSIX、远端 Files 上限与证据边界 |
| [持久化与迁移](../reference/persistence-and-migrations.md) | 本地 Registry 域、authority/lease、Worktree sidecar、远端 grant、个人 SSH 配置/凭据/initiator/Bridge、版本与迁移 |
| [协议与接口](../reference/protocols-and-interfaces.md) | Registry v1 NDJSON、面板 RPC、Workspace Files、Remote Files、SSH Helper v3、SFTP v3、remote-2、manifest、错误码与弱校验审计 |
| [配置参考](../reference/configuration.md) | 行配置键/默认值/校验、实时 Settings 与优先级、持久化管理面、隐藏/实验字段 |
| [实现依赖](../reference/implementation-dependencies.md) | 五个构建面（Node host、Windows runner、浏览器、Auto Review、WSL Bridge）、模块依赖图、实际类型级环、禁止图、安全关键路径、技术债务 |
| [Reference 索引](../reference/README.md) / [English](../reference/README.en.md) | 区分当前 v2 owner 与点时间/运行参考；legacy 文档不再独自承担当前技术权威 |
| [阶段计划](../plans/completed/2026-12-08-technical-reference-rebaseline.md) | Decision Map TCR-001–013；§TCR-002 策略候选；§TCR-003 Verification 待办；§TCR-013 审计整改 |
| [上一阶段报告](../reports/2026-12-08-domain-contract-rebaseline.md) | 修正过时的“待验收/后续事项”描述，明确外部审计已完成、验收提交为 `22c16446` |

### 关键结论

**上游接缝。** 最常见的耦合不是“调用一个公开方法”，而是三类混合：Provider 子类化、Cordis waterfall/服务方法、以及结构探测/克隆。最危险的漂移点是新增文件 mutation、内核方言 argv、Full-access 消费者、Session origin/effective cwd 分离、Provider 冲突门禁、Auto Review Loader 内部、单例身份、精确支持矩阵、bare-package client anchor 与 entrypoint-only 导入规则。

**兼容矩阵。** 本地支持 29 个精确发布，SSH 是 8 发布后缀，Auto Review 是 14 发布联合集；`0.2.3-alpha.1` 因发布 vendor pin 不可启动而排除。多数能力差异用结构/能力探测处理，真正的版本字符串策略只有本地/SSH/Auto Review allowlist、OPS `0.2.*` 与预览复用 SSH 下限。

**平台。** macOS Seatbelt、Linux bwrap/Landlock、Windows ACL 都是写限制而非读隔离；Windows 还有 ambient deny-token 的 Full-access 路径。SSH 当前只发布 personal custody，B/C 各自独立证明、不互相回退；Electron、macOS/ARM64 完整矩阵、独立 OS 进程等仍为 NOT_RUN。

**持久化与协议。** Registry 是 version 1、单表 `roots`、按主根词法拼写键控的 JSON 域；authority 是 store-wide lease + 内核认证 IPC；Worktree sidecar 不参与授权；远端 grant 是独立域；个人 SSH 配置拆成环境/绑定，凭据未版本化。协议层分为 Registry v1、面板 RPC、Workspace Files/Remote Files、SSH Helper/SFTP/remote-2，并有明确的错误码 owner 与弱响应校验清单。

**实现依赖。** 运行时无 barrel 环；存在一个浏览器类型级 SCC（`files-tree/adapter` ↔ `file-preview/install`），反向边被 `import type` 擦除。Registry（3,369 行）与 command（1,471 行）是主要多职责枢纽；兼容适配器、三个 fork、大型客户端样式/组件与历史 broker 是主要债务。

### G-TCR 自检

| Gate | 状态 | 证据与限制 |
| --- | --- | --- |
| G-TCR-01 Ownership | pass | 当前技术事实由 8 份 schema v1 reference 拥有；索引明确区分 point-in-time/运行参考；旧文档保持 legacy，不改写、不刷新哈希 |
| G-TCR-02 Seam traceability | pass | 接缝分类、插件入口、上游 tag/path 与漂移后果已列表；alpha.4 tag 与 commit 已解析，历史版本按各自 tag/commit 引用 |
| G-TCR-03 Compatibility | pass | 29/8/14 矩阵、开发 pin、peer、静态门禁与 CI 车道与源码一致；隐含 minima 与测试强度列入限制 |
| G-TCR-04 Platform evidence | pass-with-limitations | 区分 UNIT/CI-RECORDED/ARCHIVED-LIVE/NOT_RUN/PARTIAL；本轮未运行平台或 live 证据 |
| G-TCR-05 Persistence/protocol/config/deps | pass-with-limitations | 格式、版本、上限、错误码与模块图有源码/测试入口；部分格式缺少直接测试或存在 backend 行为差异 |
| G-TCR-06 Prior-stage leftovers | pass | 报告状态已修正；Worktree 策略候选已分类记录；17 条 partial（非报告原列的 14 条）、Node 限制与平台缺口已移交 Verification Rebaseline |
| G-TCR-07 Documentation gates | pass | `pnpm docs:check`、`pnpm docs:format:test`、`git diff --check` 通过（见下） |
| G-TCR-08 Maintainer acceptance | pass | 外部审计 1 High / 11 Medium / 8 Low 已整改；复核轮 R-L-01–R-L-03 已修正；维护者复核结论为“实质整改通过”，本阶段验收关闭 |

### 验证结果

- `pnpm docs:check`：通过，96 份 v2 checked / 175 份 legacy skipped；Markdown 本地链接、计划生命周期、索引与结构检查均通过。
- `pnpm docs:format:test`：8/8 通过。
- `git diff --check`：通过。
- 新增/编辑的 reference、plan、report、roadmap 与上一阶段报告：本地链接 0 缺失。
- Legacy ratchet：175 个条目的文件哈希全部匹配；未刷新旧哈希，未编辑 legacy 正文。
- 未运行：全量 `pnpm test`、`compat:check`、`typecheck`、`build`、`kernel:probe`、`smoke`、`pack:check`、`smoke:packed`、`registry:probe`、平台矩阵、live SSH、Windows/WSL、浏览器端到端。

## 限制与未验证项

- 本轮没有生产代码、测试断言、默认权限、兼容范围或合同语义变更；文档交付不构成运行时验收。
- 上游 checkout 的 HEAD 是 `0.2.3-alpha.2`，但 `alpha.3`/`alpha.4` tag 均可解析；`alpha.4` 的路径事实以该 tag 源码为准。历史版本的逐版源码审查仍是点时间材料，不在本轮重跑。
- 平台能力中的 UNIT/CI-RECORDED/ARCHIVED-LIVE 是证据分类，不是本轮执行结果；历史记录不自动代表当前 HEAD。
- 17 条合同不变量仍为 `partial`；Node `24.18.0` 低于 `0.2.3` 行上游要求；Node 26 lane、无条件 Windows CI、Electron B/C、macOS/ARM64 完整矩阵、独立 OS 进程、Windows→macOS 目标、GUI i18n、Desktop Save As、WSL 关闭场景等仍缺失。
- `single` JSON unit 没有 `backupRecord`，与两个域声明的 `invalidRecords: 'backup-and-skip'` 存在实现/注释差异；已记录为待验证技术债，未在本阶段修改代码或合同。
- 部分 panel 响应只做格式校验，不做语义权威校验；安全仍依赖 host 端每次准入。协议文档已列出弱校验清单。
- 若干“最低版本”是注释/历史审查结论，不是可执行门禁；Skills、Worktree Settings、`tools.guard`、session persistence、客户端原语属于此类。
- Worktree 策略候选与 17 条 partial 不变量只记录，不在本阶段修改合同或实现；目标架构与 Monorepo 边界未设计。

## 后续事项

1. **维护者复核与验收（已完成）。** 复核[外部审计结论与整改](../reviews/2026-12-08-technical-reference-rebaseline-audit.md)、本报告、[阶段计划](../plans/completed/2026-12-08-technical-reference-rebaseline.md)、7 份新 reference 与索引；复核结论“实质整改通过”，计划已移入 `docs/plans/completed/`、`acceptance: accepted`，本报告为 `closure_report`。
2. **Verification Rebaseline。** 按“平台 × 版本 × 证据类型”验证 17 条 partial 不变量、Node 限制与缺失的平台/live 证据；不得以文档 Lint 或测试文件存在代替运行时通过。
3. **Target Architecture Design。** 讨论 §TCR-002 的实现策略候选：Worktree 的 Git 适配器、触发模型、观察机制、sidecar 格式与线协议版本化；不得改变授权、清理、默认关闭与不自动增删边界。
4. **外部审计复核（已完成）。** 审计对象为 `22c16446` 工作树上的文档变更，结论见[审计记录](../reviews/2026-12-08-technical-reference-rebaseline-audit.md)；H-01、M-01–M-11、L-01–L-07 已修订，L-08 无需整改；复核轮 R-L-01–R-L-03 已修正，维护者复核通过。
5. **技术债后续。** `single` JSON backend 的 `backup-and-skip` 差异、POSIX 凭据无版本化、manifest 无文件大小上限、Worktree sidecar 的 revision 校验强度等，需要单独评估是否进入实现计划。

本报告不构成运行时验收、目标架构批准或下一阶段启动授权。
