import { afterAll, afterEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import type { TaskSummary } from '@adea-ai/types'
import { clearRecordedToasts, recordedTitles } from './toast-recorder'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { AgentTasks } = await import('../../src/agent-tasks')
const { installComposerSendKey, setComposerSendKey } = await import('../../src/composer-send-key')
const { promisesSettled, until } = await import('./until')
const { encodeOctySuggestion } = await import('@adea-ai/types')
const { ApiClientError } = await import('@adea-ai/api-client')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  window.localStorage.clear()
  clearRecordedToasts()
  setSystemTime()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const text = () => document.body.textContent ?? ''
const shows = (copy: string) => until(() => text().includes(copy), `"${copy}"`)
const row = (id: string) => document.querySelector<HTMLButtonElement>(`[data-task-row="${id}"]`)
const rowCount = () => document.querySelectorAll('[data-task-row]').length
const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === name || button.getAttribute('aria-label') === name
  )

// One moment for every task: two made a millisecond apart would be listed newest first, not by id.
const UPDATED_AT = new Date().toISOString()

function task(overrides: Partial<TaskSummary> & Pick<TaskSummary, 'id'>): TaskSummary {
  return {
    title: `Task ${overrides.id}`,
    objective: '',
    lifecycleState: 'in_progress',
    priority: 'normal',
    conversation: { channelId: `c-${overrides.id}` },
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: UPDATED_AT,
    version: 1,
    ...overrides,
  } as TaskSummary
}

type Calls = {
  completed: string[]
  reopened: string[]
  replies: [string, string][]
  created: unknown[]
  followUps: [string, unknown][]
  refreshed: number
}

function source(
  tasks: readonly TaskSummary[],
  options: Partial<{
    state: 'loading' | 'ready' | 'unavailable'
    projects: { id: string; name: string }[]
  }> = {}
) {
  const calls: Calls = {
    completed: [],
    reopened: [],
    replies: [],
    created: [],
    followUps: [],
    refreshed: 0,
  }
  const [list, setList] = createSignal<readonly TaskSummary[]>(tasks)
  const [state, setState] = createSignal(options.state ?? 'ready')
  const [projects, setProjects] = createSignal(options.projects ?? [])
  return {
    calls,
    setList,
    setState,
    setProjects,
    tasks: {
      state,
      list: () => (state() === 'ready' ? list() : undefined),
      refresh: () => void (calls.refreshed += 1),
      projects,
      create: async (input: unknown) => void calls.created.push(input),
      complete: async (entry: TaskSummary) => void calls.completed.push(entry.id),
      reopen: async (entry: TaskSummary) => void calls.reopened.push(entry.id),
      followUp: async (entry: TaskSummary, command: unknown) =>
        void calls.followUps.push([entry.id, command]),
      reply: async (entry: TaskSummary, body: string) => void calls.replies.push([entry.id, body]),
    },
  }
}

const quietClient = {
  getAwaitingLeadTurns: async () => ({ leadTurns: [] }),
  getChannelLeadTurns: async () => ({ leadTurns: [] }),
  getLeadTurnChildren: async () => ({ children: [] }),
  leadTurnEvents: () => undefined,
}

function mount(
  props: Partial<Parameters<typeof AgentTasks>[0]> & { tasks?: ReturnType<typeof source>['tasks'] }
) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentTasks
        client={(props.client ?? quietClient) as never}
        workspaceId="w"
        channelId="c"
        onClose={() => undefined}
        {...props}
      />
    ),
    root
  )
}

test('tasks are grouped: what needs the person first, resolved folded away', async () => {
  const awaiting = {
    ...quietClient,
    getAwaitingLeadTurns: async () => ({ leadTurns: [{ channelId: 'c-ask' }] }),
  }
  const { tasks } = source([
    task({ id: 'work', title: 'Build the sidebar', objective: 'Port the list first' }),
    task({ id: 'review', lifecycleState: 'in_review' }),
    task({ id: 'hold', lifecycleState: 'queued' }),
    task({ id: 'ask' }),
    task({ id: 'done', lifecycleState: 'completed' }),
  ])
  mount({ client: awaiting as never, tasks })
  await until(() => row('ask')?.dataset.taskStatus === 'needs_input', 'the waiting task')
  const important = document.querySelector('[data-task-group="important"]')!
  expect(
    [...important.querySelectorAll<HTMLElement>('[data-task-row]')].map(
      (entry) => entry.dataset.taskRow
    )
  ).toEqual(['ask', 'review', 'work', 'hold'])
  expect(row('work')!.textContent).toContain('Working · Port the list first')
  expect(row('ask')!.textContent).toContain('Needs input · Waiting on you')
  // Resolved starts folded.
  expect(row('done')).toBeNull()
  buttonNamed('Resolved · 1')!.click()
  await until(() => row('done') !== null, 'the resolved task')
})

/** Picks a menu item the way a mouse does: press, release, then the click the release makes. */
const choose = (item: HTMLElement) => {
  for (const type of ['pointerdown', 'pointerup'])
    item.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 }))
  item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
}

const menuItem = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.trim() === name
  )

test('This conversation only leaves the open conversation’s tasks', async () => {
  const { tasks } = source([task({ id: 'here' }), task({ id: 'there' })])
  mount({ tasks, channelId: 'c-here' })
  await until(() => row('there') !== null, 'the list')
  const trigger = document.querySelector<HTMLElement>('[aria-label^="Sort and filter"]')!
  choose(trigger)
  await until(
    () => document.querySelector('[data-task-conversation-scope]') !== null,
    'the filter menu'
  )
  choose(document.querySelector<HTMLElement>('[data-task-conversation-scope]')!)
  await until(() => row('there') === null && row('here') !== null, 'the scoped list')
})

test('Cancel task asks first, then cancels the open task', async () => {
  const cancelled: string[] = []
  const { tasks } = source([task({ id: 'a', title: 'Ship it' })])
  mount({ tasks: { ...tasks, cancel: async (entry: TaskSummary) => cancelled.push(entry.id) } })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => buttonNamed('Task options') !== undefined, 'the task')
  choose(buttonNamed('Task options')!)
  await until(() => menuItem('Cancel task') !== undefined, 'Cancel task')
  choose(menuItem('Cancel task')!)
  await shows('Cancel this task?')
  expect(cancelled).toEqual([])
  buttonNamed('Cancel task')!.click()
  await until(() => cancelled.length === 1, 'the cancel')
  expect(cancelled).toEqual(['a'])
})

const filterResult = () => document.querySelector('[data-task-filter-result][role="status"]')

test('search narrows by title and the chips filter by status', async () => {
  const { tasks } = source([
    task({ id: 'a', title: 'Fix the tooltip' }),
    task({ id: 'b', title: 'Write release notes', lifecycleState: 'in_review' }),
  ])
  mount({ tasks })
  await until(() => row('a') !== null, 'the list')
  buttonNamed('Search tasks')!.click()
  const input = await (async () => {
    await until(() => document.querySelector('input[type="search"]') !== null, 'the search field')
    return document.querySelector<HTMLInputElement>('input[type="search"]')!
  })()
  expect(input.placeholder).toBe('Search tasks')
  input.value = 'release'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => row('a') === null && row('b') !== null, 'the search result')
  expect(filterResult()?.textContent).toBe('1 of 2 tasks')
  input.value = 'no such task'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => filterResult()?.textContent === 'No tasks match', 'the empty result, said')
  input.value = ''
  input.dispatchEvent(new Event('input', { bubbles: true }))
  const chips = document.querySelector('[aria-label="Filter by status"]')!
  ;[...chips.querySelectorAll('button')].find((chip) => chip.textContent === 'Working')!.click()
  await until(() => row('a') !== null && row('b') === null, 'the status filter')
  // Escape closes search and clears it.
  document
    .querySelector('aside[aria-label="Tasks"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => document.querySelector('input[type="search"]') === null, 'search closed')
  await until(() => document.activeElement === buttonNamed('Search tasks'), 'focus on its button')
})

const typeIn = (selector: string, value: string) => {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
  return field
}
const pressEscape = () =>
  document
    .querySelector('aside[aria-label="Tasks"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))

const position = () => document.querySelector('[data-task-detail] header')?.textContent
const picker = () => document.querySelector<HTMLElement>('[data-task-project-picker]')
const choice = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
    (item) => item.textContent?.trim() === 'adea'
  )

test('Escape in a task opened from a search goes back to the search, then closes it', async () => {
  const { tasks } = source([task({ id: 'a', title: 'Fix the tooltip' }), task({ id: 'b' })])
  mount({ tasks })
  await until(() => row('a') !== null, 'the list')
  buttonNamed('Search tasks')!.click()
  await until(() => document.querySelector('input[type="search"]') !== null, 'the search field')
  typeIn('input[type="search"]', 'tooltip')
  await until(() => row('b') === null, 'the search result')
  row('a')!.click()
  await until(() => document.querySelector('[data-task-detail]') !== null, 'the open task')
  pressEscape()
  await until(() => document.querySelector('[data-task-detail]') === null, 'the search again')
  expect(document.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe('tooltip')
  expect(row('b')).toBeNull()
  pressEscape()
  await until(() => document.querySelector('input[type="search"]') === null, 'search closed')
})

const searchField = () => document.querySelector<HTMLInputElement>('input[type="search"]')
/** Whether the panel took it. */
const escapeIn = (element: Element, isComposing = false) => {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  Object.defineProperty(event, 'isComposing', { value: isComposing })
  element.dispatchEvent(event)
  return event.defaultPrevented
}

test('Escape in the panel leaves its search alone when it is not meant for it', async () => {
  const { tasks } = source([task({ id: 'a' })])
  mount({ tasks })
  await until(() => row('a') !== null, 'the list')
  buttonNamed('Search tasks')!.click()
  await until(() => document.querySelector('input[type="search"]') !== null, 'the search field')
  // An input method cancels its composition with it.
  typeIn('input[type="search"]', 'かい')
  expect(escapeIn(searchField()!, true)).toBe(false)
  await promisesSettled()
  expect(searchField()?.value).toBe('かい')
  // A message's thread open over the list is what closes, which is its host's to do.
  const thread = document.createElement('textarea')
  document.querySelector('[data-message-thread-host]')!.append(thread)
  expect(escapeIn(thread)).toBe(false)
  await promisesSettled()
  expect(searchField()?.value).toBe('かい')
  expect(escapeIn(searchField()!)).toBe(true)
})

const steps = () =>
  [...document.querySelectorAll<HTMLElement>('[data-task-step-list] > li')].map(
    (step) => `${step.dataset.taskStep}:${step.textContent?.trim().split('\n')[0]}`
  )

test('a task opens in place of the list with its steps, and Back returns to the list', async () => {
  const { tasks } = source([task({ id: 'a', title: 'Ship it', objective: 'All the steps' })])
  const plan = {
    kind: 'plan.observed',
    seq: 1,
    payload: {
      items: [
        { id: 's1', title: 'Read the code', status: 'completed' },
        { id: 's2', title: 'Rename threads', status: 'completed' },
        {
          id: 's3',
          title: 'Build the list',
          status: 'in_progress',
          description: `Port the rows first. ${'Then the groups and the filters. '.repeat(6)}`,
        },
        { id: 's4', title: 'Mock it up', status: 'pending' },
      ],
    },
  }
  const client = {
    ...quietClient,
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'i1', state: 'running', dispatchId: 'd1', messageId: 'm1' }],
    }),
    leadTurnEvents: () => ({
      events: async () => ({ events: [plan], nextSeq: 1, complete: true }),
    }),
  }
  mount({ client: client as never, tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => document.querySelector('[data-task-step-list] li') !== null, 'the steps')
  const list = document.querySelector<HTMLElement>('.workspace-tasks__list')!
  expect(list.hasAttribute('data-hidden')).toBe(true)
  expect(steps().map((step) => step.split(':')[0])).toEqual(['done', 'current', 'upcoming'])
  // Where a step stands is said, not only drawn as a ring.
  expect(
    [...document.querySelectorAll('[data-task-step-status]')].map((e) => e.textContent)
  ).toEqual(['Done', 'In progress', 'Not started'])
  // A long step detail folds to two lines behind Show more.
  buttonNamed('Show more')!.click()
  await until(() => buttonNamed('Show less') !== undefined, 'the unfolded detail')
  buttonNamed('1 earlier step')!.click()
  await until(() => steps().length === 4, 'the earlier steps')
  buttonNamed('All tasks')!.click()
  await until(() => !list.hasAttribute('data-hidden'), 'the list again')
})

