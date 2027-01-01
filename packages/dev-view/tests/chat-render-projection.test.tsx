// The chat cards draw immutable transcript, tray, queue and usage snapshots: an unchanged refresh
// leaves every card as it is, and a new snapshot updates its wording, status, controls, focus and
// accessible names.
import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { Trace } = await import('@adea-ai/ui/components/ui/trace')
const { ChatApproval } = await import('../src/chat/chat-approval')
const { ChatFollowUps } = await import('../src/chat/chat-follow-ups')
const { ChatAttachments } = await import('../src/chat/chat-attachments')
const { ResultLine } = await import('../src/chat/chat-results')
const { ChatUsage } = await import('../src/chat/chat-usage')

afterAll(() => GlobalRegistrator.unregister())

function mount(node: () => unknown) {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(node as never, host)
  flush()
  return {
    host,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

const button = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent?.trim() === label
  )

// --- Approvals -------------------------------------------------------------

function approvalRow(
  index: number,
  overrides: { item?: Record<string, unknown>; outcome?: Record<string, unknown> } = {}
) {
  const long = `Approve plan ${index}: ${'step '.repeat(90)}tail-${index}`
  const item: Record<string, unknown> = {
    id: `approval-${index}`,
    role: 'approval',
    kind: 'approval.requested',
    label: `Approval ${index}`,
    text: `Summary ${index}`,
    requestContext: long,
    requestContextIncomplete: index === 17 || index === 34,
    state: index >= 50 && index < 60 ? 'resolved' : 'requested',
    interaction:
      index < 40
        ? { phase: 'requested', requestId: `req-${index}`, responseAvailable: index % 5 !== 0 }
        : undefined,
    event: {
      schemaVersion: 1,
      eventId: `event-${index}`,
      runtimeSessionId: 'session-1',
      generation: 1,
      seq: String(index + 1),
      occurredAt: '2026-10-14T10:00:00.000Z',
      receivedAt: '2026-10-14T10:00:00.000Z',
      source: 'native',
      sourceEventId: `source-${index}`,
      confidence: 'authoritative',
      classification: 'workspace_private',
      kind: 'approval.requested',
      payload: { schemaVersion: 1, text: long },
    },
    ...overrides.item,
  }
  const outcome =
    index >= 40 && index < 50
      ? {
          decision: index % 2 === 0 ? 'approved' : 'denied',
          eventId: `outcome-${index}`,
          decidedAt: `2026-10-14T10:${String(index - 40).padStart(2, '0')}:00.000Z`,
          ...overrides.outcome,
        }
      : overrides.outcome
  return { item, outcome }
}

test('approvals keep answers, details and dates exact across refreshes and updates', async () => {
  const rows = Array.from({ length: 60 }, (_, index) => approvalRow(index))
  const resolvedCalls: Array<{ eventId: string; resolution: string }> = []
  let setTick!: (fn: (value: number) => number) => void
  let setUpdated!: (value: ReturnType<typeof approvalRow> | undefined) => void
  const view = mount(() => {
    const [tick, changeTick] = createSignal(0)
    const [updated, changeUpdated] = createSignal<ReturnType<typeof approvalRow> | undefined>()
    setTick = changeTick
    setUpdated = changeUpdated
    return (
      <div>
        {rows.map((row, index) => (
          <ChatApproval
            item={(() => {
              tick()
              return index === 0 && updated() !== undefined ? updated()!.item : row.item
            })()}
            outcome={(() => {
              tick()
              return index === 0 && updated() !== undefined ? updated()!.outcome : row.outcome
            })()}
            onResolve={(event, resolution) => {
              resolvedCalls.push({ eventId: event.eventId, resolution })
              return Promise.resolve()
            }}
          />
        ))}
      </div>
    )
  })
  try {
    expect(view.host.textContent).toContain('Approve plan 0')
    const approved = view.host.querySelector('[data-entry-id="approval-40"]')!
    expect(approved.textContent).toContain('Approved at 2026-10-14 10:00 UTC')
    const denied = view.host.querySelector('[data-entry-id="approval-41"]')!
    expect(denied.textContent).toContain('Denied at 2026-10-14 10:01 UTC')
    const unavailable = view.host.querySelector('[data-entry-id="approval-0"]')!
    expect(button(unavailable as HTMLElement, 'Approve')!.getAttribute('aria-disabled')).toBe(
      'true'
    )
    expect(unavailable.textContent).toContain('Answer in the terminal.')
    const clipped = view.host.querySelector('[data-entry-id="approval-17"]')!
    expect(clipped.textContent).toContain('Request preview (incomplete)')
    expect(clipped.textContent).toContain('Request too large to show')

    // An unchanged refresh changes nothing.
    const before = view.host.innerHTML
    setTick((value) => value + 1)
    flush()
    expect(view.host.innerHTML).toBe(before)

    // A changed item or outcome updates its card.
    const next = approvalRow(0, {
      item: {
        label: 'Changed approval',
        requestContext: `Changed ${'long '.repeat(120)}tail`,
        requestContextIncomplete: false,
        interaction: { phase: 'requested', requestId: 'req-new', responseAvailable: true },
      },
      outcome: {
        decision: 'approved',
        eventId: 'outcome-new',
        decidedAt: '2026-10-15T11:22:00.000Z',
      },
    })
    setUpdated(next)
    flush()
    const changed = view.host.querySelector('[data-entry-id="approval-0"]')!
    expect(changed.textContent).toContain('Changed approval')
    expect(changed.textContent).toContain('Approved at 2026-10-15 11:22 UTC')

    expect(button(changed as HTMLElement, 'Approve')).toBeUndefined()
    expect(changed.textContent).toContain('Approved')

    const actionRow = view.host.querySelector('[data-entry-id="approval-1"]')!
    const approve = button(actionRow as HTMLElement, 'Approve')!
    approve.focus()
    approve.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    flush()
    expect(resolvedCalls).toEqual([{ eventId: 'event-1', resolution: 'approved' }])
    expect(button(actionRow as HTMLElement, 'Approve')!.getAttribute('aria-disabled')).toBe('true')
    expect(button(actionRow as HTMLElement, 'Deny')!.getAttribute('aria-disabled')).toBe('true')
    expect(actionRow.textContent).toContain('Answer sent. Waiting for the agent.')
  } finally {
    view.dispose()
  }
})

// --- Follow-ups ------------------------------------------------------------

const followItem = (id: string, index: number, state = 'queued') => ({
  id,
  text: `Queued follow-up ${index} ${'detail '.repeat(12)}`,
  bytes: 100 + index,
  state,
})

const followSnapshot = (version: number, over: Record<string, unknown> = {}) => ({
  schemaVersion: 1 as const,
  runtimeSessionId: 'session-1',
  generation: 1,
  version,
  delivery: 'ready' as const,
  items: Array.from({ length: 16 }, (_, index) => followItem(`follow-${index}`, index)),
  lastDelivery: { messageId: 'follow-0', status: 'accepted' as const },
  ...over,
})

test('follow-ups keep removal, pending and wording exact', async () => {
  const snapshot = followSnapshot(1)
  const removed: string[] = []
  let delivered = 0
  let setView!: (value: Record<string, unknown>) => void
  const view = mount(() => {
    const [state, change] = createSignal({ status: 'ready', snapshot })
    setView = change as never
    return (
      <ChatFollowUps
        binding={{
          view: state as never,
          enqueue: async () => true,
          remove: async (id: string) => {
            removed.push(id)
            return true
          },
          deliver: async () => {
            delivered += 1
            return true
          },
          observeVersion: () => {},
        }}
      />
    )
  })
  try {
    expect(view.host.textContent).toContain('Agent is waiting. Send queued messages one at a time.')
    expect(view.host.textContent).toContain('Last message delivered to the agent’s input.')
    const sendNext = button(view.host, 'Send next')!
    expect(sendNext.disabled).toBe(false)

    // A new view of the same snapshot changes nothing.
    const before = view.host.innerHTML
    setView({ status: 'ready', snapshot, notice: undefined })
    flush()
    expect(view.host.innerHTML).toBe(before)

    // A message being handed over cannot be removed; a pending change hides removal and disables Send next.
    const nextBase = followSnapshot(2)
    const nextItems = nextBase.items.map((item, index) =>
      index === 1 ? { ...item, state: 'dispatching' } : item
    )
    const next = { ...nextBase, items: nextItems }
    setView({ status: 'ready', snapshot: next })
    flush()
    expect(view.host.querySelectorAll('[data-slot="queue-follow-up-remove"]')).toHaveLength(15)
    setView({ status: 'ready', snapshot: next, pending: 'deliver' })
    flush()
    expect(view.host.querySelectorAll('[data-slot="queue-follow-up-remove"]')).toHaveLength(0)
    expect(button(view.host, 'Send next')!.disabled).toBe(true)
    setView({ status: 'ready', snapshot: next })
    flush()
    expect(button(view.host, 'Send next')!.disabled).toBe(false)
    expect(view.host.textContent).toContain('A message is being handed to the agent.')

    const remove = view.host.querySelector<HTMLButtonElement>(
      '[data-slot="queue-follow-up-remove"]'
    )!
    remove.focus()
    remove.click()
    expect(removed).toEqual(['follow-0'])
    const ambiguousBase = followSnapshot(3)
    const ambiguous = {
      ...ambiguousBase,
      items: [
        followItem('follow-0', 0),
        followItem('follow-1', 1, 'ambiguous'),
        ...ambiguousBase.items.slice(2),
      ],
    }
    setView({ status: 'ready', snapshot: ambiguous })
    flush()
    expect(view.host.textContent).toContain(
      'Delivery unconfirmed. Remove and queue it again to resend.'
    )
    button(view.host, 'Send next')!.click()
    expect(delivered).toBe(1)
  } finally {
    view.dispose()
  }
})

// --- Attachments -----------------------------------------------------------

const attachmentStates = [
  'stored',
  'stored',
  'stored',
  'stored',
  'stored',
  'failed',
  'unconfirmed',
  'uploading',
  'removalUnconfirmed',
  'unreconciled',
] as const

function attachmentItem(index: number, stateOverride?: string, messageOverride?: string) {
  const state = (stateOverride ?? attachmentStates[index % attachmentStates.length]) as string
  const source: Record<string, unknown> = {
    id: `att-${index}`,
    name: `file-${index}.txt`,
    byteLength: 1024 + index * 13,
    state,
    ...(index % 3 === 0 ? { previewSrc: 'https://example.com/image.png' } : {}),
    ...(state === 'failed'
      ? { message: `Failed ${index}: host refused` }
      : state === 'unconfirmed'
        ? { message: `Unconfirmed ${index}`, retryable: index % 2 === 0 }
        : state === 'unreconciled' || state === 'removalUnconfirmed'
          ? { message: `Not confirmed ${index}` }
          : {}),
    ...(messageOverride !== undefined ? { message: messageOverride } : {}),
  }
  return source
}

test('attachments keep labels, notices and actions exact', () => {
  const warning = spyOn(toast, 'warning')
  const error = spyOn(toast, 'error')
  const dismiss = spyOn(toast, 'dismiss')
  const items = Array.from({ length: 80 }, (_, index) => attachmentItem(index))
  const removed: string[] = []
  const retried: string[] = []
  let setView!: (value: Record<string, unknown>) => void
  const view = mount(() => {
    const [state, change] = createSignal({ items })
    setView = change as never
    return (
      <ChatAttachments
        binding={{
          view: state as never,
          notice: () => undefined,
          pick: async () => undefined,
          retry: async (id: string) => {
            retried.push(id)
          },
          remove: async (id: string) => {
            removed.push(id)
          },
          dismissNotice: () => {},
          arriving: () => undefined,
          stored: () => [],
          sent: () => {},
        }}
      />
    )
  })
  try {
    expect(view.host.textContent).toContain('Stored on this device. Sent with your next message.')
    expect(view.host.querySelector('[data-chat-attachments-status]')).not.toBeNull()
    expect(view.host.textContent).toContain('Not stored')
    expect(view.host.textContent).toContain('Not confirmed')
    expect(button(view.host, 'Try again')).toBeDefined()
    expect(warning.mock.calls.length + error.mock.calls.length).toBeGreaterThan(0)

    // A new view of the same items changes nothing.
    const before = view.host.innerHTML
    setView({ items })
    flush()
    expect(view.host.innerHTML).toBe(before)

    // One item changes state.
    const next = items.map((item, index) => (index === 5 ? attachmentItem(index, 'stored') : item))
    setView({ items: next })
    flush()

    const remove = view.host.querySelector<HTMLButtonElement>('[data-attachment-remove]')!
    remove.focus()
    remove.click()
    expect(removed).toEqual(['att-0'])
    button(view.host, 'Try again')!.click()
    expect(retried).toEqual(['att-6'])

    // All items non-stored: the stored line disappears, leaving its sr-only live region.
    setView({ items: [attachmentItem(7, 'failed', 'still refused')] })
    flush()
    expect(view.host.querySelector('[data-chat-attachments-status]')).toBeNull()
    expect(view.host.textContent).not.toContain('Stored on this device')
    expect(view.host.querySelector('p[role="status"]')?.className).toBe('sr-only')
  } finally {
    view.dispose()
    warning.mockRestore()
    error.mockRestore()
    dismiss.mockRestore()
  }
})

// --- Usage -----------------------------------------------------------------

function usageFigure(index: number, amountOverride?: string) {
  const breakdown = {
    input: 100 + index,
    output: 20 + index,
    cacheRead: 500 + index,
    cacheWrite: 10,
    reasoning: 5,
  }
  const cost = {
    amount:
      amountOverride ??
      (index % 2 === 0 ? (0.001 * (index + 1)).toFixed(6) : (2.5 + index * 0.3).toFixed(2)),
    currency: 'USD',
  }
  const model = { providerId: 'anthropic', modelId: `model-${index % 3}` }
  return { model, used: 1000 + index * 31, total: 200_000, breakdown, cost }
}

test('usage figures and cost keep exact text across refreshes and updates', () => {
  const values = Array.from({ length: 12 }, (_, index) => usageFigure(index))
  let setTick!: (fn: (value: number) => number) => void
  let setUpdated!: (value: { index: number; value: ReturnType<typeof usageFigure> }) => void
  const view = mount(() => {
    const [tick, changeTick] = createSignal(0)
    const [updated, changeUpdated] = createSignal<{
      index: number
      value: ReturnType<typeof usageFigure>
    }>()
    setTick = changeTick
    setUpdated = changeUpdated as never
    return (
      <div>
        {values.map((value, index) => (
          <ChatUsage
            usage={(() => {
              tick()
              const next = updated()
              return next && next.index === index ? next.value : value
            })()}
          />
        ))}
      </div>
    )
  })
  try {
    expect(view.host.textContent).toContain('Cost <$0.01')
    expect(view.host.textContent).toContain('Cost $0.01')
    const cost = view.host.querySelector('[data-usage-cost]')!
    expect(cost.getAttribute('title')).toBe('0.001000 USD')
    const trigger = view.host.querySelector<HTMLButtonElement>('button[data-slot="context"]')!
    expect(trigger.getAttribute('aria-label')).toMatch(/^\d+% of context used/)
    expect(trigger.textContent).toMatch(/\d+%/)
    const before = view.host.innerHTML
    setTick((value) => value + 1)
    flush()
    expect(view.host.innerHTML).toBe(before)

    // One changed usage updates its own figures and cost.
    const changed = usageFigure(7, '1.23')
    setUpdated({ index: 0, value: changed })
    flush()
    expect(view.host.querySelector('[data-usage-cost]')!.textContent).toContain('Cost $1.23')
    expect(view.host.querySelector('[data-usage-cost]')!.getAttribute('title')).toBe('1.23 USD')
  } finally {
    view.dispose()
  }
})

// --- Results ---------------------------------------------------------------

const resultEntry = (result: Record<string, unknown>, id: string) => ({
  type: 'result',
  id,
  eventIds: [id],
  result,
})

const terminalResult = (index: number, text?: string) => {
  const spans = Array.from({ length: 40 }, (_, span) => ({
    start: span * 10,
    end: span * 10 + 5,
    style: span % 2 === 0 ? { fg: 2, bold: true as const } : {},
  }))
  return {
    type: 'terminal',
    terminalId: `term-${index}`,
    commandId: `cmd-${index}`,
    command: `bun test pkg-${index}`,
    phase: 'finished',
    status: index % 2 === 0 ? 'failed' : 'succeeded',
    text: text ?? `output ${index}\n` + 'line\n'.repeat(20),
    spans,
    cut: index === 0,
    exitCode: index % 2 === 0 ? 1 : 0,
    durationMs: 125_000,
    streams: index === 0 ? ['stdout', 'stderr'] : ['combined'],
  }
}

test('result lines keep output, status, files, plans, tasks and checkpoints exact across updates', () => {
  const terminal = resultEntry(terminalResult(0), 'terminal-0')
  const failure = resultEntry(
    {
      type: 'failure',
      failureId: 'failure-0',
      name: 'Failure 0',
      message: `boom 0: ${'detail '.repeat(40)}\nsecond line`,
      frames: [0, 1].map((frame) => ({
        functionName: `fn${frame}`,
        location: `packages/pkg/file-${frame}.ts`,
        line: frame + 1,
        column: 2,
      })),
    },
    'failure-0'
  )
  const files = resultEntry(
    {
      type: 'files',
      changeSetId: 'change-0',
      files: [
        { path: 'src/a.ts', change: 'added', additions: 3, deletions: 0 },
        { path: 'src/b.ts', change: 'modified', additions: 2, deletions: 1 },
        {
          path: 'src/c.ts',
          change: 'renamed',
          previousPath: 'src/old.ts',
          additions: 0,
          deletions: 0,
        },
      ],
      complete: true,
      summary: { files: 3, additions: 5, deletions: 1 },
    },
    'files-0'
  )
  const plan = resultEntry(
    {
      type: 'plan',
      planId: 'plan-0',
      status: 'in_progress',
      title: 'Plan 0',
      items: [
        { id: 'step-0', title: 'Step 0', status: 'completed', description: 'first' },
        { id: 'step-1', title: 'Step 1', status: 'in_progress', description: 'second' },
        { id: 'step-2', title: 'Step 2', status: 'pending' },
      ],
      complete: true,
    },
    'plan-0'
  )
  const task = resultEntry(
    {
      type: 'task',
      taskId: 'task-0',
      title: 'Task 0',
      status: 'in_progress',
      description: 'Task description',
      todos: [
        { id: 'todo-0', title: 'Todo 0', status: 'completed', description: 'done' },
        { id: 'todo-1', title: 'Todo 1', status: 'pending', description: 'next' },
      ],
    },
    'task-0'
  )
  const checkpoint = resultEntry(
    {
      type: 'checkpoint',
      checkpointId: 'cp-0',
      name: 'Checkpoint 0',
      createdAt: '2026-10-14T10:00:00.000Z',
      restorable: true,
    },
    'checkpoint-0'
  )
  const planIncomplete = resultEntry(
    {
      type: 'plan',
      planId: 'plan-1',
      status: 'in_progress',
      title: 'Open plan',
      items: [
        { id: 'open-0', title: 'Open step', status: 'in_progress', description: 'work' },
        { id: 'open-1', title: 'Later step', status: 'pending' },
      ],
    },
    'plan-1'
  )
  const entries = [terminal, failure, files, plan, task, checkpoint, planIncomplete]
  const restored: Array<{ checkpointId: string; checkpointEventId: string }> = []
  let setTick!: (fn: (value: number) => number) => void
  let setUpdated!: (
    value: { index: number; entry: ReturnType<typeof resultEntry> } | undefined
  ) => void
  let setLive!: (value: boolean) => void
  const view = mount(() => {
    const [tick, changeTick] = createSignal(0)
    const [updated, changeUpdated] = createSignal<{
      index: number
      entry: ReturnType<typeof resultEntry>
    }>()
    const [live, changeLive] = createSignal(true)
    setTick = changeTick
    setUpdated = changeUpdated as never
    setLive = changeLive
    return (
      <Trace>
        {entries.map((entry, index) => (
          <ResultLine
            entry={() => {
              tick()
              const next = updated()
              return (next && next.index === index ? next.entry : entry) as never
            }}
            live={() => live()}
            onRestoreCheckpoint={(restoredCheckpoint) => {
              restored.push(restoredCheckpoint)
            }}
          />
        ))}
      </Trace>
    )
  })
  try {
    expect(view.host.textContent).toContain('bun test pkg-0')
    expect(view.host.textContent).not.toContain('output 0')
    const failureLine = view.host.querySelector('[data-result="failure"]')!
    expect(failureLine.textContent).toContain('Failure 0')
    expect(failureLine.textContent).toContain('boom 0:')
    expect(failureLine.textContent).not.toContain('second line')
    const filesLine = view.host.querySelector('[data-result="files"]')!
    expect(filesLine.textContent).toContain('3 files · +5 −1')
    const checkpointLine = view.host.querySelector('[data-result="checkpoint"]')!
    expect(checkpointLine.textContent).toContain('Checkpoint 0')
    expect(checkpointLine.textContent).toContain('2026-10-14 10:00 UTC')
    expect(button(checkpointLine as HTMLElement, 'Restore')).toBeDefined()
    // Plan is open by default: its progress, status words and descriptions are preserved.
    expect(view.host.textContent).toContain('Plan 0')
    expect(view.host.textContent).toContain('1 of 3 steps done')
    expect(view.host.textContent).toContain('Step 0')
    expect(view.host.textContent).toContain('second')
    expect(view.host.textContent).toContain('Open plan')
    expect(view.host.textContent).toContain('in progress — work')
    expect(view.host.textContent).toContain(
      'The producer did not say whether this list is complete, so no progress is computed.'
    )
    // Task is a folded disclosure; opening builds its todo list.
    const taskLine = view.host.querySelector('[data-result="task"]')!
    expect(taskLine.textContent).not.toContain('Todo 0')
    ;(taskLine.querySelector('button') as HTMLButtonElement).click()
    flush()
    expect(taskLine.textContent).toContain('Todo 0')
    expect(taskLine.textContent).toContain('Todo 1')

    // An unchanged refresh changes nothing.
    const before = view.host.innerHTML
    setTick((value) => value + 1)
    flush()
    expect(view.host.innerHTML).toBe(before)

    // Live changes update in-progress wording and task status.
    setLive(false)
    flush()
    expect(view.host.textContent).toContain('not finished')
    setLive(true)
    flush()

    // Update a terminal result: its new output is rendered.
    const nextTerminal = resultEntry(terminalResult(0, 'updated output\n'), 'terminal-0')
    setUpdated({ index: 0, entry: nextTerminal })
    flush()
    const terminalLine = view.host.querySelector('[data-result="terminal"]')!
    expect(terminalLine.textContent).toContain('bun test pkg-0')
    ;(terminalLine.querySelector('button') as HTMLButtonElement).click()
    flush()
    expect(terminalLine.textContent).toContain('updated output')
    setTick((value) => value + 1)
    flush()

    // Open failure stacks and file lists keep their exact content.
    ;(failureLine.querySelector('button') as HTMLButtonElement).click()
    flush()
    expect(failureLine.textContent).toContain('fn0')
    ;(filesLine.querySelector('button') as HTMLButtonElement).click()
    flush()
    expect(filesLine.textContent).toContain('a.ts')
    expect(filesLine.textContent).toContain('old.ts')
  } finally {
    view.dispose()
  }
})

test('a large test run projects in linear time with the same counts and failures', () => {
  const suiteCount = 1
  const testCount = 400
  const suites = Array.from({ length: suiteCount }, (_, index) => ({
    suiteId: `suite-${index}`,
    name: 'Test suite',
    status: 'passed' as const,
    durationMs: 100,
  }))
  const tests = Array.from({ length: testCount }, (_, index) => ({
    testId: `test-${index}`,
    name: `Case ${index}`,
    status: 'passed' as const,
    suiteId: 'suite-0',
    durationMs: 2,
  }))
  const failure = {
    failureId: 'loose-failure',
    name: 'Loose failure',
    message: 'no test names this failure',
    frames: [],
  }
  const result = {
    type: 'test_run',
    testRunId: 'run-0',
    status: 'failed',
    summary: { total: testCount, passed: testCount, failed: 1 },
    suites,
    tests,
    failures: [failure],
    complete: true,
  }
  const entry = resultEntry(result, 'testrun-0')
  const view = mount(() => (
    <Trace>
      <ResultLine entry={() => entry as never} live={() => true} />
    </Trace>
  ))
  try {
    let yields = 0
    const originalIterator = Array.prototype[Symbol.iterator]
    // oxlint-disable-next-line no-extend-native -- count array iteration for the O(n²) guard
    Array.prototype[Symbol.iterator] = function () {
      const iterator = originalIterator.call(this)
      return {
        next() {
          const step = iterator.next()
          if (!step.done) yields += 1
          return step
        },
        [Symbol.iterator]() {
          return this
        },
      } as ArrayIterator<unknown>
    }
    try {
      ;(view.host.querySelector('button') as HTMLButtonElement).click()
      flush()
    } finally {
      // oxlint-disable-next-line no-extend-native -- restore the patched iterator
      Array.prototype[Symbol.iterator] = originalIterator
    }
    expect(view.host.textContent).toContain('400 passed')
    expect(view.host.textContent).toContain('Loose failure')
    expect(view.host.textContent).toContain('no test names this failure')
    // Grouping the tests by copying each group would pass tens of thousands of entries.
    expect(yields).toBeLessThan(20_000)
  } finally {
    view.dispose()
  }
})

test('an open test run updates suites and unattached failures when its result changes', () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- local fixture builder
  const run = (label: string) => ({
    type: 'test_run',
    testRunId: 'run-open',
    status: 'failed',
    suites: [{ suiteId: 's1', name: `Suite ${label}`, status: 'failed', durationMs: 50 }],
    tests: [
      { testId: 't1', name: `Pass ${label}`, status: 'passed', suiteId: 's1', durationMs: 2 },
      {
        testId: 't2',
        name: `Fail ${label}`,
        status: 'failed',
        suiteId: 's1',
        durationMs: 3,
        failureIds: ['f1'],
      },
      { testId: 't3', name: `Loose ${label}`, status: 'running', suiteId: 'missing' },
    ],
    failures: [
      { failureId: 'f1', name: 'Attached', message: `attached ${label}`, frames: [] },
      { failureId: 'f2', name: 'Loose', message: `unattached ${label}`, frames: [] },
    ],
    complete: false,
  })
  let setEntry!: (value: ReturnType<typeof resultEntry>) => void
  const view = mount(() => {
    const [entry, change] = createSignal(resultEntry(run('one'), 'testrun-open'))
    setEntry = change as never
    return (
      <Trace>
        <ResultLine entry={() => entry() as never} live={() => true} />
      </Trace>
    )
  })
  try {
    ;(view.host.querySelector('button') as HTMLButtonElement).click()
    flush()
    expect(view.host.textContent).toContain('Suite one')
    expect(view.host.textContent).toContain('Tests')
    expect(view.host.textContent).toContain('unattached one')
    expect(view.host.textContent).toContain('The producer marked this report incomplete.')
    setEntry(resultEntry(run('two'), 'testrun-open'))
    flush()
    expect(view.host.textContent).toContain('Suite two')
    expect(view.host.textContent).toContain('unattached two')
    expect(view.host.textContent).not.toContain('Suite one')
  } finally {
    view.dispose()
  }
})

test('a folded terminal builds no output until opened and draws each new result', () => {
  const entry = resultEntry(terminalResult(0, 'unique-output-marker'), 'terminal-0')
  let setEntry!: (value: ReturnType<typeof resultEntry>) => void
  const view = mount(() => {
    const [current, change] = createSignal(entry)
    setEntry = change as never
    return (
      <Trace>
        <ResultLine entry={() => current() as never} live={() => false} />
      </Trace>
    )
  })
  try {
    expect(view.host.textContent).not.toContain('unique-output-marker')
    const trigger = view.host.querySelector<HTMLButtonElement>(
      '[data-entry-id="terminal-0"] button'
    )!
    trigger.click()
    flush()
    expect(view.host.textContent).toContain('unique-output-marker')
    setEntry(resultEntry(terminalResult(0, 'second-output'), 'terminal-0'))
    flush()
    expect(view.host.textContent).toContain('second-output')
  } finally {
    view.dispose()
  }
})
