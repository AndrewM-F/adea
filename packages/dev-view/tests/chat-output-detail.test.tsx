// One transcript drawn at each output detail: the answer and what every detail shows stay, and
// only how much of the work between them is open changes.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { ChatTranscript } = await import('../src/chat/chat-transcript')
const { LeadTurnEventTranscript } = await import('../src/chat/lead-turn-transcript')

afterAll(() => GlobalRegistrator.unregister())

let sequence = 0
function raw(kind: string, payload: unknown, id: string, at: string): RuntimeEvent {
  sequence += 1
  return {
    schemaVersion: 1,
    eventId: id,
    runtimeSessionId: 'session-1',
    harnessRunId: 'run-1',
    generation: 1,
    seq: String(sequence),
    occurredAt: at,
    receivedAt: at,
    source: 'native',
    sourceEventId: `s${sequence}`,
    confidence: 'authoritative',
    classification: 'restricted_local',
    kind,
    payload,
  } as RuntimeEvent
}

const call = (
  id: string,
  phase: 'started' | 'completed' | 'failed',
  name: string,
  input: unknown
) =>
  raw(
    `tool.${phase}`,
    {
      schemaVersion: 1,
      callId: id,
      phase,
      permissionEligibility: 'unknown',
      name,
      input: { type: 'inline', value: input },
    },
    `${id}-${phase}`,
    '2026-12-02T10:00:30Z'
  )

const events: RuntimeEvent[] = [
  raw('turn.user_input', { text: 'Fix the test' }, 'prompt', '2026-12-02T10:00:00Z'),
  raw(
    'turn.assistant_message',
    { text: 'Looking around first.' },
    'interim',
    '2026-12-02T10:00:01Z'
  ),
  call('read', 'completed', 'Read', { file_path: 'src/a.ts' }),
  call('grep', 'completed', 'Grep', { pattern: 'TODO', path: 'src' }),
  call('test', 'completed', 'Bash', { command: 'bun test' }),
  raw('turn.assistant_message', { text: 'All tests pass now.' }, 'answer', '2026-12-02T10:02:14Z'),
]

