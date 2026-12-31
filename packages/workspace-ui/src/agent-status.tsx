import { createMemo } from 'solid-js'
import type { AgentSummary } from '@adea-ai/types'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import type { StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import {
  createAgentStatusProjection,
  type AgentStatusConfiguration,
  type AgentStatusModel,
} from './agent-status-projection'

const TONES: Record<string, StatusTone> = {
  ready: 'success',
  warning: 'warning',
  muted: 'neutral',
  unknown: 'unknown',
}

const LIFECYCLE_LABELS: Readonly<Record<AgentSummary['lifecycleState'], string>> = {
  active: 'Active',
  archived: 'Archived',
  configuration_error: 'Needs setup',
  draft: 'Draft',
}

const statusProjection = createAgentStatusProjection()

/** An Agent's lifecycle as a person reads it, for a list row. */
export function agentLifecycleLabel(state: AgentSummary['lifecycleState']): string {
  return LIFECYCLE_LABELS[state]
}

/**
 * The Agent's configuration status, from its lifecycle and profile records only.
 * Runtime availability and execution activity are not reported, so they are not
 * shown at all rather than as permanent "unknown" chips.
 */
export function agentStatusModel(agent: AgentSummary): AgentStatusModel {
  return statusProjection.project(agent)
}

const blockedStatuses = new Map<string, AgentStatusConfiguration>()

function blockedStatus(blocked: string): AgentStatusConfiguration {
  let status = blockedStatuses.get(blocked)
  if (!status) {
    status = Object.freeze({
      label: 'Needs setup',
      short: 'Needs setup',
      tone: 'warning' as const,
      detail: blocked,
    })
    blockedStatuses.set(blocked, status)
  }
  return status
}

/**
 * `short` uses the roster card's labels (Ready, Needs setup). `blocked` says why no turn can run
 * on this machine yet (no provider key, its host is off), so a configured Agent never reads Ready.
 */
export function AgentStatusBadge(props: {
  agent: AgentSummary
  short?: boolean
  blocked?: string | undefined
}) {
  const status = createMemo(() => {
    const configuration = agentStatusModel(props.agent).configuration
    const blocked = props.blocked
    return blocked && configuration.tone === 'ready' ? blockedStatus(blocked) : configuration
  })
  return (
    <StatusChip
      detail={status().detail}
      label={props.short ? status().short : status().label}
      tone={TONES[status().tone]}
    />
  )
}
