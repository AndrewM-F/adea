// The stdio ACP driver holds a harness's permission request open while the host observes the
// connection, and answers it only with the host's decision, mapped onto the harness's own one-time
// options. A lasting option is never chosen; an unobserved request is refused at once. A form it
// asks the person (`elicitation/create`) is held and answered the same way.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  acpPermissionRequestId,
  createStdioAcpDriver,
} from '../shell/src/dev-runtime/harness/acp-stdio-driver'

import type {
  RuntimeQuestion,
  RuntimeQuestionAnswer,
} from '../../../packages/types/src/dev-runtime-interactions'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

type Option = Readonly<{ optionId: string; kind: string }>
type Ask = Readonly<{ id: string; options: readonly Option[] }>
type Form = Readonly<{
  form: Readonly<Record<string, unknown>>
  /** The harness takes the form back as soon as it asked. */
  takenBack?: true
}>
type Say = Readonly<{ update: Readonly<Record<string, unknown>> }>

/** A stand-in harness: each prompt's text is a JSON list of permission requests to make, in turn. */
function harnessScript(log: string): string {
  return `
const { appendFileSync } = require('node:fs')
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
let nextId = 1
const waiting = new Map()
const ask = (params, method = 'session/request_permission', takenBack = false) => new Promise((resolve) => {
  const id = nextId++
  waiting.set(id, resolve)
  send({ id, method, params })
  if (takenBack) send({ method: '$/cancel_request', params: { requestId: id } })
})
async function turn(m) {
  const asks = JSON.parse(m.params.prompt[0].text)
  for (const item of asks) {
    if (item.update) {
      send({ method: 'session/update', params: { sessionId: 's1', update: item.update } })
      continue
    }
    if (item.form) {
      const { result, error } = await ask(item.form, 'elicitation/create', item.takenBack)
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ form: error ? { error: error.code } : result }) + '\\n')
      continue
    }
    const reply = await ask({
      sessionId: 's1',
      toolCall: { toolCallId: item.id, title: 'npm test', kind: 'execute', rawInput: { command: 'npm test' } },
      options: item.options.map((o) => ({ ...o, name: o.optionId })),
    })
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: item.id, outcome: reply.result.outcome }) + '\\n')
  }
  send({ id: m.id, result: { stopReason: 'end_turn' } })
}
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buffer.slice(0, i))
    buffer = buffer.slice(i + 1)
    if (typeof m.method !== 'string') {
      const resolve = waiting.get(m.id)
      if (resolve) { waiting.delete(m.id); resolve(m) }
      continue
    }
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1 } })
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } })
    else if (m.method === 'session/prompt') void turn(m)
  }
})
`
}

/** Resolves once `probe` holds, or throws after a few seconds. */
async function waitFor(probe: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!probe()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await Bun.sleep(5)
  }
}

const ONCE: readonly Option[] = [
  { optionId: 'allow', kind: 'allow_once' },
  { optionId: 'always', kind: 'allow_always' },
  { optionId: 'reject', kind: 'reject_once' },
  { optionId: 'never', kind: 'reject_always' },
]

async function setup(options: { skipPermissions?: boolean } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'adea-acp-permissions-')))
  homes.push(home)
  const log = join(home, 'replies.jsonl')
  const script = join(home, 'harness.js')
  writeFileSync(script, harnessScript(log))
  const driver = createStdioAcpDriver({
    launchFor: () => ({ argv: [process.execPath, script], env: { HOME: home } }),
  })
  const spawned = await driver.spawn({
    connectionId: 'c1',
    runtimeSessionId: 'runtime-1',
    installation: {
      id: 'opencode-1',
      family: 'opencode',
      executableIdentity: script,
      executableLabel: 'stand-in harness',
      acpAvailability: 'available',
      auth: 'ready',
      health: 'healthy',
      capabilities: [],
    },
    cwd: home,
    ...(options.skipPermissions ? { skipPermissions: true } : {}),
  })
  expect(spawned.ok).toBe(true)
  const replies = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                tool?: string
                outcome?: Record<string, unknown>
                form?: Record<string, unknown>
              }
          )
      : []
  /** Prompts with `asks`; `onRequest` answers each held request (or not); resolves at turn end. */
  const turn = async (
    asks: readonly (Ask | Say | Form)[],
    onRequest?: (update: { requestId: string; toolCall: Record<string, unknown> }) => void,
    observe = true,
    onQuestion?: (update: { requestId: string; questions: readonly RuntimeQuestion[] }) => void
  ) => {
    const updates: unknown[] = []
    const done = new Promise<void>((resolve) => {
      if (!observe) {
        // Unobserved: nobody subscribes; the turn ends when every request was refused.
        const poll = setInterval(() => {
          if (replies().length >= asks.length) {
            clearInterval(poll)
            resolve()
          }
        }, 10)
        return
      }
      const subscription = driver.subscribeUpdates!({
        connectionId: 'c1',
        processIdentity: '',
        harnessRunId: 'run-1',
        onUpdate: (update) => {
          updates.push(update)
          const kind = (update as { sessionUpdate?: string }).sessionUpdate
          if (kind === 'permission_request') onRequest?.(update as never)
          if (kind === 'question_request') onQuestion?.(update as never)
          if (kind === 'prompt_response') {
            subscription.close()
            resolve()
          }
        },
      })
    })
    await driver.deliverPrompt!({
      connectionId: 'c1',
      processIdentity: '',
      harnessRunId: 'run-1',
      prompt: JSON.stringify(asks),
    })
    return { done, updates }
  }
  return { driver, replies, turn }
}

