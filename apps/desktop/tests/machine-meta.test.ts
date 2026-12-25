// A machine's nickname, kind and direction, and the hosts a person removed: kept by Adea beside the
// approved roots, never in Herdr Core. Core is replaced by a recording fake; nothing dials.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DevCommand, Scope } from '../../../packages/types/src/dev-runtime'
import { createMachineMeta } from '../shell/src/herdr-core/machine-meta'
import type { MachineRoots } from '../shell/src/herdr-core/machine-roots'
import type { Machines } from '../shell/src/herdr-core/machines'
import { registerDirectMachinesRuntime } from '../shell/src/dev-runtime/machines/direct-register'
import { registerMachineMetaRuntime } from '../shell/src/dev-runtime/machines/meta-register'
import type { DirectMachines } from '../shell/src/pi-device/direct-machines'
import { registerMachinesRuntime } from '../shell/src/dev-runtime/machines/register'

const scope: Scope = {
  accountId: 'account',
  workspaceId: 'workspace',
  runtimeNodeId: 'node',
} as Scope

let work: string
let storePath: string
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'adea-machine-meta-'))
  storePath = join(work, 'ssh', 'machines.json')
})
afterEach(() => rmSync(work, { recursive: true, force: true }))

describe('the description store', () => {
  test('keeps a nickname, kind and direction per machine, and reads them back after a restart', () => {
    const meta = createMachineMeta({ storePath })
    expect(meta.describe({ ssh: 'devbox' })).toEqual({})
    meta.set(
      { ssh: 'devbox' },
      { nickname: 'DevBox', kind: 'server', direction: 'this-controls-it', host: 'DevBox' }
    )
    meta.set({ direct: 'id-1' }, { direction: 'both' })
    meta.set({ ssh: 'devbox' }, { kind: 'cloud' })
    const again = createMachineMeta({ storePath })
    expect(again.describe({ ssh: 'devbox' })).toEqual({
      nickname: 'DevBox',
      kind: 'cloud',
      direction: 'this-controls-it',
    })
    expect(again.describe({ direct: 'id-1' })).toEqual({ direction: 'both' })
    expect(again.hostOf('devbox')).toBe('DevBox')
  })

  test('keeps verified links by Core identity across a restart and alias rename', () => {
    const coreId = 'abc1'.repeat(8)
    const digest = 'abc2'.repeat(16)
    const meta = createMachineMeta({ storePath })
    meta.set({ ssh: 'old' }, { nickname: 'Studio' })
    meta.linkHostKey(coreId, digest)
    meta.rename('old', 'new')
    meta.linkHostKey('new', 'unverified')
    const again = createMachineMeta({ storePath })
    expect(again.linkedHostKey(coreId)).toBe(digest)
    expect(again.linkedHostKey('new')).toBeUndefined()
    expect(again.linkedHostKey('f'.repeat(32))).toBeUndefined()
  })

  test('a nickname loses control and bidi characters before it is kept', () => {
    const meta = createMachineMeta({ storePath })
    expect(meta.set({ ssh: 'a' }, { nickname: 'my‮\u0000  box' }).nickname).toBe('my box')
  })

  test('a removed SSH machine leaves a tombstone for its host until the host is added again', () => {
    const meta = createMachineMeta({ storePath, now: () => Date.UTC(2026, 11, 2) })
    meta.set({ ssh: 'devbox' }, { nickname: 'devbox', host: 'devbox' })
    meta.rename('devbox', 'box')
    meta.forget({ ssh: 'box' })
    expect(meta.describe({ ssh: 'box' })).toEqual({})
    expect(createMachineMeta({ storePath }).tombstones()).toEqual([
      { name: 'box', host: 'devbox', nickname: 'devbox', removedAt: '2026-12-02T00:00:00.000Z' },
    ])
    meta.revive('devbox')
    expect(meta.tombstones()).toEqual([])
  })

  test('an unreadable or foreign file describes nothing, and bad fields are dropped', () => {
    writeFileSync(join(work, 'bad.json'), '{nope')
    expect(createMachineMeta({ storePath: join(work, 'bad.json') }).tombstones()).toEqual([])
    writeFileSync(
      join(work, 'odd.json'),
      JSON.stringify({
        schemaVersion: 1,
        machines: { 'ssh:a': { kind: 'phone', direction: 'sideways', nickname: '‮' } },
        removed: [{ name: 'x' }],
      })
    )
    const odd = createMachineMeta({ storePath: join(work, 'odd.json') })
    expect(odd.describe({ ssh: 'a' })).toEqual({})
    expect(odd.tombstones()).toEqual([])
  })

  test('a file of a newer version is never written over, and a damaged one is kept aside', () => {
    mkdirSync(join(work, 'ssh'))
    const newer = JSON.stringify({ schemaVersion: 2, machines: { 'ssh:a': { nickname: 'A' } } })
    writeFileSync(storePath, newer)
    const older = createMachineMeta({ storePath })
    expect(() => older.set({ ssh: 'b' }, { nickname: 'B' })).toThrow(/newer version of Adea/)
    expect(older.describe({ ssh: 'b' })).toEqual({})
    // The machine itself is already removed by then: that must not be reported as failed.
    older.forget({ ssh: 'a' })
    expect(readFileSync(storePath, 'utf8')).toBe(newer)

    writeFileSync(storePath, newer.slice(0, 30))
    createMachineMeta({ storePath }).set({ ssh: 'b' }, { nickname: 'B' })
    const kept = readdirSync(join(work, 'ssh')).filter((name) => name.includes('.corrupt-'))
    expect(kept.map((name) => readFileSync(join(work, 'ssh', name), 'utf8'))).toEqual([
      newer.slice(0, 30),
    ])
    expect(createMachineMeta({ storePath }).describe({ ssh: 'b' })).toEqual({ nickname: 'B' })
  })
})

