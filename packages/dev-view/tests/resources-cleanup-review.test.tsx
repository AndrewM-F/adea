// The clean-up review plans each archived worktree before it can be selected. It used to plan
// only the first 20, so a 21st stayed "checking" for good: never actionable, never blocked, and
// the "Checking archived worktrees…" note never went away. The DOM is registered before the
// components load because Solid's browser build decides what it is when imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { CleanupReview } = await import('../src/resources/resources-cleanup')
type Candidate = import('../src/resources/resources-view-model').CleanupCandidate

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function worktreeCandidates(count: number): Candidate[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: 'worktree',
    id: `wt-${index}`,
    worktree: { id: `wt-${index}`, generation: 1 },
    title: `worktree-${index}`,
    reason: 'Archived',
    preselected: true,
  })) as unknown as Candidate[]
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('Clean-up review', () => {
  test('plans every archived worktree, not only the first 20', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    let inFlight = 0
    let mostInFlight = 0
    const run = (async (operation: string, body: Record<string, unknown>) => {
      expect(operation).toBe('dev.worktree.cleanupPlan')
      inFlight += 1
      mostInFlight = Math.max(mostInFlight, inFlight)
      await settle()
      inFlight -= 1
      return {
        id: `plan-${String(body.worktreeId)}`,
        digest: 'd',
        blockers: [],
        resource: { generation: 1 },
      }
    }) as never
    const dispose = render(
      () => (
        <CleanupReview
          candidates={worktreeCandidates(25)}
          run={run}
          mode="ask"
          onBack={() => undefined}
          onStopForeign={() => undefined}
          onFinished={() => undefined}
          onOpenSettings={() => undefined}
        />
      ),
      container
    )
    for (let tick = 0; tick < 10; tick += 1) await settle()
    expect(container.textContent).not.toContain('Checking archived worktrees')
    expect(container.textContent).toContain('worktree-24')
    expect(container.textContent).toContain('Clean up 25 items')
    expect(mostInFlight).toBeLessThanOrEqual(20)
    dispose()
  })
})
