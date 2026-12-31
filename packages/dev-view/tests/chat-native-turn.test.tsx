// A Claude Code turn exactly as the host records it from the harness's own session log
// (`native-claude-turn` in the visual fixture): each part is drawn with the AI Elements component
// meant for it, and nothing the events carry is left out.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { ChatTranscript } = await import('../src/chat/chat-transcript')
const { nativeClaudeTurnEvents } = await import('../src/chat/visual-fixture-data')
const { callHeading } = await import('../src/chat/chat-calls')
const { classifyToolCall, workTitle } = await import('../src/chat/model/work-log')

afterAll(() => GlobalRegistrator.unregister())

async function settle() {
  flush()
  await new Promise((resolve) => setTimeout(resolve, 0))
  flush()
}

function draw(detail: 'minimal' | 'standard' | 'detailed' = 'detailed') {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatTranscript events={nativeClaudeTurnEvents} resetKey="native:1" detail={detail} inline />
    ),
    host
  )
  return {
    host,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

test('a conversation with an agent names it over its reply, with both times', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatTranscript
        events={nativeClaudeTurnEvents}
        resetKey="native:named"
        repliesAs={{ name: 'Octy', avatar: () => <i data-face="" /> }}
        inline
      />
    ),
    host
  )
  const reply = host.querySelector('[data-message-role="assistant"], [data-role="assistant"]')
  expect(reply?.textContent).toStartWith('Octy')
  expect(reply?.querySelector('[data-face]')).not.toBeNull()
  expect(reply?.querySelector('time')?.textContent).toMatch(/\d:\d\d/)
  expect(host.querySelector('[data-chat-message-time]')).not.toBeNull()
  dispose()
  host.remove()
})

const retimedEvent = (seq: number, kind: string, text: string, occurredAt: string) =>
  ({
    ...nativeClaudeTurnEvents[0]!,
    eventId: `retimed-${seq}`,
    sourceEventId: `retimed-source-${seq}`,
    seq: String(seq),
    kind,
    payload: { text },
    occurredAt,
    receivedAt: occurredAt,
  }) as unknown as (typeof nativeClaudeTurnEvents)[number]

test('an answer that takes its own time once it is done shows that time', async () => {
  const { createSignal } = await import('solid-js')
  const asked = retimedEvent(1, 'turn.user_input', 'How long?', '2026-12-31T10:00:00.000Z')
  // While it streams, Octy's answer carries the time of the question; done, it has its own.
  const answer = (at: string) => retimedEvent(2, 'turn.assistant_message', 'Three minutes.', at)
  const [events, setEvents] = createSignal([asked, answer('2026-12-31T10:00:00.000Z')])
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatTranscript
        events={events()}
        resetKey="native:retimed"
        repliesAs={{ name: 'Octy', avatar: () => <i data-face="" /> }}
        inline
      />
    ),
    host
  )
  const shown = () =>
    host
      .querySelector('[data-message-role="assistant"] time, [data-role="assistant"] time')
      ?.getAttribute('datetime')
  await settle()
  expect(shown()).toBe('2026-12-31T10:00:00.000Z')
  setEvents([asked, answer('2026-12-31T10:03:00.000Z')])
  await settle()
  expect(shown()).toBe('2026-12-31T10:03:00.000Z')
  dispose()
  host.remove()
})

describe('a native Claude Code turn', () => {
  test('a Bash call is named by its own description, with the command beside it', () => {
    const facts = classifyToolCall({
      name: 'Bash',
      input: { command: 'bun test packages/db', description: 'Run the db package tests' },
    })
    expect(facts.kind).toBe('command')
    expect(facts.purpose).toBe('Run the db package tests')
    expect(callHeading(facts, workTitle(facts, 'completed'))).toEqual({
      name: 'Run the db package tests',
      command: 'bun test packages/db',
    })
    const bare = classifyToolCall({ name: 'Bash', input: { command: 'bun test' } })
    expect(callHeading(bare, workTitle(bare, 'completed'))).toEqual({ name: 'Ran bun test' })
  })

  test('reasoning, each tool call, the failure and the answer are all drawn', async () => {
    const view = draw()
    try {
      await settle()
      const text = view.host.textContent ?? ''
      // Reasoning, in the shared Reasoning, with what the summary said.
      const reasoning = view.host.querySelector('[data-kind="turn.reasoning_summary"]')
      expect(reasoning).not.toBeNull()
      expect(text).toContain('Thought for 3s')
      expect(text).toContain('Run the package tests first to see the failure')
      // The Bash call: a Tool line named by its description, the command beside it.
      const bash = view.host.querySelector('[data-call-kind="command"]')
      expect(bash?.textContent).toContain('Run the db package tests')
      expect(bash?.textContent).toContain('bun test packages/db')
      // Opened, it is the shared Terminal with the command's output.
      bash?.querySelector('button')?.click()
      await settle()
      expect(bash?.querySelector('[data-slot="terminal"]')).not.toBeNull()
      expect(bash?.textContent).toContain('Cannot find module "./journal"')
      // The failed Read opens by itself, with what it was asked and Claude's own error.
      const read = view.host.querySelector('[data-call-kind="read"][data-call-phase="failed"]')
      expect(read).not.toBeNull()
      expect(read?.textContent).toContain('Input')
      expect(read?.textContent).toContain('Error')
      expect(read?.textContent).toContain('File does not exist.')
      // Every settled block is settled: none says it is still being written.
      expect(text).not.toContain('Generating')
      // Both answers, and the second turn's edit and command.
      expect(text).toContain('the import path is wrong rather than a module missing')
      expect(text).toContain('Rerun the db package tests')
      expect(view.host.querySelector('[data-call-kind="edit"]')).not.toBeNull()
      expect(text).toContain('both db tests pass')
    } finally {
      view.dispose()
    }
  })

  test('at minimal detail the work folds, and the failed call still shows', async () => {
    const view = draw('minimal')
    try {
      await settle()
      expect(view.host.querySelectorAll('[data-turn-fold]').length).toBeGreaterThan(0)
      // One quiet line that says it failed; what went wrong is one click away.
      const failure = view.host.querySelector('[data-call-phase="failed"]')
      expect(failure?.textContent).toMatch(/^Read .+failed/)
      expect(failure?.textContent).not.toContain('File does not exist.')
      failure?.querySelector('button')?.click()
      await settle()
      expect(failure?.textContent).toContain('File does not exist.')
    } finally {
      view.dispose()
    }
  })
})
