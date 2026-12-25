// adea#341: the sidebar, a folder's pane and Settings › Your machines show one state per SSH
// machine. Every read of the machine list lands in one place and the newest read wins, so a surface
// that read late can no longer show Connected after another showed Offline, or the reverse.
import { describe, expect, test } from 'bun:test'
import { createRoot } from 'solid-js'

import type { Scope } from '@adea-ai/types/dev-runtime'
import {
  MACHINE_STATUS_POLL_MS,
  SIDEBAR_MACHINE_STATUS_POLL_MS,
  createMachineStatus,
  createMachineStatusPoll,
  machineStatusFor,
} from '../src/machines/machine-status'
import { withMachineStatus } from '../src/sidebar/dev-nav-runtime'
import type { DevNavLocation } from '../src/sidebar/dev-nav-model'
import { offlineDetail } from '../src/locations/location-terminal-pane'
import { terminalConnectionErrorMessage } from '../src/terminal/connection-errors'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-0000000000a1',
  workspaceId: '00000000-0000-4000-8000-0000000000a2',
  runtimeNodeId: '00000000-0000-4000-8000-0000000000a3',
}

describe('the one machine status', () => {
  test('the newest read wins, whichever surface made it', () => {
    const status = createMachineStatus()
    // Settings reads at t=100 and sees the drop; the sidebar's read sent at t=50 lands afterwards.
    status.observe([{ name: 'vm103', state: 'unreachable' }], 100)
    status.observe([{ name: 'vm103', state: 'connected' }], 50)
    expect(status.connectionOf('vm103')).toBe('unreachable')
    // After the reconnect, the next read from any surface brings every surface back at once.
    status.observe([{ name: 'vm103', state: 'connected' }], 200)
    expect(status.connectionOf('vm103')).toBe('connected')
  })

  test('a refusal that says offline holds until a newer read says otherwise', () => {
    const status = createMachineStatus()
    status.observe([{ name: 'vm103', state: 'connected' }], 100)
    status.observeOne('vm103', 'unreachable', 150)
    // A list read sent before the refusal cannot undo it.
    status.observe([{ name: 'vm103', state: 'connected' }], 120)
    expect(status.connectionOf('vm103')).toBe('unreachable')
    status.observe([{ name: 'vm103', state: 'connected' }], 300)
    expect(status.connectionOf('vm103')).toBe('connected')
  })

  test('a machine the newest list leaves out shows no old state; bad rows are skipped', () => {
    const status = createMachineStatus()
    status.observe(
      [
        { name: 'vm103', state: 'connected' },
        { name: 'lab', state: 'connecting' },
      ],
      100
    )
    status.observe([{ name: 'lab', state: 'connected' }, { name: 7 }, { state: 'connected' }], 200)
    expect(status.connectionOf('vm103')).toBeUndefined()
    expect(status.connectionOf('lab')).toBe('connected')
    status.observe([{ name: 'lab', state: 'sleeping' }], 300)
    expect(status.connectionOf('lab')).toBeUndefined()
  })

  test('is one per scope', () => {
    expect(machineStatusFor(SCOPE)).toBe(machineStatusFor({ ...SCOPE }))
    expect(machineStatusFor(SCOPE)).not.toBe(
      machineStatusFor({ ...SCOPE, workspaceId: '00000000-0000-4000-8000-0000000000a9' })
    )
  })

  test('the sidebar and the pane show the shared state over their own older read', () => {
    const location = {
      machine: 'vm103',
      connection: 'connected',
      roots: [],
    } as unknown as DevNavLocation
    const shown = withMachineStatus([location], (machine) =>
      machine === 'vm103' ? 'unreachable' : undefined
    )
    expect(shown[0]?.connection).toBe('unreachable')
    // Nothing known: the location's own read stands, and an unchanged row is the same object.
    const same = withMachineStatus([location], () => undefined)
    expect(same[0]).toBe(location)
  })

  test('a surface showing a machine reads the list every few seconds', async () => {
    const scope = { ...SCOPE, workspaceId: '00000000-0000-4000-8000-0000000000b2' }
    const states = ['connected', 'unreachable']
    let reads = 0
    const realSetTimeout = globalThis.setTimeout
    const timers: { ms: number; run: () => void }[] = []
    globalThis.setTimeout = ((run: () => void, ms: number) => {
      timers.push({ ms, run })
      return timers.length as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    let clock = 1_000
    try {
      await createRoot(async (dispose) => {
        createMachineStatusPoll({
          scope: () => scope,
          active: () => true,
          now: () => clock,
          read: async () => [{ name: 'vm103', state: states[Math.min(reads++, 1)] }],
        })
        await Promise.resolve()
        const first = timers.find((timer) => timer.ms === MACHINE_STATUS_POLL_MS)
        expect(first).toBeDefined()
        first?.run()
        await new Promise((resolve) => realSetTimeout(resolve, 5))
        expect(machineStatusFor(scope).connectionOf('vm103')).toBe('connected')
        clock = 2_000
        timers
          .filter((timer) => timer.ms === MACHINE_STATUS_POLL_MS)
          .at(-1)
          ?.run()
        await new Promise((resolve) => realSetTimeout(resolve, 5))
        expect(machineStatusFor(scope).connectionOf('vm103')).toBe('unreachable')
        dispose()
      })
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
  })

  test('the sidebar reads the list every five seconds, Settings every second', async () => {
    expect(SIDEBAR_MACHINE_STATUS_POLL_MS).toBe(5_000)
    expect(MACHINE_STATUS_POLL_MS).toBe(1_000)
    const scope = { ...SCOPE, workspaceId: '00000000-0000-4000-8000-0000000000c3' }
    const realSetTimeout = globalThis.setTimeout
    const delays: number[] = []
    globalThis.setTimeout = ((run: () => void, ms: number) => {
      delays.push(ms)
      return 0 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    try {
      await createRoot(async (dispose) => {
        createMachineStatusPoll({
          scope: () => scope,
          active: () => true,
          intervalMs: SIDEBAR_MACHINE_STATUS_POLL_MS,
          read: async () => [],
        })
        await Promise.resolve()
        expect(delays).toContain(SIDEBAR_MACHINE_STATUS_POLL_MS)
        expect(delays).not.toContain(MACHINE_STATUS_POLL_MS)
        dispose()
      })
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
  })

  test('offline reads the same in the pane and its terminal as in Settings', () => {
    expect(offlineDetail('vm103', 'unreachable')).toBe(
      "vm103 can't be reached. Reconnect it in Your machines."
    )
    expect(offlineDetail('vm103', 'needs_login')).toBe(
      'vm103 needs login. Reconnect it in Your machines.'
    )
    expect(offlineDetail('vm103', 'connecting')).toBe('vm103 is connecting.')
    expect(terminalConnectionErrorMessage('remote_unavailable')).toBe(
      "The machine can't be reached. Reconnect it in Your machines."
    )
    // A terminal on a machine names it as the person does (adea#341: it said "The machine").
    expect(terminalConnectionErrorMessage('remote_unavailable', 'vm103')).toBe(
      "vm103 can't be reached. Reconnect it in Your machines."
    )
  })
})
