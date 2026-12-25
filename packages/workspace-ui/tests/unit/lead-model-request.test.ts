import { expect, test } from 'bun:test'
import type { AgentHqModelConnectionsClient } from '@adea-ai/api-client/model-connections'
import { createLeadModelRequestResolver } from '../../src/lead-model-request'

function fixture() {
  const target = {
    location: 'local_device',
    harness: 'pi_durable',
    harnessVersion: '1.1.0',
    providerBinding: 'pi_durable_models',
  } as const
  const choice = { connectionRef: `mconn_${'a'.repeat(32)}`, providerModel: 'test-model' }
  const calls: unknown[] = []
  const inventory = {
    availability: 'available',
    target,
    canManage: true,
    connections: [
      {
        ...choice,
        revision: 1,
        provider: 'test',
        accountRef: 'test-account',
        authKind: 'api_key',
        fundingSource: 'byo_api',
        status: 'active',
        models: [
          {
            providerModel: choice.providerModel,
            readiness: { ready: true, reasonCode: 'READY', remedy: null },
          },
        ],
      },
    ],
  } as const
  let ready = true
  let invalid = false
  let refSuffix = ''
  let leadHex = 'a'
  let revoked: object[] = []
  const client = {
    listModelConnections: async () => {
      calls.push('list')
      if (revoked.length)
        return { ...inventory, connections: [...revoked, ...inventory.connections] }
      return ready ? inventory : { ...inventory, connections: [] }
    },
    resolveWorkspaceModelSelection: async (
      _workspaceId: string,
      input: { role: 'lead' | 'child' }
    ) => {
      calls.push(input)
      return {
        selection: {
          ...choice,
          target,
          provider: 'test',
          authKind: 'api_key',
          fundingSource: 'byo_api',
          selectionRef: `msel_${(input.role === 'lead' ? leadHex : 'b').repeat(32)}${refSuffix}`,
          selectionRevision: invalid ? 0 : 1,
        },
      }
    },
  } as unknown as AgentHqModelConnectionsClient
  return {
    client,
    resolver: createLeadModelRequestResolver(client),
    setLead: (hex: string) => {
      leadHex = hex
    },
    choice,
    calls,
    setReady: (value: boolean) => {
      ready = value
    },
    setInvalid: () => {
      invalid = true
    },
    /** An earlier connection of the provider, revoked when its key was replaced. */
    setRevoked: (over: object) => {
      revoked = [{ ...inventory.connections[0], status: 'revoked', revision: 2, ...over }]
    },
    setRefSuffix: (value: string) => {
      refSuffix = value
    },
  }
}

test('resolves each explicit role independently and retries the same immutable refs', async () => {
  const f = fixture()
  const choices = { lead: f.choice, child: f.choice }
  const first = await f.resolver.resolve('workspace', 'same-save', choices, () => true)
  expect(first?.lead?.selectionRef).not.toBe(first?.child?.selectionRef)
  expect(f.calls).toHaveLength(3)
  expect(Object.isFrozen(first?.child)).toBe(true)
  expect(
    await f.resolver.resolve(
      'workspace',
      'same-save',
      { child: f.choice, lead: f.choice },
      () => true
    )
  ).toBe(first)
  expect(f.calls).toHaveLength(3)
})

test('a message sent again after its view was left asks for the same refs', async () => {
  const f = fixture()
  const first = await f.resolver.resolve('workspace', 'kept-key', { lead: f.choice }, () => true)
  // Every resolution names a new selection, as when the workspace default changed elsewhere.
  f.setLead('c')
  const reopened = createLeadModelRequestResolver(f.client)
  expect(await reopened.resolve('workspace', 'kept-key', { lead: f.choice }, () => true)).toBe(
    first
  )
  // The same view after another conversation was shown in it.
  f.resolver.reset()
  expect(await f.resolver.resolve('workspace', 'kept-key', { lead: f.choice }, () => true)).toBe(
    first
  )
  // Another message, another request for the same key, or another workspace is resolved anew.
  for (const [workspace, key, choices] of [
    ['workspace', 'other-key', { lead: f.choice }],
    ['workspace', 'kept-key', { lead: f.choice, payer: 'byo_api' }],
    ['other-workspace', 'kept-key', { lead: f.choice }],
  ] as const) {
    const other = createLeadModelRequestResolver(f.client)
    expect((await other.resolve(workspace, key, choices, () => true))?.lead).toEqual({
      selectionRef: `msel_${'c'.repeat(32)}`,
      selectionRevision: 1,
    })
  }
})

