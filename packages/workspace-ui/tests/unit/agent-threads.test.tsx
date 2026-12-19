import { afterAll, afterEach, expect, test } from 'bun:test'
import { clearRecordedToasts, recordedTitles } from './toast-recorder'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AgentThreads } = await import('../../src/agent-threads')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const lead = () => document.querySelector('[aria-label="Lead thread"]')
const text = () => document.body.textContent ?? ''
const workTabs = () => [...document.querySelectorAll('[aria-label="Agent work"] [role="tab"]')]
const shows = (copy: string) => until(() => text().includes(copy), `"${copy}"`)
const turn = (intentId: string, state: string, runtimeSessionId?: string) =>
  ({ intentId, state, runtimeSessionId }) as never

test('the newest turn leads and earlier turns follow, each opening its session in Dev', async () => {
  const asked: unknown[] = []
  const opened: string[] = []
  const client = {
    getChannelLeadTurns: async (...args: unknown[]) => {
      asked.push(args)
      return {
        leadTurns: [
          turn('i3', 'completed', 's3'),
          turn('i2', 'failed', 's2'),
          turn('i1', 'cancelled'),
        ],
      }
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={client as never}
        workspaceId="w"
        channelId="c"
        onOpenSession={(id) => opened.push(id)}
        onClose={() => undefined}
      />
    ),
    root
  )
  await until(
    () => document.querySelector('[aria-label="Earlier threads"] li') !== null,
    'the turns'
  )
  expect(asked).toEqual([['w', 'c', { limit: 20 }]])
  expect(lead()!.textContent).toContain('completed')
  const earlier = document.querySelector('[aria-label="Earlier threads"]')!
  expect([...earlier.querySelectorAll('li')].map((row) => row.textContent)).toEqual([
    'Turn 2failedOpen in Dev',
    'Turn 1cancelled',
  ])
  earlier.querySelector('button')!.click()
  expect(opened).toEqual(['s2'])
})

test("a group conversation's turns and their child jobs show as its threads", async () => {
  // A group's lead turns are served to its granted readers (#1825) through the same channel read
  // as a 1:1 conversation, so the panel asks with the group's id and draws each child job under
  // the newest turn.
  const asked: unknown[] = []
  const client = {
    getChannelLeadTurns: async (...args: unknown[]) => {
      asked.push(['turns', ...args])
      return {
        leadTurns: [
          { intentId: 'g2', state: 'completed', dispatchId: 'd2', messageId: 'm2' },
          turn('g1', 'completed'),
        ],
      }
    },
    getLeadTurnChildren: async (...args: unknown[]) => {
      asked.push(['children', ...args])
      return {
        childObservations: {
          availability: 'available',
          children: [
            {
              delegationId: 'dlg_1',
              role: 'researcher',
              state: 'running',
              awaitingInput: false,
              stopRequested: false,
              revision: 1,
            },
          ],
          totalChildren: 1,
          complete: true,
        },
      }
    },
    leadTurnEvents: () => undefined,
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={client as never}
        workspaceId="w"
        channelId="group-1"
        onClose={() => undefined}
      />
    ),
    root
  )
  await until(
    () => document.querySelectorAll('[aria-label="Agents in this turn"] [role="tab"]').length === 2,
    "the child job's tab"
  )
  expect(asked).toEqual([
    ['turns', 'w', 'group-1', { limit: 20 }],
    ['children', 'w', 'g2', { limit: 50 }],
  ])
  // Each child job is its own thread: a tab beside Octy's.
  expect(
    [...document.querySelectorAll('[aria-label="Agents in this turn"] [role="tab"]')].map(
      (tab) => tab.textContent
    )
  ).toEqual(['OOcty', 'Rresearcher'])
  expect(
    [...document.querySelectorAll('[aria-label="Earlier threads"] li')].map(
      (row) => row.textContent
    )
  ).toEqual(['Turn 1completed'])
})

test('approval requests sit above the threads', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={{ getChannelLeadTurns: async () => ({ leadTurns: [] }) } as never}
        workspaceId="w"
        channelId="c"
        approvals={{
          requests: [{ id: 'r', kind: 'device', name: 'Pixel 9', code: 'ABCD' }],
          onApprove: async () => undefined,
          onDeny: async () => undefined,
        }}
        onClose={() => undefined}
      />
    ),
    root
  )
  await shows('No threads yet.')
  const body = document.querySelector('[data-threads-body]')!
  expect(body.firstElementChild?.getAttribute('aria-label')).toBe('Requests')
  expect(body.textContent).toContain('No threads yet.')
})

