---
schema: 1
id: review-2026-12-08-documentation-rebaseline-external-audit
type: review
status: recorded
lang: zh
date: 2026-12-08
baseline: 66522116a167c97daaf2802f944b4d2fb84397db
result: pass
---

# 文档重写外部审计：真源、Legacy、AGENTS 与 ADR 治理

## 范围与结论

**结论：需修订后通过。** 无 Critical；1 High、7 Medium、7 Low。High 与 Medium 均须修复并复核；Low 应同批处置或记录明确例外。文档门禁通过不能替代这些语义与治理缺陷的整改。

审计对象为 `develop@66522116a167c97daaf2802f944b4d2fb84397db` 上的未提交工作树：126 个已跟踪变更、29 个未跟踪文件。开始与结束的 HEAD、状态与文件哈希一致；被审对象未漂移。只新增本 review，未修改被审文档、生产代码、Schema、检查器、CI 或 Legacy 清单。

覆盖审计计划 AUD-01–AUD-20：当前 owner 与知识独立性、11 份墓碑、Legacy Ratchet、4 组计划关闭、Agent Note、AGENTS 约束迁移与预算、55 份 ADR 的 schema/语义/状态/关系/Decision Register、77 条合同不变量、兼容与平台标注、工程证据与强制加载面。

已确认通过的部分：

- 55/55 ADR 具备合法 frontmatter、id/date/status 与必需 H2；大小均不超过 24,576 bytes。
- 32 条唯一 `supersedes` / `amends` 关系双向、目标存在、无有向循环；Decision Register 中英对覆盖 55 份 ADR，状态与 frontmatter 一致。
- 8 份合同共 77 条唯一 `INV-*`：61 `verified` / 16 `partial`；175 个验证映射链接均存在。`verified` 在合同中明确表示“直接断言入口存在”，未被写成运行结果。
- 11 份墓碑均可由固定 commit `66522116` 读取完整旧正文，当前 owner 链接存在。
- Legacy 保留的 108 条哈希全部匹配，无新增或刷新；但错误删除另见 F-01。
- 4 组计划关闭具有 PR/CHANGELOG/实现证据；共享 Registry TUI soak 与多环境关卡仍 active。
- 当前兼容 note 不依赖旧 note 正文；旧 note 被明确标为历史测量。
- `pnpm compat:check`：29 本地 / 8 SSH / 14 Auto Review，开发 pin `0.2.3-alpha.4`。
- 未把 16 条 partial、平台 `NOT_RUN`、无 develop CI 或历史绿测写成当前通过。

## 发现

