import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, TaskSummary } from '@adea-ai/types'
import type { ComponentNode } from '@adea-ai/app-sdk/define'
import type { KanbanCardContext } from '../../src/kanban-card-tree'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { TaskBoard } = await import('../../src/task-board')
const { KanbanCardTree } = await import('../../src/kanban-card-tree')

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
const initials = (root: ParentNode) =>
  root.querySelector('[data-slot="avatar-fallback"]')?.textContent

test("a card draws its assignee's initials", async () => {
  const agent = { id: 'agent-1', name: 'Robo Researcher' } as AgentSummary
  const task = {
    agentId: 'agent-1',
    artifactRefs: [],
    conversation: {},
    createdAt: '2026-10-01T00:00:00.000Z',
    creator: { kind: 'user', userId: 'user-1' },
    dependencyIds: [],
    id: 'task-1',
    kind: 'feature',
    lifecycleState: 'created',
    priority: 'normal',
    title: 'Draft the launch note',
    updatedAt: '2026-10-01T00:00:00.000Z',
    version: 1,
    workspaceId: 'workspace-1',
  } as unknown as TaskSummary
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <TaskBoard
          agents={[agent]}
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
          tasks={[task]}
        />
      ),
      root
    )
  )
  await settle()
  expect(initials(root)).toBe('RR')
})

test("an app's card draws an avatar's initials", async () => {
  const card = { field: () => 'Robo Researcher' } as unknown as KanbanCardContext
  const tree: ComponentNode = { type: 'avatar', value: { field: 'assignee' } }
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(render(() => <KanbanCardTree app="app" tree={tree} card={card} />, root))
  await settle()
  expect(initials(root)).toBe('RR')
})
