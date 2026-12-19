import { createSignal, For, onCleanup, Show, type Accessor } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Button } from '@adea-ai/ui/components/ui/button'
import { toast } from '@adea-ai/ui/components/ui/toast'

import {
  createSteerController,
  steerOfferText,
  steerStateText,
  type SteerControllerView,
  type SteerIdentity,
  type SteerPort,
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
  refresh(): void
}>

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
  let timer: ReturnType<typeof setInterval> | undefined = setInterval(() => {
    if (controller.waiting()) void controller.refresh()
  }, WAITING_READ_MS)
  let offerToast: number | undefined
  onCleanup(() => {
    unsubscribe()
    controller.dispose()
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    if (offerToast !== undefined) toast.dismiss(offerToast)
  })
  void controller.refresh()
  const sendNext = input.sendNextTurn
  return {
    view,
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
        offerToast = toast.show({
          title: 'The turn ended before your correction.',
          tone: 'info',
          ...(sendNext
            ? {
                action: () => (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      if (offerToast !== undefined) toast.dismiss(offerToast)
                      void sendNext(outcome.command.text)
                    }}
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
export function ChatSteers(props: {
  binding: SteerBinding
  sendNextTurn?: (text: string) => void | Promise<void>
}): JSX.Element {
  const commands = () => props.binding.view().snapshot?.commands.slice(-SHOWN) ?? []
  return (
    <Show when={commands().length > 0}>
      <ul class="m-0 flex list-none flex-col gap-1 p-0 px-1" data-chat-steers="">
        <For each={commands()}>
          {(command) => (
            <li
              class="flex min-w-0 items-center gap-2 text-xs text-muted-foreground"
              data-chat-steer={command.state}
            >
              <span class="min-w-0 flex-1 truncate text-foreground" title={command.text}>
                {command.text}
              </span>
              <span class="shrink-0 whitespace-nowrap" role="status">
                {steerStateText(command)}
              </span>
              <Show when={command.nextTurnOffered && props.sendNextTurn}>
                {(send) => (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void send()(command.text)}
                  >
                    Send as next message
                  </Button>
                )}
              </Show>
            </li>
          )}
        </For>
      </ul>
    </Show>
  )
}
