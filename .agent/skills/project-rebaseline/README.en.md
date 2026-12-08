# project-rebaseline · Human-Agent Collaborative Project Rebaseline

中文：[README.md](./README.md)

A reusable skill for rebuilding shared understanding of a project. It is neither a project-specific migration plan nor an automated documentation generator. It helps maintainers and agents iteratively investigate, discuss, confirm, refactor documentation, and verify outcomes.

## Usage

Install this directory into a skill location supported by your host. When replacing an existing version with the same name, confirm the replacement scope first and preserve any actual working records. No external reference projects need to be installed.

At startup, tell the agent the goal and necessary boundaries of the task, for example:

> Use project-rebaseline to re-examine this project's product definition and feature scope. Following the existing documentation governance rules, investigate first, discuss each item with me, and record confirmed decisions in the documentation.

A task prompt may specify a historical baseline, excluded materials, allowed changes, the first topic, or acceptance criteria, all of which belong to the invocation instructions or work plan rather than the skill itself. If clear project rules or an approved plan already exist, there is no need to repeat them; if key decisions are missing, the agent should proactively verify or ask. The skill grants no additional operational permissions.

When resuming across sessions, ask the agent to "continue the existing work in project-rebaseline." The agent should restore its records first, check the actual file state, and continue with unresolved questions instead of re-asking what has already been confirmed.

## Collaboration Mechanism

The agent investigates facts on its own; questions requiring human judgment go into the decision map; once the maintainer replies, confirmed parts are applied immediately; documentation and verification results are kept in sync. The discussion order follows actual dependencies and current priorities rather than forcing a start from product definition or any fixed phase. Document approval and publication follow the project's actual rules and task authorization.

## Files

- [SKILL.md](SKILL.md): General collaboration loop, permission sources, and acceptance principles.
- [Decision Protocol](references/decision-protocol.md): Decision map, record keeping, and cross-session resumption.
- [Document Guide](references/document-guide.md): On-demand investigation dimensions and migration methods.
- [Evaluation Scenarios](references/evaluation.md): General collaboration test scenarios.
- [Design Sources](SOURCES.md): Referenced open-source approaches.

This skill contains no project profile, fixed branch or SHA, fixed documentation paths, fixed phases, prescribed lint commands, or commit policies. It reuses the project's actual governance mechanisms and only negotiates them per task when none exist. It is a set of model behavior instructions, not a host permission controller; actual host loading and model adherence still require verification.
