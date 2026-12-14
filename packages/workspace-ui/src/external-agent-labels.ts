import type { ApiExternalAgentDeliveryStatus, ApiExternalAgentLink } from '@adea-ai/api-client'

/** The provider an external agent lives with, as the person knows it (#387). */
export const EXTERNAL_PROVIDER_LABELS: Readonly<Record<ApiExternalAgentLink['provider'], string>> =
  {
    grok_bot: 'Grok Bot',
    openai_dot: 'OpenAI dot',
  }

const FAILURES: Readonly<Record<string, string>> = {
  RATE_LIMITED: 'the provider is limiting runs right now',
  WEBHOOK_REFUSED: 'the provider refused it; check the routine webhook',
  WEBHOOK_MISSING: 'no routine webhook is saved for this agent',
  WEBHOOK_UNREACHABLE: 'the provider could not be reached',
  WEBHOOK_UNAVAILABLE: 'the provider could not be reached',
  RELAY_UNAVAILABLE: "Adea's relay could not be reached",
  SIGNED_OUT: 'sign in to Adea to send it',
  LINK_REVOKED: 'this agent was unlinked',
  MESSAGE_UNAVAILABLE: 'the message could not be read on this computer',
  SUBSCRIPTION_MISSING: 'the dot is not subscribed to Adea messages; ask it to subscribe',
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
