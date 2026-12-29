import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { deleteAutomation } = await import('../../src/automation-delete-dialog')
const { AutomationsPane } = await import('../../src/automations-pane')
const model = await import('../../src/automations-model')
const { canonicalJson } = await import('../../src/marketplace-catalog')
type Automation = import('../../src/platform').Automation
type Run = import('../../src/platform').AutomationRun
type Service = import('../../src/platform').AutomationsService

let dispose: (() => void) | undefined
afterEach(() => {
  clearRecordedToasts()
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const DIGEST = `sha256:${'a'.repeat(64)}`
const automation = (overrides: Partial<Automation> = {}): Automation => ({
  automationId: 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
  version: 2,
  specDigest: DIGEST,
  updatedAt: '2026-12-15T10:00:00Z',
  spec: {
    name: 'Morning triage',
    inputs: [],
    steps: [
      { id: 'triage', title: 'Triage', kind: 'agent', prompt: 'Sort issues', maxAttempts: 1 },
    ],
    schedule: { cron: '0 9 * * 1-5', timeZone: 'Europe/London', overlap: 'skip' },
    maxConcurrentRuns: 1,
  },
  ...overrides,
})
const run = (overrides: Partial<Run> = {}): Run => ({
  runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
  automationId: 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
  version: 2,
  trigger: 'manual',
  state: 'running',
  createdAt: '2026-12-15T10:05:00Z',
  updatedAt: '2026-12-15T10:05:00Z',
  ...overrides,
})

function service(overrides: Partial<Service> = {}, calls: string[] = []): Service {
  return {
    available: async () => true,
    list: async () => [automation()],
    save: async (_workspace, spec, existing) => {
      calls.push(`save:${existing?.automationId ?? 'new'}:${existing?.expectedVersion ?? ''}`)
      return automation({
        automationId: existing?.automationId ?? 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CE',
        version: (existing?.expectedVersion ?? 0) + 1,
        spec,
      })
    },
    approve: async (_workspace, automationId, version, grant) => {
      calls.push(`approve:${automationId}:${version}:${grant}`)
      return automation(
        grant === 'unattended'
          ? { approval: { version, specDigest: DIGEST, approvedAt: '2026-12-15T10:01:00Z' } }
          : {}
      )
    },
    run: async (_workspace, automationId, version, inputs) => {
      calls.push(`run:${automationId}:${version}:${JSON.stringify(inputs)}`)
      return run()
    },
    runs: async () => [run()],
    cancel: async (_workspace, runId) => {
      calls.push(`cancel:${runId}`)
      return run({ state: 'cancelled' })
    },
    pause: async (_workspace, runId) => {
      calls.push(`pause:${runId}`)
      return run({ paused: { at: '2026-12-15T10:06:00Z' } })
    },
    resume: async (_workspace, runId) => {
      calls.push(`resume:${runId}`)
      return run()
    },
    decide: async (_workspace, runId, stepId, decision) => {
      calls.push(`decide:${runId}:${stepId}:${decision}`)
      return run({ state: decision === 'approve' ? 'succeeded' : 'failed' })
    },
    enableWebhook: async (_workspace, automationId) => {
      calls.push(`webhook:on:${automationId}`)
      return {
        automation: automation({ webhook: { configuredAt: '2026-12-15T10:02:00Z' } }),
        // A fake built by concatenation, never a real-looking secret in a fixture.
        secret: `${'q'.repeat(43)}-${calls.length}`,
        endpoint: {
          url: 'http://127.0.0.1:3210/v1/user-workflows/webhooks/deliver',
          workspaceId: 'wsp_01JABCDEF0123456789ABCDEFG',
          signatureHeader: 'x-user-workflow-signature',
        },
      }
    },
    disableWebhook: async (_workspace, automationId) => {
      calls.push(`webhook:off:${automationId}`)
      return automation()
    },
    webhookEndpoint: async () => ({
      url: 'http://127.0.0.1:3210/v1/user-workflows/webhooks/deliver',
      workspaceId: 'wsp_01JABCDEF0123456789ABCDEFG',
      signatureHeader: 'x-user-workflow-signature',
    }),
    stepWorker: async () => ({ enabled: false }),
    setStepWorker: async (_workspace, worktreeId) => {
      calls.push(`worker:${worktreeId}`)
      return worktreeId ? { enabled: true, worktreeId } : { enabled: false }
    },
    checkouts: async () => [{ worktreeId: 'wt_1', label: 'adea' }],
    ...overrides,
  }
}

/** A computer whose step worker runs agent steps in a checkout. */
const READY_WORKER = {
  stepWorker: async () => ({ enabled: true, worktreeId: 'wt_1' }),
} as const

/** Answers Run now's payer gate (the dialog sits outside the pane): Confirm payer, then Start. */
const inBody = (text: string) =>
  [...document.body.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text)!

async function confirmPayer() {
  inBody('Confirm payer').click()
  await settle()
  inBody('Start').click()
  await settle()
}

function mount(automationsService: Service, workspace: () => string = () => WORKSPACE) {
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => <AutomationsPane service={automationsService} workspaceId={workspace()} />,
    container
  )
  const button = (text: string, scope: ParentNode = container) =>
    [...scope.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text)!
  const type = (selector: string, value: string) => {
    const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!
    field.value = value
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }
  return { container, button, type }
}

test('the section stays hidden while the host does not serve automations', async () => {
  let listed = false
  const { container } = mount(
    service({
      available: async () => false,
      list: async () => {
        listed = true
        return []
      },
    })
  )
  await settle()
  expect(container.textContent).toBe('')
  expect(listed).toBe(false)
})

test('approve the schedule, run now, see history and cancel a running run', async () => {
  const calls: string[] = []
  const { container, button } = mount(service(READY_WORKER, calls))
  await settle()
  const row = container.querySelector('[data-slot="automation-row"]')!
  expect(row.textContent).toContain('Morning triage')
  expect(row.textContent).toContain('Needs approval')

  button('Approve schedule').click()
  await settle()
  expect(calls).toEqual(['approve:uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD:2:unattended'])
  expect(container.textContent).toContain('Approved')
  expect(button('Revoke approval')).toBeDefined()

  button('Run now').click()
  await settle()
  await confirmPayer()
  expect(calls.at(-1)).toBe('run:uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD:2:{}')
  const history = container.querySelector('[data-slot="automation-run"]')!
  expect(history.textContent).toContain('Running')
  button('Cancel run').click()
  await settle()
  expect(calls.at(-1)).toBe('cancel:uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD')
  expect(container.querySelector('[data-slot="automation-run"]')!.textContent).toContain(
    'Cancelled'
  )
})

test('an automation with inputs asks for them before it runs', async () => {
  const calls: string[] = []
  const withInputs = automation({
    spec: {
      ...automation().spec,
      schedule: undefined,
      inputs: [
        { name: 'branch', type: 'string', required: true },
        { name: 'retries', type: 'number', required: false },
      ],
    } as Automation['spec'],
  })
  const { container, button, type } = mount(
    service({ ...READY_WORKER, list: async () => [withInputs] }, calls)
  )
  await settle()
  expect(container.textContent).toContain('Run by hand')
  button('Run now').click()
  await settle()
  button('Run').click()
  container
    .querySelector('form[aria-label="Run Morning triage"]')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  expect(recordedTitles()).toContain('branch is required.')
  type('input[aria-label="branch"]', 'main')
  type('input[aria-label="retries"]', '2')
  await settle()
  container
    .querySelector('form[aria-label="Run Morning triage"]')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  await confirmPayer()
  expect(calls.at(-1)).toBe('run:uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD:2:{"branch":"main","retries":2}')
})

test('a new automation is checked before it saves; an edit saves the next version', async () => {
  const calls: string[] = []
  const { container, button, type } = mount(service({}, calls))
  await settle()
  button('New automation').click()
  await settle()
  const submit = () =>
    container
      .querySelector('form[aria-label="New automation"]')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  submit()
  await settle()
  expect(calls).toEqual([])
  expect(container.textContent).toContain('Give the automation a name.')
  expect(container.textContent).toContain('Say what the agent should do.')

  type('input[aria-label="Automation name"]', 'Release notes')
  type('input[aria-label="Step 1 title"]', 'Draft notes')
  type('textarea[aria-label="Step 1 prompt"]', 'Write the release notes')
  await settle()
  // The field keeps its place while typing: still one step, holding what was typed.
  expect(container.querySelectorAll('[data-slot="automation-step"]').length).toBe(1)
  submit()
  await settle()
  expect(calls).toEqual(['save:new:'])
  expect(container.textContent).toContain('Release notes')

  ;[...container.querySelectorAll('[data-slot="automation-row"]')]
    .find((row) => row.textContent?.includes('Morning triage'))!
    .querySelectorAll('button')
    .forEach((entry) => entry.textContent?.trim() === 'Edit' && entry.click())
  await settle()
  container
    .querySelector('form[aria-label="Edit automation"]')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  expect(calls.at(-1)).toBe('save:uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD:2')
})

test('an agent step declares output fields in the editor', async () => {
  let saved: Automation['spec'] | undefined
  const { container, button, type } = mount(
    service({
      save: async (_workspace, spec) => {
        saved = spec
        return automation({ spec })
      },
    })
  )
  await settle()
  button('New automation').click()
  await settle()
  type('input[aria-label="Automation name"]', 'Triage')
  type('input[aria-label="Step 1 title"]', 'Sort issues')
  type('textarea[aria-label="Step 1 prompt"]', 'Sort the open issues')
  button('Add output field').click()
  await settle()
  type('input[aria-label="Step 1 output 1 name"]', 'summary')
  await settle()
  expect(container.textContent).toContain('{{steps.sort-issues.<name>}}')
  container
    .querySelector('form[aria-label="New automation"]')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  expect(saved?.steps[0]?.output).toEqual({
    fields: [{ name: 'summary', type: 'string', required: true }],
  })
})

test('a refusal is toasted as a sentence, never the host text', async () => {
  const { button } = mount(
    service({
      ...READY_WORKER,
      run: async () => {
        throw new Error('USER_WORKFLOW_CONCURRENCY_LIMIT')
      },
    })
  )
  await settle()
  button('Run now').click()
  await settle()
  await confirmPayer()
  expect(recordedTitles()).toContain(
    'This automation is already running as often as it may at once.'
  )
})

test('draft checks mirror the host rules', () => {
  const draft = model.emptyDraft('Europe/London')
  draft.name = 'Nightly'
  draft.steps = [
    { ...model.newStep(), title: 'Check builds', prompt: 'Check', maxAttempts: 2 },
    { ...model.newStep(), title: 'Check builds', kind: 'approval', maxAttempts: 3 },
  ]
  expect(model.draftProblems(draft)).toEqual([])
  const spec = model.specFromDraft(draft)
  expect(spec.steps.map((step) => step.id)).toEqual(['check-builds', 'check-builds-2'])
  expect(spec.steps[1]).toEqual({
    id: 'check-builds-2',
    title: 'Check builds',
    kind: 'approval',
    maxAttempts: 1,
  })
  expect(spec.schedule).toBeUndefined()

  draft.scheduled = true
  draft.cron = '0 25 * * *'
  draft.timeZone = 'Mars/Olympus'
  draft.inputs = [
    { name: 'Bad name', type: 'string', required: true },
    { name: 'ok', type: 'number', required: false },
    { name: 'ok', type: 'number', required: false },
  ]
  expect(model.draftProblems(draft).map((problem) => problem.field)).toEqual([
    'inputs.0.name',
    'inputs.2.name',
    'schedule.cron',
    'schedule.timeZone',
    'schedule',
  ])
  expect(model.isCronExpression('*/15 9-17 * * 1-5')).toBe(true)
  expect(model.isCronExpression('0 9 * *')).toBe(false)
  expect(model.isCronExpression('*/0 * * * *')).toBe(false)
})

test('typed outputs, approval deadlines and reasons save and load back (control-plane#216)', () => {
  const draft = model.emptyDraft('Europe/London')
  draft.name = 'Triage and ship'
  draft.steps = [
    {
      ...model.newStep(),
      title: 'Triage',
      prompt: 'Triage the open issues.',
      outputs: [
        { name: 'title', type: 'string', required: true },
        { name: 'count', type: 'number', required: false },
      ],
    },
    {
      ...model.newStep(),
      title: 'Sign off',
      kind: 'approval',
      timeoutMinutes: '60',
      onTimeout: 'reject',
      reasonRequired: true,
    },
    { ...model.newStep(), title: 'Ship', prompt: 'Fix "{{steps.triage.title}}".' },
  ]
  expect(model.draftProblems(draft)).toEqual([])
  const spec = model.specFromDraft(draft)
  expect(spec.steps[0]!.output).toEqual({
    fields: [
      { name: 'title', type: 'string', required: true },
      { name: 'count', type: 'number', required: false },
    ],
  })
  expect(spec.steps[1]).toEqual({
    id: 'sign-off',
    title: 'Sign off',
    kind: 'approval',
    maxAttempts: 1,
    timeout: { afterMinutes: 60, onTimeout: 'reject' },
    reasonRequiredOn: ['reject'],
  })
  expect(spec.steps[2]!.output).toBeUndefined()
  // Loading the saved spec and saving again keeps every new field.
  expect(model.specFromDraft(model.draftFromSpec(spec, 'Europe/London'))).toEqual(spec)

  draft.steps[0]!.outputs = [
    { name: 'Bad', type: 'string', required: true },
    { name: 'title', type: 'string', required: true },
    { name: 'title', type: 'number', required: true },
  ]
  draft.steps[1]!.timeoutMinutes = '0'
  draft.steps[2]!.prompt = 'Use {{steps.triage.count}} and {{steps.ship.title}}.'
  expect(model.draftProblems(draft).map((problem) => problem.field)).toEqual([
    'steps.0.outputs.0.name',
    'steps.0.outputs.2.name',
    'steps.1.timeout',
    'steps.2.prompt',
  ])
  expect(model.failureText('STEP_TIMED_OUT', 'approval')).toBe('No one decided in time')
  expect(model.failureText('STEP_TIMED_OUT', 'agent')).toBe('The agent ran out of time')
  expect(model.failureText('STEP_PROMPT_NOT_SENT')).toBe('The step may not have reached the agent')
  expect(model.failureText('STEP_OUTPUT_INVALID')).toBe(
    "The agent's output does not match the step"
  )
})

test('history shows a step’s output, and a reject that needs a reason waits for one', async () => {
  const calls: string[] = []
  const typed = automation({
    spec: {
      ...automation().spec,
      steps: [
        {
          id: 'triage',
          title: 'Triage',
          kind: 'agent',
          prompt: 'Sort issues',
          maxAttempts: 1,
          output: {
            fields: [
              { name: 'title', type: 'string', required: true },
              { name: 'urgent', type: 'boolean', required: true },
            ],
          },
        },
        {
          id: 'ship',
          title: 'Ship it',
          kind: 'approval',
          maxAttempts: 1,
          reasonRequiredOn: ['reject'],
        },
      ],
    },
  })
  const { container, button, type } = mount(
    service(
      {
        list: async () => [typed],
        runs: async () => [
          run({
            steps: [
              {
                stepId: 'triage',
                kind: 'agent',
                state: 'succeeded',
                attempts: 1,
                output: { urgent: true, title: 'Login bug' },
              },
              { stepId: 'ship', kind: 'approval', state: 'waiting', attempts: 0 },
            ],
          }),
        ],
        decide: async (_workspace, runId, stepId, decision, note) => {
          calls.push(`decide:${stepId}:${decision}:${note}`)
          return run({ state: 'failed' })
        },
      },
      calls
    )
  )
  await settle()
  button('History').click()
  await settle()
  const steps = [...container.querySelectorAll('[data-slot="automation-step-run"]')]
  expect(steps[0]!.textContent).toContain('title: Login bug')
  expect(steps[0]!.textContent).toContain('urgent: yes')
  expect(steps[0]!.textContent!.indexOf('title:')).toBeLessThan(
    steps[0]!.textContent!.indexOf('urgent:')
  )
  expect(button('Reject', steps[1]!).disabled).toBe(true)
  type('input[aria-label="Reason for Ship it"]', 'Tests are red')
  await settle()
  expect(button('Reject', steps[1]!).disabled).toBe(false)
  button('Reject', steps[1]!).click()
  await settle()
  expect(calls).toEqual(['decide:ship:reject:Tests are red'])
})

test('a reason being typed stays while the run is read again', async () => {
  const twoApprovals = automation({
    spec: {
      ...automation().spec,
      steps: [
        { id: 'ship', title: 'Ship it', kind: 'approval', maxAttempts: 1 },
        { id: 'tell', title: 'Tell everyone', kind: 'approval', maxAttempts: 1 },
      ],
    },
  })
  let shipped = false
  const reading = () =>
    run({
      steps: [
        {
          stepId: 'ship',
          kind: 'approval',
          state: shipped ? 'succeeded' : 'waiting',
          attempts: 0,
        },
        { stepId: 'tell', kind: 'approval', state: shipped ? 'waiting' : 'pending', attempts: 0 },
      ],
    })
  const ticks: (() => void)[] = []
  const setIntervalBefore = globalThis.setInterval
  globalThis.setInterval = ((tick: () => void) => {
    ticks.push(tick)
    return ticks.length
  }) as unknown as typeof setInterval
  try {
    const { container, button, type } = mount(
      service({ list: async () => [twoApprovals], runs: async () => [reading()] })
    )
    await settle()
    button('History').click()
    await settle()
    const field = (title: string) =>
      container.querySelector<HTMLInputElement>(`input[aria-label="Reason for ${title}"]`)
    const typing = field('Ship it')!
    typing.focus()
    type('input[aria-label="Reason for Ship it"]', 'Tests are')
    await settle()
    for (const tick of ticks) tick()
    await settle()
    expect(field('Ship it')!.value).toBe('Tests are')
    expect(document.activeElement === typing).toBe(true)
    // The next approval of the same run asks for a reason of its own.
    shipped = true
    for (const tick of ticks) tick()
    await settle()
    expect(field('Ship it')).toBeNull()
    expect(field('Tell everyone')!.value).toBe('')
  } finally {
    globalThis.setInterval = setIntervalBefore
  }
})

test('an approval that no one decided in time says so', async () => {
  const approval = automation({
    spec: {
      ...automation().spec,
      steps: [{ id: 'ship', title: 'Ship it', kind: 'approval', maxAttempts: 1 }],
    },
  })
  const { container, button } = mount(
    service({
      list: async () => [approval],
      runs: async () => [
        run({
          state: 'failed',
          failure: { stepId: 'ship', code: 'STEP_TIMED_OUT' },
          steps: [
            {
              stepId: 'ship',
              kind: 'approval',
              state: 'failed',
              attempts: 0,
              failureCode: 'STEP_TIMED_OUT',
            },
          ],
        }),
      ],
    })
  )
  await settle()
  button('History').click()
  await settle()
  const entry = container.querySelector('[data-slot="automation-run"]')!
  expect(entry.textContent).toContain('Ship it: No one decided in time')
  expect(entry.textContent).not.toContain('ran out of time')
})

test('only the exact approved version may run on its schedule', () => {
  expect(
    model.automationTrust(
      automation({ spec: { ...automation().spec, schedule: undefined } as Automation['spec'] })
    )
  ).toBe('manual')
  expect(model.automationTrust(automation())).toBe('needs-approval')
  expect(
    model.automationTrust(
      automation({
        approval: { version: 1, specDigest: DIGEST, approvedAt: '2026-12-15T10:00:00Z' },
      })
    )
  ).toBe('needs-approval')
  expect(
    model.automationTrust(
      automation({
        approval: { version: 2, specDigest: DIGEST, approvedAt: '2026-12-15T10:00:00Z' },
      })
    )
  ).toBe('approved')
})

test('history shows each step’s evidence, and a waiting approval is decided here', async () => {
  const calls: string[] = []
  const twoSteps = automation({
    spec: {
      ...automation().spec,
      steps: [
        { id: 'triage', title: 'Triage', kind: 'agent', prompt: 'Sort issues', maxAttempts: 2 },
        { id: 'ship', title: 'Ship it', kind: 'approval', maxAttempts: 1 },
      ],
    },
  })
  const { container, button } = mount(
    service(
      {
        list: async () => [twoSteps],
        runs: async () => [
          run({
            steps: [
              {
                stepId: 'triage',
                kind: 'agent',
                state: 'succeeded',
                attempts: 2,
                finishedAt: '2026-12-15T10:20:00Z',
                summary: 'The agent finished its turn in a Dev session on this computer.',
                outputReference: 'dev-session:ses_1',
              },
              { stepId: 'ship', kind: 'approval', state: 'waiting', attempts: 0 },
            ],
          }),
        ],
      },
      calls
    )
  )
  await settle()
  button('History').click()
  await settle()
  const steps = [...container.querySelectorAll('[data-slot="automation-step-run"]')]
  expect(steps.map((step) => step.getAttribute('data-step-id'))).toEqual(['triage', 'ship'])
  expect(steps[0]!.textContent).toContain('Done')
  expect(steps[0]!.textContent).toContain('attempt 2')
  expect(steps[0]!.textContent).toContain('Automation · Triage')
  expect(steps[1]!.textContent).toContain('Waiting for your decision')
  button('Approve', steps[1]!).click()
  await settle()
  expect(calls).toEqual(['decide:uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD:ship:approve'])
})

test('a running run pauses and resumes', async () => {
  const calls: string[] = []
  const { container, button } = mount(service({}, calls))
  await settle()
  button('History').click()
  await settle()
  button('Pause').click()
  await settle()
  expect(container.querySelector('[data-slot="automation-run"]')!.textContent).toContain('Paused')
  button('Resume').click()
  await settle()
  expect(calls).toEqual([
    'pause:uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
    'resume:uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
  ])
})

test('a webhook secret is shown once when set or rotated, and gone after Done', async () => {
  const calls: string[] = []
  const { container, button } = mount(
    service(
      { list: async () => [automation({ spec: { ...automation().spec, schedule: undefined } })] },
      calls
    )
  )
  await settle()
  button('Set up webhook').click()
  await settle()
  const panel = () => container.querySelector('[data-slot="automation-webhook-setup"]')
  const secret = () =>
    [...(panel()?.querySelectorAll('input') ?? [])]
      .map((input) => input.value)
      .find((value) => value.startsWith('qqq'))
  const first = secret()
  expect(first).toBeDefined()
  expect(panel()!.textContent).toContain('It is not shown again.')
  // The example is whole, so its block never says it is still being written.
  expect(panel()!.textContent).not.toContain('Generating')
  expect(container.textContent).toContain('Webhook')
  // A webhook runs only an approved version, so the automation asks for approval.
  expect(container.textContent).toContain('Needs approval')
  button('Done', panel()!).click()
  await settle()
  expect(panel()).toBeNull()
  expect(container.innerHTML).not.toContain(first!)
  button('Rotate secret').click()
  await settle()
  expect(secret()).toBeDefined()
  expect(secret()).not.toBe(first)
  button('Turn off webhook').click()
  await settle()
  expect(panel()).toBeNull()
  expect(calls).toEqual([
    'webhook:on:uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
    'webhook:on:uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
    'webhook:off:uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
  ])
})

test('agent steps run in the checkout picked for this computer', async () => {
  const calls: string[] = []
  const { container } = mount(service({}, calls))
  await settle()
  const select = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Checkout for agent steps"]'
  )!
  expect([...select.options].map((option) => option.textContent)).toEqual([
    'Not on this computer',
    'adea',
  ])
  select.value = 'wt_1'
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(calls).toEqual(['worker:wt_1'])
  expect(select.value).toBe('wt_1')
})

