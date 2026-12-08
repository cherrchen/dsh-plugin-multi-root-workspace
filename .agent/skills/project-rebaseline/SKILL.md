---
name: project-rebaseline
description: Re-establish a project's shared understanding through evidence-led investigation, maintainer dialogue, a living decision map, and incremental documentation refactoring. Use when reassessing existing products, requirements, domain semantics, contracts, architecture, or accumulated project knowledge.
---

# Project Rebaseline

Build shared understanding with the maintainer. Investigate autonomously, align on consequential decisions, and write settled knowledge into its appropriate owner as the conversation progresses.

## Start or resume

- Read applicable repository instructions and documentation governance. Discover the existing work plan or other authorized durable coordination record; restore settled decisions before asking questions.
- Derive the task's objective, evidence baseline, exclusions, destinations, scope and operation permissions from the user's instructions, repository policy and existing approved records. Confirm only material missing or conflicting details; never substitute a historical revision or infer permission. Protect unrelated work.
- Record task-specific settings in that coordination record, not in this skill. Use existing document types, templates and validation mechanisms. If none exist, propose the smallest suitable record and agree on its location when needed.

## Find the next decision

Maintain a living dependency map, not a fixed sequence of phases. Survey the relevant sources, then investigate one ready topic deeply. Use [document guide](references/document-guide.md) as a set of optional lenses.

Distinguish observed facts, historical intent, desired semantics and unknowns. Trace relevant code, tests, effective decisions and user-facing behavior. Cite source locations and revisions where available; distinguish tests found from tests run.

- **AUTO**: a verified fact or reversible editorial correction within authorized scope, with no material semantic change. Proceed.
- **ALIGN**: a consequential product, domain, behavior, safety, compatibility, authority or migration choice not already settled. Stop dependent normative changes and ask the maintainer.
- **BLOCKED**: essential evidence, capability or authorization is missing. Investigate what is possible, record the gap and ask only for what can resolve it.

## Align, then write

1. Select a ready unresolved decision with high downstream impact; respect the maintainer's chosen focus. Do not pre-plan every future question.
2. Investigate before asking. Default to one consequential question at a time; present evidence, why it matters, credible alternatives, a recommendation and trade-offs. Use concrete scenarios to resolve ambiguous semantics. Ask open-endedly where intent is unknown.
3. Record the actual answer and its scope. Partial approval resolves only the answered portion; silence or a generic continuation is not consent. Reopen affected decisions when material evidence or direction changes.
4. Apply each settled decision promptly to the smallest coherent set of authorized owner documents or candidates. Use existing governance. Do not publish unsettled normative content as fact or invent a document status. If publication requires further approval, preserve the candidate in an allowed location.
5. Inspect the diff, reconcile source coverage and references, run applicable checks and record actual outcomes. Lint success is not semantic approval or runtime evidence. Keep failures and unapplied decisions visible.
6. Summarize what changed and surface the next ready decision. If human input is needed, end the turn with the question or use the host's supported interaction mechanism. Continue independent AUTO work only within scope; never cross unresolved prerequisites.

## Acceptance and continuity

Use [decision protocol](references/decision-protocol.md) to persist decisions and recover interrupted work. A decision, its application, verification, and any required artifact acceptance are distinct. Before declaring a topic authoritative or complete, satisfy the agreed acceptance policy and disclose gaps. A change in work scope requires authority from the user and applicable policy; this skill grants no permission to edit, delete, execute, publish or mutate external systems. Completion of one task does not authorize another.
