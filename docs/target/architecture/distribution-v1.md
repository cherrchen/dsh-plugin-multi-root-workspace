---
schema: 1
id: target-distribution-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# 发行、构建隔离与工程治理

## 范围与依据

E-10，对应 [TGT-DISTRIBUTION、TGT-ENG](../contracts/extensions-v1.md)。继承[工程治理](../../reference/engineering-resource-governance.md)、[验证门禁](../../development/verification-gates.md)、[构建](../../development/build-test-release.md)与[发布流程](../../development/release-workflow.md)。仅定义未来流水线，当前包、矩阵与阈值不变。

## 目标规格

### 两个完整消费面

1. 固定 Git 树、lock、编译器、目标 runtime/ABI、规则摘要和精确 peer 集。私有 workspace 由[依赖图](./core-v1.md)拓扑构建。独立 noEmit、声明 emit、模块化 DTS 验证、Node ESM 多入口、浏览器闭包、独立 Windows runner、WSL 工件及按版本动态加载的 Review fork 分图处理。上游共享单例必须是 peer，禁止内部路径，SSH 可选值延迟加载。
2. 同一次不可变生产输出生成两套干净 staging，名称 @dsh-electron/dsh-plugin-multi-root-workspace 与 dsh-plugin-multi-root-workspace。只允许 manifest name、对应 loader 定位和自身份字段不同。按路径、类型、模式、大小和 sha256 比较归一清单，Core 字节必须相同。禁止包外链接、Lab、外接 Core、环境变量定位依赖。每个包独立包含全部模式、管理与 launcher。
3. 公开入口保留 [exports](../../../package.json) 中裸名、client、locale、package.json、compat、providers、scope、registry、fs、sandbox、process-fence、windows-runner、command、instructions、skills、lsp、workspace-files、worktrees、review-context、auto-review、ops-compatibility、remote-tools。逐个校验 types/import/default 条件与实际 pack 一致。默认 bare 行锚定 client，仅挂管理，默认不插入或禁用 Provider。新内部包不公开。
4. 安装前及每次 cold boot 从 Profile 选择、依赖、实际模块 realpath 与完整性清单枚举旧名、双名、副本及别名；同一解析实例重复行去重，物理副本或不同制品混选先拒，禁止抢先 claim 后才发现冲突。每 Host 原子注册一次 composition root；同一 Profile 其他 Host 只允许同一安装身份和兼容代际。未证明安装连续性走[重装](./lifecycle-v1.md)。
5. 目标基线 0.2.2-rc.5。开发 pin、发布 peer、实际解析、核心包完整性和结构探针全部匹配。继续以[版本表](../../../src/compat/dsh-version.ts)和 compat:check 约束既有 AS-IS；新实现按认证上下文重新取证。SSH 后缀、Review 精确子集及编译 pin、OPS 版本与 Settings 分别检查。warn 不产生支持。TUI 独立绑定 npm 名、版本、integrity、tarball 摘要、source pin 与实测记录。
6. 更新前读取当前 Store 向量，与候选可读可写 schema、三态/负授权/撤销语义、Authority wire 与 fencing、intent/Provider 代际契约逐项双向比对。任何 unknown 或不兼容不得自动切换；旧图排空后换安装，重新核对 Store ID、最新 revision、回执和撤销墓碑，不用旧数据恢复。兼容回滚仍须新代际和冷启，不复用认证。旧 JSON 仅能另议反迁移。

### 隔离与证据

| 门禁 | 输入、操作和失败条件 |
| --- | --- |
| 编译隔离 | 生产项目显式枚举入口与依赖闭包；实验替身、故障脚本只在 tests 外置进程或单独测试 linker 注入。生产不能编入关闭的故障开关、进程环境后门、暂停事务、跳过认证或接管屏障 |
| 文件与图 | 实际两个 tgz 流式枚举，拒绝缺/多文件、路径逃逸、嵌套包、未知二进制和残留测试源码或 sourcemap。逐一解析 loader、bin、exports 条件、静态/动态 import、require、生成 chunk 与 worker 路径，未能穷举的动态目标拒绝 |
| 语义检查 | 审计构建 metafile、AST 控制流和来源：环境读取、argv、调试路由、动态求值、测试接口可达性与批准清单交叉核实。无法归因的入口阻断。仅字符串扫描不足，未导出的可执行测试文件也失败 |
| packed 负例 | 在干净消费者分别装包，检查所有入口和拒绝未公开子路径；传入实验开关、伪身份与 stale plan，须无 bypass、暂停或状态差异。真实安装、启动、类型消费、升级、卸载及安全工具正负都要覆盖 |
| 诊断 | 仅从完成后的不可变事件派生计数、固定码和关联 ID，有界队列满则丢诊断并计数。观察者不能持锁、暂停事务、签发授权或修改结果 |
| 可追溯性 | 生产与测试分别记 source、lock、编译器、flags、注入点、入口、依赖图、产物摘要和差异清单。差异映射至受影响用例。测试构建结果不得覆盖 packed 身份证据 |

### 非回退

[Import Graph](../../../scripts/check-import-graph.mjs) 的当前 src 扫描保留，目标增量覆盖所有 workspace 生产根及 public entry。按解析后的真实文件归属判方向，包含 type、动态边、typeof-import、别名、barrel 和延迟导入。每轮重算静态循环、包级 SCC、环境可达图和禁止边；命中缓存仍重算规则。新循环、跨层反依赖、浏览器到 Node/SSH、runner 到业务图一律失败。

沿用[统一覆盖阈值](../../../scripts/lib/coverage-thresholds.mjs)。从首次生产构建将源清单与所有纳入/未加载文件对账，迁包按旧组映射保留安全、上下文、Files、远端和客户端专项分母。新生产文件未归组即失败；未执行计零命中。按源码与行列映射合并真实 hit counts，禁止组平均、双包重复计分及合并掩盖某制品漏跑。每包独立全回归，覆盖率、排除项、accepted baseline 与 PR base 分别比较。临时例外仅另行 ALIGN 且含 owner、理由、范围、退出条件与期限；发布必须为零。

工程入口先登记 task-registry，用 Resource Policy 统一解析并发、文件、日志、缓存、临时空间与超时；workspace × 版本 × 两包不得扩增预算。Supervisor 管进程树和清理，按 run/group/platform/version/artifact 隔离证据。超限、缺组、过期、身份漂移、残留、缓存校验失败须重算或失败。静态门禁不代动态实测，candidate 不自动转 accepted。

## 失效与限制

任何一包失败阻断整批声明。仅 CI 对同一提交的 gate 通过且维护者另行授权才可发布；本阶段不保留包名、不运行安装或发布。包内静态清单不能自证自身未被替换，外部校验必须独立。

## 验证与追踪

VOR-10/13/14/19/25。对照 [pack 检查](../../../scripts/check-pack.mjs)、[工程测试](../../../tests/engineering/resource-governance.spec.ts)、冻结 core/testhooks.ts 与 management.ts:860 后的 barrier。5F 绑定证据签名、对照和失败样本；6 在两个真实制品上执行。