test('a read without the turn list says threads are unavailable instead of failing', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={{ getChannelLeadTurns: async () => ({}) } as never}
        workspaceId="w"
        channelId="c"
        onClose={() => undefined}
      />
    ),
    root
  )
  await shows('Threads could not be read right now.')
})

test('a dispatched lead turn reads its progress from its machine by dispatch and message', async () => {
  const reads: unknown[] = []
  const client = {
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'i1', state: 'completed', dispatchId: 'd1', messageId: 'm1' }],
    }),
    getLeadTurnChildren: async () => ({ children: [] }),
    leadTurnEvents: (workspaceId: string, request: unknown) => {
      reads.push([workspaceId, request])
      return {
        events: async (afterSeq: number) => {
          reads.push(afterSeq)
          return { events: [], nextSeq: 0, complete: true }
        },
      }
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={client as never}
        workspaceId="w"
        channelId="c"
        onClose={() => undefined}
      />
    ),
    root
  )
  await until(() => reads.includes(0), 'the progress read')
  expect(reads).toContainEqual(['w', { dispatchId: 'd1', messageId: 'm1' }])
  expect(reads).toContain(0)
})

test('without an approved machine a dispatched turn says its progress is unavailable', async () => {
  const client = {
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'i1', state: 'completed', dispatchId: 'd1', messageId: 'm1' }],
    }),
    getLeadTurnChildren: async () => ({ children: [] }),
    leadTurnEvents: () => undefined,
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={client as never}
        workspaceId="w"
        channelId="c"
        onClose={() => undefined}
      />
    ),
    root
  )
  await until(
    () => lead()?.textContent?.includes("Live progress isn't available for this turn.") === true,
    'the unavailable progress'
  )
})

const { MachineNotConnectedError } = await import('@adea-ai/api-client')
const { LeadQuestionAnswerError } = await import('@adea-ai/api-client/relay-lead')

const REQUEST = 'pi-question:0123456789abcdef0123456789abcdef'
const questionEvent = {
  schemaVersion: 1,
  eventId: 'lead-q',
  runtimeSessionId: 'pi-lead:d1',
  harnessRunId: 'd1',
  generation: 1,
  seq: '1',
  occurredAt: '2026-10-31T10:00:00.000Z',
  receivedAt: '2026-10-31T10:00:00.000Z',
  source: 'native',
  sourceEventId: 'pi-1',
  confidence: 'authoritative',
  classification: 'workspace_private',
  kind: 'question.requested',
  payload: {
    schemaVersion: 1,
    requestId: REQUEST,
    eligibility: { eligible: true, command: 'pi-durable.lead.question-answer' },
    questions: [{ id: 'branch', prompt: 'Which branch?', required: true, kind: 'text' }],
  },
}

async function mountQuestion(answerLeadQuestion: (...args: unknown[]) => Promise<unknown>) {
  const client = {
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'i1', state: 'running', dispatchId: 'd1', messageId: 'm1' }],
    }),
    getLeadTurnChildren: async () => ({ children: [] }),
    leadTurnEvents: () => ({
      events: async () => ({ events: [questionEvent], nextSeq: 1, complete: true }),
    }),
    answerLeadQuestion,
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={client as never}
        workspaceId="w"
        channelId="c"
        onClose={() => undefined}
      />
    ),
    root
  )
  await until(
    () => document.querySelector('[data-slot="questionnaire"] textarea') !== null,
    'the questionnaire'
  )
  const form = document.querySelector('[data-slot="questionnaire"]')!
  const field = form.querySelector('textarea')!
  field.value = 'main'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  const submit = [...form.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Submit answer')
  )!
  return { form, submit }
}

test("the lead's question is answered on its machine for the current turn", async () => {
  const calls: unknown[] = []
  const { form, submit } = await mountQuestion(async (...args) => {
    calls.push(args)
    return {}
  })
  submit.click()
  await until(() => calls.length === 1, 'the sent answer')
  expect(calls).toEqual([
    [
      'w',
      {
        dispatchId: 'd1',
        messageId: 'm1',
        requestId: REQUEST,
        answers: [{ questionId: 'branch', text: 'main' }],
        question: questionEvent.payload,
      },
    ],
  ])
  expect(form.querySelector('[role="alert"]')).toBeNull()
})

