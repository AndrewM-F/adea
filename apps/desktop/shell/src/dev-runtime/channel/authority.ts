// The M10 channel authority (#33): the sole gate in front of the shell's
// privileged command surface. It mints the per-launch bootstrap capability,
// runs `dev.runtime.handshake.v1`, authenticates every request and frame
// (HMAC over the canonical proof inputs shared with `packages/types`),
// atomically consumes nonces, verifies expiry and clock skew, derives the
// required capability set from the operation registry, and issues/consumes
// single-use stream grants for the full-duplex channel. Audit records and
// counters are secret-free by construction.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

import {
  decodeAuthorizedDevFrame,
  decodeDevChannelHandshakeRequest,
  decodeDevCommand,
  decodeDevStreamAttach,
  devCommandProofMessage,
  devOperationDefinitions,
  devStreamAttachProofMessage,
  type CapabilitySnapshot,
  type DevChannelHandshakeReply,
  type DevCapability,
  type DevCommand,
  type DevError,
  type DevErrorCode,
  type DevOperation,
  type DevReply,
  type DevStreamAttach,
  type DevStreamGrant,
  type DevStreamProtocol,
  type Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { createChannelProofVerifier } from '@adea-ai/app-framework/channel-proof'
import { matchesLoopbackOrigin, type LoopbackPolicy } from '@adea-ai/app-framework/loopback-policy'

import { DevShapeError } from '../../../../../../packages/types/src/dev-runtime-validation-internal'
import { ChannelRejection } from './rejection'
import { MAX_APP_WINDOWS } from '../../app-windows'

export const LEGACY_INVOKE_PROOF_CONTEXT = 'adea-invoke-v1'
/** Separates a window's renewal proof from every proof a channel credential can make. */
export const RENEW_PROOF_CONTEXT = 'adea-window-renew-v1'

/**
 * The trusted internal-caller marker for `dispatchLocal` (the in-process
 * dispatch seam). The authority is the sole gate in front of the shell's
 * privileged command surface, and this symbol is the only key that opens the
 * in-process lane: `dispatchLocal` fails closed without the exact marker, so
 * the seam cannot be reached accidentally and no renderer-reachable path can
 * mint one (the symbol lives in shell-internal module scope, never crosses a
 * transport, and is not part of any bridge contract).
 *
 * Trust argument — what an internal caller satisfies STRUCTURALLY, because it
 * authors the envelope itself and holds no client-supplied bytes:
 * - Trusted origin: the caller runs inside the shell process (the same trust
 *   boundary the socket path proves with the loopback origin checks).
 * - Channel credential and identity proof: there is no channel; the envelope
 *   is authored by shell code that already holds the provider-side trust, so
 *   there is no secret to verify and no identity to bind.
 * - Replay: the envelope is minted fresh per dispatch inside the trust
 *   boundary and never serialized onto a transport, so no captured bytes can
 *   be replayed; a stale envelope is still bounded by the freshness window.
 * What it does NOT satisfy structurally — and therefore what `dispatchLocal`
 * still runs exactly as the socket path does: scope admission
 * (`authorizeCommand`), capability derivation against the registry, the
 * freshness/expiry window, resource binding and the generation fence (provider
 * re-proofs), and registered-provider invocation.
 */
export const INTERNAL_DISPATCH_MARKER: unique symbol = Symbol('adea.dev-runtime.internal-dispatch')
export type InternalDispatchMarker = typeof INTERNAL_DISPATCH_MARKER

const COMMAND_EXPIRY_MS = 60_000
const CLOCK_SKEW_MS = 30_000
const CHANNEL_LIFETIME_MS = 12 * 60 * 60_000
export const MAX_CONTROL_BYTES = 256 * 1024
const RENEWAL_BOOTSTRAP_MS = 60_000
const NONCE_RETENTION_MS = 30_000
const MAX_NONCES_PER_KEY = 4096
/** The main window's page loads, plus one live channel per pop-out window (app-windows.ts). */
const MAX_ACTIVE_CHANNELS = 4 + MAX_APP_WINDOWS
const MAX_AUDIT_RECORDS = 512

export { ChannelRejection }

export type ChannelIdentity = Readonly<{ channelId: string; clientCredentialId: string }>

/** One registration of a stream protocol; only it can retire itself. */
export type StreamProviderRegistration = symbol

export type DevCommandHandler = (
  command: DevCommand,
  /** The authenticated channel of the caller; stream-grant replies bind to it. */
  identity?: ChannelIdentity
) => unknown | Promise<unknown>

export type ChannelAuditRecord = Readonly<{
  at: string
  kind:
    | 'handshake_accepted'
    | 'handshake_refused'
    | 'command_accepted'
    | 'command_refused'
    | 'stream_granted'
    | 'stream_attach_accepted'
    | 'stream_attach_refused'
  channelId?: string
  clientCredentialId?: string
  operation?: string
  resource?: string
  errorCode?: DevErrorCode
}>

export type ChannelRejectionCounters = Readonly<{
  originRefused: number
  handshakeRefused: number
  channelUnauthenticated: number
  tokenExpired: number
  replayRejected: number
  identityMismatch: number
  capabilityDenied: number
  commandsAccepted: number
  commandsRefused: number
}>

type ChannelCredential = {
  clientCredentialId: string
  secret: Buffer
  expiresAt: number
}

/**
 * One page load of a window. Its credential lasts CHANNEL_LIFETIME_MS and is never extended: a page
 * open for longer gets a new one under the same channel id, so its streams and event subscriptions
 * stay its own. The record goes when the window loads again, closes, or every channel is revoked.
 */
type ChannelRecord = {
  credential: ChannelCredential
  /** The credential before a renewal; requests already signed with it work until its own expiry. */
  previous?: ChannelCredential
  /** Proves the page itself when it renews. Works for nothing else and never leaves the bridge. */
  windowSecret: Buffer
  /** The single-use bootstrap of a renewal under way. */
  renewal?: { value: string; expiresAt: number }
  generation: number
  createdAt: number
  /**
   * Outstanding single-use event-stream tokens by token value. A page subscribes to several events
   * at once, so each mint needs its own slot: one shared slot let every later mint overwrite the
   * earlier ones, and those subscriptions were refused (401) and never delivered anything.
   */
  eventsTokens?: Map<string, { event: string; expiresAt: number }>
  /** The pop-out window whose page opened it (app-windows.ts); absent for the main window. */
  windowId?: string
}

type GrantRecord = {
  grant: DevStreamGrant
  expiresAt: number
  consumed: boolean
}

export type StreamGrantRequest = {
  identity: ChannelIdentity
  protocol: DevStreamProtocol
  scope: Scope
  resource: { kind: string; id: string; generation: number }
  direction: 'read' | 'write'
  fromSequence?: string
  maxFrameBytes?: number
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function hmac(secret: Buffer, message: string): Buffer {
  return createHmac('sha256', secret).update(message, 'utf8').digest()
}

function constantTimeEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right)
}

