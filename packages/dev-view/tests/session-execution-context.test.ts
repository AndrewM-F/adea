// adea#338: every Dev tool of a session routes through that session's execution context. The
// context comes from the host (the session record and the host's worktree list), a session switch
// cancels what was in flight, and a command the context does not route is refused at the client
// boundary: never redirected to the project checkout, another worktree or another machine.
import { describe, expect, test } from 'bun:test'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import type { SessionExecutionContext } from '@adea-ai/types/execution-mode'
import { deviceFolderHostId } from '@adea-ai/types/machine-host'
import {
  executionResourceKey,
  reconcileReconnectedContext,
  restorePaneBindings,
  type SessionRoutingAuthority,
} from '@adea-ai/types/session-execution-routing'

import { buildDevCommand } from '../src/browser/command'
import {
  createSessionContextResolver,
  createSessionRoutedRuntime,
  readSessionExecutionContext,
  SessionContextChangedError,
  sessionExecutionContextOf,
  type SessionExecutionRecord,
} from '../src/execution/session-execution-context'
import type { DevRuntimeService } from '../src/platform'

const scopeA: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-00000000000a',
}
const scopeB: Scope = { ...scopeA, runtimeNodeId: '00000000-0000-4000-8000-00000000000b' }
const hostA = deviceFolderHostId(scopeA.runtimeNodeId)
const hostB = deviceFolderHostId(scopeB.runtimeNodeId)

type Worktree = {
  id: string
  kind: 'primary' | 'managed' | 'external'
  lifecycle: string
  canonicalRoot: string
  generation?: number
}

const PRIMARY: Worktree = {
  id: 'wt-primary',
  kind: 'primary',
  lifecycle: 'ready',
  canonicalRoot: '/repo',
}
const SESSION_WT: Worktree = {
  id: 'wt-session',
  kind: 'managed',
  lifecycle: 'ready',
  canonicalRoot: '/repo/.adea/worktrees/one',
}

const item = (worktree: Worktree) => ({
  ...worktree,
  archived: false,
  generation: worktree.generation ?? 2,
  rootIdentity: { mtimeNs: '1', size: '1' },
})

/**
 * A host with a filesystem per worktree, git commits per worktree and terminals. It applies
 * whatever reaches it, so anything that arrives for the checkout shows up in the sentinel.
 */
function fakeHost(worktrees: () => readonly Worktree[], options: { ready?: () => boolean } = {}) {
  const files = new Map<string, Map<string, string>>([
    ['wt-primary', new Map([['README.md', 'base']])],
    ['wt-session', new Map([['README.md', 'session']])],
  ])
  const commits = new Map<string, string[]>()
  const terminals: { worktreeId: unknown; runtimeSessionId: unknown }[] = []
  const received: DevCommand[] = []
  let hold: Promise<void> | undefined
  const runtime = {
    state: () =>
      options.ready?.() === false
        ? { status: 'unavailable', reason: 'unavailable' }
        : { status: 'ready' },
    preferenceScope: () => scopeA,
    capabilitySnapshot: async () => ({}),
    execute: async (command: DevCommand): Promise<DevReply> => {
      received.push(command)
      if (hold) await hold
      const body = command.body as Record<string, unknown>
      const target = (
        command.resource?.kind === 'worktree' ? command.resource.id : body.worktreeId
      ) as string
      const reply = (value: unknown): DevReply => ({
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value,
        observedAt: '2026-12-07T00:00:00.000Z',
      })
      switch (command.operation) {
        case 'dev.worktree.list':
          return reply({ items: worktrees().map(item) })
        case 'dev.files.write':
          files.get(target)?.set(body.relativePath as string, body.content as string)
          return reply({})
        case 'dev.files.read':
          return reply({ content: files.get(target)?.get(body.relativePath as string) })
        case 'dev.git.commit':
          commits.set(target, [...(commits.get(target) ?? []), body.message as string])
          return reply({})
        case 'dev.terminal.create':
          terminals.push({ worktreeId: body.worktreeId, runtimeSessionId: body.runtimeSessionId })
          return reply({ id: `term-${terminals.length}` })
        default:
          return reply({})
      }
    },
  } as unknown as DevRuntimeService
  return {
    runtime,
    files,
    commits,
    terminals,
    received,
    holdReplies(gate: Promise<void> | undefined) {
      hold = gate
    },
  }
}

const session = (overrides: Partial<SessionExecutionRecord> = {}): SessionExecutionRecord => ({
  id: 'session-1',
  worktreeId: 'wt-session',
  state: 'active',
  generation: 1,
  ...overrides,
})

