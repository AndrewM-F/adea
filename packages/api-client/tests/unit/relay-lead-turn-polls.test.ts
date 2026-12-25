// What a session's polls of a running turn send to Adea: a new state at once, the same one again
// only every 30 s. Each relayed answer costs the hosted database a round of statements.
import { expect, test } from 'bun:test'
import type { ApiLeadTurnStatus } from '../../src/lead-turns'
import { leadJobTaskIdFor } from '../../src/client/sealed-names'
import type { JobTitles } from '../../src/relay-lead-job-titles'
import { createRelayLeadTurn } from '../../src/relay-lead-turn'

const intentId = '0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f'
const start = Date.parse('2026-12-25T00:00:00.000Z')
const run = { dispatchId: 'dsp', executionId: 'exe', attemptId: 'att', runtimeSessionId: 'ses' }

function window(options: Readonly<{ recordUnchanged?: boolean; jobTitles?: JobTitles }> = {}) {
  let clock = start
  /** The body of each record sent to Adea, and what the machine was asked about its children. */
  const bodies: string[] = []
  const asked: unknown[][] = []
  const machine = {
    state: 'running',
    childId: 'dlg',
    childState: 'running',
    jobTitles: undefined as Record<string, unknown> | undefined,
    events: [] as Record<string, unknown>[],
    run: { ...run },
  }
  const adea = { turn: {} as Partial<ApiLeadTurnStatus>, fails: false }
  const sent: string[] = []
  const signed = (data: Record<string, unknown>) => async () => ({
    data: { intentId, ...machine.run, ...data },
    answer: { operation: 'op', result: {}, plaintext: 'p' },
  })
  const lead = {
    status: () =>
      signed({
        state: machine.state,
        status: { state: machine.state, observedAt: new Date(clock).toISOString() },
      })(),
    progress: (_dispatch: string, after: number) =>
      signed({
        events: machine.events.filter((event) => (event.sequence as number) > after),
        nextSequence: Math.max(after, ...machine.events.map((event) => event.sequence as number)),
      })(),
    children: (...input: unknown[]) => {
      asked.push(input)
      return signed({
        children: [{ delegationId: machine.childId, state: machine.childState }],
        complete: true,
        ...(machine.jobTitles ? { jobTitles: machine.jobTitles } : {}),
      })()
    },
    cancel: signed({ state: 'cancelling' }),
    childCancel: signed({ child: {} }),
  }
  const turns = createRelayLeadTurn({
    ...options,
    workspaceId: 'one',
    lead: lead as never,
    now: () => new Date(clock),
    request: async <T>(path: string, init: RequestInit) => {
      bodies.push(String(init.body))
      const step = path.split('/').pop()!
      sent.push(step)
      if (adea.fails) throw new Error('refused')
      const leadTurn = {
        ...running,
        state: machine.state,
        observedAt: new Date(clock).toISOString(),
        ...adea.turn,
      }
      return {
        leadTurn,
        ...(step === 'progress' ? { events: [], nextSequence: 0 } : {}),
        ...(step === 'children'
          ? {
              childObservations: {
                availability: 'available',
                children: [{ delegationId: machine.childId, state: machine.childState }],
              },
            }
          : {}),
      } as T
    },
  })
  return {
    machine,
    adea,
    sent,
    bodies,
    asked,
    turns,
    after: (ms: number) => {
      clock += ms
    },
  }
}
const running: ApiLeadTurnStatus = {
  schemaVersion: 'adea-lead-turn/v1',
  intentId,
  messageId: 'm',
  state: 'running',
  availability: 'available',
  ...run,
}

test('a running turn is relayed when its state changes, and otherwise every 30 s', async () => {
  const w = window()
  let current = running
  const poll = async () => {
    current = (await w.turns.status(intentId, current)).leadTurn
    return current
  }
  for (let read = 0; read < 13; read += 1) {
    // The instant shown is the machine's newest either way.
    expect((await poll()).observedAt).toBe(new Date(start + read * 5_000).toISOString())
    w.after(5_000)
  }
  // At 0, 30 and 60 seconds.
  expect(w.sent).toEqual(['status', 'status', 'status'])
  w.machine.state = 'awaiting_input'
  expect((await poll()).state).toBe('awaiting_input')
  w.after(5_000)
  await poll()
  expect(w.sent).toHaveLength(4)
  w.machine.state = 'failed'
  expect((await poll()).state).toBe('failed')
  expect(w.sent).toHaveLength(5)
})

