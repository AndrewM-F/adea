import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts } = await import('./toast-recorder')
const { until } = await import('./until')

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { AgentAutomations } = await import('../../src/agent-automations')
const model = await import('../../src/agent-automations-model')
const { automationsAgentFor } = await import('../../src/agent-automations-agent')
type Automation = import('../../src/platform').Automation
type Run = import('../../src/platform').AutomationRun
type Service = import('../../src/platform').AutomationsService
type Agent = import('../../src/agent-automations-model').AutomationsAgent

let dispose: (() => void) | undefined
afterEach(() => {
  clearRecordedToasts()
  dispose?.()
  document.body.innerHTML = ''
  window.localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const OTHER_WORKSPACE = '1c6d2a8f-3e4b-4c7d-9e0f-1a2b3c4d5e6f'
const DIGEST = `sha256:${'a'.repeat(64)}`
const ID = 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD'
const OCTY: Agent = { id: 'agent-octy', name: 'Octy', ownsHostAutomations: true }
const SCOUT: Agent = { id: 'agent-scout', name: 'Scout', ownsHostAutomations: false }
const approved = { version: 2, specDigest: DIGEST, approvedAt: '2026-12-15T10:01:00Z' }

const automation = (overrides: Partial<Automation> = {}): Automation => ({
  automationId: ID,
  version: 2,
  specDigest: DIGEST,
  updatedAt: '2026-12-15T10:00:00Z',
  spec: {
    name: 'Weekly commitments',
    inputs: [],
    steps: [
      { id: 'list', title: 'List commitments', kind: 'agent', prompt: 'List', maxAttempts: 1 },
    ],
    schedule: { cron: '0 15 * * 5', timeZone: 'America/Puerto_Rico', overlap: 'skip' },
    maxConcurrentRuns: 1,
  },
  approval: approved,
  nextRunAt: '2026-12-25T19:00:00Z',
  ...overrides,
})
const run = (overrides: Partial<Run> = {}): Run => ({
  runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2C1',
  automationId: ID,
  version: 2,
  trigger: 'schedule',
  state: 'succeeded',
  createdAt: '2026-12-12T19:00:00Z',
  updatedAt: '2026-12-12T19:02:00Z',
  scheduledFor: '2026-12-12T19:00:00Z',
  finishedAt: '2026-12-12T19:02:00Z',
  ...overrides,
})

const refuse = async () => {
  throw new Error('not used')
}

function service(overrides: Partial<Service> = {}, calls: string[] = []): Service {
  return {
    available: async () => true,
    list: async () => [automation()],
    save: async (_workspace, spec, existing) => {
      calls.push(`save:${existing?.automationId ?? 'new'}`)
      return automation({
        automationId: existing?.automationId ?? 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CE',
        version: (existing?.expectedVersion ?? 0) + 1,
        spec,
        approval: undefined,
        nextRunAt: undefined,
      })
    },
    approve: async (_workspace, automationId, version, grant) => {
      calls.push(`approve:${automationId}:${version}:${grant}`)
      return automation({
        automationId,
        version,
        approval: grant === 'unattended' ? { ...approved, version } : undefined,
      })
    },
    run: async (_workspace, automationId, version) => {
      calls.push(`run:${automationId}:${version}`)
      return run({ trigger: 'manual', state: 'queued' })
    },
    runs: async () => [run()],
    cancel: refuse,
    pause: refuse,
    resume: refuse,
    decide: refuse,
    enableWebhook: refuse,
    disableWebhook: refuse,
    webhookEndpoint: refuse,
    stepWorker: async () => ({ enabled: true, worktreeId: 'wt_1' }),
    setStepWorker: refuse,
    checkouts: async () => [{ worktreeId: 'wt_1', label: 'adea' }],
    ...overrides,
  }
}

function mount(
  automationsService: Service,
  initial: Readonly<{ workspaceId?: string; agent?: Agent }> = {},
  links: Readonly<{ onOpenTask?: (id: string) => void; onOpenSession?: (id: string) => void }> = {}
) {
  const container = document.createElement('div')
  document.body.append(container)
  const [workspaceId, setWorkspaceId] = createSignal<string | undefined>(
    initial.workspaceId ?? WORKSPACE
  )
  const [agent, setAgent] = createSignal<Agent | undefined>(initial.agent ?? OCTY)
  dispose = render(
    () => (
      <AgentAutomations
        service={automationsService}
        workspaceId={workspaceId()}
        agent={agent()}
        header={<div data-test-header="">Background work on</div>}
        {...links}
      />
    ),
    container
  )
  const button = (text: string) =>
    [...container.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text)
  return { container, button, setAgent, setWorkspaceId }
}

// ---- Scoping ---------------------------------------------------------------------------------

test('only the lead has automations here; another agent reads none and asks the host nothing', async () => {
  const asked: string[] = []
  const { container } = mount(
    service({
      available: async (workspaceId) => {
        asked.push(`available:${workspaceId}`)
        return true
      },
    }),
    { agent: SCOUT }
  )
  await settle()
  expect(asked).toEqual([])
  expect(container.textContent).toContain('Scout has no automations on this computer.')
  expect(container.querySelector('[data-automation-row]')).toBeNull()
})

test('switching agents drops the list at once, and a late answer for Octy never shows', async () => {
  let release: ((list: readonly Automation[]) => void) | undefined
  const { container, setAgent } = mount(
    service({
      list: () =>
        new Promise((resolve) => {
          release = resolve
        }),
    })
  )
  await settle()
  expect(release).toBeDefined()
  setAgent(SCOUT)
  await settle()
  release!([automation()])
  await settle()
  expect(container.querySelector('[data-automation-row]')).toBeNull()
  expect(container.textContent).not.toContain('Weekly commitments')
  expect(container.textContent).toContain('Scout has no automations')
})

test('switching from Octy to another agent clears an open automation and its runs', async () => {
  const { container, setAgent, button } = mount(service())
  await settle()
  container.querySelector<HTMLButtonElement>('[data-automation-row]')!.click()
  await settle()
  expect(container.querySelector('[data-agent-automation-detail]')).not.toBeNull()
  setAgent(SCOUT)
  await settle()
  expect(container.querySelector('[data-agent-automation-detail]')).toBeNull()
  expect(container.querySelector('[data-run-id]')).toBeNull()
  expect(button('Run now')).toBeUndefined()
})

test('a new workspace reads its own automations, never the last one’s', async () => {
  const { container, setWorkspaceId } = mount(
    service({
      list: async (workspaceId) =>
        workspaceId === WORKSPACE
          ? [automation()]
          : [
              automation({
                automationId: 'uwf_other',
                spec: { ...automation().spec, name: 'Other' },
              }),
            ],
      runs: async () => [],
    })
  )
  await settle()
  expect(container.textContent).toContain('Weekly commitments')
  setWorkspaceId(OTHER_WORKSPACE)
  await settle()
  expect(container.textContent).not.toContain('Weekly commitments')
  expect(container.textContent).toContain('Other')
})

test('automationsAgentFor names the direct conversation’s agent in this workspace only', () => {
  const channels = [
    { id: 'c1', kind: 'direct_agent' as const, agentId: 'agent-octy', workspaceId: WORKSPACE },
    { id: 'c2', kind: 'direct_agent' as const, agentId: 'agent-scout', workspaceId: WORKSPACE },
    { id: 'c3', kind: 'group' as const, workspaceId: WORKSPACE },
  ]
  const agents = [
    {
      id: 'agent-octy',
      name: 'Octy',
      isWorkspaceLead: true,
      workspaceId: WORKSPACE,
      lifecycleState: 'active' as const,
    },
    { id: 'agent-scout', name: 'Scout', workspaceId: WORKSPACE, lifecycleState: 'active' as const },
  ]
  const of = (channelId: string | null, workspaceId = WORKSPACE) =>
    automationsAgentFor({ workspaceId, channelId, channels, agents })
  expect(of('c1')).toEqual(OCTY)
  expect(of('c2')).toEqual(SCOUT)
  expect(of('c3')).toBeUndefined()
  expect(of(null)).toBeUndefined()
  expect(of('c1', OTHER_WORKSPACE)).toBeUndefined()
})

// ---- The list ----------------------------------------------------------------------------------

test('rows group Built in and Yours, with next run in the schedule’s zone and the last outcome', async () => {
  const { container } = mount(
    service({
      list: async () => [
        automation(),
        automation({
          automationId: 'uwf_brief',
          builtIn: true,
          spec: {
            ...automation().spec,
            name: 'Morning brief',
            schedule: { cron: '0 8 * * *', timeZone: 'America/Puerto_Rico', overlap: 'skip' },
          },
        }),
      ],
      runs: async () => [
        run({ automationId: 'uwf_brief', state: 'skipped', skipReason: 'precheck' }),
        run(),
      ],
    })
  )
  await settle()
  const groups = [...container.querySelectorAll('[data-automation-group]')].map((group) =>
    group.getAttribute('data-automation-group')
  )
  expect(groups).toEqual(['Built in', 'Yours'])
  const weekly = container.querySelector(`[data-automation-row="${ID}"]`)!
  // Intl uses a comma on Linux and ‘at’ on macOS between the date and time.
  expect(weekly.textContent).toMatch(/Next Fri, Dec 25(?:,| at) 3:00 PM AST/)
  expect(weekly.textContent).toContain('Fridays · 3:00 PM')
  expect(weekly.querySelector('[data-automation-last]')!.textContent).toContain('Done')
  const brief = container.querySelector('[data-automation-row="uwf_brief"]')!
  expect(brief.textContent).toContain('Quiet · nothing changed')
  // The Background work slot sits above the list.
  expect(container.querySelector('[data-test-header]')).not.toBeNull()
})

// ---- Proposals ---------------------------------------------------------------------------------

test('a proposal’s switch opens its preview; nothing is enabled or run until Enable', async () => {
  const calls: string[] = []
  const { container, button } = mount(
    service(
      { list: async () => [automation({ approval: undefined, nextRunAt: undefined })] },
      calls
    )
  )
  await settle()
  const row = container.querySelector(`[data-automation-row="${ID}"]`)!
  expect(row.textContent).toContain('Proposed')
  expect(row.textContent).toContain('Off ·')
  container.querySelector<HTMLElement>('[role="switch"], input[type="checkbox"]')!.click()
  await settle()
  expect(calls).toEqual([])
  const detail = container.querySelector('[data-agent-automation-detail]')!
  expect(detail.querySelector('[data-automation-proposal]')).not.toBeNull()
  // The preview names the times it would run, in its own zone.
  expect(detail.querySelector('[data-automation-next]')!.textContent).toMatch(
    /^Fri, [A-Z][a-z]+ \d+(?:,| at) 3:00 PM · Fri, /
  )
  expect(detail.textContent).toContain('Octy · this computer')
  expect(detail.textContent).toContain('adea')

  button('Enable')!.click()
  await settle()
  expect(calls).toEqual([`approve:${ID}:2:unattended`])
  expect(container.querySelector('[data-automation-proposal]')).toBeNull()
})

test('saving a described automation proposes it: no run, no approval', async () => {
  const calls: string[] = []
  const { container, button } = mount(service({}, calls))
  await settle()
  const describe = container.querySelector<HTMLInputElement>('input[aria-label="New automation"]')!
  describe.value = 'Every Friday list what I committed to'
  describe.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  container
    .querySelector('[data-agent-automations-add]')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  expect(container.querySelector('[data-agent-automation-editor]')).not.toBeNull()
  button('Save automation')!.click()
  await settle()
  expect(calls).toEqual(['save:new'])
  const detail = container.querySelector('[data-agent-automation-detail]')!
  expect(detail.getAttribute('data-agent-automation-detail')).toBe('uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CE')
  // A described draft has no schedule yet, so it runs by hand only; still nothing ran.
  expect(calls.some((call) => call.startsWith('run:') || call.startsWith('approve:'))).toBe(false)
})

/** A button outside the pane (a dialog's), by its text. */
const inBody = (text: string) =>
  [...document.body.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text)!

test('Run now is its own action: it runs the shown version and does not enable it', async () => {
  const calls: string[] = []
  const { container, button } = mount(
    service(
      { list: async () => [automation({ approval: undefined, nextRunAt: undefined })] },
      calls
    )
  )
  await settle()
  container.querySelector<HTMLButtonElement>('[data-automation-row]')!.click()
  await settle()
  button('Run now')!.click()
  await settle()
  // The payer gate comes first (Dec 21 walk: Morning brief ran without one): nothing yet.
  expect(calls).toEqual([])
  inBody('Confirm payer').click()
  await settle()
  inBody('Start').click()
  await settle()
  expect(calls).toEqual([`run:${ID}:2`])
  expect(container.querySelector('[data-automation-proposal]')).not.toBeNull()
})

// ---- Run links -------------------------------------------------------------------------------

test('a run links to its Task only when the host reported one; quiet runs never link', async () => {
  const opened: string[] = []
  const { container } = mount(
    service({
      runs: async () => [
        run({
          runId: 'uwr_task',
          steps: [
            {
              stepId: 'list',
              kind: 'agent',
              state: 'succeeded',
              attempts: 1,
              outputReference: 'task:tsk_42',
            },
          ],
        }),
        run({ runId: 'uwr_quiet', state: 'skipped', skipReason: 'precheck' }),
        run({
          runId: 'uwr_done',
          steps: [{ stepId: 'list', kind: 'agent', state: 'succeeded', attempts: 1 }],
        }),
        run({ runId: 'uwr_failed', state: 'failed', failure: { code: 'STEP_AGENT_FAILED' } }),
      ],
    }),
    {},
    { onOpenTask: (id) => opened.push(id) }
  )
  await settle()
  container.querySelector<HTMLButtonElement>('[data-automation-row]')!.click()
  await settle()
  const entry = (id: string) => container.querySelector(`[data-run-id="${id}"]`)!
  expect(entry('uwr_task').querySelector('[data-run-link="task"]')).not.toBeNull()
  expect(entry('uwr_quiet').querySelector('button')).toBeNull()
  expect(entry('uwr_quiet').textContent).toContain('Quiet · nothing changed')
  expect(entry('uwr_done').querySelector('button')).toBeNull()
  expect(entry('uwr_failed').querySelector('button')).toBeNull()
  expect(entry('uwr_failed').getAttribute('data-run-tone')).toBe('failed')
  entry('uwr_task').querySelector<HTMLButtonElement>('[data-run-link="task"]')!.click()
  expect(opened).toEqual(['tsk_42'])
})

test('runLink reads only the host’s references', () => {
  expect(model.runLink(run())).toBeUndefined()
  expect(model.runLink(run({ state: 'skipped', skipReason: 'precheck' }))).toBeUndefined()
  const step = { stepId: 's', kind: 'agent' as const, state: 'succeeded' as const, attempts: 1 }
  expect(model.runLink(run({ steps: [{ ...step, outputReference: 'dev-session:abc' }] }))).toEqual({
    kind: 'session',
    id: 'abc',
  })
  expect(
    model.runLink(
      run({
        steps: [
          { ...step, outputReference: 'dev-session:abc' },
          { ...step, outputReference: 'task:tsk_1' },
        ],
      })
    )
  ).toEqual({ kind: 'task', taskId: 'tsk_1' })
  expect(model.runLink(run({ steps: [{ ...step, outputReference: 'https://x' }] }))).toBeUndefined()
})

test('the open automation opens again after a reload, for the same agent only', async () => {
  const first = mount(service())
  await settle()
  first.container.querySelector<HTMLButtonElement>('[data-automation-row]')!.click()
  await settle()
  dispose?.()
  document.body.innerHTML = ''
  const again = mount(service())
  await settle()
  expect(again.container.querySelector(`[data-agent-automation-detail="${ID}"]`)).not.toBeNull()
  dispose?.()
  document.body.innerHTML = ''
  const other = mount(service(), { agent: { ...OCTY, id: 'agent-octy-2' } })
  await settle()
  expect(other.container.querySelector('[data-agent-automation-detail]')).toBeNull()
})

// ---- Schedules -------------------------------------------------------------------------------

test('scheduleText words the common cadences and leaves the rest as cron', () => {
  expect(model.scheduleText({ cron: '0 8 * * *' })).toBe('Every day · 8:00 AM')
  expect(model.scheduleText({ cron: '30 9 * * 1-5' })).toBe('Weekdays · 9:30 AM')
  expect(model.scheduleText({ cron: '0 15 * * 5' })).toBe('Fridays · 3:00 PM')
  expect(model.scheduleText({ cron: '0 9 1 * *' })).toBe('1st of the month · 9:00 AM')
  expect(model.scheduleText({ cron: '0 8-20/3 * * *' })).toBe('Every 3 hours · 8:00 AM to 8:00 PM')
  expect(model.scheduleText({ cron: '0 */2 * * *' })).toBe('Every 2 hours')
  expect(model.scheduleText({ cron: '5 4 * 2 1' })).toBe('5 4 * 2 1')
})

test('nextOccurrences follows the schedule’s zone across a daylight-saving change', () => {
  const times = model.nextOccurrences(
    { cron: '30 9 * * *', timeZone: 'Europe/London' },
    new Date('2026-03-28T12:00:00Z'),
    2
  )
  // 29 March 2026 is the change to BST: 9:30 local moves from 09:30Z to 08:30Z.
  expect(times.map((at) => at.toISOString())).toEqual([
    '2026-03-29T08:30:00.000Z',
    '2026-03-30T08:30:00.000Z',
  ])
  expect(model.nextOccurrences({ cron: '0 0 30 2 *', timeZone: 'UTC' }, new Date(), 1)).toEqual([])
})

test('a list that could not be read says so and can be read again', async () => {
  let broken = true
  const { container, button } = mount(
    service({
      list: async () => {
        if (broken) throw new Error('offline')
        return [automation()]
      },
    })
  )
  await settle()
  expect(container.textContent).toContain('Your automations could not be loaded.')
  expect(container.textContent).not.toContain('No automations yet.')
  broken = false
  button('Try again')!.click()
  await settle()
  expect(container.querySelector('[data-automation-row]')).not.toBeNull()
  expect(container.textContent).not.toContain('could not be loaded')
})

test('a change answered after a workspace switch never lands in the new workspace’s list', async () => {
  let release: ((automation: Automation) => void) | undefined
  const { container, setWorkspaceId } = mount(
    service({
      list: async (workspaceId) => (workspaceId === WORKSPACE ? [automation()] : []),
      runs: async () => [],
      approve: () =>
        new Promise((resolve) => {
          release = resolve
        }),
    })
  )
  await settle()
  container.querySelector<HTMLElement>('[role="switch"], input[type="checkbox"]')!.click()
  await settle()
  expect(release).toBeDefined()
  setWorkspaceId(OTHER_WORKSPACE)
  await settle()
  release!(automation({ approval: undefined }))
  await settle()
  expect(container.querySelector('[data-automation-row]')).toBeNull()
  expect(container.textContent).toContain('No automations yet.')
})

// ---- Model-free checks (canvas ChM6AutomationsFull) --------------------------------------------

const checked = () =>
  automation({
    spec: {
      ...automation().spec,
      name: 'Watch CI',
      steps: [
        {
          id: 'ci',
          title: 'Watch CI',
          kind: 'check',
          check: { id: 'ci.status', inputs: { project: 'adea-ai/ade/adea', ref: 'main' } },
          maxAttempts: 1,
        },
        { id: 'fix', title: 'Look into it', kind: 'agent', prompt: 'Fix', maxAttempts: 1 },
      ],
    },
  })

test('an automation’s check step shows what it watches and its last verdict', async () => {
  const { container } = mount(
    service({
      list: async () => [checked()],
      runs: async () => [
        run({
          runId: 'uwr_old',
          finishedAt: '2026-12-11T19:02:00Z',
          updatedAt: '2026-12-11T19:02:00Z',
          steps: [
            { stepId: 'ci', kind: 'check', verdict: 'actionable', state: 'succeeded', attempts: 1 },
          ],
        }),
        run({
          runId: 'uwr_new',
          state: 'skipped',
          skipReason: 'precheck',
          steps: [
            { stepId: 'ci', kind: 'check', verdict: 'quiet', state: 'succeeded', attempts: 1 },
          ],
        }),
      ],
    })
  )
  await settle()
  container.querySelector<HTMLButtonElement>('[data-automation-row]')!.click()
  await settle()
  const section = container.querySelector('section[aria-label="Checks without a model"]')!
  expect(section).not.toBeNull()
  const entry = section.querySelector('[data-automation-check="ci"]')!
  expect(entry.textContent).toContain('CI status')
  expect(entry.textContent).toContain('Latest CI pipeline of adea-ai/ade/adea · main')
  expect(entry.getAttribute('data-check-verdict')).toBe('quiet')
  expect(entry.textContent).toContain('Quiet')
  // The step list names the check as one.
  const steps = container.querySelector('section[aria-label="Steps"]')!
  expect(steps.textContent).toContain('Check')
})

test('an automation without a check step has no checks section', async () => {
  const { container } = mount(service())
  await settle()
  container.querySelector<HTMLButtonElement>('[data-automation-row]')!.click()
  await settle()
  expect(container.querySelector('[data-automation-checks]')).toBeNull()
})

test('automationChecks: titles, inputs and the newest verdict, failure included', () => {
  const attention = automation({
    spec: {
      ...automation().spec,
      steps: [
        {
          id: 'attention',
          title: 'Anything need me?',
          kind: 'check',
          check: { id: 'automations.attention', inputs: {} },
          maxAttempts: 1,
        },
      ],
    },
  })
  expect(model.automationChecks(attention, [])).toEqual([
    {
      stepId: 'attention',
      title: 'Automations that need you',
      watches: 'This workspace’s other automations',
    },
  ])
  const failed = run({
    finishedAt: '2026-12-13T08:00:00Z',
    steps: [
      { stepId: 'attention', kind: 'check', verdict: 'failure', state: 'failed', attempts: 1 },
    ],
  })
  expect(model.automationChecks(attention, [run(), failed])[0]).toMatchObject({
    verdict: 'failure',
    at: '2026-12-13T08:00:00Z',
  })
  expect(model.CHECK_VERDICT_TEXT.failure).toBe('Failed')
})

test('onAutomations hears each read, so a header can use the list', async () => {
  const heard: (readonly Automation[] | undefined)[] = []
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <AgentAutomations
        service={service()}
        workspaceId={WORKSPACE}
        agent={OCTY}
        onAutomations={(list) => heard.push(list)}
      />
    ),
    container
  )
  await settle()
  expect(heard.at(-1)?.map((entry) => entry.automationId)).toEqual([ID])
})

