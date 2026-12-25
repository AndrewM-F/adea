/**
 * Octy's runner notes a task it holds ("Octy is picking this up", "couldn't start"). A task the
 * person moved on (to review, completed or cancelled) or back to Planned is no longer the runner's,
 * so its card must not keep the stale note.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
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

function task(id: string, lifecycleState: TaskSummary['lifecycleState']): TaskSummary {
  return {
    artifactRefs: [],
    conversation: {},
    createdAt: '2026-10-01T00:00:00.000Z',
    creator: { kind: 'user', userId: 'user-1' },
    dependencyIds: [],
    id,
    kind: 'task',
    lifecycleState,
    priority: 'medium',
    title: `Task ${id}`,
    updatedAt: '2026-10-01T00:00:00.000Z',
    version: 1,
    workspaceId: 'workspace-1',
  } as TaskSummary
}

type RunNote = NonNullable<Parameters<typeof TaskBoard>[0]['runNote']>
const blocked = { tone: 'blocked', text: 'Octy couldn’t start. Retrying shortly.' } as const

function mountBoard(tasks: readonly TaskSummary[], runNote: RunNote) {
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
          runNote={runNote}
          selectedTaskId={null}
          tasks={tasks}
        />
      ),
      root
    )
  )
  return root
}

test('a run note shows only on a task the runner holds', async () => {
  const states: TaskSummary['lifecycleState'][] = [
    'created',
    'queued',
    'in_progress',
    'in_review',
    'completed',
  ]
  const root = mountBoard(
    states.map((state) => task(state, state)),
    () => blocked
  )
  await settle()
  const noted = [...root.querySelectorAll('article')]
    .filter((card) => card.querySelector('.conventional-kanban-card__run'))
    .map((card) => card.querySelector('[data-slot="board-card-trigger"]')?.textContent)
  expect(noted).toEqual(['Task queued', 'Task in_progress'])
})

test('a new run note is said once, with its task, by a region that was there before it', async () => {
  const [noted, setNoted] = createSignal<string | null>(null)
  const root = mountBoard([task('a', 'queued'), task('b', 'queued')], (id) =>
    id === noted() ? blocked : undefined
  )
  await settle()
  const news = root.querySelector('[data-board-run-news][role="status"]')!
  expect(news.textContent).toBe('')

  setNoted('b')
  await settle()
  expect(news.isConnected).toBe(true)
  expect(news.textContent).toBe('Task b: Octy couldn’t start. Retrying shortly.')
  expect(root.querySelectorAll('article [role="status"]')).toHaveLength(0)

  setNoted(null)
  await settle()
  expect(news.textContent).toBe('')
})
