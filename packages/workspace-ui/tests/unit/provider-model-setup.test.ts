import { describe, expect, jest, test } from 'bun:test'

import type { ApiProviderKey } from '@adea-ai/api-client'
import type {
  ApiModelChoice,
  ApiModelConnection,
  ApiModelDefaultsSetInput,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'

import {
  ModelSetupError,
  migratedDefaults,
  providerLeadMissing,
  refusalReason,
  providerSetupNeeded,
  registrationKey,
  setUpProviderModels,
  type ModelSetupPort,
} from '../../src/provider-model-setup'

const READY = { ready: true, reasonCode: 'READY', remedy: null }

/**
 * A fake machine with the host's own semantics: a registration's connection ref is derived from
 * its idempotency key (a repeat returns the same connection), defaults save only on the expected
 * revision, and revocation is per connection revision.
 */
function machine(options: { models?: Record<string, string[]> } = {}) {
  const models = options.models ?? { openai: ['gpt-5.5', 'gpt-5-mini'], anthropic: ['claude-x'] }
  const state = {
    connections: [] as (ApiModelConnection & {
      credentialRef: string
      credentialRevision: number
    })[],
    defaults: { revision: 0 } as ApiWorkspaceModelDefaults,
    registrations: 0,
    revokes: [] as string[],
    saves: [] as ApiModelDefaultsSetInput[],
    fail: new Set<string>(),
    /** Saves to refuse with a moved revision, as if another window saved first. */
    racingSaves: 0,
  }
  let request = 0
  const refuse = (name: string) => {
    if (state.fail.has(name)) throw new Error(`${name} refused by the fixture`)
  }
  const port: ModelSetupPort = {
    inventory: async () => {
      refuse('inventory')
      return {
        availability: 'available',
        canManage: true,
        target: null,
        connections: state.connections.map(
          ({ credentialRef: _ref, credentialRevision: _revision, ...connection }) => connection
        ),
      } as never
    },
    defaults: async () => {
      refuse('defaults')
      return { availability: 'available', canManage: true, defaults: state.defaults }
    },
    register: async (input) => {
      refuse('register')
      state.registrations += 1
      const connectionRef = `mconn_${input.idempotencyKey}`
      const existing = state.connections.find((item) => item.connectionRef === connectionRef)
      if (existing) {
        if (
          existing.status === 'revoked' ||
          existing.credentialRevision !== input.credentialRevision
        )
          throw new Error('SELECTION_CHANGED')
        return existing
      }
      const provider = input.credentialRef.split(':')[0]!
      const connection = {
        connectionRef,
        revision: 1,
        provider,
        accountRef: `${provider}-account`,
        authKind: 'api_key' as const,
        fundingSource: 'byo_api' as const,
        status: 'active' as const,
        models: (models[provider] ?? []).map((providerModel) => ({
          providerModel,
          readiness: READY,
        })),
        credentialRef: input.credentialRef,
        credentialRevision: input.credentialRevision,
      }
      state.connections.push(connection)
      if (state.fail.has('register-after-commit')) {
        state.fail.delete('register-after-commit')
        throw new Error('answer lost after the host committed')
      }
      return connection
    },
    revoke: async (connection) => {
      refuse('revoke')
      const index = state.connections.findIndex(
        (item) => item.connectionRef === connection.connectionRef
      )
      const current = state.connections[index]!
      if (current.revision !== connection.revision) throw new Error('CONNECTION_REVISION_CHANGED')
      state.connections[index] = { ...current, status: 'revoked', revision: current.revision + 1 }
      state.revokes.push(connection.connectionRef)
    },
    saveDefaults: async (input) => {
      refuse('save')
      if (state.racingSaves > 0) {
        state.racingSaves -= 1
        state.defaults = { ...state.defaults, revision: state.defaults.revision + 1 }
        throw new Error('DEFAULTS_REVISION_CONFLICT')
      }
      if (input.expectedRevision !== state.defaults.revision)
        throw new Error('DEFAULTS_REVISION_CONFLICT')
      state.saves.push(input)
      const { expectedRevision: _expected, idempotencyKey: _key, ...choices } = input
      state.defaults = { ...state.defaults, ...choices, revision: state.defaults.revision + 1 }
    },
    requestId: () => `request-${(request += 1)}`,
  }
  return { state, port }
}

function key(provider: string, revision = 1, id = `${provider}:crd_0001`): ApiProviderKey {
  return {
    credentialId: id,
    provider,
    connectorRef: `connector:${provider}`,
    status: 'active',
    revision,
    createdAt: '2026-11-08T00:00:00.000Z',
  } as ApiProviderKey
}

const active = (state: ReturnType<typeof machine>['state']) =>
  state.connections.filter((item) => item.status === 'active').map((item) => item.connectionRef)

/** Lets the waits between setup's inventory reads (400 ms, then 800 ms) pass on the fake clock. */
async function throughBackoff<T>(setup: Promise<T>): Promise<T> {
  await jest.advanceTimersByTimeAsync(1_200)
  return setup
}

describe('provider model setup', () => {
  test('switching back to a key whose connection was revoked registers a fresh one', async () => {
    const { state, port } = machine()
    const main = key('openai', 1, 'openai:crd_main')
    const work = key('openai', 1, 'openai:crd_work')
    await setUpProviderModels(port, main)
    await setUpProviderModels(port, work)
    expect(active(state)).toEqual([`mconn_${registrationKey(work)}`])
    const back = await setUpProviderModels(port, main)
    expect(back.kind).toBe('ready')
    const fresh = active(state)
    expect(fresh).toHaveLength(1)
    expect(fresh[0]).toStartWith(`mconn_${registrationKey(main)}.`)
    expect(state.defaults.lead?.connectionRef).toBe(fresh[0])
  })

  test('initial setup registers the key and gives the lead and threads their first model', async () => {
    const { state, port } = machine()
    const result = await setUpProviderModels(port, key('openai'))
    const ref = `mconn_${registrationKey(key('openai'))}`
    expect(result).toEqual({
      kind: 'ready',
      connection: expect.objectContaining({ connectionRef: ref }),
      moved: [],
      kept: 0,
      leadModel: 'gpt-5.5',
    })
    expect(state.defaults).toEqual({
      revision: 1,
      lead: { connectionRef: ref, providerModel: 'gpt-5.5' },
      child: { connectionRef: ref, providerModel: 'gpt-5.5' },
    })
  })

  test('replacing a key moves lead, child and direct to the new connection, keeping each model', async () => {
    const { state, port } = machine()
    await setUpProviderModels(port, key('openai', 1))
    const oldRef = `mconn_${registrationKey(key('openai', 1))}`
    // Each role on its own model of the old connection.
    state.defaults = {
      revision: 5,
      lead: { connectionRef: oldRef, providerModel: 'gpt-5.5' },
      child: { connectionRef: oldRef, providerModel: 'gpt-5-mini' },
      direct: { connectionRef: oldRef, providerModel: 'gpt-5-mini' },
    }
    const result = await setUpProviderModels(port, key('openai', 2))
    const newRef = `mconn_${registrationKey(key('openai', 2))}`
    expect(result).toMatchObject({ kind: 'ready', moved: ['lead', 'child', 'direct'], kept: 0 })
    expect(state.defaults).toEqual({
      revision: 6,
      lead: { connectionRef: newRef, providerModel: 'gpt-5.5' },
      child: { connectionRef: newRef, providerModel: 'gpt-5-mini' },
      direct: { connectionRef: newRef, providerModel: 'gpt-5-mini' },
    })
    // The old connection is revoked only after nothing names it.
    expect(state.revokes).toEqual([oldRef])
    expect(active(state)).toEqual([newRef])
  })

  test('a replacement leaves defaults on other providers as they were', async () => {
    const { state, port } = machine()
    await setUpProviderModels(port, key('openai', 1))
    await setUpProviderModels(port, key('anthropic', 1))
    const openai = `mconn_${registrationKey(key('openai', 1))}`
    const anthropic = `mconn_${registrationKey(key('anthropic', 1))}`
    state.defaults = {
      revision: 3,
      lead: { connectionRef: anthropic, providerModel: 'claude-x' },
      child: { connectionRef: openai, providerModel: 'gpt-5-mini' },
      direct: { connectionRef: anthropic, providerModel: 'claude-x' },
    }
    const result = await setUpProviderModels(port, key('openai', 2))
    const next = `mconn_${registrationKey(key('openai', 2))}`
    expect(result).toMatchObject({ kind: 'ready', moved: ['child'] })
    expect(state.defaults).toEqual({
      revision: 4,
      lead: { connectionRef: anthropic, providerModel: 'claude-x' },
      child: { connectionRef: next, providerModel: 'gpt-5-mini' },
      direct: { connectionRef: anthropic, providerModel: 'claude-x' },
    })
    expect(active(state).toSorted()).toEqual([anthropic, next].toSorted())
  })

  test('a replacement nothing used saves no defaults and revokes the old connection', async () => {
    const { state, port } = machine()
    await setUpProviderModels(port, key('anthropic', 1))
    await setUpProviderModels(port, key('openai', 1))
    const savesBefore = state.saves.length
    const result = await setUpProviderModels(port, key('openai', 2))
    expect(result).toMatchObject({ kind: 'ready', moved: [], kept: 0 })
    expect(state.saves).toHaveLength(savesBefore)
    expect(state.revokes).toEqual([`mconn_${registrationKey(key('openai', 1))}`])
  })

  test('a failed registration stops before any change, and the retry finishes without a duplicate', async () => {
    const { state, port } = machine()
    state.fail.add('register')
    const failure = await setUpProviderModels(port, key('openai')).catch((error) => error)
    expect(failure).toBeInstanceOf(ModelSetupError)
    expect(failure).toMatchObject({ stage: 'register', connection: undefined })
    expect(state.connections).toEqual([])
    expect(state.defaults).toEqual({ revision: 0 })

    state.fail.delete('register')
    const result = await setUpProviderModels(port, key('openai'))
    expect(result).toMatchObject({ kind: 'ready', leadModel: 'gpt-5.5' })
    expect(state.connections).toHaveLength(1)
  })

  test('a registration whose answer was lost is not duplicated by the retry', async () => {
    const { state, port } = machine()
    state.fail.add('register-after-commit')
    await expect(setUpProviderModels(port, key('openai'))).rejects.toMatchObject({
      stage: 'register',
    })
    expect(state.connections).toHaveLength(1)
    await setUpProviderModels(port, key('openai'))
    await setUpProviderModels(port, key('openai'))
    expect(state.connections).toHaveLength(1)
    expect(state.registrations).toBe(3)
    expect(state.defaults.lead?.connectionRef).toBe(state.connections[0]!.connectionRef)
  })

  test('an inventory failure is a failure, never a silent success', async () => {
    const { state, port } = machine()
    state.fail.add('inventory')
    await expect(setUpProviderModels(port, key('openai'))).rejects.toMatchObject({
      stage: 'inventory',
    })
    expect(state.registrations).toBe(0)
  })

  test('a view without model setup reports unavailable rather than success', async () => {
    const { port } = machine()
    const result = await setUpProviderModels(
      {
        ...port,
        inventory: async () =>
          ({
            availability: 'unavailable',
            canManage: false,
            target: null,
            connections: [],
          }) as never,
      },
      key('openai')
    )
    expect(result).toEqual({ kind: 'unavailable' })
  })

  test('a defaults save that loses a race re-reads and saves on the new revision', async () => {
    const { state, port } = machine()
    await setUpProviderModels(port, key('openai', 1))
    const oldRef = `mconn_${registrationKey(key('openai', 1))}`
    state.defaults = { revision: 2, lead: { connectionRef: oldRef, providerModel: 'gpt-5.5' } }
    state.racingSaves = 1
    const result = await setUpProviderModels(port, key('openai', 2))
    expect(result).toMatchObject({ kind: 'ready', moved: ['lead'] })
    expect(state.defaults.revision).toBe(4)
    expect(state.defaults.lead?.connectionRef).toBe(`mconn_${registrationKey(key('openai', 2))}`)
  })

  test('defaults that cannot be saved keep the old connection, and the retry finishes the move', async () => {
    const { state, port } = machine()
    await setUpProviderModels(port, key('openai', 1))
    const oldRef = `mconn_${registrationKey(key('openai', 1))}`
    const newRef = `mconn_${registrationKey(key('openai', 2))}`
    state.defaults = {
      revision: 2,
      lead: { connectionRef: oldRef, providerModel: 'gpt-5.5' },
      direct: { connectionRef: oldRef, providerModel: 'gpt-5-mini' },
    }
    state.fail.add('save')
    const failure = await setUpProviderModels(port, key('openai', 2)).catch((error) => error)
    expect(failure).toMatchObject({
      stage: 'defaults',
      connection: expect.objectContaining({ connectionRef: newRef }),
    })
    // Still referenced: nothing was revoked, so the saved lead keeps working.
    expect(state.revokes).toEqual([])
    expect(active(state).toSorted()).toEqual([newRef, oldRef].toSorted())

    state.fail.delete('save')
    const result = await setUpProviderModels(port, key('openai', 2))
    expect(result).toMatchObject({ kind: 'ready', moved: ['lead', 'direct'], kept: 0 })
    expect(state.defaults).toEqual({
      revision: 3,
      lead: { connectionRef: newRef, providerModel: 'gpt-5.5' },
      direct: { connectionRef: newRef, providerModel: 'gpt-5-mini' },
    })
    expect(active(state)).toEqual([newRef])
    expect(state.connections.filter((item) => item.connectionRef === newRef)).toHaveLength(1)
  })

  test('repeated races give up as a defaults failure without revoking', async () => {
    const { state, port } = machine()
    await setUpProviderModels(port, key('openai', 1))
    const oldRef = `mconn_${registrationKey(key('openai', 1))}`
    state.defaults = { revision: 2, lead: { connectionRef: oldRef, providerModel: 'gpt-5.5' } }
    state.racingSaves = 10
    await expect(setUpProviderModels(port, key('openai', 2))).rejects.toMatchObject({
      stage: 'defaults',
    })
    expect(state.revokes).toEqual([])
  })

  test('an existing key that was never registered is set up by the retry alone', async () => {
    const { state, port } = machine()
    // A key saved before this flow: in the vault, no model connection, no defaults.
    const existing = key('openai', 3, 'openai:crd_legacy')
    const result = await setUpProviderModels(port, existing)
    expect(result).toMatchObject({ kind: 'ready', leadModel: 'gpt-5.5' })
    expect(state.connections.map((item) => item.credentialRevision)).toEqual([3])
  })

  test('a role left on a revoked connection of the provider is repaired', async () => {
    const { state, port } = machine()
    await setUpProviderModels(port, key('openai', 1))
    const oldRef = `mconn_${registrationKey(key('openai', 1))}`
    // What the earlier replacement left behind: the connection revoked, the lead still on it.
    state.connections[0] = { ...state.connections[0]!, status: 'revoked', revision: 2 }
    state.defaults = { revision: 1, lead: { connectionRef: oldRef, providerModel: 'gpt-5.5' } }
    const result = await setUpProviderModels(port, key('openai', 2))
    expect(result).toMatchObject({ kind: 'ready', moved: ['lead'] })
    expect(state.defaults.lead).toEqual({
      connectionRef: `mconn_${registrationKey(key('openai', 2))}`,
      providerModel: 'gpt-5.5',
    })
  })

  test('a revocation the machine refuses is reported as kept, not as a failure', async () => {
    const { state, port } = machine()
    await setUpProviderModels(port, key('openai', 1))
    state.fail.add('revoke')
    const result = await setUpProviderModels(port, key('openai', 2))
    expect(result).toMatchObject({ kind: 'ready', kept: 1 })
  })

  test("a refusal keeps the machine's reason, so the notice can say why", async () => {
    const { port } = machine()
    const refused = Object.assign(new Error('Model metadata is unavailable'), {
      code: 'PROVIDER_POLICY_DENIED',
    })
    const failure = await setUpProviderModels(
      { ...port, register: async () => Promise.reject(refused) },
      key('openai')
    ).catch((error) => error)
    expect(failure).toMatchObject({ stage: 'register', reason: 'PROVIDER_POLICY_DENIED' })
    expect(refusalReason(refused)).toBe('PROVIDER_POLICY_DENIED')
    expect(refusalReason(new Error('SELECTION_CHANGED'))).toBeUndefined()
    expect(refusalReason(Object.assign(new Error('x'), { code: 'READY' }))).toBeUndefined()
  })

  test('a missed inventory read after registering is read again, and the lead is chosen', async () => {
    jest.useFakeTimers()
    try {
      const { state, port } = machine()
      let reads = 0
      const result = await throughBackoff(
        setUpProviderModels(
          {
            ...port,
            inventory: async () => {
              reads += 1
              if (reads === 2) throw new Error('inventory unavailable')
              return port.inventory()
            },
          },
          key('openai')
        )
      )
      expect(result).toMatchObject({ kind: 'ready', leadModel: 'gpt-5.5' })
      expect(state.defaults.lead?.providerModel).toBe('gpt-5.5')
    } finally {
      jest.useRealTimers()
    }
  })

  test('a lead pick that fails after registering says the connection exists', async () => {
    jest.useFakeTimers()
    try {
      const { state, port } = machine()
      let reads = 0
      const failure = await throughBackoff(
        setUpProviderModels(
          {
            ...port,
            inventory: async () => {
              reads += 1
              if (reads > 1) throw new Error('inventory unavailable')
              return port.inventory()
            },
          },
          key('openai')
        ).catch((error) => error)
      )
      expect(failure).toMatchObject({ stage: 'inventory' })
      expect(failure.connection?.connectionRef).toBe(state.connections[0]!.connectionRef)
    } finally {
      jest.useRealTimers()
    }
  })
})

const choice = (connectionRef: string, providerModel = 'm'): ApiModelChoice => ({
  connectionRef,
  providerModel,
})

describe('migratedDefaults', () => {
  test('moves only roles on a replaced connection', () => {
    expect(
      migratedDefaults(
        { revision: 1, lead: choice('old', 'a'), child: choice('other', 'b') },
        new Set(['old']),
        'new'
      )
    ).toEqual({
      choices: { lead: choice('new', 'a'), child: choice('other', 'b') },
      moved: ['lead'],
    })
  })
  test('is undefined when nothing names a replaced connection', () => {
    expect(migratedDefaults({ revision: 1, lead: choice('x') }, new Set(['old']), 'new')).toBe(
      undefined
    )
    expect(migratedDefaults(null, new Set(['old']), 'new')).toBe(undefined)
  })

  test('keeps the reasoning effort a moved role was set to', () => {
    expect(
      migratedDefaults(
        {
          revision: 1,
          lead: { connectionRef: 'old', providerModel: 'x', thinkingLevel: 'high' },
        },
        new Set(['old']),
        'new'
      )?.choices.lead
    ).toEqual({ connectionRef: 'new', providerModel: 'x', thinkingLevel: 'high' })
  })
})

const modelConnection = (
  connectionRef: string,
  reasonCode = 'READY',
  status: 'active' | 'revoked' = 'active',
  provider = 'openai'
): ApiModelConnection =>
  ({
    connectionRef,
    revision: 1,
    provider,
    accountRef: 'a',
    authKind: 'api_key',
    fundingSource: 'byo_api',
    status,
    models: [
      {
        providerModel: 'm',
        readiness: { ready: reasonCode === 'READY', reasonCode, remedy: null },
      },
    ],
  }) as ApiModelConnection

describe('providerLeadMissing', () => {
  const openai = { provider: 'openai' }

  test('a ready connection with no lead model leaves the lead to choose', () => {
    // A setup that registered the connection but stopped before choosing the lead.
    expect(providerLeadMissing(openai, [modelConnection('new')], null)).toBe(true)
    expect(providerLeadMissing(openai, [modelConnection('new')], { revision: 2 })).toBe(true)
    // The setup itself is finished: the predicate for an unfinished setup stays false.
    expect(providerSetupNeeded(openai, [modelConnection('new')], null)).toBe(false)
  })

  test('a lead already chosen, or nothing ready to choose, leaves nothing', () => {
    expect(
      providerLeadMissing(openai, [modelConnection('new')], { revision: 1, lead: choice('x') })
    ).toBe(false)
    expect(
      providerLeadMissing(openai, [modelConnection('new', 'READINESS_UNAVAILABLE')], null)
    ).toBe(false)
    expect(
      providerLeadMissing(openai, [modelConnection('x', 'READY', 'active', 'anthropic')], null)
    ).toBe(false)
  })
})

describe('providerSetupNeeded', () => {
  const openai = { provider: 'openai' }

  test('a key with no active connection needs setup', () => {
    expect(providerSetupNeeded(openai, [], null)).toBe(true)
    expect(
      providerSetupNeeded(openai, [modelConnection('old', 'CONNECTION_REVOKED', 'revoked')], null)
    ).toBe(true)
    expect(
      providerSetupNeeded(openai, [modelConnection('x', 'READY', 'active', 'anthropic')], null)
    ).toBe(true)
  })

  test('a connection left on an earlier key revision needs setup, however the replacement stopped', () => {
    // Registration failed: only the old connection, now on a stale revision.
    expect(
      providerSetupNeeded(openai, [modelConnection('old', 'CREDENTIAL_REVISION_CHANGED')], null)
    ).toBe(true)
    // Defaults or revocation failed: the new connection is ready, the old one still active.
    expect(
      providerSetupNeeded(
        openai,
        [modelConnection('old', 'CREDENTIAL_REVISION_CHANGED'), modelConnection('new')],
        { revision: 1, lead: choice('new') }
      )
    ).toBe(true)
  })

  test('a default left on a revoked connection of the provider needs setup', () => {
    expect(
      providerSetupNeeded(
        openai,
        [modelConnection('old', 'CONNECTION_REVOKED', 'revoked'), modelConnection('new')],
        { revision: 1, lead: choice('old') }
      )
    ).toBe(true)
  })

  test('a finished setup needs nothing, whatever other readiness reasons say', () => {
    expect(
      providerSetupNeeded(openai, [modelConnection('new')], { revision: 1, lead: choice('new') })
    ).toBe(false)
    expect(
      providerSetupNeeded(openai, [modelConnection('new', 'READINESS_UNAVAILABLE')], {
        revision: 1,
        lead: choice('elsewhere'),
      })
    ).toBe(false)
  })

  test('the setup flow itself leaves nothing for the predicate after a failed replacement is retried', async () => {
    const { state, port } = machine()
    await setUpProviderModels(port, key('openai', 1))
    state.fail.add('save')
    const view = () =>
      state.connections.map(({ credentialRef: _r, credentialRevision, ...item }) => ({
        ...item,
        models: item.models.map((model) => ({
          ...model,
          readiness:
            item.status === 'active' && credentialRevision !== 2
              ? { ready: false, reasonCode: 'CREDENTIAL_REVISION_CHANGED', remedy: null }
              : model.readiness,
        })),
      })) as ApiModelConnection[]
    state.defaults = {
      revision: 3,
      lead: { connectionRef: state.connections[0]!.connectionRef, providerModel: 'gpt-5.5' },
    }
    await expect(setUpProviderModels(port, key('openai', 2))).rejects.toMatchObject({
      stage: 'defaults',
    })
    expect(providerSetupNeeded(openai, view(), state.defaults)).toBe(true)
    state.fail.delete('save')
    await setUpProviderModels(port, key('openai', 2))
    expect(providerSetupNeeded(openai, view(), state.defaults)).toBe(false)
  })
})
