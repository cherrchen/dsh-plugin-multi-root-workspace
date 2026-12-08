---
schema: 1
id: report-{{YYYY-MM-DD}}-{{slug}}
type: report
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

## Verification environment

<!-- required -->
{{content}}

## Results and evidence

<!-- required -->
{{content}}

## Limitations and unverified items

<!-- required -->
{{content}}

## Follow-up

<!-- optional: omit this H2 if not applicable -->
{{content}}
