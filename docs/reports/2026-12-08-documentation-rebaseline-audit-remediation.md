---
schema: 1
id: report-2026-12-08-documentation-rebaseline-audit-remediation
type: report
status: recorded
lang: zh
date: 2026-12-08
baseline: 66522116a167c97daaf2802f944b4d2fb84397db
result: pass-with-limitations
---

# 文档重写外部审计:整改记录

## 范围与结论

本报告记录 [2026-12-08 外部审计](../reviews/2026-12-08-documentation-rebaseline-external-audit.md) 1 High / 7 Medium / 7 Low 的处置。整改只涉及文档、检查器、Schema、测试与索引，不改变生产行为、产品语义、安全策略或兼容范围。

结论：F-02–F-10、F-12–F-15 已修复并验证；复审新增的 F-06-R（英文指南未同步）已补齐并复核；F-01 复核为**审计误报**——`docs/reviews/dsh-ops-compatibility-audit.md` 的原条目与 SHA 始终在 `.agent/docs-policy/legacy.json` 中，diff 中的删除/新增只是 JSON 序列化位置变化；F-11 是**有记录的例外**——目标文件 `docs/reference/dsh-0.2.2-migration.md` 是 45 KB legacy 参考，编辑会触发 deletion-only Ratchet 且无法在 24 KB 上限内完成迁移，因此未改该历史文件，改由当前 Files 架构承接判定。2026-12-08 有限复核确认上述处置，[审计记录](../reviews/2026-12-08-documentation-rebaseline-external-audit.md)结论更新为**通过**；F-11 仍为已接受例外。

## 验证环境

- 仓库基线：`develop@66522116a167c97daaf2802f944b4d2fb84397db`；整改发生在未提交工作树上。
- 主机：macOS arm64（Darwin 24.6.0）；Node `24.22.3`；pnpm `11.25.0`；DSH 开发 pin `0.2.3-alpha.4`。
- 未重跑平台矩阵、live SSH、全量测试、覆盖率或浏览器套件；它们不在本次审计与整改范围。

## 结果与证据

| ID | 严重度 | 处置 | 证据 |
| --- | --- | --- | --- |
| F-01 | High | 复核为误报；条目与 SHA 均在清单中，未新增或刷新 | `jq -r '.entries[\"docs/reviews/dsh-ops-compatibility-audit.md\"]' .agent/docs-policy/legacy.json` 返回 `82d609…8851`；`sha256sum` 与文件一致；条目数仍 108 |
| F-02 | Medium | 拒绝 AGENTS 扫描中的符号链接，含扫描根 | `scripts/check-agents.mjs`；负路径测试 `symlinks are rejected…` |
| F-03 | Medium | 统一 CRLF/LF/CR 分行，计数前去除开头 BOM | `scripts/check-agents.mjs`；CR-only 与 BOM 测试 |
| F-04 | Medium | 恢复冒烟环境变量表、临时 home 隔离与同运行时入口限制 | `docs/development/build-test-release.md` |
| F-05 | Medium | 补关闭、撤权、逆序清理、5.5 秒复查与 `unknown` 对账 | `docs/architecture/remote-environments.md` |
| F-06 | Medium | 恢复 B/C 能力矩阵与 guest 临时文件清理差异 | `docs/guide/user/ssh-remote-overview.md` |
| F-06-R | Medium | 复审补充：英文指南同步 B/C 矩阵、Link 备份/平台规则与 guest 临时文件限制 | `docs/guide/user/ssh-remote-overview.en.md`；`source_sha256` 与中文当前字节一致 |
| F-07 | Medium | ADR-0017 核心写明 authority-unavailable 最终 primary-only 规则；旧回退标为已被取代 | `docs/decisions/ADR-0017-three-state-root-access-and-sandbox-modes.md` |
| F-08 | Medium | ADR-0056 核心补共同准入证据链、B/C 独立证据、撤销与 `unknown` 规则 | `docs/decisions/ADR-0056-windows-ssh-initiator.md` |
| F-09 | Low | 配置参考补托管 Link 程序；SSH 架构补 Helper `config-commit` 失败原因 | `docs/reference/configuration.md`、`docs/architecture/remote-environments.md` |
| F-10 | Low | Legacy 盘点标为执行前快照，增加执行后 108 条与 RC-010–RC-013 状态；计划关闭报告同步 | `docs/reports/2026-12-08-legacy-disposition-inventory.md`、`2026-12-08-plan-closure-batch.md` |
| F-11 | Low | **记录例外**：不改 45 KB legacy 文件；当前 Files 架构承接 `data-files-page` 与接管判定，旧链接落到墓碑后转当前架构 | `docs/architecture/file-browsing-providers.md`；`docs/reference/dsh-0.2.2-migration.md` 未改 |
| F-12 | Low | Schema 为 requirement/architecture/development/guide/troubleshooting 增加 `tombstone`；六份墓碑改为该状态 | `.agent/docs-policy/schema.json`；`tests/check-docs-format.test.mjs`；六份文件 |
| F-13 | Low | 附录改用精确 ADR 章节名称；ADR-0044 的 `Investigation`/`修订`/`D2`/`D4` 引用改为当前标题或锚点 | `docs/reference/adr-0009-history.md`、`adr-0044-geometry.md`、ADR-0044 |
| F-14 | Low | ADR-0054 补 `amends ADR-0053`，ADR-0053 补 reciprocal；两份 Register 同步 | 两份 ADR frontmatter；`docs/decisions/README*.md` |
| F-15 | Low | 报告计数更新为本次最终 `docs:check` 结果；阶段计划与报告同步 108 条 | 本报告「验证结果」；两份报告 |

