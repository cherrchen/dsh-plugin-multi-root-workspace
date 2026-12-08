---
schema: 1
id: note-dsh-compat-operating-rules
type: note
status: current
lang: en
date: 2026-12-08
source_sha256: ab080e4937b20f304c50303422ee571ac1288b6a7533f5c95c2e08d70dcf4a4d
---

# DSH compatibility operating rules (Agent)

[中文](./dsh-compat-operating-rules.md) ｜ [English](./dsh-compat-operating-rules.en.md)

## Applicability

Read this before changing `src/compat/`, `SUPPORTED_DSH_RELEASES`, `peerDependencies`, the upgrade lane, or any test that mounts a `multiRootCompat`-gated row. The current support matrix and per-version differences live in the [compatibility matrix](../../docs/reference/compatibility-matrix.md) and the [migration review](../../docs/reference/dsh-0.2.3-migration.md); the old `.agent/note/dsh-compat-contract.md` is historical measurement evidence, no longer the routine entry point.

## Non-obvious facts

### 1. The support matrix has one source

`SUPPORTED_DSH_RELEASES` in `src/compat/dsh-version.ts` is an exact-version array, not a semver range. These four places must agree or `pnpm compat:check` fails:

```text
src/compat/dsh-version.ts   SUPPORTED_DSH_RELEASES
package.json                peerDependencies (itemized union)
package.json                devDependencies (development pin)
node_modules                resolved versions
```

`scripts/check-dsh-compat.mjs` **reads the array as text**, not by importing it. Do not turn it into a computed expression; the check must run on a clean checkout before `lib/` exists. `SUPPORTED_SSH_RELEASES` must remain a non-empty suffix of the ordinary allowlist.

### 2. Shared singletons are peers only

Host singletons such as `cordis`, `schemastery`, `node-addon-system`, and `koffi` must not enter `dependencies`; a private copy creates a second instance (`profile-core-mixed` / `profile-core-copy`). `koffi` is an optional peer, resolved at runtime only through `src/compat/koffi.ts`'s `loadHostKoffi()` / `loadHostKoffiSync()`: `DSH_KOFFI_PATH` → the `dsh-fs-local` anchor → the host entry → the Desktop `app.asar`. There is no package-local fallback.

### 3. Gated rows and tests

`multi-root-providers`, `multi-root-registry`, `multi-root-instructions`, `multi-root-lsp`, `multi-root-workspace-files`, and `multi-root-process-fence` all inject `multiRootCompat`. Call `await mountCompat(ctx)` before mounting them in a test, or the injected service is missing and the row never starts.

`multi-root-fs` and `multi-root-sandbox` deliberately do **not** inject the gate: on a refused installation they degrade to the upstream providers. The patch already disables upstream `fs-sandbox` / `sandbox`; gating these two as well would remove `ctx.fs` / `ctx.sandbox`, take down `ctx.shell` and `permissionPresets`, and kill the profile. The correct shape is "plugin features absent, profile intact".

### 4. The sync/async shape of `confine`

Across supported releases, `ctx.sandbox.confine()` may return synchronously or return a Promise. Do not hand-write a signature or normalize everything to a Promise; go through `widenConfined()` in `src/compat/sandbox-confine.ts`, which preserves the upstream shape. Tests use `confined()` from `tests/support/confine.ts`; smoke scripts always `await ctx.sandbox.confine(...)`. Reading `.argv` off a Promise yields `undefined` and the error looks nothing like a version problem.

### 5. Version differences live only in `src/compat/`, detected structurally

Business code contains no version comparisons. Adapters probe structure (is it thenable, which name is exported, does the snapshot have `current`), never version strings. The current adapter surface includes `sandbox-confine`, `agent-instructions`, `client-session`, `llm-message`, `tool-result`, `client-icons`, `process-entrypoints`, `profile-boot`, and `shell-exec`. For a new difference, read the [upstream integration seams](../../docs/reference/upstream-integration-seams.md), then change the adapter and its tests.

Optional peers (`@deepseek-ai/dsh-agent-instructions`, `@deepseek-ai/dsh-llm`, and others) load on demand only. `src/index.ts` is the module the carrier loader row mounts, so its load-time dependency set must equal the required-package set; a static value import of an optional peer breaks a minimal composition.

### 6. `DSH_MULTI_ROOT_COMPAT=warn` belongs to the upgrade lane

It relaxes only `unsupported` (same version, not yet in the allowlist). `mixed` and `incomplete` are refused under both `enforce` and `warn`. When the gate refuses locally, run `pnpm compat:check`; do not use `warn` to keep developing. `upgrade.yml` sets it; the main CI lane does not.

### 7. The upgrade lane never expands the matrix

`upgrade.yml` probes a candidate only; it does not commit, push, or edit `SUPPORTED_DSH_RELEASES`. Green is evidence, not authorization; promotion is manual. Probe a candidate with:

```sh
node scripts/upgrade-dsh.mjs <candidate>
pnpm install --no-frozen-lockfile --config.minimumReleaseAge=0
DSH_MULTI_ROOT_COMPAT=warn pnpm verify:all
git checkout -- package.json pnpm-workspace.yaml pnpm-lock.yaml
pnpm install --frozen-lockfile
```

The last two steps revert all three files wholesale, so commit or stash local edits first. Candidate installs must pass `--config.minimumReleaseAge=0`; otherwise pnpm writes many release-age exemptions into the workspace. `compat:check` does not run in the upgrade lane because the candidate is intentionally outside the allowlist.

### 8. The journey smoke speaks two wire protocols

The scripted model endpoint in `scripts/smoke-journey.mjs` selects chat-completions or Messages by request path. Decide whether a request is an agent step by whether it offers tools, **not** by whether the body contains a title prompt; some releases send the whole session log with every request, which misclassifies every request as a title. Debug with `DSH_SMOKE_KEEP=1 pnpm smoke:journey`, then read `.dsh-smoke/journey-<pid>/model-requests.json`.

## Verification and sources

- Static gates: `pnpm compat:check`, `scripts/check-dsh-compat.mjs`, `tests/compat.spec.ts`, `tests/ssh-compat.spec.ts`, `tests/workflows.spec.ts`.
- Runtime gates: the `mountCompat` assertions in `tests/compat.spec.ts`; the on-demand loading assertions in `tests/optional-peers.spec.ts`.
- Structural adapters: the files under `src/compat/` and their tests; upgrade and CI lanes in the [build/test workflow](../../docs/development/build-test-release.md) and [verification gates](../../docs/development/verification-gates.md).
- Historical measurements: `.agent/note/dsh-compat-contract.md` records the 0.1.5 → 0.2.3 per-release observations; read it for archaeology, not as current rules.
- Decision: ADR-0009.

## Related documents

- [Compatibility matrix](../../docs/reference/compatibility-matrix.md)
- [DSH 0.2.3 migration review](../../docs/reference/dsh-0.2.3-migration.md)
- [Upstream integration seams](../../docs/reference/upstream-integration-seams.md)
- [Verification gates](../../docs/development/verification-gates.md)
- [Build, test, and release gates](../../docs/development/build-test-release.md)
