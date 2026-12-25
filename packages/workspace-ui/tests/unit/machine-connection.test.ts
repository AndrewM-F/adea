import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import {
  createComponent,
  createRenderEffect,
  createRoot,
  createSignal,
  flush as applyWrites,
} from 'solid-js'

import {
  createMachineConnection,
  presenceReadDue,
  refreshLocalMachine,
  UNATTENDED_PRESENCE_MS,
} from '../../src/machine-connection'
import type { MachineConnection } from '../../src/machine-relay'
import {
  chooseMachine,
  machineSelection,
  publishMachineSelection,
  syncedLibrary,
} from '../../src/machine-selection'

// The connection loads these on first use; loaded here, no test waits for the disk.
import '@adea-ai/api-client/local-agent'
import '@adea-ai/api-client/relay-machines'
import '../../src/project-share-model'

// Timers run on a fake clock the tests move, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

const deskId = `rnr_${'1'.repeat(26)}`
const laptopId = `rnr_${'2'.repeat(26)}`

function machine(deviceId: string, name: string) {
  return {
    deviceId,
    name,
    state: 'online',
    lastSeenAt: null,
    canRunTurns: true,
  } as unknown as MachineConnection['machines'][number]
}

const library = { refresh: async () => undefined } as unknown as NonNullable<
  MachineConnection['synced']
>

function connection(
  deviceId: string,
  name: string,
  historyOpens = true,
  synced: MachineConnection['synced'] = null
): MachineConnection {
  const chosen = machine(deviceId, name)
  return {
    historyOpens,
    machines: [chosen],
    choice: { machine: chosen, reason: 'last_used' },
    synced,
  } as unknown as MachineConnection
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0)
}

// The tasks were listed before the key arrived: one shows a placeholder.
const listed = (queryKey: readonly unknown[]) =>
  queryKey[2] === 'tasks' ? [{ id: 't', title: 'Private task', unopened: true }] : []

function mount(setup: () => void) {
  const queryClient = new QueryClient()
  const invalidated: unknown[] = []
  const refetched: (readonly unknown[])[] = []
  const cached = [
    ['workspaces', 'ws', 'channels', 'list'],
    ['workspaces', 'ws', 'channels', 'channel-1', 'messages'],
    ['workspaces', 'ws', 'channels', 'channel-1', 'addressed-turns'],
    ['workspaces', 'ws', 'tasks', 'list'],
  ] as const
  queryClient.invalidateQueries = ((filters: {
    queryKey?: unknown
    predicate?: (query: { queryKey: readonly unknown[]; state: { data: unknown } }) => boolean
  }) => {
    invalidated.push(filters.queryKey)
    // Without a predicate the key is a prefix, as in Solid Query.
    const prefix = Array.isArray(filters.queryKey) ? (filters.queryKey as readonly unknown[]) : []
    refetched.push(
      ...cached.filter(
        (queryKey) =>
          filters.predicate?.({ queryKey, state: { data: listed(queryKey) } }) ??
          prefix.every((part, index) => queryKey[index] === part)
      )
    )
    return Promise.resolve()
  }) as typeof queryClient.invalidateQueries
  let dispose: (() => void) | undefined
  createRoot((rootDispose) => {
    dispose = rootDispose
    const view = createComponent(QueryClientProvider, {
      client: queryClient,
      get children() {
        setup()
        return undefined
      },
    })
    // Solid 2's context provider builds its children when they are read; reading them from a
    // render effect, as an insert does, also runs the effects they create.
    createRenderEffect(
      () => (typeof view === 'function' ? (view as () => unknown)() : view),
      () => {}
    )
  })
  return { invalidated, refetched, dispose: () => dispose?.() }
}

const client = {
  listWorkspaceMembers: async () => ({ members: [] }),
  hasLocalAgent: () => false,
  localAgentPort: () => undefined,
  useMachineLeadTurns: () => undefined,
  useMachineModelConnections: () => undefined,
} as unknown as AgentHqApiClient

