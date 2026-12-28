// What a workspace that pays wants asked before a tool runs, against a stand-in for ADEA's server.
import { afterEach, expect, test } from 'bun:test'

import type { RoamTurnInSession } from '../shell/src/local-agent/roam-turns'
import { createRoamToolQuestions } from '../shell/src/pi-device/roam-tool-questions'

const until = async (what: () => unknown) => {
  for (let tries = 0; tries < 1_000; tries += 1) {
    if (what()) return
    await Bun.sleep(1)
  }
  throw new Error('it did not happen')
}
const question = (approvalId: string, conversation = 'main-id') => ({
  approvalId,
  conversation,
  expiresAt: '2026-10-01T06:00:00.000Z',
  calls: [{ name: 'bash', arguments: '{"timeout":5,"command":"rm -r build"}' }],
})

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()))

function setup() {
  const over = new AbortController()
  cleanups.push(() => over.abort())
  const world = {
    status: 200,
    decideStatus: 200,
    approvals: [] as unknown[],
    ids: [{ conversation: 'main', id: 'main-id' }],
    asked: [] as string[],
    decided: [] as unknown[],
    named: 0,
    shown: [] as {
      asked: Parameters<RoamTurnInSession['approve']>[0]
      answer: (decision: 'approve' | 'deny' | 'gone') => void
      gone: boolean
    }[],
  }
  const follow = createRoamToolQuestions({
    workspace: () => 'w 1',
    pollMs: 1,
    cloud: () => async (method, path, body) => {
      world.asked.push(`${method} ${path}`)
      if (method === 'GET') return { status: world.status, body: { approvals: world.approvals } }
      world.decided.push(body)
      if (world.decideStatus === 0) throw new Error('offline')
      return { status: world.decideStatus, body: {} }
    },
  })
  const roam = {
    async call(op: string, input: unknown) {
      expect([op, input]).toEqual(['turns.providerIds', { session: 's' }])
      world.named += 1
      return { ok: world.ids }
    },
  }
  const approve: RoamTurnInSession['approve'] = (asked, signal) => {
    const { promise, resolve } = Promise.withResolvers<'approve' | 'deny' | 'gone'>()
    const entry = { asked, answer: resolve, gone: false }
    world.shown.push(entry)
    signal.addEventListener('abort', () => {
      entry.gone = true
      resolve('gone')
    })
    return promise
  }
  const done = follow({ roam, session: 's' }, { approve }, over.signal)
  return { world, over, done }
}

test("a question is put to the person in its own chat, and the answer goes back once it's given", async () => {
  const { world, over, done } = setup()
  world.approvals = [question('a'), question('other', 'somewhere else')]
  await until(() => world.shown.length > 0)
  const [{ asked, answer }] = world.shown as [(typeof world.shown)[0]]
  expect(asked.prompt).toBe('Use a tool on this computer: bash (timeout 5, command "rm -r build")')
  expect(asked.effect).toMatchObject({ approvalId: 'a' })
  // Allowing it is for this one step: there is no rule to make of it.
  expect(asked.standingRule).toBeUndefined()
  expect(world.decided).toEqual([])
  answer('approve')
  await until(() => world.decided.length > 0)
  expect(world.decided).toEqual([{ approvalId: 'a', decision: 'approve' }])
  expect(new Set(world.asked)).toEqual(
    new Set(
      ['GET', 'POST'].map(
        (method) => `${method} /api/v1/workspaces/w%201/roam-spending/tool-approvals`
      )
    )
  )
  expect(world.shown).toHaveLength(1)
  over.abort()
  await done
})

test('an answer that did not arrive is said again, until the question is closed', async () => {
  const { world } = setup()
  world.decideStatus = 0
  world.approvals = [question('a')]
  await until(() => world.shown.length > 0)
  world.shown[0]!.answer('deny')
  await until(() => world.decided.length > 2)
  world.decideStatus = 409
  const before = world.decided.length
  await Bun.sleep(20)
  expect(world.decided.length).toBeLessThanOrEqual(before + 1)
  expect(world.decided.at(-1)).toEqual({ approvalId: 'a', decision: 'deny' })
})

test('the card closes when the server has the question no more, or the turn ends', async () => {
  const { world, over, done } = setup()
  world.approvals = [question('a')]
  await until(() => world.shown.length === 1)
  world.approvals = [question('b')]
  await until(() => world.shown.length === 2)
  expect(world.shown.map(({ gone }) => gone)).toEqual([true, false])
  over.abort()
  await done
  expect(world.shown[1]!.gone).toBe(true)
  await Bun.sleep(5)
  expect(world.decided).toEqual([])
})

test('a subagent that starts later is found, and a fault of the server is asked past', async () => {
  const { world } = setup()
  world.approvals = [question('a')]
  await until(() => world.shown.length === 1)
  expect(world.named).toBe(1)
  world.status = 503
  const { length } = world.asked
  await until(() => world.asked.length > length + 1)
  world.ids = [...world.ids, { conversation: '9', id: 'sub-id' }]
  world.approvals = [question('a'), question('b', 'sub-id')]
  world.status = 200
  await until(() => world.shown.length === 2)
  expect(world.shown[0]!.gone).toBe(false)
})

test('nothing is asked of a server that does not know such questions', async () => {
  const { world, done } = setup()
  world.status = 404
  await done
  expect(world.asked).toHaveLength(1)
})

test.each([
  [
    'every tool of a step',
    [
      { name: 'read', arguments: '{"path":"a"}' },
      { name: 'write', arguments: '{"content":"long text","path":"b"}' },
    ],
    'Use 2 tools on this computer: read (path "a"); write (path "b", content "long text")',
  ],
  [
    'words that it can not read',
    [{ name: 'ba\u202esh', arguments: '{"command' }],
    'Use a tool on this computer: "ba\\u202esh" (given "{\\"command")',
  ],
  [
    'that a step is longer than it can show',
    [{ name: 'bash', arguments: '{"command":"x', cut: true }],
    'Use a tool on this computer: bash [Longer than shown] "{\\"command\\":\\"x"',
  ],
])('the card says %s', async (_name, calls, prompt) => {
  const { world } = setup()
  world.approvals = [{ ...question('a'), calls }]
  await until(() => world.shown.length > 0)
  expect(world.shown[0]!.asked.prompt).toBe(prompt)
})

test('a step that can not be read is not put to anyone', async () => {
  const { world } = setup()
  world.approvals = [{ ...question('a'), calls: [{ name: 'bash', arguments: '{}' }, { name: 1 }] }]
  await until(() => world.asked.length > 5)
  expect(world.shown).toHaveLength(0)
})
