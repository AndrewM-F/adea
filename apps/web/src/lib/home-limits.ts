/*
 * Home's Usage left: each connected subscription's plan usage, from the desktop shell. It caches for
 * a couple of minutes and answers from its last reading at once, so this poll stays cheap.
 *
 * Settings opens over Home, and there a key is removed or an account is changed: nothing is read
 * meanwhile, and closing it reads at once, so Home does not go on listing the one that is gone.
 */
import { pageAttended, visibleInterval } from '@adea-ai/state/visible-interval'
import type { UsageLimitAccount, UsageLimitsService } from '@adea-ai/workspace-ui/platform'
import { createEffect, createSignal, type Accessor } from 'solid-js'

const HOME_LIMITS_POLL_MS = 30_000

/** The accounts, read while `watched` names a service (Home is open). Undefined until a first read. */
export function createHomeLimits(
  watched: Accessor<Pick<UsageLimitsService, 'read'> | undefined>,
  settingsOpen: Accessor<boolean>
): Accessor<readonly UsageLimitAccount[] | undefined> {
  const [limits, setLimits] = createSignal<readonly UsageLimitAccount[]>()
  createEffect(
    () => (settingsOpen() ? undefined : watched()),
    (service) => {
      if (!service) return
      let cancelled = false
      const read = () =>
        service
          .read()
          .then((accounts) => !cancelled && setLimits(accounts))
          // A failed first read still ends Usage left's wait: it offers Connect.
          .catch(() => !cancelled && setLimits((previous) => previous ?? []))
      if (pageAttended()) void read()
      const stop = visibleInterval(read, HOME_LIMITS_POLL_MS)
      return () => {
        cancelled = true
        stop()
      }
    }
  )
  return limits
}