test('switching machines immediately fences turns until the chosen machine connects', async () => {
  let turns: string | null = null
  let models: string | null = null
  let finish!: () => void
  const pending = new Promise<void>((resolve) => (finish = resolve))
  const routingClient = {
    ...client,
    useMachineLeadTurns: (_id: string, value: string | null) => (turns = value),
    useMachineModelConnections: (_id: string, value: string | null) => (models = value),
  } as unknown as AgentHqApiClient
  const { dispose } = mount(() =>
    createMachineConnection({
      client: routingClient,
      workspaceId: () => 'ws-switch-fence',
      userId: () => 'user-1',
      deps: {
        presenceMs: 1_000_000,
        readMachineSelection: async () => null,
        connectMachine: async (input) => {
          if (input.chosenDeviceId === laptopId) await pending
          if (input.current?.()) {
            turns = input.chosenDeviceId ?? deskId
            models = turns
          }
          return connection(input.chosenDeviceId ?? deskId, 'Machine')
        },
      },
    })
  )
  await settle()
  expect(turns).toBe(deskId)
  chooseMachine('ws-switch-fence', laptopId)
  expect(turns).toBeNull()
  expect(models).toBeNull()
  await settle()
  expect(turns).toBeNull()
  finish()
  await settle()
  expect(turns).toBe(laptopId)
  dispose()
})

test('connects the workspace machine on its own and publishes what it resolved', async () => {
  const connected: string[] = []
  const { invalidated, refetched, dispose } = mount(() =>
    createMachineConnection({
      client,
      workspaceId: () => 'ws-virtual-first',
      userId: () => 'user-1',
      deps: {
        presenceMs: 1_000_000,
        readMachineSelection: async () => null,
        connectMachine: async (input) => {
          connected.push(input.workspaceId)
          return connection(deskId, 'Desk')
        },
      },
    })
  )
  expect(machineSelection('ws-virtual-first')).toBeUndefined()
  await settle()
  expect(connected).toEqual(['ws-virtual-first'])
  expect(machineSelection('ws-virtual-first')?.choice?.machine?.name).toBe('Desk')
  // Sealed messages, and the model reads that ran before the machine's drivers were in place.
  expect(invalidated).toEqual([
    ['workspaces', 'ws-virtual-first'],
    ['workspaces', 'ws-virtual-first', 'model-connections'],
  ])
  // Only message pages hold sealed bodies, and only a list with a name that did not open is read
  // again; the other list and the addressed turns are not.
  expect(refetched).toEqual([
    ['workspaces', 'ws', 'channels', 'channel-1', 'messages'],
    ['workspaces', 'ws', 'tasks', 'list'],
  ])
  dispose()
})

test('publishes the synced library once approved, and drops it when the approval goes', async () => {
  const [approved, setApproved] = createSignal(true)
  const { dispose } = mount(() =>
    createMachineConnection({
      client,
      workspaceId: () => 'ws-synced',
      userId: () => 'user-1',
      deps: {
        presenceMs: 1_000_000,
        readMachineSelection: async () => null,
        connectMachine: async () => {
          return connection(deskId, 'Desk', approved(), approved() ? library : null)
        },
      },
    })
  )
  await settle()
  expect(syncedLibrary('ws-synced')).toBe(library)
  setApproved(false)
  chooseMachine('ws-synced', laptopId)
  await settle()
  expect(syncedLibrary('ws-synced')).toBeUndefined()
  dispose()
})

test('does nothing until the workspace and the signed-in person are known', async () => {
  const connected: string[] = []
  const [userId, setUserId] = createSignal<string | undefined>(undefined)
  const { dispose } = mount(() =>
    createMachineConnection({
      client,
      workspaceId: () => 'ws-waiting',
      userId,
      deps: {
        presenceMs: 1_000_000,
        readMachineSelection: async () => null,
        connectMachine: async (input) => {
          connected.push(input.workspaceId)
          return connection(deskId, 'Desk', false)
        },
      },
    })
  )
  await settle()
  expect(connected).toEqual([])
  setUserId('user-1')
  await settle()
  expect(connected).toEqual(['ws-waiting'])
  dispose()
})

