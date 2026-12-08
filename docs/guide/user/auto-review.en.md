---
schema: 1
id: guide-auto-review
type: guide
status: current
lang: en
date: 2026-12-08
source_sha256: 3e90f7b4d16611d2b308b2586bae1f63e9cd7237913682fa905f42c807c222ad
---

# Auto Review multi-root context

[中文](./auto-review.md) ｜ [English](./auto-review.en.md)

[中文](./auto-review.md)

## Purpose and prerequisites

When enabled, Auto Review also sees additional-root directory structure, access levels, and instruction files, bringing additional roots into the review. The capability is optional, experimental, and off by default; it only affects what the review can see and never grants sandbox write access.

## Usage

Sidebar **Plugins** → Multi-root Workspace detail page:

- enable the default-off Auto Review row in the component list; or
- turn on **Multi-root Auto Review (experimental)** in the settings card.

Both entries are equivalent and default off. A normal install never enables or selects Auto Review automatically.

## Behavior and limitations

- The integration exists only on the exact DSH releases that provide it. Outside that range, the normal install and existing features are unaffected; only the review enhancement is absent.
- Whether an additional root can be written is still decided by access level and the current session mode; the review enhancement grants no write access.
- The reviewer independently collects top-level, active-chain, target-chain, and applicable effective-cwd instruction chains; even the first operation examines them without a successful main-Agent touch and does not write the main Agent delivery state.
- After disabling, the official owner returns only if the bundle is still selected and the original configuration allows it; a profile that never selected it or had it disabled is not auto-enabled. A live Auto Session migrates Full access under official semantics, not the plugin adaptation.

## Troubleshooting

- No Auto Review switch on the detail page: the current DSH release is outside the integration's joint contract, or the detail page did not load.
- Auto Review still cannot see additional roots: confirm the roots are registered and available, and that the Auto Review row is actually enabled.
- Review results disagree with local permissions: the review only reads context; write authority is decided at each tool call.

## Related documents

- [Model context](./model-context.md): topology and instructions visible to the model.
- [Local multi-root requirements](../../requirements/local-workspace.md): FR-LOCAL-014.
- [ADR-0021](../../decisions/ADR-0021-auto-review-context-companion.md), [ADR-0040](../../decisions/ADR-0040-auto-review-multi-baseline.md).
