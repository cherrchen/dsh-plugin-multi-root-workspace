---
schema: 1
id: ADR-0080
type: adr
status: superseded
superseded_by: ["ADR-0082"]
lang: zh
date: 2026-12-13
amends: ["ADR-0076","ADR-0077","ADR-0078"]
---

# ADR-0080 普通整文件覆盖的目录项授权等价

## 背景

编辑器原子保存可能更换普通叶文件对象。DSH 原生版本检查与最终替换分离，目录授权本身不要求为每个普通叶文件提供超出工具合同的并发一致性。维护者于 2026-12-13 批准 [RB-019 第 3 节](../reports/2026-12-13-stage-5e-upstream-scope-review.md)的限定语义。

## 决策

局部修订 [0076 E1](./ADR-0076-host-relative-security.md) 与 [0077 18B-2](./ADR-0077-local-execution-boundaries.md)。解除 [0078 §4](./ADR-0078-locked-execution-reservation.md) 对这一限定情形的暂缓，R1 和其他条款不变。

采用限定版 18B-3。对指定目录项内已有普通文件的整份覆盖，若能证明替换保持授权等价，允许目录项作为该步的固定目标。只免除普通目的叶对象的身份连续性。具体条件、排除项和失败语义归 [TGT-IDENTITY / CD-A11](../target/contracts/behavior-v1.md)。[0069](./ADR-0069-physical-identity-and-remount.md) 的根身份与受管并发安全不变。

## 备选方案

对所有换叶强制延续对象身份会把普通内容冲突提升为额外产品保证。仅凭同名或原生版本通过则可能把旧对象的安全属性错误施加给新对象。选择在效果处有授权等价保证的有限例外。

## 后果

用户可能失去原生检查成功后的同期保存。编辑、补丁、删除、移动、清理等仍按原合同。普通 rename、实例锁或事后回滚不自动获得资格。[A1 external-swap](../reports/2026-12-13-stage-5e-vor-01.md) 未证明等价，不改判。VOR-18B 的必需发布操作继续逐项阻塞。

## 相关文档

[对象与目录项](../target/architecture/storage-v1.md) · [分项认证](../target/architecture/capabilities-v1.md)
