// One transcript drawn at each output detail: the answer and what every detail shows stay, and
// only how much of the work between them is open changes.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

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