test('resolved references with trailing line terminators are refused and never retained', async () => {
  for (const role of ['lead', 'child'] as const)
    for (const suffix of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
      const f = fixture()
      f.setRefSuffix(suffix)
      await expect(
        f.resolver.resolve('workspace', 'same-save', { [role]: f.choice }, () => true)
      ).rejects.toThrow('response invalid')
      f.setRefSuffix('')
      const retried = await f.resolver.resolve(
        'workspace',
        'same-save',
        { [role]: f.choice },
        () => true
      )
      expect(retried?.[role]?.selectionRef).not.toContain(suffix)
      expect(f.calls).toHaveLength(4)
    }
})
test('changed same-key choices and revoked audience cannot reuse retained refs', async () => {
  const f = fixture()
  await f.resolver.resolve('workspace', 'stable-key', { lead: f.choice }, () => true)
  await expect(
    f.resolver.resolve('workspace', 'stable-key', { lead: f.choice }, () => false)
  ).rejects.toThrow('scope changed')
  expect(f.calls).toHaveLength(2)
  // Other choices are resolved anew, never answered with the refs of the first ones.
  const changed = await f.resolver.resolve(
    'workspace',
    'stable-key',
    { child: f.choice },
    () => true
  )
  expect(Object.keys(changed!)).toEqual(['child'])
  expect(f.calls).toHaveLength(4)
})
test('no explicit choice and no workspace default sends none; child-only never inherits lead', async () => {
  const f = fixture()
  expect(await f.resolver.resolve('workspace', 'default', {}, () => true)).toBeUndefined()
  expect(f.calls).toEqual(['list'])
  expect(
    await f.resolver.resolve('workspace', 'child', { child: f.choice }, () => true)
  ).not.toHaveProperty('lead')
})
test('a child-only request reads only the child role: no lead resolution and no other metadata call', async () => {
  const f = fixture()
  await f.resolver.resolve('workspace', 'child-only', { child: f.choice }, () => true)
  expect(f.calls).toEqual(['list', { role: 'child', override: f.choice }])
})
test('unready choice, invalid accepted response and changed audience fail without retained fallback', async () => {
  const f = fixture()
  f.setReady(false)
  await expect(
    f.resolver.resolve('workspace', 'unready', { lead: f.choice }, () => true)
  ).rejects.toThrow('unavailable')
  expect(f.calls).toHaveLength(1)
  f.setReady(true)
  await expect(
    f.resolver.resolve('workspace', 'stale', { lead: f.choice }, () => false)
  ).rejects.toThrow('scope changed')
  f.setInvalid()
  await expect(
    f.resolver.resolve('workspace', 'invalid', { lead: f.choice }, () => true)
  ).rejects.toThrow('response invalid')
})

test('a pick whose provider key was replaced runs the same model on the new connection', async () => {
  const f = fixture()
  const oldRef = `mconn_${'0'.repeat(32)}`
  const picked = { connectionRef: oldRef, providerModel: f.choice.providerModel }
  f.setRevoked({ connectionRef: oldRef })
  const refs = await f.resolver.resolve('workspace', 'replaced', { lead: picked }, () => true)
  expect(refs?.lead?.selectionRef).toMatch(/^msel_a/)
  expect(f.calls.at(-1)).toEqual({ role: 'lead', override: f.choice })
  // Another provider's model of the same name, or one paid another way, is never swapped in.
  for (const over of [{ provider: 'other' }, { fundingSource: 'external_subscription' }]) {
    f.setRevoked({ connectionRef: oldRef, ...over })
    await expect(
      f.resolver.resolve(
        'workspace',
        `refused-${JSON.stringify(over)}`,
        { lead: picked },
        () => true
      )
    ).rejects.toThrow('Requested model unavailable')
  }
})

/** A machine whose model runs at low and high only, with the workspace's lead default on it. */
function defaultsFixture(defaultLevel?: 'low' | 'medium' | 'high' | 'xhigh') {
  const target = {
    location: 'local_device',
    harness: 'pi_durable',
    harnessVersion: '1.1.0',
    providerBinding: 'pi_durable_models',
  } as const
  const choice = {
    connectionRef: `mconn_${'c'.repeat(32)}`,
    providerModel: 'deepseek-v4.1-flash',
  }
  const asked: unknown[] = []
  const client = {
    listModelConnections: async () => ({
      availability: 'available',
      target,
      canManage: true,
      connections: [
        {
          ...choice,
          revision: 1,
          provider: 'opencode-go',
          accountRef: 'acct',
          authKind: 'api_key',
          fundingSource: 'byo_api',
          status: 'active',
          models: [
            {
              providerModel: choice.providerModel,
              readiness: { ready: true, reasonCode: 'READY', remedy: null },
              thinkingLevels: ['low', 'high'],
            },
          ],
        },
      ],
    }),
    getWorkspaceModelDefaults: async () => ({
      availability: 'available',
      canManage: true,
      defaults: {
        revision: 2,
        lead: { ...choice, ...(defaultLevel ? { thinkingLevel: defaultLevel } : {}) },
      },
    }),
    resolveWorkspaceModelSelection: async (
      _workspaceId: string,
      input: { role: 'lead' | 'child'; override: Record<string, unknown> }
    ) => {
      asked.push(input)
      return {
        selection: {
          ...input.override,
          target,
          provider: 'opencode-go',
          authKind: 'api_key',
          fundingSource: 'byo_api',
          selectionRef: `msel_${'d'.repeat(32)}`,
          selectionRevision: 1,
        },
      }
    },
  } as unknown as AgentHqModelConnectionsClient
  return { resolver: createLeadModelRequestResolver(client), choice, asked }
}

test('"Default" asks for the workspace’s configured lead model at its own level', async () => {
  const f = defaultsFixture('high')
  const refs = await f.resolver.resolve('workspace', 'default', {}, () => true)
  expect(refs?.lead?.selectionRef).toBe(`msel_${'d'.repeat(32)}`)
  expect(f.asked).toEqual([{ role: 'lead', override: { ...f.choice, thinkingLevel: 'high' } }])
})

test('"Default" with a saved level the model cannot run at asks for one it can', async () => {
  const f = defaultsFixture('xhigh')
  await f.resolver.resolve('workspace', 'default', {}, () => true)
  // Pi's own default (medium) is not offered either: the middle offered level, as the pill shows.
  expect(f.asked).toEqual([{ role: 'lead', override: { ...f.choice, thinkingLevel: 'low' } }])
})

test('a picked model is sent at a level it offers, never one it lacks', async () => {
  const f = defaultsFixture()
  await f.resolver.resolve(
    'workspace',
    'picked',
    { lead: { ...f.choice, thinkingLevel: 'medium' } },
    () => true
  )
  expect(f.asked).toEqual([{ role: 'lead', override: { ...f.choice, thinkingLevel: 'low' } }])
})
