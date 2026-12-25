# Release workflow

[中文](./release-workflow.md) · [Build and test details](./plugin-development-workflow.md)

## Release model

Only phase A is active in the [release policy](../../scripts/release-policy.mjs). Only stable 0.1.x releases from main may update npm latest and create regular GitHub releases. Publishing from develop is disabled. Changing phases requires an explicit maintainer decision and a reviewed change to `activeLines`. Versions, environment variables and merges cannot switch phases. Unknown or ambiguous combinations fail closed.

## Preparation

Before tagging, update the [roadmap ledger](../plans/active/2026-09-12-multi-root-workspace.md#进度总账), supported versions and examples in all applicable READMEs. Add matching entries to [CHANGELOG.md](../../CHANGELOG.md) and [CHANGELOG.en.md](../../CHANGELOG.en.md). Follow the version and date heading immediately with change categories, putting breaking changes first. Update comparison links. These curated user-facing records ship with the package. GitHub notes list commits separately. Run all local checks below and commit the preparation.

## One-time setup

The publisher needs access to the @dsh-electron scope. npm trusts this repository and release.yml through OIDC. Keep the publish job's id-token write permission and match any environment registered with npm. The original bootstrap token was removed after v0.1.0. No long-lived npm credential is required.

## Version bump and single-tag push

For a real release only, start from a clean, synchronized main after reviewing both changelog entries.

```bash
pnpm release patch --tag
tag="v$(node -p "require('./package.json').version")"
GITHUB_REF="refs/tags/$tag" node scripts/release-channel.mjs
node scripts/release-notes.mjs "$tag"
git push --no-follow-tags origin main
git rev-parse HEAD
```

Expect main, latest and prerelease=false. Wait for main push CI and its final gate on that exact SHA before running the following command. Pushing early can exhaust the 90-minute timeout. Never push tags in bulk.

```bash
git push --no-follow-tags origin "refs/tags/$tag"
```

A higher exact version also works. Without `--tag`, commit the manifest yourself and use `git tag -a "$tag" -m "$tag"` on the final commit. For a release prepared by PR, tag the actual main commit after merge.

## Release gates and history

1. [release.yml](../../.github/workflows/release.yml) restores the annotated object on a v* push and checks its internal name, direct target, event SHA, HEAD and package version. The read-only job derives the branch from policy. The [CI verifier](../../scripts/verify-release-ci.mjs) requires a successful ci.yml push on that branch and SHA with exactly one successful gate from the same run and attempt. It rechecks the run. PR and manual runs cannot qualify.
2. The publish job checks out the verified SHA, revalidates policy and generates notes before publication. From full history it selects the highest lower version on the same line whose annotated tag has a matching internal name and points directly to a strict ancestor. Only v0.1.0 explicitly starts at the beginning of history. A missing required baseline blocks publication. Notes group conventional commits and link to the comparison.
3. Frozen install, build, licenses:check, packing and check-pack precede OIDC publishing with provenance and an explicit dist-tag. GitHub verifies the tag and attaches the tarball. Check [npm latest](https://www.npmjs.com/package/@dsh-electron/dsh-plugin-multi-root-workspace), GitHub notes and assets. Restrict tag creation and movement since older commits carry older workflows.

## Prereleases

- **Phase B / RE-2, pending**. After Stage 6 acceptance, review a temporary develop rule for 0.2.x-beta.N, npm beta and GitHub prereleases with latest=false. Define first version, approved ancestor, patch and N ordering, and initial cross-line bump. Require develop push CI with equivalent gates. Check both workflows, tag protections and OIDC identity. Test isolation and unchanged latest. Main retains phase A.
- **Phase C / Stable Promotion, pending**. After formal Beta acceptance, merge through a PR to main and separately approve replacing activeLines. Only stable 0.2.x from main updates latest. Set the first release's baseline to the last published 0.1.x stable tag and verify ancestry. Curate both changelogs across the full stable-to-stable comparison, checking all user-visible Beta changes even after squash merges. Preserve old entries and tags. Decide legacy maintenance separately.

## Verification

Run `pnpm compat:check`, `pnpm docs:check`, `pnpm registry:probe --required`, `pnpm verify:all` and `pnpm test:panel-browser`. For an offline rehearsal run `pnpm exec vitest run tests/release-policy.spec.ts tests/workflows.spec.ts`. Temporary Git repositories and simulated Actions responses do not exercise live OIDC or remote publication.
