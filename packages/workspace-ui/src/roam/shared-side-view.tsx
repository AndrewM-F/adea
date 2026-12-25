/** The boards, widgets and previews of a session, as a view beside its conversation. */
import type { RoamPlaceOps } from '@adea-ai/types/roam/place'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { createEffect, createSignal, Show } from 'solid-js'

import type { RoamViewProps } from './areas'
import { followRoamOp } from './session-follow'
import { RoamSharedContent, type RoamSharedOps } from './shared-content'

export type RoamSharedSideOps = RoamSharedOps & RoamPlaceOps & RoamSpendOps

export function RoamSharedSideView(props: RoamViewProps<RoamSharedSideOps>) {
  const [person, setPerson] = createSignal<string>()
  createEffect(
    () => props.roam,
    (roam) => {
      let current = true
      roam.call('roam.identity', {}).then(
        ({ personId }) => {
          if (current) setPerson(personId)
        },
        // Without it a board only shows the person's own cursor and name like everyone else's.
        () => {
          if (current) setPerson('')
        }
      )
      return () => {
        current = false
      }
    }
  )
  // The bridge refuses a run unless this person's own spending is counted and below their limit.
  const spend = followRoamOp(
    () => props.roam,
    'spend.watch',
    () => ({})
  )
  return (
    <Show
      when={person() !== undefined}
      fallback={<LoadingBar label="Opening what is shared here" />}
    >
      <RoamSharedContent
        roam={props.roam}
        workspace={props.session}
        person={person() ?? ''}
        agentRuns={!spend.ended() && spend.value()?.state === 'open'}
        // The desktop hands a new window to the system browser.
        openPreview={(url) => void window.open(url, '_blank', 'noopener,noreferrer')}
      />
    </Show>
  )
}
