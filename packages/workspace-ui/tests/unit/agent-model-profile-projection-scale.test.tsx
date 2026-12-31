// Large model/profile fixtures: the dialog projects choices in one pass, indexes the selected
// model, reuses unchanged options/rows, skips choice scans while typing/saving, formats/lowercases
// repeated values once, and keeps the service/turn lookups exact and linear.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiAgentModelProfile } from '@adea-ai/api-client'
import type { ApiModelThinkingLevel } from '@adea-ai/api-client/model-connections'

import type { SelectableModel } from '../../src/lead-model-state'
import { clearRecordedToasts, recordedTitles } from './toast-recorder'
import { until } from './until'

GlobalRegistrator.register({ url: 'http://localhost/' })

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { AgentModelProfileDialog, modelProfileChoices, effortChoices } =
  await import('../../src/agent-model-profile-dialog')
const { modelProfileChoiceValue, projectModelProfileChoices } =
  await import('../../src/agent-model-profile-projection')
const { withAgentModelProfile } = await import('../../src/agent-model-profile-choice')
const { agentModelProfilesService } = await import('../../src/agent-model-profiles-service')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'xai',
  'groq',
  'mistral',
  'deepseek',
  'cerebras',
  'fireworks',
  'meta',
  'nvidia',
  'together',
  'zai',
]
const LEVELS: readonly (readonly ApiModelThinkingLevel[] | undefined)[] = [
  undefined,
  ['low', 'high'],
  ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
]
const SAVED_INDEX = 50

function modelAt(index: number, prefix: string): SelectableModel {
  const provider = PROVIDERS[(index * 5) % PROVIDERS.length]!
  const levels = LEVELS[index % 3]
  return {
    choice: {
      connectionRef: `conn_${index % 24}`,
      providerModel: `${provider}/family-${prefix}-${index}${index % 4 === 0 ? '-20260101' : ''}`,
    },
    provider,
    accountRef: `acct_${index % 24}`,
    authKind: 'api_key',
    fundingSource: 'byo_api',
    ...(levels ? { thinkingLevels: levels } : {}),
  }
}

function makeModels(count: number, prefix: string): SelectableModel[] {
  return Array.from({ length: count }, (_, index) => modelAt(index, prefix))
}

function profileFor(models: readonly SelectableModel[], name = 'Fast'): ApiAgentModelProfile {
  const saved = models[SAVED_INDEX]!
  return {
    id: 'mp_saved',
    name,
    connectionRef: saved.choice.connectionRef,
    providerModel: saved.choice.providerModel,
    thinkingLevel: 'high',
    revision: 2,
    agentCount: 3,
    updatedAt: '2026-12-22T00:00:00.000Z',
  }
}

function instrument(models: readonly SelectableModel[]) {
  const reads = {
    model: 0,
    choice: 0,
    modelFields: {} as Record<string, number>,
    choiceFields: {} as Record<string, number>,
  }
  const proxied = models.map((model) => {
    const choice = new Proxy(model.choice, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.choice += 1
          reads.choiceFields[property] = (reads.choiceFields[property] ?? 0) + 1
        }
        return Reflect.get(target, property, receiver)
      },
    })
    return new Proxy(
      { ...model, choice },
      {
        get(target, property, receiver) {
          if (typeof property === 'string') {
            reads.model += 1
            reads.modelFields[property] = (reads.modelFields[property] ?? 0) + 1
          }
          return Reflect.get(target, property, receiver)
        },
      }
    ) as unknown as SelectableModel
  })
  const reset = () => {
    reads.model = 0
    reads.choice = 0
    reads.modelFields = {}
    reads.choiceFields = {}
  }
  return { models: proxied as readonly SelectableModel[], reads, reset }
}

const nameInput = () =>
  document.querySelector<HTMLInputElement>('input[placeholder="Fast and cheap"]')!
const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.textContent?.trim() === text || candidate.getAttribute('aria-label') === text
  )
