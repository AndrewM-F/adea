import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { useLeadChildren } = await import('../../src/lead-children')
const { subagentProgress } = await import('../../src/agent-subtask-handoff')
type LeadChildJobsPort = import('../../src/lead-child-jobs-state').LeadChildJobsPort
type RuntimeEvent = import('@adea-ai/types/dev-runtime-wire').RuntimeEvent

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

test('a child the lead just started is read at once, not on the next poll', async () => {
  // The 2026-11-27 Mac cert (#4, row 1d): a child that ran for less than one 5 second poll was
  // only ever listed once it had completed, so its Cancel job never showed.
  let reads = 0
  let children: unknown[] = []
  const client = {
    cancelLeadTurnChild: async () => ({}),
    getLeadTurnChildren: async () => {
      reads += 1
      return {
        childObservations: {
          availability: 'available',
          children,
          totalChildren: children.length,
          complete: true,
        },
      }
    },
  } as unknown as LeadChildJobsPort
  const [observed, setObserved] = createSignal<string | undefined>('0')
  let hook: ReturnType<typeof useLeadChildren> | undefined
  const realSetInterval = globalThis.setInterval
  // No poll tick ever runs here: only the observation can bring the child in.
  globalThis.setInterval = (() => 0) as unknown as typeof setInterval
  try {
    dispose = render(() => {
      hook = useLeadChildren({
        client,
        workspaceId: () => 'workspace-1',
        intentId: () => 'intent-1',
        live: () => true,
        observed,
      })
      return null
    }, document.body)
  } finally {
    globalThis.setInterval = realSetInterval
  }
  await settle()
  expect(reads).toBe(1)
  expect(hook!.read()).toMatchObject({ availability: 'available', children: [] })

  // The lead's progress shows the child started: one read, and the running child is listed.
  children = [{ delegationId: 'dlg_1', role: 'researcher', state: 'running' }]
  setObserved('1')
  await settle()
  expect(reads).toBe(2)
  expect(hook!.read()).toMatchObject({ children: [{ delegationId: 'dlg_1', state: 'running' }] })

  // The same observation again reads nothing more.
  setObserved('1')
  await settle()
  expect(reads).toBe(2)
})

const event = (kind: string) => ({ kind, payload: {} }) as unknown as RuntimeEvent

test('counts the child observations in the lead progress, and nothing else', () => {
  expect(subagentProgress([])).toBe('0')
  expect(
    subagentProgress([
      event('tool.started'),
      event('subagent.observed'),
      event('text.delta'),
      event('subagent.observed'),
    ])
  ).toBe('2')
})
