import { expect, test } from 'bun:test'
import {
  createDesktopHttpSessionBroker,
  createDesktopSessionManager,
  type DesktopSession,
} from '@adea-ai/auth/desktop'
import {
  createWorkspaceRequestGuard,
  createStartupRestoreHandoff,
  openDesktopWorkspaceForStartup,
  transitionDesktopWorkspaceIdentity,
  waitForReconnect,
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

test('eligible local workspace opens before a saved Adea login is read or refreshed', async () => {
  const fixture = restoring()
  const opened: Array<string | DesktopSession | undefined> = []
  let loadsWhenOpened = -1
  const { signedIn } = await openDesktopWorkspaceForStartup({
    requestIsCurrent: () => true,
    openLocal: async () => {
      loadsWhenOpened = fixture.state().loads
      opened.push('local')
      return true
    },
    restore: () => fixture.manager.restore(),
    openRestored: async (session) => {
      opened.push(session)
    },
  })
  expect(loadsWhenOpened).toBe(0)
  expect(opened).toEqual(['local'])
  await fixture.requested.promise
  fixture.network.resolve(Response.json(saved))
  await signedIn
  expect(opened).toEqual(['local', saved])
  expect(fixture.state().clears).toBe(0)
})

test('a saved sign-in behind the local workspace waits for its first painted frame', async () => {
  let releasePaint!: () => void
  const painted = new Promise<void>((resolve) => (releasePaint = resolve))
  const calls: string[] = []
  const { signedIn } = await openDesktopWorkspaceForStartup({
    requestIsCurrent: () => true,
    openLocal: async () => {
      calls.push('local')
      return true
    },
    waitForFirstPaint: async () => {
      calls.push('wait')
      await painted
      calls.push('painted')
    },
    restore: async () => {
      calls.push('restore')
      return { status: 'unauthenticated' }
    },
    openRestored: async () => undefined,
  })
  await Promise.resolve()
  await Promise.resolve()
  expect(calls).toEqual(['local', 'wait'])
  releasePaint()
  await signedIn
  expect(calls).toEqual(['local', 'wait', 'painted', 'restore'])
})

test('a refused local scope does not wait for a first paint before restoring', async () => {
  const calls: string[] = []
  const task = openDesktopWorkspaceForStartup({
    requestIsCurrent: () => true,
    openLocal: async () => {
      calls.push('local')
      return false
    },
    waitForFirstPaint: async () => {
      calls.push('wait')
      throw new Error('must not wait')
    },
    restore: async () => {
      calls.push('restore')
      return { status: 'unauthenticated' }
    },
    openRestored: async () => {
      calls.push('opened')
    },
  })
  await task
  expect(calls).toEqual(['local', 'restore', 'opened'])
})

test('a delayed saved sign-in does not unmount a local workspace already in use', async () => {
  const fixture = restoring()
  const opened: string[] = []
  let pending: DesktopSession | undefined
  let localActive = false
  let localDraft = ''
  const handoff = createStartupRestoreHandoff({
    isLocalWorkspaceActive: () => localActive,
    defer: (session) => {
      pending = session
    },
    open: async (session) => {
      opened.push('saved')
      transitionDesktopWorkspaceIdentity({
        currentSession: undefined,
        nextSession: session,
        workspaceIds: ['local'],
        invalidateWorkspace: () => {},
        retireWorkspace: () => {
          localDraft = ''
        },
        setSession: () => {},
      })
    },
  })
  const { signedIn } = await openDesktopWorkspaceForStartup({
    requestIsCurrent: () => true,
    openLocal: async () => {
      localActive = true
      opened.push('local')
      return true
    },
    restore: () => fixture.manager.restore(),
    openRestored: handoff.openRestored,
  })
  await fixture.requested.promise
  localDraft = 'work in progress'
  handoff.recordActivity()
  fixture.network.resolve(Response.json(saved))
  await signedIn
  expect(opened).toEqual(['local'])
  expect(pending).toEqual(saved)
  expect(localDraft).toBe('work in progress')
})

test('activity before local startup does not prevent restoring a saved sign-in', async () => {
  let localActive = false
  const opened: DesktopSession[] = []
  const handoff = createStartupRestoreHandoff({
    isLocalWorkspaceActive: () => localActive,
    defer: () => {
      throw new Error('should not defer')
    },
    open: async (session) => {
      if (session) opened.push(session)
    },
  })
  handoff.recordActivity()
  localActive = true
  await handoff.openRestored(saved)
  expect(opened).toEqual([saved])
})

test('a relaunch with no saved login keeps the local workspace as it is', async () => {
  const opened: string[] = []
  const { signedIn } = await openDesktopWorkspaceForStartup({
    requestIsCurrent: () => true,
    openLocal: async () => {
      opened.push('local')
      return true
    },
    restore: async () => ({ status: 'unauthenticated' }),
    openRestored: async () => {
      opened.push('cloud')
    },
  })
  await signedIn
  expect(opened).toEqual(['local'])
})

test('only a start that finds nobody signed in reports it', async () => {
  const session = {
    credential: 'a'.repeat(43),
    expiresAt: '2099-01-01T00:00:00.000Z',
    sessionId: '11111111-1111-4111-8111-111111111111',
  }
  const told: string[] = []
  for (const state of [
    { status: 'unauthenticated' as const },
    { status: 'offline' as const, reason: 'network_unavailable' as const },
    { status: 'authenticated' as const, session },
  ]) {
    const { signedIn } = await openDesktopWorkspaceForStartup({
      requestIsCurrent: () => true,
      openLocal: async () => true,
      restore: async () => state,
      openRestored: async () => undefined,
      signedOut: async () => void told.push(state.status),
      retryDelaysMs: [0],
    })
    await signedIn
  }
  expect(told).toEqual(['unauthenticated'])
})

test('an offline or failed restore behind the local workspace changes nothing', async () => {
  for (const restore of [
    async () => ({ reason: 'network_unavailable' as const, status: 'offline' as const }),
    async () => {
      throw new Error('vault unavailable')
    },
  ]) {
    let replaced = false
    const { signedIn } = await openDesktopWorkspaceForStartup({
      requestIsCurrent: () => true,
      openLocal: async () => true,
      restore,
      openRestored: async () => {
        replaced = true
      },
      retryDelaysMs: [0, 0],
    })
    await signedIn
    expect(replaced).toBe(false)
  }
})

test('a sign-in that could not be checked at launch is checked again and then restored', async () => {
  // A relaunch: the shell holds the sign-in but is still booting, so the first check cannot
  // answer. The window must not stay signed out for the rest of the run.
  const answers = [
    { reason: 'vault_unavailable' as const, status: 'offline' as const },
    { reason: 'network_unavailable' as const, status: 'offline' as const },
    { session: saved, status: 'authenticated' as const },
  ]
  const waits: number[] = []
  const opened: (string | undefined)[] = []
  const { signedIn } = await openDesktopWorkspaceForStartup({
    requestIsCurrent: () => true,
    openLocal: async () => true,
    restore: async () => answers.shift() ?? { status: 'unauthenticated' },
    openRestored: async (session) => {
      opened.push(session?.sessionId)
    },
    retryDelaysMs: [3, 10, 30],
    wait: async (ms) => {
      waits.push(ms)
    },
  })
  await signedIn
  expect(waits).toEqual([3, 10])
  expect(opened).toEqual([saved.sessionId])
})

test('a newer request supersedes the sign-in restored behind the local workspace', async () => {
  const fixture = restoring()
  const guard = createWorkspaceRequestGuard()
  let replaced = false
  const { signedIn } = await openDesktopWorkspaceForStartup({
    requestIsCurrent: guard.begin(),
    openLocal: async () => true,
    restore: () => fixture.manager.restore(),
    openRestored: async () => {
      replaced = true
    },
  })
  await fixture.requested.promise
  guard.invalidate()
  fixture.network.resolve(Response.json(saved))
  await signedIn
  expect(replaced).toBe(false)
  expect(fixture.state().stored).toEqual(saved)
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

test('a computer that comes online long after launch still gets its saved sign-in back', async () => {
  // Opened on a plane, connected an hour later: the launch checks are all used up by then.
  let online = false
  let reconnects = 0
  const opened: (string | undefined)[] = []
  const { signedIn } = await openDesktopWorkspaceForStartup({
    requestIsCurrent: () => true,
    openLocal: async () => true,
    restore: async () =>
      online
        ? { session: saved, status: 'authenticated' }
        : { reason: 'network_unavailable', status: 'offline' },
    openRestored: async (session) => {
      opened.push(session?.sessionId)
    },
    retryDelaysMs: [0, 0],
    reconnected: async () => {
      reconnects++
      online = reconnects === 3
    },
  })
  await signedIn
  expect(reconnects).toBe(3)
  expect(opened).toEqual([saved.sessionId])
})

test('waiting for a connection ends when something newer opened a workspace', async () => {
  const guard = createWorkspaceRequestGuard()
  let checks = 0
  const { signedIn } = await openDesktopWorkspaceForStartup({
    requestIsCurrent: guard.begin(),
    openLocal: async () => true,
    restore: async () => {
      checks++
      return { reason: 'network_unavailable', status: 'offline' }
    },
    openRestored: async () => undefined,
    retryDelaysMs: [],
    reconnected: async () => guard.invalidate(),
  })
  await signedIn
  expect(checks).toBe(1)
})

test('a reconnect is noticed at once, and looked for every so often without the event', async () => {
  const target = new EventTarget()
  let settled = false
  const waiting = waitForReconnect(target, 60_000).then(() => {
    settled = true
  })
  await Promise.resolve()
  expect(settled).toBe(false)
  target.dispatchEvent(new Event('online'))
  await waiting
  expect(settled).toBe(true)
  await waitForReconnect(target, 0)
})
