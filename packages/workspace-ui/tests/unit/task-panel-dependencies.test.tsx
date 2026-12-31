/** The open Edit task panel's dependency picker: dependent exclusion and search projection bounds. */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { TaskPanel } = await import('../../src/task-detail')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const noop = async () => undefined
const settle = async () => {
  for (let i = 0; i < 4; i++) {
    flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function task(overrides: Partial<TaskSummary> & Pick<TaskSummary, 'id'>): TaskSummary {
  return {
    artifactRefs: [],
    conversation: {},
    createdAt: '2026-10-01T00:00:00.000Z',
    creator: { kind: 'user', userId: 'user-1' },
    dependencyIds: [],
    kind: 'feature',
    lifecycleState: 'queued',
    objective: 'Say what ships',
    priority: 'normal',
    title: `Task ${overrides.id}`,
    updatedAt: '2026-10-01T00:00:00.000Z',
    version: 1,
    workspaceId: 'workspace-1',
    ...overrides,
  }
}

/** A task's dependency list with its membership checks counted. */
function countedDependencies(ids: readonly string[], count: () => void): readonly string[] {
  const dependencies = ids.slice()
  const includes = dependencies.includes.bind(dependencies)
  Object.defineProperty(dependencies, 'includes', {
    value: (id: string, fromIndex?: number) => {
      count()
      return includes(id, fromIndex)
    },
  })
  return dependencies
}

async function openPanel(first: TaskSummary, tasks: readonly TaskSummary[]) {
  const [current, setCurrent] = createSignal(tasks)
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <TaskPanel
          mode="edit"
          agents={[]}
          busy={false}
          projects={[]}
          tasks={current()}
          task={first}
          onArchive={noop}
          onAssign={noop}
          onCancel={noop}
          onClose={() => undefined}
          onComplete={noop}
          onDependencies={noop}
          onMoveProject={noop}
          onOpenConversation={noop}
          onQueue={noop}
          onReview={noop}
          onStart={noop}
          onUpdate={noop}
        />
      ),
      root
    )
  )
  await settle()
  return {
    refresh: async (next: readonly TaskSummary[]) => {
      setCurrent(next)
      await settle()
    },
  }
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
const offered = () =>
  [...dialog().querySelectorAll('.conventional-dependency-results button')].map((entry) =>
    entry.textContent?.trim()
  )

test('a long chain of dependents is excluded without scanning every task per link', async () => {
  let membershipChecks = 0
  const check = () => membershipChecks++
  const first = task({ id: 'root', dependencyIds: countedDependencies([], check) })
  const chain = Array.from({ length: 200 }, (_, index) =>
    task({
      id: `chain-${index}`,
      title: `Chain ${index}`,
      dependencyIds: countedDependencies([index === 0 ? 'root' : `chain-${index - 1}`], check),
    })
  )
  const extras = Array.from({ length: 200 }, (_, index) =>
    task({
      id: `extra-${index}`,
      title: `Extra ${index}`,
      dependencyIds: countedDependencies([], check),
    })
  )
  const all = [first, ...chain, ...extras]
  const panel = await openPanel(first, all)
  expect(offered()).toHaveLength(50)
  expect(offered().slice(0, 3)).toEqual(['Extra 0', 'Extra 1', 'Extra 2'])

  membershipChecks = 0
  await panel.refresh([...all])
  // A full scan per chain link would be 200 * 401 checks; only the rendered rows' link checks remain.
  expect(membershipChecks).toBeLessThan(500)
})

test('a cyclic dependency chain is still excluded without hiding unrelated tasks', async () => {
  const first = task({ id: 'root', dependencyIds: ['last'] })
  const tasks = [
    first,
    task({ id: 'first', title: 'First dependent', dependencyIds: ['root'] }),
    task({ id: 'middle', title: 'Middle dependent', dependencyIds: ['first'] }),
    task({ id: 'last', title: 'Last dependent', dependencyIds: ['middle'] }),
    task({ id: 'archived', title: 'Archived task', lifecycleState: 'archived' }),
    task({ id: 'free', title: 'Free task' }),
  ]
  await openPanel(first, tasks)
  expect(offered()).toEqual(['Free task'])
})

test('repeated list refreshes during a dependency search do not read or fold titles again', async () => {
  const first = task({ id: 'root', title: 'Root task' })
  let nonmatchingTitleReads = 0
  const tasks = [
    first,
    ...Array.from({ length: 120 }, (_, index) => {
      const row = task({
        id: `extra-${index}`,
        title: index % 2 === 0 ? `Café task ${index}` : `Other task ${index}`,
      })
      if (index % 2 === 1) {
        const title = row.title
        Object.defineProperty(row, 'title', {
          enumerable: true,
          get() {
            nonmatchingTitleReads++
            return title
          },
        })
      }
      return row
    }),
  ]
  const panel = await openPanel(first, tasks)
  const search = dialog().querySelector<HTMLInputElement>('input[type="search"]')!
  search.value = 'CAFÉ'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(offered()).toHaveLength(50)
  expect(offered()[0]).toBe('Café task 0')

  nonmatchingTitleReads = 0
  for (let i = 0; i < 3; i++) await panel.refresh([...tasks])
  expect(nonmatchingTitleReads).toBe(0)
  expect(offered()).toHaveLength(50)
  expect(offered()[0]).toBe('Café task 0')
})
