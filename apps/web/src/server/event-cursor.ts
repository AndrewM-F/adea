import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

import { runtimeEnvironment } from './effect/runtime-config'
/**
 * Opaque reconnect cursor for the workspace event stream.
 *
 * The client only ever stores and returns the token; the server is the only
 * side that reads it. It is versioned, bound to one workspace, signed so a
 * client cannot mint one, and carries its issue time so a cursor can expire
 * instead of being trusted forever.
 *
 * The signing key is derived from the deployment's existing auth secret with a
 * domain-separation label. That keeps one secret to rotate rather than two,
 * and a missing secret fails closed: the stream refuses to start rather than
 * signing cursors with a default.
 */

const CURSOR_VERSION = 'v1'
const CURSOR_DOMAIN = 'adea:workspace-event-cursor:v1'
/** How long a cursor stays verifiable; the retained-event window is the other bound. */
export const EVENT_CURSOR_LIFETIME_MS = 30 * 24 * 60 * 60 * 1_000

export type WorkspaceEventCursor = Readonly<{ sequence: number; workspaceId: string }>

type CursorRejection = 'expired' | 'foreign-workspace' | 'malformed' | 'unavailable'

export type CursorDecodeResult =
  | Readonly<{ ok: true; cursor: WorkspaceEventCursor }>
  | Readonly<{ ok: false; reason: CursorRejection }>

function cursorSecret(environment: Record<string, string | undefined>): string | null {
  const secret = environment.AUTH_SECRET
  return secret && secret.length >= 32 ? secret : null
}

/**
 * Derived HMAC keys per secret. Deriving the key used to run on every frame and
 * every verify; the key depends only on the secret, so an isolate derives it
 * once. A deployment holds one secret (two across a rotation), and the map is
 * bounded regardless.
 */
const signingKeys = new Map<string, Buffer>()
const SIGNING_KEY_CACHE_LIMIT = 4

function signingKey(secret: string): Buffer {
  const cached = signingKeys.get(secret)
  if (cached) return cached
  const key = createHash('sha256').update(`${CURSOR_DOMAIN}:${secret}`).digest()
  if (signingKeys.size >= SIGNING_KEY_CACHE_LIMIT) signingKeys.clear()
  signingKeys.set(secret, key)
  return key
}

/**
 * `node:crypto` HMAC is synchronous and needs no WebCrypto key import or async
 * round trip per token; the Workers runtime provides it under `nodejs_compat`,
 * and the worker already depends on that flag for other server modules. A page
 * of 200 events signs in one tight loop instead of 200 awaited subtle calls.
 */
function encodePayload(payload: string, key: Buffer): string {
  const encoded = Buffer.from(payload, 'utf8').toString('base64url')
  const signature = createHmac('sha256', key).update(payload, 'utf8').digest('base64url')
  return `${encoded}.${signature}`
}

/** Constant-time HMAC verification of the presented signature over `payload`. */
function verify(payload: string, signature: string, secret: string): boolean {
  const bytes = Buffer.from(signature, 'base64url')
  // Only the canonical encoding is accepted, as before: base64url decoding is
  // lenient, and two spellings of one signature should not both verify.
  if (bytes.length === 0 || bytes.toString('base64url') !== signature) return false
  const expected = createHmac('sha256', signingKey(secret)).update(payload, 'utf8').digest()
  return bytes.length === expected.length && timingSafeEqual(bytes, expected)
}

/**
 * Mint the cursor a client stores and returns on reconnect. `sequence` is the
 * workspace sequence of the last event the client applied.
 */
export async function encodeWorkspaceEventCursor(
  cursor: WorkspaceEventCursor,
  environment: Record<string, string | undefined> = runtimeEnvironment(),
  issuedAtMs: number = Date.now()
): Promise<string | null> {
  const secret = cursorSecret(environment)
  if (!secret) return null
  const payload = `${CURSOR_VERSION}:${cursor.workspaceId}:${cursor.sequence}:${issuedAtMs}`
  return encodePayload(payload, signingKey(secret))
}

/** Sign a bounded event page in order without changing the cursor format. */
export async function encodeWorkspaceEventCursorPage(
  workspaceId: string,
  sequences: readonly number[],
  environment: Record<string, string | undefined> = runtimeEnvironment(),
  issuedAtMs: number = Date.now()
): Promise<(string | null)[]> {
  const secret = cursorSecret(environment)
  if (!secret) return sequences.map(() => null)
  const key = signingKey(secret)
  const prefix = `${CURSOR_VERSION}:${workspaceId}:`
  const suffix = `:${issuedAtMs}`
  return sequences.map((sequence) => encodePayload(`${prefix}${sequence}${suffix}`, key))
}

/**
 * Verify a cursor. Every rejection is explicit: a client that presents a cursor
 * from another workspace, a forged one, an expired one, or a malformed one is
 * told to resync rather than being silently moved to a different position.
 */
export async function decodeWorkspaceEventCursor(
  token: string,
  workspaceId: string,
  environment: Record<string, string | undefined> = runtimeEnvironment(),
  nowMs: number = Date.now()
): Promise<CursorDecodeResult> {
  const secret = cursorSecret(environment)
  if (!secret) return { ok: false, reason: 'unavailable' }

  const [encoded, signature, ...rest] = token.split('.')
  if (!encoded || !signature || rest.length > 0) return { ok: false, reason: 'malformed' }

  let payload: string
  try {
    payload = Buffer.from(encoded, 'base64url').toString('utf8')
  } catch {
    return { ok: false, reason: 'malformed' }
  }

  const [version, payloadWorkspaceId, sequenceValue, issuedAtValue, ...extra] = payload.split(':')
  if (
    version !== CURSOR_VERSION ||
    extra.length > 0 ||
    !payloadWorkspaceId ||
    !sequenceValue ||
    !issuedAtValue
  ) {
    return { ok: false, reason: 'malformed' }
  }

  if (!verify(payload, signature, secret)) return { ok: false, reason: 'malformed' }

  if (payloadWorkspaceId !== workspaceId) return { ok: false, reason: 'foreign-workspace' }

  const sequence = Number(sequenceValue)
  const issuedAtMs = Number(issuedAtValue)
  if (!Number.isSafeInteger(sequence) || sequence < 0 || !Number.isSafeInteger(issuedAtMs)) {
    return { ok: false, reason: 'malformed' }
  }
  if (nowMs - issuedAtMs > EVENT_CURSOR_LIFETIME_MS) return { ok: false, reason: 'expired' }

  return { ok: true, cursor: { sequence, workspaceId: payloadWorkspaceId } }
}