for (const [label, error, words] of [
  [
    'not pending',
    new LeadQuestionAnswerError('PI_QUESTION_NOT_PENDING', 409),
    'This question was already answered or closed.',
  ],
  [
    'deadline expired',
    new LeadQuestionAnswerError('PI_LEAD_DEADLINE_EXPIRED', 409),
    'This turn ran out of time before it could take your answer.',
  ],
  [
    'conflict',
    new LeadQuestionAnswerError('PI_LEAD_COMMAND_CONFLICT', 409),
    'This question already has a different answer.',
  ],
  [
    'invalid',
    new LeadQuestionAnswerError('PI_QUESTION_ANSWER_INVALID', 0),
    'Check your answer and try again.',
  ],
  ['no machine', new MachineNotConnectedError(), 'Connect one of your machines to answer.'],
  ['anything else', new Error('socket closed'), 'Your answer could not be sent. Try again.'],
] as const) {
  test(`a refused answer (${label}) says what happened in plain words`, async () => {
    const { form, submit } = await mountQuestion(async () => {
      throw error
    })
    clearRecordedToasts()
    submit.click()
    // The refusal is a toast over the view, not a line pushing the form down.
    await until(() => recordedTitles().includes(words), 'the refusal')
    expect(form.querySelector('[role="alert"]')).toBeNull()
  })
}

test('the answer is sent once while it is sending', async () => {
  let calls = 0
  const { submit } = await mountQuestion(() => {
    calls += 1
    return new Promise(() => undefined)
  })
  submit.click()
  submit.click()
  await until(() => submit.disabled, 'the form closed while sending')
  submit.click()
  await promisesSettled()
  expect(submit.disabled).toBe(true)
  expect(calls).toBe(1)
})

test('Threads holds no machine controls; the composer and Machines settings own them', async () => {
  const { publishMachineSelection } = await import('../../src/machine-selection')
  const desk = {
    runtimeNodeId: 'n1',
    deviceId: `rnr_${'1'.repeat(26)}`,
    name: 'Desk',
    manager: true,
    state: 'online',
    lastSeenAt: null,
  } as const
  publishMachineSelection('w-machines', {
    machines: [
      desk,
      {
        ...desk,
        runtimeNodeId: 'n2',
        deviceId: `rnr_${'2'.repeat(26)}`,
        name: 'Laptop',
        manager: false,
      },
    ],
    choice: { machine: desk, reason: 'last_used' } as never,
  })
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={{ getChannelLeadTurns: async () => ({ leadTurns: [] }) } as never}
        workspaceId="w-machines"
        channelId="c"
        approvals={{
          requests: [{ id: 'm', kind: 'member', name: 'Ana', code: 'WXYZ' }],
          onApprove: async () => undefined,
          onDeny: async () => undefined,
        }}
        onClose={() => undefined}
      />
    ),
    root
  )
  await shows('No threads yet.')
  expect(document.querySelector('[aria-label="Machine"]')).toBeNull()
  expect(document.querySelector('[aria-label="Machine that runs Octy"]')).toBeNull()
  expect(document.querySelector('[data-machine-picker]')).toBeNull()
  // Member requests stay in Threads.
  expect(document.querySelector('[aria-label="Requests"]')).not.toBeNull()
})

const digest = `sha256:${'a'.repeat(64)}`
const approvalClient = (answered: unknown[]) =>
  ({
    getChannelLeadTurns: async () => ({
      leadTurns: [
        {
          ...turn('i1', 'awaiting_input', 's1'),
          dispatchId: `dispatch_${'b'.repeat(32)}`,
          messageId: 'm1',
        },
      ],
    }),
    getLeadTurnChildren: async () => ({ children: [], nextCursor: null }),
    leadTurnEvents: () => ({
      events: async () => ({
        events: [
          {
            kind: 'approval.requested',
            seq: 1,
            payload: {
              requestId: 'ap1',
              prompt: 'Push the release tag',
              effectDigest: digest,
              eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
            },
          },
        ],
        nextSeq: 1,
        complete: true,
      }),
    }),
    answerLeadApproval: async (...args: unknown[]) => {
      answered.push(args)
      return { decision: 'approve' }
    },
  }) as never

