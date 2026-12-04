// The top bar's notifications (the bell): the Needs you items Home shows, in the shared end-edge
// side sheet. The host passes the one list both read, so the bell's count and Home's widget never
// disagree. The sheet rides a lazy chunk that loads on hover, focus or the first open.
import { exclusiveSideSheet } from '@adea-ai/app-ui/lib/side-sheet'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { CornerBadge, cornerBadgeLabel } from '@adea-ai/ui/components/ui/badge'
import type { HomeApproval } from '@adea-ai/workspace-ui/home-view'
import { Bell } from '@lucide/solid'
import { createSignal, Show } from 'solid-js'
import lazyComponent from './lazy-component'

const loadNotificationsSheet = () =>
  import('@adea-ai/workspace-ui/notifications-sheet').then((module) => module.NotificationsSheet)
const NotificationsSheet = lazyComponent(loadNotificationsSheet, { loading: () => null })

/**
 * The bell's accessible name. With a count it carries the badge's text as shown (`9+` past
 * nine), so the visible count stays part of the name.
 */
function notificationsName(count: number): string {
  const label = cornerBadgeLabel(count)
  return label ? `Notifications, ${label} ${count === 1 ? 'needs' : 'need'} you` : 'Notifications'
}

export function NotificationsControl(props: {
  items: readonly HomeApproval[]
  now?: number
  onAnswer(itemId: string, choiceId: string): void
  /** Opens where the item waits; the sheet closes first so it is in view. */
  onOpenItem(itemId: string): void
  /** Told while the sheet is open, so the host can read its sources more often. */
  onOpenChange?(open: boolean): void
}) {
  const [open, setOpen] = createSignal(false)
  const setOpenState = (next: boolean) => {
    setOpen(next)
    props.onOpenChange?.(next)
  }
  // The same guard as Runtime resources: the outside press that dismisses the sheet must not
  // land on the re-exposed trigger and open it again.
  let dismissedAtMs = 0
  const [returnFocus, setReturnFocus] = createSignal<HTMLElement | undefined>()
  const notePriorFocus = (event: PointerEvent) => {
    const active = document.activeElement
    setReturnFocus(
      active instanceof HTMLElement && active !== document.body && active !== event.currentTarget
        ? active
        : undefined
    )
  }
  const toggle = () => {
    if (!open() && Date.now() - dismissedAtMs < 300) return
    setOpenState(!open())
  }
  // One side sheet at a time: Appearance, Runtime resources and Customize Home close this one.
  exclusiveSideSheet(open, () => setOpenState(false))
  const count = () => props.items.length
  return (
    <span class="relative inline-flex">
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-sm"
        data-expanded={open() ? '' : undefined}
        tooltip={open() ? 'Close notifications' : 'Open notifications'}
        tooltipIcon={<Bell aria-hidden="true" />}
        aria-label={notificationsName(count())}
        aria-pressed={open() ? 'true' : 'false'}
        aria-expanded={open() ? 'true' : 'false'}
        onClick={toggle}
        onPointerDown={notePriorFocus}
        onKeyDown={() => setReturnFocus(undefined)}
        onPointerEnter={() => void NotificationsSheet.preload()}
        onFocus={() => void NotificationsSheet.preload()}
      >
        <Bell aria-hidden="true" />
      </ActionButton>
      {/* The same corner count as the sidebar toggle. It wears the accent, not the destructive
          fill: needing you is a prompt, not a failure. */}
      <CornerBadge count={count()} />
      <Show when={open()}>
        <NotificationsSheet
          open
          onOpenChange={(next) => {
            if (next) return
            dismissedAtMs = Date.now()
            setOpenState(false)
          }}
          items={props.items}
          now={props.now}
          onAnswer={props.onAnswer}
          onOpenItem={(itemId) => {
            setOpenState(false)
            props.onOpenItem(itemId)
          }}
          restoreFocusTo={returnFocus()}
        />
      </Show>
    </span>
  )
}
