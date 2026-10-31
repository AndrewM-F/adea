import { WorkerEntrypoint } from 'cloudflare:workers'

import { createSimAuthority, type SimAuthority } from '../server/sim-authority'
import { applicationDatabase } from '../server/database'
import { withRequestScope } from '../server/request-scope'
import { captureWorkerBindings, hydrateSecretStoreBindings } from '../server/worker-bindings'

/**
 * RPC entrypoint for the hosted Agent Sim Worker's `SIM_AUTHORITY` Service Binding. It has no
 * `fetch`, so nothing on octy.ink routes to it; only a Worker in this account bound to the
 * `SimAuthority` entrypoint can call it. Each call runs in its own request scope, so its database
 * connection closes when the call returns.
 */
export class SimAuthorityEntrypoint extends WorkerEntrypoint {
  async #call<T>(work: (authority: SimAuthority) => Promise<T>): Promise<T> {
    captureWorkerBindings(this.env)
    await hydrateSecretStoreBindings(this.env)
    return withRequestScope(async () => {
      const adapters = await import('@adea-ai/db')
      return work(createSimAuthority(applicationDatabase(), adapters))
    })
  }

  redeemAndSave(code: unknown, presented: unknown, now: unknown, session: unknown) {
    return this.#call((authority) => authority.redeemAndSave(code, presented, now, session))
  }

  sessionContext(value: unknown) {
    return this.#call((authority) => authority.sessionContext(value))
  }

  allowlisted(scope: unknown) {
    return this.#call((authority) => authority.allowlisted(scope))
  }

  sessionLive(value: unknown, scope: unknown) {
    return this.#call((authority) => authority.sessionLive(value, scope))
  }
}
