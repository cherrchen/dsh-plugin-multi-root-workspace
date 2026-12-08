---
schema: 1
id: ts-dependency-security-alerts
type: troubleshooting
status: tombstone
lang: zh
date: 2026-12-08
---

# 依赖安全告警（已归档）

## 症状

本文件是 2026-10-30 依赖安全告警快照的重定向页。完整正文已归档到固定提交 `66522116a167c97daaf2802f944b4d2fb84397db`，检索方式见[历史归档索引](../reference/historical-archive.md)。

## 适用范围

适用于查阅当时 Socket/CVE 告警、Zod/Undici 上游精确 pin 与 override 边界的历史记录；不适用于当前依赖审计。

## 诊断

当前依赖安全事实以[依赖安全审计 JSON](../reference/dependency-security-audit-2026-10-30.json)、[实现依赖](../reference/implementation-dependencies.md)与 `SECURITY.md` 为准。

## 原因

旧条目记录的是当时开发树与上游 pin 的组合，后续版本已改变；因此不再作为当前症状→修复条目维护。

## 解决方案

需要当前审计时，按 `SECURITY.md` 的流程重新运行 `pnpm audit` 并检查实际 Host 安装树；不要直接套用归档中的版本数字。

## 验证与回退

- [历史归档索引](../reference/historical-archive.md)
- [实现依赖](../reference/implementation-dependencies.md)
- [SECURITY.md](../../SECURITY.md)
