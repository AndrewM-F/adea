import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import type { JSX } from '@solidjs/web'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createSignal } from 'solid-js'

GlobalRegistrator.register({ url: 'http://localhost/approvals' })

// The shell's other reads have no server here.
const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)

const approval = (id: string, prompt: string) => ({
  approvalId: id,
  dispatchId: 'd1',
  effectDigest: 'e',
  workspaceId: 'w1',
  workspaceName: 'Home',
  channelTitle: 'Release',
  prompt,
})
const queued = (id: string, text: string) => ({ id, text, state: 'queued' })
let approvals = [approval('a1', 'Run npm test'), approval('a2', 'Push the branch')]
let queue = [queued('m1', 'First thing'), queued('m2', 'Second thing')]

let reads = 0
type Prompt = Readonly<{ requestId: string; prompt: string }>
const prompt = (requestId: string, words: string) => ({
  harnessRunId: 'h',
  requestId,
  generation: 1,
  prompt: words,
  effectDigest: 'e',
  requestedAt: '2026-12-25T00:00:00Z',
})
let prompts = [prompt('p1', 'Run make'), prompt('p2', 'Delete dist')]
const machine = () => ({
  machineId: '11111111-1111-4111-8111-111111111111',
  name: 'Studio',
  state: 'online',
  access: 'full',
  sessions: [
    {
      id: 's',
      title: 'Fix it',
      generation: 1,
      lifecycle: 'active',
      working: true,
      ...(prompts.length > 0 ? { need: 'permission' } : {}),
    },
  ],
})
const snapshot = () => ({
  version: 1,
  delivery: 'busy',
  items: queue.map((item) => ({ ...item })),
})
const dev = await import('../src/lib/remote-dev')
void mock.module('../src/lib/remote-dev', () => ({
  ...dev,
  readRemoteFollowUps: async () => {
    reads += 1
    return snapshot()
  },
  loadRemoteDevMachine: async () => ({ access: 'connected', machine: machine() }),
  readRemoteApprovals: async () => {
    reads += 1
    return prompts.map((each) => ({ ...each }))
  },
  answerRemoteApproval: async (...args: readonly unknown[]) => {
    prompts = prompts.filter(({ requestId }) => requestId !== (args[3] as Prompt).requestId)
  },
  queueRemoteFollowUp: async (...args: readonly unknown[]) => {
    queue = [...queue, { id: 'added', text: String(args[4]), state: 'queued' }]
    return snapshot()
  },
  removeRemoteFollowUp: async (...args: readonly unknown[]) => {
    queue = queue.filter(({ id }) => id !== args[4])
    return snapshot()
  },
}))
const review = await import('../src/lib/remote-dev-review')
void mock.module('../src/lib/remote-dev-review', () => ({
  ...review,
  readRemoteHistory: async () => ({ items: [] }),
  readRemoteReview: async () => null,
  readRemoteFileDiff: async () => [],
  readRemoteChanges: async () => ({
    branch: 'main',
    status: {},
    additions: 0,
    deletions: 0,
    files: ['a.ts', 'b.ts', 'c.ts'].map((path) => ({ path, entry: {}, kind: 'modified' })),
  }),
}))
const remote = await import('../src/lib/remote-approvals')
void mock.module('../src/lib/remote-approvals', () => ({
  ...remote,
  loadRemoteApprovals: async () => ({
    approvals: approvals.map((each) => ({ ...each })),
    workspaces: [{ workspaceId: 'w1', workspaceName: 'Home', access: 'connected' }],
  }),
  decideRemoteApproval: async ({ approvalId }: { approvalId: string }) => {
    approvals = approvals.filter((each) => each.approvalId !== approvalId)
  },
}))

const task = (id: string) => ({
  id,
  title: `Task ${id}`,
  status: 'working',
  priority: 'normal',
  updatedAt: '2026-12-25T00:00:00Z',
  createdAt: '2026-12-25T00:00:00Z',
  task: { id, workspaceId: 'w1', title: `Task ${id}`, artifactRefs: [], conversation: {} },
})
let tasksShown: ReturnType<typeof task>[] = []
const tasks = await import('../src/lib/remote-tasks')
void mock.module('../src/lib/remote-tasks', () => ({
  ...tasks,
  useRemoteTasks: () => ({
    state: () => ({
      loading: false,
      data: {
        items: tasksShown,
        failed: [],
        workspaces: [{ id: 'w1', name: 'Home', agents: [], projects: [] }],
      },
    }),
    refresh: async () => {},
  }),
}))

const { render } = await import('@solidjs/web')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } =
  await import('@tanstack/solid-router')
