---
schema: 1
id: index-docs-plans
type: index
status: current
lang: en
date: 2026-12-20
source_sha256: e26c2393efaf390443933cf9bc32e753462aacb19f84ca249331c379fe850ea4
---

# Plans

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds task-level implementation plans and historical evidence: goal, baseline, dependencies, acceptance, risks, and closeout. A plan describes how one task is executed and how far it got; it does not own current product commitments or stable behavior contracts. Current direction and milestones live in the [roadmap](../roadmap/current.md).

`active/` holds plans not yet closed out; `completed/` holds finished plans. Four closed legacy plan bodies remain under `active/` as historical ledgers because of schema and inbound-link constraints; they are not executable tasks, and completion is owned by the [plan closure report](../reports/2026-12-08-plan-closure-batch.md). Historical plan bodies stay as written and are not rewritten as code evolves. Conclusions that still hold move into requirements, architecture, or contracts, leaving execution and evidence here. Accepted ADRs and frozen specifications link directly to Stage 5D and 5E plans. These closed records retain their original paths and directory status. See `acceptance` and `closure_report` for sign-off.

## Document index

[Stage 5F accepted and closed](../reports/2026-12-14-stage-5f-closeout.md). Stage 6 is in progress. S6-0 through S6-5 are closed. See the [S6-5 closure report](../reports/2026-12-21-stage-6-features-remote-closure.md). S6-6 development is authorized; see the [S6-6 distribution and certification implementation plan](./active/2026-12-21-stage-6-distribution-certification-plan.md).

