import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { useAgentTasksSource } = await import('../../src/agent-tasks-source')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => dispose?.())
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('adding a task again after it was created but not queued does not make a second one', async () => {
  // Answers a repeated idempotency key with the task it made, as Adea and a machine both do.
  const byKey = new Map<string, Record<string, unknown>>()
  let queues = 0
  const client = {
    listTasks: async () => [...byKey.values()],
    listProjects: async () => [],
    createTask: async (
      _workspace: string,
      input: { title: string },
      command: { idempotencyKey: string }
    ) => {
      const task = byKey.get(command.idempotencyKey) ?? {
        id: `t${byKey.size + 1}`,
        title: input.title,
        lifecycleState: 'created',
        version: 1,
        conversation: {},
        dependencyIds: [],
      }
      byKey.set(command.idempotencyKey, task)
      return { task }
    },
    queueTask: async (_workspace: string, taskId: string) => {
      queues += 1
      if (queues === 1) throw new Error('offline')
      const [key, task] = [...byKey].find(([, entry]) => entry.id === taskId)!
      const queued = { ...task, lifecycleState: 'queued', version: 2 }
      byKey.set(key, queued)
      return { task: queued }
    },
  }
  let source!: ReturnType<typeof useAgentTasksSource>
  const Host = () => {
    source = useAgentTasksSource(client as never, () => 'w')
    return <i>{source.list()?.length}</i>
  }
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <Host />
      </QueryClientProvider>
    ),
    document.body
  )
  await until(() => source.state() === 'ready', 'the list')
  await expect(source.create!({ title: 'Water the plants' })).rejects.toThrow('offline')
  await source.create!({ title: 'Water the plants' })
  expect([...byKey.values()].map((task) => task.lifecycleState)).toEqual(['queued'])
  // Added on purpose once more, it is a task of its own.
  await source.create!({ title: 'Water the plants' })
  expect(byKey.size).toBe(2)
})
