// What the person typed for another machine's session, while the relay is slow or drops.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type { FollowUpQueueSnapshot } from '@adea-ai/types/dev-runtime-follow-ups'
import { toast } from '@adea-ai/ui/components/ui/toast'

import type { RemoteDevMachine, RemoteDevSession } from '../src/lib/remote-dev'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const remoteDev = await import('../src/lib/remote-dev')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const remoteReview = await import('../src/lib/remote-dev-review')
const { DevChat } = await import('../src/components/remote/dev-chat')
const { createRemoteDraft } = await import('../src/lib/remote-draft')
const { NewSessionPage } = await import('../src/components/remote/machines/new-session-page')
const { RemoteShell } = await import('../src/components/remote/remote-shell')

const showToast = spyOn(toast, 'show').mockImplementation(() => 1)
const dismissToast = spyOn(toast, 'dismiss').mockImplementation(() => undefined)
// The shell's own reads have no server here.
const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)
let dispose: (() => void) | undefined
const restores: (() => void)[] = []

afterEach(() => {
  dispose?.()
  dispose = undefined
  for (const restore of restores.splice(0)) restore()
  document.body.innerHTML = ''
})

afterAll(async () => {
  showToast.mockRestore()
  dismissToast.mockRestore()
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const snapshot = (version: number): FollowUpQueueSnapshot =>
  ({
    runtimeSessionId: 's1',
    generation: 1,
    version,
    delivery: 'busy',
    items: [],
  }) as unknown as FollowUpQueueSnapshot

let sessions = 0

async function waitFor<T>(read: () => T | null | undefined | false, message: string): Promise<T> {
  const deadline = Date.now() + 3000
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

let history: readonly RuntimeEvent[] = []
afterEach(() => (history = []))

async function typeInto(field: HTMLTextAreaElement, text: string) {
  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
}

const followUpField = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[name="remote-follow-up"]')
const promptField = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[name="new-session-prompt"]')

function readsQueue() {
  const historyRead = spyOn(remoteReview, 'readRemoteHistory').mockImplementation(async () => ({
    items: history,
  }))
  restores.push(() => historyRead.mockRestore())
  const read = spyOn(remoteDev, 'readRemoteFollowUps').mockImplementation(async () => snapshot(1))
  restores.push(() => read.mockRestore())
}

async function mount(id = `session-${++sessions}`) {
  readsQueue()
  const host = document.createElement('div')
  document.body.append(host)
  // The session's page holds the draft, so the conversation can leave the screen and come back.
  dispose = render(() => {
    const [draft, setDraft] = createRemoteDraft(() => id)
    return (
      <DevChat
        workspaceId="w1"
        machine={{ machineId: 'm1', name: 'Studio' }}
        session={{ id, generation: 1 } as RemoteDevSession}
        canControl
        draft={draft()}
        onDraft={setDraft}
        onOpenTerminal={() => undefined}
        onAnswered={() => undefined}
      />
    )
  }, host)
  await settle()
  const field = await waitFor(followUpField, 'the message field did not show')
  const type = (text: string) => typeInto(field, text)
  const send = async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]')!.click()
    await settle()
  }
  return { field, type, send }
}

const asked = (kind: RuntimeEvent['kind'], payload: unknown): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `e-${kind}`,
    runtimeSessionId: 'session-asked',
    harnessRunId: 'run-1',
    generation: 3,
    seq: '1',
    occurredAt: '2026-12-29T10:00:00.000Z',
    receivedAt: '2026-12-29T10:00:00.000Z',
    source: 'host',
    sourceEventId: kind,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind,
    payload,
  }) as RuntimeEvent

