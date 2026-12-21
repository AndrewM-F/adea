// One machine, however many ways into it: nodes are grouped by the host id they sent, and older
// pairings without one are guessed by owner, OS and name, never across two known hosts.
import { describe, expect, test } from 'bun:test'

import { runtimeNodeMachines } from '../../src/runtime-node-machines'

const HOST_A = 'a'.repeat(64)
const HOST_B = 'b'.repeat(64)

function node(
  id: string,
  input: Partial<{
    hostId: string | null
    ownerUserId: string
    displayName: string
    platform: string
    forgottenAt: Date | null
  }> = {}
) {
  return {
    id,
    hostId: input.hostId ?? null,
    ownerUserId: input.ownerUserId ?? 'owner',
    displayName: input.displayName ?? 'omarchy',
    platform: input.platform ?? 'linux-x64',
    forgottenAt: input.forgottenAt ?? null,
  }
}

describe('runtime node machines', () => {
  test('nodes with the same host id are one machine, keyed by the first', () => {
    const machines = runtimeNodeMachines([
      node('desktop', { hostId: HOST_A }),
      node('server', { hostId: HOST_A, displayName: 'connect-omarchy' }),
    ])
    expect(machines.get('desktop')).toEqual({ key: 'host:desktop', matchedBy: 'host' })
    expect(machines.get('server')).toEqual({ key: 'host:desktop', matchedBy: 'host' })
  })

  test('an older pairing joins the host machine with its owner, OS and name, as a guess', () => {
    const machines = runtimeNodeMachines([
      node('old', { platform: 'linux-arm64', displayName: 'Omarchy ' }),
      node('desktop', { hostId: HOST_A }),
    ])
    expect(machines.get('old')).toEqual({ key: 'host:desktop', matchedBy: 'name' })
    expect(machines.get('desktop')).toEqual({ key: 'host:desktop', matchedBy: 'host' })
  })

  test('two host ids never merge, and an older pairing between them stays apart', () => {
    const machines = runtimeNodeMachines([
      node('one', { hostId: HOST_A }),
      node('two', { hostId: HOST_B }),
      node('old'),
    ])
    expect(machines.get('one')?.key).not.toBe(machines.get('two')?.key)
    expect(machines.get('old')).toEqual({ key: 'old', matchedBy: 'single' })
  })

  test('older pairings guess among themselves, and never across owners or OSes', () => {
    const machines = runtimeNodeMachines([
      node('a1'),
      node('a2'),
      node('other-owner', { ownerUserId: 'someone' }),
      node('mac', { platform: 'darwin-arm64' }),
    ])
    expect(machines.get('a1')).toEqual({ key: 'name:a1', matchedBy: 'name' })
    expect(machines.get('a2')).toEqual({ key: 'name:a1', matchedBy: 'name' })
    expect(machines.get('other-owner')).toEqual({ key: 'other-owner', matchedBy: 'single' })
    expect(machines.get('mac')).toEqual({ key: 'mac', matchedBy: 'single' })
  })

  test('a forgotten node stays on its own and joins nothing', () => {
    const machines = runtimeNodeMachines([
      node('gone', { hostId: HOST_A, forgottenAt: new Date() }),
      node('desktop', { hostId: HOST_A }),
    ])
    expect(machines.get('gone')).toEqual({ key: 'gone', matchedBy: 'single' })
    expect(machines.get('desktop')).toEqual({ key: 'host:desktop', matchedBy: 'host' })
  })
})
