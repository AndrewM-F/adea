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
  hostKey,
  installLabel,
  isAddedMachine,
  reconnectRoute,
  routeSummary,
} from '../src/machines/machine-directory'

const CODE = '7K2M-9QXA-3HPT-W4DE'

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
      nearby: [nearby('studio', CODE)],
    })
    expect(entries).toHaveLength(2)
    const studio = entries[1]!
    expect(studio.id).toBe('direct:d1')
    expect(studio.aliases).toEqual(['direct:d1', `lan:${CODE}`])
    expect(studio.routes.map((route) => route.via)).toEqual(['direct', 'nearby'])
    expect(studio.status).toBe('online')
    expect(routeSummary(studio)).toBe('Direct pair · Nearby')
  })

  test('SSH and the account join on a host name that only one machine of each has', () => {
    const entries = buildMachineDirectory({
      ssh: [ssh('devbox', 'devbox.corp.example', 'unreachable')],
      peers: [account('node-1', 'DEVBOX')],
    })
    expect(entries).toHaveLength(2)
    expect(entries[1]).toMatchObject({
      id: 'device:node-1',
      aliases: ['device:node-1', 'ssh:devbox'],
      // The best route wins: online through the account even though SSH is down.
      status: 'online',
    })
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

  test('an id stays good after the machine gains a route', () => {
    const before = buildMachineDirectory({ ssh: [ssh('devbox', 'devbox')] })
    const opened = before[1]!.id
    const after = buildMachineDirectory({
      ssh: [ssh('devbox', 'devbox')],
      peers: [account('node-1', 'devbox')],
    })
    expect(findMachineEntry(after, opened)?.id).toBe('device:node-1')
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

  test('host names compare without case, domain or .local', () => {
    expect(hostKey('Studio.local')).toBe('studio')
    expect(hostKey('devbox.corp.example')).toBe('devbox')
    expect(hostKey('  ')).toBeUndefined()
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

  test('an account machine reached over SSH too shows both ways and its install', () => {
    const entries = buildMachineDirectory({
      ssh: [ssh('devbox', 'devbox')],
      peers: [
        { ...account('node-1', 'devbox'), install: { kind: 'desktop', version: '0.158.0-dev.3' } },
      ],
    })
    expect(entries).toHaveLength(2)
    expect(connectionLabels(entries[1]!)).toEqual(['Adea Connect', 'SSH'])
    expect(installLabel(entries[1]!.install)).toBe('Adea Desktop v0.158.0-dev.3')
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