test('a precheck and a late-run limit save and load back, and are checked (adea#400 phase B)', () => {
  const draft = model.emptyDraft('Europe/London')
  draft.name = 'Nightly with a precheck'
  draft.scheduled = true
  draft.expireAfterMinutes = '30'
  draft.steps = [
    {
      ...model.newStep(),
      title: 'Anything new',
      prompt: 'Is there anything new to triage?',
      outputs: [
        { name: 'proceed', type: 'boolean', required: true },
        { name: 'maybe', type: 'boolean', required: false },
      ],
      continueIf: 'proceed',
    },
    { ...model.newStep(), title: 'Triage', prompt: 'Triage it.' },
  ]
  expect(model.precheckFields(draft.steps[0]!)).toEqual(['proceed'])
  expect(model.draftProblems(draft)).toEqual([])
  const spec = model.specFromDraft(draft)
  expect(spec.steps[0]!.continueIf).toBe('proceed')
  expect(spec.steps[1]!.continueIf).toBeUndefined()
  expect(spec.schedule?.expireAfterMinutes).toBe(30)
  expect(model.specFromDraft(model.draftFromSpec(spec, 'Europe/London'))).toEqual(spec)

  draft.steps[0]!.continueIf = 'maybe'
  draft.expireAfterMinutes = '20000'
  expect(model.draftProblems(draft).map((problem) => problem.field)).toEqual([
    'steps.0.continueIf',
    'schedule.expireAfterMinutes',
  ])
})

