/**
 * The board's own state (its filter, a New task draft) belongs to one workspace, and its counts
 * agree with its lanes.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { TaskBoardSurface } = await import('../../src/task-board-surface')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const noop = async () => undefined
const until = async (ready: () => unknown) => {
  for (let wait = 0; wait < 400 && !ready(); wait += 1)
    await new Promise((resolve) => setTimeout(resolve, 5))
  expect(ready()).toBeTruthy()
}

function task(id: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    artifactRefs: [],
    conversation: {},
    createdAt: '2026-10-01T00:00:00.000Z',
    creator: { kind: 'user', userId: 'user-1' },
    dependencyIds: [],
    id,
    kind: 'feature',
    lifecycleState: 'created',
    priority: 'normal',
    title: `Task ${id}`,
    updatedAt: '2026-10-01T00:00:00.000Z',
    version: 1,
    workspaceId: 'workspace-1',
    ...overrides,
  } as TaskSummary
}

async function mountSurface(initial: readonly TaskSummary[]) {
  const [tasks, setTasks] = createSignal(initial)
  const [workspaceId, setWorkspaceId] = createSignal('workspace-1')
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <TaskBoardSurface
          agents={[]}
          busy={false}
          onArchive={noop}
          onAssign={noop}
          onCancel={noop}
          onComplete={noop}
          onCreate={async (input) => {
            setTasks((current) => [...current, task(input.title, input)])
          }}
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
          workspaceId={workspaceId()}
        />
      ),
      root
    )
  )
  const filter = () => root.querySelector<HTMLInputElement>('input[type="search"]')!
  await until(filter)
  const titles = () =>
    [...root.querySelectorAll('[data-slot="board-card-trigger"]')].map((node) => node.textContent)
  const type = (text: string) => {
    filter().value = text
    filter().dispatchEvent(new Event('input', { bubbles: true }))
  }
  return { filter, root, setTasks, setWorkspaceId, titles, type }
}

const createPanel = () => document.querySelector('[aria-label="Close new task"]')

test('a filter and a New task draft stay with the workspace they were made in', async () => {
  const board = await mountSurface([task('a'), task('b')])
  board.type('task a')
  await until(() => board.titles().length === 1)
  const newTask = [...board.root.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('New task')
  )!
  newTask.click()
  await until(createPanel)

  board.setTasks([task('c', { workspaceId: 'workspace-2' })])
  board.setWorkspaceId('workspace-2')
  await until(() => board.titles().join() === 'Task c')
  expect(board.filter().value).toBe('')
  await until(() => !createPanel())
})

test('a refetch in the same workspace keeps the filter', async () => {
  const board = await mountSurface([task('a'), task('b')])
  board.type('task a')
  await until(() => board.titles().length === 1)
  board.setTasks([task('a', { version: 2 }), task('b')])
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(board.filter().value).toBe('task a')
  expect(board.titles()).toEqual(['Task a'])
})

test('a task just archived leaves the count with its card', async () => {
  const board = await mountSurface([task('a'), task('b')])
  expect(board.root.querySelector('[aria-label="2 tasks"]')).not.toBeNull()
  const cards = [...board.root.querySelectorAll('[aria-roledescription="Draggable card"]')]
  expect(cards.map((card) => card.getAttribute('aria-label')).toSorted()).toEqual([
    'Task a',
    'Task b',
  ])
  board.setTasks([task('a', { lifecycleState: 'archived' }), task('b')])
  await until(() => board.titles().join() === 'Task b')
  expect(board.root.querySelector('[aria-label="1 task"]')).not.toBeNull()
  board.type('task')
  await until(() => board.root.querySelector('.conventional-kanban__filter-result'))
  expect(board.root.querySelector('.conventional-kanban__filter-result')!.textContent).toBe(
    '1 of 1'
  )
})

const press = (root: ParentNode, name: string) =>
  [...root.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === name)!
    .click()

test('a filter is cleared only when it would hide the task just made', async () => {
  const board = await mountSurface([task('a')])
  const create = async (title: string) => {
    press(board.root, 'New task')
    await until(createPanel)
    const panel = document.querySelector('[role="dialog"]')!
    const field = panel.querySelector('input')!
    field.value = title
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 5))
    press(panel, 'Create task')
    await until(() => !createPanel())
  }
  board.type('task')
  await create('Second task')
  expect(board.filter().value).toBe('task')
  expect(board.titles()).toEqual(['Task a', 'Second task'])

  await create('Third')
  expect(board.filter().value).toBe('')
  expect(board.titles()).toEqual(['Task a', 'Second task', 'Third'])
})
