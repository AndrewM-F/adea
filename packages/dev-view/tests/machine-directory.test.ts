// The machine directory (adea#331): this computer first, one row per machine however many ways it
// is reached, ids that stay stable across routes, and nearby machines that are never trusted by
// being merged.
import { describe, expect, test } from 'bun:test'

import type { DirectMachine, Machine, NearbyMachine, PeerMachine } from '@adea-ai/types/dev-runtime'
import {
  buildMachineDirectory,
  connectionLabels,
  findMachineEntry,
  hasMachinePages,
  installLabel,
  isAddedMachine,
  reconnectRoute,
  routeSummary,
} from '../src/machines/machine-directory'

const CODE = '7K2M-9QXA-3HPT-W4DE'
const CORE = 'c'.repeat(32)
const KEY = 'a'.repeat(64)

const ssh = (name: string, hostname: string, state: Machine['state'] = 'connected'): Machine => ({
  name,
  hostname,
  state,
  version: '0.1.16',
  temporary: false,
})

const direct = (
  id: string,
  code: string,
  state: DirectMachine['state'] = 'reachable'
): DirectMachine => ({
  id,
  name: id,
  addresses: ['192.168.1.20:3290'],
  machineCode: code,
  sessionCode: 'IJKL-MNOP-QRST-VWXY',
  pairedAt: '2026-12-01T00:00:00Z',
  state,
})

const nearby = (label: string, code: string): NearbyMachine => ({
  id: `lan:${code}`,
  label,
  machineCode: code,
  addresses: ['192.168.1.20:3290'],
  seenAt: '2026-12-06T00:00:00Z',
})

const account = (
  node: string,
  label: string,
  grant: PeerMachine['grant'] = 'live'
): PeerMachine => ({
  machineId: `account:${node}`,
  name: label,
  label,
  via: 'account',
  state: 'reachable',
  grant,
})

describe('the directory', () => {
  test('this computer is always first, even with no other machine', () => {
    const entries = buildMachineDirectory({ thisComputer: { os: 'Linux' } })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      id: 'local',
      title: 'This computer',
      status: 'here',
      os: 'Linux',
    })
    expect(hasMachinePages(entries[0]!)).toBe(true)
    expect(reconnectRoute(entries[0]!)).toBeUndefined()
  })

  test('a direct pairing and a nearby advert with the same machine code are one machine', () => {
    const entries = buildMachineDirectory({
      direct: [direct('d1', CODE)],
      nearby: [{ ...nearby('studio', CODE), pairedId: 'd1' }],
    })
    expect(entries).toHaveLength(2)
    const studio = entries[1]!
    expect(studio.id).toBe('direct:d1')
    expect(studio.aliases).toEqual(['direct:d1', `lan:${CODE}`])
    expect(studio.routes.map((route) => route.via)).toEqual(['direct', 'nearby'])
    expect(studio.status).toBe('online')
    expect(routeSummary(studio)).toBe('Direct pair · Nearby')
  })

  test('a matching hostname alone keeps the SSH and account machines separate', () => {
    const entries = buildMachineDirectory({
      ssh: [ssh('devbox', 'devbox.corp.example', 'unreachable')],
      peers: [account('node-1', 'DEVBOX')],
    })
    expect(entries.map((entry) => [entry.id, entry.status])).toEqual([
      ['local', 'here'],
      ['device:node-1', 'online'],
      ['ssh:devbox', 'offline'],
    ])
  })

  test('only the verified Core and full direct key group aliases across network routes', () => {
    const entries = buildMachineDirectory({
      ssh: [
        { ...ssh('lab-lan', 'old-name', 'unreachable'), coreId: CORE, adeaHostKeySha256: KEY },
        { ...ssh('lab-tailnet', 'new-name'), coreId: CORE, adeaHostKeySha256: KEY },
        { ...ssh('substitute', 'new-name'), coreId: 'b'.repeat(32) },
      ],
      direct: [
        { ...direct('lab', CODE), adeaHostKeySha256: KEY },
        { ...direct('other', CODE), adeaHostKeySha256: 'f'.repeat(64) },
      ],
      nearby: [{ ...nearby('unverified', CODE), pairedId: 'lab' }],
    })
    const lab = findMachineEntry(entries, `adea-key:${KEY}`)
    expect(lab?.id).toBe('direct:lab')
    expect(lab?.routes.map(({ via }) => via)).toEqual(['direct', 'ssh', 'ssh'])
    expect(findMachineEntry(entries, 'ssh:lab-tailnet')?.canonicalId).toBe(`adea-key:${KEY}`)
    expect(findMachineEntry(entries, 'ssh:substitute')?.routes.map(({ via }) => via)).toEqual([
      'ssh',
    ])
    expect(findMachineEntry(entries, `lan:${CODE}`)?.status).toBe('nearby')
  })

  test('two machines sharing a host name are never merged with a third route', () => {
    const entries = buildMachineDirectory({
      ssh: [ssh('pi-a', 'raspberrypi'), ssh('pi-b', 'raspberrypi')],
      nearby: [nearby('raspberrypi', CODE)],
    })
    expect(entries.map((entry) => entry.id)).toEqual([
      'local',
      'ssh:pi-a',
      'ssh:pi-b',
      `lan:${CODE}`,
    ])
  })

  test('a verified identity survives route renaming and retains aliases after pairing', () => {
    const before = buildMachineDirectory({
      ssh: [{ ...ssh('devbox', 'devbox'), coreId: CORE }],
    })
    const opened = before[1]!.canonicalId
    const after = buildMachineDirectory({
      ssh: [{ ...ssh('renamed', 'changed.invalid'), coreId: CORE, adeaHostKeySha256: KEY }],
      direct: [{ ...direct('paired', CODE), adeaHostKeySha256: KEY }],
    })
    expect(findMachineEntry(after, opened)?.id).toBe('direct:paired')
    expect(findMachineEntry(after, 'ssh:renamed')?.canonicalId).toBe(`adea-key:${KEY}`)
    expect(findMachineEntry(after, 'ssh:nope')).toBeUndefined()
  })

  test('a machine only seen nearby is not added, has no pages and nothing to reconnect', () => {
    const [, seen] = buildMachineDirectory({ nearby: [nearby('studio', CODE)] })
    expect(seen).toMatchObject({ id: `lan:${CODE}`, status: 'nearby' })
    expect(isAddedMachine(seen!)).toBe(false)
    expect(hasMachinePages(seen!)).toBe(false)
    expect(reconnectRoute(seen!)).toBeUndefined()
  })

  test('offline machines offer Reconnect on the route that can retry; revoked ones do not', () => {
    const entries = buildMachineDirectory({
      ssh: [ssh('lab', 'lab', 'unreachable')],
      direct: [
        direct('d-gone', 'AAAA-BBBB-CCCC-DDDD', 'revoked'),
        direct('d-off', CODE, 'unreachable'),
      ],
    })
    const byId = (id: string) => entries.find((entry) => entry.id === id)!
    expect(reconnectRoute(byId('ssh:lab'))?.via).toBe('ssh')
    expect(reconnectRoute(byId('direct:d-off'))?.via).toBe('direct')
    expect(byId('direct:d-gone').status).toBe('revoked')
    expect(reconnectRoute(byId('direct:d-gone'))).toBeUndefined()
    expect(hasMachinePages(byId('direct:d-gone'))).toBe(false)
  })

  test('a revoked direct grant leaves its verified SSH route available for reconnect', () => {
    const [, lab] = buildMachineDirectory({
      direct: [{ ...direct('lab', CODE, 'revoked'), adeaHostKeySha256: KEY }],
      ssh: [{ ...ssh('lab', 'lab', 'unreachable'), coreId: CORE, adeaHostKeySha256: KEY }],
    })
    expect(lab?.id).toBe('ssh:lab')
    expect(lab?.canonicalId).toBe(`adea-key:${KEY}`)
    expect(reconnectRoute(lab!)?.via).toBe('ssh')
  })

  test('an account machine waiting for approval has no pages yet', () => {
    const [, waiting] = buildMachineDirectory({ peers: [account('node-2', 'mini', 'pending')] })
    expect(waiting?.status).toBe('pending')
    expect(hasMachinePages(waiting!)).toBe(false)
  })

  test('online machines come before offline ones, then by name', () => {
    const entries = buildMachineDirectory({
      ssh: [ssh('zeta', 'zeta'), ssh('alpha', 'alpha', 'unreachable'), ssh('beta', 'beta')],
    })
    expect(entries.map((entry) => entry.id)).toEqual(['local', 'ssh:beta', 'ssh:zeta', 'ssh:alpha'])
  })
})

