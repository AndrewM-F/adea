// Whether a chat could run on Roam with the person's own key. A key that only the Pi host has can't
// be copied, so those chats stay on the host until the person connects the provider for Roam too.
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamProvider, RoamProviderOps } from '@adea-ai/types/roam/providers'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'

/** Without a `type`, any provider will do. */
export const hasUsableRoamKey = (
  providers: readonly Pick<RoamProvider, 'type' | 'set' | 'signInAgain' | 'unreadable'>[],
  type?: string
): boolean =>
  providers.some(
    (each) =>
      each.set &&
      !each.signInAgain &&
      !each.unreadable &&
      (type === undefined || each.type === type)
  )

/** The same, asked once. No answer counts as no key: the chat then stays where it already runs. At
 * the spend cap Roam hides providers, so a missing one says nothing. Such a chat belongs on Roam,
 * where it says that the cap is reached, and must not go on spending elsewhere. */
export function askUsableRoamKey(
  connection: RoamConnection<RoamProviderOps & RoamSpendOps>,
  type?: string,
  waitMs = 5_000
): Promise<boolean> {
  return new Promise((resolve) => {
    let stop: (() => void) | undefined
    const answer = (usable: boolean) => {
      clearTimeout(timer)
      resolve(usable)
      // An event can come before `watch` has returned its stop.
      queueMicrotask(() => stop?.())
    }
    const timer = setTimeout(answer, waitMs, false)
    stop = connection.watch(
      'providers.watch',
      {},
      {
        onEvent: ({ providers }) => {
          if (hasUsableRoamKey(providers, type)) return answer(true)
          connection.call('spend.state', {}).then(
            ({ state }) => answer(state === 'reached'),
            () => answer(false)
          )
        },
        onEnd: () => answer(false),
      }
    )
  })
}