test('a machine the person chooses connects again, nothing else moves', async () => {
  const chosen: (string | null | undefined)[] = []
  const { dispose } = mount(() =>
    createMachineConnection({
      client,
      workspaceId: () => 'ws-choose',
      userId: () => 'user-1',
      deps: {
        presenceMs: 1_000_000,
        readMachineSelection: async () => null,
        connectMachine: async (input) => {
          chosen.push(input.chosenDeviceId)
          return input.chosenDeviceId === laptopId
            ? connection(laptopId, 'Laptop')
            : connection(deskId, 'Desk')
        },
      },
    })
  )
  await settle()
  chooseMachine('ws-choose', laptopId)
  await settle()
  expect(chosen).toEqual([null, laptopId])
  expect(machineSelection('ws-choose')?.choice?.machine?.name).toBe('Laptop')
  chooseMachine('ws-choose', null)
  dispose()
})

test('presence refreshes the picker without connecting again, unless the serving machine changed', async () => {
  let connects = 0
  let serving = deskId
  const { dispose } = mount(() =>
    createMachineConnection({
      client,
      workspaceId: () => 'ws-presence',
      userId: () => 'user-1',
      deps: {
        presenceMs: 5,
        connectMachine: async () => {
          connects += 1
          return connection(serving, serving === deskId ? 'Desk' : 'Laptop')
        },
        readMachineSelection: async () => {
          const read = connection(serving, serving === deskId ? 'Desk' : 'Laptop')
          return { machines: read.machines, choice: read.choice }
        },
      },
    })
  )
  await settle()
  expect(connects).toBe(1)
  publishMachineSelection('ws-presence', connection(deskId, 'Desk'))
  await jest.advanceTimersByTimeAsync(30)
  expect(connects).toBe(1)
  serving = laptopId
  await jest.advanceTimersByTimeAsync(60)
  expect(connects).toBeGreaterThan(1)
  expect(machineSelection('ws-presence')?.choice?.machine?.name).toBe('Laptop')
  dispose()
})

test('the chosen machine coming back online reads its models again, without connecting again', async () => {
  let connects = 0
  let state: 'online' | 'offline' = 'offline'
  const read = () => {
    const chosen = { ...machine(deskId, 'Desk'), state } as MachineConnection['machines'][number]
    return { machines: [chosen], choice: { machine: chosen, reason: 'chosen' } } as Omit<
      MachineConnection,
      'historyOpens' | 'synced'
    >
  }
  const { invalidated, dispose } = mount(() =>
    createMachineConnection({
      client,
      workspaceId: () => 'ws-back',
      userId: () => 'user-1',
      deps: {
        presenceMs: 5,
        connectMachine: async () => {
          connects += 1
          return { ...read(), historyOpens: false, synced: null } as MachineConnection
        },
        readMachineSelection: async () => read(),
      },
    })
  )
  await settle()
  const models = () => invalidated.filter((key) => JSON.stringify(key).includes('model')).length
  const before = models()
  await jest.advanceTimersByTimeAsync(30)
  // Still offline: nothing is read again.
  expect(models()).toBe(before)
  state = 'online'
  await jest.advanceTimersByTimeAsync(30)
  expect(models()).toBe(before + 1)
  expect(machineSelection('ws-back')?.choice?.machine?.state).toBe('online')
  // Staying online reads nothing again, and the machine never connected a second time.
  await jest.advanceTimersByTimeAsync(30)
  expect(models()).toBe(before + 1)
  expect(connects).toBe(1)
  dispose()
})

test('serves a workspace this machine hosts with no account, no relay and no presence', async () => {
  const registered: Record<string, unknown> = {}
  const port = {
    request: async () => ({ handled: false }),
    content: async () => 'x',
    invoke: async () => ({}),
  }
  const local = {
    ...client,
    hasLocalAgent: () => true,
    localAgentPort: () => port,
    useMachineContent: (_id: string, value: unknown) => (registered.content = value),
    useMachineLeadTurns: (_id: string, value: unknown) => (registered.turns = value),
    useMachineLeadEvents: (_id: string, value: unknown) => (registered.events = value),
    useMachineModelConnections: (_id: string, value: unknown) => (registered.models = value),
  } as unknown as AgentHqApiClient
  let relayCalls = 0
  const { invalidated, dispose } = mount(() =>
    createMachineConnection({
      client: local,
      workspaceId: () => 'ws-local',
      userId: () => undefined,
      deps: {
        presenceMs: 1,
        readMachineSelection: async () => {
          relayCalls++
          return null
        },
        connectMachine: async () => {
          relayCalls++
          return connection(deskId, 'Desk')
        },
      },
    })
  )
  await settle()
  expect(Object.keys(registered).toSorted()).toEqual(['content', 'events', 'models', 'turns'])
  expect(machineSelection('ws-local')?.choice?.machine?.name).toBe('This computer')
  expect(machineSelection('ws-local')?.choice?.reason).toBe('this_machine')
  expect(invalidated).toEqual([
    ['workspaces', 'ws-local'],
    ['workspaces', 'ws-local', 'model-connections'],
  ])
  await jest.advanceTimersByTimeAsync(20)
  expect(relayCalls).toBe(0)
  dispose()
})