function constantTimeEqualString(left: string, right: string): boolean {
  return constantTimeEqual(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

/**
 * The page's bridge sends a body field that holds bytes (`dev.files.write` content) as
 * `{ type: 'Uint8Array', base64url }`, since JSON has no bytes. They are bytes again before the
 * frame is decoded and its proof checked; any other value is left for the decoder to judge.
 */
function reviveCommandBytes(raw: unknown): void {
  const body = (raw as { command?: { body?: unknown } } | null)?.command?.body
  if (typeof body !== 'object' || body === null) return
  const fields = body as Record<string, unknown>
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== 'object' || value === null) continue
    const { type, base64url } = value as { type?: unknown; base64url?: unknown }
    if (type !== 'Uint8Array' || typeof base64url !== 'string') continue
    if (Object.keys(value).length !== 2 || !/^[A-Za-z0-9_-]*$/.test(base64url)) continue
    fields[key] = new Uint8Array(Buffer.from(base64url, 'base64url'))
  }
}

function decodeRequestId(raw: unknown): string {
  try {
    const command = (raw as { command?: { requestId?: string } }).command
    return typeof command?.requestId === 'string' ? command.requestId : ''
  } catch {
    return ''
  }
}

function decodeOperation(raw: unknown): string | undefined {
  try {
    const operation = (raw as { command?: { operation?: string } }).command?.operation
    return typeof operation === 'string' ? operation : undefined
  } catch {
    return undefined
  }
}

function decodeChannelId(raw: unknown): string | undefined {
  try {
    const channelId = (raw as { channelId?: string }).channelId
    return typeof channelId === 'string' ? channelId : undefined
  } catch {
    return undefined
  }
}

function decodeCredentialId(raw: unknown): string | undefined {
  try {
    const id = (raw as { clientCredentialId?: string }).clientCredentialId
    return typeof id === 'string' ? id : undefined
  } catch {
    return undefined
  }
}

/** Safe accessors for the in-process lane, where the argument is the command
 *  itself (not the frame wrapper) and may be malformed at runtime. */
function localRequestId(command: unknown): string {
  try {
    const id = (command as { requestId?: unknown } | undefined)?.requestId
    return typeof id === 'string' ? id : ''
  } catch {
    return ''
  }
}

function localOperation(command: unknown): DevOperation | undefined {
  try {
    const operation = (command as { operation?: unknown } | undefined)?.operation
    return typeof operation === 'string' ? (operation as DevOperation) : undefined
  } catch {
    return undefined
  }
}

function localResourceLabel(command: unknown): string | undefined {
  try {
    const resource = (
      command as { resource?: { kind?: unknown; id?: unknown; generation?: unknown } } | undefined
    )?.resource
    if (!resource || typeof resource !== 'object') return undefined
    return `${String(resource.kind)}:${String(resource.id)}:${String(resource.generation)}`
  } catch {
    return undefined
  }
}