const { FOLLOW_UP_TEXT_MAX_BYTES } = await import('@adea-ai/types/dev-runtime-follow-ups')
const { RemoteShell } = await import('../src/components/remote/remote-shell')
const { ApprovalsPage } = await import('../src/components/remote/approvals-page')
const { DevSessionPage } = await import('../src/components/remote/dev-session-page')
const { TasksPage } = await import('../src/components/remote/tasks/tasks-page')
const { SettingsPage } = await import('../src/components/remote/settings-page')
const { SecurityPage } = await import('../src/components/remote/settings/security-page')
const { HomePage } = await import('../src/components/remote/home-page')
const { UnsentMessages } = await import('../src/components/remote/offline/unsent-messages')
const { DevChanges } = await import('../src/components/remote/dev-changes')
const { DevChat } = await import('../src/components/remote/dev-chat')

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

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((one) => one.getAttribute('aria-label') === name)
const named = (name: string) =>
  [...document.querySelectorAll('button')].find((one) => one.textContent?.trim() === name)
const link = () => document.querySelector<HTMLElement>('a[href="/settings/security"]')
const notice = () => document.querySelector('main [role="alert"]')
const row = () => document.querySelector<HTMLElement>('[data-task-row="t2"]')
const files = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
const unsent = (bodyText: string) => ({ submission: { bodyText } }) as never
async function until(read: () => boolean, message: string) {
  const deadline = Date.now() + 3000
  while (!read()) {
    if (Date.now() > deadline)
      throw new Error(`${message}: ${document.body.textContent?.slice(0, 300)}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** One Octy page in its shell, and any others it leads to. */
async function open(
  path: string,
  page: () => JSX.Element,
  others: Readonly<Record<string, () => JSX.Element>> = {},
  at = path
) {
  const root = createRootRoute()
  const shell = createRoute({
    getParentRoute: () => root,
    id: 'shell',
    component: () => (
      <RemoteShell>
        <Outlet />
      </RemoteShell>
    ),
  })
  const routes = Object.entries({ [path]: page, ...others }).map(([to, component]) =>
    createRoute({ getParentRoute: () => shell, path: to, component })
  )
  const router = createRouter({
    routeTree: root.addChildren([shell.addChildren(routes)]),
    history: createMemoryHistory({ initialEntries: [at] }),
  })
  await router.load()
  dispose = render(() => <RouterProvider router={router as never} />, document.body)
}

test('each approval names what it is for, and deciding one leads to the next', async () => {
  await open('/approvals', () => <ApprovalsPage />)
  await until(() => !!button('Approve: Run npm test'), 'the approvals')
  button('Approve: Run npm test')!.focus()
  button('Approve: Run npm test')!.click()
  await until(() => !button('Approve: Run npm test'), 'the decision')
  await until(() => document.activeElement === button('Deny: Push the branch'), 'the focus')
  button('Deny: Push the branch')!.click()
  await until(() => !button('Deny: Push the branch'), 'the last decision')
  expect(document.activeElement).not.toBe(document.body)
})

test('a queued message names itself, keeps the keyboard, and a long one says why', async () => {
  const [draft, setDraft] = createSignal('')
  dispose = render(
    () => (
      <DevChat
        workspaceId="w1"
        machine={{ machineId: 'm', name: 'Studio' }}
        session={{ id: 's', generation: 1, working: true } as never}
        canControl
        draft={draft()}
        onDraft={setDraft}
        onOpenTerminal={() => {}}
        onAnswered={() => undefined}
      />
    ),
    document.body
  )
  await until(() => !!button('Remove queued message: Second thing'), 'the queue')
  button('Remove queued message: First thing')!.focus()
  button('Remove queued message: First thing')!.click()
  await until(() => !button('Remove queued message: First thing'), 'the removal')
  const left = button('Remove queued message: Second thing')!
  await until(() => document.activeElement === left, 'the focus')
  // The queue is read again and again; that is no reason to lose the button.
  const before = reads
  document.dispatchEvent(new Event('visibilitychange'))
  await until(() => reads > before, 'another read')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(document.activeElement).toBe(left)

  const field = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!
  field.value = 'x'.repeat(FOLLOW_UP_TEXT_MAX_BYTES + 1)
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => field.getAttribute('aria-invalid') === 'true', 'the limit')
  expect(document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
    'That message is too long to send at once.'
  )

  // Sent by keyboard, the button goes off with the empty field, and the keyboard stays in it.
  field.value = 'Third thing'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  const send = button('Queue message')!
  await until(() => !send.disabled, 'the button')
  send.focus()
  const matches = send.matches.bind(send)
  send.matches = (selector: string) => selector === ':focus-visible' || matches(selector)
  send.click()
  await until(() => !!button('Remove queued message: Third thing'), 'the message')
  await until(() => document.activeElement === field, 'the focus')
})

test('a permission prompt keeps the keyboard while the session is read again', async () => {
  await open('/machines', () => (
    <DevSessionPage
      workspaceId={machine().machineId}
      deviceId={machine().machineId}
      sessionId="s"
    />
  ))
  await until(() => !!button('Allow once: Run make'), 'the prompts')
  // The state is said when it changes, whatever the person is doing on the page.
  expect([...document.querySelectorAll('[role=status]')].map((each) => each.textContent)).toContain(
    'Needs permission'
  )
  const allow = button('Allow once: Run make')!
  allow.focus()
  const before = reads
  document.dispatchEvent(new Event('visibilitychange'))
  await until(() => reads > before, 'another read')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(document.activeElement).toBe(allow)
  allow.click()
  await until(() => !button('Allow once: Run make'), 'the answer')
  await until(() => document.activeElement === button('Deny: Delete dist'), 'the focus')
})

test('closing the task search leads back to its button', async () => {
  await open('/tasks', () => <TasksPage />)
  await until(() => !!button('Search tasks'), 'the tasks')
  button('Search tasks')!.click()
  await until(() => !!button('Close search'), 'the search')
  button('Close search')!.focus()
  button('Close search')!.click()
  await until(() => !button('Close search'), 'the close')
  await until(() => document.activeElement === button('Search tasks'), 'the focus')
})

test('a page opened from a link gives the keyboard its name', async () => {
  await open('/settings', () => <SettingsPage />, { '/settings/security': () => <SecurityPage /> })
  await until(() => !!link(), 'the settings')
  link()!.focus()
  link()!.click()
  await until(() => !link(), 'the page')
  await until(() => document.activeElement === document.querySelector('h1'), 'the focus')
  expect(document.activeElement?.textContent).toBe('Security and privacy')
})

test('a control that a page takes away leaves the keyboard in the page', async () => {
  await open('/home', () => <HomePage />)
  await until(() => !!named('Customize'), 'Home')
  named('Customize')!.focus()
  named('Customize')!.click()
  await until(() => !!named('Done'), 'the widgets')
  await until(() => !!document.activeElement?.closest('main'), 'the focus')
})

test('each unsent message names what its button edits', () => {
  dispose = render(
    () => <UnsentMessages messages={[unsent('One'), unsent('Two')]} onEdit={() => {}} />,
    document.body
  )
  expect(button('Edit unsent message: One')).toBeDefined()
  expect(button('Edit unsent message: Two')).toBeDefined()
})

test('closing a task leads back to its row', async () => {
  tasksShown = [task('t1'), task('t2')]
  await open('/tasks/{-$workspaceId}/{-$taskId}', () => <TasksPage />, {}, '/tasks')
  await until(() => !!row(), 'the list')
  row()!.focus()
  row()!.click()
  await until(() => !!button('All tasks'), 'the task')
  button('All tasks')!.focus()
  button('All tasks')!.click()
  await until(() => !button('All tasks'), 'the list again')
  await until(() => document.activeElement === row(), 'the focus')
})

test('on a phone a changed file takes the keyboard, and closing it gives it back', async () => {
  window.happyDOM.setViewport({ width: 390 })
  dispose = render(
    () => (
      <DevChanges
        workspaceId="w1"
        machine={{ machineId: 'm', name: 'Studio' }}
        session={{ id: 's', generation: 1 } as never}
        canControl
      />
    ),
    document.body
  )
  await until(() => files().length === 3, 'the files')
  files()[1]!.focus()
  files()[1]!.click()
  await until(() => document.activeElement === button('All files'), 'the file')
  button('All files')!.click()
  await until(() => document.activeElement === files()[1], 'the list')
  files()[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  await until(() => document.activeElement === files()[2], 'the next file')
  // An arrow only moves: the list is still there to look through.
  expect(button('All files')).toBeUndefined()
})

test('a Roam conversation that cannot open here says so, and shows the code to compare', async () => {
  const { remoteRoam } = await import('../src/lib/remote-roam')
  let now: Awaited<ReturnType<typeof remoteRoam.standing>> = { state: 'offline', name: 'Studio' }
  const standing = spyOn(remoteRoam, 'standing').mockImplementation(async () => now)
  const { RoamConversationPage } =
    await import('../src/components/remote/roam/roam-conversation-page')
  await open('/roam', () => (
    <RoamConversationPage workspaceId="w1" at={{ machineId: 'm', session: 's' }} />
  ))
  await until(() => !!notice()?.textContent?.includes('Studio is offline'), 'the offline machine')
  now = { state: 'asking', name: 'Studio', code: 'ABCD-1234' }
  notice()!.querySelector('button')!.click()
  await until(() => !!document.body.textContent?.includes('ABCD-1234'), 'the code')
  // A label on plain text would be read in place of the code.
  const code = [...document.querySelectorAll('p')].find((one) =>
    one.textContent?.includes('ABCD-1234')
  )!
  expect(code.textContent).toBe('This device’s code: ABCD-1234')
  expect(code.hasAttribute('aria-label')).toBe(false)
  standing.mockRestore()
})