/** Routing for one selected session, resolved from the fake host. */
function routed(
  host: ReturnType<typeof fakeHost>,
  record: SessionExecutionRecord,
  authority: () => SessionRoutingAuthority = () => ({ runtimeHostId: hostA })
) {
  const resolver = createSessionContextResolver()
  const select = (next: SessionExecutionRecord, key = JSON.stringify(next)) =>
    resolver.select({
      key,
      sessionId: next.id,
      resolve: () => readSessionExecutionContext(host.runtime, scopeA, 'project-1', next),
    })
  select(record)
  return {
    resolver,
    select,
    runtime: createSessionRoutedRuntime(host.runtime, { resolver, authority }),
  }
}

const write = (worktreeId: string, runtimeSessionId = 'session-1', content = 'changed') =>
  buildDevCommand({
    operation: 'dev.files.write',
    scope: scopeA,
    body: { worktreeId, runtimeSessionId, relativePath: 'README.md', content },
    resource: { kind: 'worktree', id: worktreeId, generation: 2 },
  })
const commit = (worktreeId: string, runtimeSessionId = 'session-1') =>
  buildDevCommand({
    operation: 'dev.git.commit',
    scope: scopeA,
    body: { worktreeId, runtimeSessionId, message: 'work' },
    resource: { kind: 'worktree', id: worktreeId, generation: 2 },
  })
const terminal = (worktreeId: string, runtimeSessionId = 'session-1') =>
  buildDevCommand({
    operation: 'dev.terminal.create',
    scope: scopeA,
    body: { worktreeId, runtimeSessionId, shellProfileId: 'default' },
  })

const read = (
  record: SessionExecutionRecord,
  worktrees: readonly Worktree[] | undefined,
  ready = true
) =>
  sessionExecutionContextOf({
    projectId: 'project-1',
    session: record,
    runtimeHostId: hostA,
    runtimeReady: ready,
    worktrees: worktrees?.map(item),
  })

const attempts = (worktreeId: string) => [
  write(worktreeId),
  commit(worktreeId),
  terminal(worktreeId),
  buildDevCommand({
    operation: 'dev.files.delete',
    scope: scopeA,
    body: { worktreeId, runtimeSessionId: 'session-1', relativePath: 'README.md' },
    resource: { kind: 'worktree', id: worktreeId, generation: 2 },
  }),
]

describe('the context comes from the host', () => {
  test('Local is the checkout, Worktree its own worktree, each on the session machine', () => {
    expect(read(session({ worktreeId: 'wt-primary' }), [PRIMARY, SESSION_WT])).toMatchObject({
      hostId: hostA,
      mode: 'local',
      resource: { kind: 'checkout', worktreeId: 'wt-primary', path: '/repo' },
      state: 'ready',
      generation: 2,
    })
    expect(read(session(), [PRIMARY, SESSION_WT])).toMatchObject({
      mode: 'worktree',
      resource: { kind: 'worktree', worktreeId: 'wt-session', path: SESSION_WT.canonicalRoot },
      state: 'ready',
    })
    // A session the host recorded on another machine keeps that machine.
    expect(read(session({ hostId: hostB }), [PRIMARY, SESSION_WT]).hostId).toBe(hostB)
  })

  test('a locked review keeps its access, so its write tools say Locked review (adea#452)', () => {
    const locked = read(
      session({ executionMode: 'sandbox', access: 'locked_read_only' }),
      undefined
    )
    expect(locked).toMatchObject({ mode: 'sandbox', access: 'locked_read_only' })
    expect(read(session({ executionMode: 'sandbox' }), undefined).access).toBeUndefined()
  })

  test('nothing the host does not list as ready is ready, and nothing falls back', () => {
    expect(read(session(), [PRIMARY]).state).toBe('unknown')
    expect(read(session({ worktreeId: undefined }), [PRIMARY]).state).toBe('unknown')
    expect(read(session(), undefined).state).toBe('unknown')
    expect(read(session(), [PRIMARY, SESSION_WT], false).state).toBe('offline')
    expect(read(session({ state: 'archived' }), [PRIMARY, SESSION_WT]).state).toBe('archived')
    expect(read(session({ state: 'failed' }), [PRIMARY, SESSION_WT]).state).toBe('failed')
    expect(read(session(), [PRIMARY, { ...SESSION_WT, lifecycle: 'creating' }]).state).toBe(
      'preparing'
    )
    expect(read(session(), [PRIMARY, { ...SESSION_WT, lifecycle: 'teardown' }]).state).toBe(
      'archived'
    )
    // A Local session whose worktree is not the checkout (or the reverse) is not its resource.
    expect(read(session({ executionMode: 'local' }), [PRIMARY, SESSION_WT]).state).toBe('unknown')
    expect(
      read(session({ executionMode: 'worktree', worktreeId: 'wt-primary' }), [PRIMARY]).state
    ).toBe('unknown')
    // No unresolved context ever names the checkout.
    for (const context of [
      read(session(), [PRIMARY]),
      read(session({ worktreeId: undefined }), [PRIMARY]),
    ])
      expect(context.resource).not.toMatchObject({ worktreeId: 'wt-primary' })
  })

  test('a sandbox session has no host resource and is never ready before its provider', () => {
    const context = read(session({ executionMode: 'sandbox', worktreeId: 'sbx-1' }), [PRIMARY])
    expect(context).toMatchObject({
      mode: 'sandbox',
      resource: { kind: 'sandbox', sandboxId: 'sbx-1' },
    })
    expect(context.state).not.toBe('ready')
  })
})