describe('the machine operations', () => {
  type Info = Awaited<ReturnType<Machines['list']>>[number]
  const info = (name: string): Info => ({
    name,
    hostname: name,
    state: 'connected',
    version: '1.0.0',
    temporary: false,
  })

  function setup() {
    const listed: Info[] = [info('old')]
    const added: unknown[] = []
    const machines = {
      list: async () => listed,
      configHosts: async () => [
        { alias: 'old', hostname: 'old', port: 22, known: true, source: 'ssh-config' as const },
        { alias: 'Gone', hostname: 'g', port: 22, known: false, source: 'ssh-config' as const },
        { alias: 'new', hostname: 'n', port: 22, known: false, source: 'known-hosts' as const },
      ],
      add: async (target: { name: string }) => {
        added.push(target)
        const machine = info(target.name)
        listed.push(machine)
        return machine
      },
      rename: async (_name: string, newName: string) => info(newName),
      remove: async (name: string) => {
        listed.splice(
          listed.findIndex((machine) => machine.name === name),
          1
        )
      },
    } as unknown as Machines
    const meta = createMachineMeta({ storePath })
    const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    const authority = {
      registerCommandProvider: (
        operation: string,
        handler: (command: DevCommand) => Promise<unknown>
      ) => providers.set(operation, handler),
    }
    registerMachinesRuntime({
      authority: authority as never,
      scope,
      machines,
      roots: { roots: () => [] } as unknown as MachineRoots,
      meta,
    })
    registerMachineMetaRuntime({
      authority: authority as never,
      scope,
      meta,
      sshNames: async () => listed.map((machine) => machine.name),
      directIds: () => ['paired-1'],
    })
    const call = async (operation: string, body: Record<string, unknown>) => {
      try {
        return { ok: true, value: await providers.get(operation)!({ scope, body } as DevCommand) }
      } catch (error) {
        return { ok: false, error }
      }
    }
    return { call, added, meta }
  }

  test('adding keeps the alias as nickname, the kind, and this-controls-it', async () => {
    const { call } = setup()
    expect(
      await call('dev.machine.add', { name: 'gone', host: 'Gone', kind: 'laptop' })
    ).toMatchObject({
      ok: true,
      value: { name: 'gone', nickname: 'Gone', kind: 'laptop', direction: 'this-controls-it' },
    })
    expect(await call('dev.machine.list', {})).toMatchObject({
      value: { items: [{ name: 'old' }, { name: 'gone', nickname: 'Gone' }] },
    })
    const stored = JSON.parse(readFileSync(storePath, 'utf8'))
    expect(stored.machines['ssh:gone']).toEqual({
      nickname: 'Gone',
      kind: 'laptop',
      direction: 'this-controls-it',
      host: 'Gone',
    })
  })

  test('an SSH machine cannot be added as controlling this one', async () => {
    const { call, added } = setup()
    for (const direction of ['it-controls-this', 'both'])
      expect(
        await call('dev.machine.add', { name: 'gone', host: 'Gone', direction })
      ).toMatchObject({ ok: false, error: { code: 'invalid_state' } })
    expect(added).toEqual([])
  })

  test('SSH hosts say which are added and which were removed', async () => {
    const { call } = setup()
    await call('dev.machine.add', { name: 'gone', host: 'Gone' })
    await call('dev.machine.remove', { name: 'gone' })
    const hosts = (await call('dev.machine.sshHosts', {})) as {
      value: { items: { alias: string; alreadyAdded: boolean; previouslyRemoved: boolean }[] }
    }
    expect(
      hosts.value.items.map((host) => [host.alias, host.alreadyAdded, host.previouslyRemoved])
    ).toEqual([
      ['old', true, false],
      ['Gone', false, true],
      ['new', false, false],
    ])
    // Adding it again clears the tombstone.
    await call('dev.machine.add', { name: 'gone', host: 'Gone' })
    const again = (await call('dev.machine.sshHosts', {})) as typeof hosts
    expect(again.value.items[1]).toMatchObject({ alreadyAdded: true, previouslyRemoved: false })
  })

  test('describe sets a nickname and kind on a listed machine only', async () => {
    const { call } = setup()
    expect(
      await call('dev.machine.describe', { name: 'old', nickname: 'Old‏ box', kind: 'desktop' })
    ).toEqual({ ok: true, value: { nickname: 'Old box', kind: 'desktop' } })
    expect(await call('dev.machine.list', {})).toMatchObject({
      value: { items: [{ name: 'old', nickname: 'Old box', kind: 'desktop' }] },
    })
    expect(await call('dev.machine.describe', { directId: 'paired-1', kind: 'laptop' })).toEqual({
      ok: true,
      value: { kind: 'laptop' },
    })
    expect(await call('dev.machine.describe', { name: 'nope', kind: 'laptop' })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
    expect(await call('dev.machine.describe', { name: 'old', directId: 'paired-1' })).toMatchObject(
      { ok: false, error: { code: 'invalid_state' } }
    )
    expect(await call('dev.machine.describe', { name: 'old', nickname: '‮' })).toMatchObject({
      ok: false,
      error: { code: 'invalid_state' },
    })
  })
})

describe('pairing directly', () => {
  test('keeps the chosen direction and kind, lists them, and forgets them on remove', async () => {
    const machine = {
      id: 'paired-1',
      name: 'box',
      addresses: ['100.64.0.5:3290'],
      machineCode: 'M',
      sessionCode: 'S',
      pairedAt: '2026-12-02T00:00:00.000Z',
      state: 'paired' as const,
    }
    const direct = {
      list: () => [machine],
      pair: async () => machine,
      remove: async () => machine,
    } as unknown as DirectMachines
    const meta = createMachineMeta({ storePath })
    const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    registerDirectMachinesRuntime({
      authority: {
        registerCommandProvider: (operation, handler) =>
          providers.set(operation, handler as (command: DevCommand) => Promise<unknown>),
      },
      scope,
      direct,
      meta,
    })
    const call = (operation: string, body: Record<string, unknown>) =>
      providers.get(operation)!({ scope, body } as DevCommand)
    expect(
      await call('dev.machine.directPair', {
        invite: 'adea-pair:x@100.64.0.5:3290',
        name: 'box',
        direction: 'both',
        kind: 'desktop',
      })
    ).toMatchObject({ id: 'paired-1', direction: 'both', kind: 'desktop' })
    expect(await call('dev.machine.directList', {})).toMatchObject({
      items: [{ id: 'paired-1', direction: 'both', kind: 'desktop' }],
    })
    await call('dev.machine.directRemove', { id: 'paired-1' })
    expect(meta.describe({ direct: 'paired-1' })).toEqual({})
  })
})
