/**
 * Warm timings and deterministic work counts for an Agent's memory with 1,000 facts: the section
 * and review card reuse unchanged entries/views, format each day once per mount, look up edits
 * without copying both lists, and keep row DOM when an unchanged read arrives.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiAgentMemoryEntry, ApiAgentMemoryReview } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { AgentMemorySection } = await import('../../src/agent-memory-section')
const { AgentMemoryReviewCard, conversationProposals } =
  await import('../../src/agent-memory-review-card')
const { agentMemoryViewOf } = await import('../../src/agent-memory-service')
const { findMemoryEntry, reconcileAgentMemoryView, reconcileMemoryEntries } =
  await import('../../src/agent-memory-projection')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agent = { id: 'agent-ada', name: 'Ada', keepsMemory: true } as AgentSummary
const MEMORY_COUNT = 1_000
const PROPOSAL_COUNT = 4

type Counts = { indexReads: number; iterations: number; lengths: number }
const resetCounts = (counts: Counts) => {
  counts.indexReads = 0
  counts.iterations = 0
  counts.lengths = 0
}
const tracked = (entries: readonly ApiAgentMemoryEntry[], counts: Counts) =>
  new Proxy(entries, {
    get(target, prop, receiver) {
      if (prop === Symbol.iterator) counts.iterations += 1
      else if (prop === 'length') counts.lengths += 1
      else if (typeof prop === 'string' && /^\d+$/.test(prop)) counts.indexReads += 1
      return Reflect.get(target, prop, receiver)
    },
  })

function makeMemory(count: number): ApiAgentMemoryEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const day = 1 + (index % 28)
    const month = 1 + (Math.floor(index / 28) % 12)
    const year = 2024 + (Math.floor(index / 336) % 2)
    const sourceKind = (['user', 'message', 'conversation', 'task', 'none'] as const)[index % 5]
    const source =
      sourceKind === 'none'
        ? undefined
        : sourceKind === 'user'
          ? { kind: 'user' as const, available: true }
          : sourceKind === 'message'
            ? { kind: 'message' as const, available: true, messageId: `msg-${index}` }
            : sourceKind === 'conversation'
              ? {
                  kind: 'conversation' as const,
                  available: index % 2 === 0,
                  title: `Planning session ${index}`,
                  channelId: index % 7 === 0 ? 'c1' : `c${index % 13}`,
                }
              : {
                  kind: 'task' as const,
                  available: true,
                  taskId: `t-${index}`,
                  title: `Task ${index}`,
                }
    return {
      id: `m-${index}`,
      agentId: 'agent-ada',
      text: `Fact number ${index} ${
        index % 9 === 0
          ? 'with a long detail that exceeds the excerpt limit used by row action labels'
          : 'short detail'
      }`,
      createdAt: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T12:00:00.000Z`,
      revision: 1 + (index % 4),
      status: 'active' as const,
      source,
    }
  })
}

function makeProposals(count: number, channelId: string): ApiAgentMemoryEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `p-${index}`,
    agentId: 'agent-ada',
    text: `Proposal ${index} about preferences`,
    createdAt: '2026-12-14T12:00:00.000Z',
    revision: 1,
    status: 'pending' as const,
    source: {
      kind: 'conversation' as const,
      available: true,
      channelId: index % 2 === 0 ? channelId : 'other',
      title: 'Chat',
    },
  }))
}

const cloneEntries = (entries: readonly ApiAgentMemoryEntry[]): ApiAgentMemoryEntry[] =>
  entries.map((entry) => ({
    ...entry,
    source: entry.source ? { ...entry.source } : undefined,
  }))

const until = async (condition: () => boolean, what: string, withinMs = 5_000) => {
  const deadline = performance.now() + withinMs
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const settle = async () => {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const timing = (samples: number[]) => {
  const sorted = samples.toSorted((left, right) => left - right)
  const median = sorted[Math.floor(sorted.length / 2)]!
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!
  return { median, p95 }
}
const report = (label: string, samples: number[]) => {
  const { median, p95 } = timing(samples)
  console.log(`${label}: median=${median.toFixed(2)}ms p95=${p95.toFixed(2)}ms`)
  return { median, p95 }
}

/** Counts Intl.DateTimeFormat#format calls while the body runs. */
const countDateFormatCalls = async (body: () => Promise<void>) => {
  const descriptor = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format')!
  let calls = 0
  Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
    configurable: true,
    get() {
      const bound = descriptor.get!.call(this) as (date: Date) => string
      return (date: Date) => {
        calls += 1
        return bound(date)
      }
    },
  })
  try {
    await body()
  } finally {
    Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', descriptor)
  }
  return calls
}

