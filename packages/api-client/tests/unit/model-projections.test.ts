import { describe, expect, test } from 'bun:test'

import {
  connectionProjection,
  isModelChoice,
  MODEL_READINESS_REASON_CODES,
  modelReadiness,
  thinkingLevelsProjection,
} from '../../src/model-projections'

describe('model-selection/v1 public readiness projection', () => {
  test('only an explicit consistent READY assessment reports ready', () => {
    expect(modelReadiness({ ready: true, reasonCode: 'READY' })).toEqual({
      ready: true,
      reasonCode: 'READY',
      remedy: null,
    })
    for (const value of [
      { ready: false, reasonCode: 'READY' },
      { ready: true, reasonCode: 'CREDENTIAL_REVOKED' },
      { ready: true },
      { status: 'active', provider: 'anthropic' },
      null,
      [],
    ]) {
      expect(modelReadiness(value)).toEqual(modelReadiness(undefined))
      expect(modelReadiness(value).ready).toBeFalse()
    }
  })

  test('every agreed denial reason stays denied and has a bounded remedy', () => {
    for (const reasonCode of MODEL_READINESS_REASON_CODES) {
      if (reasonCode === 'READY') continue
      const result = modelReadiness({ ready: false, reasonCode })
      expect(result.ready).toBeFalse()
      expect(result.reasonCode).toBe(reasonCode)
      expect(result.remedy?.action).toBeString()
      expect(result.remedy?.message).toBeString()
    }
  })

  test('revocation requires renewed configuration, never automatic takeover', () => {
    expect(modelReadiness({ ready: false, reasonCode: 'CREDENTIAL_REVOKED' }).remedy).toEqual({
      action: 'manage_credentials',
      message: 'Choose a model connection with a valid credential in workspace settings.',
    })
    expect(
      modelReadiness({ ready: false, reasonCode: 'WORKSPACE_GRANT_REVOKED' }).remedy?.action
    ).toBe('review_workspace_access')
    expect(modelReadiness({ ready: false, reasonCode: 'SELECTION_CHANGED' }).remedy?.action).toBe(
      'refresh_selection'
    )
    expect(
      modelReadiness({ ready: false, reasonCode: 'CREDENTIAL_REVISION_CHANGED' }).remedy
    ).toEqual({
      action: 'refresh_selection',
      message: 'Refresh the model selection to use the current credential revision.',
    })
  })

  test('unknown error text and secret-bearing fields never enter the public result', () => {
    const sensitive = 'private-provider-secret'
    for (const value of [
      { ready: false, reasonCode: sensitive, message: sensitive },
      { ready: false, reasonCode: 'CREDENTIAL_REVOKED', secret: sensitive },
      { ready: true, reasonCode: 'READY', credential: { apiKey: sensitive } },
    ]) {
      const result = modelReadiness(value)
      expect(JSON.stringify(result)).not.toContain(sensitive)
      expect(result.reasonCode).toBe('READINESS_UNAVAILABLE')
      expect(result.ready).toBeFalse()
    }
  })
})

const entry = (costLatency: unknown) => ({
  connection: {
    connectionRef: `mconn_${'1'.repeat(32)}`,
    revision: 1,
    workspaceId: 'wsp_1',
    provider: 'openai',
    accountRef: 'account:one',
    authKind: 'api_key',
    fundingSource: 'byo_api',
    status: 'active',
  },
  models: [
    {
      providerModel: 'gpt-5',
      readiness: { ready: true, reasonCode: 'READY' },
      ...(costLatency === undefined ? {} : { costLatency }),
    },
  ],
})

describe('model cost and latency projection (#558)', () => {
  const row = {
    tableVersion: 1,
    priceMicrosPerMillionTokens: 3_500_000,
    latencyMs: 1200,
    latencySource: 'measured',
    qualityTier: 4,
  }

  test('keeps exactly the ranking fields of a well-formed row', () => {
    expect(connectionProjection(entry(row), 'wsp_1').models[0]?.costLatency).toEqual({
      priceMicrosPerMillionTokens: 3_500_000,
      latencyMs: 1200,
      latencySource: 'measured',
      qualityTier: 4,
    })
  })

  test('leaves a missing or malformed row out without making the inventory unavailable', () => {
    for (const bad of [
      undefined,
      null,
      [],
      { ...row, latencyMs: -1 },
      { ...row, latencyMs: 4_000_000 },
      { ...row, priceMicrosPerMillionTokens: 1.5 },
      { ...row, latencySource: 'guess' },
      { ...row, qualityTier: 6 },
      { ...row, qualityTier: '4' },
    ]) {
      const [model] = connectionProjection(entry(bad), 'wsp_1').models
      expect(model).toBeDefined()
      expect(model).not.toHaveProperty('costLatency')
      expect(model?.readiness.ready).toBeTrue()
    }
  })
})

const withLevels = (thinkingLevels: unknown) => {
  const value = entry(undefined)
  return { ...value, models: [{ ...value.models[0]!, thinkingLevels }] }
}

describe('model thinking levels (effort)', () => {
  test('keeps a list of distinct known levels in the order given', () => {
    expect(
      connectionProjection(withLevels(['off', 'low', 'high', 'xhigh']), 'wsp_1').models[0]
        ?.thinkingLevels
    ).toEqual(['off', 'low', 'high', 'xhigh'])
  })

  test('leaves a malformed list out, so the model offers no effort', () => {
    for (const bad of [[], ['high', 'high'], ['high', 'turbo'], 'high', [1], null]) {
      expect(thinkingLevelsProjection(bad)).toBeUndefined()
      expect(connectionProjection(withLevels(bad), 'wsp_1').models[0]).not.toHaveProperty(
        'thinkingLevels'
      )
    }
  })

  test('a model choice may carry a known level and nothing else', () => {
    const choice = { connectionRef: `mconn_${'1'.repeat(32)}`, providerModel: 'gpt-5' }
    expect(isModelChoice(choice)).toBeTrue()
    expect(isModelChoice({ ...choice, thinkingLevel: 'high' })).toBeTrue()
    expect(isModelChoice({ ...choice, thinkingLevel: 'turbo' })).toBeFalse()
    expect(isModelChoice({ ...choice, effort: 'high' })).toBeFalse()
  })
})
