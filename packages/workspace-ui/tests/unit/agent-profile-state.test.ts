import { expect, test } from 'bun:test'
import {
  agentProfileIds,
  agentProfileLabel,
  agentProfileStateNotice,
} from '../../src/agent-profile-state'

test('a missing profile version keeps the version-specific notice', () => {
  expect(agentProfileStateNotice({ id: 'general', state: 'missing', version: '3' })).toBe(
    'This profile version is missing. Choose an approved, compatible version in Customize.'
  )
})

test('available and unavailable profiles keep their existing notices', () => {
  expect(agentProfileStateNotice({ id: 'general', state: 'available', version: '3' })).toBe(
    'The selected profile version is configured.'
  )
  expect(agentProfileStateNotice({ id: 'general', state: 'unavailable', version: '3' })).toContain(
    'Profile check unavailable'
  )
})

test('the Agents card names a profile instead of printing catalog ids (#249)', () => {
  expect(
    agentProfileLabel({
      id: 'prf_01K8Z0CTYEAD0000000000000A',
      version: 'pfv_01K8Z0CTYEAD0000000000000B',
      state: 'available',
    })
  ).toBe('Built-in Octy lead')
  const hosted = {
    id: 'prf_01K9ABCDEFGHJKMNPQRSTVWXYZ',
    version: 'pfv_01K9ABCDEFGHJKMNPQRSTVWXYZ',
    state: 'available',
  } as const
  expect(agentProfileLabel(hosted)).toBe('Workspace profile')
  expect(agentProfileLabel({ ...hosted, revision: 4 })).toBe('Workspace profile · revision 4')
  expect(agentProfileLabel(hosted)).not.toContain('prf_')
  expect(agentProfileIds(hosted)).toBe(
    'prf_01K9ABCDEFGHJKMNPQRSTVWXYZ · pfv_01K9ABCDEFGHJKMNPQRSTVWXYZ'
  )
  expect(agentProfileLabel({ id: 'general', version: '3', state: 'available' })).toBe('general · 3')
})
