/**
 * Browser-safe wire shapes for the panel's remote-environment section.
 *
 * The remote experiment is a separate contract on purpose: these endpoints do
 * NOT extend `PanelEndpoint`/`PanelResponseMap` (the roots contract), because a
 * host that predates the experiment must answer "remote unavailable" instead of
 * a malformed roots view, and the panel client for roots must never decode one
 * as the other. Every request still carries `sessionId`: the host derives the
 * primary root from a live session and accepts no client-named path.
 *
 * Listing is a pure read of the control plane's state, the deployment manifest
 * and the registered grants — it never opens a connection. Only an explicit
 * `add` verifies an endpoint (and therefore connects), exactly like the
 * registry's own `addRemote`.
 */
import { z } from 'zod'
import { REMOTE_FILE_DOWNLOAD_TRANSPORT, REMOTE_FILE_PREVIEW_TRANSPORT, REMOTE_FILES_SEARCH_TRANSPORT } from './files-contract.ts'
import { sshDependencyViewSchema, type SshDependencyView } from './ssh-diagnostics.ts'

/** The endpoints this module owns. */
export const REMOTE_ENDPOINTS = ['remotes', 'addRemote', 'removeRemote'] as const
export type RemoteEndpoint = typeof REMOTE_ENDPOINTS[number]

const remoteRequestSchema = z.object({
  sessionId: z.string().min(1),
  environmentId: z.string().min(1).optional(),
  rootId: z.string().min(1).optional(),
}).strict()

/** One manifest action, spelled as the deployment declares it. */
export type RemoteAction = 'read' | 'write' | 'exec'

/** One declared copy pairing. */
export interface RemoteTransferView {
  readonly direction: 'import' | 'export'
  readonly environmentId: string
  readonly rootId: string
}

/**
 * What this endpoint can do RIGHT NOW, after the session mode and the tool caps
 * are applied. `receive`/`send` are the copy directions: receiving writes the
 * remote root, sending reads it; a send whose only peers are local survives a
 * read-only session, every other direction does not.
 */
export interface RemoteCapabilitiesView {
  readonly read: boolean
  readonly write: boolean
  readonly exec: boolean
  readonly receive: boolean
  readonly send: boolean
}

/** One deployment entry with its registration state and effective capabilities. */
export interface RemoteEndpointView {
  readonly environmentId: string
  readonly rootId: string
  /** The deployment path this binding was granted for. */
  readonly path: string
  readonly platform: string
  readonly displayName?: string | undefined
  /**
   * SSH URI authority: `ssh://user@host:port` in personal mode and
   * `ssh://user@host` for deployment manifests. Absent when no target is known.
   */
  readonly target?: string | undefined
  readonly state: 'unregistered' | 'registered' | 'withheld' | 'revoked'
  readonly actions: readonly RemoteAction[]
  readonly transfers: readonly RemoteTransferView[]
  readonly capabilities: RemoteCapabilitiesView
  /**
   * Opaque `remoteFiles.list` authorization (ADR-0052 P3): present only while
   * the endpoint is registered, path-verified, opted in, and the listing
   * service is mounted. Hash of the grant's live identity — it carries no
   * path, digest, or secret the client could reuse elsewhere.
   */
  readonly browseAuthorization?: string | undefined
  /**
   * Preview discovery hint (ADR-0053 P3): present only while
   * `browseAuthorization` is live AND the host service/transport/version gate
   * has passed. An unknown or absent value drops only preview — never listing.
   */
  readonly preview?: typeof REMOTE_FILE_PREVIEW_TRANSPORT | undefined
  /**
   * Search discovery hint (ADR-0054 P5): present only while
   * `browseAuthorization` is live AND the binding opted in to
   * `fileSearch` and the host service/transport/version gate has passed.
   * An unknown or absent value drops only search — never listing or preview.
   */
  readonly search?: typeof REMOTE_FILES_SEARCH_TRANSPORT | undefined
  /**
   * Download discovery hint (ADR-0054 P4): present only while
   * `browseAuthorization` is live AND the binding opted in to `fileDownload`
   * and the host service/transport/version gate has passed. An unknown or
   * absent value drops only download — never listing, preview or search.
   */
  readonly download?: typeof REMOTE_FILE_DOWNLOAD_TRANSPORT | undefined
  /** Why the endpoint is not usable; a code the panel localizes. */
  readonly reason?: string | undefined
}

