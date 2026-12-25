/**
 * REQ-130: list surfaces under denied reads and in an empty workspace.
 *
 * A row that points at something the reader cannot see (a members-only Project,
 * an Agent outside the reader's roster) must name it with a neutral
 * placeholder, never its raw id or a stale title. An empty workspace must still
 * offer the actions that create its first rows.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ProjectSummary, TaskSummary } from '@adea-ai/types'
import type { Accessor } from 'solid-js'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { AgentRoster } = await import('../../src/agent-roster')
const { TaskBoard } = await import('../../src/task-board')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { until } = await import('./until')
const noop = async () => undefined
const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === label
  )

const HIDDEN_PROJECT_ID = 'project-members-only-7f3a'
const HIDDEN_AGENT_ID = 'agent-outside-roster-9c1d'

const visibleProject: ProjectSummary = {
  accent: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  iconKey: 'folder',
  id: 'project-visible',
  lifecycleState: 'active',
  name: 'Launch',
  sortOrder: 0,
  sourceKind: 'manual',
  updatedAt: '2026-10-01T00:00:00.000Z',
  version: 1,
  visibility: 'workspace',
  workspaceId: 'workspace-1',
} as ProjectSummary

function agent(overrides: Partial<AgentSummary> = {}): AgentSummary {
  return {
    createdAt: '2026-10-01T00:00:00.000Z',
    id: 'agent-1',
    lifecycleState: 'active',
    name: 'Research Agent',
    presentationMetadata: {},
    profile: { id: 'profile-1', state: 'available', version: '1' },
    updatedAt: '2026-10-01T00:00:00.000Z',
    workspaceId: 'workspace-1',
    ...overrides,
  }
}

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

function mountRoster(
  agents: readonly AgentSummary[],
  projects: readonly ProjectSummary[],
  loading?: Accessor<boolean>
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <QueryClientProvider client={queryClient}>
          <AgentRoster
            agents={agents}
            busy={false}
            {...(loading ? { loading: loading() } : {})}
            onArchive={noop}
            onCreate={noop}
            onMessage={noop}
            onNewConversation={noop}
            onUpdate={noop}
            projects={projects}
          />
        </QueryClientProvider>
      ),
      root
    )
  )
  mounted.push(() => queryClient.clear())
  return { root }
}

function mountBoard(
  tasks: readonly TaskSummary[],
  agents: readonly AgentSummary[],
  projects: readonly ProjectSummary[]
) {
  const selections: (string | null)[] = []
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
          onSelect={(taskId) => selections.push(taskId)}
          onStart={noop}
          onUpdate={noop}
          projects={projects}
          selectedTaskId={null}
          tasks={tasks}
        />
      ),
      root
    )
  )
  return { root, selections }
}

test('an empty workspace Agents list offers New Agent and opens the create form from it', async () => {
  const { root } = mountRoster([], [])
  await until(() => root.textContent!.includes('No Agents yet'), 'the empty Agents list')

  const empty = root.querySelector('[role="region"][aria-labelledby]')
  expect(empty?.textContent).toContain('No Agents yet')
  expect(empty?.textContent).toContain('Create an agent')
  const create = button('New Agent')
  expect(create).toBeDefined()
  expect(create?.hasAttribute('disabled')).toBe(false)
  // The create form is a modal dialog (AgentCreateDialog), portalled outside the roster root.
  expect(document.querySelector('#agent-create-form')).toBeNull()

  create!.click()
  await until(() => document.querySelector('#agent-create-form') !== null, 'the create form')
  const form = document.querySelector('#agent-create-form')
  expect(form).not.toBeNull()
  expect(form?.querySelector('[name="name"]')).not.toBeNull()
})

test('the Agents list says there are none only once it has loaded', async () => {
  const [loading, setLoading] = createSignal(true)
  const { root } = mountRoster([], [], loading)
  await until(() => button('New Agent') !== undefined, 'the Agents page')
  expect(root.textContent).not.toContain('No Agents yet')
  expect(root.querySelector('[role="status"][aria-label="Loading agents"]')).not.toBeNull()

  setLoading(false)
  await until(() => root.textContent!.includes('No Agents yet'), 'the empty Agents list')
  expect(root.querySelector('[role="status"][aria-label="Loading agents"]')).toBeNull()
})

test('an Agent in a Project the reader cannot see never shows that Project id on its card', async () => {
  const { root } = mountRoster(
    [
      agent({ id: 'agent-hidden-project', name: 'Ops Agent', projectId: HIDDEN_PROJECT_ID }),
      agent({ id: 'agent-visible-project', name: 'Launch Agent', projectId: visibleProject.id }),
    ],
    [visibleProject]
  )
  await until(
    () =>
      root.querySelectorAll('.conventional-agent-grid > [role="article"]:not([data-provider-card])')
        .length === 2,
    'the Agent cards'
  )

  const cards = [
    ...root.querySelectorAll(
      '.conventional-agent-grid > [role="article"]:not([data-provider-card])'
    ),
  ]
  expect(cards).toHaveLength(2)
  const hidden = cards.find((card) => card.textContent?.includes('Ops Agent'))
  const visible = cards.find((card) => card.textContent?.includes('Launch Agent'))
  expect(hidden).toBeDefined()
  expect(visible).toBeDefined()
  expect(root.innerHTML).not.toContain(HIDDEN_PROJECT_ID)
  // A populated roster shows no empty state.
  expect(root.textContent).not.toContain('No Agents yet')
})

test('an empty workspace task board keeps New task and opens creation from it', async () => {
  const { root, selections } = mountBoard([], [], [])
  await until(() => root.textContent!.includes('New tasks start here'), 'the empty board')

  expect(root.textContent).toContain('New tasks start here')
  const create = button('New task')
  expect(create).toBeDefined()
  expect(create?.hasAttribute('disabled')).toBe(false)
  create!.click()
  await until(() => selections.length === 1, 'the create request')
  // Creation clears any selection and asks for the create panel.
  expect(selections).toEqual([null])
})

test('a task assigned to an Agent or Project the reader cannot see masks both, never showing their ids', async () => {
  const { root } = mountBoard(
    [
      task({
        agentId: HIDDEN_AGENT_ID,
        id: 'task-hidden',
        projectId: HIDDEN_PROJECT_ID,
        title: 'Rotate the keys',
      }),
      task({
        agentId: 'agent-1',
        id: 'task-visible',
        projectId: visibleProject.id,
        title: 'Draft the launch note',
      }),
    ],
    [agent()],
    [visibleProject]
  )
  await until(
    () => root.querySelectorAll('.conventional-kanban-card__footer').length === 2,
    'the task cards'
  )

  const cardFor = (title: string) =>
    [...root.querySelectorAll('.conventional-kanban-card__footer')].find((footer) =>
      footer.parentElement?.textContent?.includes(title)
    )?.parentElement
  const hiddenCard = cardFor('Rotate the keys')
  expect(hiddenCard).toBeDefined()
  expect(hiddenCard?.textContent).toContain('Unavailable agent')
  expect(hiddenCard?.textContent).not.toContain('Launch')
  const visibleCard = cardFor('Draft the launch note')
  expect(visibleCard?.textContent).toContain('Research Agent')
  expect(visibleCard?.textContent).toContain('Launch')
  expect(root.innerHTML).not.toContain(HIDDEN_AGENT_ID)
  expect(root.innerHTML).not.toContain(HIDDEN_PROJECT_ID)
})
