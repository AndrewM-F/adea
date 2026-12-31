// Performance guard for Settings › Sync. The shell reports a fresh status object on every poll;
// an unchanged refresh must not recompute projections, reformat values, or touch the DOM. The
// optional warm benchmark reports median/p95 latencies for mount, unchanged refresh, status
// updates and toggles when ADEA_PERF_BENCHMARK=1. Counts are deterministic: status snapshots
// expose getters that count every field the component reads.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { DeviceSyncSettings } = await import('../../src/device-sync-settings')
type DeviceSyncService = import('../../src/platform').DeviceSyncService
type DeviceSyncStatus = import('../../src/platform').DeviceSyncStatus

const GB = 1_000_000_000
const BASE_NOW = Date.now()
const REAL_DATE_NOW = Date.now
let clock = BASE_NOW

const disposers: Array<() => void> = []

beforeEach(() => {
  clock = BASE_NOW
  Date.now = () => clock
})

afterEach(() => {
  Date.now = REAL_DATE_NOW
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

/** What the component asks of a status object, so projection recounts are visible without hooks. */
function countedStatus(source: DeviceSyncStatus, reads: Record<string, number>): DeviceSyncStatus {
  const read = (key: string) => {
    reads[key] = (reads[key] ?? 0) + 1
  }
  const kindValues = source.kinds
  const kinds = {
    get chats() {
      read('kinds.chats')
      return kindValues.chats
    },
    get agents() {
      read('kinds.agents')
      return kindValues.agents
    },
    get artifacts() {
      read('kinds.artifacts')
      return kindValues.artifacts
    },
  }
  const sourceUsage = source.usage
  const usage = sourceUsage
    ? {
        get usedBytes() {
          read('usage.usedBytes')
          return sourceUsage.usedBytes
        },
        get quotaBytes() {
          read('usage.quotaBytes')
          return sourceUsage.quotaBytes
        },
      }
    : undefined
  const sourceApproval = source.approval
  const approval = sourceApproval
    ? {
        get fingerprint() {
          read('approval.fingerprint')
          return sourceApproval.fingerprint
        },
        get expiresAt() {
          read('approval.expiresAt')
          return sourceApproval.expiresAt
        },
      }
    : undefined
  return {
    get kinds() {
      read('kinds')
      return kinds
    },
    get enabled() {
      read('enabled')
      return source.enabled
    },
    get state() {
      read('state')
      return source.state
    },
    get lastSyncedAt() {
      read('lastSyncedAt')
      return source.lastSyncedAt
    },
    get refused() {
      read('refused')
      return source.refused
    },
    get approval() {
      read('approval')
      return approval
    },
    get usage() {
      read('usage')
      return usage
    },
    get copyDeleted() {
      read('copyDeleted')
      return source.copyDeleted
    },
  } as DeviceSyncStatus
}

const LAST_SYNCED = new Date(BASE_NOW - 2 * 3_600_000).toISOString()

const baseStatus = (): DeviceSyncStatus => ({
  kinds: { chats: true, agents: true, artifacts: false },
  enabled: true,
  state: 'storage_full',
  lastSyncedAt: LAST_SYNCED,
  usage: { usedBytes: 812.4 * GB, quotaBytes: 1_000 * GB },
  refused: 0,
})

/** One changed snapshot per round, covering every badge/toast branch and storage state. */
const updateStatus = (round: number, now: number): DeviceSyncStatus => {
  const ago = (seconds: number) => new Date(now - seconds * 1_000).toISOString()
  const common = {
    kinds: { chats: true, agents: true, artifacts: false },
    enabled: true,
    usage: { usedBytes: 812.4 * GB, quotaBytes: 1_000 * GB },
    refused: 0,
  }
  switch (round) {
    case 0:
      return { ...common, state: 'synced', lastSyncedAt: ago(30) }
    case 1:
      return { ...common, state: 'synced', lastSyncedAt: ago(120), refused: 2 }
    case 2:
      return {
        ...common,
        state: 'waiting_for_approval',
        lastSyncedAt: ago(300),
        approval: { fingerprint: 'fp-round-2', expiresAt: new Date(now + 600_000).toISOString() },
      }
    case 3:
      return { ...common, state: 'waiting_for_key', lastSyncedAt: ago(3_600) }
    case 4:
      return { ...common, state: 'offline', lastSyncedAt: ago(7_200) }
    case 5:
      return { ...common, state: 'failed', lastSyncedAt: ago(10_800) }
    case 6:
      return {
        ...common,
        state: 'storage_full',
        lastSyncedAt: ago(86_400),
        usage: { usedBytes: 2.4 * GB, quotaBytes: 10 * GB },
      }
    default:
      return { ...common, state: 'syncing', lastSyncedAt: ago(30), usage: undefined }
  }
}

function captureIntervals() {
  const ticks: (() => void)[] = []
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = ((callback: () => void) => {
    ticks.push(callback)
    return ticks.length as unknown as ReturnType<typeof setInterval>
  }) as unknown as typeof setInterval
  globalThis.clearInterval = (() => undefined) as unknown as typeof clearInterval
  return {
    ticks,
    restore() {
      globalThis.setInterval = realSetInterval
      globalThis.clearInterval = realClearInterval
    },
  }
}

async function settle() {
  for (let turn = 0; turn < 8; turn += 1) {
    await Promise.resolve()
    flush()
  }
}

const resetReads = (reads: Record<string, number>) => {
  for (const key of Object.keys(reads)) delete reads[key]
}

const sumReads = (reads: Record<string, number>) =>
  Object.values(reads).reduce((total, count) => total + count, 0)

function plainService(state: { source: DeviceSyncStatus }): DeviceSyncService {
  return {
    async status() {
      return state.source
    },
    async setKind(kind, on) {
      const kinds = { ...state.source.kinds, [kind]: on }
      const enabled = Object.values(kinds).includes(true)
      state.source = {
        ...state.source,
        kinds,
        enabled,
        state: enabled ? 'starting' : 'off',
      }
      return state.source
    },
  }
}

function stats(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b)
  const at = (fraction: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!
  return {
    median: Number(at(0.5).toFixed(4)),
    p95: Number(at(0.95).toFixed(4)),
    min: Number(sorted[0]!.toFixed(4)),
    max: Number(sorted[sorted.length - 1]!.toFixed(4)),
    samples: sorted.length,
  }
}

function observe(container: HTMLElement) {
  const mutations: MutationRecord[] = []
  const observer = new MutationObserver((records) => mutations.push(...records))
  observer.observe(container, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  })
  return {
    mutations,
    stop: () => observer.disconnect(),
  }
}

test('unchanged polls keep every node, focus and the status projection untouched', async () => {
  const reads: Record<string, number> = {}
  const state = { source: baseStatus() }
  let statusCalls = 0
  const service: DeviceSyncService = {
    async status() {
      statusCalls += 1
      return countedStatus(state.source, reads)
    },
    async setKind(kind, on) {
      const kinds = { ...state.source.kinds, [kind]: on }
      const enabled = Object.values(kinds).includes(true)
      state.source = {
        ...state.source,
        kinds,
        enabled,
        state: enabled ? 'starting' : 'off',
      }
      return countedStatus(state.source, reads)
    },
  }
  const intervals = captureIntervals()
  try {
    const container = document.createElement('div')
    document.body.append(container)
    disposers.push(render(() => <DeviceSyncSettings service={service} />, container))
    await settle()
    expect(container.querySelector('[data-slot="device-sync-badge"]')?.textContent).toContain(
      '812 GB of 1 TB'
    )
    const mountReads = sumReads(reads)
    const badge = container.querySelector('[data-slot="device-sync-badge"]')
    const switches = [...container.querySelectorAll<HTMLInputElement>('input[role="switch"]')]
    const progress = container.querySelector('[data-slot="progress"]')
    const statusRow = [...container.querySelectorAll('[data-slot="settings-row"]')].find((row) =>
      row.textContent?.includes('Last synced 2 hours ago.')
    )
    expect(badge).not.toBeNull()
    expect(switches).toHaveLength(3)
    expect(progress).not.toBeNull()
    expect(statusRow).toBeDefined()
    switches[0]!.focus()
    const focused = switches[0]!

    resetReads(reads)
    const observer = observe(container)
    const callsBefore = statusCalls
    for (let poll = 0; poll < 20; poll += 1) {
      clock += 10_000
      state.source = baseStatus()
      intervals.ticks.at(-1)!()
      await settle()
    }
    observer.stop()
    const unchangedReads = sumReads(reads)
    if (process.env.ADEA_PERF_BENCHMARK === '1') {
      console.log(
        JSON.stringify({
          mountReads,
          unchangedReads,
          unchangedMutations: observer.mutations.length,
        })
      )
    }
    expect(statusCalls - callsBefore).toBe(20)
    expect(observer.mutations).toHaveLength(0)
    expect(sumReads(reads) / 20).toBeLessThanOrEqual(30)
    expect(unchangedReads).toBeLessThanOrEqual(600)
    expect(container.querySelector('[data-slot="device-sync-badge"]')).toBe(badge)
    expect([...container.querySelectorAll<HTMLInputElement>('input[role="switch"]')]).toEqual(
      switches
    )
    expect(container.querySelector('[data-slot="progress"]')).toBe(progress)
    expect(document.activeElement).toBe(focused)
    expect(container.textContent).toContain('Last synced 2 hours ago.')
    expect(mountReads).toBeLessThanOrEqual(45)
  } finally {
    intervals.restore()
  }
})

test('status updates refresh only the affected projections and keep controls stable', async () => {
  const reads: Record<string, number> = {}
  const state = { source: baseStatus() }
  const service: DeviceSyncService = {
    async status() {
      return countedStatus(state.source, reads)
    },
    async setKind(kind, on) {
      const kinds = { ...state.source.kinds, [kind]: on }
      const enabled = Object.values(kinds).includes(true)
      state.source = {
        ...state.source,
        kinds,
        enabled,
        state: enabled ? 'starting' : 'off',
      }
      return countedStatus(state.source, reads)
    },
  }
  const intervals = captureIntervals()
  try {
    const container = document.createElement('div')
    document.body.append(container)
    disposers.push(render(() => <DeviceSyncSettings service={service} />, container))
    await settle()
    clearRecordedToasts()
    const switches = [...container.querySelectorAll<HTMLInputElement>('input[role="switch"]')]
    switches[0]!.focus()
    resetReads(reads)
    const observer = observe(container)
    for (let round = 0; round < 8; round += 1) {
      clock += 10_000
      state.source = updateStatus(round, clock)
      intervals.ticks.at(-1)!()
      await settle()
    }
    observer.stop()
    const updateReads = sumReads(reads)
    if (process.env.ADEA_PERF_BENCHMARK === '1') {
      console.log(
        JSON.stringify({
          updateReads,
          updateMutations: observer.mutations.length,
          perUpdate: Math.round(updateReads / 8),
        })
      )
    }
    expect(updateReads).toBeLessThanOrEqual(260)
    expect(observer.mutations.length).toBeLessThanOrEqual(60)
    expect([...container.querySelectorAll<HTMLInputElement>('input[role="switch"]')]).toEqual(
      switches
    )
    expect(document.activeElement).toBe(switches[0])
    expect(container.querySelector('[data-slot="device-sync-badge"]')?.textContent).toContain(
      'Syncing'
    )
    expect(container.textContent).toContain('Last synced just now.')
    expect(container.querySelector('[data-slot="progress"]')).toBeNull()
    expect(recordedTitles()).toEqual([
      'Some changes could not sync to your other machines.',
      'Approve this computer on another of your machines to start syncing. Open ADEA there and check that the request shows fp-round-2.',
      'Waiting for the newest key. Open ADEA on a machine that manages this workspace.',
      "Offline. Changes sync when you're back.",
      'Sync hit a problem. It retries on its own.',
      'Storage full. New items stay on this computer until space frees up.',
    ])
  } finally {
    intervals.restore()
  }
})

test('turning a switch on asks first and turning one off updates only its row and badge', async () => {
  const reads: Record<string, number> = {}
  const state = { source: baseStatus() }
  const calls: string[] = []
  const service: DeviceSyncService = {
    async status() {
      return countedStatus(state.source, reads)
    },
    async setKind(kind, on) {
      calls.push(`setKind:${kind}:${on}`)
      const kinds = { ...state.source.kinds, [kind]: on }
      const enabled = Object.values(kinds).includes(true)
      state.source = {
        ...state.source,
        kinds,
        enabled,
        state: enabled ? 'starting' : 'off',
      }
      return countedStatus(state.source, reads)
    },
  }
  const intervals = captureIntervals()
  try {
    const container = document.createElement('div')
    document.body.append(container)
    disposers.push(render(() => <DeviceSyncSettings service={service} />, container))
    await settle()
    const switches = [...container.querySelectorAll<HTMLInputElement>('input[role="switch"]')]
    switches[0]!.focus()
    resetReads(reads)
    const observer = observe(container)
    switches[0]!.click()
    await settle()
    observer.stop()
    const toggleReads = sumReads(reads)
    if (process.env.ADEA_PERF_BENCHMARK === '1') {
      console.log(JSON.stringify({ toggleReads, toggleMutations: observer.mutations.length }))
    }
    expect(toggleReads).toBeLessThanOrEqual(100)
    expect(calls).toEqual(['setKind:chats:false'])
    expect(container.querySelectorAll('input[role="switch"]')).toHaveLength(3)
    expect(document.activeElement).toBe(switches[0])
    expect(container.querySelector('[data-slot="device-sync-badge"]')?.textContent).toContain(
      'Syncing'
    )

    // Selecting a kind to turn on opens the question before anything is sent.
    switches[2]!.click()
    await settle()
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Turn on cloud sync?'
    )
    expect(calls).toEqual(['setKind:chats:false'])
    const cancel = [...document.querySelectorAll('[role="alertdialog"] button')].find(
      (button) => button.textContent === 'Cancel'
    ) as HTMLButtonElement
    cancel.click()
    await settle()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(calls).toEqual(['setKind:chats:false'])
  } finally {
    intervals.restore()
  }
})