export function createChannelAuthority(options?: {
  /** Injected wall clock in epoch milliseconds (host tests use a fixed one). */
  now?: () => number
  shellHost: string
  shellOrigin: string
  /** Authoritative account/workspace/node admission, supplied by the host.
   *  `identity` is the authenticated channel of the caller; the in-process
   *  `dispatchLocal` lane passes none (there is no channel to bind), which is
   *  sound because its envelope holds no client-supplied bytes. */
  authorizeCommand?: (command: DevCommand, identity?: ChannelIdentity) => void | Promise<void>
  /** Synchronous final lifecycle fence after async admission and accounting. */
  assertCommandAllowed?: (command: DevCommand) => void
}) {
  const now = options?.now ?? (() => Date.now())
  const policy: LoopbackPolicy = { host: options!.shellHost, origin: options!.shellOrigin }

  let bootstrap: { value: string; consumed: boolean } | undefined
  /**
   * Pop-out windows' single-use bootstraps, one per window: each window's document load mints its
   * own, so two windows loading at once never race for the main window's single token.
   */
  const windowBootstraps = new Map<string, string>()
  const channels = new Map<string, ChannelRecord>()
  const nonces = new Map<string, Map<string, number>>()
  const grants = new Map<string, GrantRecord>()
  const commandProviders = new Map<DevOperation, DevCommandHandler>()
  const inFlight = new Map<string, number>()
  const scopeKey = (scope: Scope) =>
    JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId])
  async function runProvider(
    provider: DevCommandHandler,
    command: DevCommand,
    identity?: { channelId: string; clientCredentialId: string }
  ) {
    const key = scopeKey(command.scope)
    inFlight.set(key, (inFlight.get(key) ?? 0) + 1)
    try {
      // Re-admit after accounting begins: an async eligibility check may
      // yield across a deletion fence being installed.
      options?.assertCommandAllowed?.(command)
      return await provider(command, identity)
    } finally {
      const remaining = (inFlight.get(key) ?? 1) - 1
      if (remaining) inFlight.set(key, remaining)
      else inFlight.delete(key)
    }
  }
  // A protocol is available while any registration of it is held; each
  // registration is its own token so one owner retiring never removes another's.
  const streamProviders = new Map<DevStreamProtocol, Set<StreamProviderRegistration>>()
  const auditRecords: ChannelAuditRecord[] = []
  const counters = {
    originRefused: 0,
    handshakeRefused: 0,
    channelUnauthenticated: 0,
    tokenExpired: 0,
    replayRejected: 0,
    identityMismatch: 0,
    capabilityDenied: 0,
    commandsAccepted: 0,
    commandsRefused: 0,
  }

  function audit(record: ChannelAuditRecord): void {
    auditRecords.push(record)
    if (auditRecords.length > MAX_AUDIT_RECORDS) auditRecords.shift()
  }

  function sweepNonces(key: string, at: number): void {
    const bucket = nonces.get(key)
    if (!bucket) return
    for (const [nonce, expiry] of bucket) if (expiry < at) bucket.delete(nonce)
    if (bucket.size === 0) nonces.delete(key)
  }

  /**
   * Consumes a nonce exactly once under (clientCredentialId, accountId,
   * workspaceId) through expiry plus the retention window; a repeat is
   * `replay_rejected` even when the body matches. Runs synchronously, so the
   * check-and-store is atomic within the shell process.
   */
  function consumeNonce(key: string, nonce: string, expiresAt: number): void {
    sweepNonces(key, now())
    let bucket = nonces.get(key)
    if (!bucket) {
      // A closed or reloaded page never uses its key again, so a new key clears the spent ones.
      for (const held of nonces.keys()) sweepNonces(held, now())
      bucket = new Map()
      nonces.set(key, bucket)
    }
    if (bucket.has(nonce)) {
      counters.replayRejected += 1
      throw new ChannelRejection('replay_rejected', 'nonce was already consumed', 401)
    }
    if (bucket.size >= MAX_NONCES_PER_KEY) {
      throw new ChannelRejection('limit_exceeded', 'too many pending request nonces', 429)
    }
    bucket.set(nonce, expiresAt + NONCE_RETENTION_MS)
  }

  /** The channel and the live or expired credential an identity names. */
  function credentialOf(identity: ChannelIdentity) {
    const channel = channels.get(identity.channelId)
    const credential = [channel?.credential, channel?.previous].find(
      (candidate) => candidate?.clientCredentialId === identity.clientCredentialId
    )
    return channel && credential ? { channel, credential } : undefined
  }

  function channelFor(identity: ChannelIdentity) {
    const found = credentialOf(identity)
    if (!found) {
      counters.channelUnauthenticated += 1
      throw new ChannelRejection('channel_unauthenticated', 'unknown channel credential', 401)
    }
    if (found.credential.expiresAt <= now()) {
      counters.tokenExpired += 1
      throw new ChannelRejection('token_expired', 'channel credential expired', 401)
    }
    return found
  }

  function requireTrusted(context: { trusted: boolean }, kind: ChannelAuditRecord['kind']): void {
    if (context.trusted) return
    counters.originRefused += 1
    audit({ at: iso(now()), kind, errorCode: 'channel_unauthenticated' })
    throw new ChannelRejection('channel_unauthenticated', 'untrusted client origin', 403)
  }

  // ── Launch bootstrap + handshake ─────────────────────────────────────────

  /**
   * The single-use capability injected into the app's own window only. A page
   * reload may need a fresh one, so a call after consumption mints a new
   * token; the previous one stays dead.
   */
  function issueLaunchBootstrap(): string {
    if (bootstrap && !bootstrap.consumed) return bootstrap.value
    bootstrap = { value: randomBytes(32).toString('base64url'), consumed: false }
    return bootstrap.value
  }

  /**
   * A pop-out window's single-use bootstrap, minted for each of its document loads. A newer load
   * of the same window replaces an unused one; at most MAX_APP_WINDOWS are outstanding, the oldest
   * dropped first. The channel it opens remembers the window, so the window's next load (a reload)
   * supersedes it and closing the window revokes it.
   */
  function issueWindowBootstrap(windowId: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(windowId)) throw new Error('invalid window id')
    windowBootstraps.delete(windowId)
    while (windowBootstraps.size >= MAX_APP_WINDOWS) {
      const oldest = windowBootstraps.keys().next().value
      if (oldest === undefined) break
      windowBootstraps.delete(oldest)
    }
    const value = randomBytes(32).toString('base64url')
    windowBootstraps.set(windowId, value)
    return value
  }

  /** An older page load of the main window may still have its record: only the newest renews. */
  function isNewestLoad(channelId: string, channel: ChannelRecord): boolean {
    return (
      [...channels].findLast(([, other]) => other.windowId === channel.windowId)?.[0] === channelId
    )
  }

  /** The bootstrap's owner: the main window's load, a pop-out's load, or a page that renews. */
  function matchBootstrap(
    presented: string
  ): { windowId?: string; renews?: [string, ChannelRecord] } | undefined {
    let matched: ReturnType<typeof matchBootstrap>
    // Every candidate is compared, so the match's position does not show in the timing.
    if (bootstrap && !bootstrap.consumed && constantTimeEqualString(presented, bootstrap.value))
      matched = {}
    for (const [windowId, value] of windowBootstraps)
      if (constantTimeEqualString(presented, value) && !matched) matched = { windowId }
    for (const [channelId, channel] of channels)
      if (
        channel.renewal &&
        channel.renewal.expiresAt > now() &&
        isNewestLoad(channelId, channel) &&
        constantTimeEqualString(presented, channel.renewal.value) &&
        !matched
      )
        matched = { renews: [channelId, channel] }
    return matched
  }

  const renewalProofs = createChannelProofVerifier<undefined>({
    now,
    context: RENEW_PROOF_CONTEXT,
    resolve: ({ channelId, credentialId }) => {
      const channel = channels.get(channelId)
      // The page's own key, valid as long as its record: see ChannelRecord.
      return channel && credentialId === 'window'
        ? { secret: channel.windowSecret, expiresAt: Number.MAX_SAFE_INTEGER, principal: undefined }
        : undefined
    },
  })

  /**
   * Gives a live window's page the single-use bootstrap for its next credential, before or after
   * the current one expires (a laptop can sleep through the expiry). The proof is the page's own
   * window key: a channel credential, live or expired, cannot renew itself.
   */
  function renewChannel(input: {
    headers: Record<string, string | undefined>
    body: string
  }): string {
    const channelId = header(input.headers, 'x-adea-channel')
    const verdict = renewalProofs.verify({
      channelId,
      credentialId: header(input.headers, 'x-adea-credential'),
      nonce: header(input.headers, 'x-adea-nonce'),
      timestamp: header(input.headers, 'x-adea-timestamp'),
      proof: header(input.headers, 'x-adea-proof'),
      body: input.body,
    })
    if (!verdict.ok) throw legacyProofRejection(verdict.code)
    const channel = channels.get(channelId)!
    if (!isNewestLoad(channelId, channel)) {
      counters.channelUnauthenticated += 1
      throw new ChannelRejection('channel_unauthenticated', 'the window has loaded again', 401)
    }
    const value = randomBytes(32).toString('base64url')
    channel.renewal = { value, expiresAt: now() + RENEWAL_BOOTSTRAP_MS }
    return value
  }

  /** Revokes the channels a pop-out window's pages opened (the window closed). */
  function revokeWindowChannels(windowId: string): number {
    windowBootstraps.delete(windowId)
    let revoked = 0
    for (const [channelId, channel] of channels)
      if (channel.windowId === windowId) {
        channels.delete(channelId)
        for (const [grantId, record] of grants)
          if (record.grant.channelId === channelId) grants.delete(grantId)
        revoked += 1
      }
    return revoked
  }

  /** The pop-out window a channel belongs to; undefined for the main window or an unknown channel. */
  function channelWindowId(channelId: string): string | undefined {
    return channels.get(channelId)?.windowId
  }

  function newCredential(at: number): ChannelCredential {
    // A nonce is swept only by the next request under its own credential, and a renewed one has none.
    for (const key of nonces.keys()) sweepNonces(key, at)
    return {
      clientCredentialId: randomUUID(),
      secret: randomBytes(32),
      expiresAt: at + CHANNEL_LIFETIME_MS,
    }
  }

  function acceptHandshake(
    request: { requestId: string },
    channelId: string,
    { credential, generation }: ChannelRecord,
    at: number
  ): Extract<DevChannelHandshakeReply, { ok: true }> {
    audit({
      at: iso(at),
      kind: 'handshake_accepted',
      channelId,
      clientCredentialId: credential.clientCredentialId,
    })
    return {
      schemaVersion: 1,
      method: 'dev.runtime.handshake.v1',
      requestId: request.requestId,
      ok: true,
      channelId,
      clientCredentialId: credential.clientCredentialId,
      clientSecret: credential.secret.toString('base64url'),
      channelGeneration: generation,
      protocolVersion: '1',
      serverExpiresAt: iso(credential.expiresAt),
      observedAt: iso(at),
    }
  }

  /** Spends a renewal bootstrap: a new credential for the same page load. */
  function renewed(
    request: { requestId: string },
    [channelId, channel]: [string, ChannelRecord],
    at: number
  ): DevChannelHandshakeReply {
    channel.renewal = undefined
    channel.previous = channel.credential
    channel.credential = newCredential(at)
    return acceptHandshake(request, channelId, channel, at)
  }

  function handshake(raw: unknown, context: { trusted: boolean }): DevChannelHandshakeReply {
    try {
      requireTrusted(context, 'handshake_refused')
      const request = decodeDevChannelHandshakeRequest(raw)
      const at = now()
      const issuedAt = Date.parse(request.issuedAt)
      const expiresAt = Date.parse(request.expiresAt)
      const owner = matchBootstrap(request.bootstrap)
      if (!owner) {
        counters.handshakeRefused += 1
        counters.channelUnauthenticated += 1
        audit({
          at: iso(at),
          kind: 'handshake_refused',
          errorCode: 'channel_unauthenticated',
        })
        throw new ChannelRejection(
          'channel_unauthenticated',
          'launch bootstrap was missing, consumed, or wrong',
          403
        )
      }
      if (issuedAt > at + CLOCK_SKEW_MS || expiresAt > issuedAt + 60_000 || expiresAt < at) {
        counters.handshakeRefused += 1
        counters.tokenExpired += 1
        audit({ at: iso(at), kind: 'handshake_refused', errorCode: 'token_expired' })
        throw new ChannelRejection('token_expired', 'handshake window is invalid', 401)
      }
      if (owner.renews) return renewed(request, owner.renews, at)
      if (owner.windowId === undefined) bootstrap!.consumed = true
      else {
        windowBootstraps.delete(owner.windowId)
        // A pop-out window's new page load supersedes its previous one.
        revokeWindowChannels(owner.windowId)
      }
      if (channels.size >= MAX_ACTIVE_CHANNELS) {
        // Every main-window handshake supersedes an older page load of that window, so its oldest
        // channel is the stale one; a pop-out's channel goes only when no main-window one is left.
        // Evict instead of wedging the product behind a reload cap.
        const ordered = [...channels.entries()].toSorted((a, b) => a[1].createdAt - b[1].createdAt)
        const oldest = ordered.find(([, channel]) => channel.windowId === undefined) ?? ordered[0]
        if (oldest) channels.delete(oldest[0])
      }
      const channelId = randomUUID()
      const channel: ChannelRecord = {
        credential: newCredential(at),
        windowSecret: randomBytes(32),
        generation: 1,
        createdAt: at,
        ...(owner.windowId === undefined ? {} : { windowId: owner.windowId }),
      }
      channels.set(channelId, channel)
      return {
        ...acceptHandshake(request, channelId, channel, at),
        windowSecret: channel.windowSecret.toString('base64url'),
      }
    } catch (error) {
      if (error instanceof ChannelRejection) {
        counters.handshakeRefused += 1
        audit({ at: iso(now()), kind: 'handshake_refused', errorCode: error.code })
        throw rejectionWithCode(error)
      }
      counters.handshakeRefused += 1
      audit({ at: iso(now()), kind: 'handshake_refused', errorCode: 'unsupported_version' })
      throw new ChannelRejection('unsupported_version', 'malformed handshake request', 400)
    }
  }

  function rejectionWithCode(error: ChannelRejection): ChannelRejection {
    // Keep the counter semantics readable: classify every refusal once.
    if (error.code === 'replay_rejected') counters.replayRejected += 1
    if (error.code === 'identity_mismatch') counters.identityMismatch += 1
    if (error.code === 'capability_denied') counters.capabilityDenied += 1
    return error
  }

  // ── Authenticated legacy invoke (the guarded /__adea/invoke path) ────────

  // The framework verifier owns the proof wire format, skew and replay window;
  // `channelFor` above keeps the unknown/expired credential refusals distinct.
  const legacyProofs = createChannelProofVerifier<undefined>({
    now,
    context: LEGACY_INVOKE_PROOF_CONTEXT,
    maxNonces: MAX_NONCES_PER_KEY,
    maxBodyBytes: MAX_CONTROL_BYTES,
    resolve: ({ channelId, credentialId }) => {
      const found = credentialOf({ channelId, clientCredentialId: credentialId })
      return found && { ...found.credential, principal: undefined }
    },
  })

  function legacyProofRejection(
    code: 'unauthenticated' | 'expired' | 'replay' | 'capacity' | 'invalid'
  ): ChannelRejection {
    switch (code) {
      case 'expired':
        counters.tokenExpired += 1
        return new ChannelRejection(
          'token_expired',
          'request timestamp outside the clock skew',
          401
        )
      case 'replay':
        counters.replayRejected += 1
        return new ChannelRejection('replay_rejected', 'nonce was already consumed', 401)
      case 'capacity':
        return new ChannelRejection('limit_exceeded', 'too many pending request nonces', 429)
      case 'invalid':
        counters.channelUnauthenticated += 1
        return new ChannelRejection('channel_unauthenticated', 'malformed request credential', 401)
      case 'unauthenticated':
        counters.identityMismatch += 1
        return new ChannelRejection('identity_mismatch', 'request proof did not verify', 403)
    }
  }

  function header(headers: Record<string, string | undefined>, name: string): string {
    const value = headers[name]
    if (typeof value !== 'string' || value.length === 0) {
      counters.channelUnauthenticated += 1
      throw new ChannelRejection('channel_unauthenticated', `missing ${name} header`, 401)
    }
    return value
  }

  /**
   * Verifies a signed legacy invoke/events-token request. The proof binds the
   * context, channel, credential, a fresh nonce, the send time, and the exact
   * request body.
   */
  function authenticateLegacyRequest(input: {
    headers: Record<string, string | undefined>
    body: string
  }): ChannelIdentity {
    const channelId = header(input.headers, 'x-adea-channel')
    const clientCredentialId = header(input.headers, 'x-adea-credential')
    const nonce = header(input.headers, 'x-adea-nonce')
    const timestampMs = header(input.headers, 'x-adea-timestamp')
    const proof = header(input.headers, 'x-adea-proof')
    channelFor({ channelId, clientCredentialId })
    const verdict = legacyProofs.verify({
      channelId,
      credentialId: clientCredentialId,
      nonce,
      timestamp: timestampMs,
      proof,
      body: input.body,
    })
    if (!verdict.ok) throw legacyProofRejection(verdict.code)
    return { channelId, clientCredentialId }
  }

  // ── dev.* command execution (dev.runtime.execute.v1) ─────────────────────

  /** Provider-only re-admission after waiting for a mutation lock. This does
   * not dispatch or consume a nonce; the original call already passed the gate.
   * Its returned synchronous fence remains bound to that channel and expiry. */
  async function reauthorizeCommand(
    command: DevCommand,
    identity?: ChannelIdentity
  ): Promise<() => void> {
    const decoded = decodeDevCommand(command)
    const assertCurrent = () => {
      if (identity) channelFor(identity)
      if (Date.parse(decoded.expiresAt) < now())
        throw new ChannelRejection('token_expired', 'command expired before provider effect', 401)
      options?.assertCommandAllowed?.(decoded)
    }
    assertCurrent()
    if (options?.authorizeCommand) {
      try {
        await options.authorizeCommand(decoded, identity)
      } catch (error) {
        throw new ChannelRejection(
          error instanceof ChannelRejection ? error.code : 'channel_unauthenticated',
          error instanceof Error ? error.message : 'command scope is not authorized',
          403
        )
      }
    }
    assertCurrent()
    return assertCurrent
  }

  /**
   * The M10 gate, in the order the Dev Runtime spec pins it:
   * 1. channel credential/signature and trusted client identity;
   * 2. expiry, nonce/replay, schema, payload size;
   * 3. authenticated user and account/workspace capability;
   * 4. eligible runtime node (the local lane binds the shell itself);
   * 5. resource scope/generation ownership (provider rechecks);
   * 6. operation-specific preconditions (registered provider);
   * 7. idempotency (provider responsibility before mutation).
   */
  async function execute(raw: unknown, context: { trusted: boolean }): Promise<DevReply> {
    const at = now()
    const refusal = (
      error: DevError,
      frame?: {
        channelId?: string
        clientCredentialId?: string
        operation?: string
      }
    ): DevReply => {
      counters.commandsRefused += 1
      audit({
        at: iso(now()),
        kind: 'command_refused',
        channelId: frame?.channelId,
        clientCredentialId: frame?.clientCredentialId,
        operation: frame?.operation,
        errorCode: error.code,
      })
      return {
        schemaVersion: 1,
        operation: (frame?.operation ?? 'unknown') as DevOperation,
        requestId: decodeRequestId(raw),
        ok: false,
        error,
      }
    }
    try {
      requireTrusted(context, 'command_refused')
      if (typeof raw === 'string' && raw.length > MAX_CONTROL_BYTES) {
        return refusal({
          code: 'limit_exceeded',
          retryable: false,
          message: 'control payload exceeds 256 KiB',
        })
      }
      // Steps 1-2: frame structure, channel credential, proof, freshness,
      // replay. Capability derivation and scope admission follow the proof.
      reviveCommandBytes(raw)
      const frame = decodeAuthorizedDevFrame(raw)
      const { credential } = channelFor(frame)
      const issuedAt = Date.parse(frame.command.issuedAt)
      const expiresAt = Date.parse(frame.command.expiresAt)
      if (issuedAt > at + CLOCK_SKEW_MS) {
        counters.tokenExpired += 1
        throw new ChannelRejection('token_expired', 'command issued in the future', 401)
      }
      if (expiresAt > issuedAt + COMMAND_EXPIRY_MS) {
        counters.tokenExpired += 1
        throw new ChannelRejection('token_expired', 'command lifetime exceeds 60 seconds', 401)
      }
      if (expiresAt < at) {
        counters.tokenExpired += 1
        throw new ChannelRejection('token_expired', 'command expired', 401)
      }
      const expectedProof = hmac(
        credential.secret,
        devCommandProofMessage({
          channelId: frame.channelId,
          clientCredentialId: frame.clientCredentialId,
          command: frame.command,
        })
      )
      if (!constantTimeEqual(expectedProof, Buffer.from(frame.proof, 'base64url'))) {
        counters.identityMismatch += 1
        throw new ChannelRejection('identity_mismatch', 'command proof did not verify', 403)
      }
      // Step 3 precedes capability derivation: the renderer-submitted scope is
      // never trusted, so a scope mismatch is refused before the capability
      // set is compared and before any provider dispatch can run.
      if (options?.authorizeCommand) {
        try {
          await options.authorizeCommand(frame.command, {
            channelId: frame.channelId,
            clientCredentialId: frame.clientCredentialId,
          })
        } catch (error) {
          throw new ChannelRejection(
            error instanceof ChannelRejection ? error.code : 'channel_unauthenticated',
            error instanceof Error ? error.message : 'command scope is not authorized',
            403
          )
        }
      }
      const definition = devOperationDefinitions[frame.command.operation]
      if (
        frame.command.capabilities.length !== definition.capabilities.length ||
        frame.command.capabilities.some(
          (capability, index) => capability !== definition.capabilities[index]
        )
      ) {
        counters.capabilityDenied += 1
        throw new ChannelRejection(
          'capability_denied',
          'capabilities do not match the registry',
          403
        )
      }
      consumeNonce(
        `${frame.clientCredentialId}\u0000${frame.command.scope.accountId}\u0000${frame.command.scope.workspaceId}`,
        frame.command.nonce,
        expiresAt
      )
      // Step 4: this is the local-device lane; the shell is the runtime node.
      // Remote RuntimeConnection routing repeats the gate on the node host.
      const provider = commandProviders.get(frame.command.operation)
      let value: unknown
      if (provider) {
        value = await runProvider(provider, frame.command, {
          channelId: frame.channelId,
          clientCredentialId: frame.clientCredentialId,
        })
      } else {
        // Step 6: deny by default — no ad hoc native commands.
        counters.capabilityDenied += 1
        return refusal(
          {
            code: 'capability_unavailable',
            retryable: true,
            message: `no provider is registered for ${frame.command.operation}`,
            observedAt: iso(now()),
          },
          {
            channelId: frame.channelId,
            clientCredentialId: frame.clientCredentialId,
            operation: frame.command.operation,
          }
        )
      }
      counters.commandsAccepted += 1
      audit({
        at: iso(now()),
        kind: 'command_accepted',
        channelId: frame.channelId,
        clientCredentialId: frame.clientCredentialId,
        operation: frame.command.operation,
        resource: frame.command.resource
          ? `${frame.command.resource.kind}:${frame.command.resource.id}:${frame.command.resource.generation}`
          : undefined,
      })
      return {
        schemaVersion: 1,
        operation: frame.command.operation,
        requestId: frame.command.requestId,
        ok: true,
        value: value ?? null,
        observedAt: iso(now()),
      }
    } catch (error) {
      if (error instanceof ChannelRejection) {
        rejectionWithCode(error)
        return refusal(
          {
            code: error.code,
            retryable: error.retryable,
            message: error.message,
            observedAt: iso(now()),
          },
          {
            operation: decodeOperation(raw),
            channelId: decodeChannelId(raw),
            clientCredentialId: decodeCredentialId(raw),
          }
        )
      }
      // A provider's typed failure is a valid refusal, not a crash: a thrown
      // DevError-shaped value is projected to wire fields so callers see the exact
      // contract code (spec: "Messages may change; code, retryability, and
      // remediation shape are API").
      if (isDevErrorShape(error)) {
        return refusal(wireDevError(error), {
          operation: decodeOperation(raw),
          channelId: decodeChannelId(raw),
          clientCredentialId: decodeCredentialId(raw),
        })
      }
      return refusal({ ...unexpectedFailure(error), observedAt: iso(now()) })
    }
  }

  // ── In-process dispatch (the internal-caller seam) ────────────────────────

  /**
   * Dispatches a FULLY-FORMED `DevCommand` through the same terminal steps the
   * socket path runs — structural validation (`decodeDevCommand`, the exact
   * decoder the authorized frame path reaches), the freshness/expiry window,
   * scope admission via `authorizeCommand`, capability derivation against the
   * operation registry, registered-provider invocation, and the reply/audit
   * machinery — with the trusted internal-caller marker standing in for the
   * socket transport proof. Fail closed: any other marker throws
   * `channel_unauthenticated` before a command is even looked at.
   *
   * Which proofs the marker replaces (and why that is sound) is documented on
   * `INTERNAL_DISPATCH_MARKER`; which steps still run is exactly the list
   * above. The command must be authored entirely by trusted shell code — the
   * seam never accepts a raw frame, a proof, or any client-supplied bytes.
   * Audit records for this lane carry no channel fields, which is what makes
   * an internal dispatch distinguishable in the audit trail.
   */
  async function dispatchLocal(
    marker: InternalDispatchMarker,
    command: DevCommand
  ): Promise<DevReply> {
    if (marker !== INTERNAL_DISPATCH_MARKER) {
      counters.originRefused += 1
      audit({ at: iso(now()), kind: 'command_refused', errorCode: 'channel_unauthenticated' })
      throw new ChannelRejection(
        'channel_unauthenticated',
        'internal dispatch requires the trusted in-process marker',
        403
      )
    }
    const at = now()
    const refusal = (error: DevError, operation?: DevOperation): DevReply => {
      counters.commandsRefused += 1
      audit({
        at: iso(now()),
        kind: 'command_refused',
        operation,
        resource: localResourceLabel(command),
        errorCode: error.code,
      })
      return {
        schemaVersion: 1,
        operation: (operation ?? 'unknown') as DevOperation,
        requestId: localRequestId(command),
        ok: false,
        error,
      }
    }
    try {
      // The same structural validation (shape, schema, size, scope, registry
      // capability equality, body/resource binding) the authorized frame path
      // reaches through `decodeAuthorizedDevFrame`.
      let decoded: DevCommand
      try {
        decoded = decodeDevCommand(command)
      } catch (error) {
        // A command of the wrong shape says which field was wrong (adea#448): another machine's
        // request, Octy's included, is fixed from this rather than guessed.
        if (error instanceof DevShapeError)
          return refusal(
            {
              code: 'invalid_state',
              retryable: false,
              message: `command was malformed: ${error.message}`.slice(0, 512),
              observedAt: iso(now()),
            },
            localOperation(command)
          )
        throw error
      }
      const issuedAt = Date.parse(decoded.issuedAt)
      const expiresAt = Date.parse(decoded.expiresAt)
      if (issuedAt > at + CLOCK_SKEW_MS) {
        counters.tokenExpired += 1
        throw new ChannelRejection('token_expired', 'command issued in the future', 401)
      }
      if (expiresAt > issuedAt + COMMAND_EXPIRY_MS) {
        counters.tokenExpired += 1
        throw new ChannelRejection('token_expired', 'command lifetime exceeds 60 seconds', 401)
      }
      if (expiresAt < at) {
        counters.tokenExpired += 1
        throw new ChannelRejection('token_expired', 'command expired', 401)
      }
      // Step 3, unchanged: scope admission precedes capability comparison and
      // any provider dispatch. There is no channel identity on this lane.
      if (options?.authorizeCommand) {
        try {
          await options.authorizeCommand(decoded)
        } catch (error) {
          throw new ChannelRejection(
            error instanceof ChannelRejection ? error.code : 'channel_unauthenticated',
            error instanceof Error ? error.message : 'command scope is not authorized',
            403
          )
        }
      }
      // Capability derivation, unchanged: the submitted capability set must
      // equal the registry's exactly (also enforced by the decoder; the
      // explicit check keeps the admission sequence legible and counted).
      const definition = devOperationDefinitions[decoded.operation]
      if (
        decoded.capabilities.length !== definition.capabilities.length ||
        decoded.capabilities.some(
          (capability, index) => capability !== definition.capabilities[index]
        )
      ) {
        counters.capabilityDenied += 1
        throw new ChannelRejection(
          'capability_denied',
          'capabilities do not match the registry',
          403
        )
      }
      // Steps 4-6, unchanged: the local-device lane binds the shell itself,
      // and only a registered provider may serve the operation.
      const provider = commandProviders.get(decoded.operation)
      let value: unknown
      if (provider) {
        value = await runProvider(provider, decoded)
      } else {
        counters.capabilityDenied += 1
        return refusal(
          {
            code: 'capability_unavailable',
            retryable: true,
            message: `no provider is registered for ${decoded.operation}`,
            observedAt: iso(now()),
          },
          decoded.operation
        )
      }
      counters.commandsAccepted += 1
      audit({
        at: iso(now()),
        kind: 'command_accepted',
        operation: decoded.operation,
        resource: decoded.resource
          ? `${decoded.resource.kind}:${decoded.resource.id}:${decoded.resource.generation}`
          : undefined,
      })
      return {
        schemaVersion: 1,
        operation: decoded.operation,
        requestId: decoded.requestId,
        ok: true,
        value: value ?? null,
        observedAt: iso(now()),
      }
    } catch (error) {
      if (error instanceof ChannelRejection) {
        rejectionWithCode(error)
        return refusal(
          {
            code: error.code,
            retryable: error.retryable,
            message: error.message,
            observedAt: iso(now()),
          },
          localOperation(command)
        )
      }
      // A provider's typed failure is a valid refusal, projected to wire fields —
      // the same contract the socket path honors.
      if (isDevErrorShape(error)) {
        return refusal(wireDevError(error), localOperation(command))
      }
      return refusal({ ...unexpectedFailure(error), observedAt: iso(now()) })
    }
  }

  // ── Capability snapshot (the channel's own probe operation) ──────────────

  function capabilitySnapshot(scope: Scope, identity?: ChannelIdentity): CapabilitySnapshot {
    const channel = identity ? channels.get(identity.channelId) : undefined
    // The shell's own window — the device-local guest or the cloud-bound
    // account — holds the machine's full capability catalog. This projection
    // is the UI's availability surface, not the authorization itself: the
    // real gates live in the command providers (path containment, owner
    // approvals, generation fences) and the scope admission above. Scoped
    // capability subsets arrive with remote callers (M14 runtime nodes),
    // which will authenticate as a different identity class than this
    // trusted local channel.
    const granted = [
      ...new Set([
        // Client-only surfaces with no operation behind them still belong to
        // the local owner's catalog.
        'dev.appearance.read',
        'dev.appLibrary.manage',
        ...Object.values(devOperationDefinitions).flatMap((definition) => definition.capabilities),
      ] as DevCapability[]),
    ].toSorted()
    return {
      scope,
      granted,
      unavailable: [],
      channelGeneration: channel?.generation ?? 0,
      observedAt: iso(now()),
    }
  }

  // ── Events tokens (single-use, 60 s, for the SSE bridge) ─────────────────

  /** Outstanding event tokens kept per channel, newest last; the oldest are dropped past this. */
  const MAX_EVENT_TOKENS = 64

  function mintEventsToken(
    identity: ChannelIdentity,
    event: string
  ): { token: string; expiresAt: string } {
    const { channel } = channelFor(identity)
    if (event.length === 0 || event.length > 256) {
      throw new ChannelRejection('invalid_state', 'event name is malformed', 400)
    }
    const tokens = (channel.eventsTokens ??= new Map())
    const at = now()
    for (const [value, minted] of tokens) if (minted.expiresAt < at) tokens.delete(value)
    while (tokens.size >= MAX_EVENT_TOKENS) tokens.delete(tokens.keys().next().value!)
    const token = randomBytes(32).toString('base64url')
    const expiresAt = at + 60_000
    tokens.set(token, { event, expiresAt })
    return { token, expiresAt: iso(expiresAt) }
  }

  function consumeEventsToken(identity: ChannelIdentity, event: string, token: string): boolean {
    const { channel } = channelFor(identity)
    const minted = channel.eventsTokens?.get(token)
    if (!minted) return false
    if (minted.expiresAt < now()) {
      channel.eventsTokens!.delete(token)
      return false
    }
    // A token minted for one event cannot be spent on another, and that refusal does not use it up.
    if (minted.event !== event) return false
    channel.eventsTokens!.delete(token)
    return true
  }

  // ── Stream grants (the full-duplex attach path) ──────────────────────────

  /**
   * Registers a stream protocol and returns this registration's own token. The
   * protocol stays available while any registration of it is held, so a caller
   * that ignores the token keeps the registration for good, as before.
   */
  function registerStreamProvider(protocol: DevStreamProtocol): StreamProviderRegistration {
    const registration: StreamProviderRegistration = Symbol(protocol)
    const held = streamProviders.get(protocol)
    if (held) held.add(registration)
    else streamProviders.set(protocol, new Set([registration]))
    return registration
  }

  /**
   * Retires one stream registration by its token. A later or earlier
   * registration of the same protocol, from the shell or anything else, is never
   * removed by a stale owner; the protocol refuses again only once none is held.
   */
  function unregisterStreamProvider(
    protocol: DevStreamProtocol,
    registration: StreamProviderRegistration
  ): void {
    const held = streamProviders.get(protocol)
    if (!held) return
    held.delete(registration)
    if (held.size === 0) streamProviders.delete(protocol)
  }

  function hasStreamProvider(protocol: DevStreamProtocol): boolean {
    return (streamProviders.get(protocol)?.size ?? 0) > 0
  }

  function mintStreamGrant(input: StreamGrantRequest): DevStreamGrant {
    const { credential } = channelFor(input.identity)
    const at = now()
    // Every grant lives equally long, so the expired ones are the oldest.
    for (const [grantId, held] of grants) {
      if (held.expiresAt >= at) break
      grants.delete(grantId)
    }
    const grant: DevStreamGrant = {
      schemaVersion: 1,
      grantId: randomUUID(),
      protocol: input.protocol,
      channelId: input.identity.channelId,
      scope: input.scope,
      resource: input.resource,
      direction: input.direction,
      fromSequence: input.fromSequence ?? '0',
      expiresAt: iso(at + 60_000),
      maxFrameBytes: input.maxFrameBytes ?? 65_536,
    }
    grants.set(grant.grantId, { grant, expiresAt: Date.parse(grant.expiresAt), consumed: false })
    audit({
      at: iso(at),
      kind: 'stream_granted',
      channelId: grant.channelId,
      clientCredentialId: credential.clientCredentialId,
      resource: `${grant.resource.kind}:${grant.resource.id}:${grant.resource.generation}`,
    })
    return grant
  }

  /**
   * Consumes a stream attach: the grant must be live, unspent, bound to this
   * channel and scope, and the attach proof must verify against the channel
   * secret. The grant's parameters are structurally bound by the stored row.
   */
  function attachStream(input: {
    identity: ChannelIdentity
    attach: unknown
    /** Refuses before the single-use grant is spent, e.g. when no provider. */
    acceptProtocol?: (protocol: DevStreamProtocol, grant: DevStreamGrant) => boolean
  }): DevStreamGrant {
    const at = now()
    try {
      const attach: DevStreamAttach = decodeDevStreamAttach(input.attach)
      const { credential } = channelFor(input.identity)
      const record = attach.grantId ? grants.get(attach.grantId) : undefined
      if (!record) {
        counters.capabilityDenied += 1
        audit({ at: iso(at), kind: 'stream_attach_refused', errorCode: 'not_found' })
        throw new ChannelRejection('not_found', 'stream grant is unknown', 404)
      }
      if (record.consumed) {
        counters.replayRejected += 1
        audit({ at: iso(at), kind: 'stream_attach_refused', errorCode: 'replay_rejected' })
        throw new ChannelRejection('replay_rejected', 'stream grant was already consumed', 401)
      }
      if (record.expiresAt < at) {
        counters.tokenExpired += 1
        audit({ at: iso(at), kind: 'stream_attach_refused', errorCode: 'token_expired' })
        throw new ChannelRejection('token_expired', 'stream grant expired', 401)
      }
      if (record.grant.channelId !== input.identity.channelId) {
        counters.identityMismatch += 1
        audit({ at: iso(at), kind: 'stream_attach_refused', errorCode: 'identity_mismatch' })
        throw new ChannelRejection('identity_mismatch', 'grant is bound to another channel', 403)
      }
      if (input.acceptProtocol && !input.acceptProtocol(record.grant.protocol, record.grant)) {
        counters.capabilityDenied += 1
        audit({ at: iso(at), kind: 'stream_attach_refused', errorCode: 'capability_unavailable' })
        throw new ChannelRejection(
          'capability_unavailable',
          'no provider is registered for the granted protocol',
          501,
          true
        )
      }
      if (Date.parse(attach.requestId ? '' : '') === 0) {
        // requestId shape was validated by the decoder; nothing further to do.
      }
      const expected = hmac(
        credential.secret,
        devStreamAttachProofMessage({ channelId: input.identity.channelId, attach })
      )
      if (!constantTimeEqual(expected, Buffer.from(attach.proof, 'base64url'))) {
        counters.identityMismatch += 1
        audit({ at: iso(at), kind: 'stream_attach_refused', errorCode: 'identity_mismatch' })
        throw new ChannelRejection('identity_mismatch', 'attach proof did not verify', 403)
      }
      consumeNonce(
        `${credential.clientCredentialId}\u0000\u0000\u0000`,
        attach.nonce,
        record.expiresAt
      )
      record.consumed = true
      audit({
        at: iso(at),
        kind: 'stream_attach_accepted',
        channelId: input.identity.channelId,
        clientCredentialId: credential.clientCredentialId,
        resource: `${record.grant.resource.kind}:${record.grant.resource.id}:${record.grant.resource.generation}`,
      })
      return record.grant
    } catch (error) {
      if (error instanceof ChannelRejection) throw error
      counters.capabilityDenied += 1
      audit({ at: iso(at), kind: 'stream_attach_refused', errorCode: 'unsupported_version' })
      throw new ChannelRejection('unsupported_version', 'malformed stream attach', 400)
    }
  }

  function registerCommandProvider(operation: DevOperation, handler: DevCommandHandler): void {
    commandProviders.set(operation, handler)
  }

  /**
   * Retires one command provider, only while it is still the registered one: a
   * later registration for the same operation is never removed by a stale
   * owner. The operation then refuses `capability_unavailable` again.
   */
  function unregisterCommandProvider(operation: DevOperation, handler: DevCommandHandler): void {
    if (commandProviders.get(operation) === handler) commandProviders.delete(operation)
  }

  /**
   * Revokes every active channel (identity rebind, workspace switch, sign
   * out, session revocation). Each socket's next request fails
   * `channel_unauthenticated` and must complete a fresh trusted handshake
   * with a launch bootstrap — reconnects never inherit old authority.
   */
  function revokeAllChannels(): number {
    const count = channels.size
    channels.clear()
    grants.clear()
    // Pop-out windows reload after a scope change and mint fresh ones (app-windows.ts).
    windowBootstraps.clear()
    if (count > 0) {
      audit({ at: iso(now()), kind: 'handshake_refused', errorCode: 'channel_unauthenticated' })
    }
    return count
  }

  function auditSnapshot(): readonly ChannelAuditRecord[] {
    return [...auditRecords]
  }

  function countersSnapshot(): ChannelRejectionCounters {
    return { ...counters }
  }

  /** Test/ops introspection: active channel ids, never secrets. */
  function activeChannelIds(): readonly string[] {
    return [...channels.keys()]
  }

  /** Test/ops introspection: how many stream grants and spent request nonces are held. */
  function heldCredentials(): Readonly<{ grants: number; nonces: number }> {
    let held = 0
    for (const bucket of nonces.values()) held += bucket.size
    return { grants: grants.size, nonces: held }
  }

  /** Composition introspection: which operations have a registered provider. */
  function registeredOperations(): readonly DevOperation[] {
    return [...commandProviders.keys()]
  }

  function isTrustedRequest(context: {
    host?: string | null
    origin?: string | null
    secFetchSite?: string | null
  }): boolean {
    const trusted = matchesLoopbackOrigin(context, policy)
    if (!trusted) counters.originRefused += 1
    return trusted
  }

  return {
    issueLaunchBootstrap,
    issueWindowBootstrap,
    revokeWindowChannels,
    channelWindowId,
    handshake,
    renewChannel,
    authenticateLegacyRequest,
    execute,
    reauthorizeCommand,
    inFlightCommands: (scope: Scope) => inFlight.get(scopeKey(scope)) ?? 0,
    dispatchLocal,
    capabilitySnapshot,
    mintEventsToken,
    consumeEventsToken,
    canDeliverEvents(identity: ChannelIdentity): boolean {
      const expiresAt = credentialOf(identity)?.credential.expiresAt
      return expiresAt !== undefined && expiresAt > now()
    },
    /** Whether a channel's page load still has its record, its credential expired or not. */
    isOpen: (channelId: string): boolean => channels.has(channelId),
    /** Whether an identity is its page's newest credential, not the one it renewed. */
    isCurrentCredential: (identity: ChannelIdentity): boolean =>
      channels.get(identity.channelId)?.credential.clientCredentialId ===
      identity.clientCredentialId,
    registerCommandProvider,
    unregisterCommandProvider,
    registerStreamProvider,
    unregisterStreamProvider,
    hasStreamProvider,
    mintStreamGrant,
    attachStream,
    auditSnapshot,
    countersSnapshot,
    activeChannelIds,
    heldCredentials,
    isTrustedRequest,
    revokeAllChannels,
    registeredOperations,
  }
}

