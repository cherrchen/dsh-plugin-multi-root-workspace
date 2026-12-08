# Decision protocol

## 1. One living map

Use the existing authorized coordination record (such as a work plan, decision register or issue) rather than inventing a parallel store. Follow its actual schema. If no record exists and durable collaboration is needed, agree on a suitable location and format. Keep the record readable to maintainers.

Capture only the settings and evidence needed for the task: objective and scope, baseline or source selection, exclusions, editing and operation authority, applicable policy, decision dependencies, owner links, verification results, acceptance and next action. Inherit already authorized settings rather than repeating questions. Record changes of direction with their source.

Example map (illustrative, not actual project decisions):

| ID | Question | Class | Depends on | Status | Record / owner |
| --- | --- | --- | --- | --- | --- |
| RB-001 | Product positioning | ALIGN | none | open | decision record below |
| RB-002 | Remote capability scope | ALIGN | RB-001 | open | candidate not published |
| RB-003 | Find legacy owner links | AUTO | none | open | migration inventory |

Allocate stable `RB-NNN` IDs monotonically within the coordination record; never reuse. Keep only enough detail in the map to resume. Do not fill every possible future decision up front. Discover new nodes as evidence or answers expose them. Dependencies are actual prerequisites, not arbitrary ordering. A ready node has no unresolved/invalidated prerequisite; inspect for cycles and split/reframe rather than circular waiting.

## 2. Record states

| State | Meaning |
| --- | --- |
| open | Discovered; no conclusion yet |
| waiting | ALIGN question presented, answer needed |
| decided | Maintainer explicitly authorized the bounded outcome, or AUTO fact/routine action has sufficient evidence |
| applied | Decision or correction is reflected in its allowed owner/candidate and references |
| verified | Diff, semantic reconciliation and applicable lint checked; runtime evidence separately classified |
| closed | Required topic/document acceptance satisfied, or AUTO work needs no additional acceptance |
| deferred | Maintainer explicitly postponed; dependency remains unsatisfied unless scoped out |
| blocked | Missing evidence or capability; dependency remains unsatisfied |
| superseded | Replaced by a linked new record; dependents require reconciliation |

Normal path: open → waiting (ALIGN only) → decided → applied → verified → closed. An ALIGN decision may unlock discussion of dependent proposals once decided, but dependent normative publication requires prerequisite semantics to be verified and any relevant topic acceptance. Do not promote a state solely because a message was sent. When an applied record fails a check, leave it applied and record the failure. A deferred issue does not mean rejection or consent. A topic may be accepted with a scoped exception only if the maintainer explicitly accepts the exception and affected work is excluded or marked unverified.

## 3. Interview pattern

First learn the user's intent when it is genuinely unknown; do not steer with a false binary. Research facts the repository can answer. Ask a single material question with:

- **Decision ID and question**: in product/domain language, not source-code jargon.
- **What we know**: two or three decisive observations, with pinned file/symbol links and evidence limits.
- **Why it matters**: user-visible consequences, safety/compatibility effects, downstream dependencies.
- **Options and recommendation**: plausible alternatives, costs, and a preferred answer with assumptions. Include 'other' when alternatives are not exhaustive.
- **Approval scope**: what will change and what will remain unaffected.

If the question cannot be answered without evidence, narrow the investigation or report a blocker rather than transfer the factual burden. If the maintainer corrects the framing, revise the question. Ask for a concrete example/counterexample when an overloaded word would produce different behavior. Do not repeat a settled question unless material new evidence changes its assumptions; state why it is reopened.

## 4. Compact decision record

Use a compact entry compatible with the existing record, not a new formal ADR for every conversation. Example fields:

```text
RB-001 — <decision question>
Class: ALIGN | AUTO | BLOCKED
Dependencies: <IDs or none>
Evidence: <baseline SHA + path/symbol/test, observation and limits>
Alternatives: <concise options and trade-offs>
Resolution: <maintainer's actual decision or verified AUTO correction>
Authority: <explicit answer, date/session reference if available; no invented quote>
Scope / exclusions: <exact approved effect; still-open parts>
Owner: <target path/section or candidate location>
Application: <changed files and reference updates>
Verification: <command/result, semantic review, runtime evidence status>
Status: <state>; successor/predecessor if relevant
```

The formal owner document contains the lasting rule; the coordination record records why the discussion settled and its provenance. Promote a durable architecture choice to a proper ADR only when it meets the project's ADR policy. Avoid duplicated normative text across the plan and formal owner after publication; retain a bounded decision summary and links. A coordination record containing candidates is process evidence, not an authoritative requirements source.

## 5. Resume, repair, and acceptance

At resumption: compare current working changes to the last recorded application, verify baseline identity, restore open/decided/unverified work, and choose the next ready node. If a previous answer is missing, recover recorded evidence before asking. If a recorded approval and later instruction conflict, surface the conflict. New instructions can change direction but do not silently erase historical decisions.

If interrupted between editing and recording, inspect the actual diff; do not assume edits succeeded. If new evidence disproves a decision premise, link a successor, identify descendants and mark affected work unverified until reconciled. Preserve original history; never silently edit accepted ADR bodies or historical reports. If the map grows beyond the record's practical budget, split or index it according to existing project conventions and authorization; keep stable IDs and a single navigable source of coordination state.

For a normative document, show the candidate or a navigable diff, material decisions, outstanding risks and verification results as required by the acceptance policy. Obtain any outstanding material decisions and required artifact approval before publication or closure. A bounded approval does not imply consent to unrelated changes. If rejected, revise the candidate while preserving unaffected decisions. Follow the actual project lifecycle and task authorization for publication and completion.