test('a finished task is marked done, and a reply goes to its conversation', async () => {
  const { tasks, calls } = source([task({ id: 'a', lifecycleState: 'in_review' })])
  mount({ tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => buttonNamed('Mark as done') !== undefined, 'Mark as done')
  buttonNamed('Mark as done')!.click()
  await until(() => calls.completed.length === 1, 'the completion')
  const reply = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to task"]')!
  reply.value = 'Looks good, ship it'
  reply.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  reply.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await until(() => calls.replies.length === 1, 'the reply')
  expect(calls.replies).toEqual([['a', 'Looks good, ship it']])
})

test('a reply follows the chosen send key and leaves an input method its Enter', async () => {
  const { tasks, calls } = source([task({ id: 'a', lifecycleState: 'in_review' })])
  mount({ tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => document.querySelector('[aria-label="Reply to task"]') !== null, 'the reply')
  const reply = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to task"]')!
  reply.value = 'Looks good'
  reply.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  const press = (init: KeyboardEventInit) =>
    reply.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })
    )
  // Safari's Enter that commits a candidate says only this, after the composition ended.
  press({ keyCode: 229 } as KeyboardEventInit)
  await promisesSettled()
  expect(calls.replies).toEqual([])
  const stop = installComposerSendKey()
  setComposerSendKey('mod-enter')
  try {
    // Left to the browser, which breaks the line.
    expect(press({})).toBe(true)
    await promisesSettled()
    expect(calls.replies).toEqual([])
    press({ ctrlKey: true })
    await until(() => calls.replies.length === 1, 'the reply')
  } finally {
    setComposerSendKey('enter')
    stop()
  }
})

test('Next from a task the filters leave out opens the first one shown', async () => {
  const { tasks } = source([
    task({ id: 'a' }),
    task({ id: 'b', lifecycleState: 'in_review' }),
    task({ id: 'c', lifecycleState: 'in_review' }),
  ])
  mount({ tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => position()?.includes('Important · 3 of 3') === true, 'its place in the list')
  buttonNamed('Search tasks')!.click()
  await until(() => buttonNamed('Ready for review') !== undefined, 'the status chips')
  buttonNamed('Ready for review')!.click()
  await until(() => row('a') === null, 'the filtered list')
  expect(position()?.trim()).toBe('Important')
  buttonNamed('Next task')!.click()
  await until(() => document.querySelector('[data-task-detail="b"]') !== null, 'the first shown')
  expect(position()).toContain('Important · 1 of 2')
})

test('Add a task creates one in the chosen project', async () => {
  const { tasks, calls } = source([], {
    projects: [
      { id: 'p1', name: 'adea' },
      { id: 'p2', name: 'ui' },
    ],
  })
  mount({ tasks })
  await shows('No tasks yet.')
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Add a task"]')!
  input.value = 'Polish the tooltips'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => calls.created.length === 1, 'the new task')
  expect(calls.created).toEqual([{ title: 'Polish the tooltips' }])
  await until(() => input.value === '', 'the cleared draft')
})

test('a project filter ends with its project, and stays clearable on the last one', async () => {
  const { tasks, calls, setList, setProjects } = source(
    [task({ id: 'a', projectId: 'p1' }), task({ id: 'b', projectId: 'p2' })],
    {
      projects: [
        { id: 'p1', name: 'adea' },
        { id: 'p2', name: 'ui' },
      ],
    }
  )
  mount({ tasks })
  await until(() => row('b') !== null, 'the list')
  picker()!.click()
  await until(() => choice() !== undefined, 'the projects')
  choice()!.click()
  await until(() => row('b') === null, 'the filtered list')
  // Its last sibling archived: the picker still says what the list is filtered by.
  setProjects([{ id: 'p1', name: 'adea' }])
  await promisesSettled()
  expect(picker()?.textContent).toContain('adea')
  // Another workspace: its tasks show, and a new one is not filed under the project left behind.
  setProjects([
    { id: 'q1', name: 'notes' },
    { id: 'q2', name: 'site' },
  ])
  setList([task({ id: 'z' })])
  await until(() => row('z') !== null, 'the other workspace’s tasks')
  expect(picker()?.textContent).toContain('All projects')
  const field = typeIn('input[aria-label="Add a task"]', 'Water the plants') as HTMLInputElement
  await promisesSettled()
  field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => calls.created.length === 1, 'the new task')
  expect(calls.created).toEqual([{ title: 'Water the plants' }])
})

const replyField = () => document.querySelector<HTMLTextAreaElement>('textarea')

test('a reply stays with its task, and a failure is told after the task was left', async () => {
  clearRecordedToasts()
  const { tasks } = source([task({ id: 'a' }), task({ id: 'b' })])
  const sent: { text: string; done: () => void; fail: (error: Error) => void }[] = []
  const reply = (_task: TaskSummary, body: string) =>
    new Promise<void>((done, fail) => sent.push({ text: body, done, fail }))
  mount({ tasks: { ...tasks, reply } })
  await until(() => row('a') !== null, 'the list')
  const open = async (id: string) => {
    row(id)!.click()
    await until(() => document.querySelector(`[data-task-detail="${id}"]`) !== null, `task ${id}`)
  }
  await open('a')
  typeIn('textarea', 'half a thought')
  await promisesSettled()
  pressEscape()
  await until(() => replyField() === null, 'the list again')
  await open('b')
  expect(replyField()!.value).toBe('')
  buttonNamed('All tasks')!.click()
  await until(() => replyField() === null, 'the list again')
  await open('a')
  expect(replyField()!.value).toBe('half a thought')
  // Sent, then left before the answer: reopened, it is still on its way and not sent twice.
  buttonNamed('Send reply')!.click()
  await until(() => sent.length === 1, 'the reply')
  buttonNamed('All tasks')!.click()
  await until(() => replyField() === null, 'the list again')
  await open('a')
  replyField()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await promisesSettled()
  expect(sent).toHaveLength(1)
  buttonNamed('All tasks')!.click()
  await until(() => replyField() === null, 'the list again')
  sent[0]!.fail(new Error('offline'))
  await until(
    () => recordedTitles().includes('Your reply could not be sent. Try again.'),
    'the failure'
  )
  await open('a')
  expect(replyField()!.value).toBe('half a thought')
  buttonNamed('Send reply')!.click()
  await until(() => sent.length === 2, 'the second try')
  sent[1]!.done()
  await until(() => replyField()!.value === '', 'the sent reply')
})

test('adding a task and sending a reply keep the keyboard in their field', async () => {
  const { tasks } = source([task({ id: 'a' })])
  const pending: (() => void)[] = []
  const wait = () => new Promise<void>((done) => pending.push(done))
  mount({ tasks: { ...tasks, create: wait, reply: wait } })
  await until(() => row('a') !== null, 'the list')
  const add = typeIn('input[aria-label="Add a task"]', 'Water the plants') as HTMLInputElement
  await promisesSettled()
  add.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => pending.length === 1, 'the task being added')
  await promisesSettled()
  // A browser moves focus off a field that is disabled, so it is held read-only instead.
  expect([add.disabled, add.readOnly]).toEqual([false, true])
  pending[0]!()
  await until(() => add.value === '' && !add.readOnly, 'the added task')
  row('a')!.click()
  await until(() => document.querySelector('textarea') !== null, 'the open task')
  const reply = typeIn('textarea', 'Go on') as HTMLTextAreaElement
  await promisesSettled()
  buttonNamed('Send reply')!.click()
  await until(() => pending.length === 2, 'the reply being sent')
  await promisesSettled()
  expect([reply.disabled, reply.readOnly]).toEqual([false, true])
  pending[1]!()
  await until(() => reply.value === '' && !reply.readOnly, 'the sent reply')
})

test('loading and unavailable reads say so, and Retry reads again', async () => {
  const { tasks, setState, calls } = source([], { state: 'loading' })
  mount({ tasks })
  await until(() => document.querySelector('[aria-label="Loading tasks"]') !== null, 'the skeleton')
  setState('unavailable')
  await shows('Tasks could not be read right now.')
  buttonNamed('Retry')!.click()
  expect(calls.refreshed).toBe(1)
})

test('the expand button switches to the full-size view and remembers it', async () => {
  const { tasks } = source([task({ id: 'a' })])
  mount({ tasks })
  await until(() => row('a') !== null, 'the list')
  const panel = document.querySelector<HTMLElement>('aside[aria-label="Tasks"]')!
  expect(panel.hasAttribute('data-expanded')).toBe(false)
  expect(document.querySelector('[role="separator"]')).not.toBeNull()
  buttonNamed('Expand tasks to full size')!.click()
  await until(() => panel.hasAttribute('data-expanded'), 'the full-size view')
  expect(window.localStorage.getItem('adea:agent-tasks-expanded:v1')).toBe('1')
  // Full size: no resize edge, and an empty detail beside the list until a task is picked.
  expect(document.querySelector('[role="separator"]')).toBeNull()
  await shows('Pick a task to see its steps.')
  row('a')!.click()
  await until(() => document.querySelector('[data-task-detail="a"]') !== null, 'the detail')
  expect(document.querySelector('.workspace-tasks__list')!.hasAttribute('data-hidden')).toBe(false)
})

test('a re-read list redraws a changed task and one whose turn moved on', async () => {
  const kept = task({ id: 'kept' })
  const { tasks, setList } = source([kept, task({ id: 'b', title: 'Before' })])
  mount({ tasks })
  await until(() => row('b') !== null, 'the list')
  const rows = [row('kept'), row('b')]
  setList([kept, task({ id: 'b', title: 'After' })])
  await until(() => row('b')!.textContent!.includes('After'), 'the changed row')
  expect([row('kept'), row('b')]).toEqual(rows)
  setList([{ ...kept, lifecycleState: 'in_review' }, task({ id: 'b', title: 'After' })])
  await until(() => row('kept')?.dataset.taskStatus === 'ready_for_review', 'the moved row')
})