test('a saved precheck that can no longer be used stays visible in the editor', async () => {
  const saved = automation()
  saved.spec.steps[0] = { ...saved.spec.steps[0]!, continueIf: 'gone' }
  const { container } = mount(service({ list: async () => [saved] }))
  await settle()
  container
    .querySelectorAll('button')
    .forEach((entry) => entry.textContent?.trim() === 'Edit' && entry.click())
  await settle()
  const select = container.querySelector<HTMLSelectElement>('select[aria-label="Step 1 precheck"]')!
  expect(select.selectedOptions[0]?.textContent).toBe('Pick again: gone can’t be used')
})

test('history says why a run was skipped and how many due times it stands for', async () => {
  const { container, button } = mount(
    service({
      runs: async () => [
        run({
          trigger: 'schedule',
          state: 'skipped',
          skipReason: 'overlap',
          coalesced: 2,
          scheduledFor: '2026-12-15T12:00:00Z',
        }),
        run({
          runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CE',
          trigger: 'schedule',
          state: 'running',
          coalesced: 3,
          steps: [
            {
              stepId: 'triage',
              kind: 'agent',
              state: 'waiting',
              attempts: 1,
              releases: 1,
            },
          ],
        }),
      ],
    })
  )
  await settle()
  button('History').click()
  await settle()
  const entries = [...container.querySelectorAll('[data-slot="automation-run"]')]
  expect(entries[0]!.textContent).toContain('Skipped')
  expect(entries[0]!.textContent).toContain(
    'Skipped: the previous run was still going (3 due times)'
  )
  expect(entries[1]!.textContent).toContain('Caught up on 4 missed due times')
  expect(entries[1]!.textContent).toContain('restarted once after the app quit')
  expect(model.failureText('STEP_WORKER_STOPPED')).toBe('The app quit while the step ran')
  expect(model.automationErrorMessage(new Error('USER_WORKFLOW_WEBHOOK_RATE_LIMITED'))).toContain(
    'Too many webhook deliveries'
  )
})

