import { expect, test } from 'bun:test'
import { createRoot } from 'solid-js'
import {
  CORTANA_ADD_ON_ENTRY_ID,
  cortanaAddOnManifestDigest,
  proposalsNeedingOwner,
  resolveAddOnActivation,
  trustedFirstPartyAddOns,
  useCortanaMemoryProposals,
  type CortanaAddOnManifest,
  type CortanaMemoryProposalService,
  type CortanaProposalView,
} from '../../src/cortana-add-on'
import type { WorkspacePlugin } from '../../src/platform'

const COUNT = 320
const pad = (value: number) => String(value).padStart(3, '0')
const permissions = [...trustedFirstPartyAddOns[CORTANA_ADD_ON_ENTRY_ID]!.requestedPermissions]

function makeView(index: number): CortanaProposalView {
  const states: CortanaProposalView['record']['state'][] = [
    { state: 'pending_approval' },
    {
      state: 'applied',
      approver_ref: 'octy-hq',
      approval_ref: `approval-${index}`,
      memory_id: `memory-${index}`,
      memory_revision: 3,
    },
    { state: 'rejected', approver_ref: 'octy-hq', approval_ref: `approval-${index}` },
    { state: 'expired' },
    {
      state: 'reconciliation_required',
      approver_ref: 'octy-hq',
      approval_ref: `approval-${index}`,
    },
    { state: 'write_refused', approver_ref: 'octy-hq', approval_ref: `approval-${index}` },
  ]
  return {
    record: {
      proposal: {
        contract_version: 'cortana.memory-proposal.v1',
        proposal_id: `mwp_${pad(index)}`,
        mapping_ref: `map_${index % 3}`,
        principal_ref: 'agent-a',
        project_ref: `proj-${index % 17}`,
        idempotency_key: `turn-${index}`,
        content_type: 'semantic',
        title: `Release fact ${pad(index)}`,
        content: `Proposal ${pad(index)}: the release deploy for workspace project-${index % 17} runs from staging host staging-${index % 5}, using the approved rollout checklist and keeping the previous revision ready for rollback. ${'Detail paragraph describing provenance, reviewers, checks and evidence. '.repeat(12)}`,
        provenance: {
          turn: `turn-${index}`,
          source: 'agent-turn',
          refs: [`file-${index % 40}`, `doc-${index % 11}`],
          nested: { at: `2026-10-31T00:${pad(index % 60)}:00Z`, confidence: (index % 10) / 10 },
        },
        acl: [`proj-${index % 17}`, 'workspace'],
        created_at: '2026-10-31T00:00:00Z',
        expires_at: '2026-11-02T00:00:00Z',
        proposal_digest: 'b'.repeat(64),
      },
      state: states[index % states.length]!,
      updated_at: '2026-10-31T00:00:00Z',
    },
    ...(index % 4 === 0
      ? { effect: { status: (index % 8 === 0 ? 'pending' : 'applied') as 'pending' | 'applied' } }
      : {}),
  }
}

const base = Array.from({ length: COUNT }, (_, index) => makeView(index))

type Mutable<T> = T extends readonly (infer Item)[]
  ? Mutable<Item>[]
  : T extends object
    ? { -readonly [K in keyof T]: Mutable<T[K]> }
    : T

const cloneBase = () => structuredClone(base) as unknown as Mutable<CortanaProposalView[]>

const micro = async () => {
  for (let index = 0; index < 12; index += 1) await Promise.resolve()
}
const flush = async () => {
  await micro()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  await micro()
}

function makeService(initial: readonly CortanaProposalView[]) {
  const state = {
    queue: initial,
    calls: [] as string[],
    onDecide: undefined as (() => void) | undefined,
  }
  const service: CortanaMemoryProposalService = {
    list: async () => state.queue,
    decide: async (view, decision) => {
      state.calls.push(`decide:${view.record.proposal.proposal_id}:${decision}`)
      state.onDecide?.()
    },
    reconcile: async (view) => {
      state.calls.push(`reconcile:${view.record.proposal.proposal_id}`)
    },
  }
  return { service, state }
}

async function mountHook(service: CortanaMemoryProposalService) {
  let hook!: ReturnType<typeof useCortanaMemoryProposals>
  const stop = createRoot((done) => {
    hook = useCortanaMemoryProposals(service)
    return done
  })
  await flush()
  return { hook, stop }
}

