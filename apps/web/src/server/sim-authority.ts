import type { AgentHqDatabase } from '@adea-ai/db'

import { SIM_SURFACES, type SimSurface } from '../lib/sim-host-contract'

/**
 * The launch authority the separately hosted Agent Sim Worker calls over a Service Binding.
 *
 * Codes, sessions and grants stay in the app database, under the same row locks that tie them to
 * live membership, the allowlist and workspace archive and deletion. The Sim Worker holds no
 * database connection or credential: it reaches these methods only through its `SIM_AUTHORITY`
 * binding to the `SimAuthority` entrypoint, which no public route exposes. None of them issues a
 * code; only the app's own launch route does that, after authenticating the account.
 *
 * Every argument is validated here, because the binding is a trust boundary of its own.
 */

const CODE = /^[A-Za-z0-9_-]{32,128}$/
const BRIDGE_ID = /^[A-Za-z0-9_-]{16,64}$/
const SESSION = /^[A-Za-z0-9_-]{32,128}$/
const WORKSPACE_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const MAX_ORIGIN = 256

type Presented = Readonly<{ bridgeId: string; origin: string }>
type Session = Readonly<{ value: string; expiresAt: number }>
type Redemption =
  | Readonly<{ ok: true; surface: SimSurface }>
  | Readonly<{ ok: false; reason: 'unknown' | 'code_expired' | 'code_used' | 'origin_refused' }>
type SessionContext = Readonly<{ workspaceId: string; surface: SimSurface; expiresAt: number }>
type Scope = Readonly<{ workspaceId: string; surface: SimSurface }>

export type SimAuthorityDatabaseAdapters = Pick<
  typeof import('@adea-ai/db'),
  | 'createSimAllowlistLookup'
  | 'createSimRedemptionStore'
  | 'createSimSessionLookup'
  | 'withSimSessionAsset'
>

export type SimAuthority = Readonly<{
  redeemAndSave(
    code: unknown,
    presented: unknown,
    now: unknown,
    session: unknown
  ): Promise<Redemption>
  sessionContext(value: unknown): Promise<SessionContext | null>
  allowlisted(scope: unknown): Promise<boolean>
  sessionLive(value: unknown, scope: unknown): Promise<boolean>
}>

const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === 'string' && pattern.test(value)

function presentation(value: unknown): Presented | null {
  if (!value || typeof value !== 'object') return null
  const { bridgeId, origin } = value as Record<string, unknown>
  if (!matches(bridgeId, BRIDGE_ID)) return null
  if (typeof origin !== 'string' || origin.length > MAX_ORIGIN) return null
  try {
    if (new URL(origin).origin !== origin) return null
  } catch {
    return null
  }
  return { bridgeId, origin }
}

function session(value: unknown): Session | null {
  if (!value || typeof value !== 'object') return null
  const { value: secret, expiresAt } = value as Record<string, unknown>
  if (!matches(secret, SESSION)) return null
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null
  return { value: secret, expiresAt }
}

function scope(value: unknown): Scope | null {
  if (!value || typeof value !== 'object') return null
  const { workspaceId, surface } = value as Record<string, unknown>
  if (!matches(workspaceId, WORKSPACE_ID)) return null
  const known = SIM_SURFACES.find((item) => item === surface)
  return known ? { workspaceId, surface: known } : null
}

/** The authority over one database. Malformed arguments are refused as unknown or not live. */
export function createSimAuthority(
  database: AgentHqDatabase,
  adapters: SimAuthorityDatabaseAdapters,
  now: () => number = Date.now
): SimAuthority {
  const codes = adapters.createSimRedemptionStore(database, true)
  const sessions = adapters.createSimSessionLookup(database, now, true)
  const allowlist = adapters.createSimAllowlistLookup(database)
  return {
    async redeemAndSave(code, presented, at, saved) {
      const where = presentation(presented)
      const next = session(saved)
      if (!matches(code, CODE) || !where || !next) return { ok: false, reason: 'unknown' }
      if (typeof at !== 'number' || !Number.isFinite(at))
        return { ok: false, reason: 'code_expired' }
      return codes.redeemAndSave(code, where, at, next)
    },
    async sessionContext(value) {
      if (!matches(value, SESSION)) return null
      const found = await sessions(value)
      return found
        ? { workspaceId: found.workspaceId, surface: found.surface, expiresAt: found.expiresAt }
        : null
    },
    async allowlisted(value) {
      const granted = scope(value)
      return granted ? (await allowlist(granted)) === true : false
    },
    async sessionLive(value, requested) {
      const granted = scope(requested)
      if (!matches(value, SESSION) || !granted) return false
      // The same authority fence the private read used to hold, taken for the check alone. The Sim
      // Worker checks again after its read, so a revocation that commits during the read wins.
      const live = await adapters.withSimSessionAsset(
        database,
        value,
        granted.workspaceId,
        granted.surface,
        async () => true
      )
      return live === true
    },
  }
}
