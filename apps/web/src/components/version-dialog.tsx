import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import type { Accessor } from 'solid-js'
import { createEffect, createSignal, Show } from 'solid-js'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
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

// Defined only by the desktop build (vite.desktop.config.ts); absent from the web build.
declare const __ADEA_DEVELOPER_APP__: boolean | undefined
/** Adea (Dev): the shell runs from the checkout with the UI on the Vite dev server. */
const developerApp = typeof __ADEA_DEVELOPER_APP__ !== 'undefined' && __ADEA_DEVELOPER_APP__

/**
 * Adea (Dev) has no release channel to pick and nothing to install: it follows the
 * GitButler workspace (latest main plus the applied branches) and reloads as it changes.
 */
function DeveloperAppVersion(props: { onOpenChange?: (open: boolean) => void; open?: boolean }) {
  return (
    <ModalDialog
      open={props.open ?? false}
      onClose={() => props.onOpenChange?.(false)}
      title="Adea (Dev)"
      description={`Version ${packageVersion} · Dev (auto)`}
    >
      <div class="flex flex-col gap-3 text-sm text-muted-foreground">
        <p>
          This app runs from your GitButler workspace: the latest main plus every branch you have
          applied. It updates the workspace from main every few minutes, and edits reload in this
          window, so there is nothing to build or install.
        </p>
        <p>
          A branch that conflicts with main is unapplied and announced in a notification. Rebase it,
          then apply it again in GitButler.
        </p>
      </div>
    </ModalDialog>
  )
}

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

  if (developerApp)
    return <DeveloperAppVersion open={props.open} onOpenChange={props.onOpenChange} />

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