function captureIntervals() {
  type Handle = number
  const callbacks = new Map<Handle, () => void>()
  let next = 1
  const savedSetInterval = globalThis.setInterval
  const savedClearInterval = globalThis.clearInterval
  globalThis.setInterval = ((callback: () => void) => {
    const handle = next++
    callbacks.set(handle, callback)
    return handle as unknown as ReturnType<typeof setInterval>
  }) as unknown as typeof setInterval
  globalThis.clearInterval = ((handle: Handle) => {
    callbacks.delete(handle)
  }) as unknown as typeof clearInterval
  return {
    tick() {
      const callback = [...callbacks.values()].at(-1)
      if (!callback) throw new Error('no poll interval registered')
      callback()
    },
    restore() {
      globalThis.setInterval = savedSetInterval
      globalThis.clearInterval = savedClearInterval
      callbacks.clear()
    },
  }
}

type Counters = {
  jsonStringifyCalls: number
  jsonStringifyChars: number
  jsonParseCalls: number
  sortCalls: number
  sortOperands: number
  filterCalls: number
  filterOperands: number
  objectKeysCalls: number
  objectKeysEntries: number
  fromEntriesCalls: number
  mapCalls: number
  textEncoderEncodeCalls: number
}

function instrumentOperations() {
  const counters: Counters = {
    jsonStringifyCalls: 0,
    jsonStringifyChars: 0,
    jsonParseCalls: 0,
    sortCalls: 0,
    sortOperands: 0,
    filterCalls: 0,
    filterOperands: 0,
    objectKeysCalls: 0,
    objectKeysEntries: 0,
    fromEntriesCalls: 0,
    mapCalls: 0,
    textEncoderEncodeCalls: 0,
  }
  const originalStringify = JSON.stringify
  const originalParse = JSON.parse
  const originalSort = Array.prototype.sort
  const originalToSorted = Array.prototype.toSorted
  const originalFilter = Array.prototype.filter
  const originalMap = Array.prototype.map
  const originalKeys = Object.keys
  const originalFromEntries = Object.fromEntries
  const originalEncode = TextEncoder.prototype.encode

  JSON.stringify = function (...args: Parameters<typeof JSON.stringify>) {
    counters.jsonStringifyCalls += 1
    const output = originalStringify.apply(JSON, args)
    if (typeof output === 'string') counters.jsonStringifyChars += output.length
    return output
  } as typeof JSON.stringify
  JSON.parse = function (...args: Parameters<typeof JSON.parse>) {
    counters.jsonParseCalls += 1
    return originalParse.apply(JSON, args)
  } as typeof JSON.parse
  // oxlint-disable-next-line no-extend-native
  Array.prototype.sort = function (this: unknown[], ...args: unknown[]) {
    counters.sortCalls += 1
    counters.sortOperands += this.length
    return originalSort.apply(this, args as never)
  } as typeof Array.prototype.sort
  // oxlint-disable-next-line no-extend-native
  Array.prototype.toSorted = function (this: unknown[], ...args: unknown[]) {
    counters.sortCalls += 1
    counters.sortOperands += this.length
    return originalToSorted.apply(this, args as never)
  } as typeof Array.prototype.toSorted
  // oxlint-disable-next-line no-extend-native
  Array.prototype.filter = function (this: unknown[], ...args: unknown[]) {
    counters.filterCalls += 1
    counters.filterOperands += this.length
    return originalFilter.apply(this, args as never)
  } as typeof Array.prototype.filter
  // oxlint-disable-next-line no-extend-native
  Array.prototype.map = function (this: unknown[], ...args: unknown[]) {
    counters.mapCalls += 1
    return originalMap.apply(this, args as never)
  } as typeof Array.prototype.map
  Object.keys = function (value: object) {
    const keys = originalKeys(value)
    counters.objectKeysCalls += 1
    counters.objectKeysEntries += keys.length
    return keys
  } as typeof Object.keys
  Object.fromEntries = function (value: Iterable<readonly [PropertyKey, unknown]>) {
    counters.fromEntriesCalls += 1
    return originalFromEntries(value)
  } as typeof Object.fromEntries
  TextEncoder.prototype.encode = function (this: TextEncoder, input?: string) {
    counters.textEncoderEncodeCalls += 1
    return originalEncode.call(this, input)
  } as typeof TextEncoder.prototype.encode

  return {
    counters,
    restore() {
      JSON.stringify = originalStringify
      JSON.parse = originalParse
      // oxlint-disable-next-line no-extend-native
      Array.prototype.sort = originalSort
      // oxlint-disable-next-line no-extend-native
      Array.prototype.toSorted = originalToSorted
      // oxlint-disable-next-line no-extend-native
      Array.prototype.filter = originalFilter
      // oxlint-disable-next-line no-extend-native
      Array.prototype.map = originalMap
      Object.keys = originalKeys
      Object.fromEntries = originalFromEntries
      TextEncoder.prototype.encode = originalEncode
    },
  }
}

