# Document discovery and incremental migration

These lenses are optional investigation aids, not mandatory phases or required document categories. Select by task objective, actual decision dependencies and project policy. Use existing owners; introduce new document types or governance changes only when justified and authorized.

| Lens | Questions to settle |
| --- | --- |
| Product | Purpose, audience, value, scope, principles, non-goals, external boundaries |
| Capabilities and requirements | User journeys, retained/changed/removed capabilities, functional and non-functional needs, acceptance |
| Domain | Terminology, identity, relationships, ownership, lifecycle and states |
| Contracts | Observable behavior, denial/failure, invariants, exceptions and trust boundaries |
| Architecture | Actual or proposed structure, responsibilities, interfaces, flows and dependencies; distinguish the two |
| Verification | Evidence, acceptance, coverage, compatibility, limitations and unresolved tests |
| Rationale | Effective decisions, amendments, supersession and open alternatives |
| Planning and history | Future direction, active work, historical outcomes and provenance |
| Supporting knowledge | Use, development, reference, maintenance, troubleshooting and agent context |

Where product definition is in scope, investigate actual user journeys and limitations, then distinguish intended value from historical implementation choices. Do not infer future product commitments merely from existing code. Where domain and contracts are in scope, test terminology against boundary scenarios. Where architecture is in scope, distinguish actual structure from proposals. Work across lenses when necessary to resolve dependencies.

## Migrate a coherent topic

1. Locate source material, effective amendments and relevant implementation/test evidence. Map substantive sections to their owners: keep, update, historical, duplicate, approved removal or unresolved. Record provenance and source revision where useful.
2. Resolve conflicting interpretations through the decision protocol. Keep uncertain material distinguishable from settled facts. Follow existing legacy, retention and migration policy rather than inventing an exemption or refreshing a baseline to hide changes.
3. Construct the smallest coherent owner change using actual templates and conventions. Prefer one authoritative home per fact, link related documents and preserve references, identifiers and translation obligations as applicable.
4. Review for human readability and semantic correctness: clear purpose, concrete claims, negative cases, evidence limits and no unnecessary duplication. Separate current behavior, future design, historical rationale and point-in-time evidence.
5. Inspect the diff and run applicable checks. Report commands and actual outcomes; untested behavior is not verified. Do not weaken validation to obtain a pass. Publish only according to actual authorization and document lifecycle.

## Historical material

Do not rewrite past evidence into current claims. For a mixed historical ledger, classify by purpose and preserve traceable sources; move information into the repository's appropriate owners when authorized. Keep applicable decision history intact and use the project's amendment mechanism. A release or milestone label alone does not establish successful verification or acceptance.

## Acceptance

Check relevant source coverage, approved intent, owner consistency, references, verification evidence and residual gaps against the task's agreed acceptance criteria. Report any incomplete or unverified items. The resulting baseline informs subsequent work but does not itself authorize a new task.
