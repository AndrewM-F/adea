import type {
  AgentHqApiClient,
  MessagingConnection,
  MessagingConnections,
  MessagingProvider,
} from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { createEffect, createSignal, For, Show, untrack } from 'solid-js'

import { newConversationAgents } from './new-conversation-model'
import { ServiceRow } from './service-mark'
import { MESSAGING_PROVIDER_NAMES, MessagingConnectDialog } from './telegram-connect-dialog'

const PROVIDERS: readonly MessagingProvider[] = ['telegram', 'slack', 'discord']

type ProviderStatus = Readonly<{
  available: boolean
  /** Every Agent's host says this computer cannot run the provider at all. */
  unsupported?: boolean
  connections: readonly Readonly<{ agent: AgentSummary; binding: MessagingConnection }>[]
}>

type MessagingStatus = Readonly<Record<MessagingProvider, ProviderStatus>>

/** The workspace's own Agents that can take a chat app, the lead first. */
function messagingAgents(agents: readonly AgentSummary[]): readonly AgentSummary[] {
  return newConversationAgents(agents).filter((agent) => !agent.external)
}

/** Whether one provider can be connected, as the host reports it. */
export function messagingProviderAvailable(
  state: MessagingConnections,
  provider: MessagingProvider,
  canPair: boolean
) {
  return provider === 'telegram'
    ? state.telegramAvailable
    : canPair && state.available?.[provider] === true
}

/** Whether this computer cannot run a provider at all, rather than waiting on Octy's Pi host. */
export function messagingProviderUnsupported(
  state: MessagingConnections,
  provider: MessagingProvider
) {
  return state.unsupported.includes(provider)
}

/** Paired bots first: the row names the first one, and Manage opens on its Agent. */
const pairedFirst = (status: ProviderStatus) =>
  status.connections.toSorted(
    (left, right) => Number(right.binding.paired) - Number(left.binding.paired)
  )

/** What a provider's row says: who is connected, or why nothing can be yet. */
function summary(
  provider: MessagingProvider,
  status: ProviderStatus | undefined,
  hasService: boolean,
  unread: boolean
): string {
  if (!hasService) return 'Needs ADEA Desktop on this computer.'
  if (!status) return unread ? 'Couldn’t load.' : 'Checking…'
  const [first, ...rest] = pairedFirst(status)
  if (first?.binding.activity === 'damaged')
    return `The connection to ${first.agent.name} can’t be read any more. Disconnect it, then connect again.`
  if (first && !first.binding.paired)
    return `@${first.binding.username} is not paired with ${first.agent.name} yet.`
  if (first) {
    const others = rest.length > 0 ? ` and ${rest.length} more` : ''
    return `@${first.binding.username} talks to ${first.agent.name}${others}.`
  }
  if (!status.available)
    return status.unsupported
      ? 'Not supported on this computer yet.'
      : 'Needs Octy’s Pi host running on this computer.'
  return provider === 'telegram'
    ? 'Message your Agents from a private Telegram chat.'
    : `Message your Agents from a direct message on ${MESSAGING_PROVIDER_NAMES[provider]}.`
}

/**
 * Settings › Machines › Connections, first: the chat apps the workspace's own Agents can be
 * reached from. Each provider links a bot the person makes themselves, through one shared gateway;
 * one provider being unavailable never holds back another.
 */
export function MessagingSettingsSection(props: {
  client?: AgentHqApiClient | undefined
  workspaceId: string
}) {
  const service = () => props.client?.messagingConnections(props.workspaceId)
  const [agents, setAgents] = createSignal<readonly AgentSummary[]>([])
  const [status, setStatus] = createSignal<MessagingStatus>()
  const [open, setOpen] = createSignal<MessagingProvider>()
  /** The last read failed. What an earlier one showed stays. */
  const [unread, setUnread] = createSignal(false)
  createNoticeToast(() => unread() && 'Couldn’t load messaging. Try again.', {
    key: 'messaging-settings-load',
  })
  let revision = 0
  const read = async () => {
    const client = props.client
    const current = service()
    if (!client || !current) return
    const mine = ++revision
    const canPair = current.pair !== undefined
    try {
      const listed = messagingAgents(await client.listAgents(props.workspaceId))
      const states = await Promise.all(listed.map((agent) => current.list(agent.id)))
      if (mine !== revision) return
      setAgents(listed)
      setUnread(false)
      const of = (provider: MessagingProvider): ProviderStatus => ({
        available: states.some((state) => messagingProviderAvailable(state, provider, canPair)),
        unsupported:
          states.length > 0 &&
          states.every((state) => messagingProviderUnsupported(state, provider)),
        connections: states.flatMap((state, index) =>
          state.bindings
            .filter((binding) => binding.provider === provider)
            .map((binding) => ({ agent: listed[index]!, binding }))
        ),
      })
      setStatus({ telegram: of('telegram'), slack: of('slack'), discord: of('discord') })
    } catch {
      if (mine === revision) setUnread(true)
    }
  }
  createEffect(
    () => props.workspaceId,
    () => {
      setStatus(undefined)
      setUnread(false)
      void read()
    }
  )
  const connected = (provider: MessagingProvider) =>
    (status()?.[provider].connections.length ?? 0) > 0
  const summaryOf = (provider: MessagingProvider) =>
    summary(provider, status()?.[provider], Boolean(service()), unread())
  const canOpen = (provider: MessagingProvider) =>
    Boolean(service()) &&
    agents().length > 0 &&
    (connected(provider) || status()?.[provider].available === true)
  return (
    <SettingsSection title="Messaging" help="Reach your Agents from the chat apps you already use.">
      <For each={PROVIDERS}>
        {(provider) => (
          <ServiceRow serviceId={provider} name={MESSAGING_PROVIDER_NAMES[provider]}>
            <div class="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-x-3 gap-y-2">
              <span
                role="status"
                title={summaryOf(provider)}
                class="line-clamp-3 min-w-0 grow basis-40 text-end text-sm text-muted-foreground wrap-anywhere"
              >
                {summaryOf(provider)}
              </span>
              <Button
                type="button"
                size="sm"
                variant={connected(provider) ? 'outline' : 'default'}
                aria-label={`${connected(provider) ? 'Manage' : 'Connect'} ${MESSAGING_PROVIDER_NAMES[provider]}`}
                disabled={!canOpen(provider)}
                onClick={() => setOpen(provider)}
              >
                {connected(provider) ? 'Manage' : 'Connect'}
              </Button>
            </div>
          </ServiceRow>
        )}
      </For>
      <Show when={open()} keyed>
        {(provider) => (
          <Show when={service()}>
            {(current) => (
              <MessagingConnectDialog
                provider={provider}
                agents={agents()}
                agentId={untrack(() => {
                  const shown = status()?.[provider]
                  return shown && pairedFirst(shown)[0]?.agent.id
                })}
                service={current()}
                onChanged={() => void read()}
                onClose={() => {
                  setOpen(undefined)
                  void read()
                }}
              />
            )}
          </Show>
        )}
      </Show>
    </SettingsSection>
  )
}