function draw(detail: 'minimal' | 'standard' | 'detailed') {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <ChatTranscript events={events} resetKey="session-1:1" detail={detail} inline />,
    host
  )
  return {
    text: () => host.textContent ?? '',
    host,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** One call, drawn and opened. */
async function opened(kind: string, name: string, input: unknown, output: unknown) {
  const host = document.createElement('div')
  document.body.append(host)
  const event = raw(
    kind,
    {
      schemaVersion: 1,
      callId: 'one',
      phase: 'completed',
      permissionEligibility: 'unknown',
      name,
      input: { type: 'inline', value: input },
      output: { type: 'inline', value: output },
    },
    'one-completed',
    '2026-12-02T10:00:05Z'
  )
  const dispose = render(
    () => <ChatTranscript events={[event]} resetKey="session-3:1" detail="detailed" inline />,
    host
  )
  await flush()
  host.querySelector<HTMLElement>('[data-call-phase] button')?.click()
  await flush()
  const code = [...host.querySelectorAll('pre')].map((block) => block.textContent)
  dispose()
  host.remove()
  return code
}

describe('output detail', () => {
  test('minimal: the prompt, one "Worked for" line and the answer', async () => {
    const view = draw('minimal')
    try {
      await flush()
      expect(view.text()).toContain('Fix the test')
      expect(view.text()).toContain('Worked for 2m 14s')
      expect(view.text()).toContain('Explored 1 file, 1 search, ran 1 command')
      expect(view.text()).toContain('All tests pass now.')
      // The work and the prose between it are folded away.
      expect(view.text()).not.toContain('Looking around first.')
      expect(view.text()).not.toContain('bun test')
      expect(view.host.querySelectorAll('[data-turn-fold]').length).toBe(1)
    } finally {
      view.dispose()
    }
  })

  test('standard: interim prose and one summary line for the run of steps', async () => {
    const view = draw('standard')
    try {
      await flush()
      expect(view.text()).toContain('Looking around first.')
      expect(view.text()).toContain('Explored 1 file, 1 search, ran 1 command')
      expect(view.text()).not.toContain('Worked for')
      expect(view.host.querySelectorAll('[data-work-group]').length).toBe(1)
      expect(view.text()).toContain('All tests pass now.')
    } finally {
      view.dispose()
    }
  })

  test('detailed: every step titled by its kind', async () => {
    const view = draw('detailed')
    try {
      await flush()
      const text = view.text()
      expect(text).toContain('Read src/a.ts')
      expect(text).toContain('Searched for TODO in src')
      expect(text).toContain('Ran bun test')
      expect(view.host.querySelector('[data-call-kind="command"]')).not.toBeNull()
      expect(view.host.querySelectorAll('[data-work-group]').length).toBe(0)
    } finally {
      view.dispose()
    }
  })

  test('detailed: a call line starts with its kind, and a search opens to its matches', async () => {
    const found = [
      raw('turn.user_input', { text: 'Find the TODOs' }, 'p2', '2026-12-02T10:00:00Z'),
      raw(
        'tool.completed',
        {
          schemaVersion: 1,
          callId: 'g2',
          phase: 'completed',
          permissionEligibility: 'unknown',
          name: 'Grep',
          input: { type: 'inline', value: { pattern: 'TODO' } },
          output: { type: 'inline', value: 'src/a.ts:3:// TODO fix\nsrc/b.ts:9:TODO later' },
        },
        'g2-completed',
        '2026-12-02T10:00:05Z'
      ),
    ]
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <ChatTranscript events={found} resetKey="session-2:1" detail="detailed" inline />,
      host
    )
    try {
      await flush()
      const line = host.querySelector('[data-call-kind="search"]')
      expect(line?.querySelector('[data-slot="trace-mark"] svg')).not.toBeNull()
      line?.querySelector('button')?.click()
      await flush()
      const results = host.querySelector('[data-slot="search-results"]')
      expect(results).not.toBeNull()
      expect(results?.querySelectorAll('[data-slot="search-results-file"]').length).toBe(2)
      expect(results?.querySelector('mark')?.textContent).toBe('TODO')
    } finally {
      dispose()
      host.remove()
    }
  })

  test("a subagent's answer reads as text, not as a quoted string", async () => {
    const answer = 'Found "it".\nIn src/a.ts'
    expect(await opened('subagent.observed', 'reviewer', { prompt: 'Look' }, answer)).toContain(
      answer
    )
  })

  test('a result cut for display is shown as it is, never as a few of its fields', async () => {
    const rows = Array.from({ length: 200 }, (_, id) => ({ rowKey: `row ${id}`, state: 'open' }))
    const [, output] = await opened('tool.completed', 'lookup', { level: 3 }, { rows })
    expect(output).toContain('row 0')
    expect(output).toContain('row 9')
  })

  test('a call that returned nothing has no empty output box', async () => {
    expect(await opened('tool.completed', 'lookup', { level: 3 }, { content: [] })).toHaveLength(1)
  })

  test("a lead turn's work under its message leaves out the prompt and the answer it posts", async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <LeadTurnEventTranscript events={events} running={false} detail="minimal" inline />,
      host
    )
    try {
      await flush()
      const text = host.textContent ?? ''
      expect(text).toContain('Worked for 2m 14s')
      expect(text).not.toContain('Fix the test')
      expect(text).not.toContain('All tests pass now.')
    } finally {
      dispose()
      host.remove()
    }
  })

  // A follow-up typed while Octy writes joins the run, which then writes a second answer. Only that
  // last one is posted as a message.
  test.each([
    ['while the answer is written', 2],
    ['before the answer starts', 0],
    ['once the answer is written', 5],
  ])('a lead turn keeps the answer a follow-up came after: %s', async (_when, at) => {
    const time = '2026-12-02T10:00:01Z'
    const answers = [
      ...['The ferry ', 'leaves ', 'at nine.'].map((text, deltaIndex) =>
        raw('turn.assistant_delta', { messageId: 'g1', deltaIndex, text }, `d${deltaIndex}`, time)
      ),
      raw(
        'turn.assistant_message',
        { messageId: 'g1', text: 'The ferry leaves at nine.', supersedes: 'deltas' },
        'first',
        time
      ),
      raw('usage.observed', { schemaVersion: 1, generation: 1 }, 'usage', time),
    ]
    const steered = [
      ...answers.slice(0, at),
      raw('turn.user_input', { text: 'And back?', requestId: 'r1' }, 'follow-up', time),
      ...answers.slice(at),
      raw(
        'turn.assistant_message',
        { messageId: 'g2', text: 'Back at five.', supersedes: 'deltas' },
        'second',
        time
      ),
      raw('turn.result', { messageId: 'g2' }, 'result', time),
    ].map((event, index) => ({ ...event, seq: String(index + 1) }))
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <LeadTurnEventTranscript events={steered} running={false} detail="standard" inline />,
      host
    )
    try {
      await flush()
      const text = host.textContent ?? ''
      expect(text.split('The ferry leaves at nine.')).toHaveLength(2)
      expect(text.split('The ferry')).toHaveLength(2)
      expect(text).not.toContain('And back?')
      expect(text).not.toContain('Back at five.')
    } finally {
      dispose()
      host.remove()
    }
  })
})

