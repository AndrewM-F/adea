// The model selector's module now loads ui's input group, whose click delegation needs a window
// when it is imported, so the DOM is registered before the selector and the composer load.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { ComposerModelOption } from '../src/chat/composer'

GlobalRegistrator.register()
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { findModel, modelSearchValue, needsSearch } =
  await import('@adea-ai/ui/components/composites/model-selector')
const {
  composerModelChoice,
  composerModelSelectorOptions,
  composerModelSelectorValue,
  CONTROL_PLANE_DEFAULT_MODEL_ID,
} = await import('../src/chat/composer')

const hostOptions: readonly ComposerModelOption[] = [
  { id: 'model-1', label: 'Model one', provider: 'Provider A' },
  { id: 'model-2', label: 'Model two' },
  {
    id: 'model-3',
    label: 'Model three',
    provider: 'Provider A',
    disabledReason: 'Not included in this workspace plan.',
  },
]

describe('composer model selector adapter', () => {
  test('lists the unpinned default first, then exactly the host options in order', () => {
    const models = composerModelSelectorOptions(hostOptions)
    expect(models.map((model) => model.id)).toEqual(['', 'model-1', 'model-2', 'model-3'])
    expect(models[0]).toMatchObject({ label: 'Control Plane default', provider: 'Default' })
    expect(models[1]?.provider).toBe('Provider A')
    // A host option without a provider is grouped, not given an invented one.
    expect(models[2]?.provider).toBe('Models')
    expect(composerModelSelectorOptions([]).map((model) => model.id)).toEqual([''])
  })

  test('keeps a disabled model listed with its reason and refuses to report it', () => {
    const models = composerModelSelectorOptions(hostOptions)
    expect(findModel(models, 'model-3')?.disabledReason).toBe(
      'Not included in this workspace plan.'
    )
    expect(composerModelChoice(hostOptions, 'model-3')).toBeUndefined()
    expect(composerModelChoice(hostOptions, 'model-2')).toBe('model-2')
    expect(composerModelChoice(hostOptions, 'unknown')).toBeUndefined()
    // A blank reason is not a reason: the option stays selectable.
    expect(
      composerModelChoice([{ id: 'model-4', label: 'Model four', disabledReason: ' ' }], 'model-4')
    ).toBe('model-4')
  })

  test('preserves the value contract: absent or blank is unpinned and reports blank', () => {
    expect(composerModelSelectorValue(undefined)).toBe(CONTROL_PLANE_DEFAULT_MODEL_ID)
    expect(composerModelSelectorValue('')).toBe('')
    expect(composerModelSelectorValue('model-1')).toBe('model-1')
    expect(composerModelChoice(hostOptions, '')).toBe('')
    expect(findModel(composerModelSelectorOptions(hostOptions), '')?.label).toBe(
      'Control Plane default'
    )
  })

  test('drops blank and repeated host ids so the default row stays unique', () => {
    const models = composerModelSelectorOptions([
      { id: '', label: 'Blank' },
      { id: '  ', label: 'Spaces' },
      { id: 'model-1', label: 'First' },
      { id: 'model-1', label: 'Second' },
    ])
    expect(models.map((model) => `${model.id}:${model.label}`)).toEqual([
      ':Control Plane default',
      'model-1:First',
    ])
  })

  test('every option is reachable by search, even in a short list', () => {
    const models = composerModelSelectorOptions(hostOptions)
    // The composer passes searchThreshold 0, so even one row gets a search box.
    expect(needsSearch(models.length, 0)).toBe(true)
    expect(modelSearchValue(models[1]!)).toContain('Provider A')
    expect(modelSearchValue(models[0]!)).toContain('Control Plane default')
  })
})