| ID | 严重度 | 位置 | 问题与影响 | 建议处置 |
| --- | --- | --- | --- | --- |
| F-01 | High | `.agent/docs-policy/legacy.json:109`；`docs/reviews/dsh-ops-compatibility-audit.md:1` | 未迁移、未改字节的历史评审被移出 Ratchet，原哈希仍与文件匹配。其未来改写不再受 deletion-only 门禁保护。 | 恢复原条目与原 SHA；若坚持移除，先迁移为 schema v1 并记录迁移。 |
| F-02 | Medium | `scripts/check-agents.mjs:60-69` | 嵌套扫描不跟随目录符号链接，外部或隐藏 `AGENTS.md` 可绕过强制加载面预算。 | 拒绝扫描中的目录/文件符号链接，或安全解析并检查其目标；增加负路径测试。 |
| F-03 | Medium | `scripts/check-agents.mjs:38-39` | 仅按 CRLF/LF 分行，CR-only 文本的多行被计为一行，可绕过 180 行上限；BOM-only 行被计为非空。 | 统一识别文本行终止符并在计数前去除开头 BOM；补临界测试。 |
| F-04 | Medium | `docs/reference/historical-archive.md:32`；`docs/development/build-test-release.md:86-98` | 归档索引称环境变量已迁移，但当前开发 owner 没有 `DSH_CLI`、`DSH_SMOKE_HOME`、`DSH_SMOKE_PLUGIN_SOURCE`、清理交接变量及“绝不使用操作者真实 `$DSH_HOME`”的保证。 | 在当前开发 owner 恢复简洁变量表、同运行时入口限制与临时 home 隔离保证。 |
| F-05 | Medium | `docs/reference/historical-archive.md:35`；`docs/architecture/remote-environments.md:37-45` | 清理语义声称已迁移，但停止新准入、排空/取消失效操作、逆序释放、5.5 秒撤权复查与终止结果对账等当前合同缺失。 | 将生命周期与撤权合同迁入当前 SSH 架构/合同；归档仅保留历史实现叙述。 |
| F-06 | Medium | `docs/guide/user/ssh-remote-overview.md:50-56,67-72` | 当前用户指南未保留 B/C 在托管 Link、访问密钥/密码 bootstrap、旧 Bridge 管理与 Files 能力、guest 临时文件清理上的差异。 | 恢复后端能力矩阵与操作限制，避免 WSL 用户按 B 的能力预期操作 C。 |
| F-07 | Medium | `docs/decisions/ADR-0017-three-state-root-access-and-sandbox-modes.md:119`；`docs/reference/adr-0017-amendments.md:105-113` | 核心仍陈述已被后续修订取代的“Full-access 回退 workspace-write”规则；实际规则是两种模式均只授主根、不含共享临时区。 | 在 ADR 核心写明最终 primary-only 规则，并将旧回退标为已被取代。 |
| F-08 | Medium | `docs/decisions/ADR-0056-windows-ssh-initiator.md:24-39`；`docs/reference/adr-0056-upstream.md:114-133` | 共同准入证明链、B/C 独立证据、runtime 代次绑定及活动 `remote_bash` / `remote_copy` 撤销规则只留在附录；核心仅保留高层失败关闭表述。 | 将上述决策约束压缩回 ADR 核心；实现细节继续留附录。 |
| F-09 | Low | `docs/reference/historical-archive.md:35`；`docs/reference/configuration.md`；`docs/guide/user/ssh-remote-overview.md:54` | 托管 `ssh_config` / Include 的放置与备份、POSIX 符号链接目标、Windows 受保护文件前提，以及“Helper 成功但登记失败”的原因未迁入声明 owner。 | 在当前配置参考或 SSH 指南补齐 Link 程序和平台差异。 |
| F-10 | Low | `docs/reports/2026-12-08-legacy-disposition-inventory.md:94,106-118`；`docs/reports/2026-12-08-plan-closure-batch.md:58` | 盘点同时保留“175 条仍匹配”“175 → 162”和已执行后的待决 ALIGN 事项；关闭报告仍称归档方式未定。当前 Ratchet 为 108。 | 将原始盘点标为执行前快照，并增加指向 108 条现状与已应用 RC-010–RC-013 的当前状态说明。 |
| F-11 | Low | `docs/reference/dsh-0.2.2-migration.md:158` | 当前迁移审查把旧架构 §7 当作当前 DOM-hook 依据，但该路径已是无 §7 的墓碑。 | 改链当前 Files 架构或上游接缝对应章节。 |
| F-12 | Low | 六份墓碑：`docs/requirements/multi-root-workspace.md:5`、`docs/architecture/multi-root-workspace.md:5`、`docs/development/plugin-development-workflow.md:5`、`docs/guide/user/ssh-remote-environments.md:5`、`docs/guide/user/ssh-remote-environments.en.md:5`、`docs/troubleshooting/dependency-security-alerts.md:5` | 正文明确“已归档/重定向”，frontmatter 却为 `status: current`，机器可读分类与内容冲突。 | 对允许历史状态的类型改为 `historical`；对仅允许 `current` 的类型增加显式 tombstone 状态或同等不可拥有当前事实的标记。 |
| F-13 | Low | `docs/reference/adr-0009-history.md:22`；`docs/reference/adr-0044-geometry.md:73,245`；`docs/decisions/ADR-0044-sidebar-footer-row-alignment-and-coexistence.md:38,41,49,160,163,170,198` | ADR-0009 附录“上面的第 4、5 条”已不在本文；ADR-0044 多处仍引用移动前的 `Investigation` / 修订位置。 | 改为精确附录标题、章节或相对锚点链接。 |
| F-14 | Low | `docs/decisions/ADR-0054-remote-file-browsing-parity.md:7`；`docs/decisions/ADR-0053-provider-remote-file-preview.md:1-12`；`docs/decisions/README.md:96-97` 与英文对 | ADR-0054 明确部分修订 ADR-0053 的范围排除，但 frontmatter 与 Decision Register 只记录对 ADR-0052 的 amends。 | 为 ADR-0054 补 `amends: ADR-0053`，为 ADR-0053 补 reciprocal `amended_by`，同步两份 register。 |
| F-15 | Low | `docs/reports/2026-12-08-rebaseline-closure-acceptance.md:49`；`docs/reports/2026-12-08-agents-adr-governance-consolidation.md:87` | 两份报告记录 `191 checked / 108 legacy skipped`；被审快照实际为 `192 checked / 108 legacy skipped`。 | 更新为 192，或明确 191 是较早执行并保留本次 192 的补记。 |

