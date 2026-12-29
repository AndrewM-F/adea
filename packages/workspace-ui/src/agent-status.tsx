import { createMemo } from 'solid-js'
import type { AgentSummary } from '@adea-ai/types'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import type { StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { agentProfileStateNotice } from './agent-profile-state'
import { EXTERNAL_PROVIDER_LABELS } from './external-agent-labels'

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

/** An Agent's lifecycle as a person reads it, for a list row. */
export function agentLifecycleLabel(state: AgentSummary['lifecycleState']): string {
  return LIFECYCLE_LABELS[state]
}

/**
 * The Agent's configuration status, from its lifecycle and profile records only.
 * Runtime availability and execution activity are not reported, so they are not
 * shown at all rather than as permanent "unknown" chips.
 */
export function agentStatusModel(agent: AgentSummary) {
  const { external, lifecycleState, profile } = agent
  const archived = lifecycleState === 'archived'
  const configurationError = lifecycleState === 'configuration_error'
  const draft = lifecycleState === 'draft'
  if (external && !archived) {
    const provider = EXTERNAL_PROVIDER_LABELS[external.provider]
    const externalState =
      external.state === 'ready'
        ? { label: 'Connected', short: 'Connected', tone: 'ready' as const, detail: 'Connected' }
        : external.state === 'pending'
          ? {
              label: 'Waiting',
              short: 'Waiting',
              tone: 'warning' as const,
              detail: 'Waiting for its first answer',
            }
          : { label: 'Unlinked', short: 'Unlinked', tone: 'muted' as const, detail: 'Unlinked' }
    return Object.freeze({
      configuration: Object.freeze({
        ...externalState,
        detail: `${provider}: ${externalState.detail}`,
      }),
    })
  }
  const configuration = archived
    ? { label: 'Archived', short: 'Archived', tone: 'muted' as const }
    : draft
      ? { label: 'Draft', short: 'Draft', tone: 'muted' as const }
      : profile.state === 'unavailable'
        ? {
            label: 'Profile unavailable',
            short: 'Profile unavailable',
            tone: 'unknown' as const,
          }
        : configurationError || profile.state !== 'available'
          ? {
              label: 'Needs configuration',
              short: 'Needs setup',
              tone: 'warning' as const,
            }
          : { label: 'Configured', short: 'Ready', tone: 'ready' as const }
  return Object.freeze({
    configuration: Object.freeze({
      ...configuration,
      detail: archived
        ? 'Archived Agent.'
        : draft
          ? 'Imported setup. Off until you enable it in Customize.'
          : configurationError
            ? 'Review configuration.'
            : agentProfileStateNotice(profile),
    }),
  })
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
    const { configuration } = agentStatusModel(props.agent)
    return props.blocked && configuration.tone === 'ready'
      ? { label: 'Needs setup', short: 'Needs setup', tone: 'warning', detail: props.blocked }
      : configuration
  })
  return (
    <StatusChip
      detail={status().detail}
      label={props.short ? status().short : status().label}
      tone={TONES[status().tone]}
    />
  )
}
