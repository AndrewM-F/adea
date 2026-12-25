// The setup card on Home, while the workspace's chats run on Roam.
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam/host'
import type { RoamSetupOps } from '@adea-ai/types/roam/setup'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import { createEffect, createSignal, Loading, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import { openRoamSession } from './session-host'

const RoamSetupCard = lazy(() =>
  import('./setup-card').then((module) => ({ default: module.RoamSetupCard }))
)

export function RoamHomeSetup(props: {
  /** The workspace's Roam, undefined while its chats do not run there. */
  roam: RoamConnection<RoamSetupOps & RoamSpendOps> | undefined
  workspaceId: string
  /** This computer's Pi Roam, to say so when it didn't start. */
  host?: (action: RoamHostAction) => Promise<RoamHostStatus>
  onConnectProvider: () => void
  /** Shows Agent view, which opens the session asked for. */
  onShowAgent: () => void
}) {
  const [online, setOnline] = createSignal(navigator.onLine)
  createEffect(
    () => setOnline,
    (update) => {
      const read = () => update(navigator.onLine)
      window.addEventListener('online', read)
      window.addEventListener('offline', read)
      return () => {
        window.removeEventListener('online', read)
        window.removeEventListener('offline', read)
      }
    }
  )
  return (
    <Show when={props.roam}>
      {(roam) => (
        <Loading fallback={null}>
          <RoamSetupCard
            connection={roam()}
            online={online()}
            host={props.host}
            onConnectProvider={props.onConnectProvider}
            onOpenSession={(session) => {
              openRoamSession(props.workspaceId, { session })
              props.onShowAgent()
            }}
          />
        </Loading>
      )}
    </Show>
  )
}
