import { describe, expect, test } from 'bun:test'
import { DEVICE_LEAD_PROFILE_PIN, type AgentSummary } from '@adea-ai/types'
import { withAgentProfileAvailability } from '../src/server/agent-profile-availability'

const suffix = '01JABCDEF0123456789ABCDEFG'
const profileId = `prf_${suffix}`
const profileVersion = `pfv_${suffix}`
const now = Date.parse('2026-10-07T06:00:00.000Z')
const checkedAt = new Date(now).toISOString()
const agent: AgentSummary = {
  id: 'agent-uuid',
  workspaceId: 'workspace-uuid',
  name: 'Engineer',
  lifecycleState: 'active',
  profile: { id: profileId, version: profileVersion, state: 'available', revision: 7 },
  presentationMetadata: {},
  createdAt: checkedAt,
  updatedAt: checkedAt,
}
const lead: AgentSummary = {
  ...agent,
  isWorkspaceLead: true,
  profile: {
    id: DEVICE_LEAD_PROFILE_PIN.profileId,
    version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
    state: 'missing',
    revision: 4,
  },
}

describe('exact-pin Agent availability', () => {
  test('the built-in device lead pin is available at any revision', () => {
    const [result] = withAgentProfileAvailability([lead], now)
    expect(result!.profile).toEqual({ ...lead.profile, state: 'available', checkedAt })
  })
  test('any other well-formed pin is unavailable: no served Control Plane holds a catalog', () => {
    const results = withAgentProfileAvailability(
      [
        agent,
        {
          ...agent,
          profile: {
            ...agent.profile,
            id: DEVICE_LEAD_PROFILE_PIN.profileId,
            version: `pfv_${'1'.repeat(26)}`,
          },
        },
      ],
      now
    )
    expect(results.map((result) => result.profile.state)).toEqual(['unavailable', 'unavailable'])
    // The pin and its revision are preserved; only the response-local state changes.
    expect(results[0]!.profile).toEqual({ ...agent.profile, state: 'unavailable', checkedAt })
  })
  test('a legacy/malformed reference is incompatible', () => {
    const [result] = withAgentProfileAvailability(
      [{ ...agent, profile: { id: 'engineer', version: 'latest', state: 'available' } }],
      now
    )
    expect(result!.profile.state).toBe('incompatible')
  })
  test('an empty inventory is empty', () => {
    expect(withAgentProfileAvailability([], now)).toEqual([])
  })
})
