// A send whose answer never came back may have been posted. Trying it again must repeat the same
// message, by its idempotency key, so the agent never runs twice for one message.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { publishMachineSelection } = await import('../../src/machine-selection')
const { useAgentTasksSource } = await import('../../src/agent-tasks-source')
const { VirtualSceneDispatch } = await import('../../src/virtual-scene-dispatch')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const open = async () => {
  ;[...document.querySelectorAll('button')]
    .find((button) => button.textContent === 'Message Octy')!
    .click()
  await settle()
}
const write = async (text: string) => {
  const field = document.querySelector('textarea')!
  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
  flush()
}
const submit = async () => {
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await settle()
}

type Body = Readonly<{ bodyText: string; idempotencyKey: string }>
/** Takes every message and loses the first answer. */
function lossyClient() {
  const bodies: Body[] = []
  return {
    bodies,
    client: {
      createMessage: async (_workspaceId: string, _channelId: string, body: Body) => {
        bodies.push(body)
        if (bodies.length === 1) throw new Error('The connection closed')
        return { message: { id: `m-${bodies.length}` } }
      },
    } as never,
  }
}

type Command = Readonly<{ idempotencyKey: string }>
function tasksSource(client: never) {
  let source!: ReturnType<typeof useAgentTasksSource>
  const Source = () => {
    source = useAgentTasksSource(
      client,
      () => 'ws-lost',
      () => false
    )
    return null
  }
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <Source />
      </QueryClientProvider>
    ),
    document.body
  )
  return source
}

test('Message Octy from a map area keeps its key after a lost answer, and a new message gets its own', async () => {
  const machine = {
    runtimeNodeId: 'node-1',
    deviceId: 'dev-1',
    name: 'Desk',
    manager: true,
    state: 'online',
    lastSeenAt: null,
  } as const
  publishMachineSelection('ws-lost', {
    machines: [machine],
    choice: { machine, reason: 'last_used' },
  })
  const { bodies, client } = lossyClient()
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <VirtualSceneDispatch
          client={client}
          workspaceId="ws-lost"
          lead={
            {
              id: 'a-octy',
              workspaceId: 'ws-lost',
              name: 'Octy',
              isWorkspaceLead: true,
              lifecycleState: 'active',
            } as never
          }
          leadChannel={
            {
              id: 'c-octy',
              workspaceId: 'ws-lost',
              kind: 'direct_agent',
              lifecycleState: 'active',
              agentId: 'a-octy',
            } as never
          }
          about={undefined}
          onSent={() => undefined}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await open()
  await write('Draft the notes')
  await submit()
  await submit()
  expect(bodies).toHaveLength(2)
  expect(bodies[1]!.idempotencyKey).toBe(bodies[0]!.idempotencyKey)

  // The same words after a send that was acknowledged are another message.
  await open()
  await write('Draft the notes')
  await submit()
  expect(bodies).toHaveLength(3)
  expect(bodies[2]!.idempotencyKey).not.toBe(bodies[0]!.idempotencyKey)
})

test('a task reply keeps its key after a lost answer, and a new reply gets its own', async () => {
  const { bodies, client } = lossyClient()
  const source = tasksSource(client)
  const task = { id: 't-1', conversation: { channelId: 'c-task' } } as unknown as TaskSummary
  await expect(source.reply!(task, 'Go ahead')).rejects.toThrow('The connection closed')
  await source.reply!(task, 'Go ahead')
  await source.reply!(task, 'Go ahead')
  expect(bodies).toHaveLength(3)
  expect(bodies[1]!.idempotencyKey).toBe(bodies[0]!.idempotencyKey)
  expect(bodies[2]!.idempotencyKey).not.toBe(bodies[0]!.idempotencyKey)
})

test('an agent task tried again after its answer was lost is made and queued once', async () => {
  const made = new Map<string, TaskSummary>()
  const queued: string[] = []
  let lose: 'create' | 'queue' | undefined = 'create'
  const client = {
    createTask: async (_workspaceId: string, _task: unknown, sent: Command) => {
      const task =
        made.get(sent.idempotencyKey) ??
        ({ id: `t-${made.size}`, lifecycleState: 'created', version: 1 } as never)
      made.set(sent.idempotencyKey, task)
      if (lose === 'create') throw new Error('The connection closed')
      return { task }
    },
    queueTask: async (_workspaceId: string, _taskId: string, sent: Command) => {
      queued.push(sent.idempotencyKey)
      if (lose === 'queue') throw new Error('The connection closed')
      return { task: { id: _taskId, version: 2 } }
    },
  } as never
  const source = tasksSource(client)
  const task = { title: 'Plan the trip' } as never
  await expect(source.create!(task)).rejects.toThrow('The connection closed')
  lose = 'queue'
  await expect(source.create!(task)).rejects.toThrow('The connection closed')
  lose = undefined
  await source.create!(task)
  expect(made.size).toBe(1)
  expect(new Set(queued).size).toBe(1)
  expect(queued[0]).not.toBe([...made.keys()][0]!)
})
