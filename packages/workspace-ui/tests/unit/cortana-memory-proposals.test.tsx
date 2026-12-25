import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { CortanaMemoryProposals } = await import('../../src/cortana-memory-proposals')
type View = import('../../src/cortana-add-on').CortanaProposalView

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const button = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

const view = (id: string, state: View['record']['state']): View => ({
  record: {
    proposal: {
      contract_version: 'cortana.memory-proposal.v1',
      proposal_id: id,
      mapping_ref: 'map_1',
      principal_ref: 'agent-a',
      project_ref: 'proj-a',
      idempotency_key: id,
      content_type: 'semantic',
      title: `Fact ${id}`,
      content: 'The release deploy runs from the staging host.',
      provenance: {},
      acl: ['proj-a'],
      created_at: '2026-10-31T00:00:00Z',
      expires_at: '2026-11-02T00:00:00Z',
      proposal_digest: 'c'.repeat(64),
    },
    state,
    updated_at: '2026-10-31T00:00:00Z',
  },
})

const mount = (props: Parameters<typeof CortanaMemoryProposals>[0]) => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <CortanaMemoryProposals {...props} />, root)
}

test('the owner saves or rejects a pending proposal', async () => {
  const decisions: string[] = []
  mount({
    proposals: [view('p1', { state: 'pending_approval' })],
    canDecide: true,
    onDecide: async (proposal, decision) => {
      decisions.push(`${proposal.record.proposal.proposal_id}:${decision}`)
    },
  })
  button('Save memory: Fact p1')!.click()
  await settle()
  button('Reject memory: Fact p1')!.click()
  await settle()
  expect(decisions).toEqual(['p1:approved', 'p1:rejected'])
})

test('a parked write offers a status check, never a second save', async () => {
  let reconciled = 0
  mount({
    proposals: [
      view('p2', { state: 'reconciliation_required', approver_ref: 'o', approval_ref: 'a' }),
    ],
    canDecide: true,
    onDecide: async () => undefined,
    onReconcile: async () => {
      reconciled += 1
    },
  })
  expect(button('Save memory: Fact p2')).toBeNull()
  button('Check whether it saved: Fact p2')!.click()
  await settle()
  expect(reconciled).toBe(1)
})

test('members see the queue read-only and failures say nothing changed', async () => {
  mount({ proposals: [view('p3', { state: 'pending_approval' })], canDecide: false })
  expect(button('Save memory: Fact p3')).toBeNull()
  expect(document.body.textContent).toContain('Waiting for the workspace owner.')
  dispose?.()
  document.body.innerHTML = ''
  mount({
    proposals: [view('p4', { state: 'pending_approval' })],
    canDecide: true,
    onDecide: async () => {
      throw new Error('boom')
    },
  })
  button('Save memory: Fact p4')!.click()
  await settle()
  expect(recordedToasts).toContainEqual({
    tone: 'error',
    title: 'That did not work. Nothing changed. Try again.',
  })
})

test('nothing renders when no proposal needs the owner', () => {
  mount({
    proposals: [
      view('p5', {
        state: 'applied',
        approver_ref: 'o',
        approval_ref: 'a',
        memory_id: 'm',
        memory_revision: 1,
      }),
    ],
    canDecide: true,
  })
  expect(document.querySelector('section')).toBeNull()
})

test('the hook reads the add-on, decides through it, and reads again after each action', async () => {
  const { createRoot } = await import('solid-js')
  const { useCortanaMemoryProposals } = await import('../../src/cortana-add-on')
  let queue: View[] = [view('p1', { state: 'pending_approval' })]
  const calls: string[] = []
  const service = {
    list: async () => {
      calls.push('list')
      return queue
    },
    decide: async (proposal: View, decision: 'approved' | 'rejected') => {
      calls.push(`decide:${proposal.record.proposal.proposal_id}:${decision}`)
      queue = []
    },
    reconcile: async () => {
      calls.push('reconcile')
      throw new Error('unreachable')
    },
  }
  let hook!: ReturnType<typeof useCortanaMemoryProposals>
  const stop = createRoot((done) => {
    hook = useCortanaMemoryProposals(service)
    return done
  })
  await settle()
  expect(hook.proposals().map((item) => item.record.proposal.proposal_id)).toEqual(['p1'])
  await hook.decide(hook.proposals()[0]!, 'approved')
  expect(hook.proposals()).toEqual([])
  await expect(hook.reconcile(view('p2', { state: 'reconciliation_required' }))).rejects.toThrow()
  expect(calls).toEqual(['list', 'decide:p1:approved', 'list', 'reconcile', 'list'])
  stop()
})

