/** The open Edit task panel: what its buttons and Save write while the task moves on underneath. */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, TaskSummary } from '@adea-ai/types'
import type { ComponentProps } from '@solidjs/web'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { TaskPanel } = await import('../../src/task-detail')
const { TaskBoard } = await import('../../src/task-board')

type EditProps = Extract<ComponentProps<typeof TaskPanel>, { mode: 'edit' }>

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

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    artifactRefs: [],
    conversation: {},
    createdAt: '2026-10-01T00:00:00.000Z',
    creator: { kind: 'user', userId: 'user-1' },
    dependencyIds: [],
    id: 'task-1',
    kind: 'feature',
    lifecycleState: 'queued',
    objective: 'Say what ships',
    priority: 'normal',
    title: 'Draft the launch note',
    updatedAt: '2026-10-01T00:00:00.000Z',
    version: 1,
    workspaceId: 'workspace-1',
    ...overrides,
  }
}

async function openPanel(first: TaskSummary, overrides: Partial<EditProps> = {}) {
  const [current, setCurrent] = createSignal(first)
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <TaskPanel
          mode="edit"
          agents={[] as AgentSummary[]}
          busy={false}
          projects={[]}
          tasks={[current()]}
          task={current()}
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
          {...overrides}
        />
      ),
      root
    )
  )
  await settle()
  return {
    update: async (next: TaskSummary) => {
      setCurrent(next)
      await settle()
    },
  }
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
const button = (name: string) =>
  [...dialog().querySelectorAll('button')].find((entry) => entry.textContent?.trim() === name)
const type = (field: HTMLInputElement, value: string) => {
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
  flush()
}
const titleField = () => dialog().querySelector<HTMLInputElement>('input[name="title"]')!

test('an action after the task moved on elsewhere writes against its version now', async () => {
  const versions: number[] = []
  const panel = await openPanel(task(), {
    onComplete: async (sent) => void versions.push(sent.version),
  })
  await panel.update(task({ lifecycleState: 'in_progress', version: 3 }))
  button('Complete')!.click()
  await settle()
  expect(versions).toEqual([3])
})

test('a draft saves over a task that only moved lanes meanwhile', async () => {
  const saved: unknown[] = []
  const panel = await openPanel(task(), {
    onAssign: async (sent, agentId) => void saved.push([sent.version, agentId]),
    onUpdate: async (sent, update) => void saved.push([sent.version, update]),
  })
  type(titleField(), 'Publish the launch note')
  await panel.update(task({ lifecycleState: 'in_progress', version: 3 }))
  button('Save')!.click()
  await settle()
  expect(saved).toEqual([[3, { title: 'Publish the launch note' }]])
})

test('a draft of a field someone else changed meanwhile stays open until it is saved again', async () => {
  const saved: unknown[] = []
  const errors: string[] = []
  const panel = await openPanel(task(), {
    onError: (message) => {
      if (message) errors.push(message)
    },
    onUpdate: async (sent, update) => void saved.push([sent.version, update]),
  })
  type(titleField(), 'Publish the launch note')
  await panel.update(task({ title: 'Hold the launch note', version: 2 }))
  button('Save')!.click()
  await settle()
  expect(saved).toEqual([])
  expect(errors).toEqual(['This task changed elsewhere. Save again to replace that change.'])
  expect(titleField().value).toBe('Publish the launch note')
  // A lane move after the notice is not another clash.
  await panel.update(
    task({ title: 'Hold the launch note', lifecycleState: 'in_progress', version: 3 })
  )
  button('Save')!.click()
  await settle()
  expect(saved).toEqual([[3, { title: 'Publish the launch note' }]])
})

test('Enter in the dependency search does not submit the form', async () => {
  await openPanel(task())
  const search = dialog().querySelector<HTMLInputElement>('input[type="search"]')!
  const press = (key: string) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key })
    search.dispatchEvent(event)
    return event.defaultPrevented
  }
  expect(press('Enter')).toBe(true)
  expect(press('a')).toBe(false)
})

test('a task that waits on this one is not offered as its dependency', async () => {
  const first = task()
  await openPanel(first, {
    tasks: [
      first,
      task({ id: 'task-2', title: 'Waits on it', dependencyIds: ['task-1'] }),
      task({ id: 'task-3', title: 'Waits through another', dependencyIds: ['task-2'] }),
      task({ id: 'task-4', title: 'Unrelated' }),
    ],
  })
  const offered = [...dialog().querySelectorAll('.conventional-dependency-results button')]
  expect(offered.map((entry) => entry.textContent?.trim())).toEqual(['Unrelated'])
})

test('the next action waits for the write in flight', async () => {
  const [busy, setBusy] = createSignal(false)
  const sent: string[] = []
  const panel = await openPanel(task({ lifecycleState: 'created' }), {
    get busy() {
      return busy()
    },
    onQueue: async () => void sent.push('queue'),
    onStart: async () => void sent.push('start'),
  })
  button('Start')!.click()
  setBusy(true)
  await panel.update(task({ lifecycleState: 'queued' }))
  // The second click of a double click lands on the button that took Start's place.
  button('Begin work')!.click()
  await settle()
  expect(sent).toEqual(['queue'])
  setBusy(false)
  await settle()
  expect(button('Begin work')!.disabled).toBe(false)
})