test('a finished reply can be quoted, whole or the selected part', async () => {
  const quoted: string[] = []
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatTranscript
        events={events}
        resetKey="session-1:1"
        inline
        onQuote={(text) => quoted.push(text)}
      />
    ),
    host
  )
  try {
    await flush()
    const quote = host.querySelector<HTMLElement>('button[aria-label="Quote"]')!
    quote.click()
    const words = [...host.querySelectorAll('*')].find(
      (element) =>
        element.childElementCount === 0 && element.textContent?.trim() === 'All tests pass now.'
    )!.firstChild!
    const range = document.createRange()
    range.setStart(words, 4)
    range.setEnd(words, 14)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    quote.click()
    expect(quoted).toEqual(['Looking around first.\n\nAll tests pass now.', 'tests pass'])
  } finally {
    window.getSelection()!.removeAllRanges()
    dispose()
    host.remove()
  }
  // Without a message field to take it there is no such action.
  const plain = draw('detailed')
  await flush()
  expect(plain.host.querySelector('button[aria-label="Quote"]')).toBeNull()
  plain.dispose()
})

const at = '2026-12-02T10:00:05Z'
const plain = (id: string) =>
  raw('tool.completed', { text: 'a line of output\n'.repeat(20) }, id, at)
const agent = (phase: string, id: string) =>
  raw(
    'subagent.observed',
    {
      schemaVersion: 1,
      callId: 'a',
      phase,
      permissionEligibility: 'unknown',
      name: 'Explore',
      input: { type: 'inline', value: 'Look' },
    },
    id,
    at
  )

const activity = (kind: string, id: string, payload: Record<string, unknown>) => ({
  ...raw(kind, { schemaVersion: 1, ...payload }, id, at),
  classification: 'workspace_private' as const,
})
const output = (id: string, seq: number, over: Record<string, unknown> = {}) =>
  activity('terminal.output', id, {
    terminalId: 't1',
    commandId: 'c1',
    command: 'bun test',
    sequence: String(seq),
    phase: 'output',
    status: 'running',
    stream: 'stdout',
    text: `line ${seq}\n`,
    ...over,
  })

const testRun = (id: string, passed: number) =>
  activity('test_run.observed', id, {
    testRunId: 'r1',
    status: 'running',
    summary: { passed },
  })
const fileList = (id: string, ...paths: string[]) =>
  activity('files.changed', id, {
    changeSetId: 'f1',
    files: paths.map((path) => ({ path, change: 'modified' })),
  })
const task = (id: string, status: string) =>
  activity('task.observed', id, {
    taskId: 'k1',
    title: 'Ship it',
    status: 'in_progress',
    todos: [{ id: 'one', title: 'First', status }],
  })

/** Draws `first`, turns the first line that opens, delivers `next`, and says if it is open. */
async function openAfter(first: RuntimeEvent[], next: RuntimeEvent[], detail?: 'standard') {
  const host = document.createElement('div')
  document.body.append(host)
  const [shown, setShown] = createSignal<readonly RuntimeEvent[]>(first)
  const dispose = render(
    () => (
      <ChatTranscript
        events={shown()}
        resetKey="session-4:1"
        detail={detail ?? 'detailed'}
        running
        inline
      />
    ),
    host
  )
  const line = () => host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  try {
    await flush()
    const before = line().getAttribute('aria-expanded')
    line().click()
    await flush()
    const turned = line().getAttribute('aria-expanded')
    expect(turned).not.toBe(before)
    for (const event of next) {
      setShown((current) => [...current, event])
      await flush()
    }
    return line().getAttribute('aria-expanded') === turned
  } finally {
    dispose()
    host.remove()
  }
}

describe('a line the reader turned', () => {
  test("a command's output the reader opened stays open while more arrives", async () => {
    expect(await openAfter([output('o1', 1)], [output('o2', 2), output('o3', 3)])).toBe(true)
  })

  test('a test run, a file list and a task the reader opened stay open as they change', async () => {
    expect(await openAfter([testRun('r1', 1)], [testRun('r2', 2)])).toBe(true)
    expect(await openAfter([fileList('f1', 'a.ts')], [fileList('f2', 'a.ts', 'b.ts')])).toBe(true)
    expect(await openAfter([task('k1', 'pending')], [task('k2', 'completed')])).toBe(true)
  })

  test('a failure the reader closed and a plain tool line they opened stay so', async () => {
    const more = output('o1', 1)
    const failure = activity('failure.observed', 'x1', { failureId: 'x', message: 'boom' })
    expect(await openAfter([failure], [more])).toBe(true)
    expect(await openAfter([plain('p1')], [plain('p2'), more])).toBe(true)
  })

  test('a call the reader opened or closed stays so as it reports more', async () => {
    for (const name of ['Bash', 'Foo']) {
      const input = { command: 'bun test' }
      expect(
        await openAfter([call('c', 'started', name, input)], [call('c', 'completed', name, input)])
      ).toBe(true)
    }
    expect(await openAfter([agent('started', 'a1')], [agent('completed', 'a2')])).toBe(true)
  })
})
