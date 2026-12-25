import { expect, test } from 'bun:test'

import { machineDiagnostics } from '../src/lib/remote-diagnostics'
import type { RemoteDevMachine, RemoteDevSession } from '../src/lib/remote-dev'
import type { RemoteMachine } from '../src/lib/remote-machines'
import { filterSessions, machineSummary, remoteSessionRows } from '../src/lib/remote-session-list'

const session = (id: string, extra: Partial<RemoteDevSession> = {}) =>
  ({ id, title: id, lifecycle: 'completed', working: false, ...extra }) as RemoteDevSession
const machine = (machineId: string, sessions: readonly RemoteDevSession[]) =>
  ({
    machineId,
    name: machineId,
    state: 'online',
    readAt: 1,
    access: 'full',
    sessions,
  }) as unknown as RemoteDevMachine

const studio = machine('Studio', [
  session('Old'),
  session('Shell', { lifecycle: 'active', branch: 'feat/login' }),
])
const vps = machine('VPS', [
  session('Build', { lifecycle: 'active', working: true }),
  session('Asks', { lifecycle: 'active', need: 'permission' as never }),
])
const rows = remoteSessionRows([
  { workspaceId: 'one', machines: [studio] },
  { workspaceId: 'two', machines: [vps] },
])
const titles = (list: typeof rows | ReturnType<typeof filterSessions>) =>
  list.map((row) => row.session.title)

test('one list over every machine: waiting first, then working, open and ended', () => {
  expect(titles(rows)).toEqual(['Asks', 'Build', 'Shell', 'Old'])
  expect(rows[0]).toMatchObject({ workspaceId: 'two', machineId: 'VPS' })
})

test('filters and searches by title, branch and machine', () => {
  expect(titles(filterSessions(rows, 'active', ''))).toEqual(['Asks', 'Build', 'Shell'])
  expect(titles(filterSessions(rows, 'needs', ''))).toEqual(['Asks'])
  expect(titles(filterSessions(rows, 'all', 'LOGIN'))).toEqual(['Shell'])
  expect(titles(filterSessions(rows, 'all', 'studio'))).toEqual(['Shell', 'Old'])
})

const listed = (extra: Partial<RemoteMachine>): RemoteMachine => ({
  id: 'm',
  name: 'Andrea’s Studio',
  platform: 'macOS',
  softwareVersion: '0.170.0',
  state: 'online',
  lastSeenAt: null,
  workspaceId: 'w',
  workspaceName: 'Home',
  ...extra,
})

test('a machine’s line counts sessions only when the machine itself answered', () => {
  expect(machineSummary(listed({}), vps, () => 'Codex')).toBe('2 active sessions · Codex')
  expect(machineSummary(listed({}), undefined, () => undefined)).toBe('macOS · v0.170.0')
  expect(
    machineSummary(
      listed({ state: 'offline', lastSeenAt: new Date().toISOString() }),
      vps,
      () => 'x'
    )
  ).toBe('macOS · v0.170.0 · seen just now')
})

test('a machine’s diagnostics hold states and versions, never names or work', () => {
  const report = machineDiagnostics(listed({}), vps, 'connected')
  expect(report).toContain('Platform: macOS')
  expect(report).toContain('Sessions: 2')
  for (const secret of ['Andrea', 'Home', 'Build', 'Asks', 'VPS'])
    expect(report).not.toContain(secret)
})
