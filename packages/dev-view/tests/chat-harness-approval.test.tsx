// A structured harness asking permission for a tool: Dev chat offers Approve and Deny on the
// request exactly when its host says this surface can answer it (`dev.harness.approval-answer`)
// and the model can send the answer; the request settles from the host's own outcome event.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ChatView } = await import('../src/chat/chat-view')
const { transcriptWindow } = await import('../src/chat/model/transcript')

afterAll(() => GlobalRegistrator.unregister())

const identity = { runtimeSessionId: 'session-a', generation: 3 }
const digest = `sha256:${'b'.repeat(64)}`

const event = (seq: number, kind: string, payload: Record<string, unknown>): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-a',
    generation: 3,
    seq: String(seq),
    occurredAt: '2026-12-03T00:00:00Z',
    receivedAt: '2026-12-03T00:00:00Z',
    source: 'host',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind,
    harnessRunId: 'run-a',
    payload,
  }) as unknown as RuntimeEvent

const request = (eligibility: Record<string, unknown>) =>
  event(1, 'approval.requested', {
    schemaVersion: 1,
    requestId: 'acp:c:1:permission:n:4',
    prompt: 'Run npm test',
    eligibility,
    ...(eligibility['eligible'] ? { effectDigest: digest } : {}),
  })
const answerable = request({ eligible: true, command: 'dev.harness.approval-answer' })

const conversation = (events: readonly RuntimeEvent[]) => ({
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'Run the tests',
  status: 'active',
  archived: false,
  projection: 'structured',
  generation: 3,
  version: 3,
  activeHarnessRunId: 'run-a',
  draft: '',
  draftBlocks: [],
  events,
  retention: { maxEvents: 1_000, complete: true },
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function mount(events: readonly RuntimeEvent[], withAnswer = true) {
  const answers: Array<{ eventId: string; decision: string }> = []
  const replies: unknown[] = []
  let release: (() => void) | undefined
  const model = {
    openTranscript: async () => ({
      state: () => transcriptWindow(events, { ...identity, fromSequence: '1', limit: 1_000 }),
      subscribe: () => () => {},
      deliveredThrough: () => undefined,
      loadOlder: async () => {},
      hasOlder: () => false,
      close: () => {},
    }),
    send: async () => {},
    cancel: async () => {
      throw new Error('not used')
    },
    runState: async () => 'awaiting_approval',
    ...(withAnswer
      ? {
          answerQuestion: async (question: RuntimeEvent, given: unknown) => {
            replies.push({ eventId: question.eventId, given })
          },
          answerApproval: (approval: RuntimeEvent, decision: string) => {
            answers.push({ eventId: approval.eventId, decision })
            return new Promise<void>((resolve) => {
              release = resolve
            })
          },
        }
      : {}),
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <ChatView conversation={conversation(events) as never} model={model as never} />,
    host
  )
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === label
    ) as HTMLButtonElement | undefined
  /** The card's buttons stay focusable and say they are unavailable with aria-disabled. */
  const inactive = (label: string) => {
    const found = button(label)
    return !found || found.disabled || found.getAttribute('aria-disabled') === 'true'
  }
  return {
    host,
    answers,
    replies,
    release: () => release?.(),
    button,
    inactive,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

test('an answerable harness request offers Approve and Deny, and sends the decision', async () => {
  const view = mount([answerable])
  try {
    await flush()
    await flush()
    expect(view.host.textContent).toContain('Run npm test')
    expect(view.inactive('Approve')).toBe(false)
    expect(view.inactive('Deny')).toBe(false)
    view.button('Approve')!.click()
    await flush()
    expect(view.answers).toEqual([{ eventId: 'event-1', decision: 'approved' }])
    // While the answer is in flight both buttons wait, each keeping its label.
    expect(view.inactive('Approve')).toBe(true)
    expect(view.inactive('Deny')).toBe(true)
    expect(view.button('Approve')).toBeDefined()
    view.release()
  } finally {
    view.dispose()
  }
})

test('a request the host did not mark answerable, or with no model to answer, stays read-only', async () => {
  for (const view of [
    mount([request({ eligible: false, reason: 'response_unavailable' })]),
    mount([answerable], false),
  ]) {
    try {
      await flush()
      await flush()
      expect(view.inactive('Approve')).toBe(true)
      expect(view.inactive('Deny')).toBe(true)
      view.button('Approve')?.click()
      await flush()
      expect(view.answers).toEqual([])
    } finally {
      view.dispose()
    }
  }
})

test('a waiting request is announced, since its card sits in a message still marked busy', async () => {
  const view = mount([answerable])
  try {
    const spoken = () =>
      [...view.host.querySelectorAll('[role="status"], [aria-live="polite"]')].some(
        (region) => region.textContent?.trim() === 'Approval needed: Run npm test'
      )
    for (let turn = 0; turn < 50 && !spoken(); turn += 1) await flush()
    expect(view.button('Approve')!.closest('[aria-busy="true"]')).not.toBeNull()
    expect(spoken()).toBe(true)
  } finally {
    view.dispose()
  }
})

test('the host outcome settles the request with no buttons left', async () => {
  const view = mount([
    answerable,
    event(2, 'approval.resolved', {
      schemaVersion: 1,
      requestId: 'acp:c:1:permission:n:4',
      requestEventId: 'event-1',
      decision: 'denied',
      decidedAt: '2026-12-03T00:01:00Z',
    }),
  ])
  try {
    await flush()
    await flush()
    expect(view.button('Approve')).toBeUndefined()
    expect(view.host.textContent).toContain('Denied')
  } finally {
    view.dispose()
  }
})

test('an accepted answer leaves no second one to give while the outcome is on its way', async () => {
  const view = mount([answerable])
  try {
    await flush()
    await flush()
    view.button('Approve')!.click()
    await flush()
    view.release()
    await flush()
    await flush()
    expect(view.inactive('Deny')).toBe(true)
    expect(view.host.textContent).toContain('Answer sent. Waiting for the agent.')
    view.button('Deny')?.click()
    await flush()
    expect(view.answers).toEqual([{ eventId: 'event-1', decision: 'approved' }])
  } finally {
    view.dispose()
  }
})

test('a harness question is answered with a choice, or with words of one\u2019s own', async () => {
  const question = event(1, 'question.requested', {
    schemaVersion: 1,
    requestId: 'acp:c:1:claude:q',
    eligibility: { eligible: true, command: 'dev.harness.question-answer' },
    questions: [
      {
        id: 'q0',
        kind: 'choice',
        prompt: 'Which target?',
        required: true,
        multiple: false,
        allowText: true,
        options: [
          { id: 'o0', label: 'Staging' },
          { id: 'o1', label: 'Production' },
        ],
      },
    ],
  })
  for (const own of [false, true]) {
    const view = mount([question])
    try {
      await flush()
      await flush()
      expect(view.host.textContent).toContain('Which target?')
      expect(view.inactive('Submit answer')).toBe(true)
      ;(view.host.querySelectorAll('[role="radio"]')[1] as HTMLElement).click()
      await flush()
      if (own) {
        const box = view.host.querySelector(
          '[data-slot="questionnaire"] textarea'
        ) as HTMLTextAreaElement
        box.value = 'My laptop'
        box.dispatchEvent(new Event('input', { bubbles: true }))
        await flush()
      }
      view.button('Submit answer')!.click()
      await flush()
      expect(view.replies).toEqual([
        {
          eventId: 'event-1',
          given: [
            own ? { questionId: 'q0', text: 'My laptop' } : { questionId: 'q0', optionIds: ['o1'] },
          ],
        },
      ])
    } finally {
      view.dispose()
    }
  }
})
