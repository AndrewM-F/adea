import type { SimSurface } from '../lib/sim-host-contract'
import type { SimWorkerStores } from './sim-worker-composition'

/**
 * The app's `SimAuthority` entrypoint as the hosted Sim Worker sees it through its Service Binding.
 * Every answer comes from the app database; this Worker holds no connection or credential.
 */
export type SimAuthorityBinding = Readonly<{
  redeemAndSave(
    code: string,
    presented: Readonly<{ bridgeId: string; origin: string }>,
    now: number,
    session: Readonly<{ value: string; expiresAt: number }>
  ): Promise<
    | Readonly<{ ok: true; surface: SimSurface }>
    | Readonly<{ ok: false; reason: 'unknown' | 'code_expired' | 'code_used' | 'origin_refused' }>
  >
  sessionContext(
    value: string
  ): Promise<Readonly<{ workspaceId: string; surface: SimSurface; expiresAt: number }> | null>
  allowlisted(scope: Readonly<{ workspaceId: string; surface: string }>): Promise<boolean>
  sessionLive(
    value: string,
    scope: Readonly<{ workspaceId: string; surface: SimSurface }>
  ): Promise<boolean>
}>

export function isSimAuthorityBinding(value: unknown): value is SimAuthorityBinding {
  if (!value || typeof value !== 'object') return false
  const binding = value as Record<string, unknown>
  return ['redeemAndSave', 'sessionContext', 'allowlisted', 'sessionLive'].every(
    (name) => typeof binding[name] === 'function'
  )
}

/**
 * The service ports over the authority binding. A private read is served only when the session is
 * live both before and after the bytes are read, so a revocation that commits while the read is in
 * flight (membership removal, allowlist withdrawal, archive or deletion) still refuses the asset.
 */
export function openSimAuthorityStores(authority: SimAuthorityBinding): SimWorkerStores {
  return {
    store: {
      issue() {
        throw new Error('The hosted Sim service redeems codes; only the Adea backend issues them')
      },
      redeem() {
        throw new Error('The hosted Sim service redeems codes only together with their session')
      },
      redeemAndSave: (code, presented, now, session) =>
        authority.redeemAndSave(code, presented, now, session),
    },
    sessions: (value) => authority.sessionContext(value),
    allowlist: (scope) => authority.allowlisted(scope),
    withSessionAsset: async (value, scope, read) => {
      if (!(await authority.sessionLive(value, scope))) return null
      const asset = await read()
      if (!asset) return null
      return (await authority.sessionLive(value, scope)) ? asset : null
    },
    close: () => undefined,
  }
}
