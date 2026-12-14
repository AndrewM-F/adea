import type { ApiExternalAgentLink } from '@adea-ai/api-client'

/** The provider an external agent lives with, as the person knows it (#387). */
export const EXTERNAL_PROVIDER_LABELS: Readonly<Record<ApiExternalAgentLink['provider'], string>> =
  {
    grok_bot: 'Grok Bot',
    openai_dot: 'OpenAI dot',
  }