## 证据与复现

### 快照与无漂移

- HEAD：`66522116a167c97daaf2802f944b4d2fb84397db`。
- 快照：仓库外 `/tmp/mrw-doc-audit-66522116/`；包含工作树 patch、tracked/untracked SHA-256 清单与 docs 清单。该目录是本次审计临时证据，不是仓库交付物。
- 复现基线命令：

```sh
git rev-parse HEAD
git status --porcelain=v1
git diff --binary
git ls-files --others --exclude-standard
```

### F-01：错误移出 Ratchet 的历史评审

```sh
git show 66522116:.agent/docs-policy/legacy.json | grep 'dsh-ops-compatibility-audit'
shasum -a 256 docs/reviews/dsh-ops-compatibility-audit.md
sed -n '1,10p' docs/reviews/dsh-ops-compatibility-audit.md
git diff -- docs/reviews/dsh-ops-compatibility-audit.md
```

原条目哈希为 `82d6092160f5196a7d688cc7704cbe74126c5757060a2cb165978aff51268851`，与当前文件逐字节一致；文件无 schema v1 frontmatter。删除数对账：175 − 11 墓碑 − 2 note 索引 − 54 ADR = 108，没有这份未迁移评审的删除依据。

### F-02 / F-03：预算门禁规避

```sh
R=$(mktemp -d); E=$(mktemp -d)
mkdir -p "$R/.agent/docs-policy"
cp .agent/docs-policy/agents.json "$R/.agent/docs-policy/agents.json"
printf 'ok\n' > "$R/AGENTS.md"
printf 'hidden rules\n' > "$E/AGENTS.md"
ln -s "$E" "$R/nested-link"
node scripts/check-agents.mjs --root "$R" --json | jq -c '{errors,bytes}'
# {"errors":[],"bytes":3}

printf 'a\rb\rc' > "$R/AGENTS.md"
node scripts/check-agents.mjs --root "$R" --json | jq -c '{effectiveLines,errors}'
# {"effectiveLines":1,"errors":[]}

printf '\357\273\277\n' > "$R/AGENTS.md"
node scripts/check-agents.mjs --root "$R" --json | jq -c '{effectiveLines,errors}'
# {"effectiveLines":1,"errors":[]}
rm -rf "$R" "$E"
```

`tests/check-agents.test.mjs` 的 7 个用例覆盖普通、字节临界/超限、行数、长行、HTML 注释、普通嵌套与 token 警告，但未覆盖符号链接、CR-only 或 BOM。

### F-04 / F-05 / F-06 / F-09：当前 owner 独立性缺口