test('a long list mounts a page of rows and adds the next as its end comes near', async () => {
  const ends: (() => void)[] = []
  const original = globalThis.IntersectionObserver
  globalThis.IntersectionObserver = class {
    constructor(notify: (entries: unknown[]) => void) {
      ends.push(() => notify([{ isIntersecting: true }]))
    }
    observe() {}
    disconnect() {}
  } as never
  try {
    const { tasks } = source(Array.from({ length: 90 }, (_, index) => task({ id: `t${index}` })))
    mount({ tasks })
    await until(() => rowCount() === 40 && ends.length === 1, 'the first page')
    // The count is the group's, not the page's.
    expect(text()).toContain('Important · 90')
    ends.at(-1)!()
    await until(() => rowCount() === 80 && ends.length === 2, 'the second page')
    ends.at(-1)!()
    await until(() => rowCount() === 90, 'the whole list')
    expect(document.querySelector('[data-task-group-end]')).toBeNull()
  } finally {
    globalThis.IntersectionObserver = original
  }
})

test('Open conversation at full size shows the conversation beside the sidebar', async () => {
  window.localStorage.setItem('adea:agent-tasks-expanded:v1', '1')
  const opened: string[] = []
  const { tasks } = source([task({ id: 'a' })])
  mount({ tasks, onOpenConversation: (channelId) => void opened.push(channelId) })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => buttonNamed('Task options') !== undefined, 'the open task')
  buttonNamed('Task options')!.click()
  await until(() => menuItem('Open conversation') !== undefined, 'its options')
  menuItem('Open conversation')!.click()
  await until(() => opened.length === 1, 'the conversation')
  expect(opened).toEqual(['c-a'])
  await promisesSettled()
  expect(document.querySelector('aside[aria-label="Tasks"]')!.hasAttribute('data-expanded')).toBe(
    false
  )
})

const word = (id: string) => row(id)!.querySelector('[data-task-status-word]')!.className

test('the marked task’s status word does not take its low-contrast colour', async () => {
  const { tasks } = source([task({ id: 'c' }), task({ id: 'other' })])
  mount({ tasks, channelId: 'c-c' })
  await until(() => row('c') !== null, 'the list')
  expect([word('c'), word('other')]).toEqual(['text-foreground', 'text-info'])
})

test('the conversation open in Agent view marks its task', async () => {
  const { tasks } = source([task({ id: 'a' }), task({ id: 'b', conversation: { channelId: 'c' } })])
  mount({ tasks })
  await until(() => row('b') !== null, 'the list')
  expect(row('b')!.getAttribute('aria-current')).toBe('true')
  expect(row('a')!.getAttribute('aria-current')).toBeNull()
})

test('approval requests and memory proposals sit above the tasks', async () => {
  const { tasks } = source([])
  mount({
    tasks,
    isOwner: true,
    approvals: {
      requests: [{ id: 'r', kind: 'device', name: 'Pixel 9', code: 'ABCD' }],
      onApprove: async () => undefined,
      onDeny: async () => undefined,
    },
  })
  await shows('No tasks yet.')
  const body = document.querySelector('[data-tasks-body]')!
  expect(body.firstElementChild?.querySelector('section')?.getAttribute('aria-label')).toBe(
    'Requests'
  )
})

const { MachineNotConnectedError } = await import('@adea-ai/api-client')
const { LeadQuestionAnswerError } = await import('@adea-ai/api-client/relay-lead')

const REQUEST = 'pi-question:0123456789abcdef0123456789abcdef'
const questionEvent = {
  schemaVersion: 1,
  eventId: 'lead-q',
  runtimeSessionId: 'pi-lead:d1',
  harnessRunId: 'd1',
  generation: 1,
  seq: '1',
  occurredAt: '2026-10-31T10:00:00.000Z',
  receivedAt: '2026-10-31T10:00:00.000Z',
  source: 'native',
  sourceEventId: 'pi-1',
  confidence: 'authoritative',
  classification: 'workspace_private',
  kind: 'question.requested',
  payload: {
    schemaVersion: 1,
    requestId: REQUEST,
    eligibility: { eligible: true, command: 'pi-durable.lead.question-answer' },
    questions: [{ id: 'branch', prompt: 'Which branch?', required: true, kind: 'text' }],
  },
}

test('a question its turn ended without an answer to takes no answer', async () => {
  const client = {
    ...quietClient,
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'i1', state: 'timed_out', dispatchId: 'd1', messageId: 'm1' }],
    }),
    leadTurnEvents: () => ({
      events: async () => ({ events: [questionEvent], nextSeq: 1, complete: true }),
    }),
    answerLeadQuestion: async () => ({}),
  }
  const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
  mount({ client: client as never, tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => document.body.textContent!.includes('Which branch?'), 'the question')
  await promisesSettled()
  expect(
    document.querySelector<HTMLTextAreaElement>('textarea[id$="-branch-text"]')?.disabled
  ).toBe(true)
})

async function mountQuestion(answerLeadQuestion: (...args: unknown[]) => Promise<unknown>) {
  const client = {
    ...quietClient,
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'i1', state: 'running', dispatchId: 'd1', messageId: 'm1' }],
    }),
    leadTurnEvents: () => ({
      events: async () => ({ events: [questionEvent], nextSeq: 1, complete: true }),
    }),
    answerLeadQuestion,
  }
  const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
  mount({ client: client as never, tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(
    () => document.querySelector('[data-slot="questionnaire"] textarea') !== null,
    'the questionnaire'
  )
  const form = document.querySelector('[data-slot="questionnaire"]')!
  const field = form.querySelector('textarea')!
  field.value = 'main'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  const submit = [...form.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Submit answer')
  )!
  return { form, submit }
}

test('a reply typed to a waiting task answers its question instead of queueing behind it', async () => {
  const calls: unknown[][] = []
  await mountQuestion(async (...args) => {
    calls.push(args)
    return {}
  })
  const field = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to task"]')!
  field.value = 'main'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await until(() => calls.length === 1, 'the sent answer')
  expect(calls[0]![1]).toMatchObject({
    requestId: REQUEST,
    answers: [{ questionId: 'branch', text: 'main' }],
  })
  await until(() => field.value === '', 'the cleared reply')
})

test("the lead's question is answered on its machine for the task's turn", async () => {
  const calls: unknown[] = []
  const { form, submit } = await mountQuestion(async (...args) => {
    calls.push(args)
    return {}
  })
  // The step waiting on the person is the one the question hangs under.
  expect(form.closest('[data-task-step]')?.getAttribute('data-task-step')).toBe('waiting')
  submit.click()
  await until(() => calls.length === 1, 'the sent answer')
  expect(calls).toEqual([
    [
      'w',
      {
        dispatchId: 'd1',
        messageId: 'm1',
        requestId: REQUEST,
        answers: [{ questionId: 'branch', text: 'main' }],
        question: questionEvent.payload,
      },
    ],
  ])
})

for (const [label, error, words] of [
  [
    'not pending',
    new LeadQuestionAnswerError('PI_QUESTION_NOT_PENDING', 409),
    'This question was already answered or closed.',
  ],
  [
    'deadline expired',
    new LeadQuestionAnswerError('PI_LEAD_DEADLINE_EXPIRED', 409),
    'This turn ran out of time before it could take your answer.',
  ],
  [
    'conflict',
    new LeadQuestionAnswerError('PI_LEAD_COMMAND_CONFLICT', 409),
    'This question already has a different answer.',
  ],
  [
    'invalid',
    new LeadQuestionAnswerError('PI_QUESTION_ANSWER_INVALID', 0),
    'Check your answer and try again.',
  ],
  // The desktop bridge passes the refusal's code as the message alone.
  [
    'not pending, from this computer',
    new Error('PI_QUESTION_NOT_PENDING'),
    'This question was already answered or closed.',
  ],
  ['no machine', new MachineNotConnectedError(), 'Connect one of your machines to answer.'],
  ['anything else', new Error('socket closed'), 'Your answer could not be sent. Try again.'],
] as const) {
  test(`a refused answer (${label}) says what happened in plain words`, async () => {
    const { form, submit } = await mountQuestion(async () => {
      throw error
    })
    clearRecordedToasts()
    submit.click()
    // The refusal is a toast over the view, not a line pushing the form down.
    await until(() => recordedTitles().includes(words), 'the refusal')
    expect(form.querySelector('[role="alert"]')).toBeNull()
  })
}

test('the answer is sent once while it is sending', async () => {
  let calls = 0
  const { submit } = await mountQuestion(() => {
    calls += 1
    return new Promise(() => undefined)
  })
  submit.click()
  submit.click()
  await until(() => submit.disabled, 'the form closed while sending')
  submit.click()
  await promisesSettled()
  expect(submit.disabled).toBe(true)
  expect(calls).toBe(1)
})

const digest = `sha256:${'a'.repeat(64)}`
const approvalClient = (answered: unknown[], payload: object = {}, client: object = {}) =>
  ({
    ...quietClient,
    ...client,
    getChannelLeadTurns: async () => ({
      leadTurns: [
        {
          intentId: 'i1',
          state: 'awaiting_input',
          runtimeSessionId: 's1',
          dispatchId: `dispatch_${'b'.repeat(32)}`,
          messageId: 'm1',
        },
      ],
    }),
    getLeadTurnChildren: async () => ({ children: [], nextCursor: null }),
    leadTurnEvents: () => ({
      events: async () => ({
        events: [
          {
            kind: 'approval.requested',
            seq: 1,
            payload: {
              requestId: 'ap1',
              prompt: 'Push the release tag',
              effectDigest: digest,
              eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
              ...payload,
            },
          },
        ],
        nextSeq: 1,
        complete: true,
      }),
    }),
    answerLeadApproval: async (...args: unknown[]) => {
      answered.push(args)
      return { decision: 'approve' }
    },
  }) as never

test.each([
  ['the owner approves the task’s pending effect', true],
  ['a member sees the pending effect without controls', false],
])('%s', async (_name, isOwner) => {
  const answered: unknown[] = []
  const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
  mount({ client: approvalClient(answered), tasks, isOwner })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(
    () => document.querySelector('[aria-label="Waiting for approval"]') !== null,
    'the pending effect'
  )
  const waiting = document.querySelector('[aria-label="Waiting for approval"]')!
  expect(waiting.textContent).toContain('Push the release tag')
  const approve = waiting.querySelector<HTMLButtonElement>('button[aria-label^="Allow once"]')
  if (!isOwner) {
    expect(approve).toBeNull()
    expect(waiting.textContent).toContain('Waiting for the workspace owner to approve or deny.')
    return
  }
  approve!.click()
  await until(() => answered.length === 1, 'the approval')
  expect(answered).toEqual([
    [
      'w',
      {
        dispatchId: `dispatch_${'b'.repeat(32)}`,
        approvalId: 'ap1',
        effectDigest: digest,
        decision: 'approve',
      },
    ],
  ])
})

test('a message queued behind a waiting turn does not hide what the turn asks', async () => {
  const answered: unknown[] = []
  const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
  const client = approvalClient(answered) as unknown as {
    getChannelLeadTurns: () => Promise<{ leadTurns: object[] }>
  }
  mount({
    client: {
      ...client,
      getChannelLeadTurns: async () => ({
        leadTurns: [
          { intentId: 'i2', state: 'blocked', reasonCode: 'CONVERSATION_BUSY', messageId: 'm2' },
          ...(await client.getChannelLeadTurns()).leadTurns,
        ],
      }),
    } as never,
    tasks,
    isOwner: true,
  })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(
    () => document.querySelector('[aria-label="Waiting for approval"]') !== null,
    'the pending effect'
  )
  document
    .querySelector<HTMLButtonElement>(
      '[aria-label="Waiting for approval"] button[aria-label^="Allow once"]'
    )!
    .click()
  await until(() => answered.length === 1, 'the approval')
  expect(answered[0]).toMatchObject(['w', { dispatchId: `dispatch_${'b'.repeat(32)}` }])
})

const waitingTurn = (id: string) => ({
  channelId: `c-${id}`,
  intentId: `i-${id}`,
  messageId: `m-${id}`,
  dispatchId: `d-${id}`,
})

test('a waiting task shows what is asked, read from its machine', async () => {
  const { tasks } = source([task({ id: 'ask' }), task({ id: 'far' })])
  mount({
    client: {
      ...quietClient,
      getAwaitingLeadTurns: async () => ({ leadTurns: [waitingTurn('ask'), waitingTurn('far')] }),
      getLeadTurnStatus: async () => ({ leadTurn: { state: 'awaiting_input' } }),
      leadTurnEvents: (_workspace: string, { dispatchId }: { dispatchId: string }) =>
        dispatchId === 'd-ask'
          ? {
              events: async (after: number) => ({
                events: after
                  ? []
                  : [
                      {
                        kind: 'question.requested',
                        payload: {
                          requestId: 'r',
                          questions: [{ id: 'q', prompt: 'Which branch?' }],
                        },
                      },
                    ],
                nextSeq: 1,
                complete: false,
              }),
            }
          : undefined,
    } as never,
    tasks,
  })
  await until(() => row('ask')?.textContent?.includes('Which branch?') === true, 'the question')
  expect(row('far')?.textContent).toContain('Waiting on you')
})

test.each([
  ['timed_out', 'one read'],
  ['running', 'one read'],
  ['timed_out', 'the older reads'],
  ['running', 'the older reads'],
])(
  'an old request is cleared once its machine says the turn is %s (%s)',
  async (state, reading) => {
    const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
    let reads = 0
    // Adea's record still says awaiting_input: nobody read the turn since its request ran out.
    mount({
      client: approvalClient(
        [],
        {},
        {
          getAwaitingLeadTurns: async () => ({ leadTurns: [{ channelId: 'c', intentId: 'i1' }] }),
          ...(reading === 'one read'
            ? {
                getFollowedLeadTurns: async () => ({
                  leadTurns: [{ channelId: 'c', intentId: 'i1', state: 'awaiting_input' }],
                  latest: [],
                }),
              }
            : {}),
          getLeadTurnStatus: async () => {
            reads += 1
            return {
              leadTurn: {
                intentId: 'i1',
                state,
                runtimeSessionId: 's1',
                dispatchId: `dispatch_${'b'.repeat(32)}`,
                messageId: 'm1',
              },
            }
          },
        }
      ),
      tasks,
      isOwner: true,
    })
    await until(() => row('a') !== null && reads > 0, 'the list, settled on its machine')
    row('a')!.click()
    await until(() => reads > 1, 'the turn read on its machine')
    await promisesSettled()
    expect(document.querySelector('[aria-label="Waiting for approval"]')).toBeNull()
    expect(document.querySelector('[data-task-step="waiting"]')).toBeNull()
  }
)

test('a request whose turn ran out of time is not asked any more', async () => {
  const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
  const ended = {
    getChannelLeadTurns: async () => ({
      leadTurns: [
        {
          intentId: 'i1',
          state: 'timed_out',
          runtimeSessionId: 's1',
          dispatchId: `dispatch_${'b'.repeat(32)}`,
          messageId: 'm1',
        },
      ],
    }),
  }
  let reads = 0
  const client = approvalClient([], {}, {}) as unknown as {
    leadTurnEvents: () => { events: () => Promise<unknown> }
  }
  const events = client.leadTurnEvents()
  mount({
    client: {
      ...client,
      ...ended,
      leadTurnEvents: () => ({
        events: () => {
          reads += 1
          return events.events()
        },
      }),
    } as never,
    tasks,
    isOwner: true,
  })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => reads > 0, 'the events')
  await promisesSettled()
  expect(document.querySelector('[aria-label="Waiting for approval"]')).toBeNull()
})

