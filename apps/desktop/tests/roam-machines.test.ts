import { afterEach, describe, expect, test } from 'bun:test'

import type { OctyMachines, OctyMachinesAnswer } from '../shell/src/pi-device/octy-machines'
import { machineRunPrompt } from '../shell/src/pi-device/roam-machine-words'
import { createRoamMachines } from '../shell/src/pi-device/roam-machines'

const CONVERSATION = `conv_${'c'.repeat(64)}`
const open: { stop(): Promise<void> }[] = []
afterEach(async () => {
  for (const each of open.splice(0)) await each.stop()
})

type Asked = {
  prompt: string
  effect: unknown
  standingRule?: object
  decide(decision: 'approve' | 'deny' | 'gone'): void
}

function setup() {
  const sent: [string, any][] = []
  const asked: Asked[] = []
  const ok: OctyMachinesAnswer = { status: 200, body: { ok: true } }
  const state = {
    paired: true,
    turn: 'turn-1' as string | undefined,
    live: true,
    check: ok,
    run: (): OctyMachinesAnswer | Promise<OctyMachinesAnswer> => ok,
    publish: { status: 201, body: {} } as OctyMachinesAnswer,
    rules: (): unknown => ({ rules: [] }),
  }
  const port: OctyMachines = {
    list: async () => ({ status: 200, body: { machines: [{ machineId: 'box' }] } }),
    async check(input) {
      sent.push(['check', input])
      return state.check
    },
    async run(input) {
      sent.push(['run', input])
      return state.run()
    },
    async publish(input) {
      sent.push(['publish', input])
      return state.publish
    },
  }
  const machines = createRoamMachines({
    machines: (workspaceId) => (state.paired && workspaceId === 'home' ? port : undefined),
    turn: () =>
      state.turn === undefined
        ? undefined
        : {
            id: state.turn,
            profileId: 'prf_1',
            live: () => state.live,
            approve(request, signal) {
              const { promise, resolve } = Promise.withResolvers<'approve' | 'deny' | 'gone'>()
              signal.addEventListener('abort', () => resolve('gone'))
              asked.push({ ...request, decide: resolve })
              return promise
            },
          },
    conversationOf: () => CONVERSATION,
    rules: async (workspaceId, profileId) => {
      expect([workspaceId, profileId]).toEqual(['home', 'prf_1'])
      return state.rules()
    },
    holdMs: 60,
    recheckMs: 20,
    askMs: 1_000,
  })
  open.push(machines)
  const rpc = async (method: string, params: unknown = {}) => {
    const response = await fetch(machines.address('home', 'chat-1'), {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    return ((await response.json()) as any).result
  }
  const tool = async (name: string, input: unknown = {}) =>
    JSON.parse((await rpc('tools/call', { name, arguments: input })).content[0].text)
  /** What a script reads and what a model reads are the same. */
  const both = async (name: string, input: unknown = {}) => {
    const { content, structuredContent } = await rpc('tools/call', { name, arguments: input })
    return [JSON.parse(content[0].text), structuredContent]
  }
  const ran = () => sent.filter(([what]) => what === 'run').length
  return { state, sent, asked, machines, rpc, tool, both, ran }
}
const WRITE = {
  machineId: 'Box',
  operation: 'peer.terminal.write',
  body: { terminalId: 't1', generation: 1, text: 'ls\n' },
}

describe("the workspace's computers for Pi Roam agents", () => {
  test('offers the three tools, and only where this computer is paired', async () => {
    const { machines, rpc, state, tool } = setup()
    const { tools } = await rpc('tools/list')
    expect(tools.map(({ name }: any) => name)).toEqual([
      'list_machines',
      'run_on_machine',
      'publish_result',
    ])
    expect([machines.offered('home'), machines.offered('other')]).toEqual([true, false])
    expect(await tool('list_machines')).toEqual({
      status: 'ok',
      machineStatus: 200,
      result: { machines: [{ machineId: 'box' }] },
    })
    state.paired = false
    expect(await tool('list_machines')).toMatchObject({ code: 'OCTY_MACHINES_UNAVAILABLE' })
  })

  test('a read runs at once, also outside a turn', async () => {
    const { state, sent, asked, tool } = setup()
    state.turn = undefined
    const read = { machineId: 'box', operation: 'dev.session.list' }
    expect(await tool('run_on_machine', read)).toMatchObject({ status: 'ok' })
    expect(sent).toEqual([['run', { ...read, body: {} }]])
    expect(asked).toEqual([])
  })

  test('a change waits for the person, and the same call made again gets its one outcome', async () => {
    const { asked, sent, tool, ran } = setup()
    expect((await tool('run_on_machine', WRITE)).status).toBe('waiting')
    expect((await tool('run_on_machine', WRITE)).status).toBe('waiting')
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({
      prompt: 'Type into a terminal on a machine (terminalId "t1"): "ls\\n"',
      effect: WRITE,
      standingRule: { action: 'peer.terminal.write', scope: 'machine:box' },
    })
    expect(ran()).toBe(0)
    asked[0]!.decide('approve')
    expect(await tool('run_on_machine', WRITE)).toMatchObject({ status: 'ok' })
    expect(sent.at(-1)).toEqual(['run', WRITE])
    expect(ran()).toBe(1)
    // Once its outcome was read, the same call is a new change, and asks again.
    expect((await tool('run_on_machine', WRITE)).status).toBe('waiting')
    expect(asked).toHaveLength(2)
  })

  test('a slow change is sent once, however often its call is made again', async () => {
    const { state, tool, ran } = setup()
    const slow = Promise.withResolvers<OctyMachinesAnswer>()
    state.run = () => slow.promise
    state.rules = () => ({
      rules: [{ tool: 'octy-machines', action: WRITE.operation, scope: '*' }],
    })
    expect((await tool('run_on_machine', WRITE)).status).toBe('waiting')
    expect((await tool('run_on_machine', WRITE)).status).toBe('waiting')
    slow.resolve({ status: 504, body: { code: 'OCTY_MACHINES_OUTCOME_UNKNOWN' } })
    expect(await tool('run_on_machine', WRITE)).toMatchObject({ status: 'unknown' })
    expect(ran()).toBe(1)
  })

  test('nothing runs that was denied, taken back, left open too long or stopped', async () => {
    const { state, asked, tool, ran } = setup()
    const change = (text: string) => ({ ...WRITE, body: { ...WRITE.body, text } })
    const first = tool('run_on_machine', change('a'))
    while (asked.length < 1) await Bun.sleep(1)
    asked[0]!.decide('deny')
    expect(await first).toMatchObject({ status: 'refused', code: 'DENIED' })
    await tool('run_on_machine', change('b'))
    state.check = { status: 403, body: { code: 'CONTROL_GRANT_REVOKED' } }
    await Bun.sleep(40)
    expect(await tool('run_on_machine', change('b'))).toMatchObject({ code: 'APPROVAL_WITHDRAWN' })
    // Certain to be refused: nobody is asked.
    expect(await tool('run_on_machine', change('c'))).toMatchObject({
      code: 'CONTROL_GRANT_REVOKED',
    })
    expect(asked).toHaveLength(2)
    state.check = { status: 200, body: {} }
    await tool('run_on_machine', change('d'))
    await Bun.sleep(1_000)
    expect(await tool('run_on_machine', change('d'))).toMatchObject({ code: 'APPROVAL_EXPIRED' })
    const last = tool('run_on_machine', change('e'))
    while (asked.length < 4) await Bun.sleep(1)
    state.live = false
    asked[3]!.decide('approve')
    expect(await last).toMatchObject({ code: 'TURN_ENDED' })
    state.turn = undefined
    expect(await tool('run_on_machine', change('f'))).toMatchObject({
      code: 'APPROVAL_UNAVAILABLE',
    })
    expect(ran()).toBe(0)
  })

  test('a standing rule waives the question for its operation and machine only, while it lives', async () => {
    const { state, asked, tool, ran } = setup()
    const rule = { tool: 'octy-machines', action: 'peer.terminal.write', scope: 'machine:box' }
    state.rules = () => ({ rules: [rule] })
    expect(await tool('run_on_machine', WRITE)).toMatchObject({ status: 'ok' })
    expect(asked).toHaveLength(0)
    const others: [unknown, object][] = [
      [{ rules: [rule] }, { ...WRITE, machineId: 'box-2' }],
      [{ rules: [rule] }, { ...WRITE, operation: 'dev.git.commit' }],
      [
        { rules: [{ ...rule, revokedAt: '2020-01-01T00:00:00.000Z' }] },
        { ...WRITE, body: { terminalId: 't3' } },
      ],
      [{ rules: [{ ...rule, tool: 'other' }] }, { ...WRITE, body: { terminalId: 't4' } }],
      [undefined, { ...WRITE, body: { terminalId: 't2' } }],
    ]
    for (const [index, [rules, input]] of others.entries()) {
      state.rules = () => {
        if (rules === undefined) throw new Error('no host')
        return rules
      }
      expect((await tool('run_on_machine', input)).status).toBe('waiting')
      expect(asked).toHaveLength(index + 1)
    }
    expect(ran()).toBe(1)
  })

  test('a script can read the status, and a stop is told as one', async () => {
    const { asked, both, tool, ran } = setup()
    const [said, read] = await both('run_on_machine', WRITE)
    expect(read).toEqual(said)
    expect(read.status).toBe('waiting')
    asked[0]!.decide('gone')
    expect(await tool('run_on_machine', WRITE)).toMatchObject({ code: 'TURN_ENDED' })
    expect(ran()).toBe(0)
  })

  test('an action that is not shown whole offers no rule', async () => {
    const { asked, tool } = setup()
    await tool('run_on_machine', { ...WRITE, body: { ...WRITE.body, surprise: 1 } })
    expect(asked[0]!.prompt).toContain('Not shown: "surprise"')
    expect(asked[0]).not.toHaveProperty('standingRule')
  })

  test('a malformed call is refused before anything is asked', async () => {
    const { sent, tool } = setup()
    for (const input of [{}, { ...WRITE, more: 1 }, { ...WRITE, body: [] }, { machineId: 'box' }])
      expect(await tool('run_on_machine', input)).toEqual({
        status: 'refused',
        code: 'invalid_arguments',
      })
    expect(await tool('else')).toMatchObject({ code: 'unknown_tool' })
    expect(sent).toEqual([])
  })

  test("a result is linked to the chat's own conversation", async () => {
    const { state, sent, tool } = setup()
    const input = { title: 'Brief', url: 'https://example.com/brief' }
    const told = await tool('publish_result', { ...input, conversationRef: 'conv_other' })
    expect(told).toEqual({ status: 'published' })
    expect(sent).toEqual([['publish', { ...input, conversationRef: CONVERSATION }]])
    state.publish = { status: 400, body: { code: 'OCTY_RESULT_INVALID', message: 'One\nline' } }
    expect(await tool('publish_result', input)).toEqual({
      status: 'refused',
      reason: 'OCTY_RESULT_INVALID',
      message: 'One line',
    })
  })
})

describe('the words of a machine approval', () => {
  const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')
  const prompted = (operation: string, body: Record<string, unknown> = {}) =>
    machineRunPrompt({ machineId: 'box', operation, body })
  const path = (relativePath: string, worktreeId = 'wt_1') => ({
    worktreeId,
    relativePath,
    rootIdentity: { mtimeNs: '1', size: '2' },
  })

  test.each([
    [
      'dev.files.write',
      {
        worktreeId: 'wt_1',
        path: path('src/app.ts'),
        expectedIdentity: { mtimeNs: '1', size: '2' },
        content: base64('export {}\n'),
        eolPolicy: 'lf',
      },
      'Save a file on a machine (path "src/app.ts", worktreeId "wt_1", eolPolicy "lf"): "export {}\\n"',
    ],
    [
      'dev.git.stage',
      { worktreeId: 'wt_1', paths: [path('a.ts'), path('b.ts')] },
      'Run dev.git.stage on a machine (worktreeId "wt_1", paths ["a.ts","b.ts"])',
    ],
    [
      'dev.session.launchDefault',
      { runtimeSessionId: 'ses_1', expectedGeneration: 1, initialPrompt: 'Fix the build' },
      'Start an agent in a Dev session on a machine (runtimeSessionId "ses_1"): "Fix the build"',
    ],
  ])('%s shows what it does', (operation, body, prompt) => {
    expect(prompted(operation, body)).toEqual({ prompt, complete: true })
  })

  test('what is left out is named, and the rest is cut last', () => {
    expect(prompted('dev.disk.erase', { volume: 'main' })).toEqual({
      prompt:
        'Run dev.disk.erase on a machine [Adea cannot describe this operation. Not shown: "volume" (4 characters)]',
      complete: false,
    })
    for (const data of ['/w==', 'not base64'])
      expect(prompted('peer.terminal.write', { data }).complete).toBe(false)
    const long = prompted('dev.files.write', {
      content: base64('é'.repeat(12_340)),
      path: path('src/app.ts'),
      worktreeId: 'wt_1',
    })
    expect(long.complete).toBe(false)
    expect(Buffer.byteLength(JSON.stringify(long.prompt))).toBeLessThanOrEqual(4_098)
    expect(long.prompt).toMatch(/\u2026 \[Cut: \d+ more characters are not shown\]$/)
  })

  test('a value cannot add a line or reorder the words', () => {
    expect(prompted('dev.files.read', { path: 'a\nb\u202ec', worktreeId: 'wt_1' }).prompt).toBe(
      'Run dev.files.read on a machine (path "a\\nb\\u202ec", worktreeId "wt_1")'
    )
    expect(
      prompted('dev.files.read', { path: path('a', 'wt_2'), worktreeId: 'wt_1' }).prompt
    ).toContain('"worktreeId":"wt_2"')
  })
})
