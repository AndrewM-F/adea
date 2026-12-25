import { describe, expect, test } from 'bun:test'
import type { AgentSummary } from '@adea-ai/types'

import { agentLifecycleLabel, agentStatusModel } from '../../src/agent-status'

const agent: AgentSummary = {
  createdAt: '2026-08-30T00:00:00.000Z',
  id: 'agent-1',
  lifecycleState: 'active',
  name: 'Planner',
  presentationMetadata: {},
  profile: { id: 'general', state: 'available', version: '1' },
  updatedAt: '2026-08-30T00:00:00.000Z',
  workspaceId: 'workspace-1',
}

test('a lifecycle state reads as words, not as its stored value', () => {
  expect(
    (['active', 'archived', 'configuration_error', 'draft'] as const).map(agentLifecycleLabel)
  ).toEqual(['Active', 'Archived', 'Needs setup', 'Draft'])
})

describe('truthful Agent status model', () => {
  test('never infers runtime or working state from persisted existence', () => {
    const status = agentStatusModel(agent)
    expect(status.configuration.label).toBe('Configured')
    expect(status.configuration.short).toBe('Ready')
    expect(Object.keys(status)).toEqual(['configuration'])
    expect(JSON.stringify(status)).not.toMatch(/online|working|runtime/i)
  })

  test('keeps profile problems on the configuration axis', () => {
    expect(
      agentStatusModel({ ...agent, profile: { ...agent.profile, state: 'missing' } }).configuration
        .label
    ).toBe('Needs configuration')
    expect(
      agentStatusModel({ ...agent, profile: { ...agent.profile, state: 'missing' } }).configuration
        .short
    ).toBe('Needs setup')
  })

  test('a configured profile never masks an archived or invalid Agent lifecycle', () => {
    expect(agentStatusModel({ ...agent, lifecycleState: 'archived' }).configuration.detail).toBe(
      'Archived Agent.'
    )
    expect(
      agentStatusModel({ ...agent, lifecycleState: 'configuration_error' }).configuration.detail
    ).toBe('Review configuration.')
  })

  test('offers specific remediation and keeps catalog failure distinct from missing configuration', () => {
    for (const state of [
      'missing',
      'deprecated',
      'revoked',
      'incompatible',
      'unapproved',
    ] as const) {
      const status = agentStatusModel({ ...agent, profile: { ...agent.profile, state } })
      expect(status.configuration.label).toBe('Needs configuration')
      expect(status.configuration.detail).toContain('Customize')
      expect(status.configuration.detail).toContain(state === 'unapproved' ? 'approved' : state)
    }
    const unavailable = agentStatusModel({
      ...agent,
      profile: { ...agent.profile, state: 'unavailable' },
    })
    expect(unavailable.configuration.label).toBe('Profile unavailable')
    expect(unavailable.configuration.detail).toContain('selected version is unchanged')
  })
})
