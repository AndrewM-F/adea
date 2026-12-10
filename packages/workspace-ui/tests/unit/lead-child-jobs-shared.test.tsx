// The conversation's inline Child jobs block and the Threads panel read one lead turn's children
// from one shared read, so they can never disagree (issue: inline said "The lead has not started
// any child jobs." while Threads listed the researcher).
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { LeadChildJobs } = await import('../../src/lead-child-jobs')

let dispose: (() => void) | undefined
afterEach(() => {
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

test('a failed read still says the jobs could not be read', async () => {
  const client = {
    getLeadTurnChildren: async () => {
      throw new Error('offline')
    },
    cancelLeadTurnChild: async () => {
      throw new Error('not under test')
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <LeadChildJobs client={client as never} workspaceId="w" intentId="i-failed" live={false} />
    ),
    root
  )
  await until(
    () => blocks()[0]?.includes('Child jobs could not be read right now.') === true,
    'the read failure'
  )
  expect(blocks()[0]).toContain('Child jobs could not be read right now. Refresh to try again.')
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
