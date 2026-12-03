// `adea model`: which model Octy runs on, set on this machine's own Pi host.
import { describe, expect, test } from 'bun:test'
import type { ApiModelConnection } from '@adea-ai/api-client/model-connections'

import { ModelHostUnavailable, pickModel, runModelCommand } from '../shell/src/cli/model'
import { fakeHostModels } from './support/fake-host-models'

const connection = (
  connectionRef: string,
  provider: string,
  models: ReadonlyArray<readonly [string, boolean]>,
  status: 'active' | 'revoked' = 'active'
) =>
  ({
    connectionRef,
    revision: 1,
    provider,
    accountRef: `${provider}-key:1`,
    authKind: 'api_key',
    fundingSource: 'byo_api',
    status,
    models: models.map(([providerModel, ready]) => ({
      providerModel,
      readiness: ready
        ? { ready: true, reasonCode: 'READY', remedy: null }
        : { ready: false, reasonCode: 'QUOTA_EXHAUSTED', remedy: null },
    })),
  }) as ApiModelConnection

function run(args: string[], models = fakeHostModels()) {
  const out: string[] = []
  const err: string[] = []
  return runModelCommand({
    args,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    client: async () => models.client,
  }).then((code) => ({ code, out, err, models }))
}

describe('adea model', () => {
  test('list shows the ready models and which one Octy runs on', async () => {
    const models = fakeHostModels({
      connections: [
        connection('mconn_a', 'opencode-go', [
          ['mimo-v2.6-flash', true],
          ['glm-5.3', false],
        ]),
        connection('mconn_b', 'openai', [['gpt-5.5', true]], 'revoked'),
      ],
    })
    await models.client.setWorkspaceModelDefaults('x', {
      expectedRevision: 0,
      idempotencyKey: 'k',
      lead: { connectionRef: 'mconn_a', providerModel: 'mimo-v2.6-flash' },
    })
    const t = await run(['list'], models)
    expect(t.code).toBe(0)
    // Not ready, and revoked connections, are not offered.
    expect(t.out).toEqual(['opencode-go/mimo-v2.6-flash  (Octy)'])
  })

  test('with no lead yet, list says how to pick one; with no models, how to add a key', async () => {
    const some = fakeHostModels({
      connections: [connection('mconn_a', 'opencode-go', [['mimo-v2.6-flash', true]])],
    })
    expect((await run(['list'], some)).out.at(-1)).toContain('adea model use')
    expect((await run(['list'])).out[0]).toContain('adea provider add')
  })

  test('use moves the lead, keeps the other roles, and fills a role that had none', async () => {
    const models = fakeHostModels({
      connections: [
        connection('mconn_a', 'opencode-go', [
          ['mimo-v2.6-flash', true],
          ['glm-5.3', true],
        ]),
      ],
    })
    await models.client.setWorkspaceModelDefaults('x', {
      expectedRevision: 0,
      idempotencyKey: 'k',
      lead: { connectionRef: 'mconn_a', providerModel: 'mimo-v2.6-flash' },
      child: { connectionRef: 'mconn_a', providerModel: 'mimo-v2.6-flash' },
    })
    const t = await run(['use', 'glm-5.3'], models)
    expect(t.code).toBe(0)
    expect(t.out).toEqual(['Octy runs on opencode-go/glm-5.3.'])
    const saved = models.defaults()!
    expect(saved.revision).toBe(2)
    expect(saved.lead?.providerModel).toBe('glm-5.3')
    expect(saved.child?.providerModel).toBe('mimo-v2.6-flash')
    expect(saved.direct?.providerModel).toBe('glm-5.3')
  })

  test('a model two providers offer needs its provider named', () => {
    const connections = [
      connection('mconn_a', 'opencode-go', [['kimi-k3', true]]),
      connection('mconn_b', 'openrouter', [['kimi-k3', true]]),
    ]
    expect(pickModel('kimi-k3', connections)).toBe('ambiguous')
    const picked = pickModel('openrouter/kimi-k3', connections)
    expect(picked !== 'none' && picked !== 'ambiguous' && picked.connection.connectionRef).toBe(
      'mconn_b'
    )
    expect(pickModel('nope', connections)).toBe('none')
  })

  test('an unknown or unready model is refused and nothing is saved', async () => {
    const models = fakeHostModels({
      connections: [connection('mconn_a', 'opencode-go', [['glm-5.3', false]])],
    })
    const t = await run(['use', 'glm-5.3'], models)
    expect(t.code).toBe(1)
    expect(t.err[0]).toContain('adea model list')
    expect(models.calls).not.toContain('set-defaults')
  })

  test('argument mistakes are refused before the host is reached', async () => {
    let opened = 0
    for (const args of [[], ['use'], ['list', 'x'], ['use', 'a', 'b'], ['pick', 'a']]) {
      const code = await runModelCommand({
        args,
        out: () => undefined,
        err: () => undefined,
        client: async () => {
          opened += 1
          return fakeHostModels().client
        },
      })
      expect(code).toBe(2)
    }
    expect(opened).toBe(0)
  })

  test('a host that cannot be reached is named, and so is one that refuses', async () => {
    const err: string[] = []
    const code = await runModelCommand({
      args: ['list'],
      out: () => undefined,
      err: (line) => err.push(line),
      client: async () => {
        throw new ModelHostUnavailable('adea serve is not running: start it, then retry')
      },
    })
    expect(code).toBe(1)
    expect(err).toEqual(['adea serve is not running: start it, then retry'])
    const refused = await run(['list'], fakeHostModels({ refuse: true }))
    expect(refused.code).toBe(1)
    expect(refused.err[0]).toContain('could not list its models')
  })
})
