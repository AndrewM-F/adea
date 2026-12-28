import { describe, expect, test } from 'bun:test'
import { MachineNotConnectedError } from '@adea-ai/api-client'

import { modelSetupBlock } from '../../src/model-setup-state'

const base = { readyModels: 0, providers: undefined, error: undefined }
const starting = { code: 'READINESS_UNAVAILABLE' }

describe('model setup block', () => {
  test('a ready model needs nothing, whatever else failed', () => {
    expect(modelSetupBlock({ ...base, readyModels: 1, error: starting })).toBeUndefined()
  })

  test('nothing is said before the machine answered', () => {
    expect(modelSetupBlock(base)).toBeUndefined()
  })

  test('agents not running yet point at Settings › Providers, which starts them', () => {
    expect(modelSetupBlock({ ...base, error: starting })).toEqual({
      kind: 'starting',
      text: 'Pi Roam isn’t running yet.',
      action: { kind: 'open_providers', label: 'Open Providers' },
    })
  })

  test('no provider points at Settings › Providers', () => {
    expect(modelSetupBlock({ ...base, providers: 0 })).toEqual({
      kind: 'no_provider',
      text: 'Octy needs a provider.',
      action: { kind: 'open_providers', label: 'Connect provider' },
    })
  })

  test('a provider with no model ready says so', () => {
    expect(modelSetupBlock({ ...base, providers: 1 })?.kind).toBe('no_ready_model')
  })

  test('a machine that is away, and any other failure, offers Retry', () => {
    const away = modelSetupBlock({ ...base, error: new MachineNotConnectedError() })
    expect(away?.text).toBe('This workspace’s machine isn’t connected.')
    expect(away?.action?.kind).toBe('retry')
    const failed = modelSetupBlock({ ...base, error: new Error('x') })
    expect(failed?.text).toBe('Couldn’t load models.')
    expect(failed?.action?.kind).toBe('retry')
  })
})
