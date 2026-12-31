import type { AgentSummary } from '@adea-ai/types'

import { agentProfileStateNotice } from './agent-profile-state'
import { EXTERNAL_PROVIDER_LABELS } from './external-agent-labels'

export type AgentStatusTone = 'ready' | 'warning' | 'muted' | 'unknown'

export type AgentStatusConfiguration = Readonly<{
  label: string
  short: string
  tone: AgentStatusTone
  detail: string
}>

export type AgentStatusModel = Readonly<{ configuration: AgentStatusConfiguration }>

type StatusInput = Pick<AgentSummary, 'lifecycleState' | 'external' | 'profile'>
type ProfileNotice = (profile: AgentSummary['profile']) => string
type ProfileState = AgentSummary['profile']['state']
type ExternalStatus = NonNullable<AgentSummary['external']>

const KNOWN_PROFILE_STATES = [
  'deprecated',
  'missing',
  'revoked',
  'incompatible',
  'unapproved',
] as const
const MAX_UNKNOWN_STATES = 32

function makeStatusModel(
  label: string,
  short: string,
  tone: AgentStatusTone,
  detail: string
): AgentStatusModel {
  return Object.freeze({
    configuration: Object.freeze({ label, short, tone, detail }),
  })
}

/**
 * Reuses one frozen status model per distinct Agent status state. The badge and every roster or
 * header projection draw from those models, so an unchanged or refreshed Agent reads its state
 * without freezing new objects, spreading copies or reformatting strings.
 */
export function createAgentStatusProjection(
  profileNotice: ProfileNotice = agentProfileStateNotice
) {
  const notice = (state: ProfileState) => profileNotice({ id: '', state, version: '' })

  const archived = makeStatusModel('Archived', 'Archived', 'muted', 'Archived Agent.')
  const draft = makeStatusModel(
    'Draft',
    'Draft',
    'muted',
    'Imported setup. Off until you enable it in Customize.'
  )
  const configurationError = makeStatusModel(
    'Needs configuration',
    'Needs setup',
    'warning',
    'Review configuration.'
  )
  const configurationErrorUnavailable = makeStatusModel(
    'Profile unavailable',
    'Profile unavailable',
    'unknown',
    'Review configuration.'
  )
  const configured = makeStatusModel('Configured', 'Ready', 'ready', notice('available'))
  const unavailable = makeStatusModel(
    'Profile unavailable',
    'Profile unavailable',
    'unknown',
    notice('unavailable')
  )

  const needsConfiguration = new Map<string, AgentStatusModel>()
  for (const state of KNOWN_PROFILE_STATES) {
    needsConfiguration.set(
      state,
      makeStatusModel('Needs configuration', 'Needs setup', 'warning', notice(state))
    )
  }
  const unknownProfileStates = new Map<string, AgentStatusModel>()

  const externalModels = (providerLabel: string | undefined) => {
    const prefix = `${providerLabel}: `
    return {
      ready: makeStatusModel('Connected', 'Connected', 'ready', `${prefix}Connected`),
      pending: makeStatusModel(
        'Waiting',
        'Waiting',
        'warning',
        `${prefix}Waiting for its first answer`
      ),
      unlinked: makeStatusModel('Unlinked', 'Unlinked', 'muted', `${prefix}Unlinked`),
    }
  }
  const grokModels = externalModels(EXTERNAL_PROVIDER_LABELS.grok_bot)
  const openaiModels = externalModels(EXTERNAL_PROVIDER_LABELS.openai_dot)
  const unknownProviderModels = new Map<string, ReturnType<typeof externalModels>>()

  const externalStatus = (external: Pick<ExternalStatus, 'provider' | 'state'>) => {
    const models =
      external.provider === 'grok_bot'
        ? grokModels
        : external.provider === 'openai_dot'
          ? openaiModels
          : (() => {
              const key = external.provider as string
              let known = unknownProviderModels.get(key)
              if (!known) {
                known = externalModels(
                  (EXTERNAL_PROVIDER_LABELS as Readonly<Record<string, string>>)[key]
                )
                if (unknownProviderModels.size < MAX_UNKNOWN_STATES)
                  unknownProviderModels.set(key, known)
              }
              return known
            })()
    return external.state === 'ready'
      ? models.ready
      : external.state === 'pending'
        ? models.pending
        : models.unlinked
  }

  const project = (agent: StatusInput): AgentStatusModel => {
    const lifecycleState = agent.lifecycleState
    if (lifecycleState === 'archived') return archived
    const external = agent.external
    if (external) return externalStatus(external)
    if (lifecycleState === 'draft') return draft
    const profile = agent.profile
    const state = profile.state
    if (lifecycleState === 'configuration_error')
      return state === 'unavailable' ? configurationErrorUnavailable : configurationError
    if (state === 'available') return configured
    if (state === 'unavailable') return unavailable
    const known = needsConfiguration.get(state)
    if (known) return known
    let model = unknownProfileStates.get(state)
    if (!model) {
      model = makeStatusModel(
        'Needs configuration',
        'Needs setup',
        'warning',
        profileNotice(profile)
      )
      if (unknownProfileStates.size < MAX_UNKNOWN_STATES) unknownProfileStates.set(state, model)
    }
    return model
  }

  return { project }
}
