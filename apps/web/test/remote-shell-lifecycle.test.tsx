import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { RemoteDevMachine, RemoteDevSession } from '../src/lib/remote-dev'

GlobalRegistrator.register({ url: 'http://localhost/machines' })

const { render } = await import('@solidjs/web')
const { createEffect, createSignal } = await import('solid-js')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const providerModule = await import('@adea-ai/data/provider')
const chatModule = await import('../src/lib/remote-chat')
const { workspaceStore } = await import('@adea-ai/state')
// Octy's composer pages over a workspace that answers, with surfaces that only show their drafts,
// and over the store that keeps drafts from one visit to the next.
type SurfaceProps = Readonly<{
  draft: string
  onDraftChange: (value: string) => void
  threadDraft: string
  onThreadChange: (rootId: string | null) => void
  onThreadDraftChange: (value: string) => void
}>
let surface: SurfaceProps | undefined
const keptDrafts = new Map<string, string>()
const listed = {
  listWorkspaces: async () => [{ id: 'w-1' }],
  listWorkspaceMembers: async () => ({ members: [] }),
  listChannels: async () => [{ id: 'c-1', title: 'Launch' }],
  listAgents: async () => [{ id: 'a-1', name: 'Octy' }],
  listArtifacts: async () => [],
  listProjects: async () => [],
  listTasks: async () => [],
}
mock.module('../src/lib/remote-client', () => ({
  remoteClient: () => listed,
  remoteUserId: async () => 'user-remote',
}))
mock.module('../src/lib/remote-relay', () => ({
  connectRemoteWorkspace: async () => 'connected',
}))
mock.module('../src/lib/remote-chat', () => ({
  ...chatModule,
  loadRemoteAgents: async () => [{ workspaceId: 'w-1', agent: { id: 'a-1', name: 'Octy' } }],
}))
mock.module('../src/lib/offline/current', () => ({
  outboxChanges: () => 0,
  offlineStore: () => ({
    unsent: async () => [],
    readDraft: async (key: string) => keptDrafts.get(key),
    saveDraft: async (key: string, text: string) =>
      void (text ? keptDrafts.set(key, text) : keptDrafts.delete(key)),
  }),
}))
mock.module('@adea-ai/data/provider', () => ({
  ...providerModule,
  useWorkspaceEventStream: () => undefined,
}))
const Surface = (props: SurfaceProps) => {
  surface = props
  return <p>Conversation open</p>
}
mock.module('@adea-ai/workspace-ui/conversation-surface', () => ({
  LeadApprovalAuthorityProvider: (props: { children: unknown }) => props.children,
  ConversationSurface: Surface,
}))
mock.module('@adea-ai/workspace-ui/new-conversation', () => ({ NewConversationSurface: Surface }))
const { ConversationPage } = await import('../src/components/remote/conversation-page')
const { NewConversationPage } =
  await import('../src/components/remote/agents/new-conversation-page')
const { RemoteShell } = await import('../src/components/remote/remote-shell')
const { ApprovalsPage } = await import('../src/components/remote/approvals-page')
const { MachinesPage } = await import('../src/components/remote/machines-page')
const { MachinePage } = await import('../src/components/remote/machines/machine-page')
const { NewSessionPage } = await import('../src/components/remote/machines/new-session-page')
const { DevSessionPage } = await import('../src/components/remote/dev-session-page')
const remoteDev = await import('../src/lib/remote-dev')
const remoteMachines = await import('../src/lib/remote-machines')
const remoteReview = await import('../src/lib/remote-dev-review')
const { remoteClient } = await import('../src/lib/remote-client')
const remoteRelay = await import('../src/lib/remote-relay')
const machineRelay = await import('@adea-ai/workspace-ui/machine-relay')
const { useRemoteShell } = await import('../src/components/remote/shell/remote-shell-context')

// The pages' reads have no server here; what is under test is setting them up and taking them down.
const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)
let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