```sh
rg -n 'DSH_CLI|DSH_SMOKE_HOME|DSH_SMOKE_PLUGIN_SOURCE|DSH_SMOKE_DEFER_HOME_CLEANUP' docs/development
# 无匹配
sed -n '32,35p' docs/reference/historical-archive.md
sed -n '37,45p' docs/architecture/remote-environments.md
sed -n '50,56p;67,72p' docs/guide/user/ssh-remote-overview.md
git show 66522116:docs/development/plugin-development-workflow.md | sed -n '/### 4.4 环境变量/,/### 4.5/p'
git show 66522116:docs/reference/ssh-remote-environments.md | sed -n '/## 托管 ssh_config 与 Include 链接/,/## Helper 安装/p'
git show 66522116:docs/reference/ssh-remote-environments.md | sed -n '/## 实时开关与卸载清理/,/## follower/p'
git show 66522116:docs/guide/user/ssh-remote-environments.md | rg -n 'C Link|C 的|旧 Bridge|密码|访问密钥|guest|临时文件'
```

历史正文可检索，但当前 owner 未承接这些操作与生命周期事实，因此不满足“不读 legacy 也能独立理解/操作”的验收条件。

### F-07 / F-08：ADR 核心决策缺口

```sh
sed -n '117,131p' docs/decisions/ADR-0017-three-state-root-access-and-sandbox-modes.md
sed -n '105,113p' docs/reference/adr-0017-amendments.md
sed -n '24,39p' docs/decisions/ADR-0056-windows-ssh-initiator.md
sed -n '114,133p' docs/reference/adr-0056-upstream.md
git show 66522116:docs/decisions/ADR-0056-windows-ssh-initiator.md | rg -n -C 2 'remote_bash|remote_copy|发起端.*引用'
```

ADR-0017 的核心后续修订摘要仍保留旧回退；ADR-0056 的共同证明链与活动操作撤销规则被整体移入附录，未在核心保留可执行摘要。

### F-10–F-15：状态、链接、关系与计数

```sh
jq '.entries | length' .agent/docs-policy/legacy.json
sed -n '90,119p' docs/reports/2026-12-08-legacy-disposition-inventory.md
sed -n '51,58p' docs/reports/2026-12-08-plan-closure-batch.md
sed -n '158p' docs/reference/dsh-0.2.2-migration.md
grep -nH '^status:' \
  docs/requirements/multi-root-workspace.md \
  docs/architecture/multi-root-workspace.md \
  docs/development/plugin-development-workflow.md \
  docs/guide/user/ssh-remote-environments.md \
  docs/guide/user/ssh-remote-environments.en.md \
  docs/troubleshooting/dependency-security-alerts.md
sed -n '1,14p' docs/decisions/ADR-0054-remote-file-browsing-parity.md
sed -n '96,97p' docs/decisions/README.md
sed -n '12,30p' docs/reference/adr-0009-history.md
grep -nE 'Investigation|ADR-0044 `D4' \
  docs/decisions/ADR-0044-sidebar-footer-row-alignment-and-coexistence.md \
  docs/reference/adr-0044-geometry.md
