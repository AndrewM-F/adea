// The machines list projects a large inventory once per refresh: unchanged machines keep their
// rows, directory paths are matched one pass per snapshot, and timestamps are parsed once per
// distinct value rather than for every path on every display tick.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiRuntimeNode } from '@adea-ai/api-client'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { default: RuntimeNodesPane } = await import('../../src/runtime-nodes-pane')
const { runtimeNodeMachines, stabilizeRuntimeNodeMachines } =
  await import('../../src/runtime-node-machines')
const { publishMachineSelection } = await import('../../src/machine-selection')
const { until, promisesSettled } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function nodeAt(id: string, base: number, machine: string, index: number): ApiRuntimeNode {
  const at = (offset: number) => new Date(base - offset).toISOString()
  return {
    id,
    controlPlaneRuntimeNodeRefId: `rnr_${id.padEnd(26, '0').slice(0, 26)}`,
    kind: 'local_device',
    displayName: machine,
    health: 'healthy',
    pairingState: 'paired',
    lastProofAt: at(60_000 + index * 1_000),
    lastSeenAt: at(120_000 + index * 1_000),
    platform: index % 3 === 0 ? 'darwin-arm64' : index % 3 === 1 ? 'linux-x64' : 'win32-x64',
    softwareVersion: '0.176.0',
    install: index % 2 === 0 ? 'desktop' : 'server',
    deviceOnline: { state: 'unknown', dependency: 'x' },
    machine: { key: `host:${machine}`, matchedBy: 'host' },
  } as unknown as ApiRuntimeNode
}

function inventory(count: number, base: number) {
  const nodes = Array.from({ length: count }, (_, index) =>
    nodeAt(`projection-node-${index}`, base, `projection-machine-${Math.floor(index / 2)}`, index)
  )
  return { nodes }
}

test('large groups keep inventory order and unchanged machines keep their objects', () => {
  const base = Date.parse('2032-01-02T03:04:05.000Z')
  const shared = Array.from({ length: 500 }, (_, index) =>
    nodeAt(`shared-${index}`, base, 'shared-machine', index)
  )
  shared[10] = { ...shared[10]!, machine: { key: 'host:shared-machine', matchedBy: 'name' } }
  shared[400] = { ...shared[400]!, pairingState: 'revoked' }
  let reads = 0
  const tracked = shared.map(
    (entry) =>
      new Proxy(entry, {
        get(target, property, receiver) {
          reads += 1
          return Reflect.get(target, property, receiver)
        },
      }) as ApiRuntimeNode
  )
  const machines = runtimeNodeMachines(tracked)
  expect(machines).toHaveLength(1)
  expect(machines[0]!.nodes.map((entry) => entry.id)).toEqual(shared.map((entry) => entry.id))
  expect(machines[0]!.guessed).toBe(true)
  expect(machines[0]!.primary.id).toBe(shared[0]!.id)
  expect(reads).toBeLessThan(5_000)

  const first = runtimeNodeMachines(
    shared.slice(0, 100).map((entry, index) => ({
      ...entry,
      machine: { key: `m-${Math.floor(index / 2)}`, matchedBy: 'host' },
    }))
  )
  const clones = clone(
    shared.slice(0, 100).map((entry, index) => ({
      ...entry,
      machine: { key: `m-${Math.floor(index / 2)}`, matchedBy: 'host' },
    }))
  )
  const same = stabilizeRuntimeNodeMachines(first, runtimeNodeMachines(clones))
  expect(same).toBe(first)
  clones[3] = { ...clones[3]!, displayName: 'renamed' }
  const changed = stabilizeRuntimeNodeMachines(first, runtimeNodeMachines(clones))
  expect(changed).not.toBe(first)
  expect(changed[0]).toBe(first[0])
  expect(changed[1]).not.toBe(first[1])
  expect(changed[2]).toBe(first[2])
})