const rowElements = (root: Element) => [...root.querySelectorAll('[role="listitem"]')]
const sameElements = (left: Element[], right: Element[]) =>
  left.length === right.length && left.every((element, index) => element === right[index])

test('memory projections and service views avoid copies and broad scans', () => {
  const memory = makeMemory(MEMORY_COUNT)
  const proposals = makeProposals(PROPOSAL_COUNT, 'c1')
  const counts = { indexReads: 0, iterations: 0, lengths: 0 }
  const previousTracked = tracked(memory, counts)
  const next = cloneEntries(memory)

  const unchanged = reconcileMemoryEntries(previousTracked, next)
  expect(unchanged).toBe(previousTracked)
  expect(counts.iterations).toBe(0)
  expect(counts.indexReads).toBe(MEMORY_COUNT)
  expect(Math.max(counts.lengths, 1)).toBeLessThanOrEqual(2)

  const previousView = { memory: previousTracked, proposals: tracked(proposals, counts) }
  resetCounts(counts)
  const nextView = { memory: cloneEntries(memory), proposals: cloneEntries(proposals) }
  expect(reconcileAgentMemoryView(previousView, nextView)).toBe(previousView)
  expect(counts.iterations).toBe(0)
  expect(counts.indexReads).toBe(MEMORY_COUNT + PROPOSAL_COUNT)

  const changed = cloneEntries(memory)
  changed[500] = { ...changed[500]!, text: 'Changed fact' }
  const reconciled = reconcileMemoryEntries(memory, changed)
  expect(reconciled).not.toBe(memory)
  expect(reconciled[500]).toBe(changed[500])
  expect(reconciled[499]).toBe(memory[499])
  expect(reconciled[501]).toBe(memory[501])

  const removed = memory.filter((entry) => entry.id !== 'm-10')
  const withoutOne = reconcileMemoryEntries(memory, removed)
  expect(withoutOne).toHaveLength(MEMORY_COUNT - 1)
  expect(withoutOne[9]).toBe(memory[9])
  expect(withoutOne[10]).toBe(memory[11])

  const memoryView = { memory: tracked(memory, counts), proposals: tracked(proposals, counts) }
  resetCounts(counts)
  expect(findMemoryEntry(memoryView, 'm-900')?.id).toBe('m-900')
  expect(counts.iterations).toBe(0)
  expect(counts.indexReads).toBeLessThanOrEqual(MEMORY_COUNT + PROPOSAL_COUNT + 2)
  resetCounts(counts)
  expect(findMemoryEntry(memoryView, undefined)).toBeUndefined()
  expect(counts.indexReads).toBe(0)
  expect(counts.iterations).toBe(0)

  const filtered = conversationProposals(tracked(makeProposals(MEMORY_COUNT, 'c1'), counts), 'c1')
  expect(filtered).toHaveLength(500)
  expect(filtered[0]!.id).toBe('p-0')
  expect(filtered[1]!.id).toBe('p-2')

  const olderHost = { memory: [] }
  expect(agentMemoryViewOf(olderHost).proposals).toBe(agentMemoryViewOf(olderHost).proposals)
})

