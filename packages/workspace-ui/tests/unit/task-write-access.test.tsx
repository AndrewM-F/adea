/**
 * Someone who cannot change a task is offered no control for it, on the board, its cards or its
 * panel; someone who edits some projects adds tasks to those only.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import type { ProjectSummary, TaskSummary } from '@adea-ai/types'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { TaskBoard } = await import('../../src/task-board')
const { TaskPanel } = await import('../../src/task-detail')
const { taskAddTarget } = await import('../../src/task-write-access')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let i = 0; i < 3; i++) {
    flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}
const noop = async () => undefined
const project = (id: string, tasksReadOnly?: true): ProjectSummary => ({
  accent: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  iconKey: 'folder',
  id,
  lifecycleState: 'active',
  name: `Project ${id}`,
  sortOrder: 0,
  sourceKind: 'none',
  ...(tasksReadOnly ? { tasksReadOnly } : {}),
  updatedAt: '2026-12-01T00:00:00.000Z',
  version: 1,
  visibility: 'members',
  workspaceId: 'w',
})
const task = (id: string, over: Partial<TaskSummary> = {}): TaskSummary => ({
  artifactRefs: [],
  conversation: {},
  createdAt: '2026-12-01T00:00:00.000Z',
  creator: { kind: 'user', userId: 'u' },
  dependencyIds: [],
  id,
  kind: 'feature',
  lifecycleState: 'created',
  objective: 'Do it',
  priority: 'normal',
  title: `Task ${id}`,
  updatedAt: '2026-12-01T00:00:00.000Z',
  version: 1,
  workspaceId: 'w',
  ...over,
})

const writes = {
  onArchive: noop,
  onAssign: noop,
  onCancel: noop,
  onComplete: noop,
  onDependencies: noop,
  onMoveProject: noop,
  onOpenConversation: () => undefined,
  onQueue: noop,
  onReview: noop,
  onStart: noop,
  onUpdate: noop,
}

function board(props: Partial<Parameters<typeof TaskBoard>[0]>) {
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <TaskBoard
          {...writes}
          agents={[]}
          busy={false}
          onCreate={noop}
          onSelect={() => undefined}
          projects={[]}
          selectedTaskId={null}
          tasks={[]}
          {...props}
        />
      ),
      root
    )
  )
  return root
}

const buttons = (root: ParentNode) =>
  [...root.querySelectorAll('button')].map((button) => button.textContent?.trim())

test('a card offers Start only to someone who can change its task', async () => {
  const root = board({ tasks: [task('mine'), task('theirs', { readOnly: true })] })
  await settle()
  const starts = [...root.querySelectorAll('article')]
    .filter((card) => buttons(card).includes('Start'))
    .map((card) => card.textContent)
  expect(starts).toHaveLength(1)
  expect(starts[0]).toContain('Task mine')
})

const shown = async (props: Partial<Parameters<typeof TaskBoard>[0]>) => {
  const root = board(props)
  await settle()
  return buttons(root).includes('New task')
}

test('New task shows to someone who can add one somewhere', async () => {
  expect(await shown({})).toBe(true)
  expect(await shown({ tasksReadOnly: true })).toBe(false)
  expect(await shown({ projects: [project('a', true)], tasksReadOnly: true })).toBe(false)
  expect(await shown({ projects: [project('a', true), project('b')], tasksReadOnly: true })).toBe(
    true
  )
})

async function panel(element: () => ReturnType<typeof TaskPanel>) {
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(render(element, root))
  await settle()
  return document.querySelector<HTMLElement>('[role="dialog"]')!
}

const open = (over: Partial<TaskSummary>) =>
  panel(() => (
    <TaskPanel
      {...writes}
      mode="edit"
      agents={[]}
      busy={false}
      onClose={() => undefined}
      projects={[]}
      task={task('t', { lifecycleState: 'in_progress', ...over })}
      tasks={[]}
    />
  ))

test('a task the person cannot change opens to read', async () => {
  const changes = ['Submit for review', 'Complete', 'Cancel task', 'Archive', 'Save']
  const editable = buttons(await open({}))
  for (const name of changes) expect(editable).toContain(name)
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''

  const dialog = await open({ readOnly: true })
  for (const name of [...changes, 'Open conversation']) expect(buttons(dialog)).not.toContain(name)
  expect(dialog.textContent).toContain('You can view this task, not change it.')
  expect(dialog.querySelector<HTMLInputElement>('input[name="title"]')!.disabled).toBe(true)
})

test('a project editor creates a task in a project they edit', async () => {
  const created: unknown[] = []
  const dialog = await panel(() => (
    <TaskPanel
      mode="create"
      agents={[]}
      busy={false}
      onClose={() => undefined}
      onCreate={async (input) => void created.push(input.projectId)}
      projects={[project('a', true), project('b')]}
      tasks={[]}
      tasksReadOnly
    />
  ))
  expect(dialog.textContent).toContain('Project b')
  const title = dialog.querySelector<HTMLInputElement>('input[name="title"]')!
  title.value = 'Write notes'
  title.dispatchEvent(new Event('input', { bubbles: true }))
  flush()
  ;[...dialog.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === 'Create task')!
    .click()
  await settle()
  expect(created).toEqual(['b'])
})

test('a new sidebar task goes to a project the person edits', () => {
  const projects = [project('a', true), project('b'), project('c')]
  expect(taskAddTarget(undefined, projects, undefined)).toEqual({ state: 'ready' })
  expect(taskAddTarget(undefined, projects, 'a')).toEqual({ state: 'ready', projectId: 'a' })
  expect(taskAddTarget(true, projects, undefined)).toEqual({ state: 'pick' })
  expect(taskAddTarget(true, projects, 'a')).toEqual({ state: 'pick' })
  expect(taskAddTarget(true, projects, 'c')).toEqual({ state: 'ready', projectId: 'c' })
  expect(taskAddTarget(true, projects.slice(0, 2), undefined)).toEqual({
    state: 'ready',
    projectId: 'b',
  })
  expect(taskAddTarget(true, projects.slice(0, 1), undefined)).toEqual({ state: 'none' })
})