test('a question whose turn was stopped no longer waits on the person', async () => {
  const { tasks } = source([task({ id: 'a', lifecycleState: 'in_review' })])
  const client = {
    ...quietClient,
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'i1', state: 'cancelled', dispatchId: 'd1', messageId: 'm1' }],
    }),
    leadTurnEvents: () => ({
      events: async () => ({ events: [questionEvent], nextSeq: 1, complete: true }),
    }),
  }
  mount({ client: client as never, tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await shows('The agent has a question')
  expect(text().toLowerCase()).not.toContain('waiting on you')
  // Without a turn to answer, the question is only read.
  expect(buttonNamed('Submit answer')!.hasAttribute('aria-describedby')).toBe(true)
})

test('a machine change names its machine from the workspace’s machines', async () => {
  const answered: unknown[] = []
  const reads: string[] = []
  const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
  const client = approvalClient(
    answered,
    {
      prompt: 'Type into a terminal on a machine: "ls"',
      standingRule: {
        tool: 'octy-machines',
        action: 'peer.terminal.write',
        scope: 'machine:node_ab12',
        label: 'Type into a terminal on this machine',
        short: 'type into a terminal here',
      },
    },
    {
      listRuntimeNodes: async (workspaceId: string) => {
        reads.push(workspaceId)
        return {
          nodes: [
            {
              controlPlaneRuntimeNodeRefId: 'node_ab12',
              displayName: 'Studio Mac',
              pairingState: 'paired',
            },
          ],
        }
      },
    }
  )
  mount({ client, tasks, isOwner: true })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await shows('Type into a terminal on Studio Mac: "ls"')
  expect(text()).not.toContain('on a machine')
  expect(reads).toEqual(['w'])
  buttonNamed('Allow once: Type into a terminal on Studio Mac: "ls"')!.click()
  await until(() => answered.length === 1, 'the approval')
  expect(answered[0]).toMatchObject(['w', { approvalId: 'ap1', effectDigest: digest }])
})

const memoryProposal = (state: 'pending_approval' | 'reconciliation_required') =>
  ({
    record: {
      proposal: {
        contract_version: 'cortana.memory-proposal.v1',
        proposal_id: 'p1',
        mapping_ref: 'map_1',
        principal_ref: 'agent-a',
        project_ref: 'proj-a',
        idempotency_key: 'p1',
        content_type: 'semantic',
        title: 'Release host',
        content: 'The release deploy runs from the staging host.',
        provenance: {},
        acl: ['proj-a'],
        created_at: '2026-10-31T00:00:00Z',
        expires_at: '2026-11-02T00:00:00Z',
        proposal_digest: 'c'.repeat(64),
      },
      state: { state },
      updated_at: '2026-10-31T00:00:00Z',
    },
  }) as never

test.each([
  [true, 'Save memory: Release host'],
  [false, undefined],
] as const)(
  'Cortana memory proposals sit with the approvals while the add-on is active (owner %p)',
  async (isOwner, saveLabel) => {
    const decided: string[] = []
    const { tasks } = source([])
    mount({
      tasks,
      isOwner,
      approvals: {
        requests: [{ id: 'r', kind: 'machine', name: 'Pixel 9', code: 'ABCD' }],
        onApprove: async () => undefined,
        onDeny: async () => undefined,
      },
      memoryProposals: {
        proposals: [memoryProposal('pending_approval')],
        onDecide: async (_view, decision) => {
          decided.push(decision)
        },
        onReconcile: async () => undefined,
      },
    })
    await shows('No tasks yet.')
    const body = document.querySelector('[data-tasks-body]')!
    const sections = [...body.querySelectorAll('section[aria-label]')].map((section) =>
      section.getAttribute('aria-label')
    )
    expect(sections.slice(0, 2)).toEqual(['Requests', 'Memories to review'])
    const save = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Save memory: Release host"]'
    )
    if (saveLabel) {
      save!.click()
      await until(() => decided.length === 1, 'the saved memory')
      expect(decided).toEqual(['approved'])
    } else {
      expect(save).toBeNull()
      expect(body.textContent).toContain('Waiting for the workspace owner.')
      expect(body.textContent).not.toContain('Waiting for your approval')
    }
  }
)

test('without the Cortana add-on there is no memory review', async () => {
  mount({ tasks: source([]).tasks, isOwner: true })
  await shows('No tasks yet.')
  expect(document.querySelector('[aria-label="Memories to review"]')).toBeNull()
})

const mountAtWidth = (narrow: boolean) => {
  window.matchMedia = ((query: string) =>
    ({ matches: narrow && query === '(max-width: 48rem)' }) as MediaQueryList) as never
  let closed = 0
  mount({ tasks: source([]).tasks, onClose: () => (closed += 1) })
  return () => closed
}

test('over a narrow conversation Tasks takes focus and Escape closes it; docked it ignores Escape', async () => {
  const realMatchMedia = window.matchMedia
  try {
    const closedNarrow = mountAtWidth(true)
    await until(
      () => document.activeElement === document.querySelector('aside[aria-label="Tasks"]'),
      'the focused panel'
    )
    const panel = document.querySelector<HTMLElement>('aside[aria-label="Tasks"]')!
    panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closedNarrow()).toBe(1)
    dispose?.()
    document.body.innerHTML = ''

    const closedWide = mountAtWidth(false)
    await shows('No tasks yet.')
    const docked = document.querySelector<HTMLElement>('aside[aria-label="Tasks"]')!
    expect(document.activeElement).not.toBe(docked)
    docked.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closedWide()).toBe(0)
  } finally {
    window.matchMedia = realMatchMedia
  }
})

test.each(['batched', 'legacy'])('%s waiting task poll lifecycle', async (mode) => {
  const { ViewActiveProvider } = await import('../../src/view-active')
  const polls = new Map<unknown, () => void>()
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = ((handler: () => void, ms?: number) => {
    const id = realSetInterval(handler, 1_000_000)
    if (ms === 15_000) polls.set(id, handler)
    return id
  }) as typeof setInterval
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    polls.delete(id)
    realClearInterval(id)
  }) as typeof clearInterval
  const tick = async () => {
    for (const poll of polls.values()) poll()
    await promisesSettled()
  }
  const reads: string[] = []
  const client = {
    ...quietClient,
    getAwaitingLeadTurns: async () => {
      reads.push('legacy')
      return { leadTurns: [] }
    },
    getFollowedLeadTurns:
      mode === 'batched'
        ? async () => {
            reads.push('batched')
            return { leadTurns: [], latest: [] }
          }
        : undefined,
  }
  const [active, setActive] = createSignal(true)
  const { tasks } = source([])
  const root = document.createElement('div')
  document.body.append(root)
  try {
    dispose = render(
      () => (
        <ViewActiveProvider value={active}>
          <AgentTasks
            client={client as never}
            workspaceId="w"
            channelId="c"
            tasks={tasks}
            onClose={() => undefined}
          />
        </ViewActiveProvider>
      ),
      root
    )
    await until(() => reads.length === 1 && polls.size === 1, 'the first read and its poll')
    await tick()
    expect(reads).toEqual([mode, mode])

    setActive(false)
    await until(() => polls.size === 0, 'the poll stopped')
    await tick()
    expect(reads).toEqual([mode, mode])

    setActive(true)
    await until(() => reads.length === 3 && polls.size === 1, 'the read on showing')
    await tick()
    expect(reads).toEqual([mode, mode, mode, mode])

    dispose()
    dispose = undefined
    await tick()
    expect(polls.size).toBe(0)
    expect(reads).toEqual([mode, mode, mode, mode])
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
})

