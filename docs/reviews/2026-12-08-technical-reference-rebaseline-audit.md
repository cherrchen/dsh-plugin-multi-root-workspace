---
schema: 1
id: review-2026-12-08-technical-reference-rebaseline-audit
type: review
status: recorded
lang: zh
date: 2026-12-08
baseline: 22c16446e2e035ce163dd754d851f39d20faa505
result: fail
---

# 技术参考基线重建：外部审计结论

## 范围与结论

外部审计对象为 2026-12-08 Technical Reference Rebaseline 的文档交付，基线 `develop@22c16446`。结论：**需修订后再验收**。未发现 Critical；确认 1 项 High、11 项 Medium、8 项 Low。主要问题不是格式，而是安全边界表述、协议清单完整性，以及若干“规范/规则”陈述与当前源码或产物相反。

审计为只读审计，未修改文件；未运行全量测试、平台矩阵、live SSH 或打包验收。本记录列出发现与处置；整改后需维护者复核。

## 发现

### High

| ID | 位置 | 发现 | 处置 |
| --- | --- | --- | --- |
| H-01 | `reference/platform-capabilities.md` | Windows OpenSSH B 被写成“无密码登录、agent、forwarding 或 multiplexing”。实际普通 managed 会话是 key-only 非交互，但保留 agent/identity 配置；`windows-endpoints.ts` 在密码凭据下调用 password bootstrap，`windows-openssh.ts` 明确启用 `PasswordAuthentication=yes` 与单次密码尝试 | 已改为：普通 managed 会话 key-only、保留本机 agent/identity 配置；访问密钥安装支持一次性密码 bootstrap；禁用 agent forwarding、其他 forwarding 与 multiplexing |

### Medium

| ID | 位置 | 发现 | 处置 |
| --- | --- | --- | --- |
| M-01 | `reference/upstream-integration-seams.md` | 把 `fs/observed` 与三个 intent 事件一起标为“不消费”。实际 `src/instructions.ts` 注册了 `fs/observed` listener，用于 OPS evidence 与工具触碰/指令投递 | 已拆分：intent 事件不消费；`fs/observed` 是真实生产依赖 |
| M-02 | `reference/protocols-and-interfaces.md` 面板章节 | 未覆盖同一 channel 的 6 个 Worktree 端点、3 个 Skills 端点 | 已新增端点表、请求/响应、字段约束与错误 owner，并链接合同 |
| M-03 | `reference/protocols-and-interfaces.md`、`upstream-integration-seams.md` | Workspace Files 方法清单遗漏 `readAll`/`readRelated`，且范围写成“仅 pre-0.2”。实际 `0.1.5-rc.2`–`0.1.6-alpha.2` 有这两个方法，`0.1.7-alpha.1` 起由 `readBytes` 取代 | 已补方法并修正版本范围 |
| M-04 | `reference/implementation-dependencies.md` | “barrel 不得急切导入 `remote/**`”与源码相反：`index.ts` 导出 `registry.ts`，后者静态导入 `remote/plane`；`dsh-llm` 必须延迟不适用于两个 Auto Review bundle，其产物确有静态 value import | 已按构建面拆分规则：host barrel 可静态导出 core host（含 registry→remote/plane），但不得静态拉入 SSH peers；最小组合的 barrel/instructions/Skills 延迟 optional peers；Auto Review 独立 bundle 允许静态 `dsh-llm` |
| M-05 | `reference/implementation-dependencies.md` | 声称 `scope.ts` 记录 `readConfinement: false`；该字段只在 `review-context.ts` | 已改为：`review-context.ts` 记录该字段；`scope.ts` 只以 `writableRoots`/`deniedRoots` 表达写限制 |
| M-06 | `reference/persistence-and-migrations.md` | “POSIX 凭据损坏读为空”过强。`credentials.ts` 只对合法非数组 JSON 返回空；语法损坏会抛错，最终可能成为 `panel/internal` | 已区分非数组与语法损坏 |
| M-07 | `reference/protocols-and-interfaces.md` | “主根绝不 canonical 化”混淆身份键与响应字段。Registry 键是 cwd 原样，但 `RootsView.primaryRoot` 在 `command.ts` 经 `canonicalRoot()` 投影 | 已明确区分身份键与显示/投影值 |
| M-08 | `reference/compatibility-matrix.md` | 将 CI 计划一致性归给 `compat:check`；该脚本不读 CI。CI 矩阵由 `scripts/ci/plan.mjs` 与 `tests/workflows.spec.ts` 校验 | 已分开两类门禁，并补充 `scripts/ci/gate.mjs` |
| M-09 | `reference/compatibility-matrix.md` | 缺失版本说明写成 `0.2.1-rc.4` 后直接到 `alpha.2`；实际是 `0.2.1-rc.5` 后 | 已修正 |
| M-10 | `reference/upstream-integration-seams.md` | `subprocess` 上游路径写成不存在的 `packages/core/subprocess/src/index.ts`；alpha.4 实际为 `packages/subprocess/subprocess/src/index.ts` | 已修正源码锚点 |
| M-11 | `reference/upstream-integration-seams.md` | Document actions 槽位写成 `0.2.2-alpha.3` 加入；上游 `0.1.7-alpha.1` 已存在，最早三个受支持发布没有 | 已改为 `0.1.7-alpha.1+` |

