import type { RoamCaller } from '@adea-ai/types/roam/canvas'
import { Avatar, AvatarFallback } from '@adea-ai/ui/components/ui/avatar'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { For, Show } from 'solid-js'

import { sameCaller } from './board-model'

const SHOWN = 4

/** Who else has this open: each person or agent once, however many windows they have. */
export function RoamPeople(props: {
  label: string
  views: readonly Readonly<{ by: RoamCaller; name: string }>[]
}) {
  const people = () =>
    props.views.filter(
      (view, at) => props.views.findIndex((one) => sameCaller(one.by, view.by)) === at
    )
  return (
    <div class="flex items-center gap-1" role="group" aria-label={props.label}>
      <For each={people().slice(0, SHOWN)}>
        {(one) => (
          <Avatar size="sm" title={one.name || 'Agent'}>
            <AvatarFallback name={one.name || 'Agent'} />
          </Avatar>
        )}
      </For>
      <Show when={people().length > SHOWN}>
        <Badge variant="secondary">+{people().length - SHOWN}</Badge>
      </Show>
    </div>
  )
}
