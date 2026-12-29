import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import type { Accessor } from 'solid-js'
import { createEffect, createMemo, createSignal, Show } from 'solid-js'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { noteUpdatePhase } from '@adea-ai/workspace-ui/update-pending'
import type { UpdatesService } from '@adea-ai/workspace-ui/platform'
import lazyComponent from './lazy-component'

import { createDesktopUpdateAdapter } from '../lib/desktop-update'
import {
  devPullStatus,
  pullLatestDev,
  type DevPullResult,
  type DevPullStatus,
} from '../lib/dev-pull'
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
/** Adea (Dev): the shell runs from the main worktree with the UI on the Vite dev server. */
const developerApp = typeof __ADEA_DEVELOPER_APP__ !== 'undefined' && __ADEA_DEVELOPER_APP__

/** Long enough for the dev server to notice the new files before the document reloads. */
const RELOAD_DELAY_MS = 1_200

/**
 * Adea (Dev) has no release channel to pick and nothing to install: its worktree tracks
 * `origin/main`, re-pulls on every launch, and reloads as files change. The one action
 * here is the in-app pull, so the app can reach main without a relaunch.
 */
function DeveloperAppVersion(props: { onOpenChange?: (open: boolean) => void; open?: boolean }) {
  const [busy, setBusy] = createSignal(false)
  const [result, setResult] = createSignal<DevPullResult>()
  // The pull's outcome floats as a toast rather than a line that pushes the dialog's rows down.
  createNoticeToast(
    () => {
      const answer = result()
      return answer?.ok
        ? `Updated to ${(answer.to ?? '').slice(0, 7)} (${answer.commits ?? 0} commits)`
        : undefined
    },
    { key: 'dev-pull-done', tone: 'success' }
  )
  createNoticeToast(() => (result()?.ok === false ? result()?.message : undefined), {
    key: 'dev-pull-failed',
  })
  // Pull is offered only when origin/main is ahead; the count is read each time the dialog opens.
  const [status, setStatus] = createSignal<DevPullStatus | 'checking'>()
  createEffect(
    () => props.open,
    (open) => {
      if (!open) return
      setStatus('checking')
      devPullStatus().then(setStatus, () => setStatus({ message: 'Could not check origin/main.' }))
    }
  )
  const behind = () => {
    const current = status()
    return current && current !== 'checking' ? current.behind : undefined
  }

  const restarting = () => {
    const next = result()?.scheduledRestart
    return next === 'shell' || next === 'full'
  }

  const pull = async () => {
    if (busy()) return
    setBusy(true)
    setResult(undefined)
    try {
      const answer = await pullLatestDev()
      setResult(answer)
      if (answer.ok) {
        // A restarting shell takes this window with it; it stays busy until then.
        if (answer.scheduledRestart === 'shell' || answer.scheduledRestart === 'full') return
        // The files under the dev server were just replaced: let it settle, then reload so the
        // dialog comes back over a clean document.
        setTimeout(() => window.location.reload(), RELOAD_DELAY_MS)
      } else setBusy(false)
    } catch {
      setResult({ ok: false, message: 'The desktop shell could not pull; try again.' })
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      open={props.open ?? false}
      onClose={() => props.onOpenChange?.(false)}
      title="Adea (Dev)"
      description={`Version ${packageVersion} · Dev (main worktree)`}
    >
      <div class="flex flex-col gap-3 text-sm text-muted-foreground">
        <p>
          This app runs from a git worktree of main: it pulls origin/main on every launch, and edits
          reload in this window. There is nothing to build or install here.
        </p>
        <Show when={!result()}>
          <Show
            when={status() !== 'checking' && status() !== undefined}
            fallback={<Spinner size="inline" label="Checking origin/main" />}
          >
            <p role="status" class="text-sm">
              {behind() === 0
                ? 'Up to date with origin/main.'
                : behind() !== undefined
                  ? `${behind()} new commit${behind() === 1 ? '' : 's'} on origin/main.`
                  : ((status() as DevPullStatus).message ?? 'Could not check origin/main.')}
            </p>
          </Show>
        </Show>
        <Show when={busy() || (behind() ?? 0) > 0}>
          <div class="flex justify-end">
            <Button variant="outline" disabled={busy()} onClick={() => void pull()}>
              <Show when={busy()}>
                <Spinner size="inline" label={false} />
              </Show>
              {restarting() ? 'Restarting' : 'Pull latest changes'}
            </Button>
          </div>
        </Show>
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
  const hasOpened = createMemo<boolean>((opened) => opened === true || props.open === true)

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