describe('connection and install chips', () => {
  test('an SSH-only machine shows just SSH and no install', () => {
    const [local, devbox] = buildMachineDirectory({ ssh: [ssh('devbox', 'devbox')] })
    expect(connectionLabels(local!)).toEqual([])
    expect(connectionLabels(devbox!)).toEqual(['SSH'])
    expect(installLabel(devbox!.install)).toBeUndefined()
  })

  test('a direct pairing takes the install its peer.hello reported', () => {
    const peer: PeerMachine = {
      machineId: 'd1',
      name: 'd1',
      via: 'direct',
      state: 'reachable',
      grant: 'live',
      install: { kind: 'server', version: '0.158.0' },
    }
    const [, studio] = buildMachineDirectory({ direct: [direct('d1', CODE)], peers: [peer] })
    expect(studio?.routes.map((route) => route.via)).toEqual(['direct'])
    expect(connectionLabels(studio!)).toEqual(['Direct pair'])
    expect(installLabel(studio!.install)).toBe('Adea Server v0.158.0')
  })

  test('an account machine keeps its install without folding in a similar SSH label', () => {
    const entries = buildMachineDirectory({
      ssh: [ssh('devbox', 'devbox')],
      peers: [
        { ...account('node-1', 'devbox'), install: { kind: 'desktop', version: '0.158.0-dev.3' } },
      ],
    })
    const enrolled = findMachineEntry(entries, 'device:node-1')!
    expect(entries).toHaveLength(3)
    expect(connectionLabels(enrolled)).toEqual(['Adea Connect'])
    expect(installLabel(enrolled.install)).toBe('Adea Desktop v0.158.0-dev.3')
  })

  test('a machine only seen nearby has no connection chip', () => {
    const [, seen] = buildMachineDirectory({ nearby: [nearby('studio', CODE)] })
    expect(connectionLabels(seen!)).toEqual([])
  })
})

test('This computer carries the install of Adea it runs, for its Adea Desktop chip', () => {
  const [local] = buildMachineDirectory({
    thisComputer: { os: 'macOS', install: { kind: 'desktop', version: '0.170.1' } },
  })
  expect(local).toMatchObject({ id: 'local', install: { kind: 'desktop', version: '0.170.1' } })
  expect(installLabel(local!.install)).toBe('Adea Desktop v0.170.1')
})