describe('a new session opens its terminal (adea#336)', () => {
  // The host records every session `preparing` and nothing but a terminal moves it on, so a
  // context that read the record's `preparing` never let the first terminal be asked for: the
  // windows11 run sat on "Session starting" with no dev.terminal.create (Linux and macOS too).
  const WIN_PRIMARY: Worktree = {
    id: 'wt-primary',
    kind: 'primary',
    lifecycle: 'ready',
    canonicalRoot: 'C:\\work\\q336\\proj',
  }
  const WIN_SESSION_WT: Worktree = {
    id: 'wt-session',
    kind: 'managed',
    lifecycle: 'ready',
    canonicalRoot: 'C:\\work\\q336\\data\\dev-runtime\\managed-worktrees\\r\\one',
  }

  test('a just-created Local or Worktree session is ready once its worktree is', () => {
    const local = read(session({ state: 'preparing', worktreeId: 'wt-primary' }), [
      WIN_PRIMARY,
      WIN_SESSION_WT,
    ])
    expect(local).toMatchObject({
      mode: 'local',
      resource: { kind: 'checkout', path: WIN_PRIMARY.canonicalRoot },
      state: 'ready',
    })
    const worktree = read(session({ state: 'preparing', executionMode: 'worktree' }), [
      WIN_PRIMARY,
      WIN_SESSION_WT,
    ])
    expect(worktree).toMatchObject({ mode: 'worktree', state: 'ready' })
    // A worktree still being made keeps the session starting.
    expect(
      read(session({ state: 'preparing' }), [
        WIN_PRIMARY,
        { ...WIN_SESSION_WT, lifecycle: 'creating' },
      ]).state
    ).toBe('preparing')
  })

  test('its first terminal create reaches the host', async () => {
    const host = fakeHost(() => [WIN_PRIMARY, WIN_SESSION_WT])
    const record = session({ state: 'preparing', worktreeId: 'wt-primary' })
    const { resolver, runtime } = routed(host, record)
    expect((await resolver.settled())?.state).toBe('ready')
    const reply = await runtime.execute(terminal('wt-primary'))
    expect(reply.ok).toBe(true)
    expect(host.terminals).toEqual([{ worktreeId: 'wt-primary', runtimeSessionId: 'session-1' }])
  })

  test('a Sandbox record still starting stays starting while its report cannot be read', () => {
    const context = read(
      session({
        state: 'preparing',
        executionMode: 'sandbox',
        worktreeId: 'sbx-1',
      }),
      [WIN_PRIMARY]
    )
    expect(context.state).toBe('preparing')
  })
})