describe('ACP permission requests', () => {
  test("a harness's own update never passes for a request the host holds", async () => {
    const { driver, turn } = await setup()
    try {
      const message = {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hi' },
      }
      const { done, updates } = await turn([
        {
          update: {
            sessionUpdate: 'permission_request',
            requestId: 'permission:n:9',
            toolCall: {},
          },
        },
        { update: { sessionUpdate: 'permission_withdrawn', requestId: 'permission:n:1' } },
        { update: { sessionUpdate: 'question_request', requestId: 'question:9', questions: [] } },
        { update: message },
      ])
      await done
      expect(updates).toEqual([
        message,
        expect.objectContaining({ sessionUpdate: 'prompt_response' }),
      ])
    } finally {
      await driver.close({ connectionId: 'c1', processIdentity: '' })
    }
  })

  test('a request is held until the host approves, then the one-time allow is written once', async () => {
    const { driver, replies, turn } = await setup()
    try {
      let held: { requestId: string; toolCall: Record<string, unknown> } | undefined
      const { done } = await turn([{ id: 'tool-1', options: ONCE }], (update) => {
        held = update
      })
      await waitFor(() => held !== undefined)
      expect(held?.requestId).toBe('permission:n:1')
      expect(held?.toolCall).toMatchObject({ toolCallId: 'tool-1', kind: 'execute' })
      // Held: the harness has no answer yet.
      await Bun.sleep(30)
      expect(replies()).toEqual([])
      expect(
        driver.answerPermission!({
          connectionId: 'c1',
          requestId: held!.requestId,
          decision: 'allow',
        })
      ).toEqual({ ok: true, outcome: 'allow_once' })
      await done
      expect(replies()).toEqual([
        { tool: 'tool-1', outcome: { outcome: 'selected', optionId: 'allow' } },
      ])
      // A second answer finds nothing held.
      expect(
        driver.answerPermission!({
          connectionId: 'c1',
          requestId: held!.requestId,
          decision: 'reject',
        })
      ).toEqual({ ok: false })
    } finally {
      await driver.close({ connectionId: 'c1', processIdentity: '' })
    }
  })

  test('deny writes the one-time reject, and cancels rather than pick a lasting reject', async () => {
    const { driver, replies, turn } = await setup()
    try {
      const { done } = await turn(
        [
          { id: 'tool-1', options: ONCE },
          {
            id: 'tool-2',
            options: [
              { optionId: 'allow', kind: 'allow_once' },
              { optionId: 'never', kind: 'reject_always' },
            ],
          },
        ],
        (update) =>
          driver.answerPermission!({
            connectionId: 'c1',
            requestId: update.requestId,
            decision: 'reject',
          })
      )
      await done
      expect(replies()).toEqual([
        { tool: 'tool-1', outcome: { outcome: 'selected', optionId: 'reject' } },
        { tool: 'tool-2', outcome: { outcome: 'cancelled' } },
      ])
    } finally {
      await driver.close({ connectionId: 'c1', processIdentity: '' })
    }
  })

  test('an unobserved request, or one without a one-time allow, is refused at once', async () => {
    const { driver, replies, turn } = await setup()
    try {
      const unobserved = await turn([{ id: 'tool-1', options: ONCE }], undefined, false)
      await unobserved.done
      // Observed, but the harness offers only a lasting allow: nothing is held for the person.
      const seen: unknown[] = []
      const lasting = await turn(
        [
          {
            id: 'tool-2',
            options: [
              { optionId: 'always', kind: 'allow_always' },
              { optionId: 'reject', kind: 'reject_once' },
            ],
          },
        ],
        (update) => seen.push(update)
      )
      await lasting.done
      expect(seen).toEqual([])
      expect(replies()).toEqual([
        { tool: 'tool-1', outcome: { outcome: 'selected', optionId: 'reject' } },
        { tool: 'tool-2', outcome: { outcome: 'selected', optionId: 'reject' } },
      ])
    } finally {
      await driver.close({ connectionId: 'c1', processIdentity: '' })
    }
  })

  test('with permission prompts skipped, a one-time allow answers at once and nothing is held', async () => {
    const { driver, replies, turn } = await setup({ skipPermissions: true })
    try {
      const seen: unknown[] = []
      const { done } = await turn(
        [
          { id: 'tool-1', options: ONCE },
          // Only a lasting allow on offer: still refused, so no rule outlives the setting.
          {
            id: 'tool-2',
            options: [
              { optionId: 'always', kind: 'allow_always' },
              { optionId: 'reject', kind: 'reject_once' },
            ],
          },
        ],
        (update) => seen.push(update)
      )
      await done
      expect(seen).toEqual([])
      expect(replies()).toEqual([
        { tool: 'tool-1', outcome: { outcome: 'selected', optionId: 'allow' } },
        { tool: 'tool-2', outcome: { outcome: 'selected', optionId: 'reject' } },
      ])
    } finally {
      await driver.close({ connectionId: 'c1', processIdentity: '' })
    }
  })

  test('closing the connection lets go of what is still held', async () => {
    const { driver, turn } = await setup()
    let held: string | undefined
    await turn([{ id: 'tool-1', options: ONCE }], (update) => {
      held = update.requestId
    })
    await waitFor(() => held !== undefined)
    expect(held).toBeDefined()
    await driver.close({ connectionId: 'c1', processIdentity: '' })
    expect(
      driver.answerPermission!({ connectionId: 'c1', requestId: held!, decision: 'allow' })
    ).toEqual({ ok: false })
  })

  test('request ids keep the JSON-RPC id type and refuse ids too long to carry', () => {
    expect(acpPermissionRequestId(1)).toBe('permission:n:1')
    expect(acpPermissionRequestId('1')).toBe('permission:s:1')
    expect(acpPermissionRequestId('x'.repeat(300))).toBeUndefined()
    expect(acpPermissionRequestId('has space')).toBeUndefined()
  })
})