test('refusal codes from hosts and shells before the rename read like the renamed ones', () => {
  for (const [legacy, renamed] of [
    ['USER_WORKFLOW_NOT_FOUND', 'AUTOMATION_NOT_FOUND'],
    ['user_workflows_outdated', 'automations_outdated'],
    ['user_workflows_unsupported', 'automations_unsupported'],
  ] as const) {
    expect(model.automationErrorMessage(new Error(legacy))).toBe(
      model.automationErrorMessage(new Error(renamed))
    )
    expect(model.automationErrorMessage(new Error(renamed))).not.toBe(
      'That did not finish. Try again.'
    )
  }
  expect(model.automationErrorMessage(new Error('user_workflows_unsupported'))).toBe(
    'The agent host on this computer does not support automations yet.'
  )
})

test('the webhook example still names the field the host reads', () => {
  const example = JSON.parse(model.webhookExample('uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD', WORKSPACE))
  expect(example.workflowId).toBe('uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD')
  expect(example.workspaceId).toBe(WORKSPACE)
})

test('the webhook example is the exact text the host checks the signature against', () => {
  // The host signs the body again as sorted keys with no spaces: any other text is refused.
  const example = model.webhookExample('uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD', WORKSPACE)
  expect(example).toBe(canonicalJson(JSON.parse(example)))
})

