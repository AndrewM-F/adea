// A turn that ends while a task or plan line is open: its unfinished items lose their status, and the
// transcript must go on drawing what comes after.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { HarnessEvent } from '@adea-ai/types/dev-runtime'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { ChatTranscript } = await import('../src/chat/chat-transcript')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const AT = '2026-12-02T10:00:05Z'
let seq = 0
function event(kind: string, payload: Record<string, unknown>): HarnessEvent {
  seq += 1
  return {
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 's1',
    harnessRunId: 'r1',
    generation: 1,
    seq: String(seq),
    occurredAt: AT,
    receivedAt: AT,
    source: 'native',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind,
    payload: { schemaVersion: 1, ...payload },
  } as unknown as HarnessEvent
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

const taskEvent = () =>
  event('task.observed', {
    taskId: 'k1',
    title: 'Ship it',
    status: 'in_progress',
    todos: [{ id: 'one', title: 'First step', status: 'in_progress' }],
  })

for (const end of ['stops', 'is followed by a new prompt']) {
  test(`an open task line stays readable when its turn ${end}`, async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const [running, setRunning] = createSignal(true)
    const [events, setEvents] = createSignal<HarnessEvent[]>([taskEvent()])
    const dispose = render(
      () => (
        <ChatTranscript
          events={events()}
          resetKey="s1:1"
          detail="detailed"
          running={running()}
          inline
        />
      ),
      host
    )
    await settle()
    host.querySelector<HTMLElement>('button[aria-expanded]')!.click()
    await settle()
    const item = () => host.querySelector('[data-slot="task-item"]')
    expect(item()?.textContent).toContain('First step In progress')

    if (end === 'stops') setRunning(false)
    else setEvents((list) => [...list, event('turn.user_input', { text: 'Next prompt' })])
    await settle()

    expect(item()?.textContent?.trim()).toBe('First step')
    setEvents((list) => [...list, event('turn.assistant_message', { text: 'Later answer' })])
    await settle()
    expect(host.textContent).toContain('Later answer')
    dispose()
    host.remove()
  })
}
