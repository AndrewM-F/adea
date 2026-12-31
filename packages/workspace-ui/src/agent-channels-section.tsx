// An Agent's Channels, in its Customize dialog: the chat apps the person can talk to this Agent
// from, outside ADEA. Each provider pairs, pauses and disconnects on its own through the shared
// messaging gateway; "Ready" shows only after a reply went out and the provider confirmed it.
import { focusWhenDrawn, keepFocus } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type {
  MessagingConnection,
  MessagingConnections,
  MessagingConnectionsService,
  MessagingProvider,
} from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { createMemo, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'

import { indexChannelBindings } from './agent-sections-projection'
import { messagingProviderAvailable, messagingProviderUnsupported } from './messaging-settings'
import { ServiceMark } from './service-mark'
import {
  MESSAGING_PROVIDER_NAMES,
  MessagingConnectDialog,
  messagingActivityLabel,
} from './telegram-connect-dialog'

const PROVIDERS: readonly MessagingProvider[] = ['telegram', 'slack', 'discord']

/** Verified by a round trip, and still reading and replying. */
export function messagingConnectionReady(row: MessagingConnection) {
  return (
    row.paired &&
    row.provedAt !== null &&
    row.read &&
    row.post &&
    (row.activity === 'ready' || row.activity === 'waiting_for_reply')
  )
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })

function tested(at: number, now: number) {
  const minutes = Math.round((at - now) / 60_000)
  if (Math.abs(minutes) < 60) return relative.format(minutes, 'minute')
  const hours = Math.round(minutes / 60)
  if (Math.abs(hours) < 24) return relative.format(hours, 'hour')
  return relative.format(Math.round(hours / 24), 'day')
}

/** The row's second line: who it is, and when it last proved itself or what it waits on. */
export function channelLine(
  provider: MessagingProvider,
  row: MessagingConnection | undefined,
  available: boolean,
  now = Date.now(),
  unsupported = false
) {
  if (!row) {
    if (available) return 'Not connected'
    return unsupported ? 'Not supported on this computer yet' : 'Needs Pi Roam on this computer'
  }
  if (row.activity === 'damaged') return messagingActivityLabel(provider, row.activity)
  const who = row.team ? `@${row.username} · ${row.team}` : `@${row.username}`
  if (messagingConnectionReady(row) && row.provedAt !== null)
    return `${who} · tested ${tested(row.provedAt, now)}`
  return `${who} · ${row.activity ? messagingActivityLabel(provider, row.activity) : 'Checking…'}`
}