test('an answer about another run, or one Adea did not accept, is always relayed', async () => {
  const w = window()
  await w.turns.status(intentId, running)
  w.machine.run.attemptId = 'other'
  await w.turns.status(intentId, running)
  expect(w.sent).toHaveLength(2)
  const refused = window()
  refused.adea.turn = { availability: 'unavailable', reasonCode: 'RUNTIME_RESPONSE_INVALID' }
  await refused.turns.status(intentId, running)
  await refused.turns.status(intentId, running)
  expect(refused.sent).toHaveLength(2)
  const failing = window()
  await failing.turns.status(intentId, running)
  failing.after(30_000)
  failing.adea.fails = true
  await expect(failing.turns.status(intentId, running)).rejects.toThrow('refused')
  failing.adea.fails = false
  await failing.turns.status(intentId, running)
  expect(failing.sent).toHaveLength(3)
})

test('a page of progress is read here while Adea’s record of the turn stands', async () => {
  const w = window()
  // Nothing recorded yet: Adea answers.
  await w.turns.progress(intentId, running, 0)
  expect(w.sent).toEqual(['progress'])
  await w.turns.status(intentId, running)
  w.sent.length = 0
  const occurredAt = new Date(start).toISOString()
  w.machine.events = [
    { sequence: 1, occurredAt, type: 'output', data: { text: 'never shown' } },
    { sequence: 2, occurredAt, type: 'status', data: { state: 'unknown', causeCode: 'aborted' } },
  ]
  expect(await w.turns.progress(intentId, running, 0)).toEqual({
    leadTurn: running,
    events: [
      { sequence: 1, occurredAt, type: 'output' },
      { sequence: 2, occurredAt, type: 'status', state: 'unknown', causeCode: 'aborted' },
    ],
    nextSequence: 2,
  })
  expect(w.sent).toEqual([])
  // A page that is not in order is for Adea to refuse.
  w.machine.events = [{ sequence: 1, occurredAt, type: 'secret' }]
  await w.turns.progress(intentId, running, 0)
  expect(w.sent).toEqual(['progress'])
})

test('the titles of jobs reach the person and Adea’s Task, and Adea never in the clear', async () => {
  const title = 'job-title-canary'
  const delegationId = `dlg_${'0'.repeat(26)}`
  const taskId = await leadJobTaskIdFor('one', delegationId)
  const w = window({
    jobTitles: {
      sealer: async () => async (recordId, field, text) =>
        `sealed:${field}:${recordId}:${text.length}`,
      open: async (messageId, field) => {
        expect([messageId, field]).toEqual([running.messageId, 'job-titles'])
        return JSON.stringify({ [delegationId]: title })
      },
    },
  })
  w.machine.childId = delegationId
  w.machine.jobTitles = { ckv: 1, nonce: 'n', ciphertext: 'c' }
  const answer = await w.turns.children(intentId, running, { limit: 50 })
  expect(answer.childObservations).toMatchObject({ children: [{ delegationId, title }] })
  expect(w.asked[0]).toEqual([running.dispatchId, { limit: 50 }, true])
  expect(w.bodies[0]).not.toContain(title)
  expect(JSON.parse(w.bodies[0]!)).toMatchObject({
    titles: {
      [delegationId]: {
        title: `sealed:task-title:${taskId}:${title.length}`,
        objective: `sealed:task-objective:${taskId}:${title.length}`,
      },
    },
  })
  // `leadJobTaskId` in `packages/db/src/tasks.ts` derives the same id.
  const hex = new Bun.CryptoHasher('sha256').update(`lead-job\none\n${delegationId}`).digest('hex')
  expect(taskId.replaceAll('-', '').slice(0, 12)).toBe(hex.slice(0, 12))
})

test('child jobs are relayed when one changed, after a cancel, and otherwise every 30 s', async () => {
  const w = window()
  const read = () => w.turns.children(intentId, running, { limit: 50 })
  const first = await read()
  w.after(5_000)
  expect((await read()).childObservations).toEqual(first.childObservations)
  expect(w.sent).toEqual(['children'])
  w.machine.childState = 'completed'
  expect((await read()).childObservations).toMatchObject({ children: [{ state: 'completed' }] })
  expect(w.sent).toEqual(['children', 'children'])
  // Another page is another read.
  await w.turns.children(intentId, running, { limit: 10 })
  expect(w.sent).toHaveLength(3)
  await w.turns.childCancel(intentId, running, 'dlg')
  await read()
  expect(w.sent.slice(3)).toEqual(['child-cancel', 'children'])
  w.after(30_000)
  await read()
  expect(w.sent).toHaveLength(6)
})

test('a cancel is followed by a relayed status', async () => {
  const w = window()
  await w.turns.status(intentId, running)
  await w.turns.cancel(intentId, running)
  await w.turns.status(intentId, running)
  expect(w.sent).toEqual(['status', 'cancel', 'status'])
})

test('a record kept on this computer takes every poll', async () => {
  const w = window({ recordUnchanged: true })
  for (let poll = 0; poll < 2; poll += 1) {
    await w.turns.status(intentId, running)
    await w.turns.progress(intentId, running, 0)
    await w.turns.children(intentId, running)
  }
  expect(w.sent).toEqual(['status', 'progress', 'children', 'status', 'progress', 'children'])
})