test('without a service the hook holds no proposals', async () => {
  const { createRoot } = await import('solid-js')
  const { useCortanaMemoryProposals } = await import('../../src/cortana-add-on')
  let hook!: ReturnType<typeof useCortanaMemoryProposals>
  const stop = createRoot((done) => {
    hook = useCortanaMemoryProposals(undefined)
    return done
  })
  await settle()
  expect(hook.proposals()).toEqual([])
  stop()
})

test('the hook follows a service the host offers later and withdraws', async () => {
  const { createRoot, createSignal } = await import('solid-js')
  const { useCortanaMemoryProposals } = await import('../../src/cortana-add-on')
  const service = {
    list: async () => [view('p1', { state: 'pending_approval' })],
    decide: async () => {},
    reconcile: async () => {},
  }
  const [offered, setOffered] = createSignal<typeof service | undefined>(undefined)
  let hook!: ReturnType<typeof useCortanaMemoryProposals>
  const stop = createRoot((done) => {
    hook = useCortanaMemoryProposals(offered)
    return done
  })
  await settle()
  expect(hook.proposals()).toEqual([])
  await expect(hook.decide(view('p1', { state: 'pending_approval' }), 'approved')).rejects.toThrow(
    'CORTANA_ADD_ON_INACTIVE'
  )
  setOffered(service)
  await settle()
  expect(hook.proposals().map((item) => item.record.proposal.proposal_id)).toEqual(['p1'])
  setOffered(undefined)
  await settle()
  expect(hook.proposals()).toEqual([])
  stop()
})

test('a change elsewhere in the host services leaves the proposals shown', async () => {
  const { createRoot, createSignal } = await import('solid-js')
  const { useCortanaMemoryProposals } = await import('../../src/cortana-add-on')
  let lists = 0
  const service = {
    // The second read never answers: whatever it was asked for, the list on screen has to stay.
    list: () =>
      ++lists === 1
        ? Promise.resolve([view('p1', { state: 'pending_approval' })])
        : new Promise<View[]>(() => {}),
    decide: async () => {},
    reconcile: async () => {},
  }
  // The desktop window hands its services out anew at any change, with the same one in them.
  const [services, setServices] = createSignal({ busy: false, service })
  let hook!: ReturnType<typeof useCortanaMemoryProposals>
  const stop = createRoot((done) => {
    hook = useCortanaMemoryProposals(() => services().service)
    return done
  })
  await settle()
  setServices({ busy: true, service })
  await settle()
  expect(hook.proposals().map((item) => item.record.proposal.proposal_id)).toEqual(['p1'])
  expect(lists).toBe(1)
  stop()
})

test('a failed read keeps the proposals it already showed, until the service is withdrawn', async () => {
  const { createRoot, createSignal } = await import('solid-js')
  const { useCortanaMemoryProposals } = await import('../../src/cortana-add-on')
  let reads = 0
  const service = {
    list: async () => {
      reads += 1
      if (reads > 1) throw new Error('unreachable')
      return [view('p1', { state: 'pending_approval' })]
    },
    decide: async () => {},
    reconcile: async () => {
      throw new Error('unreachable')
    },
  }
  const [offered, setOffered] = createSignal<typeof service | undefined>(service)
  let hook!: ReturnType<typeof useCortanaMemoryProposals>
  const stop = createRoot((done) => {
    hook = useCortanaMemoryProposals(offered)
    return done
  })
  await settle()
  await expect(hook.reconcile(view('p1', { state: 'pending_approval' }))).rejects.toThrow()
  await settle()
  expect(reads).toBe(2)
  expect(hook.proposals().map((item) => item.record.proposal.proposal_id)).toEqual(['p1'])
  // Another approver's service lists its own: this one's do not stay when its read fails.
  setOffered({ ...service })
  await settle()
  expect(hook.proposals()).toEqual([])
  stop()
})

