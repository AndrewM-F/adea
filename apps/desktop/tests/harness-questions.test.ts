// A question a structured harness asks the person (adea#504): what the host records, which answers
// it takes, how it fails closed, and what Claude Code is told.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  HarnessRunState,
  RuntimeQuestionAnswer,
  RuntimeSession,
  Scope,
} from '../../../packages/types/src/dev-runtime'
import { createHarnessApprovals } from '../shell/src/dev-runtime/harness/acp-approvals'
import {
  claudeQuestions,
  createClaudeStreamDriver,
} from '../shell/src/dev-runtime/harness/claude-stream-driver'
import { createSessionEventLog } from '../shell/src/dev-runtime/harness/events'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const base: RuntimeSession = {
  id: 'session-1',
  scope,
  projectId: 'project-1',
  repoId: 'repo-1',
  worktreeId: 'worktree-1',
  activeHarnessRunId: 'run-1',
  generation: 1,
  version: 1,
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
}
const input = {
  questions: [
    {
      question: 'Which target?',
      header: 'Target',
      multiSelect: false,
      options: [
        { label: 'Staging', description: 'The test copy' },
        { label: 'Production', description: '' },
      ],
    },
    {
      question: 'Which checks?',
      header: 'Checks',
      multiSelect: true,
      options: [{ label: 'Lint' }, { label: 'Tests' }, { label: 'Types' }],
    },
  ],
}
const right: readonly RuntimeQuestionAnswer[] = [
  { questionId: 'q0', optionIds: ['o1'] },
  { questionId: 'q1', optionIds: ['o0', 'o2'] },
]

const CONNECTION = { id: 'conn-1', generation: 1 }
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(timeoutMs?: number) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-harness-questions-'))
  dirs.push(dataDir)
  let session = base
  let runState: HarnessRunState = 'working'
  const resolveSession = (id: string) => (id === session.id ? session : undefined)
  const events = createSessionEventLog({ dataDir, scope, resolveSession })
  const told: unknown[] = []
  const create = () =>
    createHarnessApprovals({
      events,
      lane: {
        answerPermission: ({ decision }) => {
          told.push(decision)
          return { ok: true, outcome: decision === 'allow' ? 'allow_once' : 'reject_once' }
        },
        answerQuestion: ({ requestId, answers }) => {
          told.push({ requestId, answers })
          return { ok: true }
        },
      },
      resolveSession,
      runState: () => runState,
      now: () => Date.parse('2026-12-25T10:00:00.000Z'),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    })
  const approvals = create()
  const ask = (
    questions: unknown = claudeQuestions(input),
    terminal?: Parameters<typeof approvals.ask>[0]['terminal']
  ) =>
    approvals.ask({
      session,
      harnessRunId: 'run-1',
      connection: CONNECTION,
      update: { sessionUpdate: 'question_request', requestId: 'claude:req-1', questions },
      ...(terminal ? { terminal } : {}),
    })
  const answer = (overrides = {}) =>
    approvals.answerQuestion({
      runtimeSessionId: 'session-1',
      expectedGeneration: 1,
      harnessRunId: 'run-1',
      requestId: 'acp:conn-1:1:claude:req-1',
      answers: right,
      actorId: scope.accountId,
      ...overrides,
    })
  const find = (kind: string) => events.read('session-1').find((event) => event.kind === kind)
  return {
    approvals,
    create,
    told,
    ask,
    answer,
    find,
    move: (next: Partial<RuntimeSession>) => (session = { ...session, ...next }),
    end: () => (runState = 'finished' as HarnessRunState),
  }
}
const code = (value: string) => expect.objectContaining({ code: value })

