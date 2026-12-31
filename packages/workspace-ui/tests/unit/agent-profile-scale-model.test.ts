import { expect, test } from 'bun:test'
import type {
  ApiAgentModelOption,
  ApiAgentProfileDraft,
  ApiAgentProfileSettings,
} from '@adea-ai/api-client'

import {
  draftChanged,
  draftOnto,
  effectiveLines,
  effortChoices,
  modelChoices,
  modelKey,
  modelOfKey,
  runsOnChoices,
} from '../../src/agent-profile-model'
import {
  agentProfileOptions,
  chosenAgentProfileOption,
  OCTY_PROFILE_OPTION,
  selectedAgentProfileOption,
} from '../../src/agent-profile-options'

/** Counts indexed reads on an array, the operand work a naive repeated scan would show. */
function counted<T>(values: readonly T[]) {
  const signal = { reads: 0 }
  const proxy = new Proxy(values, {
    get(target, property, receiver) {
      if (property === 'length') signal.reads += 1
      else if (typeof property === 'string') {
        const index = Number(property)
        if (Number.isInteger(index) && index >= 0) signal.reads += 1
      }
      return Reflect.get(target, property, receiver)
    },
  }) as readonly T[]
  return { values: proxy, signal }
}

const skills = (count: number, prefix = 's') =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    name: `Skill ${index}`,
    digest: `d-${index}`,
  }))

const settings = (over: Partial<ApiAgentProfileSettings> = {}): ApiAgentProfileSettings =>
  ({
    instructions: null,
    skills: [],
    model: null,
    effort: null,
    runsOn: { kind: 'default' },
    ...over,
  }) as ApiAgentProfileSettings

test('large skill merges read each input linearly and preserve order', () => {
  const before = skills(800, 's')
  const onto = skills(600, 's')
  const draftIds = [
    ...onto.map((skill) => skill.id),
    ...Array.from({ length: 200 }, (_, index) => `new-${index}`),
  ]
  const fromCounted = counted(before)
  const ontoCounted = counted(onto)
  const draftCounted = counted(draftIds)
  const result = draftOnto(
    {
      instructions: null,
      skillIds: draftCounted.values,
      renewSkillIds: ['new-199', 's-0'],
      model: null,
      effort: null,
      runsOn: { kind: 'default' },
    },
    settings({ skills: fromCounted.values }),
    settings({ skills: ontoCounted.values })
  )
  // Skills someone removed stay gone, new ones are kept, and renewals are filtered.
  expect(result.skillIds).toHaveLength(800)
  expect(result.skillIds.slice(0, 5)).toEqual(['s-0', 's-1', 's-2', 's-3', 's-4'])
  expect(result.skillIds[599]).toBe('s-599')
  expect(result.skillIds[600]).toBe('new-0')
  expect(result.skillIds.at(-1)).toBe('new-199')
  expect(result.renewSkillIds).toEqual(['new-199', 's-0'])
  // The old nested includes() scans read quadratically; linear Set membership stays near a few k.
  expect(
    fromCounted.signal.reads + ontoCounted.signal.reads + draftCounted.signal.reads
  ).toBeLessThan(20_000)
})

test('unchanged instructions short-circuit without reading the skill list', () => {
  const savedSkills = counted(skills(1000))
  const saved = settings({ skills: savedSkills.values, instructions: 'Same' })
  const skillIds = Array.from({ length: 1000 }, (_, index) => `s-${index}`)
  let draft: ApiAgentProfileDraft = {
    instructions: 'Changed',
    skillIds,
    model: null,
    effort: null,
    runsOn: { kind: 'default' },
  }
  expect(draftChanged(draft, saved)).toBe(true)
  expect(savedSkills.signal.reads).toBe(0)
  // Skill-only changes do compare the full list, still linearly.
  draft = { ...draft, instructions: 'Same' }
  expect(draftChanged(draft, saved)).toBe(false)
  expect(savedSkills.signal.reads).toBeLessThan(5000)
})

test('large preview lines stay in order with missing states marked once', () => {
  const effectiveSkills = [
    ...Array.from({ length: 600 }, (_, index) => ({
      id: `s-${index}`,
      name: `Skill ${index}`,
      state: 'on' as const,
    })),
    { id: 'missing', name: 'Removed skill', state: 'missing' as const },
  ]
  const lines = effectiveLines({
    instructions: null,
    model: { source: 'agent', providerModel: 'claude-opus-5-5', state: 'ready' },
    effort: { source: 'agent', level: 'high', state: 'ready' },
    runsOn: { source: 'agent', kind: 'machine', machineId: 'm', name: 'Studio', state: 'ready' },
    skills: effectiveSkills,
  })
  expect(lines.map((line) => line.label)).toEqual(['Model', 'Effort', 'Runs on', 'Skills'])
  expect(lines[0]!.value).toBe('Claude Opus 5.5')
  const skillLine = lines[3]!
  expect(skillLine.problem).toBe(true)
  expect(skillLine.value.startsWith('Skill 0, Skill 1, ')).toBe(true)
  expect(skillLine.value.endsWith(', Removed skill (not installed)')).toBe(true)
})

