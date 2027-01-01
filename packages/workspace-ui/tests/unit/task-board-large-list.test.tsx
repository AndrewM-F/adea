/**
 * The Kanban board at 1,000 tasks with projects and agents: an equal refetch touches no card, a status
 * update keeps every other card, and a filter, lane page or selection matches the full list's order.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ProjectSummary, TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { TaskBoard } = await import('../../src/task-board')
const { TASK_LANE_PAGE } = await import('../../src/task-board-window')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  flush()
  await Promise.resolve()
  flush()
  await new Promise((resolve) => setTimeout(resolve, 0))
  flush()
}

const T0 = Date.parse('2026-12-20T12:00:00.000Z')
const iso = (offset: number) => new Date(T0 + offset).toISOString()
const LANES = ['created', 'queued', 'in_progress', 'in_review', 'completed', 'cancelled'] as const
const LANE_COUNTS = [120, 210, 250, 180, 200, 40] as const
const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const
const KINDS = ['feature', 'bug', 'chore'] as const

const projects: ProjectSummary[] = Array.from({ length: 12 }, (_, index) => ({
  accent: null,
  createdAt: iso(-1000),
  iconKey: ['folder', 'flask', 'rocket', 'shield'][index % 4]!,
  id: `project-${index}`,
  lifecycleState: 'active',
  name: `Project ${String.fromCharCode(65 + index)} ${index % 3 === 0 ? 'Launch' : 'Core'}`,
  sortOrder: index,
  sourceKind: 'local',
  updatedAt: iso(-500),
  version: 1,
  visibility: 'workspace',
  workspaceId: 'workspace-1',
}))

const agents: AgentSummary[] = Array.from({ length: 24 }, (_, index) => ({
  createdAt: iso(-1000),
  id: `agent-${index}`,
  lifecycleState: 'active',
  name: `Agent ${String(index).padStart(2, '0')} ${['Researcher', 'Builder', 'Reviewer', 'Planner'][index % 4]}`,
  presentationMetadata: {},
  profile: { id: 'pfv_profile', state: 'available', version: 'pfv_1' },
  roleSummary: 'Worker',
  updatedAt: iso(-500),
  workspaceId: 'workspace-1',
}))

function makeTasks(): TaskSummary[] {
  const list: TaskSummary[] = []
  let laneIndex = 0
  let remaining = LANE_COUNTS[0]!
  for (let index = 0; index < 1000; index += 1) {
    while (remaining === 0) {
      laneIndex += 1
      remaining = LANE_COUNTS[laneIndex]!
    }
    remaining -= 1
    const agent = index % 4 !== 3
    const project = index % 7 !== 6
    const objective = index % 5 !== 4
    list.push({
      ...(agent ? { agentId: `agent-${index % agents.length}` } : {}),
      artifactRefs: [],
      conversation: {},
      createdAt: iso(-index * 60_000),
      creator: { kind: 'user', userId: 'user-1' },
      dependencyIds: [],
      id: `task-${String(index).padStart(4, '0')}`,
      kind: KINDS[index % KINDS.length]!,
      lifecycleState: LANES[laneIndex]!,
      ...(objective
        ? {
            objective: `Objective ${index}: verify ${index % 2 ? 'RELEASE' : 'launch'} checklist item ${index % 17}`,
          }
        : {}),
      priority: PRIORITIES[index % PRIORITIES.length]!,
      ...(project ? { projectId: projects[index % projects.length]!.id } : {}),
      ...(index % 37 === 0 ? { readOnly: true } : {}),
      title: `Task ${String(index).padStart(4, '0')} ${index % 3 === 0 ? 'Release' : 'Build'} ${index % 11} orchestration`,
      updatedAt: iso(-index * 30_000),
      version: 1,
      workspaceId: 'workspace-1',
    })
  }
  list[999] = { ...list[999]!, lifecycleState: 'archived' }
  return list
}

const baseTasks = makeTasks()
const notes = new Map<string, { tone: 'progress'; text: string }>()
for (const index of [3, 130, 340, 500]) {
  notes.set(`task-${String(index).padStart(4, '0')}`, {
    tone: 'progress',
    text: 'Octy is working on this task.',
  })
}
const runNote = (id: string) => notes.get(id)

const cloneTask = (task: TaskSummary): TaskSummary => ({
  ...task,
  artifactRefs: [...task.artifactRefs],
  conversation: { ...task.conversation },
  creator: { ...task.creator },
  dependencyIds: [...task.dependencyIds],
})

const noop = async () => undefined

function mountBoard(initial: readonly TaskSummary[]) {
  const [tasks, setTasks] = createSignal(initial)
  const [selected, setSelected] = createSignal<string | null>(null)
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <TaskBoard
          agents={agents}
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
          onSelect={setSelected}
          onStart={noop}
          onUpdate={noop}
          projects={projects}
          runNote={runNote}
          selectedTaskId={selected()}
          tasks={tasks()}
        />
      ),
      root
    )
  )
  return { root, tasks, setTasks, selected, setSelected }
}

const laneSection = (root: ParentNode, label: string) =>
  root.querySelector<HTMLElement>(`section[aria-label="${label}"]`)
const laneTitles = (root: ParentNode, label: string) =>
  [...(laneSection(root, label)?.querySelectorAll('[data-slot="board-card-trigger"]') ?? [])].map(
    (node) => node.textContent
  )
const allTitles = (root: ParentNode) =>
  [...root.querySelectorAll('[data-slot="board-card-trigger"]')].map((node) => node.textContent)

const searchText = (task: TaskSummary) =>
  [task.title, task.objective, task.kind, task.priority]
    .filter((value): value is string => typeof value === 'string')
    .join('\n')
    .toLowerCase()
const agentNames = new Map(agents.map((agent) => [agent.id, agent.name.toLowerCase()]))
const projectNames = new Map(projects.map((project) => [project.id, project.name.toLowerCase()]))
const matchesReference = (task: TaskSummary, needle: string) => {
  if (searchText(task).includes(needle)) return true
  const agent = task.agentId ? agentNames.get(task.agentId) : undefined
  if (agent?.includes(needle)) return true
  const project = task.projectId ? projectNames.get(task.projectId) : undefined
  return project?.includes(needle) ?? false
}

function expectedTitles(
  tasks: readonly TaskSummary[],
  options: {
    query?: string
    limits?: Partial<Record<string, number>>
    selectedId?: string | null
  } = {}
) {
  const needle = (options.query ?? '').trim().toLowerCase()
  const visible = tasks.filter(
    (task) => task.lifecycleState !== 'archived' && (!needle || matchesReference(task, needle))
  )
  const expected: (string | null)[] = []
  for (const lane of LANES) {
    const inLane = visible.filter((task) => task.lifecycleState === lane)
    const limit = options.limits?.[lane] ?? TASK_LANE_PAGE
    const page = inLane.slice(0, limit)
    const pinned = inLane.filter((task, index) => index >= limit && task.id === options.selectedId)
    for (const task of [...page, ...pinned].toSorted(
      (left, right) => visible.indexOf(left) - visible.indexOf(right)
    )) {
      expected.push(task.title)
    }
  }
  return expected
}

test('mounting 1,000 tasks renders a page of 120 cards', async () => {
  const board = mountBoard(baseTasks)
  await settle()

  expect(allTitles(board.root)).toEqual(expectedTitles(baseTasks))
  expect(board.root.querySelectorAll('article')).toHaveLength(120)
  const noted = [...board.root.querySelectorAll('.conventional-kanban-card__run')].map(
    (node) => node.textContent
  )
  expect(noted).toContain('Octy is working on this task.')
})

test('an unchanged fresh refetch keeps every card, focus and DOM node', async () => {
  const board = mountBoard(baseTasks)
  await settle()
  const trigger = board.root.querySelector<HTMLElement>('[data-slot="board-card-trigger"]')!
  trigger.focus()
  const fresh = baseTasks.map(cloneTask)

  const mutations: MutationRecord[] = []
  const observer = new MutationObserver((records) => mutations.push(...records))
  observer.observe(board.root, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  })
  board.setTasks(fresh)
  await settle()
  observer.disconnect()

  expect(mutations).toHaveLength(0)
  expect(board.root.querySelector('[data-slot="board-card-trigger"]')).toBe(trigger)
  expect(document.activeElement).toBe(trigger)
  expect(allTitles(board.root)).toEqual(expectedTitles(baseTasks))
})

test('a status update keeps all other cards and mounts the moved card in its sorted page', async () => {
  const board = mountBoard(baseTasks)
  await settle()
  const kept = board.root
    .querySelector('[data-task-card="task-0005"]')
    ?.closest('article') as HTMLElement
  kept.focus()
  const target = 'task-0205'
  const changed = { ...baseTasks[205]!, lifecycleState: 'in_progress' as const }
  // Unchanged cards share their existing objects, as the task query keeps them; only one is fresh.
  board.setTasks(board.tasks().map((task) => (task.id === target ? changed : task)))
  await settle()

  const updated = baseTasks.map((task) =>
    task.id === target ? { ...task, lifecycleState: 'in_progress' as const } : task
  )
  expect(allTitles(board.root)).toEqual(expectedTitles(updated))
  expect(
    board.root.querySelector('[data-task-card="task-0205"]')?.closest('article')
  ).not.toBeNull()
  expect(kept.isConnected).toBe(true)
  expect(document.activeElement).toBe(kept)
})

test('filtering matches the full list, and holds through a refetch and a refilter', async () => {
  const board = mountBoard(baseTasks)
  await settle()
  const input = board.root.querySelector<HTMLInputElement>('[aria-label="Filter tasks"]')!

  input.value = 'Release'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(allTitles(board.root)).toEqual(expectedTitles(baseTasks, { query: 'Release' }))
  expect(board.root.querySelector('[data-board-filter-result]')?.textContent).toBe(
    `${baseTasks.filter((task) => task.lifecycleState !== 'archived' && matchesReference(task, 'release')).length} of 999 tasks`
  )

  // A fresh equal refetch while filtered keeps the same cards.
  board.setTasks(baseTasks.map(cloneTask))
  await settle()
  expect(allTitles(board.root)).toEqual(expectedTitles(baseTasks, { query: 'Release' }))

  input.value = ''
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  input.value = 'Release'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(allTitles(board.root)).toEqual(expectedTitles(baseTasks, { query: 'Release' }))
})

test('selecting a card past the first page mounts it in order', () => {
  const board = mountBoard(baseTasks)
  flush()
  board.setSelected('task-0100')
  flush()

  expect(allTitles(board.root)).toEqual(expectedTitles(baseTasks, { selectedId: 'task-0100' }))
  expect(board.root.querySelector('[data-task-card="task-0100"]')).not.toBeNull()
})

test('a lane page change mounts the next twenty cards in order', async () => {
  const observers: {
    callback: (entries: { isIntersecting: boolean }[]) => void
    element: Element
  }[] = []
  const original = globalThis.IntersectionObserver
  class FakeIntersectionObserver {
    private entry: { callback: (entries: { isIntersecting: boolean }[]) => void; element: Element }
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      this.entry = { callback, element: undefined as unknown as Element }
    }
    observe(element: Element) {
      this.entry.element = element
      observers.push(this.entry)
    }
    disconnect() {}
    unobserve() {}
  }
  globalThis.IntersectionObserver =
    FakeIntersectionObserver as unknown as typeof IntersectionObserver
  try {
    const board = mountBoard(baseTasks)
    await settle()
    expect(laneTitles(board.root, 'In progress')).toHaveLength(20)
    const marker = observers.find((entry) =>
      entry.element.closest('section[aria-label="In progress"]')
    )
    expect(marker).toBeDefined()
    marker!.callback([{ isIntersecting: true }])
    await settle()
    expect(laneTitles(board.root, 'In progress')).toHaveLength(40)
    expect(allTitles(board.root)).toEqual(
      expectedTitles(baseTasks, { limits: { in_progress: 40 } })
    )
  } finally {
    globalThis.IntersectionObserver = original
  }
})
