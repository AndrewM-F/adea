/** What the person typed in the task panel outlives a failed write and a task archived elsewhere. */
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { TaskSummary } from '@adea-ai/types'
import type { ComponentProps } from '@solidjs/web'

GlobalRegistrator.register()

const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { ApiClientError } = await import('@adea-ai/api-client')
const { TaskBoard } = await import('../../src/task-board')
const { signOutAccountStorage } = await import('../../src/account-storage')

const shown = spyOn(toast, 'error')
const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  signOutAccountStorage()
  shown.mockClear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const noop = async () => undefined
const settle = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) {
    flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}
/** Long enough for the panel to finish closing and another to open. */
const closed = async () => {
  await new Promise((resolve) => setTimeout(resolve, 400))
  await settle()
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
    lifecycleState: 'created',
    objective: 'Say what ships',
    priority: 'normal',
    title: 'Draft the launch note',
    updatedAt: '2026-10-01T00:00:00.000Z',
    version: 1,
    workspaceId: 'workspace-1',
    ...overrides,
  }
}

type BoardProps = ComponentProps<typeof TaskBoard>

async function openBoard(overrides: Partial<BoardProps> = {}, Board = TaskBoard) {
  const [tasks, setTasks] = createSignal<readonly TaskSummary[]>([task()])
  const [selected, setSelected] = createSignal<string | null>(null)
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <Board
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
          onQueue={noop}
          onReview={noop}
          onSelect={setSelected}
          onStart={noop}
          onUpdate={noop}
          projects={[]}
          selectedTaskId={selected()}
          tasks={tasks()}
          {...overrides}
        />
      ),
      root
    )
  )
  await settle()
  return {
    leave: async () => {
      for (const dispose of mounted.splice(0)) dispose()
      document.body.innerHTML = ''
      await settle()
    },
    list: async (next: readonly TaskSummary[]) => {
      setTasks(next)
      await settle()
    },
    openTask: async () => {
      root.querySelector<HTMLElement>('[data-slot="board-card-trigger"]')!.click()
      await opened()
    },
    openNew: async () => {
      ;[...root.querySelectorAll('button')]
        .find((entry) => entry.textContent?.trim() === 'New task')!
        .click()
      await opened()
    },
  }
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
// The panel's code loads on its first opening, which a busy machine does not finish in one settle.
const opened = async () => {
  for (let turn = 0; turn < 100 && !dialog(); turn += 1) await settle()
}
const press = async (name: string) => {
  ;[...dialog()!.querySelectorAll('button')]
    .find((entry) => entry.textContent?.trim() === name)!
    .click()
  await settle()
}
const titleField = () => dialog()!.querySelector<HTMLInputElement>('input[name="title"]')!
const description = () => dialog()!.querySelector<HTMLTextAreaElement>('textarea')!
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
  flush()
}
const lastToast = () => shown.mock.calls.at(-1)?.[0]

test('a save that fails brings the panel back with what was typed', async () => {
  let online = false
  const sent: unknown[] = []
  const board = await openBoard({
    onUpdate: async (_task, update) => {
      if (!online) throw new TypeError('Failed to fetch')
      sent.push(update)
    },
  })
  await board.openTask()
  type(description(), 'A long description')
  await press('Save')
  await closed()
  expect(lastToast()).toBe('ADEA is unreachable. Try again shortly.')
  expect(description().value).toBe('A long description')
  online = true
  await press('Save')
  await closed()
  expect(sent).toEqual([{ objective: 'A long description' }])
  expect(dialog()).toBeNull()
})

test('a failed save waits for its task when another panel is open by then', async () => {
  let refuse: (() => void) | undefined
  const board = await openBoard({
    onUpdate: () =>
      new Promise((_resolve, reject) => {
        refuse = () => reject(new TypeError('Failed to fetch'))
      }),
  })
  await board.openTask()
  type(description(), 'A long description')
  await press('Save')
  await closed()
  await board.openNew()
  refuse!()
  await settle()
  expect(lastToast()).toBe(
    'ADEA is unreachable. Try again shortly. Reopen “Draft the launch note” to get your edits back.'
  )
  expect(titleField().value).toBe('')
  await press('Cancel')
  await closed()
  await board.openTask()
  expect(description().value).toBe('A long description')
})