// Feedback 2026-12-02: "I should be able to resize the thread sidebar just like any other."
test('Tasks is resized on its inner edge and keeps the width', async () => {
  window.localStorage.setItem('adea:agent-tasks-width', '360')
  mount({ tasks: source([]).tasks })
  await promisesSettled()
  const separator = document.querySelector<HTMLElement>('[role="separator"]')
  expect(separator?.getAttribute('aria-label')).toBe('Resize Tasks')
  expect(separator?.getAttribute('aria-valuenow')).toBe('360')
  const panel = document.querySelector<HTMLElement>('.workspace-tasks')!
  expect(panel.style.getPropertyValue('--workspace-tasks-width')).toBe('360px')
})

test('a re-read list keeps the open task, its read and its draft', async () => {
  let reads = 0
  const client = {
    ...quietClient,
    // The detail's read (the sidebar's own follow of In progress tasks reads one turn each).
    getChannelLeadTurns: async (_w: string, _c: string, options: { limit: number }) => {
      if (options.limit > 1) reads += 1
      return { leadTurns: [] }
    },
  }
  const { tasks, setList } = source([task({ id: 'a' })])
  mount({ client: client as never, tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => reads === 1, 'the task read')
  const reply = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to task"]')!
  reply.value = 'half a thought'
  reply.dispatchEvent(new Event('input', { bubbles: true }))
  setList([task({ id: 'a', title: 'Renamed elsewhere' })])
  await until(() => text().includes('Renamed elsewhere'), 'the re-read title')
  await promisesSettled()
  expect(document.querySelector('textarea[aria-label="Reply to task"]')).toBe(reply)
  expect(reply.value).toBe('half a thought')
  expect(reads).toBe(1)
})

test('an In progress task whose latest turn finished reads Ready for review', async () => {
  const client = {
    ...quietClient,
    getChannelLeadTurns: async (_w: string, channel: string) => ({
      leadTurns: [{ intentId: 'i', state: channel === 'c-done' ? 'completed' : 'failed' }],
    }),
  }
  const { tasks } = source([task({ id: 'done' }), task({ id: 'stopped' })])
  mount({ client: client as never, tasks })
  await until(() => row('done')?.dataset.taskStatus === 'ready_for_review', 'the finished task')
  await until(() => row('stopped')?.dataset.taskStatus === 'needs_input', 'the stopped task')
})

test('a message queued behind a running turn leaves its task Working', async () => {
  const queued = { intentId: 'i2', state: 'blocked', reasonCode: 'CONVERSATION_BUSY' }
  const running = { intentId: 'i1', state: 'running', dispatchId: `dispatch_${'b'.repeat(32)}` }
  let reads = 0
  const client = {
    ...quietClient,
    getChannelLeadTurns: async (_w: string, channel: string, options: { limit: number }) => {
      reads += 1
      return {
        leadTurns: (channel === 'c-busy' ? [queued, running] : [queued]).slice(0, options.limit),
      }
    },
  }
  const { tasks } = source([task({ id: 'busy' }), task({ id: 'refused' })])
  mount({ client: client as never, tasks })
  await until(() => row('refused')?.dataset.taskStatus === 'needs_input', 'the turn nothing holds')
  await until(() => reads === 4, 'the turns behind them')
  await promisesSettled()
  expect(row('busy')?.dataset.taskStatus).toBe('working')
})

test('a reply puts a finished In progress task back to Working at once', async () => {
  let state = 'completed'
  const client = {
    ...quietClient,
    getChannelLeadTurns: async () => ({ leadTurns: [{ intentId: 'i', state }] }),
  }
  const { tasks } = source([task({ id: 'a' })])
  mount({ client: client as never, tasks: { ...tasks, reply: async () => (state = 'running') } })
  await until(() => row('a')?.dataset.taskStatus === 'ready_for_review', 'the finished task')
  row('a')!.click()
  await until(() => document.querySelector('textarea') !== null, 'the open task')
  typeIn('textarea', 'One more thing')
  await promisesSettled()
  buttonNamed('Send reply')!.click()
  await until(() => row('a')?.dataset.taskStatus === 'working', 'the task at work again')
})

test('a task waiting on its follow-up is On hold, and the follow-up shows and can be dropped', async () => {
  const dueAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString()
  const { tasks, calls } = source([
    task({
      id: 'held',
      title: 'Back up the tweet bot',
      lifecycleState: 'in_review',
      followUps: [
        {
          id: '0b5a3a52-8f3e-4a4c-9a55-0a4a7c8c2f10',
          title: 'Check the first backup in R2',
          dueAt,
          state: 'scheduled',
          author: 'agent',
          createdAt: new Date().toISOString(),
        },
      ],
    }),
  ])
  mount({ tasks })
  await until(() => row('held')?.dataset.taskStatus === 'on_hold', 'the held task')
  expect(row('held')?.textContent).toContain('Next check')
  row('held')!.click()
  await until(() => document.querySelector('[data-task-follow-up="scheduled"]'), 'its follow-up')
  expect(text()).toContain('set by the agent')
  buttonNamed('Cancel follow-up: Check the first backup in R2')!.click()
  await until(() => calls.followUps.length === 1, 'the cancel')
  expect(calls.followUps[0]).toEqual([
    'held',
    { op: 'cancel', followUpId: '0b5a3a52-8f3e-4a4c-9a55-0a4a7c8c2f10' },
  ])
})

// ---- Jobs the lead spun off ----------------------------------------------------------------------
const jobDelegation = `dlg_${'7'.repeat(26)}`
const jobTask = (state: NonNullable<TaskSummary['job']>['state'], lifecycleState = 'in_progress') =>
  task({
    id: 'job',
    title: 'Compare PDF libraries',
    lifecycleState: lifecycleState as TaskSummary['lifecycleState'],
    conversation: { channelId: 'c-main' },
    job: { intentId: 'i-main', delegationId: jobDelegation, role: 'researcher', state },
  })

test("a job's own state says where it stands, not the main chat's turn", async () => {
  const client = {
    ...quietClient,
    // The main chat waits on the person; that is the chat's business, not this job's.
    getAwaitingLeadTurns: async () => ({ leadTurns: [{ channelId: 'c-main' }] }),
    getChannelLeadTurns: async () => ({ leadTurns: [{ intentId: 'i-main', state: 'completed' }] }),
  }
  const { tasks, setList } = source([jobTask('running')])
  mount({ client: client as never, tasks })
  await until(() => row('job')?.dataset.taskStatus === 'working', 'the running job')
  await shows('Researcher · On it')
  setList([jobTask('awaiting_input')])
  await until(() => row('job')?.dataset.taskStatus === 'needs_input', 'the job waiting on you')
  await shows('Researcher · Waiting on you')
  setList([jobTask('completed', 'in_review')])
  await until(() => row('job')?.dataset.taskStatus === 'ready_for_review', 'the finished job')
  await shows('Researcher · Finished, outcome sent to the chat')
  setList([jobTask('completed', 'completed')])
  // Finished: it moves to the folded Resolved group.
  await until(() => row('job') === null && text().includes('Resolved · 1'), 'the finished job')
})

const noEvents = () => ({ events: async () => ({ events: [], nextSeq: 0, complete: true }) })
const focused = () => document.activeElement as HTMLElement
const subtask = () => document.querySelector<HTMLElement>('[data-task-subtasks] button')

test('the keyboard stays with a job and a subtask as they open, and returns with Back', async () => {
  let answer: ((status: unknown) => void) | undefined
  const child = {
    delegationId: jobDelegation,
    childExecutionId: `exe_${'8'.repeat(26)}`,
    role: 'researcher',
    state: 'running',
    awaitingInput: false,
    stopRequested: false,
    acceptedAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:00.000Z',
    revision: 1,
  }
  const turn = { state: 'running', dispatchId: 'd-focus', messageId: 'm-focus' }
  const client = {
    ...quietClient,
    getLeadTurnStatus: () => new Promise((done) => (answer = done)),
    getChannelLeadTurns: async () => ({ leadTurns: [{ ...turn, intentId: 'i-focus-task' }] }),
    getLeadTurnChildren: async () => ({
      childObservations: {
        availability: 'available',
        children: [child],
        totalChildren: 1,
        complete: true,
      },
    }),
    leadTurnEvents: noEvents,
    leadSessionEvents: noEvents,
  }
  const { tasks } = source([jobTask('running'), task({ id: 'a' })])
  mount({ client: client as never, tasks })
  await until(() => row('job') !== null, 'the list')
  row('job')!.click()
  await until(() => focused().tagName === 'H3', 'focus on the loading job')
  await until(() => answer !== undefined, 'the read of its turn')
  answer!({ leadTurn: { ...turn, intentId: 'i-main' } })
  await until(() => document.querySelector('[data-task-job]') !== null, 'the job')
  await until(() => focused().closest('[data-task-job]') !== null, 'focus on the read job')
  pressEscape()
  await until(() => focused() === row('job'), 'focus back on its row')
  row('a')!.click()
  await until(() => subtask() !== null, 'its subtask')
  // Scrolled up in the task: the way back down belongs to the task, not to the subtask over it.
  const body = document.querySelector<HTMLElement>('[data-task-body]')!
  Object.defineProperty(body, 'scrollHeight', { value: 2_000 })
  body.dispatchEvent(new Event('scroll'))
  await until(() => buttonNamed('Scroll to latest') !== undefined, 'the way back down')
  // Its state is part of its name, not only its ring.
  expect(subtask()!.textContent).toContain('running')
  subtask()!.focus()
  subtask()!.click()
  await until(() => focused() === buttonNamed('Back to the task'), 'focus in the subtask')
  expect(buttonNamed('Scroll to latest')).toBeUndefined()
  buttonNamed('Back to the task')!.click()
  await until(() => focused().tagName === 'H3', 'focus back on the task')
})

test('the keyboard stays in Tasks when its row, task or view goes away', async () => {
  const { tasks, setList } = source([task({ id: 'a' }), task({ id: 'b' }), task({ id: 'c' })])
  const all = tasks.list()!
  const complete = async (done: TaskSummary) => {
    setList(
      all.map((entry) => (entry === done ? { ...entry, lifecycleState: 'completed' } : entry))
    )
  }
  mount({ tasks: { ...tasks, complete } })
  await until(() => row('a') !== null, 'the list')
  row('a')!.focus()
  row('a')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  await until(() => menuItem('Mark as done') !== undefined, "the row's menu")
  menuItem('Mark as done')!.click()
  await until(() => row('a') === null, 'the row to leave')
  await until(() => focused() === row('b'), 'focus on the row that took its place')
  // Gone without the person's doing: the same.
  setList(tasks.list()!.filter((entry) => entry.id !== 'b'))
  await until(() => focused() === row('c'), 'focus on the next row')
  setList(
    all.map((entry) => (entry.id === 'a' ? { ...entry, lifecycleState: 'completed' } : entry))
  )
  await until(() => row('b') !== null, 'the row back')
  buttonNamed('Expand tasks to full size')!.click()
  row('b')!.click()
  await until(() => document.querySelector('[data-task-detail="b"]') !== null, 'the open task')
  const collapse = buttonNamed('Collapse tasks to the sidebar')!
  collapse.focus()
  collapse.click()
  await until(() => focused().textContent === 'Task b', 'focus on the open task')
  setList([all[2]!])
  await until(() => document.querySelector('[data-task-detail]') === null, 'the task gone')
  await until(() => focused().getAttribute('aria-label') === 'Tasks', 'focus on the panel')
})

test('while Tasks shows, live turns have their jobs observed and the list re-read', async () => {
  const observed: string[] = []
  const client = {
    ...quietClient,
    getActiveLeadTurns: async () => ({
      leadTurns: [{ channelId: 'c-main', intentId: 'i-main', messageId: 'm', dispatchId: 'd' }],
    }),
    getLeadTurnChildren: async (_w: string, intentId: string) => {
      observed.push(intentId)
      return { childObservations: { availability: 'unavailable', reasonCode: 'NOT_DISPATCHED' } }
    },
  }
  const { tasks, calls } = source([])
  mount({ client: client as never, tasks })
  await until(() => observed.includes('i-main'), "the live turn's jobs")
  await until(() => calls.refreshed > 0, 'the re-read task list')
})

test('a job that goes on after its lead turn ended is still observed, until it ends', async () => {
  const observed: string[] = []
  const client = {
    ...quietClient,
    // The turn was stopped or timed out: it is no longer among the live ones.
    getActiveLeadTurns: async () => ({ leadTurns: [] }),
    getLeadTurnChildren: async (_w: string, intentId: string) => {
      observed.push(intentId)
      return { childObservations: { availability: 'unavailable', reasonCode: 'NOT_DISPATCHED' } }
    },
  }
  const running = jobTask('running')
  const starting = jobTask('dispatched', 'queued')
  const ended = jobTask('cancelled', 'cancelled')
  const { tasks, calls } = source([
    running,
    { ...starting, id: 'job-3', job: { ...starting.job!, intentId: 'i-starting' } },
    { ...ended, id: 'job-2', job: { ...ended.job!, intentId: 'i-ended' } },
  ])
  mount({ client: client as never, tasks })
  await until(() => observed.includes(running.job!.intentId), 'the running job’s own turn')
  await until(() => observed.includes('i-starting'), 'the starting job’s own turn')
  await until(() => calls.refreshed > 0, 'the re-read task list')
  expect(observed).not.toContain('i-ended')
})

test('a job opens as the job itself, read through the turn that started it', async () => {
  const client = {
    ...quietClient,
    getLeadTurnStatus: async (_w: string, intentId: string) => ({
      leadTurn: { intentId, state: 'running', dispatchId: 'd-main', messageId: 'm-main' },
    }),
    getLeadTurnChildren: async () => ({
      childObservations: {
        availability: 'available',
        children: [
          {
            delegationId: jobDelegation,
            childExecutionId: `exe_${'8'.repeat(26)}`,
            role: 'researcher',
            state: 'running',
            awaitingInput: false,
            stopRequested: false,
            acceptedAt: '2026-12-19T10:00:00.000Z',
            updatedAt: '2026-12-19T10:00:00.000Z',
            revision: 1,
          },
        ],
        totalChildren: 1,
        complete: true,
      },
    }),
    leadTurnEvents: () => ({ events: async () => ({ events: [], nextSeq: 0, complete: true }) }),
    leadSessionEvents: () => ({ events: async () => ({ events: [], nextSeq: 0, complete: true }) }),
  }
  const { tasks } = source([jobTask('running')])
  mount({ client: client as never, tasks })
  await until(() => row('job') !== null, 'the job row')
  row('job')!.click()
  await until(
    () => document.querySelector('[aria-label="Subtask: researcher"]') !== null,
    "the job's own chat"
  )
  expect(document.querySelector('[data-task-job]')?.textContent).toContain('Compare PDF libraries')
  // No parent steps, no "Back to the task", and no reply to the main chat: the job has its own.
  expect(document.querySelector('[data-task-steps]')).toBeNull()
  expect(buttonNamed('Back to the task')).toBeUndefined()
  expect(document.querySelector('[aria-label="Reply to task"]')).toBeNull()
})

const workTabs = () => [...document.querySelectorAll('[aria-label="Agent work"] [role="tab"]')]

test('with automations the header is Tasks and Automations; Automations shows the agent’s own (adea#441)', async () => {
  const asked: string[] = []
  const service = {
    available: async (workspaceId: string) => {
      asked.push(`available:${workspaceId}`)
      return true
    },
    list: async () => [],
    runs: async () => [],
    stepWorker: async () => ({ enabled: false }),
    checkouts: async () => [],
  }
  mount({
    tasks: source([task({ id: 't1' })]).tasks,
    automations: {
      service: service as never,
      agent: { id: 'octy', name: 'Octy', ownsHostAutomations: true },
      header: <div data-pause-card="">Background work on</div>,
    },
  })
  await until(() => workTabs().length === 2, 'the tabs')
  expect(workTabs().map((tab) => tab.textContent)).toEqual(['Tasks', 'Automations'])
  expect(asked).toEqual([])
  ;(workTabs()[1] as HTMLElement).click()
  await until(() => document.querySelector('[data-agent-automations]') !== null, 'the panel')
  await shows('No automations yet.')
  expect(asked).toEqual(['available:w'])
  expect(document.querySelector('[data-pause-card]')).not.toBeNull()
  expect(document.querySelector<HTMLElement>('[data-tasks-body]')!.hidden).toBe(true)
  expect(document.querySelector('[data-task-add]')).toBeNull()
  expect(buttonNamed('Search tasks')).toBeUndefined()
  ;(workTabs()[0] as HTMLElement).click()
  await until(
    () => !document.querySelector<HTMLElement>('[data-tasks-body]')!.hidden,
    'Tasks again'
  )
  expect(row('t1')).not.toBeNull()
})

test('without automations the header is Tasks alone', async () => {
  mount({ tasks: source([]).tasks })
  await shows('No tasks yet.')
  expect(workTabs()).toEqual([])
  expect(document.querySelector('h2')?.textContent).toBe('Tasks')
})

function resultsPort(asked: string[], tasks: unknown[] = []) {
  return {
    listArtifactsPage: async (workspaceId: string) => {
      asked.push(`artifacts:${workspaceId}`)
      return { artifacts: [] }
    },
    listTasks: async (workspaceId: string) => {
      asked.push(`tasks:${workspaceId}`)
      return tasks
    },
    listProjects: async () => [],
  }
}

const quietAutomations = {
  service: {
    available: async () => true,
    list: async () => [],
    runs: async () => [],
    stepWorker: async () => ({ enabled: false }),
    checkouts: async () => [],
  } as never,
  agent: { id: 'octy', name: 'Octy', ownsHostAutomations: true },
}

const automationRow = () => document.querySelector<HTMLButtonElement>('[data-automation-row]')
const runTaskLink = (id: string) =>
  document.querySelector<HTMLButtonElement>(`[data-run-id="${id}"] [data-run-link="task"]`)

test('a run’s task opens from Automations: here when the list has it, else where the host does', async () => {
  const automationId = 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2C1'
  const run = (runId: string, taskId: string) => ({
    runId,
    automationId,
    version: 1,
    trigger: 'manual',
    state: 'succeeded',
    createdAt: '2026-12-12T19:00:00Z',
    updatedAt: '2026-12-12T19:02:00Z',
    finishedAt: '2026-12-12T19:02:00Z',
    steps: [
      {
        stepId: 'list',
        kind: 'agent',
        state: 'succeeded',
        attempts: 1,
        outputReference: `task:${taskId}`,
      },
    ],
  })
  const elsewhere: string[] = []
  mount({
    tasks: source([task({ id: 't1' })]).tasks,
    automations: {
      ...quietAutomations,
      service: {
        ...(quietAutomations.service as object),
        list: async () => [
          {
            automationId,
            version: 1,
            specDigest: 'a'.repeat(64),
            updatedAt: '2026-12-15T10:00:00Z',
            spec: {
              name: 'Weekly commitments',
              inputs: [],
              steps: [{ id: 'list', title: 'List', kind: 'agent', prompt: 'List', maxAttempts: 1 }],
              maxConcurrentRuns: 1,
            },
          },
        ],
        runs: async () => [run('uwr_here', 't1'), run('uwr_gone', 't9')],
      } as never,
    },
    results: {
      port: resultsPort([]) as never,
      agent: { id: 'octy', name: 'Octy' },
      onOpenTask: (id: string) => elsewhere.push(id),
    },
  })
  await until(() => workTabs().length === 3, 'the tabs')
  ;(workTabs()[1] as HTMLElement).click()
  await until(() => automationRow() !== null, 'the automation')
  automationRow()!.click()
  await until(() => runTaskLink('uwr_gone') !== null, 'the runs')
  runTaskLink('uwr_gone')!.click()
  expect(elsewhere).toEqual(['t9'])
  runTaskLink('uwr_here')!.click()
  await until(
    () => !document.querySelector<HTMLElement>('[data-tasks-body]')?.hidden,
    'the Tasks tab'
  )
  expect(elsewhere).toEqual(['t9'])
})

test('Results is the third tab; it reads only when opened and hides the tasks (adea#447)', async () => {
  const asked: string[] = []
  mount({
    tasks: source([task({ id: 't1' })]).tasks,
    automations: quietAutomations,
    results: { port: resultsPort(asked) as never, agent: { id: 'octy', name: 'Octy' } },
  })
  await until(() => workTabs().length === 3, 'the tabs')
  expect(workTabs().map((tab) => tab.textContent)).toEqual(['Tasks', 'Automations', 'Results'])
  expect(asked).toEqual([])
  ;(workTabs()[2] as HTMLElement).click()
  await until(() => document.querySelector('[data-agent-results]') !== null, 'the panel')
  await shows('Octy has no results yet.')
  expect(asked.toSorted()).toEqual(['artifacts:w', 'tasks:w'])
  expect(document.querySelector<HTMLElement>('[data-tasks-body]')!.hidden).toBe(true)
})

const classes = (element: Element | null) => new Set(element?.getAttribute('class')?.split(/\s+/))

test('in a narrow sidebar the tab labels truncate and never run under the tools', async () => {
  // Found at 716×427 on Linux: "Results" overlapped Search and Sort and filter. happy-dom has no
  // layout, so this holds the flex rules that keep them apart: the strip may shrink below its
  // labels, each label truncates on one line, and the tools never shrink.
  mount({
    tasks: source([task({ id: 't1' })]).tasks,
    automations: quietAutomations,
    results: { port: resultsPort([]) as never, agent: { id: 'octy', name: 'Octy' } },
  })
  await until(() => workTabs().length === 3, 'the tabs')
  const strip = classes(document.querySelector('[data-tasks-tab-strip]'))
  for (const rule of ['min-w-0', 'max-w-full', 'shrink']) expect(strip.has(rule)).toBe(true)
  expect(strip.has('shrink-0')).toBe(false)
  for (const tab of workTabs()) {
    const tabClasses = classes(tab)
    expect(tabClasses.has('min-w-0') && tabClasses.has('shrink')).toBe(true)
    expect(tabClasses.has('shrink-0')).toBe(false)
    const label = classes(tab.querySelector('span'))
    expect(label.has('truncate') && label.has('min-w-0')).toBe(true)
  }
  const tools = document.querySelector('[data-tasks-header-tools]')
  expect(classes(tools).has('shrink-0')).toBe(true)
  expect(
    [...tools!.querySelectorAll('button')].map((button) => button.getAttribute('aria-label'))
  ).toEqual(['Search tasks', 'Sort and filter', expect.any(String)])
})

test('Automations shows the lead’s Background work card above its list (adea#442)', async () => {
  const service = {
    available: async () => true,
    list: async () => [],
    runs: async () => [],
    stepWorker: async () => ({ enabled: false }),
    checkouts: async () => [],
    background: async () => ({ state: 'running', revision: 0, lead: true, finishing: 0 }),
  }
  mount({
    tasks: source([]).tasks,
    automations: {
      service: service as never,
      agent: { id: 'octy', name: 'Octy', ownsHostAutomations: true },
    },
  })
  await until(() => workTabs().length === 2, 'the tabs')
  ;(workTabs()[1] as HTMLElement).click()
  await until(() => document.querySelector('[data-agent-automations]') !== null, 'the panel')
  await until(
    () => document.querySelector('[aria-label="Background work"]') !== null,
    'the Background work card'
  )
})

test('the lead’s suggested tasks sit above the task groups; Accept refreshes the list (adea#446)', async () => {
  const listed = source([task({ id: 't1' })])
  const suggestionMessage = {
    id: 'm1',
    channelId: 'octy-channel',
    sequence: 1,
    sender: { kind: 'system', systemId: 'octy.suggestion' },
    bodyText: encodeOctySuggestion({ title: 'Renew the certificate', why: 'It expires Friday' }),
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:00.000Z',
    deleted: false,
    version: 1,
    artifactIds: [],
    mentions: [],
  }
  const asked: string[] = []
  const client = {
    listMessages: async (_workspace: string, channelId: string) => {
      asked.push(channelId)
      return { messages: asked.length > 1 ? [] : [suggestionMessage] }
    },
    createTask: async () => ({ task: { id: 'task-2', version: 1, lifecycleState: 'created' } }),
    queueTask: async () => ({ task: { id: 'task-2', version: 2, lifecycleState: 'queued' } }),
    deleteMessage: async () => ({ message: {} }),
  }
  mount({
    tasks: listed.tasks,
    suggestions: {
      client: client as never,
      agent: { id: 'octy', name: 'Octy' },
      channelId: 'octy-channel',
    },
  })
  await shows('Renew the certificate')
  expect(asked).toEqual(['octy-channel'])
  const suggested = document.querySelector('section[aria-label="Suggested"]')!
  expect(
    suggested.compareDocumentPosition(row('t1')!) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  const refreshed = listed.calls.refreshed
  ;[...suggested.querySelectorAll('button')]
    .find((b) => b.textContent?.trim() === 'Accept')!
    .click()
  await until(() => listed.calls.refreshed > refreshed, 'the refresh')
  await until(() => !text().includes('Renew the certificate'), 'the suggestion gone')
})

test('the Background work card gets the next start and full scope; a pause marks the tab (ChM6Pause)', async () => {
  const soon = new Date(Date.now() + 60 * 60 * 1000)
  const service = {
    available: async () => true,
    list: async () => [
      {
        automationId: 'uwf_checkins',
        version: 1,
        specDigest: 'sha256:x',
        updatedAt: '2026-12-15T10:00:00Z',
        spec: { name: 'Check-ins', inputs: [], steps: [], maxConcurrentRuns: 1 },
        builtIn: true,
        builtInKind: 'check-ins',
        nextRunAt: soon.toISOString(),
      },
    ],
    runs: async () => [],
    stepWorker: async () => ({ enabled: false }),
    checkouts: async () => [],
    background: async () => ({ state: 'running', revision: 0, lead: true, finishing: 0 }),
    setBackground: async () => ({
      state: 'paused',
      revision: 1,
      lead: true,
      finishing: 0,
      pausedAt: new Date().toISOString(),
    }),
  }
  mount({
    tasks: source([]).tasks,
    automations: {
      service: service as never,
      agent: { id: 'octy', name: 'Octy', ownsHostAutomations: true },
    },
  })
  await until(() => workTabs().length === 2, 'the tabs')
  ;(workTabs()[1] as HTMLElement).click()
  await shows('Next: Check-ins')
  buttonNamed('Pause')!.click()
  await until(
    () => document.querySelector('[aria-label="Pause background work"]') !== null,
    'the confirm'
  )
  const confirm = document.querySelector('[aria-label="Pause background work"]')!
  expect(confirm.textContent).toContain('Morning brief and check-ins')
  expect(confirm.textContent).toContain('Cards queued for Octy on Kanban')
  expect(confirm.textContent).toContain('Keeps going')
  ;[...confirm.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Pause')!.click()
  await until(
    () => document.querySelector('[data-tasks-automations-tab][data-background-paused]') !== null,
    'the paused mark'
  )
  expect(workTabs()[1]!.textContent).toContain('background work paused')
})

const aside = () => document.querySelector<HTMLElement>('aside.workspace-tasks')!

test('Automations opens full size from its own control and stays so across tab switches', async () => {
  mount({ tasks: source([task({ id: 't1' })]).tasks, automations: quietAutomations })
  await until(() => workTabs().length === 2, 'the tabs')
  ;(workTabs()[1] as HTMLElement).click()
  await until(() => document.querySelector('[data-agent-automations]') !== null, 'the panel')
  expect(aside().hasAttribute('data-expanded')).toBe(false)
  buttonNamed('Expand automations to full size')!.click()
  await until(() => aside().getAttribute('data-expanded-view') === 'automations', 'full size')
  await shows('Pick an automation to see its runs.')
  ;(workTabs()[0] as HTMLElement).click()
  await until(() => !aside().hasAttribute('data-expanded'), 'Tasks in the sidebar')
  ;(workTabs()[1] as HTMLElement).click()
  await until(() => aside().getAttribute('data-expanded-view') === 'automations', 'full size again')
  buttonNamed('Collapse automations to the sidebar')!.click()
  await until(() => !aside().hasAttribute('data-expanded'), 'back to the sidebar')
})

test('a resolved task reopens from its options menu (adea#444)', async () => {
  const { tasks, calls } = source([task({ id: 'done', lifecycleState: 'completed' })])
  mount({ tasks })
  buttonNamed('Resolved · 1')!.click()
  await until(() => row('done') !== null, 'the resolved task')
  row('done')!.click()
  await until(() => buttonNamed('Task options') !== undefined, 'the options')
  for (const type of ['pointerdown', 'pointerup'])
    buttonNamed('Task options')!.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 })
    )
  buttonNamed('Task options')!.click()
  await until(() => menuItem('Reopen') !== undefined, 'Reopen')
  expect(menuItem('Mark as done')).toBeUndefined()
  choose(menuItem('Reopen')!)
  await until(() => calls.reopened.length === 1, 'the reopen')
  expect(calls.reopened).toEqual(['done'])
})

