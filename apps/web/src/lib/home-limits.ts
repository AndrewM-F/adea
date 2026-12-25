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
import { createHomeRead } from './home-reads'

const HOME_LIMITS_POLL_MS = 30_000

/**
 * The accounts, read while `watched` names a service (Home is open). Undefined until a first read;
 * `failed` when that one did not succeed.
 */
export function createHomeLimits(
  watched: Accessor<Pick<UsageLimitsService, 'read'> | undefined>,
  settingsOpen: Accessor<boolean>
): Accessor<readonly UsageLimitAccount[] | 'failed' | undefined> {
  const [limits, setLimits] = createSignal<readonly UsageLimitAccount[] | 'failed'>()
  createEffect(
    () => (settingsOpen() ? undefined : watched()),
    (service) => {
      if (!service) return
      let cancelled = false
      let shown = 0
      const read = createHomeRead((turn) =>
        service
          .read()
          .then((accounts) => {
            if (cancelled || turn < shown) return
            shown = turn
            setLimits(accounts)
          })
          .catch(() => !cancelled && setLimits((previous) => previous ?? 'failed'))
      )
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
