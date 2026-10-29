import type { Accessor } from 'solid-js'
import { createEffect, createSignal, Show } from 'solid-js'
import { nativeUpdateAdapter } from '@adea-ai/app-framework/update-adapter'
import { noteUpdatePhase } from '@adea-ai/workspace-ui/update-pending'
import type { UpdatesService } from '@adea-ai/workspace-ui/platform'
import lazyComponent from './lazy-component'

import {
  checkDesktopUpdate,
  getDesktopUpdateStatus,
  installDesktopUpdate,
  isDesktopRuntime,
} from '../lib/desktop-update'
import { withSyntheticDownloadProgress } from '../lib/desktop-update-progress'
import { version as packageVersion } from '../../package.json'

// Deferred like the dialog itself: the boot graph only carries the badge seed
// until the user first opens Version & updates.
const ApplicationUpdateSurface = lazyComponent(() =>
  import('@adea-ai/app-framework/update-surface').then((module) => module.ApplicationUpdateSurface)
)

// The shell answers in snake_case; the framework bridge maps it to the shared
// dialog's state and drops per-release notes, so that section stays hidden.
const desktopUpdateAdapter = nativeUpdateAdapter({
  ...withSyntheticDownloadProgress({
    check: checkDesktopUpdate,
    getStatus: getDesktopUpdateStatus,
    install: installDesktopUpdate,
  }),
  isDesktopRuntime,
  // The dialog polls status during a native install; without a poll interval
  // it never learns about progress between install start and end.
  pollIntervalMs: 400,
})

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
        identity={{ name: 'Adea', icon: '/icon.svg', version: packageVersion }}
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
