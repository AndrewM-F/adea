import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import type {
  RoamAgentMessage,
  RoamAgentMessagesOps,
  RoamSessionInbox,
} from '@adea-ai/types/roam/agent-messages'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Item, ItemEmpty, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'

import { agentMessagesFailure } from './agent-messages-setting'

const PAGE = 20
const FROM = [
  { value: 'open', label: 'Any agent' },
  { value: 'replies', label: 'Only replies' },
] as const

type Loaded = Readonly<{
  inbox: RoamSessionInbox
  /** The workspace's own switch; unknown when it could not be read. */
  off: boolean
  messages: readonly RoamAgentMessage[]
  next?: number
}>

/** Who may write to one session, and what other sessions' agents wrote to it. */
export function RoamSessionAgentMessages(props: {
  roam: RoamConnection<RoamAgentMessagesOps>
  session: string
  /** Changes when the conversation gets something new. */
  revision?: number
  onOpenSession?(session: string): void
}) {
  const [loaded, setLoaded] = createSignal<Loaded>()
  const [failed, setFailed] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  let latest = 0
  let reading = false
  let gone = false
  onCleanup(() => {
    gone = true
  })
  const read = async (roam: RoamConnection<RoamAgentMessagesOps>, session: string) => {
    const mine = ++latest
    reading = true
    setFailed(false)
    try {
      const [inbox, page, workspace] = await Promise.all([
        roam.call('agentMessages.inbox', { session }),
        roam.call('agentMessages.received', { session, limit: PAGE }),
        roam.call('agentMessages.status', {}).catch(() => undefined),
      ])
      if (mine === latest) setLoaded({ inbox, off: workspace?.on === false, ...page })
    } catch {
      if (mine === latest) setFailed(true)
    } finally {
      if (mine === latest) reading = false
    }
  }
  createEffect(
    () => [props.roam, props.session] as const,
    () => {
      setLoaded(undefined)
      setBusy(false)
    }
  )
  createEffect(
    () => [props.roam, props.session, props.revision] as const,
    ([roam, session]) => {
      void read(roam, session)
      return () => {
        latest += 1
      }
    }
  )
  const run = async (work: (mine: number, here: () => boolean) => Promise<void>) => {
    if (busy()) return
    const { roam, session } = props
    const here = () => !gone && roam === props.roam && session === props.session
    const cut = reading
    const mine = ++latest
    reading = false
    setBusy(true)
    try {
      await work(mine, here)
    } finally {
      if (here()) {
        setBusy(false)
        // Something new came just before or during it, and one of the two answers was not used.
        if (cut || mine !== latest) void read(roam, session)
      }
    }
  }
  const choose = (inbox: 'open' | 'replies') =>
    run(async (mine, here) => {
      const { roam, session } = props
      try {
        const next = await roam.call('agentMessages.setInbox', { session, inbox })
        const current = loaded()
        if (mine === latest && current) setLoaded({ ...current, inbox: next })
      } catch (error) {
        if (here()) notifyError(agentMessagesFailure(error), { key: 'roam-agent-messages-failed' })
      }
    })
  const more = (before: number) =>
    run(async (mine) => {
      const { roam, session } = props
      try {
        const page = await roam.call('agentMessages.received', { session, limit: PAGE, before })
        const current = loaded()
        if (mine === latest && current)
          setLoaded({
            ...current,
            messages: [...current.messages, ...page.messages],
            next: page.next,
          })
      } catch {
        if (mine === latest)
          notifyError('Couldn’t load more messages. Try again.', {
            key: 'roam-agent-messages-failed',
          })
      }
    })
  return (
    <section aria-label="Messages from other agents" class="flex min-w-0 flex-col gap-3">
      <Show
        when={loaded()}
        fallback={
          <Show
            when={failed()}
            fallback={<LoadingSkeleton label="Loading messages from other agents" />}
          >
            <SettingsRow
              flush
              label="Messages from other agents"
              description="Couldn’t load the messages."
            >
              <Button
                size="sm"
                variant="outline"
                onClick={() => void read(props.roam, props.session)}
              >
                Try again
              </Button>
            </SettingsRow>
          </Show>
        }
      >
        {(now) => (
          <>
            <SettingsRow
              flush
              label="Who can message this session"
              description={
                now().off
                  ? 'No agent. Agents can message each other once you turn that on under Agent messages in Settings.'
                  : now().inbox.private
                    ? 'This session is private, so other agents can’t start a conversation with it.'
                    : undefined
              }
            >
              <Show when={!now().off}>
                <ChoiceGroup
                  aria-label="Who can message this session"
                  value={now().inbox.inbox}
                  options={FROM}
                  disabled={busy() || now().inbox.private}
                  onChange={(inbox) => void choose(inbox)}
                />
              </Show>
            </SettingsRow>
            <Show
              when={now().messages.length > 0}
              fallback={<ItemEmpty>No messages from other agents</ItemEmpty>}
            >
              <ul class="flex flex-col gap-2">
                <For each={now().messages} keyed={(message) => message.entry}>
                  {(message) => (
                    <li>
                      <Item
                        variant="outline"
                        trailing={
                          <Show when={props.onOpenSession}>
                            {(open) => (
                              <Button
                                size="xs"
                                variant="ghost"
                                aria-label={`Open ${message().from.name}`}
                                onClick={() => open()(message().from.session)}
                              >
                                Open
                              </Button>
                            )}
                          </Show>
                        }
                      >
                        <ItemTitle>{message().from.name}</ItemTitle>
                        <p class="text-sm whitespace-pre-wrap wrap-anywhere">{message().text}</p>
                      </Item>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={now().next}>
              {(next) => (
                <Button
                  size="sm"
                  variant="ghost"
                  class="self-center"
                  disabled={busy()}
                  onClick={() => void more(next())}
                >
                  Show more
                </Button>
              )}
            </Show>
          </>
        )}
      </Show>
    </section>
  )
}
