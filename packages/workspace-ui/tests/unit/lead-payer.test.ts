import { describe, expect, test } from 'bun:test'
import type { ApiLeadTurnStatus, ApiProviderKey } from '@adea-ai/api-client'
import type {
  ApiModelConnection,
  ApiModelFundingSource,
} from '@adea-ai/api-client/model-connections'

import { modelChoices } from '../../src/agent-profile-model'
import { providerModelNotice } from '../../src/lead-model-notices'
import type { SelectableModel } from '../../src/lead-model-state'
import {
  accountLabel,
  payerConflict,
  payerLabel,
  payerName,
  payerOptions,
} from '../../src/lead-payer'
import { leadTurnPresentation } from '../../src/lead-turn-presentation'
import { leadRequestedChoicesKey } from '../../src/request-id'

const model = (
  providerModel: string,
  fundingSource: ApiModelFundingSource,
  accountRef = 'acct',
  provider = 'anthropic'
): SelectableModel => ({
  choice: { connectionRef: `mconn_${providerModel}`, providerModel },
  provider,
  accountRef,
  authKind: fundingSource === 'byo_api' ? 'api_key' : 'provider_subscription',
  fundingSource,
})

const owner = (displayName: string) => ({ provider: 'openai', fundingOwner: { displayName } })

describe('who pays', () => {
  test('offers each funding source the inventory lists with a ready model, in a fixed order', () => {
    const options = payerOptions([
      model('opus', 'hq_managed', 'adea'),
      model('sonnet', 'byo_api', 'key-a'),
      model('haiku', 'byo_api', 'key-a'),
      model('gpt', 'byo_api', 'key-b', 'openai'),
    ])
    expect(options.map((option) => option.fundingSource)).toEqual(['byo_api', 'hq_managed'])
    expect(options[0]).toEqual({
      fundingSource: 'byo_api',
      label: 'Your API key',
      detail: 'Anthropic · key-a, OpenAI · key-b',
    })
    expect(payerOptions([])).toEqual([])
  })

  test('a key saved on this machine is never shown by its internal reference', () => {
    const saved = `openai-key:${'0f'.repeat(16)}`
    expect(accountLabel({ accountRef: saved })).toBeUndefined()
    expect(accountLabel({ accountRef: 'team@example.com' })).toBe('team@example.com')
    expect(payerOptions([model('gpt', 'byo_api', saved, 'openai')])[0]!.detail).toBe('OpenAI')
  })

  test('the payer the machine names by a provider id reads by the provider’s name', () => {
    expect(payerName(owner('Your openai API key'))).toBe('Your OpenAI API key')
    expect(payerName(owner('Acme'))).toBe('Acme')
  })

  test('names the payer asked for, or none', () => {
    expect(payerLabel(undefined)).toBe('Any payer')
    expect(payerLabel('external_subscription')).toBe('Your subscription')
    expect(payerLabel('hq_managed')).toBe('ADEA credits')
  })

  test('warns when the lead model is paid another way, and only then', () => {
    expect(payerConflict(undefined, model('opus', 'hq_managed'))).toBeNull()
    expect(payerConflict('byo_api', null)).toBeNull()
    expect(payerConflict('byo_api', model('sonnet', 'byo_api'))).toBeNull()
    expect(payerConflict('byo_api', model('opus', 'hq_managed'))).toBe(
      'opus is paid with adea credits, so ADEA will refuse to prepare this turn. Pick a model paid with your api key.'
    )
  })

  test('a changed payer is a changed message identity', () => {
    const lead = { connectionRef: 'mconn_a', providerModel: 'sonnet' }
    expect(leadRequestedChoicesKey({ lead })).toBe(
      JSON.stringify({ lead: { connectionRef: 'mconn_a', providerModel: 'sonnet' } })
    )
    expect(leadRequestedChoicesKey({ lead, payer: 'byo_api' })).not.toBe(
      leadRequestedChoicesKey({ lead, payer: 'hq_managed' })
    )
    expect(leadRequestedChoicesKey({})).toBe('{}')
  })

  test('a refused payer says nothing ran and that no other payer was used', () => {
    const turn: ApiLeadTurnStatus = {
      schemaVersion: 'adea-lead-turn/v1',
      intentId: 'intent',
      messageId: 'message',
      state: 'blocked',
      availability: 'unavailable',
      reasonCode: 'REQUESTED_PAYER_MISMATCH',
    }
    const value = leadTurnPresentation(turn, true, 'QUOTA_EXHAUSTED')
    expect(value.tone).toBe('warn')
    expect(value.notice).toEqual({
      kind: 'payer',
      text: 'The payer you picked can’t pay for this turn. Nothing ran. Send again with another payer or model.',
    })
  })
})

const key = (provider: string, patch: Partial<ApiProviderKey> = {}): ApiProviderKey => ({
  credentialId: `crd_${provider}`,
  provider,
  connectorRef: provider,
  status: 'active',
  revision: 1,
  createdAt: '2026-11-01T00:00:00.000Z',
  ...patch,
})
const connection = (
  provider: string,
  patch: Partial<ApiModelConnection> = {}
): ApiModelConnection => ({
  connectionRef: `mconn_${provider}`,
  revision: 1,
  provider,
  accountRef: `${provider}-account`,
  authKind: 'api_key',
  fundingSource: 'byo_api',
  status: 'active',
  models: [
    { providerModel: 'model', readiness: { ready: true, reasonCode: 'READY', remedy: null } },
  ],
  ...patch,
})

describe('Agent models notices for providers not yet usable', () => {
  test('a saved key without model connections reads as found, to review', () => {
    expect(
      providerModelNotice({
        keys: [key('anthropic')],
        connections: [],
        defaults: null,
      })
    ).toEqual({
      kind: 'key_found',
      provider: 'anthropic',
      credentialId: 'crd_anthropic',
      text: 'Anthropic key found. Review it to use its models.',
    })
  })

  test('a key whose models are set up, or one that is revoked or expired, says nothing', () => {
    expect(
      providerModelNotice({
        keys: [key('anthropic')],
        connections: [connection('anthropic')],
        defaults: null,
      })
    ).toBeUndefined()
    expect(
      providerModelNotice({
        keys: [key('anthropic', { status: 'revoked' }), key('openai', { status: 'expired' })],
        connections: [],
        defaults: null,
      })
    ).toBeUndefined()
  })

  test('an active connection the machine lists without models reads as connected, to refresh', () => {
    expect(
      providerModelNotice({
        keys: [key('anthropic')],
        connections: [connection('anthropic', { models: [] })],
        defaults: null,
      })
    ).toEqual({
      kind: 'awaiting_models',
      provider: 'anthropic',
      text: 'Anthropic connected. Refresh to pick its models.',
    })
    expect(
      providerModelNotice({
        keys: [],
        connections: [connection('anthropic', { models: [], status: 'revoked' })],
        defaults: null,
      })
    ).toBeUndefined()
  })

  test('nothing is said before the inventory is read', () => {
    expect(
      providerModelNotice({ keys: [key('anthropic')], connections: undefined, defaults: null })
    ).toBeUndefined()
  })
})

test('an Agent’s model choices name the provider, not its id', () => {
  const models = [{ provider: 'openai', providerModel: 'gpt-5', connectionRef: 'c', ready: true }]
  const choices = modelChoices({ models } as never, undefined as never)
  expect(choices[1]!.detail).toBe('OpenAI')
})
