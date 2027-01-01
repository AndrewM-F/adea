// The chat cards render immutable transcript/tray/queue/usage snapshots. An unchanged
// refresh must reuse their projections instead of rescanning, reparsing or reformatting
// every row; a new snapshot must still update exactly once with the same wording,
// status, controls, focus and accessible names.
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

type Counters = Record<string, number>
const counter = (): { counts: Counters; bump(key: string): void; reset(): void } => {
  const counts: Counters = {}
  return {
    counts,
    bump(key) {
      counts[key] = (counts[key] ?? 0) + 1
    },
    reset() {
      for (const key of Object.keys(counts)) delete counts[key]
    },
  }
}
const sum = (counts: Counters, prefix: string) =>
  Object.entries(counts)
    .filter(([key]) => key.startsWith(prefix))
    .reduce((total, [, value]) => total + value, 0)

function countedFields<T extends Record<string, unknown>>(
  source: T,
  hit: (key: string) => void,
  prefix: string,
  fields: readonly string[]
): T {
  const target: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (fields.includes(key)) {
      Object.defineProperty(target, key, {
        enumerable: true,
        get() {
          hit(`${prefix}.${key}`)
          return value
        },
      })
    } else target[key] = value
  }
  return target as T
}

function countedArray<T>(
  values: readonly T[],
  hit: (key: string) => void,
  prefix: string
): readonly T[] {
  return new Proxy([...values], {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^(0|[1-9][0-9]*)$/.test(property))
        hit(`${prefix}[index]`)
      else if (property === 'length') hit(`${prefix}.length`)
      else if (
        property === 'map' ||
        property === 'filter' ||
        property === 'some' ||
        property === 'flatMap' ||
        property === 'slice' ||
        property === 'forEach' ||
        property === 'every'
      )
        hit(`${prefix}.${property}`)
      else if (property === Symbol.iterator) hit(`${prefix}.iterator`)
      return Reflect.get(target, property, receiver)
    },
  })
}

function countFormats() {
  const formats = counter()
  const RealIntlNumberFormat = Intl.NumberFormat
  const RealDate = Date
  class CountingDate extends RealDate {
    constructor(...args: ConstructorParameters<typeof Date>) {
      super(...args)
      if (args.length > 0) formats.bump('date.construct')
    }
    override toISOString() {
      formats.bump('date.toISOString')
      return super.toISOString()
    }
  }
  const CountingNumberFormat = new Proxy(RealIntlNumberFormat, {
    construct(target, args, newTarget) {
      formats.bump('intl.NumberFormat')
      return Reflect.construct(target, args, newTarget)
    },
  })
  Intl.NumberFormat = CountingNumberFormat as typeof Intl.NumberFormat
  globalThis.Date = CountingDate as DateConstructor
  return {
    formats,
    restore() {
      Intl.NumberFormat = RealIntlNumberFormat
      globalThis.Date = RealDate
    },
  }
}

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
  hit: (key: string) => void,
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
  return {
    item: countedFields(item, hit, 'approval.item', [
      'id',
      'label',
      'kind',
      'text',
      'requestContext',
      'requestContextIncomplete',
      'state',
      'interaction',
      'event',
    ]),
    outcome:
      outcome === undefined
        ? undefined
        : countedFields(outcome, hit, 'approval.outcome', ['decision', 'decidedAt']),
  }
}