describe('a harness question on the host', () => {
  test('is recorded answerable, answered once, and never listed as an approval', () => {
    const { approvals, ask, answer, told, find } = setup()
    expect(ask()).toBe('held')
    expect(ask()).toBe('held')
    expect(find('question.requested')).toMatchObject({
      source: 'host',
      classification: 'workspace_private',
      payload: { eligibility: { eligible: true, command: 'dev.harness.question-answer' } },
    })
    expect(approvals.pendingFor('run-1')).toEqual([])
    expect(approvals.waiting('run-1')).toBe(true)
    expect(approvals.questionFor('run-1')).toEqual({
      prompt: 'Which target?',
      requestedAt: '2026-12-25T10:00:00.000Z',
    })
    answer()
    expect(told).toEqual([{ requestId: 'claude:req-1', answers: right }])
    expect(find('question.resolved')!.payload).toMatchObject({
      decision: 'answered',
      answers: right,
      actorId: scope.accountId,
      requestEventId: find('question.requested')!.eventId,
    })
    expect(approvals.waiting('run-1')).toBe(false)
    expect(() => answer()).toThrow(code('already_completed'))
    expect(told).toHaveLength(1)
  })

  test('answers that do not fit are refused and leave it open', () => {
    const { approvals, ask, answer, told } = setup()
    ask()
    for (const answers of [
      [],
      [right[0]],
      [{ questionId: 'q0', optionIds: ['o9'] }, right[1]],
      [{ questionId: 'q0', optionIds: ['o0', 'o1'] }, right[1]],
      [{ questionId: 'q0', skipped: true }, right[1]],
      [...right, { questionId: 'q2', text: 'more' }],
      [{ questionId: 'q0', text: 'x'.repeat(16_385) }, right[1]],
    ])
      expect(() => answer({ answers })).toThrow(code('invalid_state'))
    expect(() => answer({ expectedGeneration: 2 })).toThrow(code('stale_generation'))
    expect(() => answer({ runtimeSessionId: 'session-2' })).toThrow(code('identity_mismatch'))
    expect(() => answer({ requestId: 'other' })).toThrow(code('not_found'))
    expect(told).toEqual([])
    expect(approvals.waiting('run-1')).toBe(true)
    // The person's own words stand in for a choice.
    answer({ answers: [{ questionId: 'q0', text: 'My laptop' }, right[1]] })
    expect(told).toHaveLength(1)
  })

  test('an answer cannot settle a permission request, nor a decision a question', () => {
    const { approvals, ask, answer, told } = setup()
    approvals.open({
      session: base,
      harnessRunId: 'run-1',
      connection: CONNECTION,
      update: { requestId: 'p1', toolCall: { kind: 'execute', rawInput: { command: 'ls' } } },
    })
    ask()
    expect(() => answer({ requestId: 'acp:conn-1:1:p1' })).toThrow(code('not_found'))
    expect(() =>
      approvals.answer({
        runtimeSessionId: 'session-1',
        expectedGeneration: 1,
        harnessRunId: 'run-1',
        requestId: 'acp:conn-1:1:claude:req-1',
        effectDigest: approvals.pendingFor('run-1')[0]!.effectDigest,
        decision: 'approved',
        actorId: scope.accountId,
      })
    ).toThrow(code('not_found'))
    expect(told).toEqual([])
  })

  test('unanswered, it expires and the harness is told nobody answered', async () => {
    const unanswered = [{ requestId: 'claude:req-1', answers: undefined }]
    const late = setup(20)
    late.ask()
    await Bun.sleep(60)
    expect(late.told).toEqual(unanswered)
    expect(late.find('question.expired')!.payload).toMatchObject({ decision: 'expired' })
    expect(() => late.answer()).toThrow(code('already_completed'))

    const moved = setup()
    moved.ask()
    moved.move({ generation: 2 })
    expect(() => moved.answer()).toThrow(code('stale_generation'))
    expect(moved.told).toEqual(unanswered)

    const ended = setup()
    ended.ask()
    ended.approvals.expireRun('run-1')
    expect(ended.told).toEqual(unanswered)

    const withdrawn = setup()
    withdrawn.ask()
    withdrawn.approvals.withdraw({
      harnessRunId: 'run-1',
      connection: CONNECTION,
      requestId: 'claude:req-1',
    })
    expect(withdrawn.find('question.expired')).toBeDefined()
    expect(() => withdrawn.answer()).toThrow(code('already_completed'))

    // The app that held it is gone: the next start records it expired.
    const restarted = setup()
    restarted.ask()
    restarted.create().expireRecorded({ session: base, harnessRunId: 'run-1' })
    expect(restarted.find('question.expired')).toBeDefined()
  })

  test('one its terminal shows too waits as long as the terminal does, and is answered there', async () => {
    const given: unknown[] = []
    const terminal = {
      answer: (answers: unknown) => {
        given.push(answers)
        return { ok: true }
      },
    }
    const answered = setup(20)
    expect(answered.ask(undefined, terminal)).toBe('held')
    await Bun.sleep(60)
    expect(answered.approvals.waiting('run-1')).toBe(true)
    answered.answer()
    expect(given).toEqual([right])

    // Left to the terminal: the host never says for the person that nobody answered.
    const ended = setup()
    ended.ask(undefined, terminal)
    ended.approvals.expireRun('run-1')
    expect(ended.find('question.expired')).toBeDefined()
    expect(setup().ask([], terminal)).toBe('refused')
    expect(given).toHaveLength(1)
    expect([...answered.told, ...ended.told]).toEqual([])

    const gone = setup()
    gone.ask(undefined, { answer: () => ({ ok: false }) })
    expect(() => gone.answer()).toThrow(code('already_completed'))
  })

  test('one the log cannot record is refused; hidden characters are shown', () => {
    const bad = setup()
    expect(bad.ask([])).toBe('refused')
    expect(bad.ask('nothing')).toBe('refused')
    expect(bad.approvals.waiting('run-1')).toBe(false)
    expect(bad.told).toHaveLength(2)
    const hidden = setup()
    hidden.ask([{ id: 'q0', kind: 'text', prompt: 'Ship\u202e\u200f\u061c\n it?', required: true }])
    expect(hidden.approvals.questionFor('run-1')!.prompt).toBe(
      'Ship\\u{202e}\\u{200f}\\u{61c}\n it?'
    )
  })
})

