import 'server-only'

/**
 * A short-lived, per-isolate memo of a desktop session's relay read access (Workers Free, 10 ms CPU
 * per request; adea#292, Dec 21).
 *
 * The polled relay reads (keyring, presence, Octy host, the machines batch) answer from the relay
 * Durable Object; their only database work is authenticating the desktop session and reading its
 * membership and the workspace's Control Plane scope. On a fresh Hyperdrive connection that is the
 * TCP connect plus the SCRAM handshake plus one statement, most of such a request's CPU. A desktop
 * polls the same reads with the same credential many times a minute, so this keeps the answer of
 * that one statement for {@link RELAY_ACCESS_TTL_MS} in the isolate that read it.
 *
 * What is kept, and when it is used:
 * - Only `Authorization: Desktop` requests, only GET, only the `workspace.read` relay reads that
 *   opt in, and only an access that was allowed. A refusal is never kept, so a refused session is
 *   asked again on every request. Writes always resolve the session afresh.
 * - The key is the SHA-256 of the credential, the session id, the Origin and the workspace: a
 *   rotated credential, another session or another workspace never matches.
 * - Each entry lives at most {@link RELAY_ACCESS_TTL_MS}, never past the session's own expiry, and
 *   the isolate keeps at most {@link RELAY_ACCESS_MAX_ENTRIES}.
 *
 * Revocation: sign-out, revoke and refresh drop the session's entries in the isolate that serves
 * them at once ({@link forgetRelayAccess}). Another isolate that already holds an entry for the
 * same credential keeps answering these reads for at most {@link RELAY_ACCESS_TTL_MS} after the
 * session ended, a membership was removed or the workspace was deleted. Those reads return public
 * keys (the keyring), which machines are online and which machine runs Octy: nothing sealed, no
 * content key, and no write. Every write, content-key read and session-approval route still
 * resolves the session from the database on each request.
 */
export const RELAY_ACCESS_TTL_MS = 30_000
export const RELAY_ACCESS_MAX_ENTRIES = 512

type Entry<T> = { readonly sessionId: string; readonly expiresAt: number; readonly value: T }

const entries = new Map<string, Entry<unknown>>()

/** The cache key of a desktop GET for a workspace, or null when the request is not one. */
export async function relayAccessCacheKey(
  request: Request,
  workspaceId: string
): Promise<string | null> {
  if (request.method !== 'GET') return null
  const authorization = request.headers.get('authorization')
  const sessionId = request.headers.get('x-adea-desktop-session')
  if (!authorization?.startsWith('Desktop ') || !sessionId) return null
  const material = new TextEncoder().encode(
    [authorization, sessionId, request.headers.get('origin') ?? '', workspaceId].join('\n')
  )
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', material))
  let hex = ''
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0')
  return `${sessionId}:${hex}`
}

/** The kept access for the key, or undefined when none is kept or it lapsed. */
export function readRelayAccess<T>(key: string, now = Date.now()): T | undefined {
  const entry = entries.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= now) {
    entries.delete(key)
    return undefined
  }
  return entry.value as T
}

/** Keeps an allowed access for the key, until the TTL or the session's own expiry. */
export function rememberRelayAccess<T>(
  key: string,
  value: T,
  options: Readonly<{ now?: number; sessionExpiresAt?: number | undefined }> = {}
): void {
  const now = options.now ?? Date.now()
  const expiresAt = Math.min(now + RELAY_ACCESS_TTL_MS, options.sessionExpiresAt ?? Infinity)
  if (expiresAt <= now) return
  entries.delete(key)
  while (entries.size >= RELAY_ACCESS_MAX_ENTRIES) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    entries.delete(oldest)
  }
  entries.set(key, { sessionId: key.slice(0, key.indexOf(':')), expiresAt, value })
}

/** Drops every kept access of a desktop session: on sign-out, revoke and refresh. */
export function forgetRelayAccess(sessionId: string | null | undefined): void {
  if (!sessionId) return
  for (const [key, entry] of entries) if (entry.sessionId === sessionId) entries.delete(key)
}

/** Empties the memo; for tests. */
export function clearRelayAccessCache(): void {
  entries.clear()
}

/** How many accesses are kept; for tests. */
export function relayAccessCacheSize(): number {
  return entries.size
}
