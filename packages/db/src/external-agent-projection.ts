import type { AgentSummary } from '@adea-ai/types'

import type { ExternalAgentConnectionState, ExternalAgentProvider } from './external-agents'

export type ExternalAgentProjection = NonNullable<AgentSummary['external']>

/**
 * Whether each provider keeps one memory for its agent across every chat it is in. This mirrors
 * `EXTERNAL_AGENT_CAPABILITIES` in `@adea-ai/api-client/external-agents`, which this package does
 * not depend on; `apps/web/test/external-agent-bindings.test.ts` fails when the two disagree.
 */
const SHARED_CONTEXT: Readonly<Record<ExternalAgentProvider, boolean>> = Object.freeze({
  grok_bot: true,
  openai_dot: true,
})
/** Whether each provider's agent can answer in a group conversation; mirrors the same table. */
const GROUPS: Readonly<Record<ExternalAgentProvider, boolean>> = Object.freeze({
  grok_bot: true,
  openai_dot: true,
})

/**
 * What a workspace agent bound to one of the person's external-agent links shows. `ownerUserId` is
 * whose account it answers on: in a group, the only person who can ask it (#388).
 */
export function externalAgentProjection(
  binding: Readonly<{
    provider: ExternalAgentProvider
    state: ExternalAgentConnectionState
    setupDone: boolean
    ownerUserId: string
  }>
): ExternalAgentProjection {
  return Object.freeze({
    provider: binding.provider,
    state: binding.state,
    webhookSet: binding.setupDone,
    sharedContext: SHARED_CONTEXT[binding.provider],
    groups: GROUPS[binding.provider],
    ownerUserId: binding.ownerUserId,
  })
}

/** The projection from a left join, which leaves every column null for an agent with no binding. */
export function externalAgentProjectionFromJoin(
  row: Readonly<{
    provider: ExternalAgentProvider | null
    state: ExternalAgentConnectionState | null
    setupDone: boolean | null
    ownerUserId: string | null
  }>
): ExternalAgentProjection | undefined {
  if (
    row.provider === null ||
    row.state === null ||
    row.setupDone === null ||
    row.ownerUserId === null
  )
    return undefined
  return externalAgentProjection({
    provider: row.provider,
    state: row.state,
    setupDone: row.setupDone,
    ownerUserId: row.ownerUserId,
  })
}