const openMenu = (id: string) =>
  row(id)!.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
  )

test('a row’s menu offers Reopen on a resolved task and Mark as done on an open one', async () => {
  const { tasks, calls } = source([
    task({ id: 'open', lifecycleState: 'in_review' }),
    task({ id: 'gone', lifecycleState: 'cancelled' }),
    task({ id: 'shelved', lifecycleState: 'archived' }),
  ])
  mount({ tasks })
  buttonNamed('Resolved · 2')!.click()
  await until(() => row('gone') !== null, 'the resolved tasks')
  openMenu('gone')
  await until(() => menuItem('Reopen') !== undefined, 'Reopen on the cancelled task')
  choose(menuItem('Reopen')!)
  await until(() => calls.reopened.length === 1, 'the reopen')
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => menuItem('Reopen') === undefined, 'the menu closed')
  openMenu('shelved')
  await until(() => menuItem('Open') !== undefined, 'the archived task menu')
  // An archived task stays archived.
  expect(menuItem('Reopen')).toBeUndefined()
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => menuItem('Open') === undefined, 'the menu closed')
  openMenu('open')
  await until(() => menuItem('Mark as done') !== undefined, 'Mark as done on the open task')
  choose(menuItem('Mark as done')!)
  await until(() => calls.completed.length === 1, 'the completion')
  expect(calls).toMatchObject({ reopened: ['gone'], completed: ['open'] })
})