/** The panel's whole remote section, returned by every remote endpoint. */
export interface RemotesView {
  readonly primaryRoot: string
  readonly mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  /** The live credential custody mode (ADR-0049); absent on pre-ADR-0049 hosts. */
  readonly custodyMode?: 'personal' | 'team' | 'hardened' | undefined
  /** The control plane's live state; only `ready` admits remote work. */
  readonly status: { readonly state: string; readonly reason?: string | undefined; readonly code?: string | undefined; readonly diagnostic?: string | undefined }
  readonly dependencies?: SshDependencyView | undefined
  readonly endpoints: readonly RemoteEndpointView[]
}

const transferViewSchema = z.object({
  direction: z.enum(['import', 'export']),
  environmentId: z.string(),
  rootId: z.string(),
})

const endpointViewSchema = z.object({
  environmentId: z.string(),
  rootId: z.string(),
  path: z.string(),
  platform: z.string(),
  displayName: z.string().optional(),
  target: z.string().optional(),
  state: z.enum(['unregistered', 'registered', 'withheld', 'revoked']),
  actions: z.array(z.enum(['read', 'write', 'exec'])),
  transfers: z.array(transferViewSchema),
  capabilities: z.object({
    read: z.boolean(), write: z.boolean(), exec: z.boolean(), receive: z.boolean(), send: z.boolean(),
  }),
  browseAuthorization: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  // An unrecognized preview value degrades to "absent" instead of failing the
  // whole endpoint view — the hint is advisory, listing must survive.
  preview: z.preprocess(v => v === REMOTE_FILE_PREVIEW_TRANSPORT ? v : undefined, z.literal(REMOTE_FILE_PREVIEW_TRANSPORT).optional()),
  search: z.preprocess(v => v === REMOTE_FILES_SEARCH_TRANSPORT ? v : undefined, z.literal(REMOTE_FILES_SEARCH_TRANSPORT).optional()),
  download: z.preprocess(v => v === REMOTE_FILE_DOWNLOAD_TRANSPORT ? v : undefined, z.literal(REMOTE_FILE_DOWNLOAD_TRANSPORT).optional()),
  reason: z.string().optional(),
})

const remotesViewSchema = z.object({
  primaryRoot: z.string(),
  mode: z.enum(['read-only', 'workspace-write', 'danger-full-access']),
  // The custody mode is optional metadata: a host that predates ADR-0049
  // omits it, and a newer host may send a mode this client does not know. One
  // unreadable optional field must not invalidate the whole remote section —
  // treat it as absent and keep the endpoints/list rendering.
  custodyMode: z.preprocess(
    value => value === 'personal' || value === 'team' || value === 'hardened' ? value : undefined,
    z.enum(['personal', 'team', 'hardened']).optional(),
  ),
  status: z.object({ state: z.string(), reason: z.string().optional(), code: z.string().optional(), diagnostic: z.string().optional() }),
  endpoints: z.array(endpointViewSchema),
  dependencies: sshDependencyViewSchema.optional(),
  // An unavailable remote plane reports its reason on `status.reason`; a
  // separate top-level field would render the same string twice.
})

/** One parse result, mirroring the roots contract's vocabulary. */
export type RemoteParsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }

/**
 * Validate a remote request body.
 * @param payload - the raw channel payload.
 * @returns the request, or the reason it is not one.
 */
export function parseRemoteRequest(payload: unknown): RemoteParsed<{ sessionId: string; environmentId?: string; rootId?: string }> {
  const parsed = remoteRequestSchema.safeParse(payload ?? {})
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, message: `the remote request is invalid: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim() }
  }
  return {
    ok: true,
    value: {
      sessionId: parsed.data.sessionId,
      ...(parsed.data.environmentId === undefined ? {} : { environmentId: parsed.data.environmentId }),
      ...(parsed.data.rootId === undefined ? {} : { rootId: parsed.data.rootId }),
    },
  }
}

/**
 * Validate a `RemotesView` when it arrives.
 * @param value - the raw endpoint value.
 * @returns the view, or the reason it is not one.
 */
export function parseRemotesView(value: unknown): RemoteParsed<RemotesView> {
  const parsed = remotesViewSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, message: `the answer is not a remotes view: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim() }
  }
  return { ok: true, value: parsed.data }
}