describe('session switching', () => {
  test('a switch aborts the read in flight and its late reply is discarded', async () => {
    const seen: (SessionExecutionContext | undefined)[] = []
    const resolver = createSessionContextResolver((context) => seen.push(context))
    let releaseA!: (context: SessionExecutionContext) => void
    let abortedA = false
    resolver.select({
      key: 'a',
      sessionId: 'session-a',
      resolve: (signal) => {
        signal.addEventListener('abort', () => {
          abortedA = true
        })
        return new Promise((resolve) => {
          releaseA = resolve
        })
      },
    })
    const pendingA = resolver.settled()
    const contextB = { sessionId: 'session-b', state: 'ready' } as SessionExecutionContext
    resolver.select({ key: 'b', sessionId: 'session-b', resolve: async () => contextB })
    expect(abortedA).toBe(true)
    expect(await resolver.settled()).toBe(contextB)
    releaseA({ sessionId: 'session-a', state: 'ready' } as SessionExecutionContext)
    await expect(pendingA).rejects.toBeInstanceOf(SessionContextChangedError)
    expect(resolver.current()).toBe(contextB)
    expect(seen.filter(Boolean)).toEqual([contextB])
  })

  test('the same key is not read again; a reply for another session is not this one', async () => {
    const resolver = createSessionContextResolver()
    let reads = 0
    const request = {
      key: 'k',
      sessionId: 'session-a',
      resolve: async () => {
        reads += 1
        return { sessionId: 'session-z', state: 'ready' } as SessionExecutionContext
      },
    }
    resolver.select(request)
    resolver.select(request)
    expect(reads).toBe(1)
    expect((await resolver.settled())?.state).toBe('unknown')
  })

  test("a command for the previous session is never sent under the next one's context", async () => {
    const host = fakeHost(() => [PRIMARY, SESSION_WT])
    const { runtime, select } = routed(host, session())
    let release!: () => void
    host.holdReplies(new Promise((resolve) => (release = resolve)))
    // Session 1's write waits for its context; the person switches to session 2 meanwhile.
    const pending = runtime.execute(write('wt-session'))
    select(session({ id: 'session-2', worktreeId: 'wt-primary' }))
    release()
    host.holdReplies(undefined)
    const reply = await pending
    expect(reply).toMatchObject({
      ok: false,
      error: { code: 'stale_generation', message: 'Session changed' },
    })
    expect(host.received.filter((command) => command.operation === 'dev.files.write')).toEqual([])
    expect(host.files.get('wt-primary')!.get('README.md')).toBe('base')
  })
})

describe('routing at the command boundary', () => {
  test('several panes at once reach the session worktree and only it', async () => {
    const host = fakeHost(() => [PRIMARY, SESSION_WT])
    const { runtime } = routed(host, session())
    const replies = await Promise.all([
      runtime.execute(write('wt-session', 'session-1', 'from editor')),
      runtime.execute(commit('wt-session')),
      runtime.execute(terminal('wt-session')),
      runtime.execute(terminal('wt-session')),
    ])
    expect(replies.every((reply) => reply.ok)).toBe(true)
    expect(host.files.get('wt-session')!.get('README.md')).toBe('from editor')
    expect(host.commits.get('wt-session')).toEqual(['work'])
    expect(host.terminals).toHaveLength(2)
    expect(host.files.get('wt-primary')!.get('README.md')).toBe('base')
  })

  test('workspace-wide reads and other sessions pass through untouched', async () => {
    const host = fakeHost(() => [PRIMARY, SESSION_WT])
    const { runtime } = routed(host, session({ executionMode: 'sandbox' }))
    const list = buildDevCommand({ operation: 'dev.project.list', scope: scopeA, body: {} })
    expect((await runtime.execute(list)).ok).toBe(true)
    // A terminal of a session that is not selected is fenced by its own ids on the host.
    expect((await runtime.execute(terminal('wt-other', 'session-9'))).ok).toBe(true)
  })

  test('revocation refuses every session operation', async () => {
    const host = fakeHost(() => [PRIMARY, SESSION_WT])
    let granted = true
    const { runtime } = routed(host, session(), () => ({ runtimeHostId: hostA, granted }))
    expect((await runtime.execute(write('wt-session'))).ok).toBe(true)
    granted = false
    for (const command of [write('wt-session'), commit('wt-session'), terminal('wt-session')])
      expect(await runtime.execute(command)).toMatchObject({
        ok: false,
        error: { code: 'runtime_node_revoked', message: 'Access revoked' },
      })
  })

  test('the same worktree id and path on another machine is not served from this one', async () => {
    const host = fakeHost(() => [PRIMARY, SESSION_WT])
    // The session lives on machine B; this client is bound to machine A, which has the same path.
    const { runtime } = routed(host, session({ hostId: hostB }))
    expect(await runtime.execute(write('wt-session'))).toMatchObject({
      ok: false,
      error: { code: 'identity_mismatch', message: 'Session is on another machine' },
    })
    expect(host.files.get('wt-session')!.get('README.md')).toBe('session')
  })

  test('offline and starting contexts refuse with their label and do not fall back', async () => {
    let ready = false
    const host = fakeHost(() => [PRIMARY, SESSION_WT], { ready: () => ready })
    const offline = routed(host, session())
    expect(await offline.runtime.execute(write('wt-session'))).toMatchObject({
      ok: false,
      error: { code: 'runtime_node_unavailable', message: 'Machine offline', retryable: true },
    })
    ready = true
    const starting = routed(
      fakeHost(() => [PRIMARY, { ...SESSION_WT, lifecycle: 'bootstrapping' }]),
      session()
    )
    expect(await starting.runtime.execute(terminal('wt-session'))).toMatchObject({
      ok: false,
      error: { code: 'unavailable', message: 'Session starting', retryable: true },
    })
  })
})

