// The clean-up review plans each archived worktree before it can be selected. It used to plan
// only the first 20, so a 21st stayed "checking" for good: never actionable, never blocked, and
// the "Checking archived worktrees…" note never went away. The DOM is registered before the
// components load because Solid's browser build decides what it is when imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { CleanupReview } = await import('../src/resources/resources-cleanup')
const model = await import('../src/resources/resources-view-model')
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
          onStop={() => undefined}
          onFinished={() => undefined}
          onOpenSettings={() => undefined}
        />
      ),
      container
    )
    for (let tick = 0; tick < 10; tick += 1) await settle()
    expect(container.querySelector('[aria-label="Checking archived worktrees"]')).toBeNull()
    expect(container.textContent).toContain('worktree-24')
    expect(container.textContent).toContain('Clean up 25 items')
    expect(mostInFlight).toBeLessThanOrEqual(20)
    dispose()
  })

  test('a new reading of the same machine keeps the choice, the focus and the checks', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    let plans = 0
    const run = (async (_operation: string, body: Record<string, unknown>) => {
      plans += 1
      return {
        id: `plan-${String(body.worktreeId)}`,
        digest: 'd',
        blockers: [],
        resource: { generation: 1 },
      }
    }) as never
    const [candidates, setCandidates] = createSignal(worktreeCandidates(2))
    const dispose = render(
      () => (
        <CleanupReview
          candidates={candidates()}
          run={run}
          mode="ask"
          onBack={() => undefined}
          onStop={() => undefined}
          onFinished={() => undefined}
          onOpenSettings={() => undefined}
        />
      ),
      container
    )
    for (let tick = 0; tick < 4; tick += 1) await settle()
    const boxes = () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    const [first] = boxes()
    first!.focus()
    first!.click()
    await settle()
    expect(boxes().map((box) => box.checked)).toEqual([false, true])
    // The same two worktrees read again, then a third one.
    setCandidates(worktreeCandidates(2))
    await settle()
    expect(boxes().map((box) => box.checked)).toEqual([false, true])
    expect(document.activeElement === first).toBe(true)
    expect(plans).toBe(2)
    setCandidates(worktreeCandidates(3))
    for (let tick = 0; tick < 4; tick += 1) await settle()
    expect(boxes().map((box) => box.checked)).toEqual([false, true, true])
    expect(document.activeElement === first).toBe(true)
    expect(plans).toBe(3)
    dispose()
    container.remove()
  })

  test('marks exactly the rows the banner counted, once each', async () => {
    const big = String(3 * 1024 ** 3)
    const foreign = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      observationGeneration: 1,
      pid: 9000,
      startIdentity: 'start',
      executableIdentity: '/bin/node',
      label: id,
      attribution: { kind: 'unknown' },
      listeningPorts: [],
      childCount: 0,
      residentBytes: big,
      residentHistory: [big],
      protection: 'none',
      stoppable: true,
      observedAt: new Date(0).toISOString(),
      ...extra,
    })
    const groups = model.serverGroups({
      snapshot: {
        processes: [],
        ports: [],
        metrics: [],
        retainedData: [],
        observedAt: new Date(0).toISOString(),
        foreign: [
          foreign('f-big'),
          foreign('f-port', { residentBytes: '1', residentHistory: ['1'], listeningPorts: [3000] }),
          foreign('f-system', { protection: 'system', stoppable: false }),
        ],
      } as never,
      worktrees: [],
      alerts: model.FALLBACK_PREFERENCES.alerts,
    })
    const candidates = model.cleanupCandidates({
      groups,
      worktrees: [],
      storage: [],
      preferences: model.FALLBACK_PREFERENCES,
    })
    const banner = model.attentionSummary(candidates, groups)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <CleanupReview
          candidates={candidates}
          flagged={model.reviewFlags(groups)}
          run={(async () => undefined) as never}
          mode="ask"
          onBack={() => undefined}
          onStop={() => undefined}
          onFinished={() => undefined}
          onOpenSettings={() => undefined}
        />
      ),
      container
    )
    await settle()
    const marked = [...container.querySelectorAll('[data-flagged]')].map((row) =>
      row.getAttribute('data-flagged')
    )
    expect(marked).toEqual(banner.leaking.map((row) => row.id))
    expect(marked).toEqual(['f-big'])
    expect(container.querySelector('[data-flagged]')?.textContent).toContain(
      'Over your memory limit'
    )
    // Listed once: the flagged row is not repeated in the foreign section.
    expect(container.textContent?.match(/f-big/g)).toHaveLength(1)
    expect(container.textContent).toContain('f-port')
    dispose()
  })

  // The sheet samples every two seconds and hands the review a fresh list each time.
  test('a new sample keeps what the person unticked and the checks already made', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const planned: string[] = []
    const run = (async (_operation: string, body: Record<string, unknown>) => {
      planned.push(String(body.worktreeId))
      await settle()
      const blocked = body.worktreeId === 'wt-2' && planned.length <= 3
      return {
        id: 'plan',
        digest: 'd',
        blockers: blocked ? [{ message: 'A terminal is open in it' }] : [],
        resource: { generation: 1 },
      }
    }) as never
    const [candidates, setCandidates] = createSignal(worktreeCandidates(3))
    const dispose = render(
      () => (
        <CleanupReview
          candidates={candidates()}
          run={run}
          mode="ask"
          onBack={() => undefined}
          onStop={() => undefined}
          onFinished={() => undefined}
          onOpenSettings={() => undefined}
        />
      ),
      container
    )
    const settled = async () => {
      for (let tick = 0; tick < 5; tick += 1) await settle()
      flush()
    }
    await settled()
    expect(container.textContent).toContain('Clean up 2 items')
    expect(container.textContent).toContain('A terminal is open in it')
    const row = [...container.querySelectorAll('.dev-resources__check-row')].find((item) =>
      item.textContent?.includes('worktree-0')
    )
    const box = row!.querySelector<HTMLElement>('input, [role="checkbox"]')!
    box.click()
    box.focus()
    flush()
    expect(document.activeElement).toBe(box)
    expect(container.textContent).toContain('Clean up 1 item')

    setCandidates(worktreeCandidates(3))
    flush()
    // The same row, so the keyboard stays where it was.
    expect(document.activeElement).toBe(box)
    expect(container.textContent).toContain('Clean up 1 item')
    expect(container.querySelector('[aria-label="Checking archived worktrees"]')).toBeNull()
    await settled()
    // Only the blocked one is asked about again, and it is free now.
    expect(planned).toEqual(['wt-0', 'wt-1', 'wt-2', 'wt-2'])
    expect(container.textContent).toContain('Clean up 2 items')
    expect(container.textContent).not.toContain('A terminal is open in it')
    dispose()
  })
})
