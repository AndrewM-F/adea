import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')

const { render } = await import('@solidjs/web')
const { UserWorkflowsPane } = await import('../../src/user-workflows-pane')
const model = await import('../../src/user-workflows-model')
type Workflow = import('../../src/platform').UserWorkflow
type Run = import('../../src/platform').UserWorkflowRun
type Service = import('../../src/platform').UserWorkflowsService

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
const workflow = (overrides: Partial<Workflow> = {}): Workflow => ({
  workflowId: 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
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
  workflowId: 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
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
    list: async () => [workflow()],
    save: async (_workspace, spec, existing) => {
      calls.push(`save:${existing?.workflowId ?? 'new'}:${existing?.expectedVersion ?? ''}`)
      return workflow({
        workflowId: existing?.workflowId ?? 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CE',
        version: (existing?.expectedVersion ?? 0) + 1,
        spec,
      })
    },
    approve: async (_workspace, workflowId, version, grant) => {
      calls.push(`approve:${workflowId}:${version}:${grant}`)
      return workflow(
        grant === 'unattended'
          ? { approval: { version, specDigest: DIGEST, approvedAt: '2026-12-15T10:01:00Z' } }
          : {}
      )
    },
    run: async (_workspace, workflowId, version, inputs) => {
      calls.push(`run:${workflowId}:${version}:${JSON.stringify(inputs)}`)
      return run()
    },
    runs: async () => [run()],
    cancel: async (_workspace, runId) => {
      calls.push(`cancel:${runId}`)
      return run({ state: 'cancelled' })
    },
    ...overrides,
  }
}

function mount(workflowsService: Service) {
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => <UserWorkflowsPane service={workflowsService} workspaceId={WORKSPACE} />,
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

test('the section stays hidden while the host does not serve workflows', async () => {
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
  const { container, button } = mount(service({}, calls))
  await settle()
  const row = container.querySelector('[data-slot="user-workflow-row"]')!
  expect(row.textContent).toContain('Morning triage')
  expect(row.textContent).toContain('Needs approval')

  button('Approve schedule').click()
  await settle()
  expect(calls).toEqual(['approve:uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD:2:unattended'])
  expect(container.textContent).toContain('Approved')
  expect(button('Revoke approval')).toBeDefined()

  button('Run now').click()
  await settle()
  expect(calls.at(-1)).toBe('run:uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD:2:{}')
  const history = container.querySelector('[data-slot="user-workflow-run"]')!
  expect(history.textContent).toContain('Running')
  button('Cancel run').click()
  await settle()
  expect(calls.at(-1)).toBe('cancel:uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD')
  expect(container.querySelector('[data-slot="user-workflow-run"]')!.textContent).toContain(
    'Cancelled'
  )
})

test('a workflow with inputs asks for them before it runs', async () => {
  const calls: string[] = []
  const withInputs = workflow({
    spec: {
      ...workflow().spec,
      schedule: undefined,
      inputs: [
        { name: 'branch', type: 'string', required: true },
        { name: 'retries', type: 'number', required: false },
      ],
    } as Workflow['spec'],
  })
  const { container, button, type } = mount(service({ list: async () => [withInputs] }, calls))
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
  expect(calls.at(-1)).toBe('run:uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD:2:{"branch":"main","retries":2}')
})

test('a new workflow is checked before it saves; an edit saves the next version', async () => {
  const calls: string[] = []
  const { container, button, type } = mount(service({}, calls))
  await settle()
  button('New workflow').click()
  await settle()
  const submit = () =>
    container
      .querySelector('form[aria-label="New workflow"]')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  submit()
  await settle()
  expect(calls).toEqual([])
  expect(container.textContent).toContain('Give the workflow a name.')
  expect(container.textContent).toContain('Say what the agent should do.')

  type('input[aria-label="Workflow name"]', 'Release notes')
  type('input[aria-label="Step 1 title"]', 'Draft notes')
  type('textarea[aria-label="Step 1 prompt"]', 'Write the release notes')
  await settle()
  // The field keeps its place while typing: still one step, holding what was typed.
  expect(container.querySelectorAll('[data-slot="user-workflow-step"]').length).toBe(1)
  submit()
  await settle()
  expect(calls).toEqual(['save:new:'])
  expect(container.textContent).toContain('Release notes')

  ;[...container.querySelectorAll('[data-slot="user-workflow-row"]')]
    .find((row) => row.textContent?.includes('Morning triage'))!
    .querySelectorAll('button')
    .forEach((entry) => entry.textContent?.trim() === 'Edit' && entry.click())
  await settle()
  container
    .querySelector('form[aria-label="Edit workflow"]')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  expect(calls.at(-1)).toBe('save:uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD:2')
})

test('a refusal is toasted as a sentence, never the host text', async () => {
  const { button } = mount(
    service({
      run: async () => {
        throw new Error('USER_WORKFLOW_CONCURRENCY_LIMIT')
      },
    })
  )
  await settle()
  button('Run now').click()
  await settle()
  expect(recordedTitles()).toContain('This workflow is already running as often as it may at once.')
})

test('draft checks mirror the host rules', () => {
  const draft = model.emptyDraft('Europe/London')
  draft.name = 'Nightly'
  draft.steps = [
    { id: '', title: 'Check builds', kind: 'agent', prompt: 'Check', maxAttempts: 2 },
    { id: '', title: 'Check builds', kind: 'approval', prompt: '', maxAttempts: 3 },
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

test('only the exact approved version may run on its schedule', () => {
  expect(
    model.workflowTrust(
      workflow({ spec: { ...workflow().spec, schedule: undefined } as Workflow['spec'] })
    )
  ).toBe('manual')
  expect(model.workflowTrust(workflow())).toBe('needs-approval')
  expect(
    model.workflowTrust(
      workflow({ approval: { version: 1, specDigest: DIGEST, approvedAt: '2026-12-15T10:00:00Z' } })
    )
  ).toBe('needs-approval')
  expect(
    model.workflowTrust(
      workflow({ approval: { version: 2, specDigest: DIGEST, approvedAt: '2026-12-15T10:00:00Z' } })
    )
  ).toBe('approved')
})
