import { describe, expect, test } from 'bun:test'
import type { ApiProviderKey } from '@adea-ai/api-client'
import type { ApiModelConnection } from '@adea-ai/api-client/model-connections'
import { API_KEY_PROVIDERS } from '@adea-ai/types/model-providers'

import {
  apiKeyProviderOptions,
  connectedKeys,
  firstOpenProvider,
  keyInUse,
  keyName,
  keyNameProblem,
  leadNoticeCurrent,
  needsLeadModel,
  nextKeyName,
  providerKeyGroups,
  signInRows,
  signInStatusText,
  startingModel,
} from '../../src/providers-model'

const key = (provider: string, status: ApiProviderKey['status'] = 'active'): ApiProviderKey => ({
  credentialId: `crd_${provider}`,
  provider,
  connectorRef: `connector:${provider}`,
  status,
  revision: 1,
  createdAt: '2026-11-08T00:00:00.000Z',
})

const ready = { ready: true, reasonCode: 'READY', remedy: null }
const connection = (provider: string, models: string[]): ApiModelConnection => ({
  connectionRef: `mcn_${provider}`,
  revision: 1,
  provider,
  accountRef: `${provider}-key:x`,
  authKind: 'api_key',
  fundingSource: 'byo_api',
  status: 'active',
  models: models.map((providerModel) => ({ providerModel, readiness: ready })),
})

describe('Add provider', () => {
  test('offers every catalog provider, popular first, and no provider twice', () => {
    const options = apiKeyProviderOptions([key('openai'), key('google', 'revoked')])
    expect(options).toHaveLength(API_KEY_PROVIDERS.length)
    expect(options.slice(0, 3).map((option) => option.value)).toEqual([
      'openai',
      'anthropic',
      'google',
    ])
    // A connected provider can take another key; it only says it is connected.
    expect(options[0]).toEqual({ value: 'openai', label: 'OpenAI (connected)' })
    expect(options[2]).toEqual({ value: 'google', label: 'Google Gemini' })
    expect(firstOpenProvider([key('openai')])).toBe('anthropic')
    // No Bedrock, Azure, Vertex or Cloudflare: each would need typed config.
    for (const id of ['amazon-bedrock', 'azure', 'google-vertex', 'cloudflare-workers-ai'])
      expect(options.some((option) => option.value === id)).toBe(false)
  })

  test('a further key of a provider is named, grouped with the first and picked between', () => {
    const main = key('openai')
    const work: ApiProviderKey = {
      ...key('openai'),
      credentialId: 'crd_work',
      connectorRef: 'connector:openai:work',
      createdAt: '2026-11-09T00:00:00.000Z',
    }
    expect(keyName(main)).toBe('Main')
    expect(keyName(work)).toBe('work')
    expect(nextKeyName([main], 'openai')).toBe('key-2')
    expect(keyNameProblem([main, work], 'openai', 'Work')).toBe(
      'Another key already has that name.'
    )
    expect(keyNameProblem([main], 'openai', 'two words')).toBeDefined()
    expect(keyNameProblem([main], 'openai', 'work')).toBeUndefined()
    const groups = providerKeyGroups([main, key('anthropic'), work])
    expect(groups.map((entry) => entry.provider)).toEqual(['anthropic', 'openai'])
    const group = groups[1]!
    expect(group.keys.map((entry) => entry.credentialId)).toEqual(['crd_openai', 'crd_work'])
    // Without a pick the newest key is in use: adding a key moves the provider onto it.
    expect(keyInUse(group, null).credentialId).toBe('crd_work')
    expect(keyInUse(group, 'crd_openai').credentialId).toBe('crd_openai')
    expect(keyInUse(group, 'crd_gone').credentialId).toBe('crd_work')
  })

  test('lists held keys by provider name and hides revoked ones', () => {
    expect(
      connectedKeys([key('openai'), key('anthropic'), key('xai', 'revoked')]).map(
        (entry) => entry.provider
      )
    ).toEqual(['anthropic', 'openai'])
  })

  test('sign-in rows follow the harnesses discovery found', () => {
    const rows = signInRows([
      { harnessId: 'claude-code', displayName: 'Claude Code', accountHosts: [], auth: 'ready' },
    ])
    expect(rows.map((row) => [row.provider.name, row.state])).toEqual([
      ['Anthropic', 'signed_in'],
      ['OpenAI', 'not_installed'],
    ])
    expect(signInStatusText(rows[1]!)).toBe('Install Codex to sign in')
    expect(
      signInRows([
        { harnessId: 'codex', displayName: 'Codex', accountHosts: [], auth: 'expired' },
      ])[1]!.state
    ).toBe('expired')
  })

  test('the lead starts on the recommended model, else the first ready one', () => {
    expect(startingModel('openai', [connection('openai', ['gpt-4', 'gpt-5.5'])])).toEqual({
      connectionRef: 'mcn_openai',
      providerModel: 'gpt-5.5',
    })
    expect(
      startingModel('groq', [connection('groq', ['llama-3.1-8b-instant'])])?.providerModel
    ).toBe('llama-3.1-8b-instant')
    // Several models, none recommended (OpenCode Go): the first ready one, never no lead at all.
    expect(
      startingModel('opencode-go', [connection('opencode-go', ['deepseek-v4.1-flash', 'glm-5.3'])])
        ?.providerModel
    ).toBe('deepseek-v4.1-flash')
    expect(startingModel('xai', [connection('openai', ['gpt-5.5'])])).toBeUndefined()
    expect(needsLeadModel({ revision: 0 })).toBe(true)
    expect(
      needsLeadModel({ revision: 1, lead: { connectionRef: 'mcn_x', providerModel: 'm' } })
    ).toBe(false)
  })
})

describe('the connect notice names the lead only while it is current', () => {
  const ref = `mconn_${'b'.repeat(32)}`
  const lead = (providerModel: string) => ({
    revision: 2,
    lead: { connectionRef: ref, providerModel },
    child: { connectionRef: ref, providerModel },
  })
  test('holds while the lead is the announced model, or before defaults are read', () => {
    expect(leadNoticeCurrent('deepseek-v4.1-flash', lead('deepseek-v4.1-flash'))).toBe(true)
    expect(leadNoticeCurrent('deepseek-v4.1-flash', undefined)).toBe(true)
    expect(leadNoticeCurrent(undefined, lead('mimo-v2.6-flash'))).toBe(true)
  })
  test('clears once the lead moves to another model or loses its default', () => {
    expect(leadNoticeCurrent('deepseek-v4.1-flash', lead('mimo-v2.6-flash'))).toBe(false)
    expect(leadNoticeCurrent('deepseek-v4.1-flash', { revision: 3 })).toBe(false)
    expect(leadNoticeCurrent('deepseek-v4.1-flash', null)).toBe(false)
  })
})
