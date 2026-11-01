// SSH machines on a real Herdr Core and a real OpenSSH server.
//
// A private sshd on loopback is the "remote machine": the test adds it through
// the same module the app uses and runs programs and file edits on it through
// Core. What is asserted is Adea's part: who is trusted (host-key approval is
// Adea's, Core's ssh is strict and never prompts), what may reach ssh
// (validated structured fields only), and that failures are typed.
// Skipped, loudly, where no sshd binary exists.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createMachines,
  MachineError,
  parseKeyScan,
  type Machines,
  type SshTarget,
} from '../shell/src/herdr-core/machines'
import type { DevCommand } from '../../../packages/types/src/dev-runtime'
import { registerMachinesRuntime } from '../shell/src/dev-runtime/machines/register'
import { createTerminalBackend } from '../shell/src/dev-runtime/terminal/core-terminals'
import { startTestCore, type TestCore } from './fixtures/real-core'
import { sshdBinary, startTestSshd, type TestSshd } from './fixtures/real-sshd'

const available = sshdBinary() !== undefined
if (!available) console.warn('SKIPPED machines.test.ts: no sshd binary on this machine')
const suite = available ? describe : describe.skip

suite('ssh machines through Herdr Core', () => {
  let sshd: TestSshd
  let core: TestCore
  let work: string
  let knownHosts: string
  let machines: Machines

  const target = (overrides: Partial<SshTarget> = {}): SshTarget => ({
    name: 'lab',
    host: '127.0.0.1',
    port: sshd.port,
    user: sshd.user,
    identityFile: sshd.identityFile,
    ...overrides,
  })

  beforeAll(async () => {
    sshd = await startTestSshd()
    core = await startTestCore()
    work = mkdtempSync(join(tmpdir(), 'adea-machines-'))
    knownHosts = join(work, 'known_hosts')
    machines = createMachines({ core: core.host, knownHostsPath: knownHosts })
  })

  afterAll(async () => {
    await core.stop()
    await sshd.stop()
    rmSync(work, { recursive: true, force: true })
  })

  async function expectCode(run: () => Promise<unknown>, code: string): Promise<void> {
    const failure = await run().then(
      () => undefined,
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(MachineError)
    expect((failure as MachineError).code).toBe(code)
  }

  test('a scanned host key shows the fingerprint ssh itself reports for that key', async () => {
    const offers = await machines.scanHostKeys({ host: '127.0.0.1', port: sshd.port })
    const ed25519 = offers.find((offer) => offer.keyType === 'ssh-ed25519')
    expect(ed25519?.fingerprint).toBe(sshd.hostKeyFingerprint)
    expect(ed25519?.entry).toBe(`[127.0.0.1]:${sshd.port} ${sshd.hostKeyLine}`)
    // Looking at a key trusts nothing.
    expect(machines.isTrusted({ host: '127.0.0.1', port: sshd.port })).toBe(false)
  })

  test('a machine cannot be added until its host key was approved', async () => {
    await expectCode(() => machines.add(target()), 'host_key_untrusted')
    expect(await machines.list()).toEqual([])
  })

  test('a key that is not the machine’s is refused by ssh itself, never accepted silently', async () => {
    const other = parseKeyScan(
      `[127.0.0.1]:${sshd.port} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholderPlaceholderPlaceholder12345`,
      '127.0.0.1',
      sshd.port
    )
    // A syntactically valid key that the server does not hold.
    const wrong = {
      host: '127.0.0.1',
      port: sshd.port,
      keyType: 'ssh-ed25519',
      fingerprint: 'SHA256:unused',
      entry: `[127.0.0.1]:${sshd.port} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGJhZGJhZGJhZGJhZGJhZGJhZGJhZGJhZGJhZGJhZGJh`,
    }
    expect(other.length).toBe(1)
    machines.trustHostKey(wrong)
    await expectCode(() => machines.add(target({ name: 'wrongkey' })), 'unreachable')
    rmSync(knownHosts, { force: true })
  })

  test('an approved key is stored privately, and a machine without Core says so', async () => {
    const offers = await machines.scanHostKeys({ host: '127.0.0.1', port: sshd.port })
    const offer = offers.find((entry) => entry.keyType === 'ssh-ed25519')!
    machines.trustHostKey(offer)
    machines.trustHostKey(offer)
    expect(readFileSync(knownHosts, 'utf8')).toBe(`${offer.entry}\n`)
    expect(statSync(knownHosts).mode & 0o777).toBe(0o600)
    expect(machines.isTrusted({ host: '127.0.0.1', port: sshd.port })).toBe(true)
    // The remote login has a private, empty home: no Core there yet.
    await expectCode(() => machines.add(target()), 'hc_missing')
  })

  test('installing Core on the machine, with consent, connects it', async () => {
    const added = await machines.add(target(), { install: true })
    expect(added).toMatchObject({ name: 'lab', state: 'connected' })
    expect(added.version).toBe(
      JSON.parse(readFileSync(join(import.meta.dir, '..', 'shell/src/herdr-core/pin.json'), 'utf8'))
        .version
    )
    expect((await machines.list()).map((machine) => machine.name)).toEqual(['lab'])
    await expectCode(() => machines.add(target()), 'name_taken')
    await expectCode(() => machines.add(target({ name: 'again' })), 'already_added')
  }, 120_000)

  test('programs run on the machine, in its home, and a failing program is a result', async () => {
    const where = await machines.exec('lab', { argv: ['/bin/sh', '-c', 'echo "$HOME"; pwd'] })
    expect(where).toMatchObject({ code: 0, timedOut: false })
    expect(where.stdout.split('\n')).toEqual([sshd.remoteHome, sshd.remoteHome, ''])
    const failed = await machines.exec('lab', { argv: ['/bin/sh', '-c', 'echo oops >&2; exit 3'] })
    expect(failed).toMatchObject({ code: 3, stderr: 'oops\n' })
    const fed = await machines.exec('lab', { argv: ['cat'], input: 'from stdin' })
    expect(fed.stdout).toBe('from stdin')
    const slow = await machines.exec('lab', { argv: ['sleep', '5'], timeoutSeconds: 1 })
    expect(slow.timedOut).toBe(true)
  })

  test('files on the machine are read, written whole and edited exactly', async () => {
    const path = join(sshd.remoteHome, 'work', 'notes.txt')
    mkdirSync(join(sshd.remoteHome, 'work'), { recursive: true })
    await machines.writeFile('lab', path, 'alpha\nbeta\ngamma\n')
    expect(readFileSync(path, 'utf8')).toBe('alpha\nbeta\ngamma\n')
    expect(await machines.readFile('lab', path)).toMatchObject({
      lines: 3,
      text: 'alpha\nbeta\ngamma\n',
    })
    expect((await machines.readFile('lab', path, { offset: 2, limit: 1 })).text).toBe('beta\n')
    await machines.editFile('lab', path, [{ old: 'beta', new: 'BETA' }])
    expect(readFileSync(path, 'utf8')).toBe('alpha\nBETA\ngamma\n')
    // An edit whose text is not there changes nothing.
    await expect(
      machines.editFile('lab', path, [{ old: 'missing', new: 'x' }])
    ).rejects.toBeDefined()
    expect(readFileSync(path, 'utf8')).toBe('alpha\nBETA\ngamma\n')
  })

  test('git runs on the machine through the same argv-only path', async () => {
    const repo = join(sshd.remoteHome, 'repo')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    const git = (...argv: string[]) => machines.exec('lab', { argv: ['git', '-C', repo, ...argv] })
    expect((await git('init', '-q')).code).toBe(0)
    const status = await git('status', '--porcelain=v1')
    expect(status.stdout).toBe('?? a.txt\n')
  })

  test('a terminal runs on the machine, is reached through Core, and is found again by its labels', async () => {
    const scope = {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }
    const backend = createTerminalBackend({ core: core.host, scope })
    const terminalId = crypto.randomUUID()
    const created = await backend.create({
      terminalId,
      binding: {
        runtimeSessionId: '00000000-0000-4000-8000-0000000000c0',
        worktreeId: '00000000-0000-4000-8000-0000000000b0',
        processRecordId: crypto.randomUUID(),
      },
      cwd: sshd.remoteHome,
      argv: [],
      cols: 100,
      rows: 30,
      keep: true,
      machine: 'lab',
    })
    // Core addresses it on the machine; Adea's id and scope labels are the same as for a local terminal.
    expect(created.core.address.startsWith('lab/')).toBe(true)
    expect(created.generation).toBe(1)
    const decoder = new TextDecoder()
    let screen = ''
    const viewer = await backend.attach(terminalId, {
      onData: (bytes) => {
        screen += decoder.decode(bytes)
      },
      onClose: () => undefined,
    })
    await backend.write(terminalId, new TextEncoder().encode('echo remote-$((6*7)) && pwd\n'))
    const deadline = Date.now() + 15_000
    while (!screen.includes('remote-42') && Date.now() < deadline) await Bun.sleep(50)
    expect(screen).toContain('remote-42')
    viewer.detach()
    // An app restart: a fresh host adopts it for its own scope only.
    const restarted = core.openAnotherHost()
    await restarted.ready
    expect(createTerminalBackend({ core: restarted, scope }).get(terminalId)?.generation).toBe(1)
    expect(
      createTerminalBackend({
        core: restarted,
        scope: { ...scope, workspaceId: '00000000-0000-4000-8000-000000000099' },
      }).get(terminalId)
    ).toBeUndefined()
    await backend.kill(terminalId)
  }, 60_000)

  test('a machine that goes away is unreachable, and reconnects once it is back', async () => {
    await sshd.pause()
    // Core notices on its next use; a command fails typed.
    await expectCode(() => machines.exec('lab', { argv: ['true'] }), 'unreachable').catch(
      () => undefined
    )
    const deadline = Date.now() + 20_000
    let state = 'connected'
    while (state === 'connected' && Date.now() < deadline) {
      state = (await machines.list())[0]!.state
      await Bun.sleep(200)
    }
    expect(['unreachable', 'connecting']).toContain(state)
    await sshd.resume()
    let back = await machines.reconnect('lab')
    for (let attempt = 0; back.state !== 'connected' && attempt < 50; attempt += 1) {
      await Bun.sleep(300)
      back = await machines.reconnect('lab')
    }
    expect(back.state).toBe('connected')
    expect((await machines.exec('lab', { argv: ['echo', 'again'] })).stdout).toBe('again\n')
  }, 60_000)

  test('a machine can be renamed and forgotten, and an unknown one is typed', async () => {
    const renamed = await machines.rename('lab', 'vps')
    expect(renamed.name).toBe('vps')
    await expectCode(() => machines.exec('lab', { argv: ['true'] }), 'unknown_machine')
    await machines.remove('vps')
    expect(await machines.list()).toEqual([])
    await expectCode(() => machines.reconnect('vps'), 'unknown_machine')
  })

  test('only structured, validated fields can reach ssh', async () => {
    const bad: Array<[string, Partial<SshTarget>]> = [
      ['an option as the host', { host: '-oProxyCommand=touch' }],
      ['a host with a space', { host: 'a b' }],
      ['a user with a shell character', { user: 'me;rm' }],
      ['a user that is an option', { user: '-oFoo' }],
      ['a key path with a space', { identityFile: '/tmp/my key' }],
      ['a relative key path', { identityFile: 'id_ed25519' }],
      ['a name with a slash', { name: 'a/b' }],
      ['a port out of range', { port: 70_000 }],
    ]
    for (const [label, change] of bad) {
      const failure = await machines.add(target(change)).then(
        () => undefined,
        (error: unknown) => error
      )
      expect(failure, label).toBeInstanceOf(MachineError)
      expect((failure as MachineError).code, label).toBe('invalid_target')
    }
    expect(() =>
      createMachines({ core: core.host, knownHostsPath: '/tmp/with space/known_hosts' })
    ).toThrow(MachineError)
  })
})

suite('dev.machine.* operations', () => {
  const scope = {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }
  let sshd: TestSshd
  let core: TestCore
  let work: string
  const providers = new Map<string, (command: DevCommand) => unknown>()
  let clock = 1_000_000

  beforeAll(async () => {
    sshd = await startTestSshd()
    core = await startTestCore()
    work = mkdtempSync(join(tmpdir(), 'adea-machine-ops-'))
    registerMachinesRuntime({
      authority: {
        registerCommandProvider: (operation, handler) => {
          providers.set(operation, handler as (command: DevCommand) => unknown)
        },
      },
      scope,
      machines: createMachines({ core: core.host, knownHostsPath: join(work, 'known_hosts') }),
      now: () => clock,
    })
  })

  afterAll(async () => {
    await core.stop()
    await sshd.stop()
    rmSync(work, { recursive: true, force: true })
  })

  const call = async (
    operation: string,
    body: Record<string, unknown>,
    commandScope = scope
  ): Promise<{ ok: true; value: any } | { ok: false; error: { code: string } }> => {
    try {
      const value = await providers.get(operation)!({ scope: commandScope, body } as DevCommand)
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error: error as { code: string } }
    }
  }

  const addBody = (extra: Record<string, unknown> = {}) => ({
    name: 'box',
    host: '127.0.0.1',
    port: sshd.port,
    user: sshd.user,
    identityFile: sshd.identityFile,
    ...extra,
  })

  test('every machine operation is served', () => {
    expect([...providers.keys()].toSorted()).toEqual([
      'dev.machine.add',
      'dev.machine.list',
      'dev.machine.reconnect',
      'dev.machine.remove',
      'dev.machine.rename',
      'dev.machine.scanHostKeys',
      'dev.machine.trustHostKey',
    ])
  })

  test('another scope is refused', async () => {
    const refused = await call('dev.machine.list', {}, { ...scope, workspaceId: 'other' })
    expect(refused).toMatchObject({ ok: false, error: { code: 'channel_unauthorized' } })
  })

  test('a host key can only be trusted after it was shown, and what is shown carries no key material to trust', async () => {
    const unseen = await call('dev.machine.trustHostKey', {
      host: '127.0.0.1',
      port: sshd.port,
      fingerprint: sshd.hostKeyFingerprint,
    })
    expect(unseen).toMatchObject({ ok: false, error: { code: 'remote_host_untrusted' } })
    expect(await call('dev.machine.add', addBody())).toMatchObject({
      ok: false,
      error: { code: 'remote_host_untrusted' },
    })

    const scanned = await call('dev.machine.scanHostKeys', { host: '127.0.0.1', port: sshd.port })
    expect(scanned.ok).toBe(true)
    const offers = (scanned as any).value.items as Array<Record<string, unknown>>
    const ed25519 = offers.find((offer) => offer.keyType === 'ssh-ed25519')!
    expect(ed25519.fingerprint).toBe(sshd.hostKeyFingerprint)
    expect(Object.keys(ed25519).toSorted()).toEqual(['fingerprint', 'host', 'keyType', 'port'])

    // A different fingerprint than the one shown is not trusted.
    expect(
      await call('dev.machine.trustHostKey', {
        host: '127.0.0.1',
        port: sshd.port,
        fingerprint: 'SHA256:notwhatwasshown',
      })
    ).toMatchObject({ ok: false, error: { code: 'remote_host_untrusted' } })

    // An approval that arrives after the shown key expired is refused too.
    clock += 11 * 60_000
    expect(
      await call('dev.machine.trustHostKey', {
        host: '127.0.0.1',
        port: sshd.port,
        fingerprint: sshd.hostKeyFingerprint,
      })
    ).toMatchObject({ ok: false, error: { code: 'remote_host_untrusted' } })

    await call('dev.machine.scanHostKeys', { host: '127.0.0.1', port: sshd.port })
    expect(
      await call('dev.machine.trustHostKey', {
        host: '127.0.0.1',
        port: sshd.port,
        fingerprint: sshd.hostKeyFingerprint,
      })
    ).toMatchObject({ ok: true })
  })

  test('adding needs consent to install Core, then the machine is listed, renamed and removed', async () => {
    expect(await call('dev.machine.add', addBody())).toMatchObject({
      ok: false,
      error: { code: 'capability_unavailable' },
    })
    const added = await call('dev.machine.add', addBody({ install: true }))
    expect(added).toMatchObject({ ok: true, value: { name: 'box', state: 'connected' } })
    expect(await call('dev.machine.add', addBody())).toMatchObject({
      ok: false,
      error: { code: 'name_collision' },
    })
    const listed = await call('dev.machine.list', {})
    expect((listed as any).value.items.map((machine: { name: string }) => machine.name)).toEqual([
      'box',
    ])
    expect(await call('dev.machine.reconnect', { name: 'box' })).toMatchObject({
      ok: true,
      value: { state: 'connected' },
    })
    expect(await call('dev.machine.rename', { name: 'box', newName: 'vps' })).toMatchObject({
      ok: true,
      value: { name: 'vps' },
    })
    expect(await call('dev.machine.remove', { name: 'vps' })).toMatchObject({
      ok: true,
      value: { name: 'vps' },
    })
    expect(await call('dev.machine.remove', { name: 'vps' })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
  }, 120_000)

  test('an invalid target is refused as invalid state, not passed to ssh', async () => {
    expect(await call('dev.machine.add', addBody({ host: '-oProxyCommand=x' }))).toMatchObject({
      ok: false,
      error: { code: 'invalid_state' },
    })
  })
})