test('history says when the workspace budget stopped a run, and a refused resume is toasted', async () => {
  const calls: string[] = []
  const { container, button } = mount(
    service(
      {
        runs: async () => [
          run({
            trigger: 'schedule',
            state: 'failed',
            failure: { code: 'WORKSPACE_BUDGET_EXHAUSTED' },
            coalesced: 2,
            scheduledFor: '2026-12-15T12:00:00Z',
          }),
          run({
            runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CE',
            paused: { at: '2026-12-15T10:06:00Z', budget: true },
            steps: [{ stepId: 'triage', kind: 'agent', state: 'waiting', attempts: 0 }],
          }),
        ],
        resume: async (_workspace, runId) => {
          calls.push(`resume:${runId}`)
          throw new Error('USER_WORKFLOW_BUDGET_EXHAUSTED')
        },
      },
      calls
    )
  )
  await settle()
  button('History').click()
  await settle()
  const entries = [...container.querySelectorAll('[data-slot="automation-run"]')]
  expect(entries[0]!.textContent).toContain("Not started: the workspace's spend budget was used up")
  expect(entries[0]!.textContent).toContain('3 due times were not started')
  expect(entries[1]!.textContent).toContain('Paused')
  expect(entries[1]!.textContent).toContain("Paused: the workspace's spend budget is used up.")
  button('Resume', entries[1]!).click()
  await settle()
  expect(calls).toEqual(['resume:uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CE'])
  expect(recordedTitles()).toContain(
    "The workspace's spend budget is used up, so no agent step can start."
  )
  // A person's own pause has no budget line.
  expect(model.runSkipDetail(run({ paused: { at: '2026-12-15T10:06:00Z' } }))).toBe('')
})

