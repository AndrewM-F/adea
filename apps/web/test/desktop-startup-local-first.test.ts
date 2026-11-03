import { expect, test } from 'bun:test'
import {
  createDesktopHttpSessionBroker,
  createDesktopSessionManager,
  type DesktopSession,
} from '@adea-ai/auth/desktop'
import {
  createWorkspaceRequestGuard,
  openDesktopWorkspaceForStartup,
} from '../src/lib/desktop-workspace-session'

const saved: DesktopSession = {
  credential: 'opaque-user-session-credential-0000001',
  expiresAt: '2030-01-01T00:00:00.000Z',
  sessionId: '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1',
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function restoring() {
  const network = deferred<Response>()
  const requested = deferred<void>()
  let loads = 0,
    clears = 0,
    saves = 0,
    calls = 0
  let stored: DesktopSession | null = saved
  const manager = createDesktopSessionManager({
    vault: {
      load: async () => {
        loads++
        return stored
      },
      clear: async () => {
        clears++
        stored = null
      },
      save: async (session) => {
        saves++
        stored = session
      },
    },
    broker: createDesktopHttpSessionBroker({
      cloudOrigin: 'http://localhost:4789',
      fetch: async () => {
        calls++
        requested.resolve()
        return network.promise
      },
    }),
  })
  return { manager, network, requested, state: () => ({ loads, clears, saves, calls, stored }) }
}

test('eligible local workspace opens without reading or refreshing a saved Adea login', async () => {
  const fixture = restoring()
  const opened: string[] = []
  await openDesktopWorkspaceForStartup({
    requestIsCurrent: () => true,
    openLocal: async () => {
      opened.push('local')
      return true
    },
    restore: () => fixture.manager.restore(),
    openRestored: async () => {
      opened.push('cloud')
    },
  })
  expect(opened).toEqual(['local'])
  expect(fixture.state()).toEqual({ loads: 0, clears: 0, saves: 0, calls: 0, stored: saved })
})

test('refused paired or expired local scope retains authenticated restore, including deferred network', async () => {
  const fixture = restoring()
  const opened: Array<DesktopSession | undefined> = []
  const task = openDesktopWorkspaceForStartup({
    requestIsCurrent: () => true,
    openLocal: async () => false,
    restore: () => fixture.manager.restore(),
    openRestored: async (session) => {
      opened.push(session)
    },
  })
  await fixture.requested.promise
  expect(opened).toEqual([])
  expect(fixture.state().calls).toBe(1)
  fixture.network.resolve(Response.json(saved))
  await task
  expect(opened).toEqual([saved])
  expect(fixture.state().clears).toBe(0)
})

test('new authorization or workspace selection supersedes deferred restore without losing saved credentials', async () => {
  const fixture = restoring()
  const guard = createWorkspaceRequestGuard()
  let opened = false
  const task = openDesktopWorkspaceForStartup({
    requestIsCurrent: guard.begin(),
    openLocal: async () => false,
    restore: () => fixture.manager.restore(),
    openRestored: async () => {
      opened = true
    },
  })
  await fixture.requested.promise
  guard.invalidate()
  fixture.network.resolve(Response.json(saved))
  await task
  expect(opened).toBe(false)
  expect(fixture.state().stored).toEqual(saved)
  expect(fixture.state().clears).toBe(0)
})

test('a superseded local probe never starts session restore', async () => {
  const fixture = restoring()
  const local = deferred<boolean>()
  const guard = createWorkspaceRequestGuard()
  const task = openDesktopWorkspaceForStartup({
    requestIsCurrent: guard.begin(),
    openLocal: () => local.promise,
    restore: () => fixture.manager.restore(),
    openRestored: async () => {
      throw new Error('stale workspace opened')
    },
  })
  guard.begin()
  local.resolve(false)
  await task
  expect(fixture.state().loads).toBe(0)
})

test('disposed startup does no local or credential work', async () => {
  let calls = 0
  await openDesktopWorkspaceForStartup({
    requestIsCurrent: () => false,
    openLocal: async () => {
      calls++
      return false
    },
    restore: async () => {
      calls++
      return { status: 'unauthenticated' }
    },
    openRestored: async () => {
      calls++
    },
  })
  expect(calls).toBe(0)
})

test('unsupported local probe follows existing unauthenticated startup flow', async () => {
  let opened = false
  await openDesktopWorkspaceForStartup({
    requestIsCurrent: () => true,
    openLocal: async () => {
      throw new Error('older shell')
    },
    restore: async () => ({ status: 'unauthenticated' }),
    openRestored: async (session) => {
      expect(session).toBeUndefined()
      opened = true
    },
  })
  expect(opened).toBe(true)
})
