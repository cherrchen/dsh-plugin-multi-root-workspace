---
schema: 1
id: review-{{YYYY-MM-DD}}-{{slug}}
type: review
status: recorded
lang: en
date: {{YYYY-MM-DD}}
baseline: {{40-char-commit-sha}}
result: {{pass|pass-with-limitations|fail|blocked|not-run}}
source_sha256: {{64-char-zh-lf-sha256}}
---

# {{title}}

## Scope and result

<!-- required -->
{{content}}

## Findings

<!-- required -->
{{content}}

## Evidence and reproduction

<!-- required -->
{{content}}

## Limitations

<!-- optional: omit this H2 if not applicable -->
{{content}}

## Disposition and recheck

<!-- required -->
{{content}}
