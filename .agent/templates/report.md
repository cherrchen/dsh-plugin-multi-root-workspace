---
schema: 1
id: report-{{YYYY-MM-DD}}-{{slug}}
type: report
status: recorded
lang: zh
date: {{YYYY-MM-DD}}
baseline: {{40-char-commit-sha}}
result: {{pass|pass-with-limitations|fail|blocked|not-run}}
---

# {{title}}

## 范围与结论

<!-- required -->
{{content}}

## 验证环境

<!-- required -->
{{content}}

## 结果与证据

<!-- required -->
{{content}}

## 限制与未验证项

<!-- required -->
{{content}}

## 后续事项

<!-- optional: omit this H2 if not applicable -->
{{content}}