const trigger = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
const setInput = (input: HTMLInputElement, value: string) => {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
const settle = async () => {
  for (let index = 0; index < 12; index++) await Promise.resolve()
}

function mountDialog(options: {
  models: readonly SelectableModel[]
  profile: ApiAgentModelProfile | (() => ApiAgentModelProfile | undefined)
  update?: (id: string, input: unknown) => Promise<readonly ApiAgentModelProfile[]>
  remove?: (id: string) => Promise<readonly ApiAgentModelProfile[]>
  onSaved?: (profiles: readonly ApiAgentModelProfile[], savedId: string | null) => void
}) {
  const root = document.createElement('div')
  document.body.append(root)
  const service = {
    list: async () => [],
    models: async () => options.models,
    create: async () => [],
    update: options.update ?? (async () => []),
    remove: options.remove ?? (async () => []),
  }
  const profileAccessor =
    typeof options.profile === 'function'
      ? options.profile
      : () => options.profile as ApiAgentModelProfile
  const onSaved = options.onSaved ?? (() => undefined)
  const dispose = render(
    () => (
      <AgentModelProfileDialog
        service={service as never}
        profile={profileAccessor() as never}
        onClose={() => undefined}
        onSaved={onSaved as never}
      />
    ),
    root
  )
  mounted.push(() => {
    dispose()
    root.remove()
  })
}

test('large projections preserve order, labels, saved unavailable and read only public fields linearly', () => {
  const raw = makeModels(600, 'projection')
  const { models, reads } = instrument(raw)
  const savedReads = { connectionRef: 0, providerModel: 0, thinkingLevel: 0 }
  const savedPick = {
    connectionRef: raw[SAVED_INDEX]!.choice.connectionRef,
    providerModel: raw[SAVED_INDEX]!.choice.providerModel,
  }
  const saved = new Proxy(
    {
      ...savedPick,
      thinkingLevel: 'high' as const,
    },
    {
      get(target, property, receiver) {
        if (
          property === 'connectionRef' ||
          property === 'providerModel' ||
          property === 'thinkingLevel'
        )
          savedReads[property] += 1
        return Reflect.get(target, property, receiver)
      },
    }
  )

  const choices = modelProfileChoices(models, saved)
  expect(savedReads).toEqual({ connectionRef: 1, providerModel: 1, thinkingLevel: 1 })
  expect(choices).toHaveLength(600)
  expect(choices[0]).toMatchObject({
    value: modelProfileChoiceValue(raw[0]!.choice.connectionRef, raw[0]!.choice.providerModel),
    label: 'Family Projection 0',
    detail: 'OpenAI',
    connectionRef: raw[0]!.choice.connectionRef,
    providerModel: raw[0]!.choice.providerModel,
  })
  expect(choices[1]!.detail).toBe('Groq')
  expect(choices[599]!.label).toBe('Family Projection 599')
  // A listed saved pick is not appended a second time.
  expect(choices.filter((choice) => choice.connectionRef === savedPick.connectionRef)).toHaveLength(
    raw.filter((model) => model.choice.connectionRef === savedPick.connectionRef).length
  )
  // One model/choice read each, no private inventory fields, and saved fields read once.
  expect(reads.modelFields.choice).toBe(600)
  expect(reads.modelFields.provider).toBe(600)
  expect(reads.modelFields.thinkingLevels).toBe(600)
  expect(reads.choiceFields.connectionRef).toBe(600)
  expect(reads.choiceFields.providerModel).toBe(600)
  expect(reads.model).toBe(1800)
  expect(reads.choice).toBe(1200)
  for (const field of ['accountRef', 'authKind', 'fundingSource', 'costLatency'])
    expect(reads.modelFields[field] ?? 0).toBe(0)
  // A supplied levels array keeps its identity; absent levels are empty.
  expect(choices[SAVED_INDEX]!.levels).toBe(
    raw[SAVED_INDEX]!.thinkingLevels ?? choices[SAVED_INDEX]!.levels
  )
  expect(choices[0]!.levels).toEqual([])

  // A saved model the machine no longer lists stays last as unavailable, without duplicating one.
  const missing = modelProfileChoices(raw, {
    connectionRef: 'conn_gone',
    providerModel: 'anthropic/removed-model',
    thinkingLevel: 'max',
  })
  expect(missing).toHaveLength(601)
  expect(missing.at(-1)).toMatchObject({
    value: modelProfileChoiceValue('conn_gone', 'anthropic/removed-model'),
    label: 'Removed Model',
    detail: 'Not available',
    connectionRef: 'conn_gone',
    providerModel: 'anthropic/removed-model',
    levels: ['max'],
  })
  expect(
    modelProfileChoices(raw, {
      connectionRef: 'conn_gone',
      providerModel: 'anthropic/removed-model',
      thinkingLevel: null,
    }).at(-1)!.levels
  ).toEqual([])

  // Duplicate model picks stay in order; a saved match still does not append another.
  const duplicate = [raw[0]!, raw[0]!]
  const duplicated = modelProfileChoices(duplicate, {
    connectionRef: raw[0]!.choice.connectionRef,
    providerModel: raw[0]!.choice.providerModel,
    thinkingLevel: null,
  })
  expect(duplicated).toHaveLength(2)
  expect(duplicated[0]).toEqual(duplicated[1])
})

test('unchanged projections reuse the projection and choices; changed/reordered models reuse only matching choices', () => {
  const saved = {
    connectionRef: 'conn_gone',
    providerModel: 'anthropic/removed-model',
    thinkingLevel: 'high' as const,
  }
  const raw = makeModels(40, 'reuse')
  const first = projectModelProfileChoices(raw, saved)
  expect(first.choices).toHaveLength(41)
  expect(first.choiceByValue.get(first.choices[0]!.value)).toBe(first.choices[0])

  // Fresh equal objects and arrays are the same projection.
  const cloned = makeModels(40, 'reuse')
  const second = projectModelProfileChoices(cloned, saved, first)
  expect(second).toBe(first)
  expect(second.choices).toBe(first.choices)
  expect(second.choiceByValue).toBe(first.choiceByValue)
  expect(second.choices[0]).toBe(first.choices[0])
  expect(second.choices.at(-1)).toBe(first.choices.at(-1))

  // Reordering keeps each unchanged option object and updates the index map.
  const reordered = [cloned[1]!, cloned[0]!, ...cloned.slice(2)]
  const third = projectModelProfileChoices(reordered, saved, first)
  expect(third).not.toBe(first)
  expect(third.choices[0]).toBe(first.choices[1])
  expect(third.choices[1]).toBe(first.choices[0])
  expect(third.choiceByValue.get(third.choices[0]!.value)).toBe(third.choices[0])

  // A changed provider/levels replaces only that option; the rest keep their objects.
  const changed = makeModels(40, 'reuse')
  changed[3] = {
    ...changed[3]!,
    provider: 'zai',
    thinkingLevels: ['max'],
  }
  const fourth = projectModelProfileChoices(changed, saved, third)
  expect(fourth.choices[0]).toBe(third.choices[1])
  expect(fourth.choices[3]).not.toBe(third.choices[3])
  expect(fourth.choices[3]).toMatchObject({ detail: 'Z.AI', levels: ['max'] })
  expect(fourth.choices[4]).toBe(third.choices[4])

  // A changed saved profile replaces just the unavailable tail.
  const otherSaved = projectModelProfileChoices(
    changed,
    { connectionRef: 'conn_other', providerModel: 'anthropic/removed-model', thinkingLevel: null },
    fourth
  )
  expect(otherSaved.choices.at(-1)).toMatchObject({
    connectionRef: 'conn_other',
    detail: 'Not available',
    levels: [],
  })
  expect(otherSaved.choices[0]).toBe(fourth.choices[0])

  // A saved pick that becomes listed removes the unavailable tail; listing it again restores no tail.
  const listedSaved = {
    connectionRef: changed[0]!.choice.connectionRef,
    providerModel: changed[0]!.choice.providerModel,
    thinkingLevel: 'low' as const,
  }
  const fifth = projectModelProfileChoices(changed, listedSaved, fourth)
  expect(fifth.choices).toHaveLength(40)
  expect(fifth.choices.at(-1)!.detail).not.toBe('Not available')
})

test('effort choices keep Auto and the model levels in order', () => {
  expect(effortChoices(['low', 'high'])).toEqual([
    { value: '', label: 'Auto' },
    { value: 'low', label: 'Low' },
    { value: 'high', label: 'High' },
  ])
  expect(effortChoices([])).toEqual([{ value: '', label: 'Auto' }])
})

test('a dialog keeps choices and open option DOM across an unchanged profile refresh without rereading models', async () => {
  const raw = makeModels(120, 'refresh')
  const { models, reads, reset } = instrument(raw)
  const initial = profileFor(raw)
  const [profile, setProfile] = createSignal<ApiAgentModelProfile>(initial)
  mountDialog({ models, profile: profile as () => ApiAgentModelProfile })

  await until(() => !trigger('Model').disabled, 'the models to load')
  const label = modelProfileChoices(raw, initial)[0]!.label
  const savedLabel = modelProfileChoices(raw, initial)[SAVED_INDEX]!.label
  expect(trigger('Model').textContent).toContain(savedLabel)
  expect(reads.model).toBeGreaterThan(0)
  for (const field of ['accountRef', 'authKind', 'fundingSource', 'costLatency'])
    expect(reads.modelFields[field] ?? 0).toBe(0)

  trigger('Model').click()
  await settle()
  const optionsBefore = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
  expect(optionsBefore).toHaveLength(120)
  expect(optionsBefore[0]!.textContent).toContain(label)
  const keptOption = optionsBefore[SAVED_INDEX]!

  // A renamed/re-revised profile with the same model/effort must update the title but not reproject.
  reset()
  setProfile({ ...initial, name: 'Renamed', revision: 5, agentCount: 9 })
  await settle()
  expect(document.body.textContent).toContain('Edit Renamed')
  expect(trigger('Model').textContent).toContain(savedLabel)
  expect(reads.model).toBe(0)
  expect(reads.choice).toBe(0)
  const optionsAfter = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
  expect(optionsAfter[SAVED_INDEX]).toBe(keptOption)
  expect(keptOption.isConnected).toBe(true)
})

test('typing and saving avoid model choice scans and repeated lowercasing while keeping validation and actions', async () => {
  const raw = makeModels(240, 'save')
  const { models, reads, reset } = instrument(raw)
  const profile = profileFor(raw)
  const returned: ApiAgentModelProfile[] = Array.from({ length: 300 }, (_, index) => ({
    id: `mp_${index}`,
    name: index === 299 ? 'fAsT' : `Profile ${index}`,
    connectionRef: `conn_${index % 3}`,
    providerModel: `model-${index}`,
    thinkingLevel: null,
    revision: 1,
    agentCount: 0,
    updatedAt: '2026-12-22T00:00:00.000Z',
  }))
  const updates: { id: string; input: Record<string, unknown> }[] = []
  let saved: { profiles: readonly ApiAgentModelProfile[]; id: string | null } | undefined
  mountDialog({
    models,
    profile,
    update: async (id, input) => {
      updates.push({ id, input: input as Record<string, unknown> })
      return returned
    },
    onSaved: (profiles, id) => (saved = { profiles, id }),
  })

  await until(() => !trigger('Model').disabled, 'the models to load')
  const saveButton = button('Save profile')!
  expect(saveButton.disabled).toBe(false)
  reset()

  let choiceFindCalls = 0
  let choiceFindScanned = 0
  let inputLowercaseCalls = 0
  const originalFind = Array.prototype.find
  const originalLower = String.prototype.toLowerCase
  const findSpy = spyOn(Array.prototype, 'find').mockImplementation(function (
    this: unknown[],
    ...args: unknown[]
  ) {
    const predicate = args[0] as (value: unknown, index: number, array: unknown[]) => unknown
    const thisArg = args[1]
    const first = this[0]
    if (
      this.length >= 100 &&
      first &&
      typeof first === 'object' &&
      'levels' in first &&
      'value' in first &&
      'connectionRef' in first
    ) {
      choiceFindCalls += 1
      for (let index = 0; index < this.length; index++) {
        choiceFindScanned += 1
        if (predicate.call(thisArg, this[index], index, this)) return this[index]
      }
      return undefined
    }
    return (originalFind as never as (...rest: unknown[]) => unknown).apply(this, args)
  })
  const lowerSpy = spyOn(String.prototype, 'toLowerCase').mockImplementation(function (
    this: string
  ) {
    if (this === 'Fast') inputLowercaseCalls += 1
    return originalLower.call(this)
  })
  try {
    for (let index = 0; index < 12; index++) {
      setInput(nameInput(), index % 2 === 0 ? 'Fast!' : 'Fast')
      await settle()
      expect(saveButton.disabled).toBe(false)
    }
    setInput(nameInput(), '   ')
    await settle()
    expect(saveButton.disabled).toBe(true)
    setInput(nameInput(), 'Fast')
    await settle()
    expect(saveButton.disabled).toBe(false)
    expect(reads.model).toBe(0)

    saveButton.click()
    await until(() => saved !== undefined, 'the save to finish')
    expect(inputLowercaseCalls).toBe(1)
  } finally {
    findSpy.mockRestore()
    lowerSpy.mockRestore()
  }

  expect(choiceFindCalls).toBe(0)
  expect(choiceFindScanned).toBe(0)
  expect(reads.model).toBe(0)
  expect(updates).toEqual([
    {
      id: 'mp_saved',
      input: {
        name: 'Fast',
        connectionRef: profile.connectionRef,
        providerModel: profile.providerModel,
        thinkingLevel: 'high',
        expectedRevision: 2,
      },
    },
  ])
  expect(saved?.profiles).toBe(returned)
  expect(saved?.id).toBe('mp_299')
  await until(() => recordedTitles().includes('Fast was saved'), 'the saved toast')
})

test('model and effort selection preserves exact options, resets unsupported effort and saves it', async () => {
  const models: SelectableModel[] = [
    {
      choice: { connectionRef: 'c0', providerModel: 'gpt-5' },
      provider: 'openai',
      accountRef: 'a0',
      authKind: 'api_key',
      fundingSource: 'byo_api',
      thinkingLevels: ['low', 'high'],
    },
    {
      choice: { connectionRef: 'c1', providerModel: 'claude-opus-5-5' },
      provider: 'anthropic',
      accountRef: 'a1',
      authKind: 'api_key',
      fundingSource: 'byo_api',
      thinkingLevels: ['low', 'medium', 'high'],
    },
    {
      choice: { connectionRef: 'c2', providerModel: 'plain-model' },
      provider: 'openai',
      accountRef: 'a2',
      authKind: 'api_key',
      fundingSource: 'byo_api',
    },
  ]
  const profile: ApiAgentModelProfile = {
    id: 'mp_1',
    name: 'Fast',
    connectionRef: 'c0',
    providerModel: 'gpt-5',
    thinkingLevel: 'high',
    revision: 4,
    agentCount: 1,
    updatedAt: '2026-12-22T00:00:00.000Z',
  }
  const updates: Record<string, unknown>[] = []
  mountDialog({
    models,
    profile,
    update: async (_id, input) => {
      updates.push(input as Record<string, unknown>)
      return [profile]
    },
  })
  await until(() => !trigger('Model').disabled, 'the models')
  expect(trigger('Model').textContent).toContain('Gpt 5')
  expect(trigger('Effort').textContent).toContain('High')

  trigger('Effort').click()
  await settle()
  expect(
    [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((option) =>
      option.textContent?.trim()
    )
  ).toEqual(['Auto', 'Low', 'High'])
  ;[...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((option) => option.textContent?.trim() === 'Low')!
    .click()
  await settle()
  expect(trigger('Effort').textContent).toContain('Low')

  // Picking a model without effort clears effort and disables the effort picker.
  trigger('Model').click()
  await settle()
  const modelOptions = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
  expect(modelOptions.map((option) => option.textContent?.trim())).toEqual([
    'Gpt 5OpenAI',
    'Claude Opus 5.5Anthropic',
    'Plain ModelOpenAI',
  ])
  modelOptions[2]!.click()
  await settle()
  expect(trigger('Model').textContent).toContain('Plain Model')
  expect(trigger('Effort').disabled).toBe(true)

  button('Save profile')!.click()
  await until(() => updates.length === 1, 'the save')
  expect(updates[0]).toEqual({
    name: 'Fast',
    connectionRef: 'c2',
    providerModel: 'plain-model',
    thinkingLevel: null,
    expectedRevision: 4,
  })
})

test('a turn profile lookup reads the agent profile id once and returns only the model fields', async () => {
  const profiles = Array.from({ length: 300 }, (_, index) => ({
    id: `mp_${index}`,
    name: `Profile ${index}`,
    connectionRef: `conn_${index % 14}`,
    providerModel: `model-${index}`,
    thinkingLevel: index === 299 ? ('high' as const) : null,
    revision: 1,
    agentCount: index,
    updatedAt: '2026-12-22T00:00:00.000Z',
  }))
  const reads = {
    agentProfileId: 0,
    id: 0,
    thinkingLevel: 0,
    connectionRef: 0,
    providerModel: 0,
    name: 0,
    index: 0,
  }
  const proxiedProfiles = profiles.map(
    (profile) =>
      new Proxy(profile, {
        get(target, property, receiver) {
          if (
            property === 'id' ||
            property === 'thinkingLevel' ||
            property === 'connectionRef' ||
            property === 'providerModel' ||
            property === 'name'
          )
            reads[property] += 1
          return Reflect.get(target, property, receiver)
        },
      })
  )
  const list = new Proxy(proxiedProfiles, {
    get(target, property, receiver) {
      if (typeof property === 'string') {
        const index = Number(property)
        if (Number.isInteger(index) && index >= 0) reads.index += 1
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const agent = new Proxy(
    { modelProfileId: 'mp_299' },
    {
      get(target, property, receiver) {
        if (property === 'modelProfileId') reads.agentProfileId += 1
        return Reflect.get(target, property, receiver)
      },
    }
  )
  let listCalls = 0
  const client = {
    listAgentModelProfiles: async () => {
      listCalls += 1
      return list
    },
  }
  const choices = {}
  const picked = await withAgentModelProfile(client as never, 'ws_1', agent as never, choices)
  expect(picked).toEqual({
    lead: { connectionRef: 'conn_5', providerModel: 'model-299', thinkingLevel: 'high' },
  })
  expect(Object.keys((picked as { lead: object }).lead)).toEqual([
    'connectionRef',
    'providerModel',
    'thinkingLevel',
  ])
  expect(reads.agentProfileId).toBe(1)
  expect(reads.id).toBe(300)
  expect(reads.thinkingLevel).toBe(1)
  expect(reads.connectionRef).toBe(1)
  expect(reads.providerModel).toBe(1)
  expect(reads.name).toBe(0)
  expect(reads.index).toBe(300)
  expect(listCalls).toBe(1)

  // An explicit chat model wins without touching the agent or the profile list.
  const chosen = { lead: { connectionRef: 'c', providerModel: 'm' } }
  expect(await withAgentModelProfile(client as never, 'ws_1', agent as never, chosen)).toBe(chosen)
  expect(listCalls).toBe(1)
  const noProfileAgent = { modelProfileId: null }
  expect(
    await withAgentModelProfile(client as never, 'ws_1', noProfileAgent as never, choices)
  ).toBe(choices)
  expect(listCalls).toBe(1)
  const missingAgent = new Proxy(
    { modelProfileId: 'mp_missing' },
    {
      get(target, property, receiver) {
        if (property === 'modelProfileId') reads.agentProfileId += 1
        return Reflect.get(target, property, receiver)
      },
    }
  )
  expect(
    await withAgentModelProfile(
      { listAgentModelProfiles: async () => [] },
      'ws_1',
      missingAgent as never,
      choices
    )
  ).toBe(choices)
  expect(reads.agentProfileId).toBe(2)
})

const connectionRefFor = (index: number) => `mconn_${index.toString(16).padStart(32, '0')}`

test('the service reuses a projection for an unchanged response object but never for a fresh response', async () => {
  const target = {
    location: 'local_device',
    harness: 'pi',
    harnessVersion: '1.0.0',
    providerBinding: 'pi_model_runtime',
  } as const
  const inventory = (models: readonly string[]) => ({
    availability: 'available' as const,
    canManage: true,
    target,
    connections: [
      {
        connectionRef: connectionRefFor(1),
        revision: 1,
        provider: 'anthropic',
        accountRef: 'account-1',
        authKind: 'api_key' as const,
        fundingSource: 'byo_api' as const,
        status: 'active' as const,
        models: models.map((providerModel) => ({
          providerModel,
          readiness: { ready: true, reasonCode: 'READY', remedy: null },
          thinkingLevels: ['low', 'high'] as const,
        })),
      },
    ],
  })
  const firstInventory = inventory(['model-a', 'model-b'])
  const secondInventory = inventory(['model-c'])
  const calls: string[] = []
  let workspaceId = 'ws_1'
  let workspaceReads = 0
  const client = {
    listAgentModelProfiles: async (workspace: string) => {
      calls.push(`list:${workspace}`)
      return []
    },
    createAgentModelProfile: async (workspace: string, input: unknown) => {
      calls.push(`create:${workspace}:${JSON.stringify(input)}`)
      return []
    },
    updateAgentModelProfile: async (workspace: string, id: string, input: unknown) => {
      calls.push(`update:${workspace}:${id}:${JSON.stringify(input)}`)
      return []
    },
    deleteAgentModelProfile: async (workspace: string, id: string) => {
      calls.push(`delete:${workspace}:${id}`)
      return []
    },
    listModelConnections: async (workspace: string) => {
      calls.push(`models:${workspace}`)
      if (workspace === 'ws_invalid') {
        return {
          ...firstInventory,
          connections: [{ ...firstInventory.connections[0]!, connectionRef: 'not-a-ref' }],
        }
      }
      return workspace === 'ws_2' ? secondInventory : firstInventory
    },
  }
  const service = agentModelProfilesService(client as never, () => {
    workspaceReads += 1
    return workspaceId
  })

  const first = await service.models()
  const again = await service.models()
  expect(first.map((model) => model.choice.providerModel)).toEqual(['model-a', 'model-b'])
  expect(first[0]).toMatchObject({
    choice: { connectionRef: connectionRefFor(1), providerModel: 'model-a' },
    provider: 'anthropic',
    authKind: 'api_key',
    fundingSource: 'byo_api',
  })
  expect(again).toBe(first)
  expect(calls.filter((call) => call === 'models:ws_1')).toHaveLength(2)
  expect(workspaceReads).toBe(2)

  // A fresh response with a changed inventory is projected, never served from the old cache.
  workspaceId = 'ws_2'
  const changed = await service.models()
  expect(changed).not.toBe(first)
  expect(changed.map((model) => model.choice.providerModel)).toEqual(['model-c'])
  expect(workspaceReads).toBe(3)

  // The service still applies the strict projection validation.
  workspaceId = 'ws_invalid'
  expect(await service.models()).toEqual([])

  // Thin route wrappers still call each client method with the current workspace.
  workspaceId = 'ws_3'
  await service.list()
  await service.create({
    name: 'Fast',
    connectionRef: 'conn',
    providerModel: 'model',
    thinkingLevel: null,
  })
  await service.update('mp_1', {
    name: 'Fast',
    connectionRef: 'conn',
    providerModel: 'model',
    thinkingLevel: 'high',
    expectedRevision: 2,
  })
  await service.remove('mp_1')
  expect(calls.slice(-4)).toEqual([
    'list:ws_3',
    'create:ws_3:{"name":"Fast","connectionRef":"conn","providerModel":"model","thinkingLevel":null}',
    'update:ws_3:mp_1:{"name":"Fast","connectionRef":"conn","providerModel":"model","thinkingLevel":"high","expectedRevision":2}',
    'delete:ws_3:mp_1',
  ])
  expect(workspaceReads).toBe(8)
})
