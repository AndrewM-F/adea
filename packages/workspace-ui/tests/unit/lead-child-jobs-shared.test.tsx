// The conversation's inline Child jobs block and the Threads panel read one lead turn's children
// from one shared read, so they can never disagree (issue: inline said "The lead has not started
// any child jobs." while Threads listed the researcher).
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { LeadChildJobs } = await import('../../src/lead-child-jobs')

let dispose: (() => void) | undefined
afterEach(() => {
  clearRecordedToasts()
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { promisesSettled, until } = await import('./until')

const researcher = {
  delegationId: 'dlg_1',
  role: 'researcher',
  state: 'running',
  awaitingInput: false,
  stopRequested: false,
  revision: 1,
}
const page = (children: readonly unknown[]) => ({
  childObservations: {
    availability: 'available',
    children,
    totalChildren: children.length,
    complete: true,
  },
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

const blocks = () =>
  [...document.querySelectorAll('[aria-label="Lead child jobs"]')].map(
    (block) => block.textContent ?? ''
  )

test('blocks mounted in one run share one read, and both show its answer', async () => {
  // The two blocks ask for the same turn in one synchronous run: one read is sent for both.
  const answer = deferred<unknown>()
  let asked = 0
  const client = {
    getLeadTurnChildren: () => {
      asked += 1
      return answer.promise
    },
    cancelLeadTurnChild: async () => {
      throw new Error('not under test')
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <>
        <LeadChildJobs client={client as never} workspaceId="w" intentId="i-shared" live={false} />
        <LeadChildJobs client={client as never} workspaceId="w" intentId="i-shared" live={false} />
      </>
    ),
    root
  )
  answer.resolve(page([researcher]))
  await until(
    () => blocks().length === 2 && blocks().every((text) => text.includes('researcher')),
    'both blocks showing the child'
  )
  expect(asked).toBe(1)
  await promisesSettled()
  for (const text of blocks()) {
    expect(text).toContain('researcher')
    expect(text).not.toContain('The lead has not started any child jobs.')
  }
})

const failing = {
  getLeadTurnChildren: async () => {
    throw new Error('offline')
  },
  cancelLeadTurnChild: async () => {
    throw new Error('not under test')
  },
}
const FAILED = 'Child jobs could not be read right now. Refresh to try again.'

test('a failed read of a running lead says so in a toast, never inline', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <LeadChildJobs client={failing as never} workspaceId="w" intentId="i-failed" live={false} />
    ),
    root
  )
  await until(() => recordedTitles().includes(FAILED), 'the read failure toast')
  expect(blocks()[0]).not.toContain('could not be read')
  expect(document.querySelector('[aria-label="Refresh jobs"]')).not.toBeNull()
})

test('a finished lead whose machine refuses child reads shows nothing and no error', async () => {
  // A device Pi host retires a finished turn's intent and refuses its child reads (CP
  // `PI_LEAD_UNAVAILABLE`), which Adea answers as RUNTIME_UNAVAILABLE (Dec 20 omarchy run).
  const refused = {
    getLeadTurnChildren: async () => ({
      childObservations: { availability: 'unavailable', reasonCode: 'RUNTIME_UNAVAILABLE' },
    }),
    cancelLeadTurnChild: async () => {
      throw new Error('not under test')
    },
  }
  let asked = false
  const counted = {
    ...refused,
    getLeadTurnChildren: async () => {
      asked = true
      return refused.getLeadTurnChildren()
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <LeadChildJobs
        client={counted as never}
        workspaceId="w"
        intentId="i-retired-without-jobs"
        live={false}
        ended
      />
    ),
    root
  )
  await until(() => asked, 'the read')
  await promisesSettled()
  expect(blocks()).toEqual([])
  expect(recordedTitles()).toEqual([])
})

test('jobs read while the lead ran stay listed when a later read is refused', async () => {
  let call = 0
  const client = {
    getLeadTurnChildren: async () =>
      call++ === 0
        ? page([researcher])
        : { childObservations: { availability: 'unavailable', reasonCode: 'RUNTIME_UNAVAILABLE' } },
    cancelLeadTurnChild: async () => {
      throw new Error('not under test')
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => <LeadChildJobs client={client as never} workspaceId="w" intentId="i-kept" live={false} />,
    root
  )
  await until(() => blocks()[0]?.includes('researcher') === true, 'the first list')
  document.querySelector<HTMLButtonElement>('button[aria-label="Refresh jobs"]')!.click()
  await until(() => call === 2, 'the refused read')
  await promisesSettled()
  expect(blocks()[0]).toContain('researcher')
  expect(recordedTitles()).toEqual([])
})

test('a lead not yet running explains itself inline, not as an error', async () => {
  const client = {
    getLeadTurnChildren: async () => ({
      childObservations: { availability: 'unavailable', reasonCode: 'NOT_DISPATCHED' },
    }),
    cancelLeadTurnChild: async () => {
      throw new Error('not under test')
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <LeadChildJobs client={client as never} workspaceId="w" intentId="i-early" live={false} />
    ),
    root
  )
  await until(
    () => blocks()[0]?.includes('Child jobs appear once the lead turn is running.') === true,
    'the explanation'
  )
  expect(recordedTitles()).toEqual([])
})

test('an answer that took longer than the next poll still lands', async () => {
  const slow = deferred<unknown>()
  const hung = deferred<unknown>()
  let call = 0
  const client = {
    getLeadTurnChildren: () => (call++ === 0 ? slow.promise : hung.promise),
    cancelLeadTurnChild: async () => {
      throw new Error('not under test')
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => <LeadChildJobs client={client as never} workspaceId="w" intentId="i-slow" live={false} />,
    root
  )
  // A second refresh is asked while the first is outstanding and never answers: the first answer
  // is not thrown away for being superseded.
  await promisesSettled()
  document.querySelector<HTMLButtonElement>('button[aria-label="Refresh jobs"]')!.click()
  expect(call).toBe(2)
  slow.resolve(page([researcher]))
  await until(() => blocks()[0]?.includes('researcher') === true, 'the slow answer')
})

test('same-turn synchronous reads from different clients remain independent', async () => {
  const { readLeadChildren } = await import('../../src/lead-child-reads')
  const calls: string[] = []
  const makeClient = (name: string) => ({
    getLeadTurnChildren: async () => {
      calls.push(name)
      return page([])
    },
    cancelLeadTurnChild: async () => {
      throw new Error('not under test')
    },
  })
  const first = makeClient('one')
  const second = makeClient('two')
  await Promise.all([
    readLeadChildren(first as never, 'w-distinct', 'i-distinct'),
    readLeadChildren(first as never, 'w-distinct', 'i-distinct'),
    readLeadChildren(second as never, 'w-distinct', 'i-distinct'),
  ])
  expect(calls).toEqual(['one', 'two'])
})