### F-01 复核

审计把 `legacy.json` 中该条目的位置变化读成了删除。实际命令返回原 SHA，文件哈希逐字节一致；`git diff` 的 `-`/`+` 两行相同，只是末尾逗号随 JSON 顺序变化。未新增、未刷新、未迁移该文件；deletion-only 保护有效。

### F-02/F-03 门禁

检查器现在对任何符号链接报 `symlink in AGENTS scan`，不跟随目标；同时按 `\r\n|\r|\n` 分行并去掉文件开头 BOM。测试新增符号链接、CR-only 临界与 BOM-only 三例；原有嵌套、长行、字节临界、HTML 注释与 token 警告用例保留。

### F-04–F-06/F-09 当前 owner

SSH 环境变量表恢复 `DSH_CLI`、`DSH_SMOKE_HOME`、`DSH_SMOKE_KEEP`、`DSH_SMOKE_PLUGIN_SOURCE`、`DSH_SMOKE_DEFER_HOME_CLEANUP`，并明确不写真实 `$DSH_HOME`、矩阵入口必须独立安装。SSH 架构恢复停用/撤权/逆序释放/在途命令对账。用户指南恢复 B/C 能力矩阵、Link 备份与平台差异、guest 临时文件限制。配置参考补 Link 存储与保护前提。

### F-07/F-08 ADR 核心

ADR-0017 的核心决策新增「权威不可用时的最终降级」：两种可写模式都只授主根，不含共享临时区；历史修订中的早期回退标注为已被取代。ADR-0056 的核心决策新增「准入与撤权」：单代证据链、owner 排序边界、B/C 不互借、切换/失联撤销、`unknown` 不回放、WSL ACK 与 per-request 复核。

### F-10–F-15 一致性

- 盘点报告正文标为执行前 175 条快照；执行结果改为 108 条，11 份墓碑、2 份 note 索引、54 份 ADR、4 组计划关闭与 RC-010–RC-013 均已应用；旧「待 ALIGN」事项改为已应用/剩余。
- 六份墓碑的机器状态改为 `tombstone`；Schema 增加该状态，格式测试覆盖。
- ADR-0009 附录不再引用不存在的「上面的第 4、5 条」；ADR-0044 的 `Investigation`/`修订二`/`修订三`/`D2`/`D4` 引用改为精确标题或当前锚点。
- ADR-0054 与 ADR-0053 的 `amends`/`amended_by` 双向一致，两份 Register 同步。
- 报告计数以最终 `docs:check` 为准；阶段计划中的 `120 checked / 162 legacy` 与 `175 → 162` 改为当前值。

### 验证结果

| 命令 | 结果 |
| --- | --- |
| `pnpm docs:check` | 通过：0 errors / 0 warnings；194 checked / 108 legacy skipped；AGENTS 10,772 bytes、71 行、最长 405 bytes |
| `pnpm agents:test` | 24/24 通过（含策略棘轮、符号链接、CR-only、BOM 与 PR base 负路径） |
| `pnpm docs:format:test` | 9/9 通过（新增 tombstone 状态） |
| `pnpm compat:check` | 通过；29 / 8 / 14，pin `0.2.3-alpha.4` |
| `git diff --check` | 通过 |
| 逐条复现 | F-01 条目/哈希、F-02/F-03 负路径、F-12 状态、F-14 关系均已按审计命令复核 |

## 限制与未验证项

- 未重跑 Linux/Windows/WSL 原生矩阵、live SSH、Electron/GUI、全量测试、覆盖率与浏览器套件。
- F-11 未改 legacy 文件；这是维护者可见的例外，不是已迁移。
- 本报告不把历史绿测升级为当前 HEAD 的跨平台通过，也不构成新的产品、安全或兼容承诺。

## 后续事项

1. 外部审计者复核本报告与修复后的工作树，更新审计结论。
2. 若要求 F-11 也修复，需先授权把 45 KB legacy 文件拆分为当前参考与历史附录，再迁移其 Legacy 条目。
3. 最终 AS-IS commit 由维护者授权提交后写入路线图与阶段验收报告。