test('names, prompts and evidence render as text, never as markup (secrets canary)', async () => {
  const markup = '<img src=x onerror="globalThis.adeaAutomationCanary=1">'
  const { container, button } = mount(
    service({
      list: async () => [
        automation({
          spec: {
            ...automation().spec,
            name: `Triage ${markup}`,
            steps: [{ id: 'triage', title: markup, kind: 'agent', prompt: markup, maxAttempts: 1 }],
          },
        }),
      ],
      runs: async () => [
        run({
          failure: { code: markup, stepId: 'triage' },
          steps: [
            {
              stepId: 'triage',
              kind: 'agent',
              state: 'failed',
              attempts: 1,
              summary: markup,
              failureCode: 'STEP_FAILED',
            },
          ],
        }),
      ],
    })
  )
  await settle()
  button('History').click()
  await settle()
  expect(container.querySelector('img')).toBeNull()
  expect(container.textContent).toContain(markup)
  expect((globalThis as { adeaAutomationCanary?: number }).adeaAutomationCanary).toBeUndefined()
})

test('Run now with agent steps and no checkout starts nothing, and a toast says how (Dec 21 walk)', async () => {
  const calls: string[] = []
  const { button } = mount(service({}, calls))
  await settle()
  button('Run now').click()
  await settle()
  expect(calls.some((call) => call.startsWith('run:'))).toBe(false)
  expect(recordedTitles()).toContain(
    'Nothing ran. Agent steps need a checkout on this computer. Pick one in Settings › Machines › Octy › Automations.'
  )
})

