/* The files of one Roam session, beside its conversation: they open where the agent works. */
import type { RoamFilesOps } from '@adea-ai/types/roam/files'
import type { RoamSessionOps } from '@adea-ai/types/roam/sessions'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { createEffect, createSignal, Show } from 'solid-js'

import type { RoamViewProps } from './areas'
import { RoamFilesPane } from './files-pane'
import { followRoamOp } from './session-follow'

export function RoamSessionFiles(props: RoamViewProps<RoamFilesOps & RoamSessionOps>) {
  // Read once: a later move of the agent must not take away what someone is reading.
  const [start, setStart] = createSignal<Readonly<{ machine?: string; folder?: string }>>()
  const agent = followRoamOp(
    () => props.roam,
    'sessions.agent',
    () => (start() ? undefined : { session: props.session })
  )
  createEffect(
    () => {
      const now = agent.value()
      if (!now) return agent.ended() ? {} : undefined
      const worker = now.subagents.find(({ conversation }) => conversation === props.conversation)
      return (worker ?? now).location ?? {}
    },
    (place) => {
      if (place) setStart((held) => held ?? place)
    }
  )
  return (
    // The files scroll on their own and reach the edges, over the panel's padding.
    <div class="relative h-full">
      <div class="absolute -inset-x-4 -inset-y-3">
        <Show when={start()} fallback={<LoadingBar label="Loading files" />}>
          {(at) => (
            <RoamFilesPane
              roam={props.roam}
              workspace={props.session}
              machine={at().machine}
              folder={at().folder}
              runs={props.runs}
            />
          )}
        </Show>
      </div>
    </div>
  )
}
