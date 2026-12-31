// The subtask chat and its handoff projection render once per lead turn while the turn polls.
// A refreshed child object with the same fields, or a repeated handoff lookup for another child,
// must reuse the work it already did while still seeing every real change.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime-wire'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { AgentSubtask, isLongHandoff } = await import('../../src/agent-subtask')
const { childHandoff, subagentProgress } = await import('../../src/agent-subtask-handoff')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const event = (seq: number, kind: string, payload: unknown): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `evt-${seq}`,
    runtimeSessionId: 'pi-lead:dispatch',
    harnessRunId: 'dispatch',
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-11-11T10:00:00.000Z',
    receivedAt: '2026-11-11T10:00:00.000Z',
    source: 'native',
    sourceEventId: `pi-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind,
    payload,
  }) as RuntimeEvent

const inline = (value: unknown) => ({ type: 'inline', value })

/** Counts how many event operands a projection reads, without changing its shape. */
function countingEvents(list: readonly RuntimeEvent[]) {
  let reads = 0
  const events = new Proxy(list as RuntimeEvent[], {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1
      return Reflect.get(target, property, receiver)
    },
  })
  return { events: events as readonly RuntimeEvent[], reads: () => reads }
}

test('a handoff projection reads the events once for every child and notices a new page', () => {
  const events = [
    event(1, 'text.delta', { text: 'filler' }),
    event(2, 'tool.requested', {
      callId: 'call_a',
      input: inline({ objective: '  First brief  ' }),
    }),
    event(3, 'tool.requested', { callId: 'call_a', input: inline({ objective: 'Later brief' }) }),
    event(4, 'tool.requested', { callId: 'call_b', input: inline({ task: 'Task fallback' }) }),
    event(5, 'tool.requested', {
      callId: 'call_c',
      input: inline({ message: 'Message fallback' }),
    }),
    event(6, 'tool.requested', { callId: 'call_d', input: inline({ objective: '   ' }) }),
    event(7, 'tool.requested', { callId: 'call_d', input: { type: 'file', value: 'x' } }),
    event(8, 'tool.requested', {
      callId: 'call_d',
      input: inline({ objective: '  Real brief  ' }),
    }),
    event(9, 'tool.completed', {
      callId: 'call_d',
      input: inline({ objective: 'Completed brief' }),
    }),
    // A child observed before the call that carries its brief still finds it.
    event(10, 'subagent.observed', {
      callId: 'subagent:dlg_e',
      parentCallId: 'call_c',
    }),
    event(11, 'tool.requested', {
      callId: 'call_c',
      input: inline({ message: 'Message fallback' }),
    }),
    // The last observation naming a parent call wins; a later non-string one is ignored.
    event(12, 'subagent.observed', { callId: 'subagent:dlg_a', parentCallId: 'call_a' }),
    event(13, 'subagent.observed', { callId: 'subagent:dlg_a', parentCallId: 'call_b' }),
    event(14, 'subagent.observed', { callId: 'subagent:dlg_a', parentCallId: 42 }),
    event(15, 'subagent.observed', { callId: 'subagent:dlg_b', parentCallId: 'call_c' }),
    event(16, 'subagent.observed', { callId: 'subagent:dlg_c', parentCallId: 'call_missing' }),
    event(17, 'subagent.observed', { callId: 'subagent:dlg_d', parentCallId: 'call_d' }),
    event(18, 'subagent.observed', null),
    event(19, 'subagent.observed', { callId: 'subagent:dlg_b', parentCallId: 'call_c' }),
  ]
  const counted = countingEvents(events)
  expect(childHandoff(counted.events, 'dlg_a')).toBe('Task fallback')
  const afterFirst = counted.reads()
  expect(afterFirst).toBe(events.length)
  expect(childHandoff(counted.events, 'dlg_b')).toBe('Message fallback')
  expect(childHandoff(counted.events, 'dlg_c')).toBeUndefined()
  expect(childHandoff(counted.events, 'dlg_d')).toBe('Real brief')
  expect(childHandoff(counted.events, 'dlg_e')).toBe('Message fallback')
  expect(childHandoff(counted.events, 'dlg_missing')).toBeUndefined()
  // An existing child keeps its handoff and the projection was not read again.
  expect(childHandoff(counted.events, 'dlg_a')).toBe('Task fallback')
  expect(counted.reads()).toBe(afterFirst)

  // The progress key shares the observation count from the same pass, without another scan.
  expect(subagentProgress(counted.events)).toBe('9')
  expect(counted.reads()).toBe(afterFirst)

  // A new page is a new list: the old list keeps its answer and the new one sees its change.
  const next = [...events]
  next.push(
    event(20, 'tool.requested', {
      callId: 'call_new',
      input: inline({ objective: 'Updated brief' }),
    }),
    event(21, 'subagent.observed', {
      callId: 'subagent:dlg_a',
      parentCallId: 'call_new',
    })
  )
  expect(childHandoff(next, 'dlg_a')).toBe('Updated brief')
  expect(childHandoff(events, 'dlg_a')).toBe('Task fallback')
  expect(childHandoff(next, 'dlg_e')).toBe('Message fallback')
})

test('progress counts observations once per list and rescans only a new list', () => {
  const first = countingEvents([
    event(1, 'tool.started', {}),
    event(2, 'subagent.observed', {}),
    event(3, 'text.delta', {}),
    event(4, 'subagent.observed', {}),
    event(5, 'subagent.observed', null),
  ])
  expect(subagentProgress(first.events)).toBe('3')
  const scanned = first.reads()
  expect(scanned).toBe(5)
  expect(subagentProgress(first.events)).toBe('3')
  expect(first.reads()).toBe(scanned)

  const empty = countingEvents([])
  expect(subagentProgress(empty.events)).toBe('0')
  expect(empty.reads()).toBe(0)
  const next = countingEvents([event(1, 'subagent.observed', {})])
  expect(subagentProgress(next.events)).toBe('1')
  expect(next.reads()).toBe(1)
})

test('a brief is long past 200 characters or four lines', () => {
  expect(isLongHandoff('')).toBe(false)
  expect(isLongHandoff('x'.repeat(200))).toBe(false)
  expect(isLongHandoff('x'.repeat(201))).toBe(true)
  expect(isLongHandoff('one\ntwo\nthree\nfour')).toBe(false)
  expect(isLongHandoff('one\ntwo\nthree\nfour\nfive')).toBe(true)
  expect(isLongHandoff('one\ntwo\nthree\nfour\n')).toBe(true)
  expect(isLongHandoff('one\ntwo\nthree\nfour\nfive\nsix')).toBe(true)
  expect(isLongHandoff(`${'x'.repeat(200)}\n`)).toBe(true)
})

const delegationId = `dlg_${'1'.repeat(26)}`
const runtimeSessionId = `ses_${'2'.repeat(26)}`
const LINE_BRIEF = ['Line one', 'Line two', 'Line three', 'Line four', 'Line five'].join('\n')

const makeChild = (state: string, title = 'Reviewer') => ({
  delegationId,
  childExecutionId: `exe_${'3'.repeat(26)}`,
  runtimeSessionId,
  role: 'reviewer',
  title,
  state,
  awaitingInput: false,
  stopRequested: false,
  acceptedAt: '2026-11-11T10:00:00.000Z',
  updatedAt: '2026-11-11T10:00:00.000Z',
  revision: 1,
})
type Child = ReturnType<typeof makeChild>

test('an unchanged child refresh keeps the subtask chat, draft, focus and handoff toggle', async () => {
  const client = {
    leadSessionEvents: () => ({
      events: async () => ({ events: [], nextSeq: 0, complete: true }),
    }),
    messageLeadChild: async () => ({ outcome: 'delivered' }),
  } as never
  const [child, setChild] = createSignal<Child>(makeChild('running', '  Reviewer  '))
  const [handoff, setHandoff] = createSignal(LINE_BRIEF)
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentSubtask
        client={client}
        workspaceId="w"
        dispatchId="dispatch"
        messageId="m1"
        child={child()}
        handoff={handoff()}
        cancel={{ available: true }}
        onCancel={() => {}}
      />
    ),
    root
  )
  await promisesSettled()

  const section = root.querySelector<HTMLElement>('section')!
  expect(section.getAttribute('aria-label')).toBe('Subtask: Reviewer')
  expect(section.querySelector('[data-slot="badge"]')!.textContent).toBe('running')
  const handoffFigure = section.querySelector<HTMLElement>('[aria-label="Handoff from Octy"]')!
  expect(handoffFigure.textContent).toContain('Octy asked Reviewer')
  const toggle = handoffFigure.querySelector<HTMLButtonElement>('button')!
  expect(toggle.textContent).toBe('Show more')
  toggle.focus()
  toggle.click()
  await until(() => toggle.textContent === 'Show less', 'the opened brief')
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(handoffFigure.querySelector('blockquote')!.hasAttribute('data-clamped')).toBe(false)
  expect(document.activeElement).toBe(toggle)

  const textarea = section.querySelector<HTMLTextAreaElement>('textarea')!
  textarea.value = 'Keep this reply'
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await until(
    () => section.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled === false,
    'the reply to be ready'
  )

  // A poll delivers a fresh child object; the chat must stay in place.
  setChild({ ...child() })
  flush()
  await promisesSettled()
  expect(root.querySelector('section')).toBe(section)
  expect(root.querySelector('textarea')).toBe(textarea)
  expect(textarea.value).toBe('Keep this reply')
  expect(section.querySelector('[data-slot="badge"]')!.textContent).toBe('running')
  expect(toggle.textContent).toBe('Show less')
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(toggle)
  expect(handoffFigure.querySelector('blockquote')!.hasAttribute('data-clamped')).toBe(false)

  // A real status change reaches the badge and removes the box once the draft is gone.
  setChild({ ...child(), state: 'completed' })
  flush()
  await promisesSettled()
  expect(section.querySelector('[data-slot="badge"]')!.textContent).toBe('completed')
  expect(section.querySelector('textarea')).toBe(textarea)
  textarea.value = ''
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await until(() => section.querySelector('textarea') === null, 'the reply box to close')
  expect(section.querySelector('textarea')).toBeNull()

  // A title change trims and reaches every label, without remounting the chat.
  setChild({ ...child(), title: '  Reviewer Two  ' })
  setHandoff('Short brief')
  flush()
  await promisesSettled()
  expect(root.querySelector('section')).toBe(section)
  expect(section.getAttribute('aria-label')).toBe('Subtask: Reviewer Two')
  expect(section.querySelector('button[aria-label="Cancel job: Reviewer Two"]')).not.toBeNull()
  expect(handoffFigure.querySelector('figcaption')!.textContent).toBe('Octy asked Reviewer Two')
  expect(handoffFigure.querySelector('blockquote')!.textContent).toBe('Short brief')
  expect(handoffFigure.querySelector('button')).toBeNull()
})