test('trying a create again names the same request until the draft changes', async () => {
  const keys: string[] = []
  const board = await openBoard({
    onCreate: async (_input, requestKey) => {
      keys.push(requestKey)
      throw new TypeError('Failed to fetch')
    },
  })
  await board.openNew()
  type(titleField(), 'Write release notes')
  await press('Create task')
  await press('Create task')
  expect(titleField().value).toBe('Write release notes')
  type(titleField(), 'Write the release notes')
  await press('Create task')
  expect(keys).toHaveLength(3)
  expect(keys[1]).toBe(keys[0]!)
  expect(keys[2]).not.toBe(keys[0]!)
})

test('unsaved text stays up when its task is archived elsewhere', async () => {
  const board = await openBoard({
    onReadTask: async () => task({ lifecycleState: 'archived', version: 2 }),
  })
  await board.openTask()
  type(description(), 'A long description')
  await board.list([])
  expect(lastToast()).toBe('This task was archived.')
  expect(description().value).toBe('A long description')
  expect(dialog()!.textContent).not.toContain('Complete')
  await press('Cancel')
  await closed()
  expect(dialog()).toBeNull()
})

test('a panel with nothing unsaved closes when its task is archived elsewhere', async () => {
  const board = await openBoard({
    onReadTask: async () => task({ lifecycleState: 'archived', version: 2 }),
  })
  await board.openTask()
  await board.list([])
  await closed()
  expect(lastToast()).toBe('This task was archived.')
  expect(dialog()).toBeNull()
})

test('archiving from the panel closes it without the notice', async () => {
  const board = await openBoard({
    onArchive: async () => board.list([task({ lifecycleState: 'archived', version: 2 })]),
  })
  await board.openTask()
  await press('Archive')
  const confirm = document.querySelector('[role="alertdialog"]')!
  ;[...confirm.querySelectorAll('button')]
    .find((entry) => entry.textContent?.trim() === 'Archive')!
    .click()
  await closed()
  expect(shown).not.toHaveBeenCalled()
  expect(dialog()).toBeNull()
})

test('a task that only left the bounded list keeps its panel working', async () => {
  const sent: unknown[] = []
  const board = await openBoard({
    onReadTask: async () => task({ priority: 'high', version: 4 }),
    onUpdate: async (saved, update) => void sent.push([saved.version, update]),
  })
  await board.openTask()
  type(description(), 'A long description')
  await board.list([])
  expect(shown).not.toHaveBeenCalled()
  expect(dialog()!.textContent).toContain('High')
  await press('Save')
  expect(sent).toEqual([[4, { objective: 'A long description' }]])
})

test('a task the person can no longer read says so, and a failed read says nothing', async () => {
  let failure: Error = new TypeError('Failed to fetch')
  const board = await openBoard({ onReadTask: () => Promise.reject(failure) })
  await board.openTask()
  type(description(), 'A long description')
  await board.list([])
  expect(shown).not.toHaveBeenCalled()
  failure = new ApiClientError('Unavailable', 404)
  await board.list([task({ id: 'task-2', title: 'Another task' })])
  expect(lastToast()).toBe('This task is no longer available.')
  expect(description().value).toBe('A long description')
  expect(dialog()!.textContent).not.toContain('Complete')
})

test('a save refused because its task was archived keeps the text', async () => {
  let refuse: (() => void) | undefined
  const board = await openBoard({
    onReadTask: async () => task({ lifecycleState: 'archived', version: 2 }),
    onUpdate: () =>
      new Promise((_resolve, reject) => {
        refuse = () => reject(new ApiClientError('Unavailable', 404))
      }),
  })
  await board.openTask()
  type(description(), 'A long description')
  await press('Save')
  await board.list([])
  await closed()
  refuse!()
  await closed()
  expect(lastToast()).toBe('This task was archived.')
  expect(description().value).toBe('A long description')
})

const refusable = () => {
  let refuse: (() => void) | undefined
  const write = () =>
    new Promise<void>((_resolve, reject) => {
      refuse = () => reject(new TypeError('Failed to fetch'))
    })
  return { write, refuse: () => refuse!() }
}

test('a save refused after the person left the board says so and waits for its task', async () => {
  const { write, refuse } = refusable()
  const board = await openBoard({ onUpdate: write })
  await board.openTask()
  type(description(), 'A long description')
  await press('Save')
  await closed()
  await board.leave()
  refuse()
  await settle()
  expect(lastToast()).toBe(
    'ADEA is unreachable. Try again shortly. Reopen “Draft the launch note” to get your edits back.'
  )
  const again = await openBoard()
  await again.openTask()
  expect(description().value).toBe('A long description')
})