pnpm docs:check
```

### 本次实际运行的检查

| 命令 | 结果 |
| --- | --- |
| `pnpm docs:check` | 通过；0 errors / 0 warnings；192 checked / 108 legacy skipped；AGENTS 10,671 bytes、71 行、最长行 391 bytes |
| `pnpm agents:test` | 7/7 通过 |
| `pnpm docs:format:test` | 8/8 通过 |
| `pnpm compat:check` | 通过；29 / 8 / 14，pin `0.2.3-alpha.4`，安装树一致 |
| `git show 66522116:<path>` 与 SHA-256 复核 | 11 份墓碑旧正文可读；108 条保留哈希全部匹配；无新增/刷新；额外误删 1 条见 F-01 |

## 限制

- 未重跑 Linux/Windows/WSL 原生矩阵、live SSH、Electron/GUI、独立 OS 进程矩阵、全量测试、覆盖率或浏览器套件；这些不在本次审计范围。
- `verify:all`、覆盖率、浏览器等结果只核对报告、脚本与现存 `.test-logs/` 的一致性，不把历史记录升级为当前运行证据。
- 未验证远端 CI；`develop@66522116` 无记录是已知边界。
- 16 条 partial、ADR-0029 历史状态表述、ADR-0039 附录拆分、ADR-0043/0044 接近上限均未作为新发现。
- 临时快照与复现 fixture 位于仓库外；本 review 是唯一新增仓库文件。

## 处置与复核

1. **阻断整改：** F-01 恢复 Ratchet 条目；F-02/F-03 修复门禁并增加负路径测试。
2. **语义整改：** F-04–F-06、F-09 补齐当前 owner；F-07/F-08 将最终决策约束收回 ADR 核心。
3. **一致性整改：** F-10–F-15 修正状态、引用、关系与计数。
4. **复核门槛：** 修复后重新冻结快照，复跑 `pnpm docs:check`、`pnpm agents:test`、`pnpm docs:format:test`、`pnpm compat:check`，并逐条执行本报告复现命令。
5. **最终结论：** High 已澄清或修复，Medium 全部修复，Low 中 F-11 为维护者接受的例外并留痕；结论改为**通过**。本结论来自有限复核，不替代外部审计者对完整范围的再次签收。

### 2026-12-08 有限复核

复核对象是 `develop@e06d73b6` 加 Stage 4.5 收口工作树。逐条执行本报告“证据与复现”，并补跑修复后的文档与 AGENTS 门禁；本轮仍不重跑平台矩阵、live SSH、Electron/GUI 或完整覆盖。

| ID | 复核结果 | 证据 |
| --- | --- | --- |
| F-01 | 不成立：条目与 SHA 持续存在 | `legacy.json` 返回 `82d609…8851`，文件 SHA-256 一致；条目数 108 |
| F-02 | 通过 | `scripts/check-agents.mjs` 拒绝扫描根与嵌套符号链接；负路径测试通过 |
| F-03 | 通过 | 统一按 CRLF/LF/CR 分行并去除开头 BOM；CR-only 与 BOM 测试通过 |
| F-04 | 通过 | `build-test-release.md` 恢复 `DSH_CLI`、`DSH_SMOKE_HOME`、`DSH_SMOKE_PLUGIN_SOURCE`、`DSH_SMOKE_DEFER_HOME_CLEANUP` 与真实 `$DSH_HOME` 隔离保证 |
| F-05 | 通过 | `remote-environments.md` 承接停止新准入、逆序释放、5.5 秒复查与 `unknown` 对账 |
| F-06 | 通过 | 中英 SSH 指南承接 B/C 能力矩阵、Link 备份、guest 临时文件与旧 Bridge 限制 |
| F-07 | 通过 | ADR-0017 核心写明 authority-unavailable 的最终 primary-only 规则，旧回退标为已被取代 |
| F-08 | 通过 | ADR-0056 核心承接单代证据链、B/C 不互借、切换/失联撤销与 `unknown` 不回放 |
| F-09 | 通过 | 配置参考补齐托管 `ssh_config` Link 与平台前提；SSH 架构补齐 Helper `config-commit` 失败语义 |
| F-10 | 通过 | 盘点报告标为执行前 175 条快照，执行结果与当前 108 条并列；计划关闭报告不再称归档方式未定 |
| F-11 | 接受例外（Low） | 45 KB legacy `dsh-0.2.2-migration.md` 未改；判定由当前 Files 架构承接，例外在整改报告留痕 |
| F-12 | 通过 | 六份墓碑为 `status: tombstone`；schema 与格式测试覆盖 |
| F-13 | 通过 | ADR-0009 附录与 ADR-0044 引用改为精确章节/锚点 |
| F-14 | 通过 | ADR-0054 `amends ADR-0052/0053`，两份 ADR 与中英 Register 双向一致 |
| F-15 | 通过 | 报告计数已按当前 `docs:check` 结果统一；复核时为 194 checked / 108 legacy skipped |

复核运行：`pnpm docs:check` 通过（0 errors / 0 warnings）；`pnpm agents:test` 24/24；`pnpm docs:format:test` 9/9；`pnpm compat:check` 通过（29/8/14）。完整工程门禁与平台矩阵结果见阶段验收报告，不把本复核写成全平台运行证据。
