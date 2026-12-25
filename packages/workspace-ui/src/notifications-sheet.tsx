/*
 * The top bar's notifications: the same items as Home's Needs you widget (one source, the host's
 * `homeData`), in the side sheet Appearance and Runtime resources use, with more of each item's
 * context and its actions in place. An approval the app can answer (a lead turn, a session or
 * member asking for access, a memory to keep) has its choices here, so it is answered without
 * opening the conversation; everything else opens where it waits.
 */
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@adea-ai/ui/components/ui/sheet'
import { cn } from '@adea-ai/ui/lib/utils'
import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamInboxOps, RoamRequestSource } from '@adea-ai/types/roam/inbox'
import { CircleCheck } from '@lucide/solid'
import { createEffect, createSignal, For, Loading, Match, Show, Switch } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { HarnessTile } from './harness-mark'
import type { HomeApproval } from './home-view'
import { createRoamWaiting } from './roam/waiting'
import { createTickingClock } from './ticking-clock'

/** Loaded only where Pi Roam is in use. */
const RoamRequestInbox = lazy(() =>
  import('./roam/request-inbox').then((module) => ({ default: module.RoamRequestInbox }))
)

/** How long ago, in one short unit: `now`, `4m`, `3h`, `2d`. Undefined when not known. */
export function notificationAge(since: string | undefined, now: number): string | undefined {
  if (!since) return undefined
  const at = Date.parse(since)
  if (!Number.isFinite(at)) return undefined
  const minutes = Math.floor(Math.max(0, now - at) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

export type NotificationsSheetProps = {
  open: boolean
  onOpenChange(open: boolean): void
  /** The Needs you items, newest first; Home's widget shows the same list. */
  items: readonly HomeApproval[]
  /** Something behind the items has never been read: an empty list is not "All clear". */
  unavailable?: boolean
  /** The clock the ages are read against. */
  now?: number
  /** Answers an item in place with one of its choices (Approve, Deny, Save, Reject). */
  onAnswer?(itemId: string, choiceId: string): void
  /** Opens where the item waits (its session, conversation, or Settings page). */
  onOpenItem?(itemId: string): void
  /** This workspace's Pi Roam, while it is in use: its agents' requests are listed too. */
  roam?: RoamConnection<RoamInboxOps>
  /** Opens the conversation a Pi Roam request came from. */
  onOpenRequest?(from: RoamRequestSource): void
  /** Where focus goes when the sheet closes; see `SheetContent`'s `restoreFocusRef`. */
  restoreFocusTo?: HTMLElement | undefined
}

/**
 * Who asks, as its picture: a harness session's app logo (the tile its Dev view tab shows), Octy
 * for the lead, else the asker's initial.
 */
function NotificationAvatar(props: { item: HomeApproval }) {
  return (
    <Switch
      fallback={
        <span
          aria-hidden="true"
          class="flex size-7 items-center justify-center rounded-md bg-primary/15 text-xs font-semibold text-primary"
        >
          {props.item.who.slice(0, 1).toUpperCase()}
        </span>
      }
    >
      <Match when={props.item.harnessId}>
        {(harnessId) => (
          <span aria-hidden="true" class="relative block size-7 shrink-0">
            <HarnessTile harnessId={harnessId()} name={props.item.who} />
          </span>
        )}
      </Match>
      <Match when={props.item.lead}>
        <img
          src={OCTY_FACE_SRC}
          alt=""
          aria-hidden="true"
          draggable={false}
          class="size-7 shrink-0 object-contain"
          data-notification-octy=""
        />
      </Match>
    </Switch>
  )
}

/** One item's row in the list. */
const ROW = '[data-notification]'

export function NotificationsSheet(props: NotificationsSheetProps) {
  // The ages and the times left move on while the sheet stays open.
  const clock = createTickingClock()
  const now = () => props.now ?? clock()
  // Answered items leave the list at once; the next read drops them for good.
  const [answered, setAnswered] = createSignal<ReadonlySet<string>>(new Set())
  const pending = () => props.items.filter((item) => !answered().has(item.id))
  // The host drops an answered item, and puts it back when the answer failed: show it again then.
  createEffect(
    () => props.items.map((item) => item.id),
    (ids) => {
      setAnswered((all) => {
        const kept = [...all].filter((id) => ids.includes(id))
        return kept.length === all.size ? all : new Set(kept)
      })
    }
  )
  const requests = createRoamWaiting(() => props.roam)
  const needed = () => pending().length + (requests() ?? 0)
  /** The header while nothing is listed: an empty list is "nothing" only once all of it was read. */
  const noneNeeded = () => {
    if (props.unavailable || requests.ended()) return 'Couldn’t load what needs you'
    return props.roam && requests() === undefined ? 'Checking what needs you' : 'Nothing needs you'
  }
  const answer = (item: HomeApproval, choiceId: string, row: Element | null) => {
    // The focused row is about to go. The next one takes the focus, not its button: Enter held down
    // must not answer that request too.
    if (row?.contains(document.activeElement)) {
      const rows = [...(row.parentElement?.querySelectorAll<HTMLElement>(ROW) ?? [])]
      const at = rows.indexOf(row as HTMLElement)
      ;(rows[at + 1] ?? rows[at - 1])?.focus({ preventScroll: true })
    }
    setAnswered((all) => new Set([...all, item.id]))
    props.onAnswer?.(item.id, choiceId)
  }
  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent
        side="end"
        closeLabel="Close notifications"
        restoreFocusRef={() => props.restoreFocusTo}
      >
        <SheetHeader>
          <SheetTitle>Notifications</SheetTitle>
          <SheetDescription>
            {needed() === 0 ? noneNeeded() : `${needed()} ${needed() === 1 ? 'needs' : 'need'} you`}
          </SheetDescription>
        </SheetHeader>
        <SheetBody>
          <Show
            when={pending().length}
            fallback={
              <Show when={!props.roam && !props.unavailable}>
                <p
                  class="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground [&_svg]:size-4"
                  data-notifications-empty=""
                >
                  <CircleCheck class="text-success" aria-hidden="true" />
                  All clear
                </p>
              </Show>
            }
          >
            <ItemGroup listLabel="Notifications">
              {/* By id: each read hands over new objects, and a row made again would drop its focus. */}
              <For each={pending()} keyed={(item) => item.id}>
                {(item) => (
                  <ItemGroupEntry
                    variant="outline"
                    data-notification={item().id}
                    tabindex={-1}
                    media={<NotificationAvatar item={item()} />}
                  >
                    <div class="flex min-w-0 items-start gap-2">
                      {/* The whole request is readable where it can be answered. */}
                      <ItemTitle
                        class={cn('min-w-0 flex-1', {
                          'max-h-48 overflow-y-auto whitespace-normal wrap-anywhere':
                            item().choices.length > 0,
                        })}
                        tabindex={item().choices.length > 0 ? 0 : undefined}
                      >
                        {item().title}
                      </ItemTitle>
                      <Show when={notificationAge(item().since, now())}>
                        {(age) => (
                          <span class="shrink-0 text-xs text-muted-foreground tabular-nums">
                            {age()}
                          </span>
                        )}
                      </Show>
                    </div>
                    <ItemDescription>
                      {[item().who, item().detail].filter(Boolean).join(' · ')}
                    </ItemDescription>
                    <div class="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <Show when={item().need}>
                        {(need) => (
                          <Badge variant="warning" size="sm">
                            {need()}
                          </Badge>
                        )}
                      </Show>
                      <span class="flex-1" />
                      <For each={item().choices} keyed={(choice) => choice.id}>
                        {(choice) => (
                          <Button
                            size="xs"
                            class="max-w-full min-w-0"
                            variant={choice().primary ? 'default' : 'outline'}
                            aria-label={`${choice().label}: ${item().title}`}
                            onClick={(event) => {
                              // A double click's second press lands on the row that moved up.
                              if (event.detail > 1) return
                              answer(item(), choice().id, event.currentTarget.closest(ROW))
                            }}
                          >
                            <span class="truncate" title={choice().label}>
                              {choice().label}
                            </span>
                          </Button>
                        )}
                      </For>
                      <Button
                        size="xs"
                        variant={item().choices.length ? 'ghost' : 'outline'}
                        aria-label={`Open ${item().title}`}
                        onClick={() => props.onOpenItem?.(item().id)}
                      >
                        Open
                      </Button>
                    </div>
                  </ItemGroupEntry>
                )}
              </For>
            </ItemGroup>
          </Show>
          <Show when={props.roam}>
            {(roam) => (
              <Loading>
                <RoamRequestInbox roam={roam()} now={now()} onOpen={props.onOpenRequest} />
              </Loading>
            )}
          </Show>
        </SheetBody>
      </SheetContent>
    </Sheet>
  )
}
