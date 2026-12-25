// The lead's jobs are read again every few seconds while it works: each keeps its row, and the
// keyboard its place on that row's buttons.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { DirectSessionHandoffControls } = await import('../src/chat/handoff-controls')

afterAll(() => GlobalRegistrator.unregister())

const off = { available: false, reason: 'Not available here.' }
/** One read of the lead: the same job, with a newer time. */
const read = (updatedAt: string) => ({
  mode: 'attached',
  label: 'Attached',
  description: '',
  holder: 'user',
  preserves: { generation: 1 },
  controls: {
    lead_stop: off,
    session_stop: off,
    handoff_to_lead: off,
    job_cancel: off,
    descendant_cancel: off,
  },
  childEvidence: {
    kind: 'complete',
    summary: 'One job.',
    rows: [
      {
        delegationId: 'delegation-1',
        role: 'reviewer',
        stateText: 'running',
        qualifiers: [],
        updatedAt,
        cancel: { available: true },
      },
    ],
  },
  childJobs: [],
})

test('a job read again keeps the focus on its Cancel job button', () => {
  const [view, setView] = createSignal(read('2026-12-25T10:00:00.000Z'))
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <DirectSessionHandoffControls view={view() as never} onCancelChild={() => undefined} />,
    host
  )
  try {
    flush()
    const cancel = host.querySelector<HTMLButtonElement>('[aria-label="Cancel job: reviewer"]')!
    cancel.focus()
    setView(read('2026-12-25T10:05:00.000Z'))
    flush()
    expect(host.textContent).toContain('10:05 UTC')
    expect(document.activeElement === cancel).toBe(true)
  } finally {
    dispose()
    host.remove()
  }
})