test('warm benchmark (runs with ADEA_PERF_BENCHMARK=1)', async () => {
  if (process.env.ADEA_PERF_BENCHMARK !== '1') return
  const intervals = captureIntervals()
  try {
    const mountSamples: number[] = []
    for (let sample = 0; sample < 50; sample += 1) {
      clock = BASE_NOW
      const state = { source: baseStatus() }
      clearRecordedToasts()
      const container = document.createElement('div')
      document.body.append(container)
      const start = performance.now()
      const dispose = render(() => <DeviceSyncSettings service={plainService(state)} />, container)
      await settle()
      mountSamples.push(performance.now() - start)
      dispose()
      container.remove()
      flush()
    }

    clock = BASE_NOW
    const state = { source: baseStatus() }
    const container = document.createElement('div')
    document.body.append(container)
    const disposeMain = render(
      () => <DeviceSyncSettings service={plainService(state)} />,
      container
    )
    await settle()
    const tick = intervals.ticks.at(-1)!

    // Warm the poll path before sampling; keep status unchanged and within the "2 hours ago" bucket.
    for (let warm = 0; warm < 2; warm += 1) {
      clock = BASE_NOW
      for (let poll = 0; poll < 20; poll += 1) {
        clock += 10_000
        state.source = baseStatus()
        tick()
        await settle()
      }
    }
    const unchangedSamples: number[] = []
    for (let sample = 0; sample < 40; sample += 1) {
      clock = BASE_NOW
      const start = performance.now()
      for (let poll = 0; poll < 20; poll += 1) {
        clock += 10_000
        state.source = baseStatus()
        tick()
        await settle()
      }
      unchangedSamples.push((performance.now() - start) / 20)
    }

    // Warm the changed-status path.
    for (let round = 0; round < 8; round += 1) {
      clock = BASE_NOW + 10_000 * (round + 1)
      state.source = updateStatus(round, clock)
      tick()
      await settle()
    }
    const updateSamples: number[] = []
    for (let sample = 0; sample < 30; sample += 1) {
      clock = BASE_NOW
      state.source = baseStatus()
      tick()
      await settle()
      for (let round = 0; round < 8; round += 1) {
        clock += 10_000
        state.source = updateStatus(round, clock)
        const start = performance.now()
        tick()
        await settle()
        updateSamples.push(performance.now() - start)
      }
    }

    // Warm the toggle path.
    for (let warm = 0; warm < 5; warm += 1) {
      clock = BASE_NOW
      state.source = baseStatus()
      tick()
      await settle()
      container.querySelector<HTMLInputElement>('input[aria-label="Octy chats"]')!.click()
      await settle()
    }
    const toggleSamples: number[] = []
    for (let sample = 0; sample < 80; sample += 1) {
      clock = BASE_NOW
      state.source = baseStatus()
      tick()
      await settle()
      const control = container.querySelector<HTMLInputElement>('input[aria-label="Octy chats"]')!
      const start = performance.now()
      control.click()
      await settle()
      toggleSamples.push(performance.now() - start)
    }
    disposeMain()
    container.remove()
    console.log(
      JSON.stringify(
        {
          mount: stats(mountSamples.slice(10)),
          unchanged: stats(unchangedSamples.slice(10)),
          update: stats(updateSamples.slice(16)),
          toggle: stats(toggleSamples.slice(10)),
        },
        null,
        2
      )
    )
  } finally {
    intervals.restore()
  }
})
