import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import type { Accessor } from 'solid-js'
import { createEffect, createSignal, Show } from 'solid-js'
import { noteUpdatePhase } from '@adea-ai/workspace-ui/update-pending'
import type { UpdatesService } from '@adea-ai/workspace-ui/platform'
import lazyComponent from './lazy-component'

import { createDesktopUpdateAdapter } from '../lib/desktop-update'
import { version as packageVersion } from '../../package.json'

// Deferred like the dialog itself: the boot graph only carries the badge seed
// until the user first opens Version & updates.
const ApplicationUpdateSurface = lazyComponent(() =>
  import('@adea-ai/app-framework/update-surface').then((module) => module.ApplicationUpdateSurface)
)

// The shell answers in snake_case; the framework adapter checks each answer and
// maps it to the shared dialog's state.
const desktopUpdateAdapter = createDesktopUpdateAdapter()

/** Adea's names for the release channels: the pre-release feed ships daily. */
const channelLabels = { 'pre-release': 'Daily' } as const

export function VersionDialog(props: {
  channelService?: UpdatesService
  onOpenChange?: (open: boolean) => void
  open?: boolean
  restoreFocusRef?: Accessor<HTMLElement | undefined>
}) {
  // Keep the native status/badge probe owned by DesktopWorkspaceEntry. Load
  // the visual updater only once the user opens it, then keep that same
  // mounted component across closes so reopen state and focus behavior match
  // the eagerly-mounted dialog.
  const [hasOpened, setHasOpened] = createSignal(props.open ?? false)
  createEffect(() => {
    if (props.open) setHasOpened(true)
  })

  return (
    <Show when={hasOpened()}>
      <ApplicationUpdateSurface
        adapter={desktopUpdateAdapter}
        identity={{ name: 'ADEA', icon: OCTY_FACE_SRC, version: packageVersion }}
        channel={props.channelService}
        channelLabels={channelLabels}
        // Every updater answer feeds the rail's pending-update dot: the dialog
        // owns the only update-checker, so the badge never runs a second one.
        onUpdateState={(state) => noteUpdatePhase(state.phase)}
        open={props.open ?? false}
        onOpenChange={props.onOpenChange}
        restoreFocusRef={props.restoreFocusRef}
      />
    </Show>
  )
}
