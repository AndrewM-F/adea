// The workspace-wide runtime-resources control (#424). It lives in the shared
// top bar so the action is available by default on every view; the Dev entry
// no longer carries its own trigger. The sheet — and the Dev runtime seam it
// needs — rides a lazy chunk that loads on the first open, so the top bar
// pays only this button.
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { exclusiveSideSheet } from '@adea-ai/app-ui/lib/side-sheet'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Gauge } from '@lucide/solid'
import { createSignal, onSettled, Show } from 'solid-js'
import { useWorkspaceState } from '@adea-ai/state'
import lazyComponent from './lazy-component'

// The sheet and its pane are two chunks. The sheet mounts as soon as its own (small) chunk is
// here, open on its pending shape, and the pane takes that panel's place when its chunk lands
// (Mac check of !885: waiting for both before mounting held the click for a second or two). The
// pane starts loading with the sheet, not after it.
const loadResourcesSheet = () =>
  import('@adea-ai/dev-view/resources/sheet').then((module) => {
    void module.preloadResourcesPane().catch(() => undefined)
    return module.ResourcesSheet
  })
const ResourcesSheet = lazyComponent(loadResourcesSheet, {
  loading: () => null,
  dismiss: (props) => props.onClose(),
})
let prefetched: Promise<unknown> | undefined
/** The latest the idle prefetch waits after the top bar shows. */
const PREFETCH_IDLE_TIMEOUT_MS = 4_000
// Hover or focus on the trigger starts the download, and so does the first idle moment after the
// top bar shows, so even a first click (or a keyboard press) opens at once.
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
  onSettled(() => {
    const idle = globalThis.requestIdleCallback
    if (typeof idle === 'function') {
      const handle = idle(prefetchResourcesSheet, { timeout: PREFETCH_IDLE_TIMEOUT_MS })
      return () => globalThis.cancelIdleCallback?.(handle)
    }
    const timer = setTimeout(prefetchResourcesSheet, PREFETCH_IDLE_TIMEOUT_MS)
    return () => clearTimeout(timer)
  })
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
