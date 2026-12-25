// What a conversation page may conclude about its workspace on a connection that comes and goes.
import { afterAll, afterEach, expect, mock, setSystemTime, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/agents/ws-1/ch-1' })

type Access = 'connected' | 'no_machine'
let listed: readonly { id: string }[] = [{ id: 'ws-1' }]
let reads = 0
let connections: PromiseWithResolvers<Access>[] = []
void mock.module('../src/lib/remote-client', () => ({
  remoteClient: () => ({
    listWorkspaces: async () => {
      reads += 1
      return listed
    },
  }),
}))
void mock.module('../src/lib/remote-relay', () => ({
  connectRemoteWorkspace: () => {
    const connection = Promise.withResolvers<Access>()
    connections.push(connection)
    return connection.promise
  },
}))

const { createRoot, flush } = await import('solid-js')
const { useWorkspaceAccess } = await import('../src/components/remote/agents/workspace-access')
const { reportOffline, reportOnline } = await import('../src/lib/offline/status')

let dispose: (() => void) | undefined
const open = () =>
  createRoot((done) => {
    dispose = done
    return useWorkspaceAccess(
      () => 'ws-1',
      () => false
    )
  })

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 20))
  flush()
}

/** The server is back, and every page reads again: that is held back for a while after the last. */
let at = Date.now()
async function reconnect() {
  setSystemTime((at += 60_000))
  reportOnline()
  await settle()
}

afterEach(async () => {
  dispose?.()
  await reconnect()
  connections = []
  reads = 0
  listed = [{ id: 'ws-1' }]
})

afterAll(async () => {
  setSystemTime()
  mock.restore()
  await GlobalRegistrator.unregister()
})

test('a connection made without the server says nothing about the machine, however the last one went', async () => {
  const page = open()
  await settle()
  connections[0]!.resolve('connected')
  await settle()
  expect(page.machineRead()).toBe(true)

  // Back, and gone again before the workspace had connected.
  reportOffline()
  await reconnect()
  expect(connections).toHaveLength(2)
  reportOffline()
  connections[1]!.resolve('no_machine')
  await settle()
  expect(page.machineRead()).toBe(false)

  // One that began without the server is no better when it comes back meanwhile.
  await reconnect()
  expect(connections).toHaveLength(3)
  connections[2]!.resolve('connected')
  await settle()
  expect(page.machineRead()).toBe(true)
})

test('a connection the next one replaced says nothing about the machine', async () => {
  const page = open()
  await settle()
  reportOffline()
  await reconnect()
  expect(connections).toHaveLength(2)
  connections[0]!.resolve('no_machine')
  await settle()
  expect(page.machineRead()).toBe(false)
  connections[1]!.resolve('connected')
  await settle()
  expect(page.machineRead()).toBe(true)
})

test('a workspace missing from the list kept here is not gone before the server says so', async () => {
  listed = []
  reportOffline()
  const page = open()
  await settle()
  expect(page.workspace()).not.toBeNull()
  expect(page.workspace.error).toBeTruthy()

  listed = [{ id: 'ws-1' }]
  await reconnect()
  expect(reads).toBe(2)
  expect(page.workspace()?.id).toBe('ws-1')
})
