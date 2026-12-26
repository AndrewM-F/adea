import { expect, test } from 'bun:test'
import type { ApiModelConnection } from '@adea-ai/api-client/model-connections'
import { pickModel } from './model'

function connection(provider: string, connectionRef: string, ready = true): ApiModelConnection {
  return {
    provider,
    connectionRef,
    revision: 1,
    accountRef: 'local',
    authKind: 'local_runtime',
    fundingSource: 'hq_managed',
    status: 'active',
    models: [{ providerModel: 'example', readiness: { ready, reasonCode: '', remedy: null } }],
  }
}

test('only ready models on active connections count toward a match', () => {
  const first = connection('one', 'first')
  const unavailable = [
    { ...connection('two', 'old'), status: 'revoked' as const },
    connection('two', 'pending', false),
  ]
  expect(pickModel('example', unavailable)).toBe('none')
  expect(pickModel('example', [...unavailable, first, connection('one', 'later')])).toEqual({
    connection: first,
    providerModel: 'example',
  })
})

test('the same ready model across providers needs a qualified name', () => {
  const second = connection('two', 'second')
  const inventory = [connection('one', 'first'), second]
  expect(pickModel('example', inventory)).toBe('ambiguous')
  expect(pickModel('two/example', inventory)).toEqual({
    connection: second,
    providerModel: 'example',
  })
})