/** The form OpenCode 2.6.5's question tool asks: one choice, one of several, each with own words. */
const QUESTION_FORM = {
  mode: 'form',
  sessionId: 's1',
  toolCallId: 'call-1',
  message: 'Questions',
  requestedSchema: {
    type: 'object',
    properties: {
      q0: {
        type: 'string',
        title: 'Database',
        description: 'Which database should this use?',
        oneOf: [
          { const: 'Postgres', title: 'Postgres', description: 'What production runs' },
          { const: 'SQLite', title: 'SQLite' },
        ],
      },
      q0_custom: {
        type: 'string',
        title: 'Database (other)',
        description: 'Type your own answer',
      },
      q1: {
        type: 'array',
        title: 'Targets',
        description: 'Which targets?',
        items: {
          anyOf: [
            { const: 'mac', title: 'macOS' },
            { const: 'linux', title: 'Linux' },
          ],
        },
      },
      q1_custom: { type: 'string', title: 'Targets (other)', description: 'Add your own answer' },
    },
    required: [],
  },
}
const formOf = (properties: Record<string, unknown>, required: readonly string[] = []) => ({
  ...QUESTION_FORM,
  requestedSchema: { type: 'object', properties, required },
})

describe('ACP questions', () => {
  const connection = { connectionId: 'c1', processIdentity: '' }

  test("OpenCode's questions are held, and the answers go back under its own fields", async () => {
    const { driver, replies, turn } = await setup()
    try {
      const asked: { requestId: string; questions: readonly RuntimeQuestion[] }[] = []
      const { done } = await turn([{ form: QUESTION_FORM }], undefined, true, (update) =>
        asked.push(update)
      )
      await waitFor(() => asked.length > 0)
      expect(asked).toEqual([
        {
          sessionUpdate: 'question_request',
          requestId: 'question:n:1',
          questions: [
            {
              id: 'q0',
              kind: 'choice',
              prompt: 'Which database should this use?',
              required: false,
              multiple: false,
              allowText: true,
              options: [
                { id: 'o0', label: 'Postgres', description: 'What production runs' },
                { id: 'o1', label: 'SQLite' },
              ],
            },
            {
              id: 'q1',
              kind: 'choice',
              prompt: 'Which targets?',
              required: false,
              multiple: true,
              allowText: true,
              options: [
                { id: 'o0', label: 'macOS' },
                { id: 'o1', label: 'Linux' },
              ],
            },
          ],
        },
      ] as never)
      expect(replies()).toEqual([])
      const { requestId } = asked[0]!
      // Another request's id, or a decision about a tool, reaches nothing.
      expect(
        driver.answerQuestion!({ connectionId: 'c1', requestId: 'question:s:1', answers: [] })
      ).toEqual({ ok: false })
      expect(
        driver.answerPermission!({ connectionId: 'c1', requestId, decision: 'allow' })
      ).toEqual({ ok: false })
      const answers: readonly RuntimeQuestionAnswer[] = [
        { questionId: 'q0', optionIds: ['o1'] },
        { questionId: 'q1', optionIds: ['o0', 'o1'] },
      ]
      expect(driver.answerQuestion!({ connectionId: 'c1', requestId, answers })).toEqual({
        ok: true,
      })
      // A second answer comes too late.
      expect(driver.answerQuestion!({ connectionId: 'c1', requestId, answers })).toEqual({
        ok: false,
      })
      await done
      expect(replies()).toEqual([
        { form: { action: 'accept', content: { q0: 'SQLite', q1: ['mac', 'linux'] } } },
      ])
    } finally {
      await driver.close(connection)
    }
  })

  test("the person's own words, a skipped question, and no answer at all", async () => {
    const { driver, replies, turn } = await setup()
    try {
      const given: (readonly RuntimeQuestionAnswer[] | undefined)[] = [
        [
          { questionId: 'q0', text: 'MariaDB' },
          { questionId: 'q1', skipped: true },
        ],
        undefined,
        [
          { questionId: 'q0', text: 'ADEA' },
          { questionId: 'q1', optionIds: ['o1'] },
        ],
      ]
      const { done } = await turn(
        [
          { form: QUESTION_FORM },
          { form: QUESTION_FORM },
          {
            form: formOf(
              {
                name: { type: 'string', title: 'Project name' },
                private: { type: 'boolean', title: 'Private?' },
              },
              ['name']
            ),
          },
        ],
        undefined,
        true,
        ({ requestId }) => {
          const answers = given.shift()
          driver.answerQuestion!({ connectionId: 'c1', requestId, ...(answers && { answers }) })
        }
      )
      await done
      expect(replies()).toEqual([
        { form: { action: 'accept', content: { q0_custom: 'MariaDB' } } },
        { form: { action: 'cancel' } },
        { form: { action: 'accept', content: { name: 'ADEA', private: false } } },
      ])
    } finally {
      await driver.close(connection)
    }
  })

  test('a form that cannot be shown whole is declined, and one of another session refused', async () => {
    const { driver, replies, turn } = await setup()
    try {
      const asked: unknown[] = []
      const choice = { type: 'array', title: 'Pick', items: { enum: ['a', 'b', 'c'] } }
      const unsupported = [
        formOf({ count: { type: 'integer', title: 'How many?' } }),
        formOf({ email: { type: 'string', title: 'Email', format: 'email' } }),
        formOf({ pick: { ...choice, maxItems: 1 } }),
        formOf({ pick: { type: 'string', title: 'Pick', enum: ['a', 'a'] } }),
        formOf({}),
        // One field out of two: the whole form is declined, not half of it asked.
        formOf({ name: { type: 'string', title: 'Name' }, count: { type: 'number' } }),
      ]
      const { done } = await turn(
        [
          ...unsupported.map((form) => ({ form })),
          { form: { ...QUESTION_FORM, sessionId: 's2' } },
          { form: { mode: 'url', sessionId: 's1', message: 'Open', url: 'https://example.test' } },
        ],
        undefined,
        true,
        (update) => asked.push(update)
      )
      await done
      expect(asked).toEqual([])
      expect(replies()).toEqual([
        ...unsupported.map(() => ({ form: { action: 'decline' } })),
        { form: { error: -32602 } },
        { form: { error: -32602 } },
      ])
    } finally {
      await driver.close(connection)
    }
  })

  test('a question nobody is there to see, or that the harness takes back, is let go', async () => {
    const { driver, replies, turn } = await setup()
    try {
      const unobserved = await turn([{ form: QUESTION_FORM }], undefined, false)
      await unobserved.done
      const asked: string[] = []
      const { done, updates } = await turn(
        [{ form: QUESTION_FORM, takenBack: true }],
        undefined,
        true,
        ({ requestId }) => asked.push(requestId)
      )
      await done
      expect(updates).toContainEqual({
        sessionUpdate: 'permission_withdrawn',
        requestId: asked[0],
      })
      expect(
        driver.answerQuestion!({ connectionId: 'c1', requestId: asked[0]!, answers: [] })
      ).toEqual({ ok: false })
      expect(replies()).toEqual([{ form: { action: 'cancel' } }, { form: { error: -32800 } }])
    } finally {
      await driver.close(connection)
    }
  })

  test('closing the connection cancels a held question', async () => {
    const { driver, turn } = await setup()
    let held: string | undefined
    await turn([{ form: QUESTION_FORM }], undefined, true, ({ requestId }) => {
      held = requestId
    })
    await waitFor(() => held !== undefined)
    await driver.close(connection)
    expect(driver.answerQuestion!({ connectionId: 'c1', requestId: held!, answers: [] })).toEqual({
      ok: false,
    })
  })
})
