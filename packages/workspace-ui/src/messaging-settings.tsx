import type { AgentHqApiClient, MessagingConnection } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { createEffect, createSignal, lazy, Loading, Show } from 'solid-js'

import { newConversationAgents } from './new-conversation-model'
import { ServiceRow } from './service-mark'

const TelegramConnectDialog = lazy(() =>
  import('./telegram-connect-dialog').then((module) => ({
    default: module.TelegramConnectDialog,
  }))
)

type TelegramStatus = Readonly<{
  available: boolean
  connections: readonly Readonly<{ agent: string; binding: MessagingConnection }>[]
}>

/** The workspace's own Agents that can take a chat app, the lead first. */
function messagingAgents(agents: readonly AgentSummary[]): readonly AgentSummary[] {
  return newConversationAgents(agents).filter((agent) => !agent.external)
}

/** What the Telegram row says: who is connected, or why nothing can be yet. */
function telegramSummary(status: TelegramStatus | undefined, hasService: boolean): string {
  if (!hasService) return 'Needs Adea Desktop on this computer.'
  if (!status) return 'Checking…'
  const [first, ...rest] = status.connections
  if (first) {
    const others = rest.length > 0 ? ` and ${rest.length} more` : ''
    return `@${first.binding.username} talks to ${first.agent}${others}.`
  }
  if (!status.available) return 'Needs Octy’s Pi host running on this computer.'
  return 'Message your Agents from a private Telegram chat.'
}

/**
 * Settings › Machines › Connections, first: the chat apps the workspace's own Agents can be
 * reached from. Telegram links a bot the person makes in BotFather; Slack and Discord are listed so
 * the set is plain, and say they are not available yet.
 */
export function MessagingSettingsSection(props: {
  client?: AgentHqApiClient | undefined
  workspaceId: string
}) {
  const service = () => props.client?.messagingConnections(props.workspaceId)
  const [agents, setAgents] = createSignal<readonly AgentSummary[]>([])
  const [status, setStatus] = createSignal<TelegramStatus>()
  const [open, setOpen] = createSignal(false)
  let revision = 0
  const read = async () => {
    const client = props.client
    const current = service()
    if (!client || !current) return
    const mine = ++revision
    try {
      const listed = messagingAgents(await client.listAgents(props.workspaceId))
      const states = await Promise.all(listed.map((agent) => current.list(agent.id)))
      if (mine !== revision) return
      setAgents(listed)
      setStatus({
        available: states.some((state) => state.telegramAvailable),
        connections: states.flatMap((state, index) =>
          state.bindings.map((binding) => ({ agent: listed[index]!.name, binding }))
        ),
      })
    } catch {
      if (mine === revision) setStatus({ available: false, connections: [] })
    }
  }
  createEffect(
    () => props.workspaceId,
    () => {
      setStatus(undefined)
      void read()
    }
  )
  const connected = () => (status()?.connections.length ?? 0) > 0
  const canOpen = () =>
    Boolean(service()) && agents().length > 0 && (connected() || status()?.available === true)
  return (
    <SettingsSection title="Messaging" help="Reach your Agents from the chat apps you already use.">
      <ServiceRow serviceId="telegram" name="Telegram">
        <div class="flex min-w-0 items-center gap-3">
          <span role="status" class="truncate text-sm text-muted-foreground">
            {telegramSummary(status(), Boolean(service()))}
          </span>
          <Button
            type="button"
            size="sm"
            variant={connected() ? 'outline' : 'default'}
            disabled={!canOpen()}
            onClick={() => setOpen(true)}
          >
            {connected() ? 'Manage' : 'Connect'}
          </Button>
        </div>
      </ServiceRow>
      <ServiceRow serviceId="slack" name="Slack">
        <span class="text-sm text-muted-foreground">Not available yet</span>
      </ServiceRow>
      <ServiceRow serviceId="discord" name="Discord">
        <span class="text-sm text-muted-foreground">Not available yet</span>
      </ServiceRow>
      <Show when={open() ? service() : undefined}>
        {(current) => (
          <Loading fallback={null}>
            <TelegramConnectDialog
              agents={agents()}
              service={current()}
              onClose={() => {
                setOpen(false)
                void read()
              }}
            />
          </Loading>
        )}
      </Show>
    </SettingsSection>
  )
}