describe('Claude Code questions', () => {
  test('are read whole or not at all', () => {
    expect(claudeQuestions(input)).toEqual([
      {
        id: 'q0',
        prompt: 'Which target?',
        required: true,
        kind: 'choice',
        multiple: false,
        allowText: true,
        options: [
          { id: 'o0', label: 'Staging', description: 'The test copy' },
          { id: 'o1', label: 'Production' },
        ],
      },
      {
        id: 'q1',
        prompt: 'Which checks?',
        required: true,
        kind: 'choice',
        multiple: true,
        allowText: true,
        options: [
          { id: 'o0', label: 'Lint' },
          { id: 'o1', label: 'Tests' },
          { id: 'o2', label: 'Types' },
        ],
      },
    ])
    const [first] = input.questions
    for (const questions of [
      undefined,
      [],
      [first, first],
      [{ question: '' }],
      [{ question: 'x'.repeat(4097) }],
      [{ question: 'a', options: [{ label: 'same' }, { label: 'same' }] }],
      [{ question: 'a', options: 'many' }],
    ])
      expect(claudeQuestions({ questions })).toBeUndefined()
  })

  // A stand-in `claude` that asks, then reports the answer it got as the turn's stop reason.
  const start = async (id: string, asked: unknown, observe = true, says?: string[]) => {
    const request = JSON.stringify({
      type: 'control_request',
      request_id: 'req-1',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: asked },
    })
    const script = `
      const lines = require('node:readline').createInterface({ input: process.stdin })
      let seen = 0
      lines.on('line', (line) => {
        seen += 1
        if (seen === 1) console.log(${JSON.stringify((says ?? [request]).join('\n'))})
        if (seen === 2) console.log(JSON.stringify({ type: 'result', stop_reason: line }))
      })`
    const driver = createClaudeStreamDriver({ argvFor: () => [process.execPath, '-e', script] })
    await driver.spawn({
      connectionId: id,
      runtimeSessionId: 's',
      installation: { family: 'claude-code', executableIdentity: 'claude' },
      cwd: process.cwd(),
    } as never)
    const updates: Record<string, unknown>[] = []
    if (observe)
      driver.subscribeUpdates!({
        connectionId: id,
        processIdentity: 'x',
        harnessRunId: 'r',
        onUpdate: (update) => updates.push(update as never),
      })
    await driver.deliverPrompt!({
      connectionId: id,
      processIdentity: 'x',
      harnessRunId: 'r',
      prompt: 'go',
    })
    const settle = async (count: number) => {
      for (let waited = 0; updates.length < count && waited < 5000; waited += 20)
        await Bun.sleep(20)
    }
    const heard = () => JSON.parse(updates.at(-1)!['stopReason'] as string).response
    const close = () => driver.close({ connectionId: id, processIdentity: 'x' })
    return { driver, updates, settle, heard, close }
  }

  test('get the answers under their own words, once', async () => {
    const { driver, updates, settle, heard, close } = await start('q-answer', input)
    await settle(1)
    expect(updates[0]).toEqual({
      sessionUpdate: 'question_request',
      requestId: 'claude:req-1',
      questions: claudeQuestions(input),
    })
    const target = { connectionId: 'q-answer', requestId: 'claude:req-1' }
    // A permission decision finds nothing held under a question's id.
    expect(driver.answerPermission!({ ...target, decision: 'allow' })).toEqual({ ok: false })
    const answers = [{ questionId: 'q0', text: 'My laptop' }, right[1]!]
    expect(driver.answerQuestion!({ ...target, answers })).toEqual({ ok: true })
    expect(driver.answerQuestion!({ ...target, answers })).toEqual({ ok: false })
    await settle(2)
    expect(heard()).toEqual({
      subtype: 'success',
      request_id: 'req-1',
      response: {
        behavior: 'allow',
        updatedInput: {
          ...input,
          answers: { 'Which target?': 'My laptop', 'Which checks?': 'Lint, Types' },
        },
      },
    })
    await close()
  })

  test('are let go when Claude stops asking', async () => {
    const ask = { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input }
    const lines = [
      { type: 'control_request', request_id: 'req-1', request: ask },
      { type: 'control_cancel_request', request_id: 'req-1' },
    ].map((line) => JSON.stringify(line))
    const { driver, updates, settle, close } = await start('q-cancel', input, true, lines)
    await settle(2)
    expect(updates[1]).toEqual({ sessionUpdate: 'permission_withdrawn', requestId: 'claude:req-1' })
    const target = { connectionId: 'q-cancel', requestId: 'claude:req-1' }
    expect(driver.answerQuestion!({ ...target, answers: right })).toEqual({ ok: false })
    await close()
  })

  test('hear no when nobody answered, or the question could not be shown', async () => {
    const ignored = await start('q-none', input)
    await ignored.settle(1)
    ignored.driver.answerQuestion!({ connectionId: 'q-none', requestId: 'claude:req-1' })
    await ignored.settle(2)
    expect(ignored.heard().response).toMatchObject({ behavior: 'deny' })
    await ignored.close()

    const unreadable = await start('q-bad', { questions: [] })
    await unreadable.settle(1)
    expect(unreadable.heard().response).toMatchObject({ behavior: 'deny' })
    await unreadable.close()
  })
})
