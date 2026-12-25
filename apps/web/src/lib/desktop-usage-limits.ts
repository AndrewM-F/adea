// Plan usage left per subscription, for Home and Settings › Providers. The shell reads each
// provider from the sign-in its own tool keeps on this machine; the renderer never sees a credential.
//
// The person's other machines (adea#403) are read through the Dev Runtime's machine list: each
// machine this app may read answers `peer.usage.limits` with its own latest rows, over its direct
// pairing (the shell seals it) or the account relay (the peer router sends it).
import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { DevOperation, PeerMachine } from '@adea-ai/types/dev-runtime'
import { PEER_USAGE_LIMITS_OPERATION } from '@adea-ai/types/peer-usage-limits'
import { createMachineUsageReader } from '@adea-ai/workspace-ui/machine-usage'
import type { UsageLimitAccount, UsageLimitsService } from '@adea-ai/workspace-ui/platform'

import { invoke } from './desktop-bridge'

type Reply = { accounts: readonly UsageLimitAccount[] }

const localService: UsageLimitsService = Object.freeze({
  read: async (options) =>
    (await invoke<Reply>('usage_limits_read', { refresh: options?.refresh === true })).accounts,
  connect: async (provider, connected, key, profileId) =>
    (
      await invoke<Reply>('usage_limits_connect', {
        provider,
        connected,
        ...(key !== undefined ? { key } : {}),
        ...(profileId !== undefined ? { profileId } : {}),
      })
    ).accounts,
  renew: async (provider) => (await invoke<Reply>('usage_limits_renew', { provider })).accounts,
  cancelRenew: async (provider) => {
    await invoke<unknown>('usage_limits_cancel_renew', { provider })
  },
})

/** This machine's usage limits, and the other machines' through `runtime`'s machine list. */
export function createDesktopUsageLimitsService(runtime: DevRuntimeService): UsageLimitsService {
  const execute = async (operation: DevOperation, body: Record<string, unknown>) => {
    await runtime.ready?.catch(() => undefined)
    const scope = runtime.preferenceScope?.()
    // No bound runtime: no machine to read, which is not an error.
    if (runtime.state().status !== 'ready' || !scope) return undefined
    const reply = await runtime.execute(buildDevCommand({ operation, scope, body }))
    if (!reply.ok) throw reply.error
    return reply.value
  }
  const machines = createMachineUsageReader({
    list: async (refresh) => {
      const page = (await execute('dev.peer.list', refresh ? { refresh: true } : {})) as
        | { items?: readonly PeerMachine[] }
        | undefined
      return page?.items ?? []
    },
    ask: (machineId) =>
      execute('dev.peer.exec', {
        machineId,
        peerOperation: PEER_USAGE_LIMITS_OPERATION,
        body: {},
      }),
  })
  return Object.freeze({ ...localService, machines })
}
