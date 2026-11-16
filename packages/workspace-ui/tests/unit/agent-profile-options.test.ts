import { describe, expect, test } from 'bun:test'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'

import {
  agentProfileOptions,
  chosenAgentProfileOption,
  OCTY_PROFILE_OPTION,
  selectedAgentProfileOption,
} from '../../src/agent-profile-options'

describe('Agent profile options', () => {
  test('offers only Octy for a new Agent', () => {
    expect(agentProfileOptions()).toEqual([OCTY_PROFILE_OPTION])
  })

  test('keeps an Agent pin on another profile, without re-pinning it', () => {
    const profile = { id: 'prf_gone', state: 'revoked', version: 'pfv_gone' } as const
    const options = agentProfileOptions(profile)
    expect(options.map((option) => option.label)).toEqual(['Octy', 'Current profile'])
    const selected = selectedAgentProfileOption(options, profile)
    expect(selected).toMatchObject({
      detail: 'revoked',
      label: 'Current profile',
      profileVersion: 'pfv_gone',
    })
  })

  test('selects Octy for the built-in lead pin and for a new Agent', () => {
    const lead = {
      id: DEVICE_LEAD_PROFILE_PIN.profileId,
      state: 'available',
      version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
    } as const
    const options = agentProfileOptions(lead)
    expect(options).toEqual([OCTY_PROFILE_OPTION])
    expect(selectedAgentProfileOption(options, lead)).toBe(OCTY_PROFILE_OPTION)
    expect(selectedAgentProfileOption(options, undefined)).toBe(OCTY_PROFILE_OPTION)
  })
})

describe('submitted profile choice', () => {
  test('names the offered option and never substitutes a missing one', () => {
    const profile = { id: 'prf_a', state: 'available', version: 'pfv_a' } as const
    const before = agentProfileOptions(profile)
    const chosen = before[1]!
    expect(chosenAgentProfileOption(before, chosen.value)).toBe(chosen)
    // A list that no longer holds the chosen version names nothing for it.
    const after = agentProfileOptions()
    expect(chosenAgentProfileOption(after, chosen.value)).toBeUndefined()
    expect(chosenAgentProfileOption(after, null)).toBeUndefined()
  })

  test('Customize keeps the Agent pin, because it stays offered', () => {
    const profile = { id: 'prf_gone', state: 'revoked', version: 'pfv_gone' } as const
    const options = agentProfileOptions(profile)
    const current = selectedAgentProfileOption(options, profile)
    expect(chosenAgentProfileOption(options, current.value)).toBe(current)
  })
})
