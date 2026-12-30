// The History pane is rebuilt from the whole window whenever the bound
// session's stream publishes. A row the new window did not change keeps its
// DOM, an expanded prompt stays expanded when its reply arrives, and an open
// resume confirmation keeps its node (and so its focus and its progress).
// The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, expect, jest, test } from 'bun:test'
import type { HarnessRun, RuntimeEvent, RuntimeSession } from '@adea-ai/types/dev-runtime'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { HistoryPane } = await import('../src/history/history-pane')
const { AllSessionsResults } = await import('../src/history/all-sessions-results')
const { createTranscriptAccumulator } = await import('../src/chat/model/transcript')
const { promisesSettled } = await import('./until')
const { observePerFrame, sameSnapshot } = await import('../src/history/stream-frames')

afterAll(() => GlobalRegistrator.unregister())

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))

const SCOPE = { accountId: 'account-1', workspaceId: 'workspace-1', runtimeNodeId: 'node-1' }

function eventOf(seq: number, kind: string, text: string, session = 'session-1'): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `${session}-event-${seq}`,
    runtimeSessionId: session,
    generation: 1,
    seq: String(seq),
    occurredAt: new Date(Date.UTC(2026, 8, 22, 10, 0, seq)).toISOString(),
    receivedAt: new Date(Date.UTC(2026, 8, 22, 10, 0, seq)).toISOString(),
    source: 'host',
    sourceEventId: `${session}-source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    payload: { text },
  } as RuntimeEvent
}

test('a streamed reply keeps the other turn rows and the expanded prompt', () => {
  const [events, setEvents] = createSignal<readonly RuntimeEvent[]>([
    eventOf(1, 'turn.user_input', 'first prompt'),
    eventOf(2, 'turn.result', 'first reply'),
    eventOf(3, 'turn.user_input', 'second prompt'),
  ])
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <HistoryPane status="ready" events={events()} runs={[]} runActive />,
    host
  )
  flush()
  const rows = () => [...host.querySelectorAll('li')]
  expect(rows()).toHaveLength(2)
  const [latest, older] = rows()
  latest!.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click()
  flush()
  expect(latest!.querySelector('button[aria-expanded]')!.getAttribute('aria-expanded')).toBe('true')

  setEvents((current) => [...current, eventOf(4, 'tool.completed', 'bash')])
  flush()
  // Nothing in the window changed what either row shows.
  expect(rows()[0] === latest).toBe(true)
  expect(rows()[1] === older).toBe(true)

  setEvents((current) => [...current, eventOf(5, 'turn.result', 'second reply')])
  flush()
  expect(rows()[1] === older).toBe(true)
  expect(rows()[0]!.textContent).toContain('second reply')
  expect(rows()[0]!.querySelector('button[aria-expanded]')!.getAttribute('aria-expanded')).toBe(
    'true'
  )
  dispose()
  host.remove()
})

test('the chosen view and scope do not wear the colour of the pane', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <HistoryPane status="ready" events={[]} runs={[]} />, host)
  flush()
  const buttons = [...host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')]
  const chosen = buttons.filter((button) => button.getAttribute('aria-pressed') === 'true')
  const other = buttons.find((button) => button.getAttribute('aria-pressed') === 'false')!
  expect(chosen.length).toBeGreaterThan(0)
  for (const button of chosen) {
    // `secondary` is the pane's own fill, so a chosen button in it disappears.
    expect(button.classList.contains('bg-secondary')).toBe(false)
    const fills = [...button.classList].filter((name) => name.startsWith('bg-'))
    expect(fills).not.toEqual([...other.classList].filter((name) => name.startsWith('bg-')))
  }
  dispose()
  host.remove()
})

test('a streamed event keeps the search result rows', () => {
  const [events, setEvents] = createSignal<readonly RuntimeEvent[]>([
    eventOf(1, 'turn.user_input', 'find the needle'),
    eventOf(2, 'turn.result', 'needle found'),
  ])
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <HistoryPane status="ready" events={events()} runs={[]} />, host)
  flush()
  const input = host.querySelector<HTMLInputElement>('input')!
  input.value = 'needle'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  flush()
  const results = () => [...host.querySelectorAll('li')]
  expect(results()).toHaveLength(2)
  const before = results()
  setEvents((current) => [...current, eventOf(3, 'session.status', 'idle')])
  flush()
  expect(results()).toHaveLength(before.length)
  expect(results()[0] === before[0]!).toBe(true)
  dispose()
  host.remove()
})

const boundSession = {
  id: 'session-1',
  scope: SCOPE,
  projectId: 'project-1',
  repoId: 'repo-1',
  worktreeId: 'worktree-1',
  displayName: 'Bound session',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation: 1,
  version: 1,
} as RuntimeSession
const endedRun = {
  id: 'run-1',
  scope: SCOPE,
  runtimeSessionId: 'session-1',
  installationId: 'installation-1',
  agentProfile: { id: 'profile-1', version: 1, displayName: 'Agent', capabilityPolicyVersion: 1 },
  state: 'completed',
  generation: 1,
  startedAt: '2026-09-22T10:00:00.000Z',
  nativeConversationId: 'conversation-1',
  version: 1,
} as HarnessRun

test('a streamed event in a session keeps its open resume confirmation', () => {
  const scanned = [eventOf(1, 'turn.user_input', 'scanned prompt')]
  const [live, setLive] = createSignal<readonly RuntimeEvent[]>(scanned)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <AllSessionsResults
        feed={{
          status: 'ready',
          scan: {
            sessions: [boundSession],
            runs: [endedRun],
            events: new Map([['session-1', scanned]]),
            searched: 1,
            partial: false,
            scannedAt: 0,
          },
        }}
        query=""
        pageCount={1}
        nowMs={Date.UTC(2026, 8, 22, 11)}
        boundSessionId="session-1"
        overrides={new Map([['session-1', live()]])}
        onGo={() => {}}
        onResume={() => new Promise<void>(() => {})}
        onLoadMore={() => {}}
      />
    ),
    host
  )
  flush()
  host.querySelector<HTMLButtonElement>('button[aria-label="Resume Bound session"]')!.click()
  flush()
  const confirmation = host.querySelector('[role="group"]')
  expect(confirmation).not.toBeNull()
  const resume = [...confirmation!.querySelectorAll('button')].find(
    (button) => button.textContent === 'Resume'
  )!
  resume.click()
  flush()
  expect(resume.textContent).toBe('Resuming')

  setLive((current) => [...current, eventOf(2, 'turn.user_input', 'live prompt')])
  flush()
  expect(host.textContent).toContain('live prompt')
  expect(host.querySelector('[role="group"]') === confirmation).toBe(true)
  expect(resume.textContent).toBe('Resuming')
  dispose()
  host.remove()
})

test('a closed or refused resume confirmation keeps the keyboard in its group', async () => {
  const feed = {
    status: 'ready',
    scan: {
      sessions: [boundSession],
      runs: [endedRun],
      events: new Map([['session-1', [eventOf(1, 'turn.user_input', 'scanned prompt')]]]),
      searched: 1,
      partial: false,
      scannedAt: 0,
    },
  } as const
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <AllSessionsResults
        feed={feed}
        query=""
        pageCount={1}
        nowMs={Date.UTC(2026, 8, 22, 11)}
        onGo={() => {}}
        onResume={() => Promise.reject(new Error('refused'))}
        onLoadMore={() => {}}
      />
    ),
    host
  )
  await promisesSettled()
  const opener = host.querySelector<HTMLButtonElement>('[aria-label="Resume Bound session"]')!
  const inConfirmation = (name: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('[role="group"] button')].find(
      (button) => button.textContent === name
    )!
  opener.focus()
  opener.click()
  await promisesSettled()
  expect(document.activeElement === inConfirmation('Cancel')).toBe(true)
  // Both buttons are off while it starts.
  inConfirmation('Resume').focus()
  inConfirmation('Resume').click()
  await promisesSettled()
  expect(document.activeElement === inConfirmation('Try again')).toBe(true)
  inConfirmation('Cancel').focus()
  inConfirmation('Cancel').click()
  await promisesSettled()
  expect(document.activeElement === opener).toBe(true)
  dispose()
  host.remove()
})

test('clearing the search, reloading and loading the last page keep the keyboard in the pane', async () => {
  const [status, setStatus] = createSignal<'ready' | 'stale' | 'loading'>('ready')
  const events = Array.from({ length: 150 }, (_, index) =>
    eventOf(index + 1, 'turn.user_input', `needle ${index + 1}`)
  )
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <HistoryPane
        status={status()}
        events={events}
        runs={[]}
        onRetry={() => setStatus('loading')}
      />
    ),
    host
  )
  await promisesSettled()
  const field = host.querySelector<HTMLInputElement>('input')!
  const named = (name: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => (button.getAttribute('aria-label') ?? button.textContent) === name
    )
  // Each row's button says which prompt it opens.
  expect(named('Show full prompt and reply: needle 150')).toBeDefined()

  const search = async () => {
    field.value = 'needle'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await promisesSettled()
  }
  await search()
  named('Load more')!.focus()
  named('Load more')!.click()
  await promisesSettled()
  expect(named('Load more')).toBeUndefined()
  expect(document.activeElement === field).toBe(true)

  named('Clear search')!.focus()
  named('Clear search')!.click()
  await promisesSettled()
  expect(document.activeElement === field).toBe(true)

  setStatus('stale')
  await promisesSettled()
  named('Reload')!.focus()
  named('Reload')!.click()
  await promisesSettled()
  setStatus('ready')
  await promisesSettled()
  expect(document.activeElement === field).toBe(true)
  dispose()
  host.remove()
})

test('a burst of stream frames is drawn once, and a stale window at once', async () => {
  const listeners = new Set<(state: ReturnType<typeof createTranscriptAccumulator>) => void>()
  const stream = {
    subscribe: (listener: (state: ReturnType<typeof createTranscriptAccumulator>) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const state = createTranscriptAccumulator({
    runtimeSessionId: 'session-1',
    generation: 1,
    fromSequence: '1',
  })
  let draws = 0
  const stop = observePerFrame(stream, () => {
    draws += 1
  })
  for (let frame = 0; frame < 100; frame += 1) for (const listener of listeners) listener(state)
  expect(draws).toBe(0)
  await nextFrame()
  expect(draws).toBe(1)
  const stale = { ...state, availability: { status: 'resync_required' } } as typeof state
  for (const listener of listeners) listener(state)
  for (const listener of listeners) listener(stale)
  expect(draws).toBe(2)
  await nextFrame()
  expect(draws).toBe(2)
  stop()
  expect(listeners.size).toBe(0)
})

test('a republished snapshot with the same values is the same snapshot', () => {
  const events: readonly RuntimeEvent[] = []
  expect(sameSnapshot({ status: 'ready', events }, { status: 'ready', events })).toBe(true)
  expect(sameSnapshot({ status: 'ready', events }, { status: 'ready', events: [] })).toBe(false)
  expect(sameSnapshot({ status: 'ready' }, { status: 'ready', bounded: undefined })).toBe(false)
  expect(sameSnapshot(undefined, { status: 'ready' })).toBe(false)
})

test('a prompt that stays on screen does not stay "just now"', () => {
  jest.useFakeTimers()
  const host = document.createElement('div')
  document.body.append(host)
  const asked = {
    ...eventOf(1, 'turn.user_input', 'first prompt'),
    occurredAt: new Date().toISOString(),
  } as RuntimeEvent
  const dispose = render(() => <HistoryPane status="ready" events={[asked]} runs={[]} />, host)
  try {
    flush()
    expect(host.querySelector('time')!.textContent).toBe('just now')
    jest.advanceTimersByTime(3 * 60_000)
    flush()
    expect(host.querySelector('time')!.textContent).toBe('3 min ago')
  } finally {
    dispose()
    host.remove()
    jest.useRealTimers()
  }
})

test('the relative-time ticker pauses while hidden and catches up when visible', () => {
  jest.useFakeTimers()
  const host = document.createElement('div')
  document.body.append(host)
  const asked = {
    ...eventOf(1, 'turn.user_input', 'first prompt'),
    occurredAt: new Date().toISOString(),
  } as RuntimeEvent
  let hidden = false
  const ownHidden = Object.getOwnPropertyDescriptor(document, 'hidden')
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  })
  const setHidden = (next: boolean) => {
    hidden = next
    document.dispatchEvent(new Event('visibilitychange'))
  }
  const dispose = render(() => <HistoryPane status="ready" events={[asked]} runs={[]} />, host)
  try {
    flush()
    expect(host.querySelector('time')!.textContent).toBe('just now')
    setHidden(true)
    jest.advanceTimersByTime(3 * 60_000)
    flush()
    // No render while hidden.
    expect(host.querySelector('time')!.textContent).toBe('just now')
    setHidden(false)
    flush()
    expect(host.querySelector('time')!.textContent).toBe('3 min ago')
    jest.advanceTimersByTime(60_000)
    flush()
    expect(host.querySelector('time')!.textContent).toBe('4 min ago')
  } finally {
    dispose()
    host.remove()
    if (ownHidden) Object.defineProperty(document, 'hidden', ownHidden)
    else delete (document as unknown as { hidden?: boolean }).hidden
    jest.useRealTimers()
  }
})