### Low

| ID | 位置 | 发现 | 处置 |
| --- | --- | --- | --- |
| L-01 | `reference/persistence-and-migrations.md` | “失败清理临时文件”只覆盖 rename 失败；write/fsync 失败会遗留临时文件 | 已改为：rename 失败尝试删除，write/fsync 失败可能遗留 `.tmp` |
| L-02 | `reference/protocols-and-interfaces.md` | remote-2 “七码”漏列 `invalid-arguments` | 已改为完整固定码列表 |
| L-03 | `reports/2026-12-08-domain-contract-rebaseline.md` | 已修复清单排除 M-14，但审计记录与 ADR-0045 状态证明其已修复 | 已改为 M-01–M-15（含 M-14） |
| L-04 | `reports/2026-12-08-domain-contract-rebaseline.md`、`reports/README.md` | 正文已验收，标题与索引仍写“验收前状态” | 已改为“交付记录与验收结果”/“验收结果” |
| L-05 | `reference/compatibility-matrix.md` | release workflow 不创建 tag；tag push 触发后发布 npm 包与 GitHub Release | 已修正 |
| L-06 | `reference/compatibility-matrix.md` | “恰好四个 SSH peers”应表述为“集合等于 `SSH_PEER_PACKAGES`，当前 4 个” | 已修正 |
| L-07 | `reference/compatibility-matrix.md` | 开发 pin 不执行 repoint，只使用 frozen lockfile | 已改为：非开发 pin 先 repoint，开发 pin 直接 frozen install |
| L-08 | `reference/implementation-dependencies.md` | Registry/Command 行数与客户端文件大小核对吻合；无需整改 | 无需整改 |

## 证据与复现

- 审计基线：`develop@22c16446e2e035ce163dd754d851f39d20faa505`；变更仅限文档文件。
- 关键证据：`src/remote/initiator/windows-openssh.ts`（key/password-bootstrap argv）、`src/remote/personal/windows-endpoints.ts`（密码凭据路径）、`src/instructions.ts`（`fs/observed` listener）、`src/worktrees-contract.ts`、`src/skills-contract.ts`、`src/command.ts`（Worktree/Skills dispatch、`canonicalRoot` 投影）、`src/index.ts` → `src/registry.ts` → `src/remote/plane.ts`（barrel 静态依赖）、`src/auto-review/{current,legacy}/fork.ts`（静态 `dsh-llm`）、`src/review-context.ts`（`readConfinement`）、`src/remote/personal/credentials.ts`（JSON parse）、`scripts/ci/run-group.mjs`、`.github/workflows/release.yml`。
- 上游事实：`dsh-v0.1.7-alpha.1` 的 `sidebar.right.tab.document.actions`、`dsh-v0.1.5-rc.2`–`v0.1.6-alpha.2` 的 `readAll`/`readRelated`、`dsh-v0.2.3-alpha.4` 的 `packages/subprocess/subprocess/src/index.ts`。
- 审计结论同时核实成立：29/8/14 发布矩阵、开发 pin、alpha.2/alpha.3/alpha.4 与两个 fork 的 tag/commit、17 条 partial、CI 计数、Registry/authority/sidecar/远端/个人 SSH 主体格式、`single` JSON 缺 `backupRecord`、报告未把文档检查写成运行时验收。

## 限制

- 本次为静态审计；没有运行测试、平台矩阵、live SSH 或打包。
- 审计结论不替代维护者验收；整改后需要复核。

### 复核轮次（2026-12-08）

复核结论：实质整改通过，未发现新的 High/Medium 语义缺陷；发现 3 项 Low 编辑性问题。

| ID | 位置 | 发现 | 处置 |
| --- | --- | --- | --- |
| R-L-01 | 本记录“证据与复现” | 证据路径写成 `src/remote/initiator/windows-endpoints.ts`，该文件不存在；实际为 `src/remote/personal/windows-endpoints.ts` | 已修正路径 |
| R-L-02 | `reports/2026-12-08-technical-reference-rebaseline.md` 交付物表 | 实现依赖已列出 5 个构建面（Node host、Windows runner、浏览器、Auto Review、WSL Bridge），报告仍写“三个构建面” | 已改为“五个构建面”并列出 |
| R-L-03 | 同报告交付物表 | 计划已新增 TCR-013，交付物表仍写 “TCR-001–012” | 已改为“TCR-001–013”，并注明 §TCR-013 |

复核通过；R-L-01–R-L-03 为编辑性修正，不涉及生产代码、安全边界或运行时行为。

## 处置与复核

- H-01、M-01–M-11、L-01–L-07 已按上表修订；L-08 无需整改。
- 修订后执行 `pnpm docs:check`、`pnpm docs:format:test`、`git diff --check`；结果记录在阶段报告与计划中。
- 维护者复核结论为“实质整改通过”；R-L-01–R-L-03 已修正，G-TCR-08 已关闭，本阶段已验收关闭。