test("this computer reads offline while its agent host doesn't answer, and online once it does", async () => {
  let available = true
  const asked: string[] = []
  const port = {
    request: async (request: { method: string; path: string }) => {
      asked.push(`${request.method} ${request.path}`)
      return { handled: true, status: 200, body: { available } }
    },
    content: async () => 'x',
    call: async () => ({}),
  }
  const local = {
    ...client,
    hasLocalAgent: () => true,
    localAgentPort: () => port,
    useMachineContent: () => undefined,
    useMachineLeadTurns: () => undefined,
    useMachineLeadEvents: () => undefined,
    useMachineModelConnections: () => undefined,
  } as unknown as AgentHqApiClient
  const { dispose } = mount(() =>
    createMachineConnection({
      client: local,
      workspaceId: () => 'ws-local-host',
      userId: () => undefined,
      deps: {
        presenceMs: 5,
        readMachineSelection: async () => null,
        connectMachine: async () => null as never,
      },
    })
  )
  await settle()
  expect(asked[0]).toBe('GET /v1/workspaces/ws-local-host/local-machine')
  expect(machineSelection('ws-local-host')?.choice?.machine?.state).toBe('online')
  // The host stopped answering: the next presence read shows it, with when it last answered.
  available = false
  await jest.advanceTimersByTimeAsync(30)
  const offline = machineSelection('ws-local-host')?.choice?.machine
  expect(offline?.state).toBe('offline')
  expect(offline?.name).toBe('This computer')
  expect(offline?.lastSeenAt).not.toBeNull()
  // Nothing moves to another machine: this computer is still the only one and still the choice.
  expect(machineSelection('ws-local-host')?.machines).toHaveLength(1)
  available = true
  await jest.advanceTimersByTimeAsync(30)
  expect(machineSelection('ws-local-host')?.choice?.machine?.state).toBe('online')
  dispose()
})

test('a desktop that cannot say how its host is leaves this computer as it was', async () => {
  publishMachineSelection('ws-local-quiet', {
    machines: [],
    choice: null,
  })
  const port = {
    request: async () => ({ handled: false }),
    content: async () => 'x',
    call: async () => ({}),
  }
  const local = { ...client, localAgentPort: () => port } as unknown as AgentHqApiClient
  expect(await refreshLocalMachine(local, 'ws-local-quiet')).toBeNull()
  expect(machineSelection('ws-local-quiet')?.choice).toBeNull()
})

test('a presence read that shows nothing new keeps the published selection', () => {
  const first = connection(deskId, 'Desk')
  publishMachineSelection('ws-same', { machines: first.machines, choice: first.choice })
  applyWrites()
  const before = machineSelection('ws-same')
  expect(before?.choice?.machine?.name).toBe('Desk')
  const again = connection(deskId, 'Desk')
  publishMachineSelection('ws-same', { machines: again.machines, choice: again.choice })
  applyWrites()
  expect(machineSelection('ws-same')).toBe(before)
  const renamed = connection(deskId, 'Desk 2')
  publishMachineSelection('ws-same', { machines: renamed.machines, choice: renamed.choice })
  applyWrites()
  expect(machineSelection('ws-same')?.choice?.machine?.name).toBe('Desk 2')
})

