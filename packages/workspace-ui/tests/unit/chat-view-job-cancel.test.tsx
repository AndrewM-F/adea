// ChatView forwards an optional, host-supplied job-cancel handler to the handoff
// controls (#1173). It is a passthrough: the handoff model still decides per job
// whether a cancel is available, an absent handler offers no job control, and the
// lead and session stops stay separate. Durable job cancel itself waits on
// control-plane#935; nothing here maps a job onto a harness run.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ChatView } = await import('@adea-ai/dev-view/chat')
const { deriveDirectSessionHandoff } = await import('@adea-ai/dev-view/chat/model')

type Input = Parameters<typeof deriveDirectSessionHandoff>[0]
type Props = Parameters<typeof ChatView>[0]

const SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const INTENT = '00000000-0000-4000-8000-0000000000a1'
const ATTEMPT = 'attempt_11111111111111111111111111111111'
const TASK = '00000000-0000-4000-8000-0000000000f1'

const observation = {
  source: 'runtime_authenticated' as const,
  sessionId: 'session-1',
  taskId: TASK,
  generation: 3,
  intentId: INTENT,
  attemptId: ATTEMPT,
}

function handoffInput(overrides: Partial<Input> = {}): Input {
  return {
    session: {
      id: 'session-1',
      scope: SCOPE,
      projectId: 'project-1',
      repoId: 'repo-1',
      worktreeId: 'worktree-1',
      lifecycle: 'active',
      archived: false,
      projection: 'structured',
      generation: 3,
      version: 7,
      activeHarnessRunId: 'run-1',
    },
    mode: 'coordination_handoff',
    leadTurn: {
      intentId: INTENT,
      agentId: '00000000-0000-4000-8000-0000000000b2',
      dispatchId: 'dispatch_22222222222222222222222222222222',
      attemptId: ATTEMPT,
      state: 'running',
      canCancel: true,
      handoffTarget: { runtimeSessionId: 'session-1', taskId: TASK, observedGeneration: 3 },
      executionRuntimeSessionId: 'session-1',
      targetObservation: observation,
    },
    leadAgent: {
      id: '00000000-0000-4000-8000-0000000000b2',
      isWorkspaceLead: true,
      lifecycleState: 'active',
    },
    leadMismatch: false,
    connected: true,
    generationCurrent: true,
    scopeAuthorized: true,
    hasUnsentDraft: false,
    awaitingApproval: false,
    childJobs: [
      {
        jobId: 'job-1',
        label: 'Index the repository',
        state: 'running',
        descendantCount: 2,
        observation,
      },
    ],
    jobCancelWired: true,
    ...overrides,
  } as Input
}

const conversation: Props['conversation'] = {
  runtimeSessionId: 'session-1',
  scope: { ...SCOPE },
  projectId: 'project-1',
  repoId: 'repo-1',
  worktreeId: 'worktree-1',
  title: 'Session',
  status: 'active',
  archived: false,
  projection: 'structured',
  generation: 3,
  version: 7,
  activeHarnessRunId: 'run-1',
  taskId: TASK,
  draft: '',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 1_000, oldestSequence: '0', newestSequence: '0', complete: true },
} as Props['conversation']

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function mount(overrides: Partial<Input>, handlers: Partial<Props>): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const handoffView = deriveDirectSessionHandoff(handoffInput(overrides))
  disposers.push(
    render(
      () => (
        <ChatView
          conversation={conversation}
          autoAttach={false}
          handoffView={handoffView}
          {...handlers}
        />
      ),
      container
    )
  )
  return container
}

function button(container: HTMLElement, name: string): HTMLButtonElement | null {
  return (
    [...container.querySelectorAll('button')].find(
      (candidate) => candidate.getAttribute('aria-label') === name || candidate.textContent === name
    ) ?? null
  )
}

describe('ChatView job cancel passthrough', () => {
  test('forwards the host handler: the clicked job is cancelled and no stop runs', () => {
    const cancelled: string[] = []
    const stopped: string[] = []
    const container = mount(
      {},
      {
        onJobCancel: (jobId: string) => void cancelled.push(jobId),
        onLeadStop: () => void stopped.push('lead'),
        onSessionStop: () => void stopped.push('session'),
      }
    )
    const cancel = button(container, 'Cancel job: Index the repository')
    expect(cancel).not.toBeNull()
    expect(cancel?.disabled).toBe(false)
    cancel?.click()
    expect(cancelled).toEqual(['job-1'])
    expect(stopped).toEqual([])
  })

  test('without a handler no job control is offered, even when the model wires the path', () => {
    const container = mount({}, { onLeadStop: () => undefined })
    expect(button(container, 'Cancel job: Index the repository')).toBeNull()
    expect(container.textContent).toContain('Index the repository')
  })

  test('stopping the lead through ChatView never cancels a job', () => {
    const cancelled: string[] = []
    let leadStops = 0
    const container = mount(
      {},
      {
        onJobCancel: (jobId: string) => void cancelled.push(jobId),
        onLeadStop: () => void (leadStops += 1),
      }
    )
    button(container, 'Stop lead')?.click()
    expect(cancelled).toEqual([])
    expect(leadStops).toBe(1)
  })

  test('a handler does not enable a job the model does not authorize', () => {
    for (const overrides of [{ jobCancelWired: false }, { connected: false }]) {
      const cancelled: string[] = []
      const container = mount(overrides, {
        onJobCancel: (jobId: string) => void cancelled.push(jobId),
      })
      const cancel = button(container, 'Cancel job: Index the repository')
      if (cancel) expect(cancel.disabled).toBe(true)
      cancel?.click()
      expect(cancelled).toEqual([])
      for (const dispose of disposers.splice(0)) dispose()
      document.body.innerHTML = ''
    }
  })
})