test('approvals reuse card projections and keep answers, details and dates exact', async () => {
  const counts = counter()
  const rows = Array.from({ length: 60 }, (_, index) => approvalRow(counts.bump, index))
  const resolvedCalls: Array<{ eventId: string; resolution: string }> = []
  let setTick!: (fn: (value: number) => number) => void
  let setUpdated!: (value: ReturnType<typeof approvalRow> | undefined) => void
  let restoreFormats: (() => void) | undefined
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

    // Same item/outcome objects on an unchanged refresh: no card operand or date work.
    const formats = countFormats()
    restoreFormats = formats.restore
    counts.reset()
    formats.formats.reset()
    setTick((value) => value + 1)
    flush()
    expect(counts.counts).toEqual({})
    expect(formats.formats.counts).toEqual({})

    // A changed item/outcome reads and formats once, and the card updates.
    const next = approvalRow(counts.bump, 0, {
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
    counts.reset()
    formats.formats.reset()
    setUpdated(next)
    flush()
    expect(formats.formats.counts['date.construct']).toBe(1)
    expect(formats.formats.counts['date.toISOString']).toBe(1)
    const changed = view.host.querySelector('[data-entry-id="approval-0"]')!
    expect(changed.textContent).toContain('Changed approval')
    expect(changed.textContent).toContain('Approved at 2026-10-15 11:22 UTC')
    restoreFormats?.()
    restoreFormats = undefined

    expect(button(changed as HTMLElement, 'Approve')).toBeUndefined()
    expect(changed.textContent).toContain('Approved')

    const actionRow = view.host.querySelector('[data-entry-id="approval-1"]')!
    counts.reset()
    const approve = button(actionRow as HTMLElement, 'Approve')!
    approve.focus()
    approve.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    flush()
    expect(resolvedCalls).toEqual([{ eventId: 'event-1', resolution: 'approved' }])
    expect(button(actionRow as HTMLElement, 'Approve')!.getAttribute('aria-disabled')).toBe('true')
    expect(button(actionRow as HTMLElement, 'Deny')!.getAttribute('aria-disabled')).toBe('true')
    expect(actionRow.textContent).toContain('Answer sent. Waiting for the agent.')
    expect(counts.counts['approval.item.event']).toBe(1)
  } finally {
    restoreFormats?.()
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

test('follow-ups project a snapshot once and keep removal, pending and wording exact', async () => {
  const counts = counter()
  const items = countedArray(
    followSnapshot(1).items.map((item) =>
      countedFields(item, counts.bump, 'follow.item', ['id', 'text', 'state'])
    ),
    counts.bump,
    'follow.items'
  )
  const snapshot = { ...followSnapshot(1), items }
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

    // A new view wrapper carrying the same snapshot: no item mapping or fixture reads.
    counts.reset()
    setView({ status: 'ready', snapshot, notice: undefined })
    flush()
    expect(sum(counts.counts, 'follow.')).toBe(0)

    // A new snapshot maps its items once; a pending change hides removal and disables Send next.
    counts.reset()
    const nextBase = followSnapshot(2)
    const nextItems = countedArray(
      nextBase.items.map((item, index) => (index === 1 ? { ...item, state: 'dispatching' } : item)),
      counts.bump,
      'follow.next'
    )
    const next = { ...nextBase, items: nextItems }
    setView({ status: 'ready', snapshot: next })
    flush()
    expect(counts.counts['follow.next.map']).toBe(1)
    expect(counts.counts['follow.next[index]']).toBeLessThanOrEqual(16 * 4)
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

function attachmentItem(
  hit: (key: string) => void,
  index: number,
  stateOverride?: string,
  messageOverride?: string
) {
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
  return countedFields(source, hit, 'att.item', [
    'id',
    'name',
    'byteLength',
    'state',
    'previewSrc',
    'message',
    'retryable',
  ])
}

test('attachments scan each tray snapshot once and keep labels, notices and actions exact', () => {
  const warning = spyOn(toast, 'warning')
  const error = spyOn(toast, 'error')
  const dismiss = spyOn(toast, 'dismiss')
  const counts = counter()
  const items = Array.from({ length: 80 }, (_, index) => attachmentItem(counts.bump, index))
  const initialItems = countedArray(items, counts.bump, 'att.items')
  const removed: string[] = []
  const retried: string[] = []
  let setView!: (value: Record<string, unknown>) => void
  const view = mount(() => {
    const [state, change] = createSignal({ items: initialItems })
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

    // Same items array in a new view wrapper: no rescan or row reads.
    counts.reset()
    setView({ items: initialItems })
    flush()
    expect(sum(counts.counts, 'att.')).toBe(0)

    // One changed item: one state read per item for the stored line, and the changed row only.
    counts.reset()
    const next = items.map((item, index) =>
      index === 5 ? attachmentItem(counts.bump, index, 'stored') : item
    )
    setView({ items: countedArray(next, counts.bump, 'att.itemsNext') })
    flush()
    expect(counts.counts['att.itemsNext.filter']).toBeUndefined()
    expect(counts.counts['att.itemsNext.map']).toBeUndefined()
    expect(counts.counts['att.itemsNext.some']).toBeUndefined()
    expect(counts.counts['att.item.state']).toBeLessThanOrEqual(items.length + 2)
    expect(counts.counts['att.item.message'] ?? 0).toBeLessThanOrEqual(2)

    const remove = view.host.querySelector<HTMLButtonElement>('[data-attachment-remove]')!
    remove.focus()
    remove.click()
    expect(removed).toEqual(['att-0'])
    button(view.host, 'Try again')!.click()
    expect(retried).toEqual(['att-6'])

    // All items non-stored: the stored line disappears, leaving its sr-only live region.
    setView({ items: [attachmentItem(counts.bump, 7, 'failed', 'still refused')] })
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

function usageFigure(hit: (key: string) => void, index: number, amountOverride?: string) {
  const breakdown = countedFields(
    {
      input: 100 + index,
      output: 20 + index,
      cacheRead: 500 + index,
      cacheWrite: 10,
      reasoning: 5,
    },
    hit,
    'usage.breakdown',
    ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']
  )
  const cost = countedFields(
    {
      amount:
        amountOverride ??
        (index % 2 === 0 ? (0.001 * (index + 1)).toFixed(6) : (2.5 + index * 0.3).toFixed(2)),
      currency: 'USD',
    },
    hit,
    'usage.cost',
    ['amount', 'currency']
  )
  const model = countedFields(
    { providerId: 'anthropic', modelId: `model-${index % 3}` },
    hit,
    'usage.model',
    ['providerId', 'modelId']
  )
  return countedFields(
    { model, used: 1000 + index * 31, total: 200_000, breakdown, cost },
    hit,
    'usage',
    ['used', 'total', 'breakdown', 'cost', 'model']
  )
}

test('usage figures and cost keep exact text and skip unchanged refreshes', () => {
  const counts = counter()
  const values = Array.from({ length: 12 }, (_, index) => usageFigure(counts.bump, index))
  let setTick!: (fn: (value: number) => number) => void
  let setUpdated!: (value: { index: number; value: ReturnType<typeof usageFigure> }) => void
  let restoreFormats: (() => void) | undefined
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

    const formats = countFormats()
    restoreFormats = formats.restore
    counts.reset()
    formats.formats.reset()
    setTick((value) => value + 1)
    flush()
    expect(counts.counts).toEqual({})
    expect(formats.formats.counts).toEqual({})

    // One changed usage updates its own figures/cost exactly once.
    const changed = usageFigure(counts.bump, 7, '1.23')
    counts.reset()
    formats.formats.reset()
    setUpdated({ index: 0, value: changed })
    flush()
    expect(counts.counts['usage.cost.amount']).toBeLessThanOrEqual(2)
    expect(counts.counts['usage.used']).toBeLessThanOrEqual(2)
    expect(view.host.querySelector('[data-usage-cost]')!.textContent).toContain('Cost $1.23')
    expect(view.host.querySelector('[data-usage-cost]')!.getAttribute('title')).toBe('1.23 USD')
    restoreFormats?.()
    restoreFormats = undefined
  } finally {
    restoreFormats?.()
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

const terminalResult = (hit: (key: string) => void, index: number, text?: string) => {
  const spans = Array.from({ length: 40 }, (_, span) => ({
    start: span * 10,
    end: span * 10 + 5,
    style: span % 2 === 0 ? { fg: 2, bold: true as const } : {},
  }))
  return countedFields(
    {
      type: 'terminal',
      terminalId: `term-${index}`,
      commandId: `cmd-${index}`,
      command: `bun test pkg-${index}`,
      phase: 'finished',
      status: index % 2 === 0 ? 'failed' : 'succeeded',
      text: text ?? `output ${index}\n` + 'line\n'.repeat(20),
      spans: countedArray(spans, hit, 'terminal.spans'),
      cut: index === 0,
      exitCode: index % 2 === 0 ? 1 : 0,
      durationMs: 125_000,
      streams: index === 0 ? ['stdout', 'stderr'] : ['combined'],
    },
    hit,
    'terminal',
    ['text', 'spans', 'status', 'command', 'durationMs', 'cut', 'streams', 'exitCode']
  )
}

test('result lines keep output, status, files, plans, tasks and checkpoints exact across updates', () => {
  const counts = counter()
  const terminal = resultEntry(terminalResult(counts.bump, 0), 'terminal-0')
  const failure = resultEntry(
    countedFields(
      {
        type: 'failure',
        failureId: 'failure-0',
        name: 'Failure 0',
        message: `boom 0: ${'detail '.repeat(40)}\nsecond line`,
        frames: countedArray(
          [0, 1].map((frame) =>
            countedFields(
              {
                functionName: `fn${frame}`,
                location: `packages/pkg/file-${frame}.ts`,
                line: frame + 1,
                column: 2,
              },
              counts.bump,
              'failure.frame',
              ['functionName', 'location', 'line', 'column']
            )
          ),
          counts.bump,
          'failure.frames'
        ),
      },
      counts.bump,
      'failure',
      ['failureId', 'name', 'message', 'frames']
    ),
    'failure-0'
  )
  const files = resultEntry(
    countedFields(
      {
        type: 'files',
        changeSetId: 'change-0',
        files: countedArray(
          [
            { path: 'src/a.ts', change: 'added', additions: 3, deletions: 0 },
            { path: 'src/b.ts', change: 'modified', additions: 2, deletions: 1 },
            {
              path: 'src/c.ts',
              change: 'renamed',
              previousPath: 'src/old.ts',
              additions: 0,
              deletions: 0,
            },
          ].map((file) =>
            countedFields(file, counts.bump, 'files.file', [
              'path',
              'change',
              'previousPath',
              'additions',
              'deletions',
            ])
          ),
          counts.bump,
          'files.list'
        ),
        complete: true,
        summary: { files: 3, additions: 5, deletions: 1 },
      },
      counts.bump,
      'files',
      ['files', 'complete', 'summary']
    ),
    'files-0'
  )
  const plan = resultEntry(
    countedFields(
      {
        type: 'plan',
        planId: 'plan-0',
        status: 'in_progress',
        title: 'Plan 0',
        items: countedArray(
          [
            { id: 'step-0', title: 'Step 0', status: 'completed', description: 'first' },
            { id: 'step-1', title: 'Step 1', status: 'in_progress', description: 'second' },
            { id: 'step-2', title: 'Step 2', status: 'pending' },
          ].map((item) =>
            countedFields(item, counts.bump, 'plan.item', ['id', 'title', 'status', 'description'])
          ),
          counts.bump,
          'plan.items'
        ),
        complete: true,
      },
      counts.bump,
      'plan',
      ['status', 'title', 'items', 'complete', 'summary']
    ),
    'plan-0'
  )
  const task = resultEntry(
    countedFields(
      {
        type: 'task',
        taskId: 'task-0',
        title: 'Task 0',
        status: 'in_progress',
        description: 'Task description',
        todos: countedArray(
          [
            { id: 'todo-0', title: 'Todo 0', status: 'completed', description: 'done' },
            { id: 'todo-1', title: 'Todo 1', status: 'pending', description: 'next' },
          ].map((item) =>
            countedFields(item, counts.bump, 'task.todo', ['id', 'title', 'status', 'description'])
          ),
          counts.bump,
          'task.todos'
        ),
      },
      counts.bump,
      'task',
      ['title', 'status', 'description', 'todos']
    ),
    'task-0'
  )
  const checkpoint = resultEntry(
    countedFields(
      {
        type: 'checkpoint',
        checkpointId: 'cp-0',
        name: 'Checkpoint 0',
        createdAt: '2026-10-14T10:00:00.000Z',
        restorable: true,
      },
      counts.bump,
      'checkpoint',
      ['checkpointId', 'name', 'createdAt', 'restorable']
    ),
    'checkpoint-0'
  )
  const planIncomplete = resultEntry(
    countedFields(
      {
        type: 'plan',
        planId: 'plan-1',
        status: 'in_progress',
        title: 'Open plan',
        items: countedArray(
          [
            { id: 'open-0', title: 'Open step', status: 'in_progress', description: 'work' },
            { id: 'open-1', title: 'Later step', status: 'pending' },
          ].map((item) =>
            countedFields(item, counts.bump, 'plan.item', ['id', 'title', 'status', 'description'])
          ),
          counts.bump,
          'plan.items'
        ),
      },
      counts.bump,
      'plan',
      ['status', 'title', 'items', 'complete', 'summary']
    ),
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

    // Unchanged refresh: no result projection rereads any fixture.
    counts.reset()
    setTick((value) => value + 1)
    flush()
    expect(counts.counts).toEqual({})

    // Live changes update in-progress wording and task status.
    setLive(false)
    flush()
    expect(view.host.textContent).toContain('not finished')
    setLive(true)
    flush()

    // Update a terminal result: its new output is built once and rendered.
    counts.reset()
    const nextTerminal = resultEntry(
      terminalResult(counts.bump, 0, 'updated output\n'),
      'terminal-0'
    )
    setUpdated({ index: 0, entry: nextTerminal })
    flush()
    const terminalLine = view.host.querySelector('[data-result="terminal"]')!
    expect(terminalLine.textContent).toContain('bun test pkg-0')
    ;(terminalLine.querySelector('button') as HTMLButtonElement).click()
    flush()
    expect(terminalLine.textContent).toContain('updated output')
    expect(counts.counts['terminal.spans[index]']).toBe(40)
    counts.reset()
    setTick((value) => value + 1)
    flush()
    expect(counts.counts['terminal.spans[index]']).toBeUndefined()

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
  const counts = counter()
  const countedSuites = countedArray(
    suites.map((suite) =>
      countedFields(suite, counts.bump, 'suite', ['suiteId', 'name', 'status', 'durationMs'])
    ),
    counts.bump,
    'suites'
  )
  const countedTests = countedArray(
    tests.map((testCase) =>
      countedFields(testCase, counts.bump, 'test', [
        'testId',
        'name',
        'status',
        'suiteId',
        'durationMs',
      ])
    ),
    counts.bump,
    'tests'
  )
  const countedFailure = countedFields(failure, counts.bump, 'failure', [
    'failureId',
    'name',
    'message',
    'frames',
  ])
  const countedResult = countedFields(
    {
      ...result,
      suites: countedSuites,
      tests: countedTests,
      failures: countedArray([countedFailure], counts.bump, 'failures'),
    },
    counts.bump,
    'run',
    ['status', 'summary', 'suites', 'tests', 'failures', 'complete']
  )
  const countedEntry = resultEntry(countedResult, 'testrun-0')
  const view = mount(() => (
    <Trace>
      <ResultLine entry={() => countedEntry as never} live={() => true} />
    </Trace>
  ))
  try {
    counts.reset()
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
    // Four redundant O(n²) suite rebuilds copied tens of thousands of entries; one linear
    // projection reads each test once plus UI overhead.
    expect(yields).toBeLessThan(20_000)
    expect(counts.counts['tests[index]']).toBeLessThanOrEqual(testCount * 3)
    expect(counts.counts['run.tests']).toBeLessThanOrEqual(2)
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

test('a folded terminal builds no output until opened and rebuilds once per new result', () => {
  const counts = counter()
  const entry = resultEntry(terminalResult(counts.bump, 0, 'unique-output-marker'), 'terminal-0')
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
    expect(counts.counts['terminal.spans[index]']).toBeUndefined()
    const trigger = view.host.querySelector<HTMLButtonElement>(
      '[data-entry-id="terminal-0"] button'
    )!
    trigger.click()
    flush()
    expect(view.host.textContent).toContain('unique-output-marker')
    expect(counts.counts['terminal.spans[index]']).toBe(40)
    counts.reset()
    setEntry(resultEntry(terminalResult(counts.bump, 0, 'second-output'), 'terminal-0'))
    flush()
    expect(view.host.textContent).toContain('second-output')
    expect(counts.counts['terminal.spans[index]']).toBe(40)
  } finally {
    view.dispose()
  }
})