test.each([
  ['the owner approves the lead turn’s pending effect from Threads', true],
  ['a member sees the pending effect without controls', false],
])('%s', async (_name, isOwner) => {
  const answered: unknown[] = []
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={approvalClient(answered)}
        workspaceId="w"
        channelId="c"
        isOwner={isOwner}
        onClose={() => undefined}
      />
    ),
    root
  )
  await until(
    () => document.querySelector('[aria-label="Waiting for approval"]') !== null,
    'the pending effect'
  )
  const waiting = document.querySelector('[aria-label="Waiting for approval"]')!
  expect(waiting.textContent).toContain('Push the release tag')
  const approve = waiting.querySelector<HTMLButtonElement>('button[aria-label^="Approve"]')
  if (!isOwner) {
    expect(approve).toBeNull()
    expect(waiting.textContent).toContain('Waiting for the workspace owner to approve or deny.')
    return
  }
  approve!.click()
  await until(() => answered.length === 1, 'the approval')
  expect(answered).toEqual([
    [
      'w',
      {
        dispatchId: `dispatch_${'b'.repeat(32)}`,
        approvalId: 'ap1',
        effectDigest: digest,
        decision: 'approve',
      },
    ],
  ])
})

const memoryProposal = (state: 'pending_approval' | 'reconciliation_required') =>
  ({
    record: {
      proposal: {
        contract_version: 'cortana.memory-proposal.v1',
        proposal_id: 'p1',
        mapping_ref: 'map_1',
        principal_ref: 'agent-a',
        project_ref: 'proj-a',
        idempotency_key: 'p1',
        content_type: 'semantic',
        title: 'Release host',
        content: 'The release deploy runs from the staging host.',
        provenance: {},
        acl: ['proj-a'],
        created_at: '2026-10-31T00:00:00Z',
        expires_at: '2026-11-02T00:00:00Z',
        proposal_digest: 'c'.repeat(64),
      },
      state: { state },
      updated_at: '2026-10-31T00:00:00Z',
    },
  }) as never

test.each([
  [true, 'Save memory: Release host'],
  [false, undefined],
] as const)(
  'Cortana memory proposals sit with the approvals while the add-on is active (owner %p)',
  async (isOwner, saveLabel) => {
    const decided: string[] = []
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(
      () => (
        <AgentThreads
          client={{ getChannelLeadTurns: async () => ({ leadTurns: [] }) } as never}
          workspaceId="w"
          channelId="c"
          isOwner={isOwner}
          approvals={{
            requests: [{ id: 'r', kind: 'machine', name: 'Pixel 9', code: 'ABCD' }],
            onApprove: async () => undefined,
            onDeny: async () => undefined,
          }}
          memoryProposals={{
            proposals: [memoryProposal('pending_approval')],
            onDecide: async (_view, decision) => {
              decided.push(decision)
            },
            onReconcile: async () => undefined,
          }}
          onClose={() => undefined}
        />
      ),
      root
    )
    await shows('No threads yet.')
    const body = document.querySelector('[data-threads-body]')!
    const sections = [...body.querySelectorAll(':scope > section')].map((section) =>
      section.getAttribute('aria-label')
    )
    expect(sections.slice(0, 2)).toEqual(['Requests', 'Memories to review'])
    const save = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Save memory: Release host"]'
    )
    if (saveLabel) {
      save!.click()
      await until(() => decided.length === 1, 'the saved memory')
      expect(decided).toEqual(['approved'])
    } else {
      expect(save).toBeNull()
      expect(body.textContent).toContain('Waiting for the workspace owner.')
      // The status speaks to the owner ("your approval"), so members never see it.
      expect(body.textContent).not.toContain('Waiting for your approval')
    }
  }
)

test('without the Cortana add-on there is no memory review', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={{ getChannelLeadTurns: async () => ({ leadTurns: [] }) } as never}
        workspaceId="w"
        channelId="c"
        isOwner
        onClose={() => undefined}
      />
    ),
    root
  )
  await shows('No threads yet.')
  expect(document.querySelector('[aria-label="Memories to review"]')).toBeNull()
})