- [Stage 5F full verification and acceptance design master plan](./active/2026-12-14-stage-5f-design.md)
- [Stage 5F acceptance model, case identity and evidence contract](./active/2026-12-14-stage-5f-acceptance-model.md)
- [Stage 5F trace matrix: deltas / invariants / engineering invariants / execution entries / obligations](./active/2026-12-14-stage-5f-trace.md) · [requirements and acceptance criteria](./active/2026-12-14-stage-5f-trace-requirements.md)
- [Stage 5F-B core and security acceptance specification](./active/2026-12-14-stage-5f-core-security-acceptance.md)
- [Stage 5F-C feature regression acceptance specification](./active/2026-12-14-stage-5f-feature-regression-acceptance.md)
- [Stage 5F-D host and platform certification matrix](./active/2026-12-14-stage-5f-host-platform-matrix.md)
- [Stage 5F-E engineering and artifact quality gate specification](./active/2026-12-14-stage-5f-engineering-gates.md)
- [Stage 6 implementation and runtime evidence plan (5F-F)](./active/2026-12-14-stage-6-implementation-plan.md) · [Delta Register](./active/2026-12-14-stage-6-implementation-plan.md#delta-register)

active:

- [S6-6 distribution and certification implementation plan](./active/2026-12-21-stage-6-distribution-certification-plan.md)
- [Development path: Multi-root Workspace (historical progress ledger)](./active/2026-09-12-multi-root-workspace.md)
- [Shared Registry across hosts: implementation and evolution](./active/2026-10-30-shared-registry-authority.md)
- [Issue #32 multi-environment implementation and verification](./active/2026-11-06-multi-environment-gates.md)

Closed and accepted · [Stage 5E acceptance, frozen specifications and Stage 5F entry baseline](../reports/2026-12-14-stage-5e-freeze.md)

- [Stage 5E phased scope and execution dependencies](./active/2026-12-13-stage-5e-scope.md)
- [Stage 5E design and decision map](./active/2026-12-12-stage-5e-design.md) · [Traceability](./active/2026-12-12-stage-5e-trace.md) · [Obligations](./active/2026-12-12-stage-5e-obligations.md)

Accepted (retained under `active/` as 5E input and provenance; completion is recorded by the [Stage 5D acceptance report](../reports/2026-12-12-stage-5d-acceptance.md)):

- [Stage 5D: architecture decision closure and contract delta](./active/2026-12-12-stage-5d-architecture-decision-closure.md)
- [Stage 5D contract delta register](./active/2026-12-12-stage-5d-contract-delta-register.md)
- [Stage 5D contract delta specifications (execution)](./active/2026-12-12-stage-5d-contract-delta-specifications.md)
- [Stage 5D contract delta specifications (system)](./active/2026-12-12-stage-5d-contract-delta-specifications-system.md)
- [Stage 5D open decision register](./active/2026-12-12-stage-5d-open-decision-register.md)
- [Stage 5D verification obligation register](./active/2026-12-12-stage-5d-verification-obligation-register.md)

Historical ledgers (closed; retained under `active/` as provenance; completion is recorded by the [plan closure report](../reports/2026-12-08-plan-closure-batch.md)):

- [Windows SSH initiator stage delivery report](./active/2026-11-25-windows-ssh-initiator-report.md)
- [Windows Host SSH initiator: OpenSSH and WSL](./active/2026-11-25-windows-ssh-initiator.md)
- [SSH remote Files browsing parity](./active/2026-11-28-remote-file-browsing-parity.md)
- [Windows Personal Store bootstrap and compatibility report](./active/2026-12-06-windows-personal-store-bootstrap-report.md)
- [Windows Personal Store bootstrap and compatibility](./active/2026-12-06-windows-personal-store-bootstrap.md)
- [Windows WSL direct onboarding](./active/2026-12-06-windows-wsl-direct-init.md)

A body's top status may predate the closure record; current lifecycle is owned only by this page and the closure report, while the body stays as written for provenance.

completed:

- [Stage 6 S6-2 Authority and storage implementation plan](./completed/2026-12-16-stage-6-authority-storage-plan.md)
- [S6-3 execution adapter implementation plan](./completed/2026-12-19-stage-6-execution-adapter-plan.md)
- [S6-4 lifecycle and composition plan](./completed/2026-12-19-stage-6-lifecycle-plan.md)
- [S6-5 features and remote implementation plan](./completed/2026-12-20-stage-6-features-remote-plan.md)
- [Rebaseline closure and legacy cleanup (Stage 4.5)](./completed/2026-12-08-rebaseline-closure-and-legacy-cleanup.md)
- [AGENTS.md rebaseline and ADR schema governance](./completed/2026-12-08-agents-adr-governance-consolidation.md)
- [Documentation rebaseline external audit: scope and execution plan](./completed/2026-12-08-documentation-rebaseline-external-audit.md)
- [Verification rebaseline (project-rebaseline)](./completed/2026-12-08-verification-rebaseline.md)
- [Technical reference rebaseline (project-rebaseline)](./completed/2026-12-08-technical-reference-rebaseline.md)
- [Documentation rebaseline (project-rebaseline)](./completed/2026-12-08-documentation-rebaseline.md)
- [Domain and contract rebaseline (project-rebaseline)](./completed/2026-12-08-domain-contract-rebaseline.md)
- [M1: bundle composition and empty-root passthrough](./completed/2026-09-12-m1-composition-and-passthrough.md)
- [M2: additional-root data source and multi-root provider](./completed/2026-09-12-m2-additional-roots-and-dialect-grants.md)
- [M3: root registry, command, and Workspace Folders UI](./completed/2026-09-12-m3-root-registry-command-and-ui.md)
- [DSH compatibility code contract](./completed/2026-09-15-dsh-compat-contract.md)
- [M4: cross-process Registry authority lease](./completed/2026-09-15-m4-registry-authority-lease.md)
- [Panel RPC: primary root derived from the host session](./completed/2026-09-15-panel-session-derived-authority.md)
- [v0.1.1 review rework](./completed/2026-09-15-v0.1.1-review-rework.md)
- [B4–B8: phase-two P2 hardening](./completed/2026-10-11-b4-b8-p2.md)
- [Files header root browsing](./completed/2026-10-12-files-header-root-browsing.md)
- [B9: three-state access and cross-SandboxMode consistency](./completed/2026-10-13-b9-root-access-and-sandbox-modes.md)
- [Branch security review and hardlink isolation](./completed/2026-10-16-branch-security-review-and-hardlink-isolation.md)
- [Auto Review multi-root context adaptation](./completed/2026-10-18-auto-review-context-adaptation.md)
- [Auto Review into the main package](./completed/2026-10-20-auto-review-in-package-review.md)
- [Multi-root Skills implementation](./completed/2026-10-23-multi-root-skills.md)
- [F4: Registry background recovery and diagnostics](./completed/2026-10-31-f4-background-recovery.md)
- [OPS experimental conservative fallback](./completed/2026-11-01-ops-compatibility-adaptation.md)
- [Root authorization security fixes](./completed/2026-11-05-root-authorization-security-fixes.md)
- [Workspace Folders hero entry](./completed/2026-11-08-workspace-folders-hero-entry.md)
- [Workspace menu entry and dialog reuse](./completed/2026-11-08-workspace-menu-folders-dialog.md)
- [Worktree-aware root suggestions](./completed/2026-11-09-worktree-aware-root-suggestions.md)
- [SSH remote management panel extraction](./completed/2026-11-13-ssh-management-dialog.md)
- [Additional-root Files tree parity](./completed/2026-11-14-additional-root-files-parity.md)
- [Auto Review multi-baseline adaptation](./completed/2026-11-14-auto-review-multi-baseline.md)
- [Additional-root Files code review fixes](./completed/2026-11-14-files-parity-review-fixes.md)
- [Hero entry adaptive width](./completed/2026-11-14-hero-entry-adaptive-width.md)
- [Additional-root search reload refresh](./completed/2026-11-14-search-reload-refresh.md)
- [Files page third-party takeover notice](./completed/2026-11-15-files-page-takeover-notice.md)
- [Workspace toast placement and implementation](./completed/2026-11-15-workspace-toast-implementation.md)
- [Workspace toast placement](./completed/2026-11-15-workspace-toast-placement.md)
- [Worktree dialog visual redesign](./completed/2026-11-15-worktree-dialog-redesign.md)
- [Worktree review fixes](./completed/2026-11-15-worktree-review-fixes.md)
- [Worktree toast close control](./completed/2026-11-15-worktree-toast-close.md)
- [Additional-root preview navigator search](./completed/2026-11-16-additional-root-preview-navigator-search.md)
- [Sidebar footer entry geometry and coexistence](./completed/2026-11-16-sidebar-footer-row-alignment-and-coexistence.md)
- [Worktree cleanup UX convergence](./completed/2026-11-16-worktree-cleanup-panel-ux.md)
- [Files header RootSwitcher narrow-width layout](./completed/2026-11-17-files-rootswitch-narrow-width.md)
- [SSH add-connection two-step refactor](./completed/2026-11-19-ssh-add-connection-two-step.md)
- [SSH environment and Workspace Root binding split](./completed/2026-11-20-ssh-environments-and-workspace-bindings.md)
- [remote_copy streaming byte budget](./completed/2026-11-22-remote-copy-stream-budget.md)
- [Personal SSH tool hardening](./completed/2026-11-23-remote-tool-hardening.md)
- [Provider file tree and remote root browsing](./completed/2026-11-24-provider-remote-file-tree.md)
- [Provider-dispatched remote file preview](./completed/2026-11-27-provider-remote-file-preview.md)

## Maintenance

- New plans use `.agent/templates/plan.md`; status matches the directory, and a completed plan carries `acceptance` and `closure_report`.
- Current facts migrate into requirements, architecture, or contracts at closeout; historical plan bodies stay as written.
- Current milestones and release state live in the [roadmap](../roadmap/current.md); per-version evidence may still link the historical progress ledger.
- Run `pnpm docs:check` after changes.