const expectNoSerializationOrScanWork = (counters: Counters) => {
  expect(counters.jsonStringifyCalls).toBe(0)
  expect(counters.jsonStringifyChars).toBe(0)
  expect(counters.jsonParseCalls).toBe(0)
  expect(counters.sortCalls).toBe(0)
  expect(counters.sortOperands).toBe(0)
  expect(counters.filterCalls).toBe(0)
  expect(counters.filterOperands).toBe(0)
  expect(counters.objectKeysCalls).toBe(0)
  expect(counters.objectKeysEntries).toBe(0)
  expect(counters.fromEntriesCalls).toBe(0)
  expect(counters.mapCalls).toBe(0)
  expect(counters.textEncoderEncodeCalls).toBe(0)
}

test('a 320-proposal load and unchanged fresh poll keep the list without JSON, sorts or key-array scans', async () => {
  const intervals = captureIntervals()
  let stop: (() => void) | undefined
  try {
    const initial = structuredClone(base)
    const freshPoll = structuredClone(base)
    const { service, state } = makeService(initial)
    let hook!: ReturnType<typeof useCortanaMemoryProposals>
    const loadOps = instrumentOperations()
    try {
      stop = createRoot((done) => {
        hook = useCortanaMemoryProposals(service)
        return done
      })
      await flush()
    } finally {
      loadOps.restore()
    }
    expect(hook.proposals()).toEqual(initial)
    expect(hook.proposals()).toHaveLength(COUNT)
    expectNoSerializationOrScanWork(loadOps.counters)

    const shown = hook.proposals()
    state.queue = freshPoll
    const pollOps = instrumentOperations()
    try {
      intervals.tick()
      await micro()
    } finally {
      pollOps.restore()
    }
    expect(hook.proposals()).toBe(shown)
    expectNoSerializationOrScanWork(pollOps.counters)
  } finally {
    stop?.()
    intervals.restore()
  }
})

test('the owner queue projection remains one linear scan in host order without serialization', () => {
  const shown = structuredClone(base)
  const expected = base
    .filter(
      (view) =>
        view.record.state.state === 'pending_approval' ||
        view.record.state.state === 'reconciliation_required'
    )
    .map((view) => view.record.proposal.proposal_id)
  const ops = instrumentOperations()
  let selected: CortanaProposalView[]
  try {
    selected = proposalsNeedingOwner(shown)
  } finally {
    ops.restore()
  }
  expect(selected.map((view) => view.record.proposal.proposal_id)).toEqual(expected)
  expect(selected).toHaveLength(107)
  expect(ops.counters.filterCalls).toBe(1)
  expect(ops.counters.filterOperands).toBe(COUNT)
  expect(ops.counters.jsonStringifyCalls).toBe(0)
  expect(ops.counters.sortCalls).toBe(0)
  expect(ops.counters.objectKeysCalls).toBe(0)
  expect(ops.counters.jsonParseCalls).toBe(0)
})

const mutations: Array<{ name: string; mutate(next: Mutable<CortanaProposalView[]>): void }> = [
  {
    name: 'content',
    mutate: (next) => {
      next[0]!.record.proposal.content += ' changed'
    },
  },
  {
    name: 'title',
    mutate: (next) => {
      next[0]!.record.proposal.title += ' changed'
    },
  },
  {
    name: 'proposal digest',
    mutate: (next) => {
      next[0]!.record.proposal.proposal_digest = 'c'.repeat(64)
    },
  },
  {
    name: 'acl',
    mutate: (next) => {
      next[0]!.record.proposal.acl[0] = 'other-project'
    },
  },
  {
    name: 'nested provenance',
    mutate: (next) => {
      const provenance = structuredClone(next[0]!.record.proposal.provenance) as {
        nested: { confidence: number }
      }
      provenance.nested.confidence = 0.99
      next[0]!.record.proposal.provenance = provenance
    },
  },
  {
    name: 'provenance array',
    mutate: (next) => {
      const provenance = structuredClone(next[0]!.record.proposal.provenance) as {
        refs: string[]
      }
      provenance.refs = ['changed-ref']
      next[0]!.record.proposal.provenance = provenance
    },
  },
  {
    name: 'proposal fields',
    mutate: (next) => {
      next[0]!.record.proposal.mapping_ref = 'map_changed'
    },
  },
  {
    name: 'updated_at',
    mutate: (next) => {
      next[0]!.record.updated_at = '2026-11-01T00:00:00Z'
    },
  },
  {
    name: 'pending to approved state',
    mutate: (next) => {
      next[0]!.record.state = {
        state: 'approved',
        approver_ref: 'octy-hq',
        approval_ref: 'approval-changed',
      }
    },
  },
  {
    name: 'applied memory revision',
    mutate: (next) => {
      const applied = next.find((view) => view.record.state.state === 'applied')!
      ;(applied.record.state as { memory_revision: number }).memory_revision += 1
    },
  },
  {
    name: 'effect status',
    mutate: (next) => {
      const affected = next.find((view) => view.effect)!
      affected.effect = { status: affected.effect?.status === 'pending' ? 'applied' : 'pending' }
    },
  },
  {
    name: 'effect added or removed',
    mutate: (next) => {
      const without = next.find((view) => view.effect === undefined)!
      without.effect = { status: 'pending' }
      const withEffect = next.find((view) => view.effect !== undefined && view !== without)!
      delete withEffect.effect
    },
  },
]

