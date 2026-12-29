// The running card's Child jobs list is a quiet list: each job's name, its state and Open in Dev,
// with Cancel job only while the job can be cancelled. No control is drawn dead with a sentence
// explaining why, and no note about contracts the control plane lacks reaches the person.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { LeadChildJobs } = await import('../../src/lead-child-jobs')
type LeadChildJobsPort = import('../../src/lead-child-jobs-state').LeadChildJobsPort

let dispose: (() => void) | undefined
afterEach(() => {
  cancelJob = async () => ({})
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { until } = await import('./until')

const child = (role: string, state: string, stopRequested = false) => ({
  delegationId: `dlg_${role}`,
  childExecutionId: `exe_${role}`,
  runtimeSessionId: `ses_${role}`,
  role,
  state,
  awaitingInput: false,
  stopRequested,
  acceptedAt: '2026-12-09T20:00:00.000Z',
  updatedAt: '2026-12-09T20:00:00.000Z',
  revision: 1,
})

/** A running job of an engine without roles. */
const titled = (delegationId: string, title: string) => ({
  ...child('subagent', 'running'),
  delegationId,
  title,
})

let cancelJob: (delegationId: string) => Promise<unknown> = async () => ({})
let turns = 0
let reads = 0
function show(children: unknown[]) {
  const client = {
    cancelLeadTurnChild: (_workspaceId: string, _intentId: string, delegationId: string) =>
      cancelJob(delegationId),
    getLeadTurnChildren: async () => {
      reads += 1
      return {
        leadTurn: { state: 'running' },
        childObservations: {
          availability: 'available',
          // New objects on every read, as over the wire.
          children: structuredClone(children),
          totalChildren: children.length,
          complete: true,
        },
      }
    },
  } as unknown as LeadChildJobsPort
  // A turn of its own per test: reads are shared per turn across the module.
  const intentId = `i-rows-${++turns}`
  dispose = render(
    () => (
      <LeadChildJobs
        client={client}
        workspaceId="w"
        intentId={intentId}
        live={false}
        onOpenSession={() => {}}
      />
    ),
    document.body
  )
}

const rows = () => [
  ...document.querySelectorAll<HTMLElement>('[aria-label="Child jobs of this lead turn"] li'),
]

test('a finished job lists its role, state and Open in Dev, with no Cancel job and no reason', async () => {
  show([child('researcher', 'completed')])
  await until(() => rows().length === 1, 'the listed job')
  const row = rows()[0]!
  expect(row.textContent).toBe('researchercompletedOpen in Dev')
  expect(row.querySelector('button')?.getAttribute('aria-label')).toBe('Open in Dev: researcher')
  expect(row.querySelector('[aria-label="Cancel job: researcher"]')).toBeNull()
  const section = document.querySelector('[aria-label="Lead child jobs"]')!
  expect(section.textContent).not.toContain('nothing to cancel')
  expect(section.textContent).not.toContain('descendant')
  expect(section.textContent).not.toContain('control plane')
})

test('a running job offers Cancel job; one already asked to stop offers none', async () => {
  show([child('researcher', 'running'), child('reviewer', 'running', true)])
  await until(() => rows().length === 2, 'the listed jobs')
  expect(document.querySelector('[aria-label="Cancel job: researcher"]')).not.toBeNull()
  expect(document.querySelector('[aria-label="Cancel job: reviewer"]')).toBeNull()
  expect(document.querySelector('[aria-label="Lead child jobs"]')!.textContent).not.toContain(
    'Cancellation is already requested'
  )
})

test('two running jobs of one role are told apart by their titles, also to cancel one', async () => {
  const cancelled: string[] = []
  cancelJob = async (delegationId) => {
    cancelled.push(delegationId)
    return {}
  }
  show([titled('dlg_docs', 'Check the docs'), titled('dlg_tests', 'Run the tests')])
  await until(() => rows().length === 2, 'the listed jobs')
  expect(rows().map((row) => row.querySelector('[title]')!.textContent)).toEqual([
    'Check the docs',
    'Run the tests',
  ])
  document.querySelector<HTMLElement>('[aria-label="Cancel job: Run the tests"]')!.click()
  await until(() => cancelled.length === 1, 'the cancel')
  expect(cancelled).toEqual(['dlg_tests'])
})

test('Refresh jobs is an icon button named for what it does', async () => {
  show([child('researcher', 'running')])
  await until(() => rows().length === 1, 'the listed job')
  const refresh = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh jobs"]')!
  expect(refresh).not.toBeNull()
  expect(refresh.textContent?.trim()).toBe('')
})

test('a new read of the jobs keeps the focus on the control the person is on', async () => {
  let listReads = 0
  const client = {
    cancelLeadTurnChild: async () => ({}),
    getLeadTurnChildren: async () => {
      listReads += 1
      const children = [
        { ...child('researcher', 'running'), revision: listReads },
        ...(listReads > 1 ? [child('reviewer', 'running')] : []),
      ]
      return {
        leadTurn: { state: 'running' },
        childObservations: {
          availability: 'available',
          children,
          totalChildren: children.length,
          complete: true,
        },
      }
    },
  } as unknown as LeadChildJobsPort
  dispose = render(
    () => <LeadChildJobs client={client} workspaceId="w" intentId="i-rows-focus" live={false} />,
    document.body
  )
  await until(() => rows().length === 1, 'the listed job')
  const cancel = document.querySelector<HTMLButtonElement>('[aria-label="Cancel job: researcher"]')!
  cancel.focus()
  document.querySelector<HTMLButtonElement>('button[aria-label="Refresh jobs"]')!.click()
  await until(() => rows().length === 2, 'the second job')
  expect(document.activeElement).toBe(cancel)
})

test('reading the jobs again keeps a job’s row, and the focus on its Cancel job', async () => {
  const jobs = [child('researcher', 'dispatched')]
  show(jobs)
  await until(() => rows().length === 1, 'the listed job')
  const row = rows()[0]!
  const cancel = row.querySelector<HTMLElement>('[aria-label="Cancel job: researcher"]')!
  cancel.focus()
  jobs[0] = { ...child('researcher', 'running'), revision: 2 }
  document.querySelector<HTMLElement>('[aria-label="Refresh jobs"]')!.click()
  await until(() => rows()[0]!.textContent!.includes('running'), 'the job’s new state')
  expect(rows()[0]).toBe(row)
  expect(document.activeElement).toBe(cancel)
})
