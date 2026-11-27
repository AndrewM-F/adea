import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { LeadChildJobs } = await import('../../src/lead-child-jobs')
type LeadChildJobsPort = import('../../src/lead-child-jobs-state').LeadChildJobsPort

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

// The child as the machine listed it on every read of the 2026-11-27 Mac re-check (#4, row 1d).
const running = {
  delegationId: 'dlg_01J64FE9C99B6C7FAB23F79FFB',
  childExecutionId: 'exe_01J64FE9C99B6C7FAB23F79FFB',
  role: 'researcher',
  state: 'running',
  awaitingInput: false,
  stopRequested: false,
  acceptedAt: '2026-11-27T06:20:45.058Z',
  updatedAt: '2026-11-27T06:20:45.058Z',
  revision: 5,
}
const page = (children: unknown[]) => ({
  leadTurn: { state: 'running' },
  childObservations: {
    availability: 'available',
    children,
    totalChildren: children.length,
    complete: true,
  },
})

test('a read whose block was remounted before it answered still lists the running child', async () => {
  // The turn's controls remount the inline block as they update. Each read landed after the block
  // that asked was gone, so 21 reads listed the child running and the block showed none of them.
  const answers: Array<(value: unknown) => void> = []
  const client = {
    cancelLeadTurnChild: async () => ({}),
    getLeadTurnChildren: () =>
      new Promise((resolve) => {
        answers.push(resolve)
      }),
  } as unknown as LeadChildJobsPort
  const mount = () =>
    render(
      () => <LeadChildJobs client={client} workspaceId="workspace-r" intentId="intent-r" live />,
      document.body
    )
  // Before the child: the first block reads an empty page.
  let unmount = mount()
  answers.shift()!(page([]))
  await settle()
  expect(document.body.textContent).toContain('The lead has not started any child jobs.')
  // Three remounts, each before its read answers.
  for (let remount = 0; remount < 3; remount += 1) {
    unmount()
    document.body.innerHTML = ''
    unmount = mount()
    await settle()
  }
  dispose = unmount
  // The earlier blocks' reads answer now, with the child running; the current block's read waits.
  expect(answers).toHaveLength(3)
  answers.shift()!(page([running]))
  answers.shift()!(page([running]))
  await settle()
  expect(document.body.textContent).toContain('researcher')
  expect(document.body.textContent).toContain('running')
  expect(document.body.textContent).not.toContain('The lead has not started any child jobs.')
  // A newer read never gives way to an older answer.
  answers.shift()!(page([running]))
  await settle()
  expect(document.body.textContent).toContain('running')
})
