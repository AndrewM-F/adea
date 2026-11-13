import { describe, it } from 'bun:test'
import assert from 'node:assert/strict'
import type { AgentSummary } from '@adea-ai/types'

import { remoteTeams } from '../src/lib/remote-team'

function agent(id: string, name: string, extra: Partial<AgentSummary> = {}): AgentSummary {
  return {
    createdAt: '2026-11-13T00:00:00Z',
    id,
    lifecycleState: 'active',
    name,
    presentationMetadata: {},
    profile: { id: 'p', state: 'ready', version: '1' },
    updatedAt: '2026-11-13T00:00:00Z',
    ...extra,
  } as AgentSummary
}

describe('remoteTeams', () => {
  it('puts the lead first, drops archived agents, and orders people by role', () => {
    const [team] = remoteTeams([
      {
        workspace: { id: 'wsp_1', name: 'Home', isPersonal: true },
        agents: [
          agent('a', 'Builder', { roleSummary: ' Writes code ' }),
          agent('b', 'Octy', { isWorkspaceLead: true }),
          agent('c', 'Old', { lifecycleState: 'archived' }),
        ],
        members: [
          { userId: 'u2', displayName: 'Zoe', role: 'member' },
          { userId: 'u1', displayName: null, role: 'owner' },
        ],
      },
    ])
    assert.deepEqual(
      team!.agents.map((entry) => [entry.name, entry.lead, entry.role]),
      [
        ['Octy', true, null],
        ['Builder', false, 'Writes code'],
      ]
    )
    assert.deepEqual(
      team!.people.map((entry) => [entry.name, entry.role]),
      [
        ['Member', 'owner'],
        ['Zoe', 'member'],
      ]
    )
  })

  it('lists the personal workspace first, then the rest by name', () => {
    const teams = remoteTeams([
      { workspace: { id: 'w2', name: 'Zed' }, agents: [], members: [] },
      { workspace: { id: 'w3', name: 'Acme' }, agents: [], members: [] },
      { workspace: { id: 'w1', name: 'Home', isPersonal: true }, agents: [], members: [] },
    ])
    assert.deepEqual(
      teams.map((team) => team.workspaceName),
      ['Home', 'Acme', 'Zed']
    )
  })
})