test('a failed refresh keeps the last-known threads, says they may be stale, and recovers', async () => {
  let fail = false
  let reads = 0
  const client = {
    getChannelLeadTurns: async () => {
      reads += 1
      if (fail) throw new Error('offline')
      return { leadTurns: [turn('i2', 'completed', 's2'), turn('i1', 'failed')] }
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={client as never}
        workspaceId="w"
        channelId="c"
        onOpenSession={() => undefined}
        onClose={() => undefined}
      />
    ),
    root
  )
  await until(() => lead()?.textContent?.includes('completed') === true, 'the threads')
  fail = true
  window.dispatchEvent(new Event('online'))
  await shows('Reconnecting. These threads may be out of date.')
  expect(reads).toBe(2)
  // The list and its actions stay; the panel says it is reconnecting rather than erroring.
  expect(document.querySelector('[aria-label="Lead thread"]')?.textContent).toContain('completed')
  expect(document.querySelector('[aria-label="Earlier threads"]')).not.toBeNull()
  expect(document.body.textContent).toContain('Reconnecting. These threads may be out of date.')
  expect(document.body.textContent).not.toContain('Threads could not be read right now.')
  fail = false
  const retry = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!
  retry.click()
  await until(() => !text().includes('Reconnecting.'), 'the recovered list')
  expect(reads).toBe(3)
})

test('a stale list never carries over to another conversation', async () => {
  const [channel, setChannel] = (await import('solid-js')).createSignal('c1')
  let fail = false
  const client = {
    getChannelLeadTurns: async (_w: string, channelId: string) => {
      if (fail) throw new Error('offline')
      return { leadTurns: [turn(`${channelId}-i`, 'completed')] }
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={client as never}
        workspaceId="w"
        channelId={channel()}
        onClose={() => undefined}
      />
    ),
    root
  )
  await until(() => lead() !== null, 'the first conversation threads')
  fail = true
  setChannel('c2')
  await shows('Threads could not be read right now.')
  expect(lead()).toBeNull()
})

const mountAtWidth = (narrow: boolean) => {
  window.matchMedia = ((query: string) =>
    ({ matches: narrow && query === '(max-width: 48rem)' }) as MediaQueryList) as never
  let closed = 0
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={{ getChannelLeadTurns: async () => ({ leadTurns: [] }) } as never}
        workspaceId="w"
        channelId="c"
        onClose={() => (closed += 1)}
      />
    ),
    root
  )
  return () => closed
}

test('over a narrow conversation Threads takes focus and Escape closes it; docked it ignores Escape', async () => {
  const realMatchMedia = window.matchMedia
  try {
    const closedNarrow = mountAtWidth(true)
    await until(
      () => document.activeElement === document.querySelector('aside[aria-label="Threads"]'),
      'the focused panel'
    )
    const panel = document.querySelector<HTMLElement>('aside[aria-label="Threads"]')!
    expect(document.activeElement).toBe(panel)
    panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closedNarrow()).toBe(1)
    dispose?.()
    document.body.innerHTML = ''

    const closedWide = mountAtWidth(false)
    await shows('No threads yet.')
    const docked = document.querySelector<HTMLElement>('aside[aria-label="Threads"]')!
    expect(document.activeElement).not.toBe(docked)
    docked.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closedWide()).toBe(0)
  } finally {
    window.matchMedia = realMatchMedia
  }
})

test('a hidden view does not poll its threads, and reads them at once when shown', async () => {
  const { createSignal } = await import('solid-js')
  const { ViewActiveProvider } = await import('../../src/view-active')
  // The polls running now, by period.
  const polls = new Map<unknown, number>()
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = ((handler: () => void, ms?: number) => {
    const id = realSetInterval(handler, 1_000_000)
    polls.set(id, ms ?? 0)
    return id
  }) as typeof setInterval
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    polls.delete(id)
    realClearInterval(id)
  }) as typeof clearInterval
  const running = () => [...polls.values()]
  let reads = 0
  const client = {
    getChannelLeadTurns: async () => {
      reads += 1
      return { leadTurns: [] }
    },
  }
  const [active, setActive] = createSignal(true)
  const root = document.createElement('div')
  document.body.append(root)
  try {
    dispose = render(
      () => (
        <ViewActiveProvider value={active}>
          <AgentThreads
            client={client as never}
            workspaceId="w"
            channelId="c"
            onClose={() => undefined}
          />
        </ViewActiveProvider>
      ),
      root
    )
    await until(() => reads === 1 && running().length === 1, 'the first read and its poll')
    expect(running()).toEqual([30_000])
    setActive(false)
    await until(() => running().length === 0, 'the poll stopped')
    expect(reads).toBe(1)
    setActive(true)
    await until(() => reads === 2 && running().length === 1, 'the read on showing')
    expect(running()).toEqual([30_000])
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
})