/** Error.message is non-enumerable; class names and stacks are not wire fields. */
function wireDevError(error: DevError): DevError {
  return {
    code: error.code,
    retryable: error.retryable,
    message: error.message,
    ...(error.remediation !== undefined ? { remediation: error.remediation } : {}),
    ...(error.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}),
    ...(error.observedAt !== undefined ? { observedAt: error.observedAt } : {}),
  }
}

/** An error with no wire shape: a disk that takes no more says so, the rest is a bad frame. */
function unexpectedFailure(error: unknown): Pick<DevError, 'code' | 'retryable' | 'message'> {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return code === 'ENOSPC' || code === 'EDQUOT' || code === 'SQLITE_FULL'
    ? {
        code: 'unavailable',
        retryable: true,
        message: 'This could not be saved because the disk is full.',
      }
    : { code: 'invalid_state', retryable: false, message: 'command frame was malformed' }
}

/** Structural guard for provider-thrown DevError values (never a guess). */
function isDevErrorShape(error: unknown): error is DevError {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; retryable?: unknown; message?: unknown }
  return (
    typeof candidate.code === 'string' &&
    typeof candidate.retryable === 'boolean' &&
    typeof candidate.message === 'string' &&
    candidate.message.length > 0
  )
}

export type ChannelAuthority = ReturnType<typeof createChannelAuthority>
