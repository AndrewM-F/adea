// The workspace-wide runtime-resources control (#424). It lives in the shared
// top bar so the action is available by default on every view; the Dev entry
// no longer carries its own trigger. The sheet — and the Dev runtime seam it
// needs — rides a lazy chunk that loads on the first open, so the top bar
// pays only this button.
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { exclusiveSideSheet } from '@adea-ai/app-ui/lib/side-sheet'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Gauge } from '@lucide/solid'
import { createSignal, Show } from 'solid-js'
import { useWorkspaceState } from '@adea-ai/state'
import lazyComponent from './lazy-component'

// The sheet and its pane are two chunks; both load before the sheet mounts so
// it opens once and stays open (a pane chunk that arrived after the pending
// sheet swapped in a second panel, which read as close and reopen).
const loadResourcesSheet = () =>
  import('@adea-ai/dev-view/resources/sheet').then(async (module) => {
    await module.preloadResourcesPane()
    return module.ResourcesSheet
  })
const ResourcesSheet = lazyComponent(loadResourcesSheet, { loading: () => null })
let prefetched: Promise<unknown> | undefined
// Hover or focus on the trigger starts the download, so the click opens at once.
const prefetchResourcesSheet = () => {
  prefetched ??= loadResourcesSheet().catch(() => {
    prefetched = undefined
  })
}

export function RuntimeResourcesControl(props: {
  runtime?: DevRuntimeService
  /** The desktop shell's external-link hand-off; the web opens a tab. */
  openExternal?: (url: string) => Promise<void>
  /** The desktop shell's native folder picker, for adding a folder to search. */
  pickFolder?: () => Promise<string | null | undefined>
  /** Focuses a runtime session in the Dev view, for a server's "Go to session". */
  onOpenSession?: (target: { runtimeSessionId: string; projectId?: string }) => void
}) {
  const [open, setOpen] = createSignal(false)
  // The selected session is presentation state shared across views, so the
  // sheet scopes to the same session the Dev surfaces show.
  const runtimeSessionId = useWorkspaceState((state) => state.selectedRuntimeSessionId)
  // The sheet is a modal dialog: its overlay dismisses on the outside
  // pointerdown before the click sequence reaches this trigger, so the very
  // click that closes the sheet would land on the re-exposed trigger and
  // instantly re-open it. Swallow clicks for a beat after a dismissal — the
  // dismissing click already said "close".
  let dismissedAtMs = 0
  // What had focus before the button was pressed: a pointer press focuses the button first, so
  // the sheet would hand focus back to it on close and a Dev terminal would lose it.
  const [returnFocus, setReturnFocus] = createSignal<HTMLElement | undefined>()
  const notePriorFocus = (event: PointerEvent) => {
    const active = document.activeElement
    setReturnFocus(
      active instanceof HTMLElement && active !== document.body && active !== event.currentTarget
        ? active
        : undefined
    )
  }
  const close = () => {
    dismissedAtMs = Date.now()
    setOpen(false)
  }
  const toggle = () => {
    if (!open() && Date.now() - dismissedAtMs < 300) return
    setOpen(!open())
  }
  // Opening Appearance or Customize Home closes this sheet, and opening this one closes them.
  exclusiveSideSheet(open, () => setOpen(false))
  return (
    <>
      <ActionButton
        type="button"
        variant="toolbar"
        size="icon-sm"
        data-expanded={open() ? '' : undefined}
        tooltip={open() ? 'Close runtime resources' : 'Open runtime resources'}
        tooltipIcon={<Gauge aria-hidden="true" />}
        aria-label="Runtime resources"
        aria-pressed={open() ? 'true' : 'false'}
        aria-expanded={open() ? 'true' : 'false'}
        onClick={toggle}
        onPointerDown={notePriorFocus}
        onKeyDown={() => setReturnFocus(undefined)}
        onPointerEnter={prefetchResourcesSheet}
        onFocus={prefetchResourcesSheet}
      >
        <Gauge aria-hidden="true" />
      </ActionButton>
      <Show when={open()}>
        <ResourcesSheet
          runtime={props.runtime}
          runtimeSessionId={runtimeSessionId() || undefined}
          openExternal={props.openExternal}
          pickFolder={props.pickFolder}
          onOpenSession={props.onOpenSession}
          restoreFocusTo={returnFocus()}
          onClose={close}
        />
      </Show>
    </>
  )
}
