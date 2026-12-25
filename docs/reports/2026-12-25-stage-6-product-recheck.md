---
schema: 1
id: report-2026-12-25-stage-6-product-recheck
type: report
status: recorded
lang: zh
date: 2026-12-25
baseline: 3106e51af72ade97fe92b66d70d39627fcd36181
result: blocked
---

# Stage 6 产品补证与关闭复审

## 范围与结论

**仍为 BLOCKED。** [首轮审计](./2026-12-25-stage-6-overall-acceptance.md)之后，按[验收模型](../plans/active/2026-12-14-stage-5f-acceptance-model.md#stage-6-独立运行记录)核对[287 项逐例清单](#逐例清单)与[25 VOR 和 13 个入口](#跨阶段义务清单)。34 个已复核组合只涉及 ACC-HOST-022。Stage 6 到期的 246 项中，245 项尚无独立接受记录。七个子阶段保留签认，整体 pending，冻结目标继续有效。

## 验证环境

选择有[同提交 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51635291883)和三平台双包的 `3106e51a`，树 `a74a3626f4501772982906f193f9b30523e2aa92`。CI 四个系统组使用 DSH 0.2.2-rc.5，Authority 归档另有各自的运行身份。本地在该提交独立检出，以 macOS arm64、Node 24.22.3、开发 pin 0.2.3-alpha.4 补跑，未将其计入 rc.5。

独立登记的 specCommit 为 `c466333ba9d0692c03c98514f0698b03f9bee1a7`。与候选对比，验收模型、用例、认证目标、义务和 CLI 渲染源文件无差异。阶段签认、迁移追踪及 profile 摘要有变化。每个复核事件保留原始规格、实际受测提交、树、运行 ID、包与原始归档摘要。

## 结果与证据

### 分母与候选证据

按 implementation_stage 分类。原始 287 个用例共 1,030 条断言，5F 静态 12 项、Stage 6 运行 246 项、CI 22 项、发布 7 项。静态项不能写成运行记录。6,150 条目标和版本展开仅供核对适用性。

| Stage 6 到期分组 | 用例 | 断言 | 有同名测试通过 | 有认证记录 | 有独立接受记录 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 治理 | 1 | 2 | 0 | 0 | 0 |
| 核心与安全 | 109 | 427 | 82 | 0 | 0 |
| 业务 | 88 | 343 | 88 | 0 | 0 |
| Host 与平台 | 39 | 118 | 32 | 35 | 1 |
| 工程 | 9 | 27 | 4 | 0 | 0 |
| 合计 | 246 | 917 | 206 | 35 | 1 |

回查本地登记、同级工作树、候选 Actions 的 16 份制品目录及仓库归档名称，未找到旧的独立产品登记。补取四组 vitest-cases、三组 Authority 和平台检查。CI 通过/跳过分别为 macOS 3672/459、Windows 3561/570、Ubuntu 22.04 3670/461、Ubuntu latest 4869/443。按文件和末级标题精确匹配迁移表中已解析的测试与到期共享断言。放宽到文件只能找到 245 个到期项的检索线索，不能证明其中的断言。治理 ACC-GOV-008 另由 Node 验收自测覆盖。

[rc.5 认证](./2026-12-25-stage-6-distribution-certification-recheck.md)的 394 条记录均可定位到矩阵中的用例、目标和版本。38 个不同 ID 中 35 个属于 Stage 6，2 个属于 CI，1 个属于发布。抽查 ACC-HOST-001，已有伪造主根及失效会话拒绝检查，仍需跨端点解码和回执不变的独立观察。ACC-HOST-019 的双版本独立记录不能由单版本推断。

### 本次独立接受的组合

用 readSealedDirectory 复核三份索引、原始记录与 JSONL 摘要。对 ACC-HOST-022 逐条对照 [CLI 驱动](../../scripts/lib/certification-drivers/cli.mjs)、[命令实现](../../src/command.ts)和实际输出。空态返回英文新增指引，有根时列出 1/16，不可用存储返回 EEXIST 并掩去 mkdir 路径。未知命令为 invalid-ref，前后存储快照相同。检查对应渲染函数不访问面板语言状态。判断仅覆盖实测输出。

35 条中 Windows scoped 包 windows-acl 有一条重复组合，保留原始运行 `4a0dbecf-e8d4-48b8-b27b-319307473cfd` 而不重复计入。由 Codex 对既有 CI 运行独立复核，接受 macOS 12、Linux 14、Windows 8 条 host-runtime 记录。复核事件包含原始输出摘要及观察者，时间为复核时间，原始运行时间单独保存。无维护者签字或整项认证推断。

`pnpm acceptance:evidence` 校验通过，runs=34、accepted=34、covered=1/287，certification=false。登记后 `pnpm acceptance:stage-exit --stage S6-6` 在登记规格提交重跑通过，3/3 共享断言、5/5 运行义务、8/8 测试。复核包保存在本机被忽略的 `.engineering/stage6-review-3106/stage-6-evidence.zip`，SHA-256 为 `a05a3d5c607ee6916a2b44e2b8bb718a5a419635e8e0173abf2e4753bb89de50`。包括登记、九张 CSV、复核脚本、探针、测试结果和摘要。原始 CI 归档按运行号另取。

### 跨阶段复验

- 137 条共享断言关联在四组 CI 均有同名测试通过，去重为 108 个用例与断言序号组合。33 项运行义务的 250 条测试引用中，248 条至少在一个系统组精确命中。S6-2 为 154/156，S6-3 至 S6-6 依次为 31/31、20/20、35/35、8/8。三平台 Authority 的 43 条原生观察与用例断言摘要一致，涉及 12 个用例、23 个不同断言。
- RT-SQLITE-01 与 RT-IPC-02 各有一条旧名称失配。提交 `e4a9bbe5` 修改了 [SQLite](../../tests/integration/sqlite-storage.spec.ts) 和 [IPC](../../tests/integration/ipc-peer-auth.spec.ts) 的外平台检查。当前两个 foreign platforms 测试在四组 CI 与本机专项均通过。Windows 已支持命名管道，旧断言与新断言存在语义差异，不能直接按别名消掉缺口。
- VOR-04 / ACC-CORE-002 增补真实 SQLite、IPC 和符号链接探针。首次临时脚本缺 hostRoot，补齐后与两项外平台检查共 3/3 通过。再增加写准入断言，1/1 通过。A 以链接、B 以直接路径登记同一目录。A 降权后写准入拒绝，B 准入仍为 write，B 的 incarnation 不变，回执摘要含 A 不含 B。换向后 A 为 redirected、B 为 available，授权表未被刷新改写。使用内存 Host 上下文和 allowRestricted，未执行真实 Agent 文件写入，不提升为完整产品验收。
- VOR-10 / ACC-HOST-023 的本地制品检查使用 inspectTuiTarball。精确 npm 0.20.2 通过，裸 DSH 0.2.2-rc.5 包和重新压缩的同名 TUI 均拒绝。候选驱动的 substitute 检查读取正向身份，不能单凭该标记证明真实替换输入。此次只补到检查器层，仍缺三平台替换后的全链无签证观察。

### 本地测试

候选构建通过。Node 验收自测 99/99。两套真实浏览器 5/5。覆盖率链单元、集成、端到端、live 分别通过/跳过 4589/300、226/8、47/62、0/80。合计 4862 通过、450 跳过、0 失败。合并门禁行 79.75%、语句 74.92%、函数 79.82%、分支 69.75%。420 个要求文件全部入分母，其中 25 个零命中，另有 7 个排除，未归类 0。

### 逐例清单

按责任阶段列出断言数、四组 CI 至少一个系统通过的具名测试数、原生观察数、认证记录数与独立接受组合数。各列不可相加。

| ID | 阶段 | 断言 | 具名通过 | 原生 | 认证 | 接受 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| ACC-GOV-001 | 5f | 2 | 0 | 0 | 0 | 0 |
| ACC-GOV-002 | 5f | 2 | 0 | 0 | 0 | 0 |
| ACC-GOV-003 | 5f | 2 | 0 | 0 | 0 | 0 |
| ACC-GOV-004 | 5f | 2 | 0 | 0 | 0 | 0 |
| ACC-GOV-005 | 5f | 2 | 0 | 0 | 0 | 0 |
| ACC-GOV-006 | 5f | 2 | 0 | 0 | 0 | 0 |
| ACC-GOV-007 | 5f | 2 | 0 | 0 | 0 | 0 |
| ACC-GOV-008 | stage-6 | 2 | 0 | 0 | 0 | 0 |
| ACC-GOV-009 | ci | 2 | 0 | 0 | 0 | 0 |
| ACC-GOV-010 | 5f | 2 | 0 | 0 | 0 | 0 |
| ACC-GOV-011 | 5f | 2 | 0 | 0 | 0 | 0 |
| ACC-GOV-012 | 5f | 2 | 0 | 0 | 0 | 0 |
| ACC-CORE-001 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-002 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-003 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-CORE-004 | stage-6 | 4 | 0 | 5 | 0 | 0 |
| ACC-CORE-005 | stage-6 | 4 | 1 | 8 | 0 | 0 |
| ACC-CORE-006 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-007 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-CORE-010 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-CORE-011 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-CORE-012 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-013 | stage-6 | 5 | 1 | 0 | 0 | 0 |
| ACC-CORE-014 | stage-6 | 4 | 0 | 2 | 0 | 0 |
| ACC-CORE-015 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-CORE-016 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-017 | stage-6 | 3 | 0 | 0 | 0 | 0 |
| ACC-CORE-018 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-019 | stage-6 | 4 | 0 | 2 | 0 | 0 |
| ACC-CORE-020 | stage-6 | 4 | 0 | 3 | 0 | 0 |
| ACC-CORE-021 | stage-6 | 4 | 2 | 9 | 0 | 0 |
| ACC-CORE-022 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-CORE-023 | stage-6 | 4 | 1 | 2 | 0 | 0 |
| ACC-CORE-024 | stage-6 | 4 | 0 | 3 | 0 | 0 |
| ACC-CORE-025 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-026 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-030 | stage-6 | 4 | 4 | 0 | 0 | 0 |
| ACC-CORE-031 | stage-6 | 4 | 4 | 0 | 0 | 0 |
| ACC-CORE-032 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-CORE-033 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-CORE-040 | stage-6 | 4 | 5 | 0 | 0 | 0 |
| ACC-CORE-041 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-CORE-042 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-043 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-CORE-044 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-045 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-046 | stage-6 | 4 | 4 | 0 | 0 | 0 |
| ACC-CORE-047 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-050 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-051 | stage-6 | 4 | 1 | 1 | 0 | 0 |
| ACC-CORE-052 | stage-6 | 4 | 1 | 2 | 0 | 0 |
| ACC-CORE-053 | stage-6 | 4 | 1 | 2 | 0 | 0 |
| ACC-CORE-054 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-055 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-060 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-061 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CORE-062 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-CORE-063 | stage-6 | 4 | 0 | 4 | 0 | 0 |
| ACC-CORE-064 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-CORE-065 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-CORE-066 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-CORE-070 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-CORE-071 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-CORE-072 | stage-6 | 3 | 0 | 0 | 0 | 0 |
| ACC-CORE-073 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-CORE-080 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-CORE-081 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-EXEC-001 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-EXEC-002 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-EXEC-010 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-EXEC-011 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-EXEC-012 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-EXEC-013 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-EXEC-014 | stage-6 | 5 | 0 | 0 | 0 | 0 |
| ACC-EXEC-015 | stage-6 | 3 | 0 | 0 | 0 | 0 |
| ACC-EXEC-016 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-EXEC-017 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-EXEC-018 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-EXEC-019 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-EXEC-020 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-EXEC-021 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-EXEC-022 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-EXEC-023 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-EXEC-024 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-EXEC-025 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-EXEC-030 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-EXEC-031 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-EXEC-032 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-EXEC-033 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-EXEC-034 | stage-6 | 5 | 5 | 0 | 0 | 0 |
| ACC-EXEC-035 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-EXEC-036 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-EXEC-037 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-EXEC-040 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-EXEC-041 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-EXEC-042 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-EXEC-050 | stage-6 | 3 | 2 | 0 | 0 | 0 |
| ACC-EXEC-051 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-EXEC-052 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-EXEC-053 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-EXEC-060 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-EXEC-062 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-EXEC-063 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-LIFE-001 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-LIFE-002 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-LIFE-003 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-LIFE-004 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-LIFE-005 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-LIFE-010 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-LIFE-011 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-LIFE-012 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-LIFE-013 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-LIFE-014 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-LIFE-020 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-LIFE-021 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-LIFE-022 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-LIFE-030 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-LIFE-031 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-LIFE-032 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-LIFE-033 | stage-6 | 4 | 0 | 0 | 0 | 0 |
| ACC-LIFE-034 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CTX-001 | stage-6 | 4 | 6 | 0 | 0 | 0 |
| ACC-CTX-002 | stage-6 | 4 | 4 | 0 | 0 | 0 |
| ACC-CTX-003 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-CTX-004 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CTX-005 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CTX-006 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CTX-007 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CTX-008 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CTX-009 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CTX-010 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CTX-011 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-CTX-012 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CTX-013 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CTX-014 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-CTX-015 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-FILES-001 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-FILES-002 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-FILES-003 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-FILES-004 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-FILES-005 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-FILES-006 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-FILES-007 | stage-6 | 5 | 1 | 0 | 0 | 0 |
| ACC-FILES-008 | stage-6 | 5 | 2 | 0 | 0 | 0 |
| ACC-FILES-009 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-FILES-010 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-FILES-011 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-FILES-012 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-FILES-013 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-FILES-014 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-REMOTE-001 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-REMOTE-002 | stage-6 | 4 | 4 | 0 | 0 | 0 |
| ACC-REMOTE-003 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-004 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-REMOTE-005 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-REMOTE-006 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-007 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-REMOTE-008 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-REMOTE-009 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-010 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-011 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-REMOTE-012 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-REMOTE-013 | stage-6 | 3 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-014 | 5f | 3 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-015 | stage-6 | 3 | 3 | 0 | 0 | 0 |
| ACC-REMOTE-016 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-REMOTE-017 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-018 | stage-6 | 3 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-019 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-REMOTE-020 | stage-6 | 4 | 7 | 0 | 0 | 0 |
| ACC-REMOTE-021 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-022 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-REMOTE-023 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-REMOTE-024 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-025 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-REMOTE-026 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-027 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-REMOTE-028 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-WORKTREE-001 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-WORKTREE-002 | stage-6 | 4 | 4 | 0 | 0 | 0 |
| ACC-WORKTREE-003 | stage-6 | 4 | 4 | 0 | 0 | 0 |
| ACC-WORKTREE-004 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-WORKTREE-005 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-WORKTREE-006 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-WORKTREE-007 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-WORKTREE-008 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-WORKTREE-009 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-WORKTREE-010 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-WORKTREE-011 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-REVIEW-001 | stage-6 | 3 | 3 | 0 | 0 | 0 |
| ACC-REVIEW-002 | 5f | 3 | 2 | 0 | 0 | 0 |
| ACC-REVIEW-003 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-REVIEW-004 | stage-6 | 3 | 3 | 0 | 0 | 0 |
| ACC-REVIEW-005 | stage-6 | 3 | 2 | 0 | 0 | 0 |
| ACC-REVIEW-006 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-REVIEW-007 | stage-6 | 3 | 2 | 0 | 0 | 0 |
| ACC-REVIEW-008 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-REVIEW-009 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-REVIEW-010 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-OPS-001 | stage-6 | 3 | 2 | 0 | 0 | 0 |
| ACC-OPS-002 | stage-6 | 4 | 5 | 0 | 0 | 0 |
| ACC-OPS-003 | stage-6 | 5 | 2 | 0 | 0 | 0 |
| ACC-OPS-004 | stage-6 | 4 | 2 | 0 | 0 | 0 |
| ACC-OPS-005 | stage-6 | 5 | 2 | 0 | 0 | 0 |
| ACC-OPS-006 | stage-6 | 4 | 1 | 0 | 0 | 0 |
| ACC-OPS-007 | stage-6 | 3 | 2 | 0 | 0 | 0 |
| ACC-OPS-008 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-OPS-009 | stage-6 | 4 | 4 | 0 | 0 | 0 |
| ACC-OPS-010 | stage-6 | 4 | 3 | 0 | 0 | 0 |
| ACC-OPS-011 | stage-6 | 3 | 5 | 0 | 0 | 0 |
| ACC-OPS-012 | stage-6 | 3 | 6 | 0 | 0 | 0 |
| ACC-HOST-001 | stage-6 | 3 | 1 | 0 | 8 | 0 |
| ACC-HOST-002 | stage-6 | 3 | 1 | 0 | 5 | 0 |
| ACC-HOST-003 | stage-6 | 3 | 1 | 0 | 6 | 0 |
| ACC-HOST-004 | stage-6 | 3 | 1 | 0 | 3 | 0 |
| ACC-HOST-005 | stage-6 | 3 | 1 | 0 | 36 | 0 |
| ACC-HOST-006 | stage-6 | 3 | 2 | 0 | 3 | 0 |
| ACC-HOST-007 | stage-6 | 3 | 2 | 0 | 3 | 0 |
| ACC-HOST-008 | stage-6 | 3 | 1 | 0 | 3 | 0 |
| ACC-HOST-009 | stage-6 | 3 | 2 | 0 | 3 | 0 |
| ACC-HOST-010 | stage-6 | 3 | 1 | 0 | 3 | 0 |
| ACC-HOST-011 | stage-6 | 3 | 1 | 0 | 1 | 0 |
| ACC-HOST-012 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-HOST-013 | stage-6 | 3 | 1 | 0 | 1 | 0 |
| ACC-HOST-014 | stage-6 | 3 | 1 | 0 | 2 | 0 |
| ACC-HOST-015 | ci | 3 | 0 | 0 | 4 | 0 |
| ACC-HOST-016 | ci | 3 | 0 | 0 | 6 | 0 |
| ACC-HOST-017 | release | 3 | 0 | 0 | 6 | 0 |
| ACC-HOST-018 | stage-6 | 3 | 2 | 0 | 6 | 0 |
| ACC-HOST-019 | stage-6 | 3 | 1 | 0 | 35 | 0 |
| ACC-HOST-020 | stage-6 | 4 | 2 | 0 | 3 | 0 |
| ACC-HOST-021 | stage-6 | 3 | 2 | 0 | 3 | 0 |
| ACC-HOST-022 | stage-6 | 3 | 1 | 0 | 35 | 34 |
| ACC-HOST-023 | stage-6 | 3 | 2 | 0 | 3 | 0 |
| ACC-HOST-024 | stage-6 | 3 | 1 | 0 | 3 | 0 |
| ACC-HOST-025 | stage-6 | 3 | 3 | 0 | 0 | 0 |
| ACC-PLAT-001 | stage-6 | 3 | 1 | 0 | 18 | 0 |
| ACC-PLAT-002 | stage-6 | 3 | 0 | 0 | 16 | 0 |
| ACC-PLAT-003 | stage-6 | 3 | 1 | 0 | 16 | 0 |
| ACC-PLAT-004 | stage-6 | 3 | 0 | 0 | 14 | 0 |
| ACC-PLAT-005 | stage-6 | 3 | 0 | 0 | 12 | 0 |
| ACC-PLAT-006 | stage-6 | 3 | 0 | 0 | 12 | 0 |
| ACC-PLAT-007 | stage-6 | 3 | 0 | 0 | 12 | 0 |
| ACC-PLAT-008 | stage-6 | 3 | 0 | 0 | 16 | 0 |
| ACC-PLAT-009 | stage-6 | 3 | 0 | 0 | 15 | 0 |
| ACC-PLAT-010 | stage-6 | 3 | 1 | 0 | 17 | 0 |
| ACC-PLAT-011 | stage-6 | 3 | 1 | 0 | 16 | 0 |
| ACC-PLAT-012 | stage-6 | 3 | 1 | 0 | 12 | 0 |
| ACC-PLAT-013 | stage-6 | 3 | 3 | 0 | 0 | 0 |
| ACC-PLAT-014 | ci | 3 | 1 | 0 | 0 | 0 |
| ACC-PLAT-015 | stage-6 | 3 | 3 | 0 | 0 | 0 |
| ACC-PLAT-016 | stage-6 | 3 | 2 | 0 | 3 | 0 |
| ACC-PLAT-017 | stage-6 | 3 | 3 | 0 | 16 | 0 |
| ACC-PLAT-018 | stage-6 | 3 | 4 | 0 | 18 | 0 |
| ACC-ENG-001 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-002 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-003 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-004 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-005 | ci | 4 | 0 | 0 | 0 | 0 |
| ACC-ENG-006 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-007 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-008 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-009 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-010 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-011 | ci | 3 | 1 | 0 | 0 | 0 |
| ACC-ENG-012 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-013 | stage-6 | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-014 | stage-6 | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-015 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-ENG-016 | stage-6 | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-017 | stage-6 | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-018 | stage-6 | 3 | 0 | 0 | 0 | 0 |
| ACC-ENG-019 | ci | 3 | 1 | 0 | 0 | 0 |
| ACC-ENG-020 | ci | 3 | 1 | 0 | 0 | 0 |
| ACC-ENG-021 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ART-001 | release | 3 | 0 | 0 | 0 | 0 |
| ACC-ART-002 | release | 3 | 0 | 0 | 0 | 0 |
| ACC-ART-003 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ART-004 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-ART-005 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-ART-006 | stage-6 | 3 | 1 | 0 | 0 | 0 |
| ACC-ART-007 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ART-008 | release | 3 | 0 | 0 | 0 | 0 |
| ACC-ART-009 | release | 2 | 0 | 0 | 0 | 0 |
| ACC-ART-010 | release | 4 | 0 | 0 | 0 | 0 |
| ACC-ART-011 | ci | 3 | 0 | 0 | 0 | 0 |
| ACC-ART-012 | release | 3 | 1 | 0 | 0 | 0 |

### 跨阶段义务清单

下列编号省略 ACC- 前缀，包含设计与后续阶段关联。逐例结果见上表。

| 义务 | 关联用例 |
| --- | --- |
| VOR-01 | GOV-012 EXEC-030 EXEC-031 EXEC-032 EXEC-062 |
| VOR-02 | LIFE-020 |
| VOR-03 | GOV-004 GOV-007 EXEC-040 EXEC-062 LIFE-010 |
| VOR-04 | CORE-002 |
| VOR-05 | EXEC-012 EXEC-017 |
| VOR-06 | PLAT-001 PLAT-002 PLAT-003 |
| VOR-07 | PLAT-004 PLAT-005 PLAT-006 PLAT-017 |
| VOR-08 | HOST-010 HOST-011 HOST-012 HOST-013 HOST-014 |
| VOR-09 | HOST-007 HOST-008 HOST-009 |
| VOR-10 | HOST-017 HOST-023 |
| VOR-11 | CORE-070 CORE-071 CORE-072 CORE-073 |
| VOR-12 | CORE-014 CORE-019 CORE-020 |
| VOR-13 | ENG-002 ART-001 ART-002 ART-003 ART-011 |
| VOR-14 | CORE-005 CORE-063 CORE-064 CORE-066 |
| VOR-15 | CORE-007 CORE-025 CORE-033 |
| VOR-16 | CTX-015 |
| VOR-17 | REMOTE-020 |
| VOR-18 | CORE-051 CORE-052 CORE-053 CORE-054 EXEC-013 EXEC-018 EXEC-019 |
| VOR-19 | ENG-001 ENG-002 ENG-003 ART-008 ART-009 |
| VOR-20 | LIFE-030 LIFE-031 LIFE-032 |
| VOR-21 | PLAT-007 PLAT-008 PLAT-009 |
| VOR-22 | GOV-007 LIFE-003 LIFE-034 |
| VOR-23 | EXEC-041 EXEC-042 |
| VOR-24 | CORE-046 CORE-062 |
| VOR-25 | GOV-012 ENG-013 ENG-014 ENG-015 ENG-016 ENG-017 ENG-018 |
| X01 | EXEC-033 LIFE-010 |
| X02 | EXEC-034 |
| X03 | EXEC-014 |
| X04 | EXEC-015 |
| X05 | EXEC-016 |
| X06 | EXEC-017 |
| X07 | EXEC-018 |
| X08 | EXEC-019 |
| X09 | EXEC-020 PLAT-003 PLAT-005 |
| X10 | EXEC-021 PLAT-003 |
| X11 | EXEC-022 |
| X12 | EXEC-023 |
| X13 | GOV-007 EXEC-024 EXEC-025 |

## 限制与未验证项

四个 CI 系统组与本地覆盖率链均跳过全部 80 个 live 测试。本机没有已配置的专用 SSH、Broker 场景，也无法执行 Windows、WSL 真机路径。分别为 SSH/故障 25、Broker/旅程 12、Windows/WSL 43。其他平台专项归档不能直接抵扣。七个 manual 项需单独检查 LC-3、Desktop 生命周期及原生集成、八语交互。Linux Desktop 与 full 19/559 未运行，按各自范围保留。未使用其他提交或伪造环境轴来填充独立登记。

## 后续事项

1. 验收负责人先按逐例清单复核尚未接受的 34 个 Stage 6 认证 ID，再按核心、业务和工程断言补齐实际 HostRun、原始观察及负路径。具名测试通过与独立登记必须分别计算。
2. 平台负责人提供隔离 SSH/Broker 和原生 Windows/WSL 运行条件，重跑 live 与人工项。对 25 VOR 和 X01–X13 逐组合检查拒绝副作用、撤权及恢复；本次尚无关联用例完成独立签认的 VOR 或 X 项。
3. 追踪负责人按修订流程处理两项测试名和平台语义差异，保留历史记录。必需项缺口清零或有明确范围裁决后再判关闭，不能以分期退出及 CI 绿灯替代。