test('an agent and a project that are gone still show as what holds the task', async () => {
  await openPanel(task({ agentId: 'agent-gone', projectId: 'project-gone' }))
  const pickers = [...dialog().querySelectorAll('.conventional-task-panel__field button')]
  const shown = pickers.map((entry) => entry.textContent?.trim())
  expect(shown).toContain('Unavailable project')
  expect(shown).toContain('Unavailable agent')
})

test('closing the panel returns focus to its card after the card changed lane', async () => {
  const other = task({ id: 'task-0', title: 'Another task', lifecycleState: 'created' })
  const [tasks, setTasks] = createSignal([other, task({ lifecycleState: 'created' })])
  const [selected, setSelected] = createSignal<string | null>(null)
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
          onOpenConversation={noop}
          onQueue={async () => void setTasks([other, task({ version: 2 })])}
          onReview={noop}
          onSelect={setSelected}
          onStart={noop}
          onUpdate={noop}
          projects={[]}
          selectedTaskId={selected()}
          tasks={tasks()}
        />
      ),
      root
    )
  )
  const cards = () => [...root.querySelectorAll<HTMLElement>('[data-slot="board-card-trigger"]')]
  const card = () => cards().find((entry) => entry.textContent === 'Draft the launch note')!
  await settle()
  const opener = card()
  opener.focus()
  opener.click()
  await settle()
  button('Start')!.click()
  await settle()
  expect(opener.isConnected).toBe(false)
  button('Cancel')!.click()
  await new Promise((resolve) => setTimeout(resolve, 400))
  await settle()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.activeElement).toBe(card())
})

test('a large board lists the linked task first and a page of the others', async () => {
  const first = task({ dependencyIds: ['other-299'] })
  const others = Array.from({ length: 300 }, (_, index) =>
    task({ id: `other-${index}`, title: `Other ${index}` })
  )
  await openPanel(first, { tasks: [first, ...others] })
  const rows = () =>
    [...dialog().querySelectorAll('.conventional-dependency-results button')].map((entry) =>
      entry.textContent?.trim()
    )
  expect(rows()).toHaveLength(51)
  expect(rows()[0]).toBe('Other 299')
  type(dialog().querySelector<HTMLInputElement>('input[type="search"]')!, 'other 250')
  await settle()
  expect(rows()).toEqual(['Other 250'])
})

test('the keyboard stays on the task’s actions when the one used is replaced', async () => {
  const panel = await openPanel(task({ lifecycleState: 'created' }))
  button('Start')!.focus()
  button('Start')!.click()
  await panel.update(task({ lifecycleState: 'queued' }))
  expect(button('Start')).toBeUndefined()
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Task actions')
})

test('Reopen puts a resolved task back in the state it left', async () => {
  const moves: string[] = []
  const panel = await openPanel(task({ lifecycleState: 'completed' }), {
    onQueue: async () => void moves.push('queued'),
    onReview: async () => void moves.push('in_review'),
  })
  button('Reopen')!.click()
  await settle()
  await panel.update(task({ lifecycleState: 'cancelled', version: 2 }))
  button('Reopen')!.click()
  await settle()
  await panel.update(
    task({ conversation: { channelId: 'channel-1' }, lifecycleState: 'cancelled', version: 3 })
  )
  button('Reopen')!.click()
  await settle()
  expect(moves).toEqual(['in_review', 'queued', 'in_review'])
  await panel.update(task({ lifecycleState: 'in_review', version: 4 }))
  expect(button('Reopen')).toBeUndefined()
})

test('a field the person left alone follows a change made elsewhere, one they edited stays', async () => {
  const saved: unknown[] = []
  const panel = await openPanel(task(), {
    onUpdate: async (sent, update) => void saved.push([sent.version, update]),
  })
  type(titleField(), 'Publish the launch note')
  await panel.update(task({ objective: 'Say what ships and when', priority: 'high', version: 2 }))
  const description = dialog().querySelector<HTMLTextAreaElement>('textarea')!
  expect(description.value).toBe('Say what ships and when')
  expect(dialog().textContent).toContain('High')
  expect(titleField().value).toBe('Publish the launch note')
  button('Save')!.click()
  await settle()
  expect(saved).toEqual([[2, { title: 'Publish the launch note' }]])
})

test('a task whose words did not open here saves its other fields and never the placeholders', async () => {
  const saved: unknown[] = []
  await openPanel(task({ title: 'Private task', objective: 'Private objective', unopened: true }), {
    onUpdate: async (_sent, update) => void saved.push(update),
  })
  expect([titleField().value, titleField().placeholder]).toEqual(['', 'Private task'])
  type(titleField(), ' ')
  button('Save')?.click()
  await settle()
  expect(saved).toEqual([])
  type(titleField(), 'Publish the launch note')
  button('Save')!.click()
  await settle()
  expect(saved).toEqual([{ title: 'Publish the launch note' }])
})
