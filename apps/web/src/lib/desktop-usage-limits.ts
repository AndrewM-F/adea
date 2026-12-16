// Plan usage left per subscription, for Home and Settings › Providers. The shell reads each
// provider from the sign-in its own tool keeps on this machine; the renderer never sees a credential.
import type { UsageLimitAccount, UsageLimitsService } from '@adea-ai/workspace-ui/platform'

import { invoke } from './desktop-bridge'

type Reply = { accounts: readonly UsageLimitAccount[] }

export const desktopUsageLimitsService: UsageLimitsService = Object.freeze({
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
})