test('every proposal field, state field, provenance change and effect change still updates the list', async () => {
  const { service, state } = makeService(structuredClone(base))
  const { hook, stop } = await mountHook(service)
  try {
    for (const mutation of mutations) {
      const next = cloneBase()
      mutation.mutate(next)
      state.queue = next as unknown as CortanaProposalView[]
      const before = hook.proposals()
      await hook.reconcile(before[0]!, 'approved')
      expect(hook.proposals()).not.toBe(before)
      expect(hook.proposals()).toEqual(next as unknown as CortanaProposalView[])
    }
  } finally {
    stop()
  }
})

test('a changed refresh reuses unchanged proposals, follows host order, and handles add and remove without JSON', async () => {
  const { service, state } = makeService(structuredClone(base))
  const { hook, stop } = await mountHook(service)
  try {
    const initial = hook.proposals()
    const updated = cloneBase()
    updated[COUNT - 1]!.record.proposal.content += ' updated'
    state.queue = updated as unknown as CortanaProposalView[]
    const updateOps = instrumentOperations()
    try {
      await hook.reconcile(initial[0]!, 'approved')
    } finally {
      updateOps.restore()
    }
    const afterUpdate = hook.proposals()
    expect(afterUpdate).not.toBe(initial)
    expect(afterUpdate).toHaveLength(COUNT)
    expect(afterUpdate[0]).toBe(initial[0])
    expect(afterUpdate[COUNT - 2]).toBe(initial[COUNT - 2])
    expect(afterUpdate[COUNT - 1]).not.toBe(initial[COUNT - 1])
    expect(afterUpdate[COUNT - 1]!.record.proposal.content).toEndWith(' updated')
    expectNoSerializationOrScanWork(updateOps.counters)

    const reordered = cloneBase().toReversed()
    state.queue = reordered as unknown as CortanaProposalView[]
    await hook.reconcile(afterUpdate[0]!, 'approved')
    expect(hook.proposals().map((view) => view.record.proposal.proposal_id)).toEqual(
      reordered.map((view) => view.record.proposal.proposal_id)
    )
    expect(hook.proposals()).toEqual(reordered as unknown as CortanaProposalView[])

    const beforeAdd = hook.proposals()
    const added = cloneBase()
    added.push(makeView(COUNT) as unknown as Mutable<CortanaProposalView>)
    state.queue = added as unknown as CortanaProposalView[]
    const addOps = instrumentOperations()
    try {
      await hook.reconcile(beforeAdd[0]!, 'approved')
    } finally {
      addOps.restore()
    }
    const afterAdd = hook.proposals()
    expect(afterAdd).toHaveLength(COUNT + 1)
    expect(afterAdd.map((view) => view.record.proposal.proposal_id)).toEqual(
      added.map((view) => view.record.proposal.proposal_id)
    )
    expect(afterAdd[0]).toBe(
      beforeAdd.find(
        (view) => view.record.proposal.proposal_id === afterAdd[0]!.record.proposal.proposal_id
      )
    )
    expect(afterAdd[COUNT]!.record.proposal.proposal_id).toBe(`mwp_${pad(COUNT)}`)
    expect(addOps.counters.jsonStringifyCalls).toBe(0)
    expect(addOps.counters.sortCalls).toBe(0)
    expect(addOps.counters.jsonParseCalls).toBe(0)

    const removed = cloneBase().slice(1)
    state.queue = removed as unknown as CortanaProposalView[]
    await hook.reconcile(afterAdd[0]!, 'approved')
    expect(hook.proposals()).toHaveLength(COUNT - 1)
    expect(hook.proposals().map((view) => view.record.proposal.proposal_id)).toEqual(
      removed.map((view) => view.record.proposal.proposal_id)
    )
  } finally {
    stop()
  }
})