test('1,000-fact memory section keeps counts bounded and stays warm across mount, edit, review and save', async () => {
  const memory = makeMemory(MEMORY_COUNT)
  const proposals = makeProposals(PROPOSAL_COUNT, 'c1')
  const uniqueDays = new Set(
    [...memory, ...proposals].map((entry) => {
      const date = new Date(entry.createdAt)
      return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
    })
  ).size
  const counts: Counts = { indexReads: 0, iterations: 0, lengths: 0 }
  const viewOf = (
    nextMemory: readonly ApiAgentMemoryEntry[],
    nextProposals: readonly ApiAgentMemoryEntry[]
  ) => ({
    memory: tracked(cloneEntries(nextMemory), counts),
    proposals: tracked(cloneEntries(nextProposals), counts),
  })
  let state = { memory, proposals }
  const service = {
    list: async () => viewOf(state.memory, state.proposals),
    save: async (_agentId: string, text: string) => {
      state = {
        ...state,
        memory: [
          ...state.memory,
          {
            id: `m-new-${state.memory.length}`,
            agentId: 'agent-ada',
            text,
            createdAt: memory[0]!.createdAt,
            revision: 1,
            status: 'active' as const,
            source: { kind: 'user' as const, available: true },
          },
        ],
      }
      return viewOf(state.memory, state.proposals)
    },
    forget: async (_agentId: string, entryId: string) => {
      state = { ...state, memory: state.memory.filter((entry) => entry.id !== entryId) }
      return viewOf(state.memory, state.proposals)
    },
    edit: async (_agentId: string, entryId: string, text: string, revision: number) => {
      if (state.memory.some((entry) => entry.id === entryId && entry.text === text))
        return viewOf(state.memory, state.proposals)
      state = {
        ...state,
        memory: state.memory.map((entry) =>
          entry.id === entryId ? { ...entry, text, revision: revision + 1 } : entry
        ),
      }
      return viewOf(state.memory, state.proposals)
    },
    review: async (_agentId: string, entryId: string, review: ApiAgentMemoryReview) => {
      const proposal = state.proposals.find((entry) => entry.id === entryId)!
      state = {
        ...state,
        proposals: state.proposals.filter((entry) => entry.id !== entryId),
      }
      if (review.decision === 'accept') {
        state = {
          ...state,
          memory: [
            ...state.memory,
            { ...proposal, text: review.text ?? proposal.text, status: 'active' as const },
          ],
        }
      }
      return viewOf(state.memory, state.proposals)
    },
    reset: async () => {
      state = { memory: [], proposals: [] }
      return viewOf([], [])
    },
  }

  const host = document.createElement('div')
  document.body.append(host)
  let unsavedCheck: (() => boolean) | undefined
  const mountStart = performance.now()
  const mountFormats = await countDateFormatCalls(async () => {
    mounted.push(
      render(
        () => (
          <AgentMemorySection
            agent={agent}
            service={service}
            onUnsaved={(check) => {
              unsavedCheck = check
            }}
          />
        ),
        host
      )
    )
    await until(
      () => rowElements(host).length === MEMORY_COUNT + PROPOSAL_COUNT,
      'the first memory rows'
    )
  })
  const mountMs = performance.now() - mountStart
  console.log(`memory section mount: ${mountMs.toFixed(2)}ms`)
  expect(mountMs).toBeLessThan(5_000)
  expect(mountFormats).toBeLessThanOrEqual(uniqueDays)
  expect(mountFormats).toBeGreaterThan(0)
  expect(unsavedCheck).toBeDefined()

  const editorButton = (label: string) => {
    const row = host.querySelector('textarea[aria-label="Fact"]')!.closest('[role="listitem"]')!
    return [...row.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === label
    ) as HTMLButtonElement
  }

  // With one editor open, row DOM stays put; its checks reuse the found fact and read no list.
  resetCounts(counts)
  const selectionFormats = await countDateFormatCalls(async () => {
    const edit = host.querySelector<HTMLButtonElement>('[data-memory-edit="m-999"]')!
    edit.click()
    await until(() => host.querySelector('textarea[aria-label="Fact"]') !== null, 'the editor')
  })
  const openRows = rowElements(host)
  expect(openRows).toHaveLength(MEMORY_COUNT + PROPOSAL_COUNT)
  expect(selectionFormats).toBe(0)
  resetCounts(counts)
  for (let attempt = 0; attempt < 5; attempt += 1) expect(unsavedCheck!()).toBe(false)
  expect(counts.indexReads).toBe(0)
  expect(counts.iterations).toBe(0)
  const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Fact"]')!
  field.value = 'Fact number 999 edited'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  for (let attempt = 0; attempt < 5; attempt += 1) expect(unsavedCheck!()).toBe(true)
  expect(counts.indexReads).toBe(0)
  expect(counts.iterations).toBe(0)
  const cancel = editorButton('Cancel')
  cancel.click()
  await until(
    () => host.querySelector('textarea[aria-label="Fact"]') === null,
    'the editor to close'
  )
  expect(sameElements(rowElements(host), openRows)).toBe(true)

  // Warm selection timings.
  const openSamples: number[] = []
  const cancelSamples: number[] = []
  for (let sample = 0; sample < 5; sample += 1) {
    const edit = host.querySelector<HTMLButtonElement>('[data-memory-edit="m-998"]')!
    const openStart = performance.now()
    edit.click()
    await until(() => host.querySelector('textarea[aria-label="Fact"]') !== null, 'the editor')
    openSamples.push(performance.now() - openStart)
    const close = editorButton('Cancel')
    const cancelStart = performance.now()
    close.click()
    await until(
      () => host.querySelector('textarea[aria-label="Fact"]') === null,
      'the editor to close'
    )
    cancelSamples.push(performance.now() - cancelStart)
  }
  expect(report('memory edit open', openSamples).p95).toBeLessThan(1_000)
  expect(report('memory edit cancel', cancelSamples).p95).toBeLessThan(1_000)
  expect(sameElements(rowElements(host), openRows)).toBe(true)

  // Unchanged save: fresh equal entries reconcile to the same view, keeping every row node.
  const rowsBeforeUnchanged = rowElements(host)
  const unchangedStart = performance.now()
  host.querySelector<HTMLButtonElement>('[data-memory-edit="m-997"]')!.click()
  await until(() => host.querySelector('textarea[aria-label="Fact"]') !== null, 'the editor')
  resetCounts(counts)
  editorButton('Save').click()
  await until(
    () => host.querySelector('textarea[aria-label="Fact"]') === null,
    'the unchanged edit to close'
  )
  const unchangedMs = performance.now() - unchangedStart
  console.log(`memory unchanged save: ${unchangedMs.toFixed(2)}ms`)
  expect(unchangedMs).toBeLessThan(2_000)
  expect(counts.iterations).toBe(0)
  expect(counts.indexReads).toBeLessThanOrEqual(2 * (MEMORY_COUNT + PROPOSAL_COUNT) + 16)
  expect(sameElements(rowElements(host), rowsBeforeUnchanged)).toBe(true)

  // Changed edit save replaces only its row.
  const rowsBeforeChanged = rowElements(host)
  const editSaveSamples: number[] = []
  const changeFormats = await countDateFormatCalls(async () => {
    for (let sample = 0; sample < 3; sample += 1) {
      const target = `m-${996 - sample}`
      host.querySelector<HTMLButtonElement>(`[data-memory-edit="${target}"]`)!.click()
      await until(() => host.querySelector('textarea[aria-label="Fact"]') !== null, 'the editor')
      const editField = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Fact"]')!
      editField.value = `Fact ${target} rewritten`
      editField.dispatchEvent(new Event('input', { bubbles: true }))
      await settle()
      const start = performance.now()
      editorButton('Save').click()
      await until(
        () => host.querySelector('textarea[aria-label="Fact"]') === null,
        'the edit to save'
      )
      editSaveSamples.push(performance.now() - start)
    }
  })
  expect(changeFormats).toBe(0)
  expect(report('memory changed edit save', editSaveSamples).p95).toBeLessThan(2_000)
  const rowsAfterChanged = rowElements(host)
  expect(rowsAfterChanged).toHaveLength(rowsBeforeChanged.length)
  expect(rowsAfterChanged[PROPOSAL_COUNT + 996]).not.toBe(rowsBeforeChanged[PROPOSAL_COUNT + 996])
  expect(rowsAfterChanged[PROPOSAL_COUNT]).toBe(rowsBeforeChanged[PROPOSAL_COUNT])
  expect(rowsAfterChanged[PROPOSAL_COUNT + 990]).toBe(rowsBeforeChanged[PROPOSAL_COUNT + 990])
  expect(rowsAfterChanged[0]).toBe(rowsBeforeChanged[0])

  // Save a new fact: earlier rows keep their nodes and the new row is appended.
  const rowsBeforeSave = rowElements(host)
  const saveSamples: number[] = []
  const saveFormats = await countDateFormatCalls(async () => {
    for (let sample = 0; sample < 3; sample += 1) {
      const rememberSomething = [...host.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Remember something'
      ) as HTMLButtonElement
      rememberSomething.click()
      await until(
        () => host.querySelector('textarea:not([aria-label="Fact"])') !== null,
        'the draft field'
      )
      const draft = host.querySelector<HTMLTextAreaElement>('textarea:not([aria-label="Fact"])')!
      draft.value = `Saved fact ${sample}`
      draft.dispatchEvent(new Event('input', { bubbles: true }))
      const remember = [...host.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Remember'
      ) as HTMLButtonElement
      await until(() => !remember.disabled, 'Remember to enable')
      const start = performance.now()
      remember.click()
      await until(() => host.textContent?.includes(`Saved fact ${sample}`) === true, 'the new fact')
      saveSamples.push(performance.now() - start)
    }
  })
  expect(saveFormats).toBe(0)
  expect(report('memory save new fact', saveSamples).p95).toBeLessThan(2_000)
  const rowsAfterSave = rowElements(host)
  expect(rowsAfterSave).toHaveLength(rowsBeforeSave.length + 3)
  expect(rowsAfterSave[0]).toBe(rowsBeforeSave[0])
  expect(rowsAfterSave[5]).toBe(rowsBeforeSave[5])
  expect(rowsAfterSave[rowsBeforeSave.length - 1]).toBe(rowsBeforeSave[rowsBeforeSave.length - 1])

  // Reviewing proposals removes only their rows and keeps every fact row.
  const factRowsBeforeReview = rowElements(host).slice(PROPOSAL_COUNT)
  const reviewSamples: number[] = []
  for (let sample = 0; sample < 3; sample += 1) {
    const reject = [...host.querySelectorAll('button')].find((button) =>
      button.getAttribute('aria-label')?.startsWith('Reject: Proposal ')
    ) as HTMLButtonElement
    const label = reject.getAttribute('aria-label')!
    const start = performance.now()
    reject.click()
    await until(
      () =>
        ![...host.querySelectorAll('button')].some(
          (button) => button.getAttribute('aria-label') === label
        ),
      'the rejected proposal'
    )
    reviewSamples.push(performance.now() - start)
  }
  expect(report('memory review reject', reviewSamples).p95).toBeLessThan(2_000)
  expect(sameElements(rowElements(host).slice(1), factRowsBeforeReview)).toBe(true)
  expect(rowElements(host)).toHaveLength(1 + factRowsBeforeReview.length)
}, 20_000)

