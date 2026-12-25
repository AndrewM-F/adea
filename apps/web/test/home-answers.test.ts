import { expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import type { HomeDevSnapshot } from '@adea-ai/dev-view/home-sources'
import {
  leadApprovalClosed,
  leadApprovalErrorMessage,
} from '@adea-ai/workspace-ui/lead-approval-decision'
import { createHomeAnswers, createOpenedAt, harnessAnswerFailed } from '../src/lib/home-answers'
import { homeData, type HomeAgentMemoryProposal } from '../src/lib/home-data'
import type { HomeLeadApproval } from '../src/lib/home-lead'

const approval: HomeLeadApproval = {
  channelId: 'c1',
  channelTitle: 'Chat c1',
  dispatchId: 'd1',
  messageId: 'm1',
  approvalId: 'a1',
  prompt: 'Push?',
  effectDigest: `sha256:${'a'.repeat(64)}`,
}
const fact = (id: string): HomeAgentMemoryProposal => ({
  agentId: 'ag1',
  agentName: 'Octy',
  entry: { id, text: `Fact ${id}`, revision: 1 },
})
const session: HomeDevSnapshot = {
  attention: [
    {
      id: 'harness-approval:run1:q1',
      who: 'Claude Code',
      title: 'Claude Code wants to run npm test',
      runtimeSessionId: 's1',
      approval: { harnessRunId: 'run1', generation: 1, requestId: 'q1', effectDigest: 'sha256:x' },
    },
  ],
  targets: new Map(),
}

function setup() {
  const answers = createRoot(() => createHomeAnswers())
  const ids = (sources: Parameters<typeof homeData>[0]) => {
    flush()
    return homeData({ ...sources, answered: answers.answered() }).approvals?.map(({ id }) => id)
  }
  const failed: unknown[] = []
  const onFailed = (error: unknown) => void failed.push(error)
  return { answers, ids, failed, onFailed }
}

test('a read that began before the answer does not bring the item back', async () => {
  const { answers, ids, onFailed } = setup()
  const answer = Promise.resolve()
  answers.send('harness-approval:run1:q1', answer, onFailed)
  expect(ids({ dev: session })).toEqual([])
  await answer
  await Promise.resolve()
  // The host took the answer; Home's slower read lands with the sessions as they were.
  expect(ids({ dev: session })).toEqual([])
})

test('a failed answer lists its item once, also when a read found it again meanwhile', async () => {
  const { answers, ids, failed, onFailed } = setup()
  const { promise, reject } = Promise.withResolvers<void>()
  answers.send('lead:d1:a1', promise, onFailed)
  expect(ids({ lead: [approval] })).toEqual([])
  reject(new Error('dropped'))
  await promise.catch(() => undefined)
  await Promise.resolve()
  expect(ids({ lead: [approval] })).toEqual(['lead:d1:a1'])
  expect(failed).toHaveLength(1)
})

test('a failed answer does not bring back another item answered meanwhile', async () => {
  const { answers, ids, onFailed } = setup()
  const first = Promise.withResolvers<void>()
  answers.send('agent-memory:ag1:m1:1', first.promise, onFailed)
  answers.send('agent-memory:ag1:m2:1', Promise.resolve(), onFailed)
  first.reject(new Error('dropped'))
  await first.promise.catch(() => undefined)
  await Promise.resolve()
  expect(ids({ agentMemories: [fact('m1'), fact('m2')] })).toEqual(['agent-memory:ag1:m1:1'])
})

test('an approval refused as already decided stays gone; one that was not taken comes back', async () => {
  const { answers, ids } = setup()
  const refuse = async (code: string) => {
    const answer = Promise.reject(Object.assign(new Error(code), { code }))
    const toasts: string[] = []
    answers.send('lead:d1:a1', answer, (error) => {
      toasts.push(leadApprovalErrorMessage(error))
      return leadApprovalClosed(error) ? 'over' : undefined
    })
    await answer.catch(() => undefined)
    await Promise.resolve()
    expect(toasts).toHaveLength(1)
    return ids({ lead: [approval] })
  }
  expect(await refuse('MACHINE_NOT_CONNECTED')).toEqual(['lead:d1:a1'])
  expect(await refuse('PI_APPROVAL_NOT_PENDING')).toEqual([])
})

test('an answer an agent never got keeps its item and says so; a request that ended leaves', async () => {
  const { answers, ids } = setup()
  const refuse = async (error: Error) => {
    const answer = Promise.reject(error)
    const toasts: string[] = []
    answers.send('harness-approval:run1:q1', answer, (failure) =>
      harnessAnswerFailed(failure, (message) => toasts.push(message))
    )
    await answer.catch(() => undefined)
    await Promise.resolve()
    return { toasts, listed: ids({ dev: session }) }
  }
  expect(await refuse(new Error('The runtime is unavailable.'))).toEqual({
    toasts: ['Your answer could not be sent. Try again.'],
    listed: ['harness-approval:run1:q1'],
  })
  expect(await refuse(Object.assign(new Error('expired'), { code: 'already_completed' }))).toEqual({
    toasts: ['This request is no longer waiting.'],
    listed: [],
  })
})

test('opening Home or the notifications reads again; closing or moving within one does not', () => {
  let clock = 0
  const [app, setApp] = createSignal('home')
  const [task, setTask] = createSignal('')
  const [sheet, setSheet] = createSignal(false)
  const openedAt = createRoot(() =>
    createOpenedAt(
      () => (task(), app() === 'home'),
      sheet,
      () => ++clock
    )
  )
  const read = () => (flush(), openedAt())
  const home = read()
  setTask('t1')
  expect(read()).toBe(home)
  setApp('agent')
  expect(read()).toBe(home)
  setSheet(true)
  const bell = read()
  expect(bell).toBeGreaterThan(home)
  setSheet(false)
  expect(read()).toBe(bell)
  setApp('home')
  expect(read()).toBeGreaterThan(bell)
})
