---
schema: 1
id: ref-adr-0029-review
type: reference
status: historical
lang: zh
date: 2026-10-31
---

# ADR-0029 独立评审处理记录

## 范围与适用版本

本文件是 [ADR-0029](../decisions/ADR-0029-ops-file-authorization-and-activity-adapter.md) 的从属参考，收录 独立评审 A1–A13 处理记录与 ADR/计划联合复核 R1–R4 的原文。适用版本、平台与授权边界与 ADR-0029 相同；本文件不独立表达决策。

## 技术参考

### 独立评审处理记录

此前R1–R11、N1–N4与第三轮建议保留为评审历史；下列A1–A13复核纠正其中的可实施性结论。没有执行适配实现或接受ADR。当前合同以上述修订Decision为准，早期“建议接受”不替代本轮未决项。

| 评审项 | 本次处理 | 尚未闭合 |
| --- | --- | --- |
| R1覆盖证明 | D1.4枚举spawn与dispatch外purge/直接child_process位点 | V3及逐位点动态归属仍待原型 |
| R2触发/失权（早期评审） | D1.1a明确定义可用性与deny优先；A2扩展到可能写盘的读Worker早拒；本轮明确仅FA新增此规则 | V2；不采纳none/redirected为authority或零可写即放行 |
| R3/R4授权桥 | D3.1a分离Rust写拒字段，列出host/envelope/Rust/jobs全部闸门 | 上游接口与V5；纠正当前WW的read_only与不存在字段描述 |
| R5分模式 | 按固定文件、Bash、jobs三条桥分治 | 不采纳“WW文件Worker已经confine”的概括 |
| R6/R8成功与PTC | D2.1分别解码Native/PTC与逐项状态，观察不能代替成功 | live多目标适配待实施 |
| R7提交点 | 最终tools/result顺序成立；A1撤回普通append持久化方案 | 旧探针仅内存顺序PASS；Phase B须另过API/恢复门槛 |
| R9删除/缓存/同名 | D4及D1.4单列；cache残余未自动获准豁免 | deny与maintenance重叠/Windows准备仍待审 |
| R10证据 | 审计补充合成Agent与真实AgentRegistry的区别、cap/失权链的演示程度 | 不撤回基线结论 |
| R11平台 | V6/V7保留NOT_TESTED | 原生内核与各OS证据 |
| N1：第二轮cache/profile冲突 | D1.1b选择confine前声明需求、最终argv一次记忆；保留严格检查与安全拒绝；补V8 | 结构探针确认匹配冲突；真实Linux与上游cache接缝待验 |
| N2：私有写区域 | D1.1c显式盘点temp/cache/audit，deny优先，不能以保留机制为由扩大RO | V9及上游provider审批仍待实施 |
| N3：mutation集合 | D1.1a按文件写族、batch action、Native/PTC result action、shell列明 | page准备副作用与维护域需分别验证 |
| N4：准入后复查 | D3.1a明确不重新取epoch/准入，保留本次路径和profile有效性检查 | 撤权两侧、policy变化与异步后代回归 |
| 第三轮：建议接受但由维护者决定 | 维持Proposed；F07作为现存组合缺陷披露于双语README已知限制，D5明确Linux车道的上游依赖；探针重跑纳入OPS升级复核 | Linux端到端与V1–V9仍待实施；未形成接受或兼容声明 |
| A1/A7：持久化与Review完整性 | D2撤回普通append；早期两版Phase B不适用；Auto Review只返回complete否则技术失败 | 安全记录API、真实恢复及精确Review基线验证 |
| A2/A3：执行域及WW可实施性 | FA覆盖全部读写Worker及host准备；WW/RO撤回MR单侧profile承诺，新增D1.1d待决路线 | OPS写根信任选择与temp/cache公开接缝 |
| A4/A5：嵌套证明与加载顺序 | D1.3内层准备与单监听器；反向依赖不能靠删除负边界实现安全 | 原型验证cap、生命周期、依赖图和重载 |
| A6/A9/A10/A13：现存可用性边界 | 调整后台/purge/batch、F07范围及fs/进程降级差异，披露legacy失权代价 | Linux/Windows与生命周期实测 |
| A8/A11/A12：身份与披露 | D3补记录根相等、deny双路径、batch新增检查；双语README披露F01/F04/F05；观察语义和行号修正 | 最终对象/竞态与桥端到端仍待验 |


### ADR与计划联合复核（R1–R4）

本轮R编号属于计划复核，与上表早期审计R1–R11分开。仍仅修订文档，未执行计划。

| 项 | 拟议决定/规则 | 后续验收 |
| --- | --- | --- |
| R1默认模式 | 首期WW/RO维持现状并披露；新增FA guard/失权早拒不覆盖RO读 | 默认WW/RO行为对照、失权RO读、新旧拒绝来源分别记录 |
| R2准备重叠 | D1.1c定义T祖先与cache族（含后代）的精确谓词；普通tmp兄弟根不命中 | V1/V2必须到达受限Worker，另测cache准备早拒 |
| R3保护缺席 | scope拥有单调tools guard，process-fence拥有ready token；复查/代次/drain覆盖调度窗口 | X5：只卸载fence、guard后撤销、scope重载、旧token清理 |
| R4 cap一致 | 拟新增withToolCap包住admission至next/spawn，复用capForTool且幂等 | 监听器双顺序、内层cap、异常取消、scope重载 |

补充：Native result仅ref://，PTC store副作用的A4阻断限shared条件；Windows后台Bash独立车道；计划首期同时准备0.2.0-rc.2和Auto Review的0.2.1-rc.2。Native Phase A可在P0后与执行保护原型并行，PTC端到端依赖有效内层保护。

## 来源与验证

迁移自 ADR-0029 原文（2026-10-31 创建，2026-11-01 独立审计，2026-11-05 限定范围接受）。证据、验收状态与平台结果以[进度总账](../plans/active/2026-09-12-multi-root-workspace.md)和[兼容性审计](../reviews/dsh-ops-compatibility-audit.md)为准。

## 限制

本文件为历史参考，不构成新的授权或验收结论；决策与范围以 ADR-0029 为准。
