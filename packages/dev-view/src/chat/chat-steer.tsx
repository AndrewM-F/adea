import { createEffect, createSignal, For, onCleanup, Show, type Accessor } from 'solid-js'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import { type JSX } from '@solidjs/web'
import { Button } from '@adea-ai/ui/components/ui/button'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { notifyError } from '@adea-ai/app-ui/lib/notify'

import {
  createSteerController,
  steerOfferText,
  type SteerControllerView,
  type SteerIdentity,
  type SteerPort,
  type SteerRow,
} from './model'

/** Corrections drawn in the thread; older ones stay in the host's record. */
const SHOWN = 4
/** How often a held correction is read again while it waits for the turn's end. */
const WAITING_READ_MS = 1_000

/**
 * What the composer and the thread need from a session's steer controller (adea#451). `offer` is
 * what a steer would do now, read from the host, so the control says it before anything is sent.
 */
export type SteerBinding = Readonly<{
  view: Accessor<SteerControllerView>
  offer: Accessor<string>
  available: Accessor<boolean>
  send(text: string): Promise<void>
  /** Whether this correction can still be sent as the next message: offered, and not sent yet. */
  offersNextTurn(row: SteerRow): boolean
  /** Sends it as the next message, once, however many places offer it. */
  sendNextTurn(row: SteerRow): Promise<void>
  refresh(): void
}>

// Corrections sent as the next message, kept past a view's life: the host still offers them when
// the session is shown again.
const sentAsNext = new Set<string>()

/**
 * One controller per session generation, disposed with the owner. `sendNextTurn` is the person's
 * own Send, used only when they choose to send a correction whose turn ended as the next message.
 */
export function createSteerBinding(input: {
  port: SteerPort
  identity: SteerIdentity
  sendNextTurn?: (text: string) => void | Promise<void>
}): SteerBinding {
  const controller = createSteerController(input)
  const [view, setView] = createSignal<SteerControllerView>(controller.view())
  const unsubscribe = controller.subscribe(setView)
  let offerToast: number | undefined
  onCleanup(() => {
    unsubscribe()
    controller.dispose()
    if (offerToast !== undefined) toast.dismiss(offerToast)
  })
  createEffect(
    () => {
      view()
      return controller.waiting()
    },
    (waiting) => {
      if (!waiting) return
      return visibleInterval(() => {
        if (controller.waiting()) void controller.refresh()
      }, WAITING_READ_MS)
    }
  )
  void controller.refresh()
  const sendNext = input.sendNextTurn
  // The host keeps offering a correction whose turn ended, and both a toast and the thread show it.
  // One that was sent (or is being sent) is not offered again, or it would reach the agent twice.
  const [taken, setTaken] = createSignal<ReadonlySet<string>>(new Set(sentAsNext))
  const offersNextTurn = (row: SteerRow) =>
    sendNext !== undefined &&
    row.nextTurnOffered &&
    row.text !== undefined &&
    !taken().has(row.commandId)
  const sendNextTurn = async (row: SteerRow) => {
    if (!sendNext || row.text === undefined || sentAsNext.has(row.commandId)) return
    sentAsNext.add(row.commandId)
    setTaken(new Set(sentAsNext))
    if (offerToast !== undefined) toast.dismiss(offerToast)
    try {
      await sendNext(row.text)
    } catch (error) {
      sentAsNext.delete(row.commandId)
      setTaken(new Set(sentAsNext))
      notifyError(error instanceof Error ? error.message : 'Message could not be sent.', {
        key: `chat-steer-next-${row.commandId}`,
      })
    }
  }
  return {
    view,
    offersNextTurn,
    sendNextTurn,
    offer: () => steerOfferText(view().snapshot),
    available: () => {
      const mode = view().snapshot?.capability.mode
      return mode === 'immediate' || mode === 'next_turn'
    },
    refresh: () => void controller.refresh(),
    async send(text) {
      const outcome = await controller.send(text)
      if (outcome.kind === 'sent') return
      if (outcome.kind === 'next_turn_offered') {
        // Never applied to another turn on its own: the person chooses to send it as the next one.
        if (offerToast !== undefined) toast.dismiss(offerToast)
        const row = controller.view().rows.findLast((entry) => entry.nextTurnOffered)
        offerToast = toast.show({
          title: 'The turn ended before your correction.',
          tone: 'info',
          ...(sendNext && row
            ? {
                action: () => (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void sendNextTurn(row)}
                  >
                    Send as next message
                  </Button>
                ),
              }
            : {}),
        })
        return
      }
      throw new Error(outcome.message)
    },
  }
}

/** The person's corrections for this session generation, each with the host's word on it. */
export function ChatSteers(props: { binding: SteerBinding }): JSX.Element {
  const rows = () => props.binding.view().rows.slice(-SHOWN)
  return (
    <Show when={rows().length > 0}>
      <ul class="m-0 flex list-none flex-col gap-1 p-0 px-1" data-chat-steers="">
        {/* Keyed: a correction's state is read again every second, and a new row would not have its
            change announced and would drop the focus on its button. */}
        <For each={rows()} keyed={(row) => row.commandId}>
          {(row) => (
            <li
              class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
              data-chat-steer={row().state}
            >
              <span class="min-w-0 flex-1 basis-32 truncate text-foreground" title={row().text}>
                {row().text ?? 'Earlier correction'}
              </span>
              <span class="max-w-full truncate" role="status">
                {row().status}
              </span>
              <Show when={props.binding.offersNextTurn(row())}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void props.binding.sendNextTurn(row())}
                >
                  Send as next message
                </Button>
              </Show>
            </li>
          )}
        </For>
      </ul>
    </Show>
  )
}