test('shares one in-flight roster read but never reuses its settled permission hint', async () => {
  const workspaceId = 'ws-membership-flight'
  const reads: string[] = []
  const hints: { device: string | null | undefined; manager: boolean; current: boolean }[] = []
  let releaseFirst!: () => void
  const first = new Promise<void>((resolve) => (releaseFirst = resolve))
  const counting = {
    ...client,
    async listWorkspaceMembers(id: string) {
      reads.push(id)
      if (reads.length === 1) {
        await first
        return { members: [{ userId: 'user-1', role: 'owner' }] }
      }
      return { members: [{ userId: 'user-1', role: 'member' }] }
    },
  } as unknown as AgentHqApiClient
  const { dispose } = mount(() =>
    createMachineConnection({
      client: counting,
      workspaceId: () => workspaceId,
      userId: () => 'user-1',
      deps: {
        presenceMs: 1_000_000,
        readMachineSelection: async () => null,
        connectMachine: async (input) => {
          const manager = await input.canManage()
          hints.push({ device: input.chosenDeviceId, manager, current: input.current?.() === true })
          return connection(input.chosenDeviceId ?? deskId, 'Machine')
        },
      },
    })
  )
  try {
    await settle()
    expect(reads).toEqual([workspaceId])
    chooseMachine(workspaceId, laptopId)
    applyWrites()
    await settle()
    expect(reads).toEqual([workspaceId])
    releaseFirst()
    await settle()
    expect(hints).toEqual([
      { device: null, manager: false, current: false },
      { device: laptopId, manager: true, current: true },
    ])
    chooseMachine(workspaceId, null)
    applyWrites()
    await settle()
    expect(reads).toEqual([workspaceId, workspaceId])
    expect(hints.at(-1)).toEqual({ device: null, manager: false, current: true })
  } finally {
    releaseFirst()
    dispose()
  }
})

test('does not join or consume a previous principal’s pending roster', async () => {
  const workspaceId = 'ws-membership-principal'
  const reads: string[] = []
  const hints: boolean[] = []
  const [userId, setUserId] = createSignal<string | undefined>('user-1')
  let releaseFirst!: () => void
  const first = new Promise<void>((resolve) => (releaseFirst = resolve))
  const counting = {
    ...client,
    async listWorkspaceMembers(id: string) {
      reads.push(id)
      if (reads.length === 1) {
        await first
        return { members: [{ userId: 'user-1', role: 'owner' }] }
      }
      return { members: [{ userId: 'user-2', role: 'member' }] }
    },
  } as unknown as AgentHqApiClient
  const { dispose } = mount(() =>
    createMachineConnection({
      client: counting,
      workspaceId: () => workspaceId,
      userId,
      deps: {
        presenceMs: 1_000_000,
        readMachineSelection: async () => null,
        connectMachine: async (input) => {
          hints.push(await input.canManage())
          return connection(deskId, 'Machine')
        },
      },
    })
  )
  try {
    await settle()
    expect(reads).toEqual([workspaceId])
    setUserId('user-2')
    applyWrites()
    await settle()
    expect(reads).toEqual([workspaceId, workspaceId])
    expect(hints).toEqual([false])
    releaseFirst()
    await settle()
    expect(hints).toEqual([false, false])
  } finally {
    releaseFirst()
    dispose()
  }
})

