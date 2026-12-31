// The Agent status projection collapses every lifecycle/profile/external state into one frozen
// model per state, with the same labels, short labels, tones and details as the inline model.
import { describe, expect, test } from 'bun:test'
import type { AgentSummary } from '@adea-ai/types'

import { agentProfileStateNotice } from '../../src/agent-profile-state'
import { createAgentStatusProjection } from '../../src/agent-status-projection'

type ProfileState = AgentSummary['profile']['state']

const lifecycles = ['active', 'archived', 'configuration_error', 'draft'] as const
const profileStates: readonly ProfileState[] = [
  'available',
  'deprecated',
  'missing',
  'revoked',
  'incompatible',
  'unapproved',
  'unavailable',
]
const providers = ['grok_bot', 'openai_dot'] as const
const externalStates = ['ready', 'pending', 'revoked'] as const

const baseAgent: AgentSummary = {
  createdAt: '2026-08-30T00:00:00.000Z',
  id: 'agent-1',
  lifecycleState: 'active',
  name: 'Planner',
  presentationMetadata: {},
  profile: { id: 'general', state: 'available', version: '1' },
  updatedAt: '2026-08-30T00:00:00.000Z',
  workspaceId: 'workspace-1',
}

function agentWith(
  lifecycleState: AgentSummary['lifecycleState'],
  profileState: ProfileState,
  external?: NonNullable<AgentSummary['external']>
): AgentSummary {
  return {
    ...baseAgent,
    lifecycleState,
    profile: { ...baseAgent.profile, state: profileState },
    ...(external ? { external } : {}),
  }
}

/** The inline model this projection replaces, kept verbatim as the equivalence oracle. */
function referenceModel(agent: AgentSummary) {
  const { external, lifecycleState, profile } = agent
  const archived = lifecycleState === 'archived'
  const configurationError = lifecycleState === 'configuration_error'
  const draft = lifecycleState === 'draft'
  if (external && !archived) {
    const provider = { grok_bot: 'Grok Bot', openai_dot: 'OpenAI dot' }[external.provider] as
      | string
      | undefined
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

const canonicalStateKey = (agent: AgentSummary) => {
  if (agent.lifecycleState === 'archived') return 'archived'
  if (agent.external) return `external:${agent.external.provider}:${agent.external.state}`
  if (agent.lifecycleState === 'draft') return 'draft'
  const state = agent.profile.state
  if (agent.lifecycleState === 'configuration_error')
    return state === 'unavailable' ? 'configuration_error:unavailable' : 'configuration_error'
  return `profile:${state}`
}

describe('Agent status projection', () => {
  test('matches the inline labels, tones, details, property order and freeze for every state', () => {
    const projection = createAgentStatusProjection()
    const cases: AgentSummary[] = []
    for (const lifecycle of lifecycles)
      for (const profileState of profileStates) cases.push(agentWith(lifecycle, profileState))
    for (const lifecycle of lifecycles)
      for (const provider of providers)
        for (const state of externalStates)
          cases.push(
            agentWith(lifecycle, 'available', {
              provider,
              state,
              webhookSet: true,
              sharedContext: true,
            })
          )
    cases.push(
      agentWith('active', 'available', {
        provider: 'grok_bot',
        state: 'unexpected' as never,
        webhookSet: true,
        sharedContext: true,
      }),
      agentWith('active', 'unexpected' as ProfileState),
      agentWith('active', 'available', {
        provider: 'unexpected' as never,
        state: 'ready',
        webhookSet: true,
        sharedContext: true,
      })
    )
    for (const agent of cases) {
      const model = projection.project(agent)
      expect(model).toEqual(referenceModel(agent))
      expect(Object.keys(model)).toEqual(['configuration'])
      expect(Object.keys(model.configuration)).toEqual(['label', 'short', 'tone', 'detail'])
      expect(Object.isFrozen(model)).toBe(true)
      expect(Object.isFrozen(model.configuration)).toBe(true)
    }
  })

  test('reuses one canonical frozen model per state and formats notices once', () => {
    let formats = 0
    const projection = createAgentStatusProjection((profile) => {
      formats += 1
      return agentProfileStateNotice(profile)
    })
    const initializationFormats = formats
    expect(initializationFormats).toBeGreaterThan(0)
    expect(initializationFormats).toBeLessThanOrEqual(8)

    const agents: AgentSummary[] = []
    for (const lifecycle of lifecycles)
      for (const profileState of profileStates) agents.push(agentWith(lifecycle, profileState))
    for (const provider of providers)
      for (const state of externalStates)
        agents.push(
          agentWith('active', 'available', {
            provider,
            state,
            webhookSet: true,
            sharedContext: true,
          })
        )
    const firstByState = new Map<string, unknown>()
    for (const agent of agents) {
      const model = projection.project(agent)
      const key = canonicalStateKey(agent)
      const known = firstByState.get(key)
      if (known === undefined) firstByState.set(key, model)
      else expect(model).toBe(known)
      // A fresh equal Agent object reuses the same model.
      expect(
        projection.project(agentWith(agent.lifecycleState, agent.profile.state, agent.external))
      ).toBe(model)
    }
    expect(formats).toBe(initializationFormats)

    const unknown = agentWith('active', 'unexpected' as ProfileState)
    const formatted = projection.project(unknown)
    expect(formatted.configuration.detail).toContain('unexpected')
    expect(formats).toBe(initializationFormats + 1)
    expect(projection.project(agentWith('active', 'unexpected' as ProfileState))).toBe(formatted)
    expect(formats).toBe(initializationFormats + 1)
  })
})