describe('sentinel: the base checkout is untouched for a non-local context', () => {
  test('a sandbox session: nothing reaches the host, whatever worktree a command names', async () => {
    const host = fakeHost(() => [PRIMARY, SESSION_WT])
    const { runtime } = routed(host, session({ executionMode: 'sandbox', worktreeId: 'sbx-1' }))
    for (const target of ['wt-primary', 'wt-session', 'sbx-1'])
      for (const command of attempts(target)) {
        const reply = await runtime.execute(command)
        expect(reply.ok).toBe(false)
        if (!reply.ok) expect(reply.error.message).not.toBe('')
      }
    // Only reads of the session's state reach the host: no write, commit or terminal.
    expect(
      host.received.filter(
        (command) =>
          command.operation !== 'dev.worktree.list' && command.operation !== 'dev.sandbox.status'
      )
    ).toEqual([])
    expect(host.files.get('wt-primary')).toEqual(new Map([['README.md', 'base']]))
    expect(host.commits.size).toBe(0)
    expect(host.terminals).toEqual([])
  })

  test('a sandbox session reads Unavailable in Sandbox for every tool', async () => {
    const host = fakeHost(() => [PRIMARY])
    const { runtime } = routed(
      host,
      session({ executionMode: 'sandbox', worktreeId: 'sbx-1', state: 'ready' })
    )
    // `ready` from the record alone is not enough: no provider, so the context is not routable.
    const reply = await runtime.execute(write('sbx-1'))
    expect(reply.ok).toBe(false)
  })

  test('a worktree session, and the same session offline: the checkout stays as it was', async () => {
    const host = fakeHost(() => [PRIMARY, SESSION_WT])
    const { runtime } = routed(host, session())
    for (const command of attempts('wt-primary')) {
      expect(await runtime.execute(command)).toMatchObject({
        ok: false,
        error: { code: 'identity_mismatch', message: 'Outside this session' },
      })
    }
    const missing = routed(
      fakeHost(() => [PRIMARY]),
      session()
    )
    for (const command of [...attempts('wt-primary'), ...attempts('wt-session')])
      expect((await missing.runtime.execute(command)).ok).toBe(false)
    expect(host.files.get('wt-primary')).toEqual(new Map([['README.md', 'base']]))
    expect(host.commits.has('wt-primary')).toBe(false)
    expect(host.terminals).toEqual([])
  })
})

describe('reconnect', () => {
  test('restores the exact session, resource and pane ids after the runtime comes back', async () => {
    let ready = true
    const host = fakeHost(() => [PRIMARY, SESSION_WT], { ready: () => ready })
    const before = await readSessionExecutionContext(host.runtime, scopeA, 'project-1', session())
    const panes = [
      {
        paneId: 'dev-terminal-1',
        sessionId: 'session-1',
        resourceKey: executionResourceKey(before),
        tool: 'terminal' as const,
        hostResourceId: 'term-1',
      },
      {
        paneId: 'dev-terminal-2',
        sessionId: 'session-1',
        resourceKey: executionResourceKey(before),
        tool: 'terminal' as const,
        hostResourceId: 'term-2',
      },
    ]
    ready = false
    const during = await readSessionExecutionContext(host.runtime, scopeA, 'project-1', session())
    expect(during.state).toBe('offline')
    expect(restorePaneBindings(panes, during)).toEqual([])
    ready = true
    const after = reconcileReconnectedContext(
      before,
      await readSessionExecutionContext(host.runtime, scopeA, 'project-1', session())
    )
    expect(after).toMatchObject({
      state: 'ready',
      resource: before.resource,
      hostId: before.hostId,
    })
    expect(restorePaneBindings(panes, after).map((pane) => pane.paneId)).toEqual([
      'dev-terminal-1',
      'dev-terminal-2',
    ])
  })

  test('a host that comes back with another worktree for the session has not restored it', async () => {
    let worktrees: readonly Worktree[] = [PRIMARY, SESSION_WT]
    const host = fakeHost(() => worktrees)
    const before = await readSessionExecutionContext(host.runtime, scopeA, 'project-1', session())
    worktrees = [PRIMARY, { ...SESSION_WT, canonicalRoot: '/elsewhere' }]
    const after = reconcileReconnectedContext(
      before,
      await readSessionExecutionContext(host.runtime, scopeA, 'project-1', session())
    )
    expect(after.state).toBe('unknown')
  })
})
