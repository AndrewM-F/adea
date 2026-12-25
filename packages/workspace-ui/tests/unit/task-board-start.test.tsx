/**
 * Start on a card, and what becomes of the card (its focus, its place) when it changes lane.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { TaskBoard } = await import('../../src/task-board')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))
const noop = async () => undefined
const closeButton = () => document.querySelector<HTMLElement>('[aria-label="Close task"]')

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

function mountBoard(
  initial: readonly TaskSummary[],
  busy = false,
  writes: Partial<Parameters<typeof TaskBoard>[0]> = {}
) {
  const [tasks, setTasks] = createSignal(initial)
  const [selected, setSelected] = createSignal<string | null>(null)
  const started: string[] = []
  const move = (id: string, lifecycleState: TaskSummary['lifecycleState']) =>
    setTasks((current) =>
      current.map((entry) => (entry.id === id ? { ...entry, lifecycleState } : entry))
    )
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <TaskBoard
          agents={[]}
          busy={busy}
          onArchive={noop}
          onAssign={noop}
          onCancel={noop}
          onComplete={noop}
          onCreate={noop}
          onDependencies={noop}
          onMoveProject={noop}
          onOpenConversation={() => undefined}
          onQueue={async ({ id }) => {
            started.push(id)
            move(id, 'queued')
          }}
          onReview={noop}
          onSelect={setSelected}
          onStart={noop}
          onUpdate={noop}
          projects={[]}
          selectedTaskId={selected()}
          tasks={tasks()}
          {...writes}
        />
      ),
      root
    )
  )
  const card = (id: string) => root.querySelector(`[data-task-card="${id}"]`)?.closest('article')
  const start = (id: string) =>
    [...(card(id)?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent?.trim() === 'Start'
    )
  const lane = (id: string) => card(id)?.closest('section[aria-label]')?.getAttribute('aria-label')
  return { card, lane, move, setSelected, setTasks, start, started }
}

test('Start works on a card while another task is being written', async () => {
  const board = mountBoard([task('a'), task('b')], true)
  await settle()
  board.start('b')!.click()
  await settle()
  expect(board.started).toEqual(['b'])
})

test('each card’s Start is named with its task', async () => {
  const board = mountBoard([task('a'), task('b')])
  await settle()
  expect(['a', 'b'].map((id) => board.start(id)?.getAttribute('aria-label'))).toEqual([
    'Start Task a',
    'Start Task b',
  ])
})

test('the board adds no second landmark named as the page around it', async () => {
  mountBoard([task('a')])
  await settle()
  const heading = document.querySelector('h1')!
  expect(heading.textContent).toBe('Kanban')
  expect(heading.closest('section, main, [role="region"]')).toBeNull()
})

test('the filter’s result is said by a region that was there before it', async () => {
  mountBoard([task('a'), task('b')])
  await settle()
  const result = document.querySelector('[data-board-filter-result][role="status"]')!
  expect(result.textContent).toBe('')

  const search = document.querySelector<HTMLInputElement>('[aria-label="Filter tasks"]')!
  search.value = 'Task b'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(result.isConnected).toBe(true)
  expect(result.textContent).toBe('1 of 2 tasks')
})

test('the second click of a double-click does not start the card that moved up', async () => {
  const board = mountBoard([task('a'), task('b')])
  await settle()
  board.start('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  await settle()
  board.start('b')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
  await settle()
  expect(board.started).toEqual(['a'])
})

test('focus follows a started card to its new lane', async () => {
  const board = mountBoard([task('a'), task('b')])
  await settle()
  board.start('a')!.focus()
  board.start('a')!.click()
  await settle()
  expect(board.lane('a')).toBe('Queued')
  expect(document.activeElement).toBe(board.card('a')!)
})

test('focus follows a card someone else moved, and not once it has left the card', async () => {
  const board = mountBoard([task('a')])
  const title = () => board.card('a')!.querySelector<HTMLElement>('button')!
  await settle()
  title().focus()
  board.move('a', 'in_progress')
  await settle()
  expect(board.lane('a')).toBe('In progress')
  expect(document.activeElement).toBe(title())

  title().blur()
  await settle()
  board.move('a', 'in_review')
  await settle()
  expect(document.activeElement).toBe(document.body)
})

test('a focused card that left the board does not take focus when it comes back', async () => {
  const board = mountBoard([task('a'), task('b')])
  await settle()
  board.card('a')!.focus()
  board.setTasks([task('b')])
  await settle()
  board.setTasks([task('a'), task('b')])
  await settle()
  expect(board.card('a')).toBeDefined()
  expect(document.activeElement).toBe(document.body)
})

test('a started card stays mounted past the first page of a long lane', async () => {
  const queued = Array.from({ length: 30 }, (_, index) =>
    task(`q${index}`, { lifecycleState: 'queued' })
  )
  const board = mountBoard([...queued, task('a')])
  await settle()
  board.start('a')!.click()
  await settle()
  expect(board.lane('a')).toBe('Queued')
})

test('an opened card stays mounted after its panel closes', async () => {
  const board = mountBoard(Array.from({ length: 30 }, (_, index) => task(`t${index}`)))
  await settle()
  expect(board.card('t25')).toBeUndefined()
  board.setSelected('t25')
  await settle()
  board.setSelected(null)
  await settle()
  expect(board.card('t25')).toBeDefined()
})

test('closing the panel of a task that changed lane returns focus to its card', async () => {
  const board = mountBoard([task('a'), task('b')])
  const title = () => board.card('a')!.querySelector<HTMLElement>('button')!
  await settle()
  title().focus()
  title().click()
  for (let wait = 0; wait < 200 && !closeButton(); wait += 1) await settle()
  board.move('a', 'queued')
  await settle()
  closeButton()!.click()
  for (let wait = 0; wait < 200 && closeButton(); wait += 1) await settle()
  await settle()
  expect(board.lane('a')).toBe('Queued')
  expect(document.activeElement).toBe(title())
})

const refused = () => document.body.textContent?.includes('Couldn’t move this task') ?? false

test('a refused move is reported only while the card is not where it was put last', async () => {
  mounted.push(render(() => <Toaster />, document.body.appendChild(document.createElement('div'))))
  const answers: { accept: () => void; refuse: () => void }[] = []
  const write = (lane: TaskSummary['lifecycleState']) => (moved: TaskSummary) => {
    board.move(moved.id, lane)
    return new Promise<void>((resolve, reject) =>
      answers.push({ accept: resolve, refuse: () => reject(new Error('refused')) })
    )
  }
  const board = mountBoard([task('a')], false, {
    onQueue: write('queued'),
    onStart: write('in_progress'),
    onReview: write('in_review'),
  })
  await settle()
  const right = async () => {
    board.card('a')!.focus()
    board
      .card('a')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, ctrlKey: true, key: 'ArrowRight' })
      )
    await settle()
  }
  await right()
  await right()
  expect(board.lane('a')).toBe('In progress')
  answers[0]!.refuse()
  await settle()
  answers[1]!.accept()
  await settle()
  expect(refused()).toBe(false)

  await right()
  answers[2]!.refuse()
  await settle()
  expect(refused()).toBe(true)
})