test('a decide action refreshes only changed records without serialization or scan work', async () => {
  const pending = cloneBase()
  pending[0]!.record.state = { state: 'pending_approval' }
  const approved = cloneBase()
  approved[0]!.record.state = {
    state: 'approved',
    approver_ref: 'octy-hq',
    approval_ref: 'approval-action',
  }
  const { service, state } = makeService(pending as unknown as CortanaProposalView[])
  state.onDecide = () => {
    state.queue = approved as unknown as CortanaProposalView[]
  }
  const { hook, stop } = await mountHook(service)
  try {
    const initial = hook.proposals()
    const ops = instrumentOperations()
    try {
      await hook.decide(initial[0]!, 'approved')
    } finally {
      ops.restore()
    }
    expect(state.calls).toEqual(['decide:mwp_000:approved'])
    expect(hook.proposals()).not.toBe(initial)
    expect(hook.proposals()[0]!.record.state).toEqual({
      state: 'approved',
      approver_ref: 'octy-hq',
      approval_ref: 'approval-action',
    })
    expect(hook.proposals()[1]).toBe(initial[1])
    expectNoSerializationOrScanWork(ops.counters)
  } finally {
    stop()
  }
})

const plugin = (requestedPermissions: readonly string[]): WorkspacePlugin =>
  ({
    installed: true,
    sourceRevision: 'rev-1',
    installationPlan: {
      planVersion: 2,
      strategy: 'component-adapter',
      compatibility: 'full',
      allowedToActivate: false,
      approvalRequired: true,
    },
    appSurface: {
      bundledEntryId: CORTANA_ADD_ON_ENTRY_ID,
      requestedPermissions,
      digest: 'a'.repeat(64),
    },
  }) as unknown as WorkspacePlugin

test('activation permission matching stays order-insensitive, fail-closed, and allocation-free', () => {
  const duplicate = [...permissions.slice(0, permissions.length - 1), permissions[0]!]
  const valid = plugin(permissions.toReversed())
  const invalid = [
    plugin(permissions.slice(1)),
    plugin(duplicate),
    plugin([...permissions, 'extra']),
  ]
  const ops = instrumentOperations()
  const results: unknown[] = []
  const invalidResults: unknown[] = []
  try {
    for (let index = 0; index < 32; index += 1) results.push(resolveAddOnActivation(valid))
    for (const entry of invalid) invalidResults.push(resolveAddOnActivation(entry))
  } finally {
    ops.restore()
  }
  for (const result of results)
    expect(result).toEqual({
      status: 'activatable',
      entryId: CORTANA_ADD_ON_ENTRY_ID,
      requestedPermissions: permissions,
    })
  for (const result of invalidResults)
    expect(result).toEqual({ status: 'activation-unavailable', reason: 'integrity-failure' })
  expect(ops.counters.sortCalls).toBe(0)
  expect(ops.counters.sortOperands).toBe(0)
  expect(ops.counters.jsonStringifyCalls).toBe(0)
  expect(ops.counters.objectKeysCalls).toBe(0)
  expect(ops.counters.jsonParseCalls).toBe(0)
})

test('manifest digest keeps the field-ordered protocol JSON with one encode and no intermediate arrays', async () => {
  const manifest: CortanaAddOnManifest = {
    contract_version: 'cortana.addon.v1',
    entry_id: CORTANA_ADD_ON_ENTRY_ID,
    product: 'Cortana',
    version: '1.2.3',
    artifact_digest: 'a'.repeat(64),
    provider_contract_version: 'cortana.provider.v1',
    context_contract_version: 'cortana.context.v1',
    memory_proposal_contract_version: 'cortana.memory-proposal.v1',
    requested_permissions: permissions,
    transports: ['direct_local'],
    install_kind: 'managed-data-dir',
    data_location: 'addons/cortana',
    required: false,
  }
  const ops = instrumentOperations()
  let digest = ''
  try {
    digest = await cortanaAddOnManifestDigest(manifest)
  } finally {
    ops.restore()
  }
  expect(digest).toMatch(/^[0-9a-f]{64}$/)
  expect(ops.counters.jsonStringifyCalls).toBe(1)
  expect(ops.counters.jsonStringifyChars).toBeGreaterThan(0)
  expect(ops.counters.textEncoderEncodeCalls).toBe(1)
  expect(ops.counters.fromEntriesCalls).toBe(0)
  expect(ops.counters.mapCalls).toBe(0)
  expect(ops.counters.jsonParseCalls).toBe(0)
})
