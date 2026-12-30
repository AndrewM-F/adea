import type {
  AgentHqApiClient,
  ApiExternalAgentDeliveryStatus,
  ApiExternalAgentLink,
} from '@adea-ai/api-client'

import { EXTERNAL_AGENT_DEFAULT_NAMES } from '@adea-ai/types'

import type { ExternalAgentService } from './external-agent-connect'

/** The provider an external agent lives with, as the person knows it (#387). */
export const EXTERNAL_PROVIDER_LABELS = EXTERNAL_AGENT_DEFAULT_NAMES

/** Every provider an agent can live with, and for those that cannot be linked yet, the reason. */
export const EXTERNAL_PROVIDERS: readonly Readonly<{
  id: string
  name: string
  detail: string
  provider?: ApiExternalAgentLink['provider']
}>[] = [
  {
    id: 'grok_bot',
    name: 'Grok Bot',
    detail: 'Premium, Super or Ultra. Pick the Bot by giving it a webhook routine.',
    provider: 'grok_bot',
  },
  {
    id: 'openai_dot',
    name: 'OpenAI dot',
    detail: 'A dot in ChatGPT. You add ADEA as a plugin, then ask the dot to subscribe.',
    provider: 'openai_dot',
  },
  {
    id: 'meta_muse',
    name: 'Meta Muse',
    detail: 'Not available: Muse has no way for an app to message it.',
  },
  {
    id: 'claude_duet',
    name: 'Claude Duet',
    detail: 'Not available: Duet has no way for an app to message it.',
  },
]

const FAILURES: Readonly<Record<string, string>> = {
  RATE_LIMITED: 'the provider is limiting runs right now',
  WEBHOOK_REFUSED: 'the provider refused it (401/403); check the routine webhook and key',
  WEBHOOK_NOT_FOUND: 'the routine webhook URL was not found (404); check the URL in Setup',
  WEBHOOK_MISSING: 'no routine webhook is saved for this agent',
  WEBHOOK_UNREACHABLE: 'the provider could not be reached',
  WEBHOOK_UNAVAILABLE: 'the provider could not be reached',
  RELAY_UNAVAILABLE: "ADEA's relay could not be reached",
  SIGNED_OUT: 'sign in to ADEA to send it',
  LINK_REVOKED: 'this agent was unlinked',
  MESSAGE_UNAVAILABLE: 'the message could not be read on this computer',
  SUBSCRIPTION_MISSING: 'the dot is not subscribed to ADEA messages; ask it to subscribe',
  SUBSCRIPTION_GONE: 'the dot ended its subscription; ask it to subscribe again',
  MESSAGE_TOO_LARGE: 'it is too large for the provider',
}

/** The words for one delivery's state, exactly as far as it got. */
export function externalDeliveryText(delivery: ApiExternalAgentDeliveryStatus | undefined) {
  if (!delivery) return undefined
  switch (delivery.state) {
    case 'queued':
      return 'Queued'
    case 'sent':
      return 'Sent. Waiting for an answer.'
    case 'answered':
      return delivery.late ? 'Answered late' : 'Answered'
    case 'cancelled':
      return 'Not sent: this agent was unlinked'
    case 'failed':
      return `Not delivered: ${FAILURES[delivery.failureCode ?? ''] ?? 'it could not be sent'}`
  }
}

/** One workspace's link routes, for the Connect sheet; `onRemoved` reads the roster again. */
export function externalAgentService(
  client: Pick<
    AgentHqApiClient,
    | 'archiveAgent'
    | 'connectExternalAgent'
    | 'externalAgentConnector'
    | 'externalAgentLink'
    | 'pingExternalAgent'
    | 'renewExternalAgentConnector'
    | 'saveExternalAgentWebhook'
    | 'externalAgentFileSharing'
    | 'setExternalAgentFileSharing'
  >,
  workspaceId: string,
  onRemoved: () => void
): ExternalAgentService {
  return {
    connect: (input) => client.connectExternalAgent(workspaceId, input),
    saveWebhook: async (agentId, webhook) =>
      (await client.saveExternalAgentWebhook(workspaceId, agentId, webhook)).link,
    link: async (agentId) => (await client.externalAgentLink(workspaceId, agentId)).link,
    ping: async (agentId) => (await client.pingExternalAgent(workspaceId, agentId)).link,
    connector: (agentId) => client.externalAgentConnector(workspaceId, agentId),
    renewConnector: (agentId) => client.renewExternalAgentConnector(workspaceId, agentId),
    fileSharing: (agentId) => client.externalAgentFileSharing(workspaceId, agentId),
    setFileSharing: (agentId, enabled) =>
      client.setExternalAgentFileSharing(workspaceId, agentId, enabled),
    // Archiving unlinks it too. Only unlinking would leave an "Unlinked" agent in the roster.
    remove: async (agentId) => {
      await client.archiveAgent(workspaceId, agentId)
      onRemoved()
    },
  }
}
