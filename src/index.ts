/**
 * Barrel for the multi-root workspace bundle's host half.
 *
 * The shipped patch is the cold Native default: `cordis.patch.yml` inserts
 * exactly three rows — `/compat`, the bare package name below, and a disabled
 * required `/auto-review` — and disables nothing upstream, so an ordinary
 * install keeps the host's `ctx.fs`/`ctx.sandbox` providers and mounts no
 * Registry, scope, or remote tooling. The widened-authority entries
 * (`./fs`, `./sandbox`, `./scope`, `./registry`, `./command`, …) remain
 * exported, but mounting them is a NON-DEFAULT historical composition kept
 * only as an isolated test fixture (`tests/support/legacy-composition.patch.yml`);
 * there is no automatic migration, and the rows are not retired. The patch
 * still inserts a row with
 * THIS specifier (the bare package name) because the web client-module scan
 * reads a package's `dsh.client` declaration solely from a loader row mounted
 * at its package root — subpath rows are never client rows — so without that
 * row the browser is never served `lib/client.js` and the sidebar footer
 * action never registers. Besides re-exporting the public surface, this row's
 * `apply` registers the read-only `workspace-folders-status` command; it
 * reports diagnostic status words only and carries no authorization.
 *
 * The two facts worth remembering about this surface: a registration carries the
 * canonical directory it was GRANTED for (`recordedPath`), the panel channel
 * has one declared response shape per endpoint (`PanelResponseMap`), and the
 * panel primary root is derived from a live host session — never named by the
 * browser.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerInstallationStatus } from './production/installation-status.ts'

export { DshCompatUnsupportedError, MultiRootCompatService, assertSupportedInstallation } from './compat.ts'
export {
  classifyInstallation,
  compatEnforcement,
  CORE_PACKAGES,
  HOST_SERVICE_PACKAGES,
  OPTIONAL_CORE_PACKAGES,
  readInstalledVersion,
  REQUIRED_CORE_PACKAGES,
  RUNNER_ANCHORED_PACKAGES,
  RUNTIME_OPTIONAL_PACKAGES,
  SUPPORTED_DSH_RELEASES,
} from './compat/dsh-version.ts'
export type {
  CompatEnforcement,
  CompatReport,
  CompatVerdict,
  InspectedPackage,
  SupportedDshRelease,
  VersionReader,
} from './compat/dsh-version.ts'
export { instructionsApi, renderInstructions } from './compat/agent-instructions.ts'
export type { InstructionsApi, RenderedInstructions } from './compat/agent-instructions.ts'
export { AGENT_PTY_MARKER, agentPtyMarkerVerdict, assertAgentPtyMarker, PtyMarkerContractError } from './compat/pty-marker.ts'
export type { AgentPtyMarkerIo, AgentPtyMarkerVerdict } from './compat/pty-marker.ts'
export { createInstructionMessage } from './compat/llm-message.ts'
export type { InstructionMessageInput } from './compat/llm-message.ts'
export { widenConfined } from './compat/sandbox-confine.ts'
export type { ConfineCall, UpstreamConfined } from './compat/sandbox-confine.ts'
export { composeInstructionMessage, DEFAULT_MAX_BYTES, PLUGIN_SOURCE } from './instructions.ts'
export type { Config as InstructionsConfig } from './instructions.ts'
export { MultiRootProviders, brandMultiRootProvider, isMultiRootProvider, MULTI_ROOT_PROVIDER_BRAND } from './providers.ts'
export type { ProviderKind } from './providers.ts'
export { MultiRootFileSystem } from './fs.ts'
export type { Config as FileSystemConfig } from './fs.ts'
export { MultiRootSandboxProvider } from './sandbox.ts'
export type { Config as SandboxConfig } from './sandbox.ts'
export { MultiRootScopeService, sanitizeAdditionalRoots, renderWorkspaceRootsContext } from './scope.ts'
export type { AdditionalWorkspaceRoot, FilesystemScope } from './scope.ts'
export { MultiRootRegistry, DOMAIN_NAME, MAX_ALIAS_LENGTH, REGISTRY_CONTENDED_MESSAGE, multiRootDomainSpec } from './registry.ts'
export { DEFAULT_MAX_ADDITIONAL_ROOTS, MAX_ADDITIONAL_ROOTS_CEILING } from './registry.ts'
export type { AddRootInput, Config as RegistryConfig, PersistedPrimaryRoot, RegistryAuthorityState } from './registry.ts'
export { RegistryAuthorityLease, RegistryLeaseContendedError } from './registry-lease.ts'
export {
  availableRoots,
  canonicalRoot,
  classifyStoredRoots,
  expandRootInput,
  indexedStatuses,
  isCanonicallyUnder,
  additionalRootId,
  removeStatusAt,
  resolveRootRef,
  RootValidationError,
  validateRootCandidate,
} from './roots.ts'
export type {
  AdditionalRootId,
  RegisteredRoot,
  RootRef,
  RootState,
  RootStatus,
  RootValidationCode,
} from './roots.ts'
export { COMMAND_NAME, parseFoldersCommand, renderRootsReport, resolvePanelPrimaryRoot, revealArgv } from './command.ts'
export type { FoldersCommand } from './command.ts'
export { PANEL_CHANNEL, PANEL_ENDPOINTS, parsePanelCall, parseRevealedView, parseRootsView, parseSearchView } from './contract.ts'
export type {
  PanelCall,
  PanelEndpoint,
  PanelFailure,
  PanelRequest,
  PanelResponseMap,
  RevealedView,
  RootView,
  RootsView,
  SearchMatchView,
  SearchView,
} from './contract.ts'
export { searchAdditionalRoot } from './files-search.ts'

/**
 * Carrier plugin face for the bare-package-name loader row (see the module
 * doc). It registers only the read-only `workspace-folders-status` command —
 * a diagnostic that reports a fixed status word and carries no authorization,
 * performs no patch switch, and changes no protection. Every other host
 * responsibility is owned by a subpath entry, and this row exists primarily
 * so the web client-module scan can locate the package root and read its
 * `dsh.client` declaration.
 */
export const inject: string[] = []

export function apply(ctx?: Context): void {
  if (ctx) registerInstallationStatus(ctx)
}