test('a refused save ties each problem to its field and goes to the first one', async () => {
  const { container, button } = mount(service())
  await settle()
  button('New automation').click()
  await settle()
  container
    .querySelector('form[aria-label="New automation"]')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  const field = (name: string) => container.querySelector(`[aria-label="${name}"]`)!
  const problem = (name: string) =>
    document.getElementById(field(name).getAttribute('aria-describedby') ?? '')?.textContent
  expect(field('Automation name').getAttribute('aria-invalid')).toBe('true')
  expect(problem('Automation name')).toBe('Give the automation a name.')
  expect(problem('Step 1 title')).toBe('Give the step a title.')
  expect(problem('Step 1 prompt')).toBe('Say what the agent should do.')
  expect(document.activeElement).toBe(field('Automation name'))
})

test('removing a step or an input keeps the keyboard in the editor', async () => {
  const { container, button } = mount(service())
  await settle()
  button('New automation').click()
  await settle()
  const named = (name: string) =>
    container.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!
  button('Add step').click()
  await settle()
  named('Remove step 2').focus()
  named('Remove step 2').click()
  await settle()
  expect(document.activeElement).toBe(named('Step 1 title'))
  button('Add input').click()
  await settle()
  named('Remove input 1').focus()
  named('Remove input 1').click()
  await settle()
  expect(document.activeElement).toBe(button('Add input'))
  button('Add output field').click()
  await settle()
  named('Remove step 1 output 1').focus()
  named('Remove step 1 output 1').click()
  await settle()
  expect(document.activeElement).toBe(button('Add output field'))
})

test('the keyboard stays on an automation while it is changed, edited and saved', async () => {
  const { container, button } = mount(service())
  await settle()
  const row = container.querySelector('[data-slot="automation-row"]')!
  const history = button('History')
  history.focus()
  button('Approve schedule').click()
  await settle()
  expect(button('Revoke approval')).toBeDefined()
  // The same row, not a new one drawn from the answer.
  expect(container.querySelector('[data-slot="automation-row"]')).toBe(row)
  expect(document.activeElement).toBe(history)
  button('Edit').focus()
  button('Edit').click()
  await settle()
  button('Cancel').focus()
  button('Cancel').click()
  await settle()
  expect(document.activeElement).toBe(button('Edit'))
})

test('a run read again keeps its row, the typed reason and the keyboard', async () => {
  const { container, button, type } = mount(
    service({
      runs: async () => [
        run({ steps: [{ stepId: 'ok', kind: 'approval', state: 'waiting', attempts: 1 }] }),
      ],
      pause: async () =>
        run({
          paused: { at: '2026-12-15T10:06:00Z' },
          steps: [{ stepId: 'ok', kind: 'approval', state: 'waiting', attempts: 1 }],
        }),
    })
  )
  await settle()
  button('History').click()
  await settle()
  const reason = container.querySelector<HTMLInputElement>('input[aria-label="Reason for ok"]')!
  type('input[aria-label="Reason for ok"]', 'Not today')
  reason.focus()
  button('Pause').click()
  await settle()
  expect(button('Resume')).toBeDefined()
  expect(container.querySelector('input[aria-label="Reason for ok"]')).toBe(reason)
  expect(reason.value).toBe('Not today')
  expect(document.activeElement).toBe(reason)
})