test('1,000-proposal review card keeps refresh and decisions bounded and rows stable', async () => {
  const allProposals = makeProposals(MEMORY_COUNT, 'c1')
  const counts: Counts = { indexReads: 0, iterations: 0, lengths: 0 }
  const viewOf = (next: readonly ApiAgentMemoryEntry[]) => ({
    memory: [],
    proposals: tracked(cloneEntries(next), counts),
  })
  let state = allProposals
  const service = {
    list: async () => viewOf(state),
    review: async (_agentId: string, entryId: string) => {
      state = state.filter((entry) => entry.id !== entryId)
      return viewOf(state)
    },
    save: async () => {
      throw new Error('not used')
    },
    forget: async () => {
      throw new Error('not used')
    },
    edit: async () => {
      throw new Error('not used')
    },
    reset: async () => {
      throw new Error('not used')
    },
  }
  const [channel, setChannel] = createSignal('c1')
  const [refreshKey, setRefreshKey] = createSignal(0)
  const host = document.createElement('div')
  document.body.append(host)
  const mountStart = performance.now()
  mounted.push(
    render(
      () => (
        <AgentMemoryReviewCard
          service={service}
          agentId="agent-ada"
          agentName="Ada"
          channelId={channel()}
          refreshKey={String(refreshKey())}
        />
      ),
      host
    )
  )
  await until(() => rowElements(host).length === 500, 'the card rows')
  const mountMs = performance.now() - mountStart
  console.log(`review card mount: ${mountMs.toFixed(2)}ms`)
  expect(mountMs).toBeLessThan(3_000)

  const rowsBeforeRefresh = rowElements(host)
  resetCounts(counts)
  const refreshStart = performance.now()
  for (let sample = 0; sample < 5; sample += 1) {
    setRefreshKey((value) => value + 1)
    await settle()
  }
  const refreshMs = (performance.now() - refreshStart) / 5
  console.log(`review card unchanged refresh: ${refreshMs.toFixed(2)}ms`)
  expect(refreshMs).toBeLessThan(200)
  expect(counts.iterations).toBe(0)
  expect(counts.indexReads).toBeLessThanOrEqual(5 * 2 * MEMORY_COUNT + 64)
  expect(sameElements(rowElements(host), rowsBeforeRefresh)).toBe(true)

  // Selection: another channel filters to its proposals in order.
  const switchStart = performance.now()
  setChannel('other')
  await until(
    () =>
      rowElements(host).length === 500 &&
      host.textContent?.includes('Proposal 1 about preferences') === true &&
      host.textContent?.includes('Proposal 0 about preferences') === false,
    'the other channel rows'
  )
  expect(performance.now() - switchStart).toBeLessThan(2_000)
  setChannel('c1')
  await until(
    () =>
      rowElements(host).length === 500 &&
      host.textContent?.includes('Proposal 0 about preferences') === true,
    'the first channel rows'
  )
  expect(sameElements(rowElements(host), rowsBeforeRefresh)).toBe(false)

  // Decisions reuse unchanged proposal objects and only remove the decided row.
  const decideSamples: number[] = []
  for (let sample = 0; sample < 3; sample += 1) {
    const rowsBefore = rowElements(host)
    const save = [...host.querySelectorAll('button')].find((button) =>
      button.getAttribute('aria-label')?.startsWith('Save: Proposal ')
    ) as HTMLButtonElement
    const label = save.getAttribute('aria-label')!
    const start = performance.now()
    save.click()
    await until(
      () =>
        ![...host.querySelectorAll('button')].some(
          (button) => button.getAttribute('aria-label') === label
        ),
      'the reviewed proposal'
    )
    decideSamples.push(performance.now() - start)
    const rowsAfter = rowElements(host)
    expect(rowsAfter).toHaveLength(rowsBefore.length - 1)
    expect(rowsAfter[0]).toBe(rowsBefore[1])
  }
  expect(report('review card decision', decideSamples).p95).toBeLessThan(2_000)
  expect(counts.iterations).toBe(0)
}, 20_000)