const changesOffered = async (readOnly?: true) => {
  const { tasks } = source([
    task({ id: 'review', lifecycleState: 'in_review', ...(readOnly ? { readOnly } : {}) }),
  ])
  mount({ tasks: { ...tasks, ...(readOnly ? { tasksReadOnly: () => true } : {}) } })
  await until(() => row('review'), 'the row')
  const canAdd = Boolean(document.querySelector('[data-task-add]'))
  row('review')!.click()
  await until(() => buttonNamed('All tasks'), 'the open task')
  const canFinish = Boolean(buttonNamed('Mark as done'))
  const canOpenMenu = buttonNamed('Task options')?.getAttribute('aria-disabled') !== 'true'
  dispose?.()
  document.body.innerHTML = ''
  return { canAdd, canFinish, canOpenMenu }
}

test('a task the person cannot change offers no change in the sidebar', async () => {
  expect(await changesOffered()).toEqual({ canAdd: true, canFinish: true, canOpenMenu: true })
  expect(await changesOffered(true)).toEqual({
    canAdd: false,
    canFinish: false,
    canOpenMenu: false,
  })
})

test('an open sidebar asks one question a tick, whatever the number of In progress tasks', async () => {
  const asked: (readonly string[])[] = []
  const observed: string[] = []
  let others = 0
  const other = async () => {
    others += 1
    return { leadTurns: [] }
  }
  const live = { messageId: 'm', dispatchId: 'd' }
  const states: Record<string, string | undefined> = {
    'c-done': 'completed',
    'c-stopped': 'failed',
  }
  const client = {
    ...quietClient,
    getAwaitingLeadTurns: other,
    getActiveLeadTurns: other,
    getChannelLeadTurns: other,
    getFollowedLeadTurns: async (_w: string, channelIds: readonly string[]) => {
      asked.push(channelIds)
      return {
        leadTurns: [
          { ...live, channelId: 'c-ask', intentId: 'i-ask', state: 'awaiting_input' },
          { ...live, channelId: 'c-work', intentId: 'i-work', state: 'running' },
        ],
        latest: channelIds.map((channelId) => ({
          channelId,
          turn: { intentId: 'i', state: states[channelId] ?? 'running' },
        })),
      }
    },
    getLeadTurnChildren: async (_w: string, intentId: string) => {
      observed.push(intentId)
      return { childObservations: { availability: 'unavailable', reasonCode: 'NOT_DISPATCHED' } }
    },
  }
  const { tasks } = source(['ask', 'work', 'done', 'stopped'].map((id) => task({ id })))
  mount({ client: client as never, tasks })
  await until(() => row('ask')?.dataset.taskStatus === 'needs_input', 'the waiting task')
  await until(() => row('done')?.dataset.taskStatus === 'ready_for_review', 'the finished task')
  await until(() => row('stopped')?.dataset.taskStatus === 'needs_input', 'the stopped task')
  expect(row('work')?.dataset.taskStatus).toBe('working')
  await until(() => observed.includes('i-work') && observed.includes('i-ask'), 'the live jobs')
  expect(asked).toEqual([['c-ask', 'c-done', 'c-stopped', 'c-work']])
  expect(others).toBe(0)
})