// Feedback 2026-12-02: "I should be able to resize the thread sidebar just like any other."
test('Threads is resized on its inner edge and keeps the width', async () => {
  window.localStorage.setItem('adea:agent-threads-width', '360')
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={{ getChannelLeadTurns: async () => ({ leadTurns: [] }) } as never}
        workspaceId="w"
        channelId="c"
        onClose={() => undefined}
      />
    ),
    root
  )
  await promisesSettled()
  const separator = document.querySelector<HTMLElement>('[role="separator"]')
  expect(separator?.getAttribute('aria-label')).toBe('Resize Threads')
  expect(separator?.getAttribute('aria-valuenow')).toBe('360')
  const panel = document.querySelector<HTMLElement>('.workspace-threads')!
  expect(panel.style.getPropertyValue('--workspace-threads-width')).toBe('360px')
  window.localStorage.removeItem('adea:agent-threads-width')
})

test('with automations the header is Threads and Automations; Automations shows the agent’s own (adea#441)', async () => {
  const asked: string[] = []
  const service = {
    available: async (workspaceId: string) => {
      asked.push(`available:${workspaceId}`)
      return true
    },
    list: async () => [],
    runs: async () => [],
    stepWorker: async () => ({ enabled: false }),
    checkouts: async () => [],
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={{ getChannelLeadTurns: async () => ({ leadTurns: [] }) } as never}
        workspaceId="w"
        channelId="c"
        automations={{
          service: service as never,
          agent: { id: 'octy', name: 'Octy', ownsHostAutomations: true },
          header: <div data-pause-card="">Background work on</div>,
        }}
        onClose={() => undefined}
      />
    ),
    root
  )
  await until(() => workTabs().length === 2, 'the tabs')
  expect(workTabs().map((tab) => tab.textContent)).toEqual(['Threads', 'Automations'])
  expect(asked).toEqual([])
  ;(workTabs()[1] as HTMLElement).click()
  await until(() => document.querySelector('[data-agent-automations]') !== null, 'the panel')
  await shows('No automations yet.')
  expect(asked).toEqual(['available:w'])
  expect(document.querySelector('[data-pause-card]')).not.toBeNull()
  expect(document.querySelector<HTMLElement>('[data-threads-body]')!.hidden).toBe(true)
})

test('Results is the next tab; it reads only when opened and hides the threads (adea#447)', async () => {
  const asked: string[] = []
  const port = {
    listArtifactsPage: async (workspaceId: string) => {
      asked.push(`artifacts:${workspaceId}`)
      return { artifacts: [] }
    },
    listTasks: async (workspaceId: string) => {
      asked.push(`tasks:${workspaceId}`)
      return []
    },
    listProjects: async () => [],
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentThreads
        client={{ getChannelLeadTurns: async () => ({ leadTurns: [] }) } as never}
        workspaceId="w"
        channelId="c"
        automations={{
          service: {
            available: async () => true,
            list: async () => [],
            runs: async () => [],
            stepWorker: async () => ({ enabled: false }),
            checkouts: async () => [],
          } as never,
          agent: { id: 'octy', name: 'Octy', ownsHostAutomations: true },
        }}
        results={{ port: port as never, agent: { id: 'octy', name: 'Octy' } }}
        onClose={() => undefined}
      />
    ),
    root
  )
  await until(() => workTabs().length === 3, 'the tabs')
  expect(workTabs().map((tab) => tab.textContent)).toEqual(['Threads', 'Automations', 'Results'])
  expect(asked).toEqual([])
  ;(workTabs()[2] as HTMLElement).click()
  await until(() => document.querySelector('[data-agent-results]') !== null, 'the panel')
  await shows('Octy has no results yet.')
  expect(asked.toSorted()).toEqual(['artifacts:w', 'tasks:w'])
  expect(document.querySelector<HTMLElement>('[data-threads-body]')!.hidden).toBe(true)
})