test('an approval in the conversation is answered there, and a refusal is said', async () => {
  const digest = `sha256:${'a'.repeat(64)}`
  history = [
    asked('approval.requested', {
      schemaVersion: 1,
      requestId: 'per_1',
      prompt: 'Run npm test',
      effectDigest: digest,
      eligibility: { eligible: true, command: 'dev.harness.approval-answer' },
    }),
  ]
  const told: unknown[] = []
  const answer = spyOn(remoteDev, 'answerRemoteApproval').mockImplementation(
    async (_workspace, _machine, session, approval, decision) => {
      told.push([session.id, approval, decision])
      throw new remoteDev.RemoteDevError('late', { code: 'already_completed' })
    }
  )
  restores.push(() => answer.mockRestore())
  await mount('session-asked')
  const approve = await waitFor(
    () =>
      [...document.querySelectorAll('button')].find((each) => each.textContent === 'Approve') as
        | HTMLButtonElement
        | undefined,
    'the approval did not show'
  )
  expect(approve.disabled).toBe(false)
  approve.click()
  await settle()
  expect(told).toEqual([
    [
      'session-asked',
      {
        harnessRunId: 'run-1',
        requestId: 'per_1',
        generation: 3,
        prompt: 'Run npm test',
        effectDigest: digest,
        requestedAt: '2026-12-29T10:00:00.000Z',
      },
      'approved',
    ],
  ])
})

test('a message typed while the last one is on its way is kept', async () => {
  const sent: string[] = []
  const answered = Promise.withResolvers<FollowUpQueueSnapshot>()
  const queue = spyOn(remoteDev, 'queueRemoteFollowUp').mockImplementation(
    (_workspace, _machine, _session, _version, text) => {
      sent.push(text)
      return answered.promise
    }
  )
  restores.push(() => queue.mockRestore())
  const { field, type, send } = await mount()
  await type('run the tests')
  await send()
  await type('then open the report')
  answered.resolve(snapshot(2))
  await settle()
  expect(sent).toEqual(['run the tests'])
  expect(field.value).toBe('then open the report')
})

test('a message that did not go stays written, and one that went is cleared', async () => {
  let refuse = true
  const queue = spyOn(remoteDev, 'queueRemoteFollowUp').mockImplementation(async () => {
    if (refuse) throw new remoteDev.RemoteDevError('Studio is offline.', { code: 'offline' })
    return snapshot(2)
  })
  restores.push(() => queue.mockRestore())
  const { field, type, send } = await mount()
  await type('run the tests')
  await send()
  expect(field.value).toBe('run the tests')
  refuse = false
  await send()
  expect(field.value).toBe('')
})

test('a message being written waits while the machine drops off or another view is open', async () => {
  const first = await mount('kept')
  await first.type('then open the report')
  dispose?.()
  document.body.innerHTML = ''
  const again = await mount('kept')
  expect(again.field.value).toBe('then open the report')
  dispose?.()
  document.body.innerHTML = ''
  expect((await mount('other')).field.value).toBe('')
})

test('a new session being written survives its machine not answering one read', async () => {
  let machine: Partial<RemoteDevMachine> = {}
  let reads = 0
  const load = spyOn(remoteDev, 'loadRemoteDev').mockImplementation(async () => {
    reads++
    return {
      workspaces: [
        {
          workspaceId: 'w1',
          workspaceName: 'Personal',
          isPersonal: true,
          access: 'connected',
          machines: [
            {
              machineId: 'm1',
              name: 'Studio',
              state: 'online',
              access: 'full',
              sessions: [],
              ...machine,
            },
          ],
        },
      ],
    }
  })
  const agents = spyOn(remoteDev, 'readRemoteAgents').mockImplementation(async () => [])
  const checkouts = spyOn(remoteDev, 'readRemoteCheckouts').mockImplementation(async () => [
    { worktreeId: 'wt1', projectId: 'p1', repoId: 'r1', label: 'app' },
    { worktreeId: 'wt2', projectId: 'p2', repoId: 'r2', label: 'site' },
  ])
  restores.push(() => [load, agents, checkouts].forEach((spy) => spy.mockRestore()))
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/new',
    component: () => (
      <RemoteShell>
        <NewSessionPage />
      </RemoteShell>
    ),
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/new'] }),
  })
  await router.load()
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <RouterProvider router={router as never} />, host)
  const field = await waitFor(promptField, 'the prompt field did not show')
  await typeInto(field, 'write the release notes')
  // The page reads its machines again when it is looked at again.
  const refresh = async (next: Partial<RemoteDevMachine>) => {
    machine = next
    const before = reads
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => reads > before, 'the page did not read again')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  await refresh({ unavailable: 'Studio cannot be reached' })
  expect(promptField()).toBe(field)
  expect(field.value).toBe('write the release notes')
  await refresh({ access: 'view' })
  expect(promptField()).toBeNull()
  await refresh({})
  expect(promptField()?.value).toBe('write the release notes')
})
