/**
 * Two boards can be mounted at once: the one inside Agent view and Kanban. Only the one showing
 * draws the task panel, and one that is left closes its own panel without closing the other's.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { TaskBoard } = await import('../../src/task-board')
const { ViewActiveProvider } = await import('../../src/view-active')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const noop = async () => undefined
const task = {
  artifactRefs: [],
  conversation: {},
  createdAt: '2026-12-01T00:00:00.000Z',
  dependencyIds: [],
  id: 'task-1',
  kind: 'feature',
  lifecycleState: 'created',
  objective: 'Ship it',
  priority: 'normal',
  title: 'Plan the launch',
  updatedAt: '2026-12-01T00:00:00.000Z',
  version: 1,
  workspaceId: 'workspace-1',
} as unknown as Parameters<typeof TaskBoard>[0]['tasks'][number]

async function settle() {
  for (let i = 0; i < 10; i++) {
    flush()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function mountBoards() {
  const [kanban, setKanban] = createSignal(false)
  const [selected, setSelected] = createSignal<string | null>(null)
  const root = document.createElement('div')
  document.body.append(root)
  const board = (handsOver?: () => boolean) => (
    <TaskBoard
      agents={[]}
      busy={false}
      handsOver={handsOver}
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
      onSelect={setSelected}
      onStart={noop}
      onUpdate={noop}
      projects={[]}
      selectedTaskId={selected()}
      tasks={[task]}
    />
  )
  mounted.push(
    render(
      () => (
        <>
          <ViewActiveProvider value={() => !kanban()}>{board(kanban)}</ViewActiveProvider>
          <ViewActiveProvider value={kanban}>{board()}</ViewActiveProvider>
        </>
      ),
      root
    )
  )
  return { root, selected, setKanban, setSelected }
}

const dialogs = () => document.querySelectorAll('[role="dialog"]').length

test('a task selected for Kanban stays open when the board in Agent view is left', async () => {
  const { selected, setKanban, setSelected } = mountBoards()
  await settle()
  setSelected('task-1')
  setKanban(true)
  await settle()
  expect(selected()).toBe('task-1')
  expect(dialogs()).toBe(1)
  // Leaving Kanban closes the panel it showed.
  setKanban(false)
  await settle()
  expect(selected()).toBeNull()
  expect(dialogs()).toBe(0)
})

test('a panel opened from a card closes with its own board', async () => {
  const { root, selected, setKanban } = mountBoards()
  await settle()
  root.querySelector<HTMLButtonElement>('[data-slot="board-card-trigger"]')!.click()
  await settle()
  expect(selected()).toBe('task-1')
  setKanban(true)
  await settle()
  expect(selected()).toBeNull()
  expect(dialogs()).toBe(0)
})
