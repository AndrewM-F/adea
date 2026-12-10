// A narrow thread (the Agent view's threads panel) holds a long reply to its first lines behind
// "Show more", so one reply or a dump of output never fills the panel. A short reply, a reply
// still streaming, and every other transcript are drawn whole.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { LeadTurnEventTranscript } = await import('../src/chat/lead-turn-transcript')
const { isLongProse, CLAMP_CHARS, CLAMP_LINES } = await import('../src/chat/clamp')

afterAll(() => GlobalRegistrator.unregister())

let sequence = 0
function raw(kind: string, payload: unknown, id: string): RuntimeEvent {
  sequence += 1
  return {
    schemaVersion: 1,
    eventId: id,
    runtimeSessionId: 'session-clamp',
    harnessRunId: 'run-clamp',
    generation: 1,
    seq: String(sequence),
    occurredAt: '2026-12-09T10:00:00Z',
    receivedAt: '2026-12-09T10:00:00Z',
    source: 'native',
    sourceEventId: `s${sequence}`,
    confidence: 'authoritative',
    classification: 'restricted_local',
    kind,
    payload,
  } as RuntimeEvent
}

const LONG = Array.from(
  { length: 30 },
  (_, line) => `Line ${line + 1} of a long answer that the agent wrote.`
).join('\n')

function draw(answer: string, clampProse: boolean | undefined) {
  const events = [
    raw('turn.user_input', { text: 'Look into it' }, `prompt-${sequence}`),
    raw('turn.assistant_message', { text: answer }, `answer-${sequence}`),
  ]
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <LeadTurnEventTranscript
        events={events}
        running={false}
        detail="minimal"
        clampProse={clampProse}
      />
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

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('long prose', () => {
  test('is long past the character or line limit', () => {
    expect(isLongProse('short reply')).toBe(false)
    expect(isLongProse('x'.repeat(CLAMP_CHARS + 1))).toBe(true)
    expect(isLongProse(Array(CLAMP_LINES).fill('a').join('\n'))).toBe(false)
    expect(
      isLongProse(
        Array(CLAMP_LINES + 1)
          .fill('a')
          .join('\n')
      )
    ).toBe(true)
  })

  test('a clamped thread holds a long reply closed, and Show more opens it', async () => {
    const view = draw(LONG, true)
    try {
      await flush()
      const clamp = view.host.querySelector('[data-clamp]')!
      expect(clamp.getAttribute('data-clamp')).toBe('closed')
      // The whole reply is there for find and copy; only its height is held.
      expect(clamp.textContent).toContain('Line 30 of a long answer')
      const toggle = clamp.querySelector<HTMLButtonElement>('button[aria-expanded]')!
      expect(toggle.textContent).toBe('Show more')
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      toggle.click()
      await flush()
      expect(clamp.getAttribute('data-clamp')).toBe('open')
      expect(toggle.textContent).toBe('Show less')
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
    } finally {
      view.dispose()
    }
  })

  test('a short reply in a clamped thread has no toggle', async () => {
    const view = draw('All tests pass now.', true)
    try {
      await flush()
      expect(view.host.querySelector('[data-clamp]')!.getAttribute('data-clamp')).toBe('open')
      expect(view.host.querySelector('button[aria-expanded]')).toBeNull()
    } finally {
      view.dispose()
    }
  })

  test('without clampProse a long reply is drawn whole', async () => {
    const view = draw(LONG, undefined)
    try {
      await flush()
      expect(view.host.querySelector('[data-clamp="closed"]')).toBeNull()
      expect(view.host.textContent).not.toContain('Show more')
    } finally {
      view.dispose()
    }
  })
})