test('a poll that finds the same waiting turns does not project the list again', async () => {
  let polls = 0
  let noteCalls = 0
  const client = {
    ...quietClient,
    getAwaitingLeadTurns: async () => ({ leadTurns: [] }),
    getChannelLeadTurns: async () => ({ leadTurns: [] }),
    getFollowedLeadTurns: async () => {
      polls += 1
      return {
        leadTurns: [
          {
            channelId: 'c-ask',
            intentId: 'i-ask',
            dispatchId: 'd-ask',
            messageId: 'm-ask',
            state: 'awaiting_input',
          },
        ],
        latest: [],
      }
    },
    getLeadTurnStatus: async () => ({
      leadTurn: { intentId: 'i-ask', state: 'awaiting_input' },
    }),
  }
  const { tasks } = source(Array.from({ length: 80 }, (_, index) => task({ id: `task-${index}` })))
  mount({
    client: client as never,
    tasks: {
      ...tasks,
      note: () => {
        noteCalls += 1
        return undefined
      },
    },
  })
  await until(() => polls === 1 && row('task-0') !== null, 'the first poll and the list')
  await promisesSettled()
  noteCalls = 0
  window.dispatchEvent(new Event('online'))
  await until(() => polls === 2, 'the next poll')
  await promisesSettled()
  expect(noteCalls).toBe(0)
  expect(row('task-0')).not.toBeNull()
})

test('an Adea that refuses the one question is asked the older way from then on', async () => {
  let refused = 0
  const client = {
    ...quietClient,
    getFollowedLeadTurns: async () => {
      refused += 1
      throw new ApiClientError('invalid_request', 400)
    },
    getChannelLeadTurns: async () => ({ leadTurns: [{ intentId: 'i', state: 'completed' }] }),
  }
  const { tasks, setList } = source([task({ id: 'a' })])
  mount({ client: client as never, tasks })
  await until(() => row('a')?.dataset.taskStatus === 'ready_for_review', 'the finished task')
  setList([task({ id: 'a' }), task({ id: 'b' })])
  await until(() => row('b')?.dataset.taskStatus === 'ready_for_review', 'the other finished task')
  expect(refused).toBe(1)
})

const scheduledCheck = (id: string, title: string, hours: number) => ({
  id,
  title,
  dueAt: new Date(Date.now() + hours * 60 * 60 * 1000).toISOString(),
  state: 'scheduled' as const,
  author: 'person' as const,
  createdAt: new Date().toISOString(),
})

test('the keyboard stays in the task when a follow-up is dropped or it is marked done', async () => {
  const open = task({
    id: 'a',
    lifecycleState: 'in_progress',
    followUps: [scheduledCheck('f1', 'First check', 1), scheduledCheck('f2', 'Second check', 2)],
  })
  const { tasks, setList } = source([open])
  let current = open
  const put = (next: TaskSummary) => setList([(current = next)])
  mount({
    tasks: {
      ...tasks,
      followUp: async (_entry: TaskSummary, command: { op: string; followUpId?: string }) => {
        put({
          ...current,
          followUps: current.followUps!.filter((entry) => entry.id !== command.followUpId),
        })
      },
      complete: async () => put({ ...current, lifecycleState: 'completed' }),
    } as never,
  })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  const drop = (title: string) => buttonNamed(`Cancel follow-up: ${title}`)
  await until(() => drop('First check') !== undefined, 'its follow-ups')
  drop('First check')!.focus()
  drop('First check')!.click()
  await until(() => drop('First check') === undefined, 'the first dropped')
  await until(() => focused().tagName === 'H3', 'focus on the task')
  drop('Second check')!.focus()
  drop('Second check')!.click()
  await until(() => drop('Second check') === undefined, 'the last dropped')
  await until(() => focused().tagName === 'H3', 'focus on the task')
  put({ ...current, lifecycleState: 'in_review' })
  await until(() => buttonNamed('Mark as done') !== undefined, 'Mark as done')
  buttonNamed('Mark as done')!.focus()
  buttonNamed('Mark as done')!.click()
  await until(() => buttonNamed('Mark as done') === undefined, 'the task done')
  await until(() => focused().tagName === 'H3', 'focus on the done task')
})

const suggestionMessage = (id: string, title: string, sequence: number) => ({
  id,
  channelId: 'octy-channel',
  sequence,
  sender: { kind: 'system', systemId: 'octy.suggestion' },
  bodyText: encodeOctySuggestion({ title, why: '' }),
  createdAt: '2026-12-19T10:00:00.000Z',
  updatedAt: '2026-12-19T10:00:00.000Z',
  deleted: false,
  version: 1,
  artifactIds: [],
  mentions: [],
})

test('a decided suggestion leaves the keyboard with the suggestions, then the tasks', async () => {
  const { tasks } = source([task({ id: 't1' })])
  const client = {
    listMessages: async () => ({
      messages: [
        suggestionMessage('m1', 'Reply to Dana', 1),
        suggestionMessage('m2', 'Renew the certificate', 2),
      ],
    }),
    deleteMessage: async () => ({ message: {} }),
  }
  mount({
    tasks,
    suggestions: {
      client: client as never,
      agent: { id: 'octy', name: 'Octy' },
      channelId: 'octy-channel',
    },
  })
  await until(() => buttonNamed('Dismiss Renew the certificate') !== undefined, 'the suggestions')
  buttonNamed('Dismiss Renew the certificate')!.focus()
  buttonNamed('Dismiss Renew the certificate')!.click()
  await until(() => buttonNamed('Dismiss Renew the certificate') === undefined, 'the first gone')
  // Not the next Accept: a held Enter would take that one too.
  await until(() => focused().textContent?.trim() === 'Suggested · 1', 'focus on the suggestions')
  buttonNamed('Dismiss Reply to Dana')!.focus()
  buttonNamed('Dismiss Reply to Dana')!.click()
  await until(() => focused() === row('t1'), 'focus on the first task')
})

test('a task that waits on the person with no steps says so once', async () => {
  const { tasks } = source([task({ id: 'a', lifecycleState: 'queued' })])
  const client = {
    ...quietClient,
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'i1', state: 'blocked', messageId: 'm1', dispatchId: 'd1' }],
    }),
  }
  mount({ client: client as never, tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => document.querySelector('[data-task-step="waiting"]') !== null, 'the step')
  const step = document.querySelector('[data-task-step="waiting"]')!
  expect(step.textContent!.split('Waiting on you')).toHaveLength(2)
})

test('a re-read list reuses follow-up rows, while a real status change redraws only that task', async () => {
  const dueAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString()
  const reads = { task: 0, note: 0 }
  const wrap = (entry: TaskSummary) =>
    new Proxy(entry, {
      get(target, key, receiver) {
        reads.task += 1
        return Reflect.get(target, key, receiver)
      },
    })
  const raw = Array.from({ length: 60 }, (_, index) =>
    task({
      id: index % 2 === 0 ? `normal-${index}` : `follow-${index}`,
      lifecycleState: index % 2 === 0 ? 'in_progress' : 'in_review',
      ...(index % 2 === 0
        ? {}
        : {
            followUps: [
              {
                id: `follow-up-${index}`,
                title: `Check backup ${index}`,
                dueAt,
                state: 'scheduled',
                author: 'agent',
                createdAt: new Date().toISOString(),
              },
            ],
          }),
    })
  )
  const entries = raw.map(wrap)
  const { tasks, setList } = source(entries)
  const pending = { ...quietClient, getFollowedLeadTurns: () => new Promise(() => {}) }
  const timeFormat = spyOn(Date.prototype, 'toLocaleTimeString')
  const dateFormat = spyOn(Date.prototype, 'toLocaleDateString')
  try {
    mount({
      client: pending as never,
      tasks: {
        ...tasks,
        note: () => {
          reads.note += 1
          return undefined
        },
      },
    })
    await until(() => row('normal-0') !== null && row('follow-1') !== null, 'the first page')
    await promisesSettled()
    const kept = row('follow-1')!
    const keptNormal = row('normal-2')!
    timeFormat.mockClear()
    dateFormat.mockClear()
    reads.task = 0
    reads.note = 0

    // An unchanged re-read reuses every row and formats no follow-up clock text.
    setList(entries.slice())
    await promisesSettled()
    expect(row('follow-1')).toBe(kept)
    expect(row('normal-2')).toBe(keptNormal)
    expect(row('follow-1')!.textContent).toContain('Next check')
    expect(timeFormat).not.toHaveBeenCalled()
    expect(dateFormat).not.toHaveBeenCalled()
    expect(reads.note).toBe(entries.length)
    expect(reads.task).toBeLessThanOrEqual(entries.length * 4)

    // One changed task projects one row; unchanged follow-up rows keep their DOM and text.
    timeFormat.mockClear()
    dateFormat.mockClear()
    reads.task = 0
    reads.note = 0
    const changed = wrap({ ...raw[0]!, lifecycleState: 'in_review', title: 'Changed task' })
    const next = entries.slice()
    next[0] = changed
    setList(next)
    await until(() => row('normal-0')?.textContent?.includes('Changed task'), 'the changed row')
    expect(row('normal-0')?.dataset.taskStatus).toBe('ready_for_review')
    expect(row('follow-1')).toBe(kept)
    expect(row('normal-2')).toBe(keptNormal)
    expect(row('follow-1')!.textContent).toContain('Next check')
    expect(timeFormat).not.toHaveBeenCalled()
    expect(dateFormat).not.toHaveBeenCalled()
    expect(reads.note).toBe(entries.length)
    expect(reads.task).toBeLessThanOrEqual(entries.length * 6)
  } finally {
    timeFormat.mockRestore()
    dateFormat.mockRestore()
  }
})

test('a follow-up waiting on the clock updates its row when the time passes', async () => {
  const dueAt = new Date(Date.now() - 2 * 60_000).toISOString()
  const realSetInterval = globalThis.setInterval
  let clockTick: (() => void) | undefined
  const timer = spyOn(globalThis, 'setInterval').mockImplementation(((
    callback: () => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms === 30_000) {
      clockTick = callback
      return 0 as never
    }
    return realSetInterval(callback, ms, ...args)
  }) as typeof setInterval)
  try {
    const { tasks } = source([
      task({
        id: 'held',
        title: 'Back up the tweet bot',
        lifecycleState: 'in_review',
        followUps: [
          {
            id: 'follow-up-held',
            title: 'Check backup',
            dueAt,
            state: 'scheduled',
            author: 'agent',
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    ])
    mount({ tasks })
    await until(() => row('held')?.textContent?.includes('2 min late'), 'the late check')
    const kept = row('held')!
    setSystemTime(new Date(Date.now() + 61_000))
    clockTick?.()
    await until(
      () => row('held')?.textContent?.includes('3 min late'),
      'the check one minute later'
    )
    expect(row('held')).toBe(kept)
    expect(row('held')?.dataset.taskStatus).toBe('on_hold')
  } finally {
    timer.mockRestore()
  }
})