async function waitFor(read: () => boolean, message: string) {
  const deadline = Date.now() + 3000
  while (!read()) {
    if (Date.now() > deadline)
      throw new Error(`${message}: ${document.body.textContent?.slice(0, 300)}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function open(page: () => ReturnType<typeof MachinesPage>) {
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/machines',
    component: () => <RemoteShell>{page()}</RemoteShell>,
    errorComponent: ({ error }) => <p>Page crashed: {String(error)}</p>,
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/machines'] }),
  })
  await router.load()
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <RouterProvider router={router as never} />, host)
}

test('a page can mark its place in the navigation from an effect', async () => {
  const [waiting, setWaiting] = createSignal(true)
  let runs = 0
  await open(() => {
    const shell = useRemoteShell()
    createEffect(waiting, (on) => {
      runs += 1
      return shell.setNavBadge('tasks', on)
    })
    return <p>Tasks page</p>
  })
  await waitFor(() => runs === 1, 'the badge was not set')
  // A rerun runs the first pass's cleanup, which is where a returned value is called.
  setWaiting(false)
  await waitFor(() => runs === 2, 'the badge did not change')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(document.body.textContent).toContain('Tasks page')
  expect(document.body.textContent).not.toContain('Page crashed')
})

test('the Machines page opens and stops its timers when it closes', async () => {
  const stopped = spyOn(globalThis, 'clearInterval')
  await open(() => <MachinesPage />)
  await waitFor(
    () => document.querySelector('[aria-label="Refresh"]') !== null,
    'the page did not open'
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(document.body.textContent).not.toContain('Page crashed')
  const before = stopped.mock.calls.length
  dispose?.()
  dispose = undefined
  expect(stopped.mock.calls.length - before).toBeGreaterThanOrEqual(2)
  stopped.mockRestore()
})

/** Opens a composer page as after a reload: only what was kept in the browser is there. */
async function visit(page: () => ReturnType<typeof MachinesPage>) {
  dispose?.()
  document.body.innerHTML = ''
  surface = undefined
  workspaceStore.setState({ drafts: {} })
  await open(page)
  await waitFor(() => surface !== undefined, 'the conversation did not open')
  return surface!
}

const launch = () => <ConversationPage workspaceId="w-1" channelId="c-1" />
const newConversation = () => <NewConversationPage />

test('a reply typed in a thread stays with that thread, and is there on the next visit', async () => {
  const first = await visit(launch)
  first.onThreadChange('m-1')
  await waitFor(() => surface!.threadDraft === '', 'the thread did not open')
  surface!.onThreadDraftChange('Agreed')
  await waitFor(() => surface!.threadDraft === 'Agreed', 'the reply was not taken')
  surface!.onThreadChange('m-2')
  await waitFor(() => surface!.threadDraft === '', 'the reply moved to another thread')

  const next = await visit(launch)
  next.onThreadChange('m-1')
  await waitFor(() => surface!.threadDraft === 'Agreed', 'the reply was lost')
})

test('the message of a conversation not started yet is there on the next visit', async () => {
  const first = await visit(newConversation)
  first.onDraftChange('Plan the launch')
  await waitFor(() => surface!.draft === 'Plan the launch', 'the message was not taken')
  await visit(newConversation)
  await waitFor(() => surface!.draft === 'Plan the launch', 'the message was lost')
})

const WORKSPACE = '11111111-1111-4111-8111-111111111111'
const MACHINE = '22222222-2222-4222-8222-222222222222'
const SESSION: RemoteDevSession = {
  id: 'ses_1',
  title: 'Fix the build',
  projectId: 'prj_1',
  repoId: 'rep_1',
  worktreeId: 'wt_1',
  generation: 1,
  lifecycle: 'running',
  working: true,
}
const devMachine = (): RemoteDevMachine => ({
  machineId: `account:${MACHINE}`,
  name: 'Studio',
  state: 'online',
  access: 'full',
  modes: { worktree: true, sandbox: false },
  sessions: [{ ...SESSION }],
  readAt: Date.now(),
})

/** Answers every read of the account's machines and of one session with objects of their own. */
function answering(history?: typeof remoteReview.readRemoteHistory) {
  let approvals = 0
  const spies = [
    spyOn(remoteMachines, 'loadRemoteMachines').mockImplementation(async () => [
      {
        id: MACHINE,
        name: 'Studio',
        platform: 'Linux',
        softwareVersion: '1',
        state: 'online',
        lastSeenAt: null,
        workspaceId: WORKSPACE,
        workspaceName: 'Personal',
      },
    ]),
    spyOn(remoteDev, 'loadRemoteDev').mockImplementation(async () => ({
      workspaces: [
        {
          workspaceId: WORKSPACE,
          workspaceName: 'Personal',
          isPersonal: true,
          access: 'approved',
          machines: [devMachine(), { ...devMachine(), machineId: 'account:rn_2', name: 'Desk' }],
        },
      ],
    })),
    spyOn(remoteDev, 'loadRemoteDevMachine').mockImplementation(async () => ({
      access: 'approved',
      machine: devMachine(),
    })),
    spyOn(remoteDev, 'readRemoteCheckouts').mockImplementation(async () => []),
    spyOn(remoteDev, 'readRemoteAgents').mockImplementation(async () => []),
    spyOn(remoteDev, 'readRemoteApprovals').mockImplementation(async () => {
      approvals += 1
      return [
        {
          harnessRunId: 'run_1',
          requestId: 'req_1',
          generation: 1,
          prompt: `Run npm test (${approvals})`,
          effectDigest: 'd',
          requestedAt: '2026-12-01T00:00:00Z',
        },
      ]
    }),
    spyOn(remoteReview, 'readRemoteHistory').mockImplementation(
      history ?? (async () => ({ items: [] }))
    ),
    spyOn(remoteDev, 'readRemoteFollowUps').mockImplementation(async () => ({
      items: [{ id: 'msg_1', text: 'Then run the tests', state: 'queued' }],
      version: 1,
      delivery: 'busy',
    })),
  ]
  return () => {
    for (const spy of spies) spy.mockRestore()
  }
}

/** Focuses what `find` finds, has the page read everything again, and gives what `find` finds then. */
async function acrossARead(find: () => HTMLElement | null | undefined) {
  await waitFor(() => !!find(), 'the row did not show')
  await new Promise((resolve) => setTimeout(resolve, 50))
  const before = find()!
  before.focus()
  expect(document.activeElement === before).toBe(true)
  // A page that comes back to the front reads at once, as its timer does.
  document.dispatchEvent(new Event('visibilitychange'))
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(find() === before).toBe(true)
  expect(document.activeElement === before).toBe(true)
}
/** The label goes on to say what the button acts on, as in "Allow once: Run npm test". */
const buttonNamed = (name: string) =>
  [...document.querySelectorAll('button')].find((one) =>
    (one.getAttribute('aria-label') ?? one.textContent?.trim())?.startsWith(name)
  )
const sessionLink = () =>
  [...document.querySelectorAll('a')].find((one) => one.textContent?.includes('Fix the build'))

test('a session row on the Machines page keeps the focus when the list is read again', async () => {
  const stop = answering()
  try {
    await open(() => <MachinesPage />)
    await acrossARead(sessionLink)
  } finally {
    stop()
  }
})

test("a session row on a machine's page keeps the focus when the machine is read again", async () => {
  const stop = answering()
  try {
    await open(() => <MachinePage workspaceId={WORKSPACE} deviceId={MACHINE} />)
    await acrossARead(sessionLink)
  } finally {
    stop()
  }
})

test('the machine being picked for a new session keeps the focus when machines are read again', async () => {
  const stop = answering()
  try {
    await open(() => <NewSessionPage />)
    await acrossARead(() => document.querySelector<HTMLElement>('button[role="radio"]'))
  } finally {
    stop()
  }
})

test('Allow once keeps the focus while the waiting prompts are read again', async () => {
  const stop = answering()
  try {
    await open(() => (
      <DevSessionPage workspaceId={WORKSPACE} deviceId={MACHINE} sessionId="ses_1" />
    ))
    await acrossARead(() => buttonNamed('Allow once'))
    expect(document.body.textContent).not.toContain('Run npm test (1)')
  } finally {
    stop()
  }
})

test('Remove keeps the focus while the queued messages are read again', async () => {
  const stop = answering()
  try {
    await open(() => (
      <DevSessionPage workspaceId={WORKSPACE} deviceId={MACHINE} sessionId="ses_1" />
    ))
    await acrossARead(() => buttonNamed('Remove queued message'))
  } finally {
    stop()
  }
})

const NODE = '7b0c1f0e-3d3b-4c58-9c55-6f1d3a2b9e01'

/** One machine with one session, answered as its relay route would, until `away` is set. */
function reachableMachine(workspaceId: string, terminals: readonly unknown[] = []) {
  const machine = { away: false, unlisted: false, unheard: '', reads: 0 }
  const session = {
    id: NODE,
    displayName: 'Fix the build',
    projectId: 'project-1',
    repoId: 'repo-1',
    worktreeId: 'tree-1',
    lifecycle: 'active',
    archived: false,
    generation: 1,
    version: 1,
  }
  const tree = {
    id: 'tree-1',
    projectId: 'project-1',
    repoId: 'repo-1',
    title: 'app',
    canonicalRoot: '/code/app',
    lifecycle: 'ready',
    archived: false,
    generation: 1,
  }
  const answers: Record<string, () => unknown> = {
    'peer.hello': () => ({
      scope: { accountId: NODE, workspaceId: NODE, runtimeNodeId: NODE },
      label: 'Studio',
      access: 'full',
    }),
    'dev.session.list': () => ({ items: [session] }),
    'dev.terminal.list': () => ({ items: terminals }),
    'dev.worktree.list': () => ({ items: [tree] }),
    'dev.harness.runs': () => ({ items: [] }),
    'dev.harness.inventory': () => ({ items: [] }),
    'dev.session.history': () => ({ items: [], runtimeSessionId: NODE }),
    'dev.session.followUps': () => ({
      runtimeSessionId: NODE,
      generation: 1,
      version: 1,
      delivery: 'ready',
      items: [],
    }),
  }
  const mocks = [
    spyOn(remoteClient(), 'listWorkspaces').mockImplementation(
      async () => [{ id: workspaceId, name: 'Personal', isPersonal: true }] as never
    ),
    spyOn(remoteRelay, 'connectRemoteWorkspace').mockImplementation(async () => 'connected'),
    spyOn(machineRelay, 'createAccountPeerLink').mockImplementation(() => ({
      machines: async () => {
        machine.reads += 1
        if (machine.unlisted) throw new Error('offline')
        return [{ machineId: `account:${NODE}`, name: 'Studio', state: 'online' as const }]
      },
      send: async (_machine, asked) => {
        if (machine.away || machine.unheard === asked.operation) throw new Error('offline')
        const value = answers[asked.operation]?.()
        return {
          kind: 'answered',
          status: 200,
          body: asked.operation.startsWith('peer.') ? value : { ok: true, value },
        }
      },
    })),
  ]
  return { machine, restore: () => mocks.forEach((spy) => spy.mockRestore()) }
}

const field = (name: string) =>
  document.querySelector<HTMLTextAreaElement>(`textarea[name="${name}"]`)

const type = (name: string, text: string) => {
  const written = field(name)!
  written.value = text
  written.dispatchEvent(new Event('input', { bubbles: true }))
}

const named = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('button, [role="radio"], label')].find(
    (element) => element.getAttribute('aria-label') === name || element.textContent?.trim() === name
  )

/** The pages read again when they come back on screen. */
async function readAgain(machine: { reads: number }) {
  const before = machine.reads
  document.dispatchEvent(new Event('visibilitychange'))
  await waitFor(() => machine.reads > before, 'the machine was not read again')
}

test('a message being written to a session survives a look at Changes and a read that fails', async () => {
  const { machine, restore } = reachableMachine(NODE)
  try {
    await open(() => <DevSessionPage workspaceId={NODE} deviceId={NODE} sessionId={NODE} />)
    await waitFor(() => field('remote-follow-up') !== null, 'the session did not open')
    type('remote-follow-up', 'Now run the tests')
    named('Changes')!.click()
    await waitFor(() => field('remote-follow-up') === null, 'Changes did not open')
    named('Chat')!.click()
    await waitFor(() => field('remote-follow-up') !== null, 'the conversation did not come back')
    expect(field('remote-follow-up')?.value).toBe('Now run the tests')
    machine.away = true
    await readAgain(machine)
    await waitFor(() => field('remote-follow-up') === null, 'the machine still answers')
    machine.away = false
    await readAgain(machine)
    await waitFor(() => field('remote-follow-up') !== null, 'the session did not come back')
    expect(field('remote-follow-up')?.value).toBe('Now run the tests')
  } finally {
    restore()
  }
})

test('a new session being written stays when its machine does not answer once', async () => {
  const { machine, restore } = reachableMachine('workspace-new')
  try {
    await open(() => <NewSessionPage />)
    await waitFor(() => field('new-session-prompt') !== null, 'the machine was not offered')
    type('new-session-prompt', 'Fix the tests')
    const written = field('new-session-prompt')
    for (const missing of ['away', 'unlisted'] as const) {
      machine[missing] = true
      await readAgain(machine)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(field('new-session-prompt')).toBe(written)
      machine[missing] = false
    }
  } finally {
    restore()
  }
})

test('the sessions stay listed when the list of machines cannot be read once', async () => {
  const { machine, restore } = reachableMachine('workspace-listed')
  const { loadRemoteDev } = await import('../src/lib/remote-dev')
  try {
    const titles = async () =>
      (await loadRemoteDev()).workspaces[0]!.machines.map((one) => [
        one.unavailable,
        ...one.sessions.map((session) => session.title),
      ])
    expect(await titles()).toEqual([[undefined, 'Fix the build']])
    machine.unlisted = true
    expect(await titles()).toEqual([['Studio cannot be reached', 'Fix the build']])
  } finally {
    restore()
  }
})

test('a list of terminals lost once does not read as a session whose terminal ended', async () => {
  const terminal = {
    id: 'terminal-1',
    runtimeSessionId: NODE,
    state: 'running',
    generation: 1,
    lastSeq: '9',
    agentStatus: { state: 'blocked', kind: 'permission' },
  }
  const { machine, restore } = reachableMachine('workspace-terminals', [terminal])
  const { loadRemoteDev } = await import('../src/lib/remote-dev')
  const read = async () => (await loadRemoteDev()).workspaces[0]!.machines[0]!
  try {
    // Before the first full read nothing is known: the machine did not answer.
    machine.unheard = 'dev.terminal.list'
    expect(await read()).toMatchObject({ sessions: [], unavailable: 'offline' })
    machine.unheard = ''
    const before = (await read()).sessions
    expect(before[0]).toMatchObject({ terminal: { id: 'terminal-1' }, need: 'permission' })
    for (const operation of ['dev.terminal.list', 'dev.worktree.list']) {
      machine.unheard = operation
      expect((await read()).sessions).toEqual(before)
    }
  } finally {
    restore()
  }
})

const approve = () =>
  [...document.querySelectorAll('button')].filter(
    (button) => button.textContent?.trim() === 'Approve'
  )

/** One turn per request: approval ids are only unique within their turn. */
const requestsFor = (prompts: Iterable<string>) => ({
  approvals: [...prompts].map((prompt) => ({
    workspaceId: 'wsp_1',
    workspaceName: 'Personal',
    channelId: 'chn_1',
    channelTitle: 'Release',
    dispatchId: `dispatch_${prompt}`,
    approvalId: 'ap1',
    prompt,
    effectDigest: `sha256:${prompt}`,
  })),
  workspaces: [
    { workspaceId: 'wsp_1', workspaceName: 'Personal', isPersonal: true, access: 'connected' },
  ],
})

test.each([['Approvals', () => <ApprovalsPage />]] as const)(
  'a decision under way on %s stays with its row when the list is read again',
  async (_name, page) => {
    const actual = { ...(await import('../src/lib/remote-approvals')) }
    const waiting = new Set(['One', 'Two'])
    const decisions: string[] = []
    const first = Promise.withResolvers<void>()
    let reads = 0
    void mock.module('../src/lib/remote-approvals', () => ({
      ...actual,
      loadRemoteApprovals: async () => {
        reads += 1
        return requestsFor(waiting)
      },
      decideRemoteApproval: ({ prompt }: { prompt: string }) => {
        decisions.push(prompt)
        return prompt === 'One' ? first.promise : new Promise<void>(() => undefined)
      },
    }))
    try {
      await open(page)
      await waitFor(() => approve().length === 2, 'the two requests were not listed')
      const [one, second] = approve()
      one!.click()
      second!.click()
      await waitFor(() => second!.disabled, 'the second decision did not start')
      waiting.delete('One')
      first.resolve()
      await waitFor(() => reads === 2 && approve().length === 1, 'the list was not read again')
      expect(approve()[0]!.disabled).toBe(true)
      approve()[0]!.click()
      expect(decisions).toEqual(['One', 'Two'])
    } finally {
      void mock.module('../src/lib/remote-approvals', () => actual)
    }
  }
)

test('a decided request takes no second decision while the list is read again', async () => {
  const actual = { ...(await import('../src/lib/remote-approvals')) }
  const again = Promise.withResolvers<void>()
  let reads = 0
  let decisions = 0
  void mock.module('../src/lib/remote-approvals', () => ({
    ...actual,
    loadRemoteApprovals: async () => {
      reads += 1
      if (reads > 1) await again.promise
      return requestsFor(['One'])
    },
    decideRemoteApproval: async () => {
      decisions += 1
    },
  }))
  try {
    await open(() => <ApprovalsPage />)
    await waitFor(() => approve().length === 1, 'the request was not listed')
    approve()[0]!.click()
    await waitFor(() => reads === 2, 'the list was not read again')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(approve()[0]!.disabled).toBe(true)
    approve()[0]!.click()
    expect(decisions).toBe(1)
    // One the machine still waits on can be decided again.
    again.resolve()
    await waitFor(() => !approve()[0]!.disabled, 'the request stayed closed')
  } finally {
    void mock.module('../src/lib/remote-approvals', () => actual)
  }
})

const refresh = () => document.dispatchEvent(new Event('visibilitychange'))
const approvalPrompt = () => document.body.textContent?.match(/Run npm test \(\d+\)/)?.[0]

test('leaving Chat during catch-up stops older pages but keeps session approvals live', async () => {
  const cursors: (string | undefined)[] = []
  const pending = Promise.withResolvers<void>()
  let newest = 1
  let offline = false
  const page = (seq: number): Awaited<ReturnType<typeof remoteReview.readRemoteHistory>> => ({
    runtimeSessionId: 'ses_1',
    generation: 1,
    beforeSequence: String(seq + 1),
    retainedFromSequence: '1',
    retainedThroughSequence: String(newest),
    historyStart: 'generation_start',
    items: [
      {
        schemaVersion: 1,
        eventId: `event-${seq}`,
        runtimeSessionId: 'ses_1',
        generation: 1,
        occurredAt: '2026-10-31T00:00:00Z',
        receivedAt: '2026-10-31T00:00:00Z',
        source: 'host',
        sourceEventId: `source-${seq}`,
        confidence: 'authoritative',
        classification: 'workspace_private',
        seq: String(seq),
        kind: 'turn.assistant_delta',
        payload: { messageId: 'msg_1', deltaIndex: seq - 1, text: 'Hello' },
      },
    ],
    ...(seq > 1 ? { nextCursor: String(seq) } : {}),
  })
  const stop = answering(async (_workspace, _machine, _session, cursor) => {
    cursors.push(cursor)
    if (cursors.length === 2) await pending.promise
    if (offline) throw new Error('offline')
    return page(cursor ? Number(cursor) - 1 : newest)
  })
  try {
    await open(() => (
      <DevSessionPage workspaceId={WORKSPACE} deviceId={MACHINE} sessionId="ses_1" />
    ))
    await waitFor(() => cursors.length === 1 && !!buttonNamed('Allow once'), 'session did not open')
    newest = 10
    refresh()
    await waitFor(() => cursors.length === 2, 'catch-up did not start')
    named('Terminal')!.click()
    await waitFor(() => !field('remote-follow-up'), 'Chat did not close')
    pending.resolve()
    const previous = approvalPrompt()
    refresh()
    await waitFor(
      () => !!approvalPrompt() && approvalPrompt() !== previous,
      'approval did not refresh'
    )
    expect(cursors).toEqual([undefined, undefined])
    offline = true
    named('Chat')!.click()
    await waitFor(() => cursors.length === 3, 'Chat did not refresh on return')
    await waitFor(
      () => !!document.body.textContent?.includes('No conversation to show'),
      'missing offline error'
    )
    offline = false
    refresh()
    await waitFor(
      () => cursors.length === 4 && !document.body.textContent?.includes('No conversation to show'),
      'did not recover'
    )
    newest = 20
    refresh()
    await waitFor(() => cursors.length === 10, 'active catch-up did not finish')
    // The small first page falls short, so the reading starts anew in full pages.
    expect(cursors.slice(4)).toEqual([undefined, undefined, '20', '19', '18', '17'])
  } finally {
    pending.resolve()
    stop()
  }
})
