import { describe, expect, test } from 'bun:test'
import type { ApiCatalogItem } from '@adea-ai/api-client'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'

import {
  agentProfileOptions,
  chosenAgentProfileOption,
  OCTY_PROFILE_OPTION,
  selectedAgentProfileOption,
} from '../../src/agent-profile-options'

const item = (
  id: string,
  lifecycle: NonNullable<ApiCatalogItem['latestVersion']>['lifecycle'],
  kind: ApiCatalogItem['kind'] = 'profile'
): ApiCatalogItem => ({
  createdAt: '2026-11-01T00:00:00.000Z',
  displayName: `Profile ${id}`,
  id,
  kind,
  latestVersion: {
    contentDigest: 'sha256:x',
    createdAt: '2026-11-01T00:00:00.000Z',
    lifecycle,
    revision: 1,
    version: '3',
    versionId: `pfv_${id}`,
  },
  owner: 'workspace',
  readOnly: false,
})

describe('Agent profile options', () => {
  test('offers Octy first, then only published catalog profiles by name', () => {
    const options = agentProfileOptions([
      item('a', 'published'),
      item('b', 'draft'),
      item('c', 'revoked'),
      item('d', 'published', 'skill'),
    ])
    expect(options.map((option) => option.label)).toEqual(['Octy', 'Profile a'])
    expect(options[1]).toMatchObject({ detail: 'v3 · approved', profileVersion: 'pfv_a' })
  })

  test('keeps an Agent pin the catalog no longer offers, without re-pinning it', () => {
    const profile = { id: 'prf_gone', state: 'revoked', version: 'pfv_gone' } as const
    const options = agentProfileOptions([item('a', 'published')], profile)
    const selected = selectedAgentProfileOption(options, profile)
    expect(selected).toMatchObject({ label: 'Current profile', profileVersion: 'pfv_gone' })
  })

  test('selects Octy for the built-in lead pin and for a new Agent', () => {
    const lead = {
      id: DEVICE_LEAD_PROFILE_PIN.profileId,
      state: 'available',
      version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
    } as const
    const options = agentProfileOptions(undefined, lead)
    expect(options).toEqual([OCTY_PROFILE_OPTION])
    expect(selectedAgentProfileOption(options, lead)).toBe(OCTY_PROFILE_OPTION)
    expect(selectedAgentProfileOption(options, undefined)).toBe(OCTY_PROFILE_OPTION)
  })
})

describe('submitted profile choice', () => {
  test('names the offered option and never substitutes a missing one', () => {
    const before = agentProfileOptions([item('a', 'published')])
    const chosen = before[1]!
    expect(chosenAgentProfileOption(before, chosen.value)).toBe(chosen)
    // The catalog advances or revokes the chosen version after it was picked.
    const after = agentProfileOptions([item('b', 'published')])
    expect(chosenAgentProfileOption(after, chosen.value)).toBeUndefined()
    expect(chosenAgentProfileOption(after, null)).toBeUndefined()
  })

  test('Customize keeps an Agent pin the catalog dropped, because it stays offered', () => {
    const profile = { id: 'prf_gone', state: 'revoked', version: 'pfv_gone' } as const
    const options = agentProfileOptions([], profile)
    const current = selectedAgentProfileOption(options, profile)
    expect(chosenAgentProfileOption(options, current.value)).toBe(current)
  })
})