test('model, effort and machine choices keep their exact order at scale', () => {
  const models: ApiAgentModelOption[] = Array.from({ length: 600 }, (_, index) => ({
    connectionRef: `c-${index % 3}`,
    provider: index % 2 === 0 ? 'openai' : 'anthropic',
    providerModel: `family-${index}`,
    ready: index % 5 !== 0,
    thinkingLevels: index % 2 === 0 ? ['low', 'high'] : ['low'],
  }))
  const savedModel = { connectionRef: 'c-saved', providerModel: 'family-saved' }
  const options = {
    skills: [],
    skillsAvailable: true,
    models,
    modelsAvailable: true,
    workspaceModel: { providerModel: 'family-1', thinkingLevel: 'low' as const },
    machines: Array.from({ length: 120 }, (_, index) => ({
      id: `m-${index}`,
      name: `Machine ${index}`,
      usable: index % 7 !== 0,
    })),
    defaultMachine: 'This machine',
  }
  const choices = modelChoices(options, savedModel)
  expect(choices[0]).toEqual({ value: '', label: 'Default', detail: 'Family 1' })
  expect(choices[1]!.label).toBe('Family 1')
  expect(choices[1]!.detail).toBe('Anthropic')
  expect(choices.at(-1)).toMatchObject({
    value: modelKey(savedModel),
    label: 'Family Saved',
    detail: 'Not available',
  })
  expect(choices.filter((choice) => choice.value === modelKey(savedModel))).toHaveLength(1)

  const efforts = effortChoices(options, modelKey(models[4]!), 'max')
  expect(efforts).toEqual([
    { value: '', label: 'Auto' },
    { value: 'low', label: 'Low' },
    { value: 'high', label: 'High' },
    { value: 'max', label: 'Max', detail: 'Not available' },
  ])
  // Auto inherits the workspace effort when no model is picked.
  expect(effortChoices(options, '', null)[0]).toEqual({
    value: '',
    label: 'Auto',
    detail: 'Low',
  })

  const machines = runsOnChoices(options, { kind: 'machine', machineId: 'gone' })
  expect(machines[0]).toEqual({ value: 'default', label: 'Default', detail: 'This machine' })
  expect(machines[1]).toEqual({ value: 'this_machine', label: 'This machine' })
  expect(machines[2]!.value).toBe('machine:m-0')
  expect(machines[2 + 7]!.detail).toBe('Not available')
  expect(machines.at(-1)).toEqual({
    value: 'machine:gone',
    label: 'A removed machine',
    detail: 'Not available',
  })

  expect(modelOfKey(modelKey(savedModel))).toEqual(savedModel)
  // A key with an embedded separator keeps split()'s first two fields.
  expect(modelOfKey('a\u0000b\u0000c')).toEqual({ connectionRef: 'a', providerModel: 'b' })
  expect(modelOfKey('missing-separator')).toBeNull()
})

test('many named profiles keep order, pins and fallback selection', () => {
  const profiles = Array.from({ length: 120 }, (_, index) => ({
    id: `p-${index}`,
    name: `Profile ${index}`,
    connectionRef: `c-${index % 3}`,
    providerModel: `family-${index}`,
    thinkingLevel: index % 4 === 0 ? ('high' as const) : null,
    revision: 1,
    agentCount: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
  }))
  const current = { id: 'prf_current', version: 'pfv_current', state: 'available' } as const
  const options = agentProfileOptions(current, { profiles, state: 'ready' }, 'p-119')
  expect(options).toHaveLength(1 + profiles.length + 1)
  expect(options[0]!.value).toBe(OCTY_PROFILE_OPTION.value)
  expect(options[0]!.modelProfileId).toBeNull()
  expect(options[1]).toMatchObject({
    value: 'model:p-0',
    label: 'Profile 0',
    detail: 'Family 0 · High',
    profileId: 'prf_current',
    profileVersion: 'pfv_current',
    modelProfileId: 'p-0',
  })
  expect(options[1 + 119]).toMatchObject({
    value: 'model:p-119',
    label: 'Profile 119',
    detail: 'Family 119',
  })
  expect(options.at(-1)).toMatchObject({
    value: 'prf_current|pfv_current',
    label: 'Current profile',
    detail: 'pinned',
    modelProfileId: null,
  })
  expect(selectedAgentProfileOption(options, current, 'p-119')).toBe(options[1 + 119])
  expect(selectedAgentProfileOption(options, current, 'p-missing')).toBe(options.at(-1))
  expect(chosenAgentProfileOption(options, options[1 + 5]!.value)).toBe(options[1 + 5])

  const loading = agentProfileOptions(current, { profiles, state: 'loading' }, 'p-unknown')
  expect(loading.at(-2)).toMatchObject({
    value: 'model:p-unknown',
    label: 'Loading…',
    detail: '',
    unread: true,
    modelProfileId: 'p-unknown',
  })
  expect(loading.at(-1)).toMatchObject({ label: 'Current profile' })
})
