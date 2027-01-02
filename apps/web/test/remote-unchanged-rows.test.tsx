// A list read again keeps the row of anything unchanged. What a row shows that is not in its data,
// its age and whether an answer is under way, still has to move.
import { afterAll, afterEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/approvals', width: 1600, height: 900 })

const relay = await import('../src/lib/remote-relay')
const { render } = await import('@solidjs/web')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const { ApprovalsPage } = await import('../src/components/remote/approvals-page')
const { RemoteShell } = await import('../src/components/remote/remote-shell')
const { useRemoteShell } = await import('../src/components/remote/shell/remote-shell-context')
const { remoteClient } = await import('../src/lib/remote-client')

const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)
const restores: (() => void)[] = []

afterEach(() => {
  for (const restore of restores.splice(0).toReversed()) restore()
  setSystemTime()
  document.body.innerHTML = ''
})

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

const approval = {
  seq: '1',
  kind: 'approval.requested',
  payload: {
    requestId: 'r1',
    prompt: 'Run the release script',
    effectDigest: `sha256:${'a'.repeat(64)}`,
    eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
  },
}

/** The shell with the Approvals page: one conversation, and one request its machine keeps listing. */
async function openShell(startedAt: number) {
  const client = remoteClient()
  const at = new Date(startedAt).toISOString()
  const answers: unknown[] = []
  let reads = 0
  const answer = (method: string, value: () => unknown) => {
    const spy = spyOn(client as never, method as never).mockImplementation((async () =>
      value()) as never)
    restores.push(() => spy.mockRestore())
  }
  const connect = spyOn(relay, 'connectRemoteWorkspace').mockImplementation(async () => 'connected')
  restores.push(() => connect.mockRestore())
  answer('listWorkspaces', () => [{ id: 'w1', name: 'Personal', isPersonal: true }])
  answer('listChannels', () => [
    {
      id: 'c1',
      title: 'Release',
      kind: 'group',
      lifecycleState: 'active',
      version: 1,
      createdAt: at,
      updatedAt: at,
    },
  ])
  answer('listAgents', () => [])
  answer('getReadState', () => ({ readState: [] }))
  answer('getChannelLeadTurns', () => ({
    leadTurns: [{ state: 'awaiting_input', intentId: 'i1', dispatchId: 'd1', messageId: 'm1' }],
  }))
  answer('getLeadTurnStatus', () => ({ leadTurn: { state: 'awaiting_input' } }))
  answer('getLeadTurnChildren', () => ({ children: [] }))
  answer('listWorkspaceMembers', () => ({ members: [] }))
  answer('answerLeadApproval', () => answers.push(1) && {})
  const events = spyOn(client, 'leadTurnEvents').mockImplementation(
    () =>
      ({
        events: async () => {
          reads += 1
          return { events: [approval], nextSeq: 1, complete: true }
        },
      }) as never
  )
  restores.push(() => events.mockRestore())

  let shell!: ReturnType<typeof useRemoteShell>
  const Probe = () => {
    shell = useRemoteShell()
    return null
  }
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/approvals',
    component: () => (
      <RemoteShell>
        <Probe />
        <ApprovalsPage />
      </RemoteShell>
    ),
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/approvals'] }),
  })
  await router.load()
  const host = document.createElement('div')
  document.body.append(host)
  restores.push(render(() => <RouterProvider router={router as never} />, host))
  return { shell: () => shell, answers, reads: () => reads }
}

async function until(check: () => unknown, what: string) {
  const deadline = performance.now() + 4_000
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const row = () =>
  [...document.querySelectorAll('a')].find((link) => link.textContent?.includes('Release'))
const approve = () =>
  [...document.querySelectorAll('button')].find((button) =>
    button.getAttribute('aria-label')?.startsWith('Approve')
  )

test("an unchanged conversation's age moves on while the list stays open", async () => {
  const startedAt = Date.now()
  const { shell } = await openShell(startedAt)
  await until(() => row()?.textContent?.includes('just now'), 'the conversation')
  setSystemTime(new Date(startedAt + 3 * 3_600_000))
  shell().refetchConversations()
  // The person comes back to the window: its clock had stopped while nobody used it.
  globalThis.dispatchEvent(new Event('pointerdown'))
  await until(() => row()?.textContent?.includes('3 hr. ago'), 'its new age')
  expect(row()!.textContent).not.toContain('just now')
}, 15_000)

test('a request still listed after its answer can be answered again', async () => {
  const { answers, reads } = await openShell(Date.now())
  await until(() => approve() && !approve()!.disabled, 'the request')
  const before = reads()
  approve()!.click()
  await until(() => answers.length === 1 && reads() > before, 'the read after the answer')
  await until(() => !approve()!.disabled, 'the request to take an answer again')
  approve()!.click()
  await until(() => answers.length === 2, 'the second answer')
  expect(answers).toHaveLength(2)
}, 15_000)