test('a read that began before the decision does not bring the proposal back', async () => {
  const { createRoot, createSignal } = await import('solid-js')
  const { useCortanaMemoryProposals } = await import('../../src/cortana-add-on')
  const reads: ((views: View[]) => void)[] = []
  const service = {
    list: () => new Promise<View[]>((resolve) => reads.push(resolve)),
    decide: async () => {},
    reconcile: async () => {},
  }
  const [offered, setOffered] = createSignal<typeof service | undefined>(service)
  let hook!: ReturnType<typeof useCortanaMemoryProposals>
  const stop = createRoot((done) => {
    hook = useCortanaMemoryProposals(offered)
    return done
  })
  await settle()
  const pending = view('p1', { state: 'pending_approval' })
  const decided = hook.decide(pending, 'approved')
  await settle()
  reads[1]!([])
  await decided
  // The first read, slower than the decision, still names the proposal.
  reads[0]!([pending])
  await settle()
  expect(hook.proposals()).toEqual([])

  // Nor does one that answers after the add-on stopped.
  const again = hook.reconcile(pending)
  await settle()
  setOffered(undefined)
  await settle()
  reads[2]!([pending])
  await again
  await settle()
  expect(hook.proposals()).toEqual([])
  stop()
})

test('a refresh keeps the rows of the proposals it still lists', async () => {
  const { createSignal } = await import('solid-js')
  const [list, setList] = createSignal([
    view('p1', { state: 'pending_approval' }),
    view('p2', { state: 'pending_approval' }),
  ])
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => <CortanaMemoryProposals proposals={list()} canDecide onDecide={async () => undefined} />,
    root
  )
  const first = button('Save memory: Fact p1')!.closest('li')
  setList([
    view('p1', { state: 'pending_approval' }),
    view('p2', { state: 'pending_approval' }),
    view('p3', { state: 'pending_approval' }),
  ])
  await settle()
  expect(button('Save memory: Fact p1')!.closest('li')).toBe(first)
  expect(button('Save memory: Fact p3')).not.toBeNull()
})

test('a read that returns the same proposals keeps the list the hook shows', async () => {
  const { createRoot } = await import('solid-js')
  const { useCortanaMemoryProposals } = await import('../../src/cortana-add-on')
  const service = {
    list: async () => [view('p1', { state: 'pending_approval' })],
    decide: async () => {},
    reconcile: async () => {
      throw new Error('unreachable')
    },
  }
  let hook!: ReturnType<typeof useCortanaMemoryProposals>
  const stop = createRoot((done) => {
    hook = useCortanaMemoryProposals(service)
    return done
  })
  await settle()
  const shown = hook.proposals()
  // A failed action still reads the list again; the same proposals keep the same array.
  await expect(hook.reconcile(view('p1', { state: 'pending_approval' }))).rejects.toThrow()
  expect(hook.proposals()).toBe(shown)
  stop()
})

test('a double click on Save saves one memory, not the next that moves under it', async () => {
  const { createSignal } = await import('solid-js')
  const [list, setList] = createSignal([
    view('p5', { state: 'pending_approval' }),
    view('p6', { state: 'pending_approval' }),
  ])
  const saved: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <CortanaMemoryProposals
        proposals={list()}
        canDecide
        onDecide={async ({ record }) => {
          saved.push(record.proposal.proposal_id)
          setList((all) => all.filter((entry) => entry.record !== record))
        }}
      />
    ),
    root
  )
  for (const [id, detail] of [
    ['p5', 1],
    ['p6', 2],
  ] as const) {
    button(`Save memory: Fact ${id}`)!.dispatchEvent(
      new MouseEvent('click', { bubbles: true, detail })
    )
    await settle()
  }
  expect(saved).toEqual(['p5'])
})

test('deciding a proposal from the keyboard keeps the focus among the proposals', async () => {
  const { createSignal } = await import('solid-js')
  const [proposals, setProposals] = createSignal([
    view('p1', { state: 'pending_approval' }),
    view('p2', { state: 'pending_approval' }),
  ])
  let finish: (() => void) | undefined
  const root = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      <CortanaMemoryProposals
        proposals={proposals()}
        canDecide
        onDecide={() => new Promise<void>((resolve) => (finish = resolve))}
      />
    ),
    root
  )
  const save = button('Save memory: Fact p1')!
  save.focus()
  save.click()
  await settle()
  // A disabled button would drop the focus it holds.
  expect(save.getAttribute('aria-disabled')).toBe('true')
  expect(document.activeElement).toBe(save)
  setProposals((before) => before.slice(1))
  finish?.()
  await settle()
  expect(document.activeElement).toBe(button('Save memory: Fact p2'))
})
