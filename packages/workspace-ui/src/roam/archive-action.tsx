/* The archived conversations button of Agent view's Conversations section. */
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Archive } from '@lucide/solid'
import { createSignal, Show } from 'solid-js'

import type { RoamHost } from './session-host'
import { RoamArchivedDialog } from './session-row-menu'

export function RoamArchiveAction(props: {
  host: Pick<RoamHost, 'roam'>
  tooltips?: boolean
  touchTarget?: 'comfortable'
}) {
  const [archive, setArchive] = createSignal(false)
  return (
    <>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-xs"
        touchTarget={props.touchTarget}
        aria-label="Archived conversations"
        tooltip={props.tooltips === false ? undefined : 'Archived conversations'}
        onClick={() => setArchive(true)}
      >
        <Archive aria-hidden="true" />
      </ActionButton>
      <Show when={archive() && props.host.roam()}>
        {(connection) => (
          <RoamArchivedDialog roam={connection()} onClose={() => setArchive(false)} />
        )}
      </Show>
    </>
  )
}
