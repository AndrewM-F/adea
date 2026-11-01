import { describe, expect, test } from 'bun:test'
import type { ApiModelConnectionsResponse } from '@adea-ai/api-client/model-connections'

import {
  modelCostLatencyHint,
  rankSelectableModels,
  type CostLatencyPreference,
} from '../../src/lead-model-ranking'
import { projectSelectableModels, type SelectableModel } from '../../src/lead-model-state'

const connectionRef = `mconn_${'a'.repeat(32)}`
const m = (
  providerModel: string,
  priceMicrosPerMillionTokens?: number,
  latencyMs?: number,
  qualityTier = 1
): SelectableModel => ({
  choice: { connectionRef, providerModel },
  provider: 'openai',
  accountRef: 'acct',
  authKind: 'api_key',
  fundingSource: 'byo_api',
  ...(priceMicrosPerMillionTokens === undefined || latencyMs === undefined
    ? {}
    : {
        costLatency: {
          priceMicrosPerMillionTokens,
          latencyMs,
          latencySource: 'default' as const,
          qualityTier,
        },
      }),
})
const ids = (list: readonly SelectableModel[]) => list.map((model) => model.choice.providerModel)
// The same set the Control Plane's rankModelCandidates test uses, so the two orders must agree.
const set = [
  m('big', 15000, 4000, 3),
  m('mid', 3000, 1500, 2),
  m('small', 250, 600, 1),
  m('fast-pricey', 9000, 300, 2),
]

describe('rankSelectableModels', () => {
  test('cost puts the cheapest first and breaks price ties on latency', () => {
    expect(ids(rankSelectableModels(set, 'cost'))).toEqual(['small', 'mid', 'fast-pricey', 'big'])
    expect(ids(rankSelectableModels([m('a', 5, 900), m('b', 5, 100)], 'cost'))).toEqual(['b', 'a'])
  })

  test('latency puts the fastest first', () => {
    expect(ids(rankSelectableModels(set, 'latency'))).toEqual([
      'fast-pricey',
      'small',
      'mid',
      'big',
    ])
  })

  test('balanced ranks scaled price times scaled latency', () => {
    expect(ids(rankSelectableModels(set, 'balanced'))).toEqual([
      'small',
      'mid',
      'fast-pricey',
      'big',
    ])
  })

  test('quality tier, then the model, break a tie the preference cannot separate', () => {
    const tied = [m('b', 10, 100, 1), m('a', 10, 100, 1), m('c', 10, 100, 4)]
    for (const preference of ['cost', 'balanced', 'latency'] as CostLatencyPreference[])
      expect(ids(rankSelectableModels(tied, preference))).toEqual(['c', 'a', 'b'])
  })

  test('a model with no price on record follows the ranked ones in the order listed', () => {
    const mixed = [m('unknown-1'), m('big', 15000, 4000, 3), m('unknown-2'), m('small', 250, 600)]
    for (const preference of ['cost', 'balanced', 'latency'] as CostLatencyPreference[])
      expect(ids(rankSelectableModels(mixed, preference))).toEqual([
        'small',
        'big',
        'unknown-1',
        'unknown-2',
      ])
  })

  test('does not change its input and handles an empty or unranked list', () => {
    const before = ids(set)
    rankSelectableModels(set, 'cost')
    expect(ids(set)).toEqual(before)
    expect(rankSelectableModels([], 'balanced')).toEqual([])
    expect(ids(rankSelectableModels([m('x'), m('y')], 'cost'))).toEqual(['x', 'y'])
  })
})

const inventory = (costLatency: unknown): ApiModelConnectionsResponse =>
  ({
    availability: 'available',
    canManage: true,
    target: {
      location: 'local_device',
      harness: 'pi_durable',
      harnessVersion: '1.0.0',
      providerBinding: 'pi_durable_models',
    },
    connections: [
      {
        connectionRef,
        revision: 1,
        provider: 'openai',
        accountRef: 'acct',
        authKind: 'api_key',
        fundingSource: 'byo_api',
        status: 'active',
        models: [
          {
            providerModel: 'gpt-5',
            readiness: { ready: true, reasonCode: 'READY', remedy: null },
            ...(costLatency === undefined ? {} : { costLatency }),
          },
        ],
      },
    ],
  }) as ApiModelConnectionsResponse

describe('the picker reads cost and latency from the inventory', () => {
  const row = {
    priceMicrosPerMillionTokens: 3_500_000,
    latencyMs: 1200,
    latencySource: 'measured' as const,
    qualityTier: 4,
  }
  test('carries a well-formed row and nothing else', () => {
    expect(projectSelectableModels(inventory({ ...row, secret: 'x' }))[0]?.costLatency).toBe(
      undefined
    )
    expect(projectSelectableModels(inventory(row))[0]?.costLatency).toEqual(row)
  })

  test('leaves a malformed row out without hiding the model', () => {
    for (const bad of [
      undefined,
      null,
      { ...row, latencyMs: -1 },
      { ...row, priceMicrosPerMillionTokens: 0.5 },
      { ...row, latencySource: 'guess' },
      { ...row, qualityTier: 0 },
    ]) {
      const [model] = projectSelectableModels(inventory(bad))
      expect(model?.choice.providerModel).toBe('gpt-5')
      expect(model?.costLatency).toBeUndefined()
    }
  })
})

describe('modelCostLatencyHint', () => {
  test('says price, speed and where the speed came from', () => {
    expect(
      modelCostLatencyHint({
        priceMicrosPerMillionTokens: 3_500_000,
        latencyMs: 1200,
        latencySource: 'measured',
        qualityTier: 4,
      })
    ).toBe('$3.50 per 1M tokens · about 1.2 s (measured here)')
    expect(
      modelCostLatencyHint({
        priceMicrosPerMillionTokens: 87_000,
        latencyMs: 640,
        latencySource: 'default',
        qualityTier: 2,
      })
    ).toBe('$0.087 per 1M tokens · about 640 ms (estimated)')
    expect(modelCostLatencyHint(undefined)).toBe('')
  })
})
