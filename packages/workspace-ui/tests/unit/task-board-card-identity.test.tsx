/**
 * A saved edit or a refetch hands the board a new object for the same task. The card it already
 * drew must update in place: rebuilding it drops focus, so closing a sheet after Save would leave
 * the person on the page instead of the card they opened.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { createSignal } = await import('solid-js')
const { TaskBoard } = await import('../../src/task-board')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const noop = async () => undefined

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    artifactRefs: [],
    conversation: {},
    createdAt: '2026-10-01T00:00:00.000Z',
    creator: { kind: 'user', userId: 'user-1' },
    dependencyIds: [],
    id: 'task-1',
    kind: 'task',
    lifecycleState: 'created',
    priority: 'medium',
    title: 'Draft the launch note',
    updatedAt: '2026-10-01T00:00:00.000Z',
    version: 1,
    workspaceId: 'workspace-1',
    ...overrides,
  } as TaskSummary
}

test('a new object for the same task updates its card in place and keeps its focus', async () => {
  const [tasks, setTasks] = createSignal<readonly TaskSummary[]>([task()])
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <TaskBoard
          agents={[]}
          busy={false}
          onArchive={noop}
          onAssign={noop}
          onCancel={noop}
          onComplete={noop}
          onCreate={noop}
          onDependencies={noop}
          onMoveProject={noop}
          onOpenConversation={() => undefined}
          onQueue={noop}
          onReview={noop}
          onSelect={() => undefined}
          onStart={noop}
          onUpdate={noop}
          projects={[]}
          selectedTaskId={null}
          tasks={tasks()}
        />
      ),
      root
    )
  )
  await settle()
  const trigger = root.querySelector<HTMLButtonElement>('[data-slot="board-card-trigger"]')!
  expect(trigger.textContent).toBe('Draft the launch note')
  trigger.focus()

  setTasks([task({ title: 'Publish the launch note', version: 2 })])
  await settle()

  const after = root.querySelector<HTMLButtonElement>('[data-slot="board-card-trigger"]')!
  expect(after.textContent).toBe('Publish the launch note')
  expect(after).toBe(trigger)
  expect(document.activeElement).toBe(trigger)
})