test('each automation’s buttons are named with the automation', async () => {
  const { container } = mount(service())
  await settle()
  const names = [...container.querySelectorAll('[data-slot="automation-row"] button')].map(
    (entry) => entry.getAttribute('aria-label')
  )
  expect(names).toEqual([
    'Run now: Morning triage',
    'Approve schedule: Morning triage',
    'Set up webhook: Morning triage',
    'Edit Morning triage',
    'History: Morning triage',
  ])
})

test('Delete asks first, then removes the automation at the version shown (adea#529)', async () => {
  const calls: string[] = []
  const { container, button } = mount(
    service({
      remove: async (_workspace, automationId, version) => {
        calls.push(`remove:${automationId}:${version}`)
      },
    })
  )
  await settle()
  button('Delete').click()
  await settle()
  expect(document.body.textContent).toContain(`Delete ${automation().spec.name}?`)
  inBody('Cancel').click()
  await settle()
  expect(calls).toEqual([])
  button('Delete').click()
  await settle()
  inBody('Delete automation').click()
  await settle()
  expect(calls).toEqual([`remove:${automation().automationId}:2`])
  expect(container.querySelector('[data-automation-id]')).toBeNull()
  expect(container.textContent).toContain('No automations yet')
})

test('a delete confirmation from a previous workspace cannot delete in the next workspace', async () => {
  const calls: string[] = []
  const [workspace, setWorkspace] = createSignal(WORKSPACE)
  const { button } = mount(
    service({
      remove: async (id) => {
        calls.push(id)
      },
    }),
    workspace
  )
  await settle()
  button('Delete').click()
  await settle()
  setWorkspace('1b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e')
  await settle()
  // If the still-visible confirmation is answered, it must never retarget.
  ;[...document.body.querySelectorAll('button')]
    .find((entry) => entry.textContent?.trim() === 'Delete automation')
    ?.click()
  await settle()
  expect(calls).toEqual([])
})

test('a missing delete capability is a refusal, never a locally reported deletion', async () => {
  await expect(deleteAutomation(service(), WORKSPACE, automation())).rejects.toThrow(
    'automations_outdated'
  )
})

test('a built-in delete is refused even if the service method exists', async () => {
  const calls: string[] = []
  await expect(
    deleteAutomation(
      service({
        remove: async (id) => {
          calls.push(id)
        },
      }),
      WORKSPACE,
      automation({ builtIn: true })
    )
  ).rejects.toThrow('AUTOMATION_BUILT_IN')
  expect(calls).toEqual([])
})

test('a refused delete says why and reads the list again; one already gone just goes', async () => {
  let refusal = 'AUTOMATION_RUNS_ACTIVE'
  let reads = 0
  const { container, button } = mount(
    service({
      list: async () => {
        reads += 1
        return [automation()]
      },
      remove: async () => {
        throw new Error(refusal)
      },
    })
  )
  await settle()
  const confirm = async () => {
    button('Delete').click()
    await settle()
    inBody('Delete automation').click()
    await settle()
  }
  await confirm()
  expect(reads).toBe(2)
  expect(container.querySelector('[data-automation-id]')).not.toBeNull()
  expect(model.automationErrorMessage(new Error(refusal))).toBe(
    'It is still running. Cancel the run or let it finish, then delete it.'
  )
  refusal = 'AUTOMATION_NOT_FOUND'
  await confirm()
  expect(container.querySelector('[data-automation-id]')).toBeNull()
})

test('a built-in automation, and a shell that cannot delete, show no Delete', async () => {
  const builtIn = mount(
    service({ list: async () => [automation({ builtIn: true })], remove: async () => {} })
  )
  await settle()
  expect(builtIn.button('Edit')).toBeDefined()
  expect(builtIn.button('Delete')).toBeUndefined()
  dispose?.()
  const older = mount(service())
  await settle()
  expect(older.button('Delete')).toBeUndefined()
})

test('a list that could not be read says so and can be read again', async () => {
  let broken = true
  const container = document.createElement('div')
  document.body.append(container)
  const failing = service({
    list: async () => {
      if (broken) throw new Error('offline')
      return [automation()]
    },
  })
  dispose = render(() => <AutomationsPane service={failing} workspaceId={WORKSPACE} />, container)
  await settle()
  expect(container.textContent).toContain('Your automations could not be loaded.')
  expect(container.textContent).not.toContain('No automations yet.')
  broken = false
  ;[...container.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === 'Try again')!
    .click()
  await settle()
  expect(container.textContent).toContain('Morning triage')
})