test('a desktop that opened device-local and then signed in connects the machine over the relay', async () => {
  // Dec 17: the cloud answered late, so the desktop opened the workspace on this machine's port,
  // then signed in and dropped the port. Nothing connected the relay after that, and every model
  // read failed with "Couldn't load models".
  let local = true
  const listeners = new Set<(workspaceId: string) => void>()
  const connected: string[] = []
  const switchingClient = {
    ...client,
    hasLocalAgent: () => local,
    onLocalAgentChange: (listener: (workspaceId: string) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  } as unknown as AgentHqApiClient
  const { invalidated, dispose } = mount(() =>
    createMachineConnection({
      client: switchingClient,
      workspaceId: () => 'ws-late-cloud',
      userId: () => 'user-1',
      deps: {
        presenceMs: 1_000_000,
        readMachineSelection: async () => null,
        connectMachine: async (input) => {
          connected.push(input.workspaceId)
          return connection(deskId, 'Desk')
        },
      },
    })
  )
  await settle()
  expect(connected).toEqual([])
  local = false
  for (const listener of listeners) listener('ws-late-cloud')
  await settle()
  expect(connected).toEqual(['ws-late-cloud'])
  expect(machineSelection('ws-late-cloud')?.choice?.machine?.name).toBe('Desk')
  // The conversations listed from this machine's store are read again from Adea.
  expect(invalidated).toContainEqual(['workspaces', 'ws-late-cloud'])
  dispose()
  expect(listeners.size).toBe(0)
})

test('a desktop window that signed in before its machine paired keeps asking until it is approved', async () => {
  // Right after sign-in the machine is still pairing: the window's own session cannot be approved
  // yet, so the first connects come back with no machines. They must not stay that way.
  let paired = false
  let approvals = 0
  let connects = 0
  const { dispose } = mount(() =>
    createMachineConnection({
      client,
      workspaceId: () => 'ws-signed-in-pairing',
      userId: () => 'user-1',
      selfRelaySession: { register: async () => ({ primaryFingerprint: null }) },
      deps: {
        presenceMs: 5,
        approveOwnRelaySession: async () => {
          approvals += 1
          return paired
        },
        readMachineSelection: async () => null,
        connectMachine: async () => {
          connects += 1
          return paired
            ? connection(deskId, 'This Mac')
            : ({
                historyOpens: false,
                machines: [],
                choice: null,
                synced: null,
              } as MachineConnection)
        },
      },
    })
  )
  await settle()
  expect(machineSelection('ws-signed-in-pairing')?.machines).toEqual([])
  await jest.advanceTimersByTimeAsync(30)
  expect(approvals).toBeGreaterThan(1)
  paired = true
  await jest.advanceTimersByTimeAsync(30)
  expect(machineSelection('ws-signed-in-pairing')?.choice?.machine?.name).toBe('This Mac')
  // Once approved, presence reads take over and the machine is not connected again and again.
  const settled = connects
  await jest.advanceTimersByTimeAsync(30)
  expect(connects).toBe(settled)
  dispose()
})

test('a hidden desktop window without its machine looks for it again, and stops once it has it', async () => {
  // It starts Octy's tasks and follow-ups: one lost request must not leave it cut off until
  // somebody looks at the window.
  const before = globalThis.document
  Object.assign(globalThis, {
    document: {
      visibilityState: 'hidden',
      hasFocus: () => false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
  })
  let driven = false
  let connects = 0
  let reads = 0
  const { dispose } = mount(() =>
    createMachineConnection({
      client: {
        ...client,
        hasMachineLeadTurns: () => driven,
        useMachineLeadTurns: () => (driven = false),
      } as unknown as AgentHqApiClient,
      workspaceId: () => 'ws-hidden-cut-off',
      userId: () => 'user-1',
      selfRelaySession: { register: async () => ({ primaryFingerprint: null }) },
      deps: {
        presenceMs: 5,
        unattendedPresenceMs: 40,
        approveOwnRelaySession: async () => true,
        readMachineSelection: async () => {
          reads += 1
          return connection(deskId, 'This Mac')
        },
        connectMachine: async () => {
          connects += 1
          // The machines could not be read the first time.
          if (connects === 1)
            return { historyOpens: true, machines: [], choice: null, synced: null }
          driven = true
          return connection(deskId, 'This Mac')
        },
      },
    })
  )
  await settle()
  expect(driven).toBe(false)
  await jest.advanceTimersByTimeAsync(6)
  expect(driven).toBe(true)
  await jest.advanceTimersByTimeAsync(200)
  expect([connects, reads]).toEqual([2, 1])
  // It loses the machine for good: it asks less and less often, down to the unattended pace.
  driven = false
  await jest.advanceTimersByTimeAsync(5)
  expect(connects).toBe(3)
  dispose()
  Object.assign(globalThis, { document: before })
})

test('presence is read every tick with focus, once per unattended interval without, never hidden', () => {
  expect(presenceReadDue({ hidden: true, focused: true, sinceLastReadMs: 10 * 60_000 })).toBe(false)
  expect(presenceReadDue({ hidden: false, focused: true, sinceLastReadMs: 0 })).toBe(true)
  expect(presenceReadDue({ hidden: false, focused: false, sinceLastReadMs: 30_000 })).toBe(false)
  expect(
    presenceReadDue({ hidden: false, focused: false, sinceLastReadMs: UNATTENDED_PRESENCE_MS - 1 })
  ).toBe(false)
  expect(
    presenceReadDue({ hidden: false, focused: false, sinceLastReadMs: UNATTENDED_PRESENCE_MS })
  ).toBe(true)
  // Ten times fewer reads than the 30 second cadence for a window nobody is using.
  expect(UNATTENDED_PRESENCE_MS / 30_000).toBe(10)
})

test('a window without focus stops reading presence on every tick, and reads again with focus', async () => {
  let reads = 0
  let hasFocus = false
  const { dispose } = mount(() =>
    createMachineConnection({
      client,
      workspaceId: () => 'ws-unattended',
      userId: () => 'user-1',
      deps: {
        presenceMs: 5,
        unattendedPresenceMs: 1_000_000,
        focused: () => hasFocus,
        connectMachine: async () => connection(deskId, 'Desk'),
        readMachineSelection: async () => {
          reads += 1
          const read = connection(deskId, 'Desk')
          return { machines: read.machines, choice: read.choice }
        },
      },
    })
  )
  await settle()
  await jest.advanceTimersByTimeAsync(60)
  expect(reads).toBe(0)
  hasFocus = true
  await jest.advanceTimersByTimeAsync(60)
  expect(reads).toBeGreaterThan(1)
  dispose()
})

test('an unattended window still reads presence once its longer interval has passed', async () => {
  let reads = 0
  const { dispose } = mount(() =>
    createMachineConnection({
      client,
      workspaceId: () => 'ws-unattended-slow',
      userId: () => 'user-1',
      deps: {
        presenceMs: 5,
        unattendedPresenceMs: 40,
        focused: () => false,
        connectMachine: async () => connection(deskId, 'Desk'),
        readMachineSelection: async () => {
          reads += 1
          const read = connection(deskId, 'Desk')
          return { machines: read.machines, choice: read.choice }
        },
      },
    })
  )
  await settle()
  await jest.advanceTimersByTimeAsync(130)
  // About one read per 40 ms instead of one per 5 ms tick.
  expect(reads).toBeGreaterThanOrEqual(1)
  expect(reads).toBeLessThanOrEqual(4)
  dispose()
})

function presenceCounter() {
  const counter = {
    reads: 0,
    deps: {
      presenceMs: 30_000,
      connectMachine: async () => connection(deskId, 'Desk'),
      readMachineSelection: async () => {
        counter.reads += 1
        const read = connection(deskId, 'Desk')
        return { machines: read.machines, choice: read.choice }
      },
    },
  }
  return counter
}

test('a window that kept its focus but nobody touched for ten minutes reads at the slower pace', async () => {
  const counter = presenceCounter()
  const { dispose } = mount(() =>
    createMachineConnection({
      client,
      workspaceId: () => 'ws-left-alone',
      userId: () => 'user-1',
      deps: counter.deps,
    })
  )
  await settle()
  await jest.advanceTimersByTimeAsync(11 * 60_000)
  counter.reads = 0
  await jest.advanceTimersByTimeAsync(60 * 60_000)
  expect(counter.reads).toBeGreaterThan(0)
  expect(counter.reads).toBeLessThanOrEqual(12)
  dispose()
})

test('the first touch of a window left alone reads presence at once', async () => {
  const counter = presenceCounter()
  let attended = true
  const listeners = new Set<() => void>()
  const attend = (value: boolean) => {
    attended = value
    for (const listener of listeners) listener()
  }
  const { dispose } = mount(() =>
    createMachineConnection({
      client,
      workspaceId: () => 'ws-touched-again',
      userId: () => 'user-1',
      deps: {
        ...counter.deps,
        focused: () => attended,
        onAttentionChange: (listener) => {
          listeners.add(listener)
          return () => void listeners.delete(listener)
        },
      },
    })
  )
  await settle()
  attend(false)
  await jest.advanceTimersByTimeAsync(60_000)
  expect(counter.reads).toBe(0)
  attend(true)
  await settle()
  expect(counter.reads).toBe(1)
  await jest.advanceTimersByTimeAsync(5 * 60_000)
  expect(counter.reads).toBeGreaterThanOrEqual(10)
  dispose()
  expect(listeners.size).toBe(0)
})