test('500-node fixture keeps rows on refresh and status change with bounded parses and scans', async () => {
  const base = Date.parse('2031-02-03T04:05:06.000Z')
  const { nodes } = inventory(500, base)
  const selection = Array.from({ length: 250 }, (_, machine) => ({
    runtimeNodeId: `projection-node-${machine * 2}`,
    deviceId: `rnr_${`projection-node-${machine * 2}`.padEnd(26, '0').slice(0, 26)}`,
    name: `projection-machine-${machine}`,
    state: machine % 5 === 0 ? 'offline' : 'online',
    lastSeenAt: new Date(base - 120_000 - machine * 2_000).toISOString(),
    manager: machine === 0,
  }))
  publishMachineSelection('projection-perf', { machines: selection, choice: null })
  const directoryEntries = Array.from({ length: 250 }, (_, index) => ({
    id: `ssh:projection-${index}`,
    canonicalId: `ssh:projection-${index}`,
    aliases: [
      `ssh:projection-${index}`,
      `device:${encodeURIComponent(`projection-node-${index * 2}`)}`,
    ],
    title: `projection-box-${index}`,
    kind: 'server',
    status: index % 3 === 0 ? 'online' : 'offline',
    routes: [{ via: 'ssh', id: `ssh:${index}`, title: `projection-box-${index}` }],
  }))

  let listed = nodes
  let listCalls = 0
  const client = {
    listRuntimeNodes: async () => {
      listCalls += 1
      return { nodes: listed, nextCursor: null }
    },
    listRuntimeNodeConnections: async (_workspaceId: string, nodeId: string) => ({
      node: nodes.find((entry) => entry.id === nodeId)!,
      connections: [],
      discovery: { state: 'available' },
      observedAt: new Date(base).toISOString(),
    }),
  }
  const root = document.createElement('div')
  document.body.append(root)
  const parse = spyOn(Date, 'parse')
  const encode = spyOn(globalThis, 'encodeURIComponent')
  const directory = {
    entries: () => directoryEntries,
    reconnect: () => undefined,
    remove: () => undefined,
  }
  try {
    dispose = render(
      () => (
        <AgentHqQueryProvider>
          <RuntimeNodesPane
            client={client as never}
            workspaceId="projection-perf"
            directory={directory}
            frame={(parts) => (
              <>
                {parts.action}
                {parts.self}
                {parts.others}
              </>
            )}
          />
        </AgentHqQueryProvider>
      ),
      root
    )
    await until(() => root.querySelectorAll('[data-slot="host-row"]').length === 250, '500 nodes')
    await promisesSettled()
    const mountedParses = parse.mock.calls.length
    const mountedEncodes = encode.mock.calls.length
    expect(mountedParses).toBeLessThanOrEqual(1_800)
    expect(mountedEncodes).toBeLessThanOrEqual(600)
    const rowOf = () =>
      new Map(
        [...root.querySelectorAll('[data-machine-id]')].map((row) => [
          row.getAttribute('data-machine-id')!,
          row,
        ])
      )
    const titles = () =>
      [...root.querySelectorAll('[data-slot="host-row-title"]')].map((entry) => entry.textContent)

    // Unchanged refresh: fresh objects with the same content keep every machine row mounted.
    const beforeRefresh = rowOf()
    const titlesBefore = titles()
    listed = nodes.map((entry) => ({ ...entry }))
    parse.mockClear()
    encode.mockClear()
    const refresh = [...root.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Refresh'
    )!
    refresh.click()
    await until(
      () => listCalls === 2 && refresh.getAttribute('aria-busy') !== 'true',
      'the refresh'
    )
    await promisesSettled()
    const afterRefresh = rowOf()
    expect(afterRefresh.size).toBe(250)
    expect(
      [...afterRefresh.keys()].every((id) => afterRefresh.get(id) === beforeRefresh.get(id))
    ).toBe(true)
    expect(titles()).toEqual(titlesBefore)
    expect(parse.mock.calls.length).toBeLessThanOrEqual(5)
    expect(encode.mock.calls.length).toBeLessThanOrEqual(2)

    // One node changes: only its machine row is rebuilt, the other 249 stay mounted.
    listed = nodes.map((entry, index) =>
      index === 0 ? { ...entry, pairingState: 'revoked' as const } : { ...entry }
    )
    parse.mockClear()
    encode.mockClear()
    refresh.click()
    await until(
      () => listCalls === 3 && refresh.getAttribute('aria-busy') !== 'true',
      'the status refresh'
    )
    await promisesSettled()
    const afterStatus = rowOf()
    expect(afterStatus.size).toBe(250)
    const keptRows = [...afterStatus.keys()].filter(
      (id) => afterStatus.get(id) === beforeRefresh.get(id)
    )
    expect(keptRows.length).toBeGreaterThanOrEqual(249)
    expect(titles()).toEqual(titlesBefore)
    expect(root.textContent).toContain('Revoked')
    expect(parse.mock.calls.length).toBeLessThanOrEqual(5)
    expect(encode.mock.calls.length).toBeLessThanOrEqual(2)

    // Relay presence update: status labels update in place without reparsing timestamps or rows.
    const beforePresence = rowOf()
    parse.mockClear()
    encode.mockClear()
    publishMachineSelection('projection-perf', {
      machines: selection.map((machine, index) => ({
        ...machine,
        state: index % 5 === 0 ? 'online' : 'offline',
      })),
      choice: null,
    })
    await promisesSettled()
    const afterPresence = rowOf()
    expect(
      [...afterPresence.keys()].every((id) => afterPresence.get(id) === beforePresence.get(id))
    ).toBe(true)
    expect(root.textContent).toContain('Offline')
    expect(parse.mock.calls.length).toBeLessThanOrEqual(2)
    expect(encode.mock.calls.length).toBe(0)
  } finally {
    parse.mockRestore()
    encode.mockRestore()
  }
})