test('a create refused after the person left the board waits in its own workspace', async () => {
  const { write, refuse } = refusable()
  const board = await openBoard({ onCreate: write, workspaceId: 'workspace-1' })
  await board.openNew()
  type(titleField(), 'Plan the offsite')
  await press('Create task')
  await board.leave()
  refuse()
  await settle()
  expect(lastToast()).toBe('ADEA is unreachable. Try again shortly. Open New task to get it back.')
  const other = await openBoard({ workspaceId: 'workspace-2' })
  await other.openNew()
  expect(titleField().value).toBe('')
  await other.leave()
  const again = await openBoard({ workspaceId: 'workspace-1' })
  await again.openNew()
  expect(titleField().value).toBe('Plan the offsite')
})

test('edits refused as their account signs out are not shown to the next one', async () => {
  const { write, refuse } = refusable()
  const board = await openBoard({ onUpdate: write })
  await board.openTask()
  type(description(), 'A long description')
  await press('Save')
  await closed()
  signOutAccountStorage()
  await board.leave()
  refuse()
  await settle()
  const next = await openBoard()
  await next.openTask()
  expect(description().value).toBe('Say what ships')
})

/** The board of an app that has just started: nothing the last one had in memory is there. */
const restarted = async (overrides: Partial<BoardProps> = {}) => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  for (const id of ['../../src/task-drafts', '../../src/task-board'])
    delete require.cache[require.resolve(id)]
  const fresh = (await import('../../src/task-board')) as { TaskBoard: typeof TaskBoard }
  expect(fresh.TaskBoard).not.toBe(TaskBoard)
  return openBoard(overrides, fresh.TaskBoard)
}

test('edits whose save failed, or never got an answer, are there after a restart', async () => {
  const { write, refuse } = refusable()
  const board = await openBoard({ onUpdate: write })
  await board.openTask()
  type(description(), 'A long description')
  await press('Save')
  await closed()
  const unanswered = await restarted({ onUpdate: write })
  await unanswered.openTask()
  expect(description().value).toBe('A long description')
  await press('Save')
  await closed()
  refuse()
  await closed()
  const sent: unknown[] = []
  const failed = await restarted({ onUpdate: async (_task, update) => void sent.push(update) })
  await failed.openTask()
  expect(description().value).toBe('A long description')
  await press('Save')
  await closed()
  expect(sent).toEqual([{ objective: 'A long description' }])
  const saved = await restarted()
  await saved.openTask()
  expect(description().value).toBe('Say what ships')
})

test('a new task that was not made is there after a restart, and is made once', async () => {
  const { write, refuse } = refusable()
  const keys: string[] = []
  const board = await openBoard({
    onCreate: (_input, key) => {
      keys.push(key)
      return write()
    },
  })
  await board.openNew()
  type(titleField(), 'Plan the offsite')
  await press('Create task')
  refuse()
  await settle()
  const again = await restarted({ onCreate: async (_input, key) => void keys.push(key) })
  await again.openNew()
  expect(titleField().value).toBe('Plan the offsite')
  await press('Create task')
  await closed()
  expect(keys).toHaveLength(2)
  expect(keys[1]).toBe(keys[0]!)
  const made = await restarted()
  await made.openNew()
  expect(titleField().value).toBe('')
})

test('words still being typed are there after a restart', async () => {
  const board = await openBoard()
  await board.openNew()
  type(titleField(), 'Plan the offsite')
  type(description(), 'Two days by the sea')
  const again = await restarted()
  await again.openNew()
  expect(titleField().value).toBe('Plan the offsite')
  expect(description().value).toBe('Two days by the sea')
  await press('Cancel')
  await closed()
  await again.openTask()
  type(description(), 'A long description')
  const edited = await restarted()
  await edited.openTask()
  expect(description().value).toBe('A long description')
  await press('Cancel')
  await closed()
  const closedBoth = await restarted()
  await closedBoth.openTask()
  expect(description().value).toBe('Say what ships')
})

test('a new task the person closed the panel on stays gone', async () => {
  const board = await openBoard({
    onCreate: async () => Promise.reject(new TypeError('Failed to fetch')),
  })
  await board.openNew()
  type(titleField(), 'Plan the offsite')
  await press('Create task')
  await press('Cancel')
  await closed()
  const again = await restarted()
  await again.openNew()
  expect(titleField().value).toBe('')
})
