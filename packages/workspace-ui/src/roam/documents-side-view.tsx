/* The documents of a session, beside its conversation. */
import type { RoamDocumentOps } from '@adea-ai/types/roam/documents'
import type { JSX } from '@solidjs/web'

import type { RoamViewProps } from './areas'
import { RoamDocuments } from './documents'

export function RoamDocumentsSideView(props: RoamViewProps<RoamDocumentOps>): JSX.Element {
  return (
    // The list and the editor scroll on their own and reach the edges, over the panel's padding.
    <div class="relative h-full">
      <div class="absolute -inset-x-4 -inset-y-3 flex">
        <RoamDocuments connection={props.roam} workspace={props.session} />
      </div>
    </div>
  )
}
