import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/' })

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { createApiClient } = await import('@adea-ai/api-client')
const { WorkspacePersistenceProvider } = await import('../../src/use-workspace-persistence')
const { ConventionalWorkspaceShell } = await import('../../src/conventional-workspace-shell')
const { useWorkspaceController } = await import('../../src/use-workspace-controller')
const { promisesSettled, until } = await import('./until')

const now = '2026-12-25T00:00:00.000Z'
const workspace = { id: 'w1', name: 'Work', isPersonal: true, version: 1, scene: 'home' }
const task = {
  id: 't1',
  workspaceId: 'w1',
  title: 'Write the report',
  objective: '',
  kind: 'task',
  priority: 'normal',
  lifecycleState: 'created',
  conversation: {},
  dependencyIds: [],
  artifactIds: [],
  version: 1,
  createdAt: now,
  updatedAt: now,
}
let failing = false
let refusedReads = 0
/** The tasks Adea made, by the key each create came under. */
const madeTasks = new Map<string, unknown>()
let loseCreateAnswer = false
const madeAgents = new Map<string, unknown>()
const answer = async (url: string, init?: RequestInit) => {
  if (url.endsWith('/agents') && init?.method === 'POST') {
    // As the server does: a create without a key is always a new agent.
    const key = new Headers(init.headers).get('idempotency-key') ?? `none-${madeAgents.size}`
    const agent = madeAgents.get(key) ?? {
      ...JSON.parse(String(init.body)),
      id: `agent-${madeAgents.size}`,
      workspaceId: 'w1',
    }
    madeAgents.set(key, agent)
    if (loseCreateAnswer) throw new TypeError('Failed to fetch')
    return Response.json({ agent })
  }
  if (url.endsWith('/tasks') && init?.method === 'POST') {
    const key = new Headers(init.headers).get('idempotency-key')!
    const made = madeTasks.get(key) ?? {
      ...task,
      ...JSON.parse(String(init.body)),
      id: `made-${madeTasks.size}`,
    }
    madeTasks.set(key, made)
    if (loseCreateAnswer) throw new TypeError('Failed to fetch')
    return Response.json({ task: made })
  }
  if (failing) {
    refusedReads += 1
    return new Response('<html><h1>502 Bad Gateway</h1></html>', {
      status: 502,
      headers: { 'content-type': 'text/html' },
    })
  }
  if (url.endsWith('/bootstrap'))
    return Response.json({
      activeWorkspace: workspace,
      workspaces: [workspace],
      principal: { userId: 'u1', temporary: false },
    })
  if (url.endsWith('/tasks')) return Response.json([task])
  if (url.includes('/channels')) return Response.json({ channels: [], nextAfter: null })
  if (url.includes('/read-state')) return Response.json({ readState: [] })
  if (url.includes('/artifacts')) return Response.json({ artifacts: [] })
  return Response.json([])
}

const shows = (text: string) => document.body.textContent?.includes(text) ?? false
const title = () => document.querySelector<HTMLInputElement>('[role="dialog"] input')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  failing = false
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const connect = () =>
  createApiClient({
    fetchImpl: ((url: string, init: RequestInit) => answer(url, init)) as unknown as typeof fetch,
  })
const showBoard = async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const client = connect()
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <WorkspacePersistenceProvider owner={() => ({ kind: 'principal', id: 'u1' })}>
          <ConventionalWorkspaceShell taskBoardOnly services={{ client } as never} />
        </WorkspacePersistenceProvider>
      </QueryClientProvider>
    ),
    document.body
  )
  await until(() => shows('Write the report'), 'the board')
  return queryClient
}
const type = (field: HTMLInputElement, value: string) => {
  field.value = value
  field.dispatchEvent(new InputEvent('input', { bubbles: true }))
}
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === label)
const press = (label: string) => button(label)!.click()

test('an outage keeps the board, and the task panel being typed in, on screen', async () => {
  const queryClient = await showBoard()
  document.querySelector<HTMLElement>('[aria-haspopup="dialog"]')!.click()
  await until(() => title() !== null, 'the task panel')
  const input = title()!
  type(input, 'Write the report and send it')

  failing = true
  await queryClient.refetchQueries()
  await promisesSettled()
  expect(refusedReads).toBeGreaterThan(0)
  expect(queryClient.getQueryState(['workspaces', 'bootstrap'])?.status).toBe('error')
  expect(document.querySelector('[aria-haspopup="dialog"]')?.textContent).toContain(
    'Write the report'
  )
  // The same field, not a rebuilt one: what was typed is still in it.
  expect(title()).toBe(input)
  expect(input.value).toBe('Write the report and send it')
})

test('creating a task again after its answer was lost makes one task', async () => {
  await showBoard()
  press('New task')
  await until(() => title() !== null, 'the task panel')
  type(title()!, 'Book the room')
  await promisesSettled()
  loseCreateAnswer = true
  press('Create task')
  await until(() => madeTasks.size === 1 && !button('Create task')!.disabled, 'the failure')
  loseCreateAnswer = false
  press('Create task')
  await until(() => title() === null, 'the panel to close')
  expect(madeTasks.size).toBe(1)
})

test('creating an agent again after its answer was lost makes one agent', async () => {
  let controller!: ReturnType<typeof useWorkspaceController>
  const Controller = () => {
    controller = useWorkspaceController(connect())
    return null
  }
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <WorkspacePersistenceProvider owner={() => ({ kind: 'principal', id: 'u1' })}>
          <Controller />
        </WorkspacePersistenceProvider>
      </QueryClientProvider>
    ),
    document.body
  )
  await until(() => controller.workspaceId !== undefined, 'the workspace')
  // The panel sends an unchanged agent under the key it had the first time.
  const agent = {
    idempotencyKey: 'agent-1',
    name: 'Ada',
    profileId: 'engineer',
    profileVersion: '1',
  }
  loseCreateAnswer = true
  await expect(controller.createAgent(agent)).rejects.toThrow()
  loseCreateAnswer = false
  await controller.createAgent(agent)
  expect(madeAgents.size).toBe(1)
})