test('a running run can be cancelled; a finished one cannot, and a failure names its step’s reason', async () => {
  const calls: string[] = []
  let state: Run['state'] = 'running'
  const active = () =>
    run({ runId: 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2C2', state, finishedAt: undefined })
  const failed = run({
    state: 'failed',
    failure: { stepId: 'list', code: 'STEP_FAILED' },
    steps: [
      {
        stepId: 'list',
        kind: 'agent',
        state: 'failed',
        attempts: 1,
        failureCode: 'STEP_AGENT_DISCONNECTED',
      },
    ],
  })
  const view = mount(
    service({
      runs: async () => [active(), failed],
      cancel: async (_workspace, runId) => {
        calls.push(`cancel:${runId}`)
        state = 'cancelled'
        return active()
      },
    })
  )
  await settle()
  view.container.querySelector<HTMLButtonElement>('[data-automation-row]')!.click()
  await settle()
  const cancels = () =>
    [...view.container.querySelectorAll('button')].filter(
      (entry) => entry.textContent?.trim() === 'Cancel run'
    )
  expect(cancels()).toHaveLength(1)
  expect(view.container.textContent).toContain('Failed · The agent disconnected')
  cancels()[0]!.click()
  await settle()
  expect(calls).toEqual(['cancel:uwr_01K9Z4M2Q8W6T3N5R7V1X0B2C2'])
  expect(cancels()).toHaveLength(0)
  expect(view.container.textContent).toContain('Cancelled')
})

const skippedBrief = (connected: boolean) =>
  model.runOutcome(
    run({
      state: 'skipped',
      skipReason: 'precheck',
      steps: [
        { stepId: 'brief', kind: 'agent', state: 'succeeded', attempts: 1, output: { connected } },
      ],
    })
  ).text

test('a brief skipped for want of a connected app says so', () => {
  expect(skippedBrief(false)).toBe('Skipped · no apps are connected')
  expect(skippedBrief(true)).toBe('Quiet · nothing changed')
})

// ---- Keyboard and names ---------------------------------------------------------------------------

test('an open automation is deleted after asking; the list takes its place (adea#529)', async () => {
  const calls: string[] = []
  const view = mount(
    service({
      remove: async (_workspace, automationId, version) => {
        calls.push(`remove:${automationId}:${version}`)
      },
    })
  )
  await settle()
  view.container.querySelector<HTMLButtonElement>('[data-automation-row]')!.click()
  await settle()
  view.container.querySelector<HTMLButtonElement>('[aria-label="Delete automation"]')!.click()
  await settle()
  expect(calls).toEqual([])
  ;[...document.body.querySelectorAll('button')]
    .find((entry) => entry.textContent?.trim() === 'Delete automation')!
    .click()
  await settle()
  expect(calls).toEqual([`remove:${ID}:2`])
  expect(view.container.querySelector('[data-agent-automation-detail]')).toBeNull()
  expect(view.container.querySelector('[data-automation-row]')).toBeNull()
})

test('a built-in automation has no Delete', async () => {
  const view = mount(
    service({ list: async () => [automation({ builtIn: true })], remove: async () => {} })
  )
  await settle()
  view.container.querySelector<HTMLButtonElement>('[data-automation-row]')!.click()
  await settle()
  expect(view.container.querySelector('[aria-label="Edit automation"]')).not.toBeNull()
  expect(view.container.querySelector('[aria-label="Delete automation"]')).toBeNull()
})

test('the keyboard follows from the list to an automation, its editor and back', async () => {
  const { container, button } = mount(service())
  await settle()
  const row = () => container.querySelector<HTMLButtonElement>('[data-automation-row]')!
  row().focus()
  row().click()
  await settle()
  const heading = () => container.querySelector('[data-automation-heading]')
  expect(heading()).not.toBeNull()
  expect(document.activeElement).toBe(heading())
  const edit = container.querySelector<HTMLButtonElement>('[aria-label="Edit automation"]')!
  edit.focus()
  edit.click()
  await until(
    () => document.activeElement?.getAttribute('aria-label') === 'Automation name',
    'focus in the editor'
  )
  button('Cancel')!.focus()
  button('Cancel')!.click()
  await settle()
  expect(document.activeElement).toBe(heading())
  const back = container.querySelector<HTMLButtonElement>('[aria-label="Back to automations"]')!
  back.focus()
  back.click()
  await settle()
  expect(document.activeElement).toBe(row())
})

test('an automation restored on load does not take the keyboard', async () => {
  const first = mount(service())
  await settle()
  first.container.querySelector<HTMLButtonElement>('[data-automation-row]')!.click()
  await settle()
  dispose?.()
  document.body.innerHTML = ''
  const { container } = mount(service())
  await settle()
  expect(container.querySelector('[data-automation-heading]')).not.toBeNull()
  expect(document.activeElement).toBe(document.body)
})

test('a run’s link is named with its time as well as its outcome', async () => {
  const { container } = mount(
    service({
      runs: async () => [
        run({
          steps: [
            {
              stepId: 'list',
              kind: 'agent',
              state: 'succeeded',
              attempts: 1,
              outputReference: 'task:tsk_42',
            },
          ],
        }),
      ],
    }),
    {},
    { onOpenTask: () => undefined }
  )
  await settle()
  container.querySelector<HTMLButtonElement>('[data-automation-row]')!.click()
  await settle()
  const link = container.querySelector('[data-run-link="task"]')!
  const time = link.querySelector('.tabular-nums')!.textContent!
  expect(time).not.toBe('')
  expect(link.getAttribute('aria-label')).toStartWith(time)
})