export function AgentChannelsSection(props: {
  agent: AgentSummary
  service: MessagingConnectionsService
}) {
  const [state, setState] = createSignal<MessagingConnections>()
  const [busy, setBusy] = createSignal(false)
  let section: HTMLElement | undefined
  /** The first control of a chat app's row, once its own button has gone. */
  const rowControl = (provider: MessagingProvider) => () =>
    section?.querySelector<HTMLElement>(`[data-channel="${provider}"] button:not(:disabled)`)
  const [failed, setFailed] = createSignal<string | false>(false)
  const [unread, setUnread] = createSignal(false)
  const [open, setOpen] = createSignal<MessagingProvider>()
  createNoticeToast(failed, { key: 'agent-channels-error' })
  let alive = true
  let revision = 0
  onCleanup(() => (alive = false))
  const load = async () => {
    const mine = ++revision
    setUnread(false)
    try {
      const next = await props.service.list(props.agent.id)
      if (alive && mine === revision) setState(next)
    } catch {
      if (alive && mine === revision) {
        setUnread(true)
        setFailed('Couldn’t load channels. Try again.')
      }
    }
  }
  onSettled(() => void load())
  type ChannelRow = Readonly<{
    binding: MessagingConnection | undefined
    ready: boolean
    line: string | undefined
    available: boolean
  }>
  const rows = createMemo<Readonly<Record<MessagingProvider, ChannelRow>> | undefined>(() => {
    const current = state()
    if (!current) return undefined
    const bindings = indexChannelBindings(current.bindings, PROVIDERS)
    const canPair = props.service.pair !== undefined
    const next = {} as Record<MessagingProvider, ChannelRow>
    for (const provider of PROVIDERS) {
      const binding = bindings[provider]
      const available = messagingProviderAvailable(current, provider, canPair)
      const unsupported = messagingProviderUnsupported(current, provider)
      next[provider] = {
        binding,
        ready: binding !== undefined && messagingConnectionReady(binding),
        line: channelLine(provider, binding, available, Date.now(), unsupported),
        available,
      }
    }
    return next
  })
  const binding = (provider: MessagingProvider) => rows()?.[provider]?.binding
  const ready = (provider: MessagingProvider) => rows()?.[provider]?.ready ?? false
  const line = (provider: MessagingProvider) => {
    const current = rows()
    return current ? current[provider].line : 'Checking…'
  }
  const available = (provider: MessagingProvider) => rows()?.[provider]?.available ?? false
  const disconnect = async (row: MessagingConnection) => {
    const restoreFocus = keepFocus(rowControl(row.provider))
    setBusy(true)
    setFailed(false)
    try {
      await props.service.revoke(props.agent.id, row.id)
    } catch {
      if (alive) setFailed('Couldn’t disconnect. Try again.')
    } finally {
      // Off until the row is gone: a second press would fail on a channel already disconnected.
      await load()
      if (alive) setBusy(false)
      restoreFocus()
    }
  }
  return (
    <section
      ref={(element) => (section = element)}
      class="flex min-w-0 flex-col gap-2"
      aria-label={`${props.agent.name}'s channels`}
      data-agent-channels
    >
      <h3 class="truncate text-sm font-medium">{`Channels · talk to ${props.agent.name} outside ADEA`}</h3>
      <Show
        when={state() || !unread()}
        fallback={
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setFailed(false)
                // Pressing it takes it away: the channels, or the next Try again, have focus after.
                const restoreFocus = keepFocus(() =>
                  section?.querySelector<HTMLElement>('button:not(:disabled)')
                )
                void load().then(restoreFocus)
              }}
            >
              Try again
            </Button>
          </div>
        }
      >
        <ItemGroup>
          <For each={PROVIDERS}>
            {(provider) => (
              <ItemGroupEntry
                stackTrailing
                data-channel={provider}
                media={
                  <ServiceMark serviceId={provider} name={MESSAGING_PROVIDER_NAMES[provider]} />
                }
                trailing={
                  <div class="flex shrink-0 items-center gap-2">
                    <Show
                      when={binding(provider)}
                      fallback={
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-label={`Connect ${MESSAGING_PROVIDER_NAMES[provider]}`}
                          disabled={!state() || !available(provider)}
                          onClick={() => setOpen(provider)}
                        >
                          Connect
                        </Button>
                      }
                    >
                      {(row) => (
                        <>
                          <Show
                            when={ready(provider)}
                            fallback={
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                aria-label={`Manage ${MESSAGING_PROVIDER_NAMES[provider]}`}
                                onClick={() => setOpen(provider)}
                              >
                                Manage
                              </Button>
                            }
                          >
                            <Badge variant="success">Ready</Badge>
                          </Show>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy()}
                            aria-label={`Disconnect ${MESSAGING_PROVIDER_NAMES[provider]}`}
                            onClick={() => void disconnect(row())}
                          >
                            Disconnect
                          </Button>
                        </>
                      )}
                    </Show>
                  </div>
                }
              >
                <ItemTitle>
                  <span class="block truncate">{MESSAGING_PROVIDER_NAMES[provider]}</span>
                </ItemTitle>
                <ItemDescription clamp={false}>
                  <span class="block truncate">{line(provider)}</span>
                </ItemDescription>
              </ItemGroupEntry>
            )}
          </For>
        </ItemGroup>
      </Show>
      <Show when={open()} keyed>
        {(provider) => (
          <MessagingConnectDialog
            provider={provider}
            agents={[props.agent]}
            service={props.service}
            onChanged={() => void load()}
            onClose={() => {
              setOpen(undefined)
              // Connecting swaps the button that opened this for Manage and Disconnect.
              void load().then(() => focusWhenDrawn(rowControl(provider)))
            }}
          />
        )}
      </Show>
    </section>
  )
}
