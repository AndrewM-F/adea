import { expect, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'
import { chooseOctyHost, chosenMachine } from '@adea-ai/workspace-ui/machine-selection'

import { createRemoteWorkspaceConnector } from '../src/lib/remote-relay'

const machine: RelayMachine = {
  runtimeNodeId: 'primary',
  deviceId: `rnr_${'0'.repeat(26)}`,
  name: 'Primary machine',
  manager: true,
  state: 'online',
  lastSeenAt: null,
}
const remoteHost = `rnr_${'1'.repeat(26)}`

function fixture(
  options: { approved?: boolean; manager?: boolean; refuse?: boolean; unpaired?: boolean } = {}
) {
  const id = crypto.randomUUID()
  const calls: Array<{ path: string; method?: string; body: unknown }> = []
  const client = {
    relayJson: async (path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      calls.push({ path, method: init.method, body })
      if (options.refuse) throw new Error('Workspace refused a host change.')
      return { ...body, updatedAt: '2026-12-13T12:00:00.000Z' }
    },
    listRuntimeNodes: async () => ({
      nodes: [{ pairingState: options.unpaired ? 'revoked' : 'paired' }],
    }),
    useMachineLeadTurns: () => undefined,
    useMachineLeadEvents: () => undefined,
    useMachineModelConnections: () => undefined,
  } as unknown as AgentHqApiClient
  const connection = createRemoteWorkspaceConnector({
    client: () => client,
    chosenMachine,
    publishMachineSelection: () => undefined,
    connect: async () => ({
      historyOpens: options.approved ?? true,
      machines: [machine],
      choice: { machine, reason: 'first_machine' },
      synced: null,
    }),
  })
  return {
    id,
    calls,
    connection,
    connect: () => connection.connect({ id, isPersonal: options.manager ?? true }),
  }
}

test('an approved manager saves the hosted Octy choice through the workspace before routing', async () => {
  const ctx = fixture()
  expect(await ctx.connect()).toBe('connected')
  expect(await chooseOctyHost(ctx.id, remoteHost)).toBe(true)
  expect(ctx.calls).toEqual([
    {
      path: `/v1/workspaces/${ctx.id}/relay/octy-host`,
      method: 'PUT',
      body: { host: remoteHost },
    },
  ])
  expect(chosenMachine(ctx.id)).toBe(remoteHost)
  ctx.connection.invalidate(ctx.id)
  expect(await chooseOctyHost(ctx.id, null)).toBe(false)
  expect(ctx.calls).toHaveLength(1)
})

test.each([
  [{ approved: false }, 'needs_approval'],
  [{ approved: false, unpaired: true }, 'no_machine'],
  [{ manager: false }, 'connected'],
] as const)(
  'without browser approval or management it does not register a host writer: %j',
  async (options, access) => {
    const ctx = fixture(options)
    expect(await ctx.connect()).toBe(access)
    expect(await chooseOctyHost(ctx.id, remoteHost)).toBe(false)
    expect(ctx.calls).toEqual([])
  }
)

test('a rejected workspace write never changes the hosted route', async () => {
  const ctx = fixture({ refuse: true })
  expect(await ctx.connect()).toBe('connected')
  expect(await chooseOctyHost(ctx.id, remoteHost)).toBe(false)
  expect(ctx.calls).toHaveLength(1)
  expect(chosenMachine(ctx.id)).toBeNull()
  ctx.connection.invalidate(ctx.id)
})
