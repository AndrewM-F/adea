import { createEffect, createMemo, createSignal, onCleanup, Show, type Accessor } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { QueueFollowUps, type QueueFollowUp } from '@adea-ai/ui/components/composites/queue'
import { Button } from '@adea-ai/ui/components/ui/button'
import { dismissNotice, notify } from '@adea-ai/app-ui/lib/notify'

import {
  canDeliverNext,
  createFollowUpQueueController,
  followUpDeliveryText,
  followUpLastDeliveryText,
  type FollowUpIdentity,
  type FollowUpQueuePort,
  type FollowUpQueueView,
} from './model'
import { cachedByObject } from './chat-render-projections'

/**
 * What the composer needs from a session's queued-message controller. The view is a signal so
 * the surface follows the host's snapshot rather than anything this component remembers.
 */
export type FollowUpsBinding = Readonly<{
  view: Accessor<FollowUpQueueView>
  enqueue(text: string): Promise<boolean>
  remove(messageId: string): Promise<boolean>
  deliver(): Promise<boolean>
  observeVersion(version: number): void
}>

/**
 * One controller per session generation, disposed with the owner. The first read starts
 * here; until it succeeds the view is `loading` and `unavailable` after a refusal, and
 * neither offers a queue control.
 */
export function createFollowUpsBinding(input: {
  port: FollowUpQueuePort
  identity: FollowUpIdentity
}): FollowUpsBinding {
  const controller = createFollowUpQueueController(input)
  const [view, setView] = createSignal<FollowUpQueueView>(controller.view())
  const unsubscribe = controller.subscribe(setView)
  onCleanup(() => {
    unsubscribe()
    controller.dispose()
  })
  void controller.refresh()
  return {
    view,
    enqueue: controller.enqueue,
    remove: controller.remove,
    deliver: controller.deliver,
    observeVersion: controller.observeVersion,
  }
}

/** Queueing needs a host that answered a read; a loading or refused queue offers no control. */
export function followUpsReady(binding: FollowUpsBinding | undefined): boolean {
  return binding?.view().status === 'ready'
}

const NOTICE_KEY = 'chat-follow-ups'
const deliveryTextFor = cachedByObject(followUpDeliveryText)
const canDeliverFor = cachedByObject(canDeliverNext)
const lastDeliveryTextFor = cachedByObject(followUpLastDeliveryText)

/**
 * The messages the person queued and the host has not delivered, with the host's own
 * words for what is and is not happening. A message the host is handing over cannot be
 * withdrawn, so it has no remove control; an unconfirmed one can be removed, which is the
 * only way past it, because it is never sent a second time on our own.
 */
export function ChatFollowUps(props: { binding: FollowUpsBinding }): JSX.Element {
  const view = props.binding.view
  // The host's word on the queue floats as a toast instead of a line growing the composer.
  // Followed by identity, not text: a second try refused for the same reason says so again.
  createEffect(
    () => view().notice,
    (notice) => {
      if (notice) notify(notice.tone, notice.message, { key: NOTICE_KEY })
      else dismissNotice(NOTICE_KEY)
    }
  )
  const snapshot = createMemo(() => {
    const current = view()
    return current.status === 'ready' ? current.snapshot : undefined
  })
  const blocked = createMemo(() => view().pending !== undefined)
  let lastSnapshot: FollowUpQueueView['snapshot']
  let lastBlocked = false
  let lastItems: readonly QueueFollowUp[] = []
  const items = createMemo(() => {
    const current = snapshot()
    const pending = blocked()
    if (current === lastSnapshot && pending === lastBlocked) return lastItems
    lastSnapshot = current
    lastBlocked = pending
    lastItems = current
      ? current.items.map((item: Readonly<{ id: string; text: string; state: string }>) => ({
          id: item.id,
          text: item.text,
          ...(item.state === 'dispatching' || pending
            ? {}
            : { onRemove: () => void props.binding.remove(item.id) }),
        }))
      : []
    return lastItems
  })
  const deliveryText = createMemo(() => {
    const current = snapshot()
    return current === undefined ? '' : deliveryTextFor(current)
  })
  const canDeliver = createMemo(() => {
    const current = snapshot()
    return current === undefined ? false : canDeliverFor(current)
  })
  const lastDelivery = createMemo(() => {
    const current = snapshot()
    return current === undefined ? undefined : lastDeliveryTextFor(current)
  })
  return (
    <Show when={snapshot()}>
      <div class="flex flex-col gap-1" data-chat-follow-ups="">
        <QueueFollowUps items={items()} />
        <Show when={items().length > 0}>
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs text-muted-foreground">
            <p class="m-0 min-w-0 flex-1 basis-40" data-chat-follow-up-status="" role="status">
              {deliveryText()}
            </p>
            <Show when={canDeliver()}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={blocked()}
                onClick={() => void props.binding.deliver()}
              >
                Send next
              </Button>
            </Show>
          </div>
        </Show>
        <Show when={lastDelivery()}>
          {(text) => (
            <p class="m-0 px-1 text-xs text-muted-foreground" data-chat-follow-up-last="">
              {text()}
            </p>
          )}
        </Show>
      </div>
    </Show>
  )
}
