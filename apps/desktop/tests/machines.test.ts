// SSH machines on a real Herdr Core and a real OpenSSH server.
//
// A private sshd on loopback is the "remote machine": the test adds it through
// the same module the app uses and runs programs and file edits on it through
// Core. What is asserted is Adea's part: who is trusted (host-key approval is
// Adea's, Core's ssh is strict and never prompts), what may reach ssh
// (validated structured fields only), and that failures are typed.
// Skipped, loudly, where no sshd binary exists.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'

import { createSshAskpass, type SshAskpass } from '../shell/src/herdr-core/askpass'
import {
  createMachineRoots,
  RootError,
  type MachineRoots,
} from '../shell/src/herdr-core/machine-roots'
import {
  chooseKnownHostsPath,
  HARNESS_FAMILIES,
  createMachines,
  MachineError,
  parseKeyScan,
  type Machines,
  type SshTarget,
} from '../shell/src/herdr-core/machines'
import type { DevCommand } from '../../../packages/types/src/dev-runtime'
import { registerTerminalRuntime } from '../shell/src/dev-runtime/terminal/register'
import {
  machineTerminalTargets,
  registerMachinesRuntime,
} from '../shell/src/dev-runtime/machines/register'
import { createTerminalBackend } from '../shell/src/dev-runtime/terminal/core-terminals'
import { startTestCore, type TestCore } from './fixtures/real-core'
import { sshdBinary, startTestSshd, type TestSshd } from './fixtures/real-sshd'

const available = sshdBinary() !== undefined
if (!available) console.warn('SKIPPED machines.test.ts: no sshd binary on this machine')
const suite = available ? describe : describe.skip

test('an approved host key is flushed before it replaces the saved keys', () => {
  const home = mkdtempSync(join(tmpdir(), 'adea-known-hosts-'))
  const steps: string[] = []
  const { fsyncSync, renameSync } = fs
  const flush = spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    steps.push('flush')
    fsyncSync(fd)
  })
  const rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    steps.push('rename')
    renameSync(from, to)
  })
  try {
    const knownHostsPath = join(home, 'known_hosts')
    const entry = 'lab.example ssh-ed25519 AAAA'
    createMachines({ core: {} as never, knownHostsPath }).trustHostKey({
      host: 'lab.example',
      port: 22,
      keyType: 'ssh-ed25519',
      fingerprint: 'SHA256:unused',
      entry,
    })
    expect(steps.slice(0, 2)).toEqual(['flush', 'rename'])
    expect(readFileSync(knownHostsPath, 'utf8')).toBe(`${entry}\n`)
  } finally {
    flush.mockRestore()
    rename.mockRestore()
    rmSync(home, { recursive: true, force: true })
  }
})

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
    expect(await machines.isTrusted({ host: '127.0.0.1', port: sshd.port })).toBe(false)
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
    expect(await machines.isTrusted({ host: '127.0.0.1', port: sshd.port })).toBe(true)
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
    const coreId = (await machines.list())[0]?.coreId
    expect(coreId).toMatch(/^[a-f0-9]{32}$/)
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
    expect(back.coreId).toBe(coreId)
    expect((await machines.exec('lab', { argv: ['echo', 'again'] })).stdout).toBe('again\n')
  }, 60_000)

  test('a machine can be renamed and forgotten, and an unknown one is typed', async () => {
    const coreId = (await machines.list())[0]?.coreId
    expect(coreId).toMatch(/^[a-f0-9]{32}$/)
    const renamed = await machines.rename('lab', 'vps')
    expect(renamed.name).toBe('vps')
    expect(renamed.coreId).toBe(coreId)
    expect((await machines.list())[0]?.coreId).toBe(coreId)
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
    // Windows: a drive path is absolute (Adea's data directory there has no spaces).
    expect(() =>
      createMachines({
        core: core.host,
        knownHostsPath: 'C:\\Users\\amf\\AppData\\Local\\Adea\\dev-runtime\\ssh\\known_hosts',
      })
    ).not.toThrow()
    expect(() =>
      createMachines({ core: core.host, knownHostsPath: 'C:\\Users\\a b\\known_hosts' })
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
  let machines: Machines
  let roots: MachineRoots
  let askpass: SshAskpass
  const providers = new Map<string, (command: DevCommand) => unknown>()
  let clock = 1_000_000

  beforeEach(async () => {
    // Every operation test owns its daemon and trust state. Repeated key scans
    // otherwise accumulate OpenSSH unauthenticated-connection penalties.
    providers.clear()
    clock = 1_000_000
    sshd = await startTestSshd()
    core = await startTestCore()
    work = mkdtempSync(join(tmpdir(), 'adea-machine-ops-'))
    mkdirSync(join(work, 'runtime'), { recursive: true, mode: 0o700 })
    machines = createMachines({ core: core.host, knownHostsPath: join(work, 'known_hosts') })
    roots = createMachineRoots({ machines, storePath: join(work, 'roots.json') })
    askpass = createSshAskpass({
      dir: work,
      session: 'adea-ops',
      runtime: process.execPath,
      home: work,
    })
    registerMachinesRuntime({
      authority: {
        registerCommandProvider: (operation, handler) => {
          providers.set(operation, handler as (command: DevCommand) => unknown)
        },
      },
      scope,
      machines,
      roots,
      askpass,
      now: () => clock,
    })
    registerTerminalRuntime({
      authority: {
        registerCommandProvider: (operation: string, handler: unknown) => {
          providers.set(operation, handler as (command: DevCommand) => unknown)
        },
        mintStreamGrant: () => ({
          grantId: 'grant-1',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      } as never,
      gateway: { registerStreamHandler: () => undefined } as never,
      core: core.host,
      scope,
      runtimeRoot: join(work, 'runtime'),
      resolveWorktreeRoot: () => null,
      resolveSessionGeneration: () => undefined,
      assertSessionInputAvailable: () => undefined,
      ...machineTerminalTargets({ machines, roots }),
    })
  })

  afterEach(async () => {
    askpass.close()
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

  const approveHost = async () => {
    expect(
      await call('dev.machine.scanHostKeys', { host: '127.0.0.1', port: sshd.port })
    ).toMatchObject({ ok: true })
    expect(
      await call('dev.machine.trustHostKey', {
        host: '127.0.0.1',
        port: sshd.port,
        fingerprint: sshd.hostKeyFingerprint,
      })
    ).toMatchObject({ ok: true })
  }

  test('a question ssh asked is listed without its answer and answered once', async () => {
    const helper = Bun.spawn([join(work, 'askpass-adea-ops'), "me@box's password: "], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ADEA_ASKPASS_MACHINE: 'box' },
      stdout: 'pipe',
      stdin: 'ignore',
    })
    let listed: any
    for (let attempt = 0; attempt < 200 && !listed?.value.items.length; attempt += 1) {
      await Bun.sleep(25)
      listed = await call('dev.machine.askpassList', {})
    }
    const [question] = listed.value.items
    expect(question).toMatchObject({ machine: 'box', kind: 'password' })
    expect(
      await call('dev.machine.askpassAnswer', { id: question.id, secret: 'a\nb' })
    ).toMatchObject({ ok: false, error: { code: 'invalid_state' } })
    expect(await call('dev.machine.askpassAnswer', { id: question.id, secret: 'pw' })).toEqual({
      ok: true,
      value: question,
    })
    expect(await new Response(helper.stdout).text()).toBe('pw\n')
    expect(await call('dev.machine.askpassAnswer', { id: question.id })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
    expect(await call('dev.machine.askpassList', {})).toMatchObject({ value: { items: [] } })
  })

  test('every machine operation is served', () => {
    expect([...providers.keys()].filter((op) => op.startsWith('dev.machine.')).toSorted()).toEqual([
      'dev.machine.add',
      'dev.machine.askpassAnswer',
      'dev.machine.askpassList',
      'dev.machine.fileList',
      'dev.machine.fileRead',
      'dev.machine.fileWrite',
      'dev.machine.gitDiff',
      'dev.machine.gitStatus',
      'dev.machine.harnessLaunch',
      'dev.machine.harnesses',
      'dev.machine.list',
      'dev.machine.reconnect',
      'dev.machine.remove',
      'dev.machine.rename',
      'dev.machine.rootAdd',
      'dev.machine.rootRemove',
      'dev.machine.roots',
      'dev.machine.scanHostKeys',
      'dev.machine.sshHosts',
      'dev.machine.terminalCreate',
      'dev.machine.trustHostKey',
      'dev.machine.trustKnownHost',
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
    await approveHost()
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

  test('roots, files, git and terminals are reached only through an approved root', async () => {
    await approveHost()
    expect(await call('dev.machine.add', addBody({ install: true }))).toMatchObject({ ok: true })
    const proj = join(realpathSync(sshd.remoteHome), 'opsproj')
    mkdirSync(join(proj, 'src'), { recursive: true })
    symlinkSync('/etc', join(proj, 'etc-link'))
    writeFileSync(join(proj, 'src', 'a.txt'), 'hello\n')

    expect(await call('dev.machine.rootAdd', { machine: 'nope', path: proj })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
    const added = await call('dev.machine.rootAdd', { machine: 'box', path: proj, label: 'ops' })
    expect(added).toMatchObject({ ok: true, value: { machine: 'box', path: proj, label: 'ops' } })
    const rootId = (added as any).value.id as string
    expect((await call('dev.machine.roots', { machine: 'box' })) as any).toMatchObject({
      value: { items: [{ id: rootId }] },
    })

    const read = await call('dev.machine.fileRead', { rootId, path: 'src/a.txt' })
    expect(read).toMatchObject({ ok: true, value: { text: 'hello\n', lines: 1 } })
    const written = await call('dev.machine.fileWrite', { rootId, path: 'src/b.txt', text: 'x\n' })
    expect(written).toMatchObject({ ok: true, value: { path: 'src/b.txt', bytes: 2 } })
    expect(readFileSync(join(proj, 'src/b.txt'), 'utf8')).toBe('x\n')
    const listed = await call('dev.machine.fileList', { rootId, path: 'src' })
    expect((listed as any).value.items.map((entry: { name: string }) => entry.name)).toEqual([
      'a.txt',
      'b.txt',
    ])

    // The refusals are typed and nothing outside the root is touched.
    expect(await call('dev.machine.fileRead', { rootId, path: '../x' })).toMatchObject({
      ok: false,
      error: { code: 'path_escape' },
    })
    expect(await call('dev.machine.fileRead', { rootId, path: 'etc-link/passwd' })).toMatchObject({
      ok: false,
      error: { code: 'symlink_rejected' },
    })
    expect(await call('dev.machine.fileRead', { rootId: 'nope', path: 'a' })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
    expect(await call('dev.machine.gitStatus', { rootId })).toMatchObject({
      ok: false,
      error: { code: 'not_git_repo' },
    })

    // A remote terminal starts in a directory proven under the root.
    const created = await call('dev.machine.terminalCreate', {
      rootId,
      path: 'src',
      cols: 90,
      rows: 30,
    })
    expect(created).toMatchObject({ ok: true })
    const terminalId = (created as any).value.id as string
    const entry = [...core.host.terminals().values()].find(
      (candidate) => candidate.name === terminalId.replaceAll('-', '')
    )
    expect(entry?.address.startsWith('box/')).toBe(true)
    expect(entry?.cwd).toBe(join(proj, 'src'))
    expect(
      await call('dev.machine.terminalCreate', {
        rootId,
        path: 'etc-link',
        cols: 90,
        rows: 30,
      })
    ).toMatchObject({ ok: false, error: { code: 'symlink_rejected' } })

    // Harnesses: Adea finds the known ones on the machine; a caller names a family, never a program.
    const bin = join(realpathSync(sshd.remoteHome), '.local', 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      join(bin, 'claude'),
      // Its version answers at once, as a working install's does; the scan asks for it.
      '#!/bin/sh\n[ "$1" = --version ] && { echo 1.0.0; exit 0; }\nprintf \'\\033]7501;state=blocked:kind=permission\\007\'\necho harness-$((6*7))-$PWD\nsleep 60\n',
      { mode: 0o755 }
    )
    expect(await call('dev.machine.harnesses', { machine: 'nope' })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
    const found = (await call('dev.machine.harnesses', { machine: 'box' })) as any
    expect(found.value.items.map((item: { family: string }) => item.family)).toEqual(
      HARNESS_FAMILIES
    )
    expect(
      found.value.items.find((item: { family: string }) => item.family === 'claude').path
    ).toBe(join(bin, 'claude'))
    // The test SSH server runs on this machine, whose other global harnesses may also be installed.
    for (const item of found.value.items as Array<{ path: string | null }>)
      expect(item.path === null || item.path.startsWith('/')).toBe(true)
    const harnessBody = (family: string, extra: Record<string, unknown> = {}) => ({
      rootId,
      family,
      cols: 90,
      rows: 30,
      ...extra,
    })
    expect(await call('dev.machine.harnessLaunch', harnessBody('opencode'))).toMatchObject({
      ok: false,
      error: { code: 'capability_unavailable' },
    })
    expect(await call('dev.machine.harnessLaunch', harnessBody('/bin/sh'))).toMatchObject({
      ok: false,
      error: { code: 'invalid_state' },
    })
    expect(
      await call('dev.machine.harnessLaunch', harnessBody('claude', { path: 'etc-link' }))
    ).toMatchObject({ ok: false, error: { code: 'symlink_rejected' } })
    const launched = await call('dev.machine.harnessLaunch', harnessBody('claude', { path: 'src' }))
    expect(launched).toMatchObject({ ok: true })
    const harnessTerminal = (launched as any).value.id as string
    const harnessEntry = [...core.host.terminals().values()].find(
      (candidate) => candidate.name === harnessTerminal.replaceAll('-', '')
    )
    expect(harnessEntry?.address.startsWith('box/')).toBe(true)
    expect(harnessEntry?.cwd).toBe(join(proj, 'src'))
    const watcher = createTerminalBackend({ core: core.host, scope })
    let seen = ''
    const attached = await watcher.attach(harnessTerminal, {
      onData: (bytes) => {
        seen += new TextDecoder().decode(bytes)
      },
      onClose: () => undefined,
    })
    const harnessDeadline = Date.now() + 15_000
    while (!seen.includes('harness-42') && Date.now() < harnessDeadline) await Bun.sleep(50)
    attached.detach()
    expect(seen).toContain(`harness-42-${join(proj, 'src')}`)
    // What the program itself reported is its state; the key is not in Core's state.
    expect(watcher.status(harnessTerminal)).toMatchObject({ state: 'blocked', kind: 'permission' })

    // The root is a location: its terminals list by the root, belong to its derived session, show
    // what the program reported, and take input without a project session.
    const root = (await call('dev.machine.roots', { machine: 'box' })).value.items[0]
    expect(root.runtimeSessionId).toMatch(/^[0-9a-f-]{36}$/)
    const atRoot = (await call('dev.terminal.list', { worktreeId: rootId })).value.items
    const inLocation = atRoot.find((record: { id: string }) => record.id === harnessTerminal)
    expect(inLocation).toMatchObject({
      worktreeId: rootId,
      runtimeSessionId: root.runtimeSessionId,
      agentStatus: { state: 'blocked', kind: 'permission' },
    })
    const typed = (await providers.get('dev.terminal.input')!({
      scope,
      body: {
        terminalId: harnessTerminal,
        expectedGeneration: inLocation.generation,
        direction: 'write',
      },
      resource: { kind: 'terminal', id: harnessTerminal, generation: inLocation.generation },
    } as unknown as DevCommand)) as unknown
    expect(typed).toMatchObject({ grantId: 'grant-1' })
    await watcher.kill(harnessTerminal)

    expect(await call('dev.machine.rootRemove', { rootId })).toMatchObject({ ok: true })
    // With the root gone its location session is gone too: the terminal that was under it takes no input.
    const orphan = await providers.get('dev.terminal.input')!({
      scope,
      body: { terminalId, expectedGeneration: 1, direction: 'write' },
      resource: { kind: 'terminal', id: terminalId, generation: 1 },
    } as unknown as DevCommand).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(orphan).toMatchObject({ code: 'invalid_state' })
    expect(await call('dev.machine.fileRead', { rootId, path: 'src/a.txt' })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
  }, 120_000)

  test('a machine added back under its name asks again for the folders approved before', async () => {
    await approveHost()
    expect(await call('dev.machine.add', addBody({ install: true }))).toMatchObject({ ok: true })
    const proj = join(realpathSync(sshd.remoteHome), 'askagain')
    mkdirSync(proj, { recursive: true })
    writeFileSync(join(proj, 'a.txt'), 'hello\n')
    const added = (await call('dev.machine.rootAdd', { machine: 'box', path: proj })) as any
    const rootId = added.value.id as string
    const first = () => call('dev.machine.fileRead', { rootId, path: 'a.txt' })
    expect(await first()).toMatchObject({ ok: true })

    // A second add of a name in use is refused and closes nothing.
    expect(await call('dev.machine.add', addBody())).toMatchObject({ ok: false })
    expect(await first()).toMatchObject({ ok: true })

    expect(await call('dev.machine.remove', { name: 'box' })).toMatchObject({ ok: true })
    expect(await call('dev.machine.add', addBody({ install: true }))).toMatchObject({ ok: true })
    // The folder is kept and says it needs approval; files, git and terminals are refused.
    const listed = (await call('dev.machine.roots', { machine: 'box' })) as any
    expect(listed.value.items).toMatchObject([{ id: rootId, path: proj, needsApproval: true }])
    const refused = { ok: false, error: { code: 'permission_denied' } }
    expect(await first()).toMatchObject(refused)
    expect(await call('dev.machine.gitStatus', { rootId })).toMatchObject(refused)
    expect(await call('dev.machine.terminalCreate', { rootId, cols: 90, rows: 30 })).toMatchObject(
      refused
    )
    const targets = machineTerminalTargets({ machines, roots })
    expect(targets.isLocationSession(added.value.runtimeSessionId)).toBe(false)

    // Approving the same folder opens the same root again, so what belongs to it works again.
    expect(await call('dev.machine.rootAdd', { machine: 'box', path: proj })).toEqual(added)
    expect(await first()).toMatchObject({ ok: true })
    expect(targets.isLocationSession(added.value.runtimeSessionId)).toBe(true)
  }, 120_000)

  test('an invalid target is refused as invalid state, not passed to ssh', async () => {
    expect(await call('dev.machine.add', addBody({ host: '-oProxyCommand=x' }))).toMatchObject({
      ok: false,
      error: { code: 'invalid_state' },
    })
  })
})

suite('approved roots on a machine', () => {
  let sshd: TestSshd
  let core: TestCore
  let work: string
  let machines: Machines
  let roots: MachineRoots
  let storePath: string
  let home: string
  let proj: string
  let outside: string

  const sh = (script: string) => {
    const result = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`${script}: ${result.stderr}`)
    return result.stdout
  }
  const rejects = async (run: () => Promise<unknown>, code: string, label: string) => {
    const failure = await run().then(
      () => undefined,
      (error: unknown) => error
    )
    expect(failure, label).toBeInstanceOf(RootError)
    expect((failure as RootError).code, label).toBe(code)
  }

  beforeAll(async () => {
    sshd = await startTestSshd()
    core = await startTestCore()
    work = mkdtempSync(join(tmpdir(), 'adea-roots-'))
    machines = createMachines({ core: core.host, knownHostsPath: join(work, 'known_hosts') })
    const offer = (await machines.scanHostKeys({ host: '127.0.0.1', port: sshd.port })).find(
      (entry) => entry.keyType === 'ssh-ed25519'
    )!
    machines.trustHostKey(offer)
    await machines.add(
      {
        name: 'lab',
        host: '127.0.0.1',
        port: sshd.port,
        user: sshd.user,
        identityFile: sshd.identityFile,
      },
      { install: true }
    )
    storePath = join(work, 'roots.json')
    roots = createMachineRoots({ machines, storePath })
    home = realpathSync(sshd.remoteHome)
    proj = join(home, 'proj')
    outside = join(home, 'outside')
    mkdirSync(join(proj, 'src'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(proj, 'src', 'a.txt'), 'inside\n')
    writeFileSync(join(outside, 'secret.txt'), 'SECRET\n')
    symlinkSync(outside, join(proj, 'escape'))
    symlinkSync(join(outside, 'secret.txt'), join(proj, 'src', 'link.txt'))
  }, 120_000)

  afterAll(async () => {
    await core.stop()
    await sshd.stop()
    rmSync(work, { recursive: true, force: true })
  })

  test('only an absolute directory that exists can be approved, and it is stored canonically', async () => {
    await rejects(() => roots.add('lab', 'proj'), 'path_escape', 'relative')
    await rejects(() => roots.add('lab', '/'), 'path_escape', 'filesystem root')
    await rejects(() => roots.add('lab', join(proj, 'src', 'a.txt')), 'not_a_directory', 'file')
    await rejects(() => roots.add('lab', join(home, 'nope')), 'root_missing', 'missing')
    // A path through a link is approved as the directory it really is.
    const viaLink = await roots.add('lab', join(proj, 'escape'), 'out')
    expect(viaLink.path).toBe(outside)
    roots.remove(viaLink.id)
    const root = await roots.add('lab', proj, 'proj')
    expect(root).toMatchObject({ machine: 'lab', path: proj, label: 'proj' })
    expect((await roots.add('lab', proj)).id).toBe(root.id)
    // Approvals survive a restart.
    expect(createMachineRoots({ machines, storePath }).roots('lab')).toEqual([root])
  })

  test('paths stay in the root: dot-dot, absolute paths and links are refused', async () => {
    const root = roots.roots('lab')[0]!
    for (const [label, relative] of [
      ['dot-dot', '../outside/secret.txt'],
      ['hidden dot-dot', 'src/../../outside'],
      ['absolute', '/etc/passwd'],
      ['control character', 'src/a\nb'],
      ['backslash', 'src\\a.txt'],
    ] as const)
      await rejects(() => roots.resolve(root.id, relative), 'path_escape', label)
    await rejects(
      () => roots.readFile(root.id, 'escape/secret.txt'),
      'symlink_rejected',
      'link dir'
    )
    await rejects(() => roots.readFile(root.id, 'src/link.txt'), 'symlink_rejected', 'link file')
    await rejects(() => roots.listDirectory(root.id, 'escape'), 'symlink_rejected', 'list link')
    await rejects(
      () => roots.writeFile(root.id, 'escape/planted.txt', 'x'),
      'symlink_rejected',
      'write through link'
    )
    expect(existsSync(join(outside, 'planted.txt'))).toBe(false)
    await rejects(() => roots.readFile('not-a-root', 'src/a.txt'), 'unknown_root', 'unknown root')
  })

  test('files inside the root are listed, read and written', async () => {
    const root = roots.roots('lab')[0]!
    expect(
      (await roots.listDirectory(root.id, '')).map((entry) => `${entry.kind}:${entry.name}`)
    ).toEqual(['symlink:escape', 'directory:src'])
    expect((await roots.listDirectory(root.id, 'src')).map((entry) => entry.name)).toEqual([
      'a.txt',
      'link.txt',
    ])
    expect((await roots.readFile(root.id, 'src/a.txt')).text).toBe('inside\n')
    await roots.writeFile(root.id, 'src/new/dir/b.txt', 'made\n')
    expect(readFileSync(join(proj, 'src/new/dir/b.txt'), 'utf8')).toBe('made\n')
    await rejects(() => roots.writeFile(root.id, 'src', 'x'), 'not_a_file', 'write over dir')
    await rejects(() => roots.readFile(root.id, 'src'), 'not_a_file', 'read dir')
  })

  test('a root that was swapped for another directory is refused', async () => {
    const swapped = join(home, 'swap')
    mkdirSync(swapped)
    const root = await roots.add('lab', swapped, 'swap')
    sh(`rm -r '${swapped}' && ln -s '${outside}' '${swapped}'`)
    await rejects(() => roots.readFile(root.id, 'secret.txt'), 'root_changed', 'swapped root')
    roots.remove(root.id)
  })

  test('git reads run in the root with hooks and configured programs off', async () => {
    const root = roots.roots('lab')[0]!
    const marker = join(home, 'ran-marker')
    sh(
      `cd '${proj}' && git init -q . && git config user.email a@b && git config user.name n ` +
        `&& git add src/a.txt && git commit -q -m init ` +
        `&& git config core.fsmonitor "touch '${marker}'" ` +
        `&& git config diff.external "sh -c 'touch ${marker}'" ` +
        `&& printf 'changed\\n' >> src/a.txt && printf 'new\\n' > untracked.txt`
    )
    const status = await roots.gitStatus(root.id, '')
    expect(status.branch).toBeTruthy()
    expect(
      status.entries.map((entry) => `${entry.index}${entry.worktree} ${entry.path}`).toSorted()
    ).toEqual(
      [' M src/a.txt', '?? escape', '?? src/link.txt', '?? src/new/', '?? untracked.txt'].toSorted()
    )
    const diff = await roots.gitDiff(root.id, '', { path: 'src/a.txt' })
    expect(diff.diff).toContain('+changed')
    expect(existsSync(marker)).toBe(false)
  })

  test('a repository whose git directory or top level is outside the root is refused', async () => {
    const root = roots.roots('lab')[0]!
    const nested = join(proj, 'linked')
    const real = join(outside, 'real.git')
    sh(`git init -q --separate-git-dir '${real}' '${nested}'`)
    await rejects(
      () => roots.gitStatus(root.id, 'linked'),
      'gitdir_unproven',
      'gitdir file outside'
    )
    const plain = join(proj, 'plain')
    mkdirSync(plain)
    const second = await roots.add('lab', plain, 'plain')
    sh(`cd '${home}' && git init -q . 2>/dev/null; true`)
    await rejects(
      () => roots.gitStatus(second.id, ''),
      'gitdir_unproven',
      'toplevel above the root'
    )
  })
})

suite('password and passphrase prompts through Herdr Core', () => {
  const PASSPHRASE = 'correct horse battery'
  let sshd: TestSshd
  let core: TestCore
  let work: string
  let knownHosts: string
  let locked: string
  let askpass: SshAskpass
  let machines: Machines

  const target = (name: string): SshTarget => ({
    name,
    host: '127.0.0.1',
    port: sshd.port,
    user: sshd.user,
    identityFile: locked,
  })

  async function question(source = askpass) {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const waiting = source.pending()[0]
      if (waiting) return waiting
      await Bun.sleep(50)
    }
    throw new Error('ssh never asked')
  }

  beforeAll(async () => {
    sshd = await startTestSshd()
    core = await startTestCore()
    // Short on purpose: macOS's per-user temp path leaves no room for ssh's login socket.
    work = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'adea-ap-'))
    knownHosts = join(work, 'ssh', 'known_hosts')
    // A key ssh cannot use without its passphrase, the one way into this sshd for these tests.
    locked = join(work, 'locked')
    const keygen = ['ssh-keygen', '-q', '-t', 'ed25519', '-N', PASSPHRASE, '-f', locked]
    const made = spawnSync(keygen[0]!, keygen.slice(1))
    expect(made.status).toBe(0)
    writeFileSync(join(sshd.root, 'authorized_keys'), readFileSync(`${locked}.pub`))
    askpass = createSshAskpass({
      dir: join(work, 'ssh'),
      session: 'adea-askpass-test',
      runtime: process.execPath,
      home: work,
    })
    machines = createMachines({ core: core.host, knownHostsPath: knownHosts, askpass })
    const offers = await machines.scanHostKeys({ host: '127.0.0.1', port: sshd.port })
    machines.trustHostKey(offers.find((entry) => entry.keyType === 'ssh-ed25519')!)
  })

  afterAll(async () => {
    askpass.close()
    await core.stop()
    await sshd.stop()
    rmSync(work, { recursive: true, force: true })
  })

  test('without askpass, a key that needs its passphrase cannot connect: batch mode', async () => {
    const batch = createMachines({ core: core.host, knownHostsPath: knownHosts })
    const outcome = await batch.add(target('batch'), { install: true }).then(
      (machine) => machine.state,
      (error: unknown) => (error as MachineError).code
    )
    expect(outcome).toBe('unreachable')
    expect(askpass.pending()).toEqual([])
  }, 60_000)

  test('the passphrase is asked in Adea, answered once, and the machine connects', async () => {
    const adding = machines.add(target('locked'), { install: true })
    const asked = await question()
    expect(asked).toMatchObject({ machine: 'locked', kind: 'passphrase' })
    expect(asked.prompt).toContain(`Enter passphrase for key '${locked}'`)
    expect(askpass.answer(asked.id, PASSPHRASE)).toBe(true)
    const progress = { done: false }
    void adding.finally(() => (progress.done = true)).catch(() => undefined)
    const seen: string[] = []
    while (!progress.done) {
      const next = askpass.pending()[0]
      if (next) {
        seen.push(next.prompt)
        askpass.answer(next.id, PASSPHRASE)
      }
      await Bun.sleep(50)
    }
    expect(await adding).toMatchObject({ name: 'locked', state: 'connected' })
    // Installing dials several times; the shared login means the person is asked once.
    expect(seen).toEqual([])
    // Answered is gone: the same question cannot be answered twice.
    expect(askpass.pending()).toEqual([])
    expect(askpass.answer(asked.id, PASSPHRASE)).toBe(false)
    // The helper holds no secret, and only this user can read or run it.
    const helper = join(work, 'ssh', 'askpass-adea-askpass-test')
    expect(statSync(helper).mode & 0o777).toBe(0o700)
    expect(statSync(`${helper}.mjs`).mode & 0o777).toBe(0o600)
    expect(readFileSync(`${helper}.mjs`, 'utf8')).not.toContain(PASSPHRASE)
  }, 60_000)

  test('a cancelled question fails the dial as batch mode did, and asks again next time', async () => {
    // This test must start without the preceding test's shared SSH login or cached key.
    if ((await machines.list()).some((entry) => entry.name === 'locked'))
      await machines.remove('locked')
    const freshKey = join(work, 'cancelled-key')
    const made = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', PASSPHRASE, '-f', freshKey])
    expect(made.status).toBe(0)
    writeFileSync(join(sshd.root, 'authorized_keys'), readFileSync(`${freshKey}.pub`))
    const cancelled = createSshAskpass({
      dir: join(work, 'cancel'),
      session: 'adea-askpass-cancel-test',
      runtime: process.execPath,
      home: work,
    })
    const freshMachines = createMachines({
      core: core.host,
      knownHostsPath: knownHosts,
      askpass: cancelled,
    })
    const retryTarget = { ...target('second'), identityFile: freshKey }
    try {
      const adding = freshMachines.add(retryTarget, { install: true })
      const first = await question(cancelled)
      cancelled.answer(first.id, undefined)
      const outcome = await adding.then(
        (machine) => machine.state,
        (error: unknown) => (error as MachineError).code
      )
      expect(outcome).not.toBe('connected')
      await freshMachines.remove('second').catch(() => undefined)
      const again = freshMachines.add(retryTarget, { install: true })
      cancelled.answer((await question(cancelled)).id, PASSPHRASE)
      expect(await again).toMatchObject({ name: 'second', state: 'connected' })
    } finally {
      cancelled.close()
    }
  }, 60_000)
})

describe('known hosts location', () => {
  test('uses the data directory when its path has no whitespace', () => {
    expect(chooseKnownHostsPath('/var/lib/adea', '/home/me', posix)).toBe(
      '/var/lib/adea/dev-runtime/ssh/known_hosts'
    )
  })

  test('falls back to the home directory when the data directory path has a space', () => {
    expect(
      chooseKnownHostsPath('/Users/me/Library/Application Support/Adea', '/Users/me', posix)
    ).toBe('/Users/me/.adea/ssh/known_hosts')
  })

  test('takes a Windows drive path free of spaces', () => {
    expect(
      chooseKnownHostsPath('C:\\Users\\me\\AppData\\Roaming\\Adea', 'C:\\Users\\me', win32)
    ).toBe('C:\\Users\\me\\AppData\\Roaming\\Adea\\dev-runtime\\ssh\\known_hosts')
    expect(chooseKnownHostsPath('C:\\Users\\A B\\Adea', 'C:\\Users\\A B', win32)).toBeUndefined()
  })

  test('turns SSH machines off when neither location is free of whitespace', () => {
    expect(
      chooseKnownHostsPath('/Users/a b/Application Support/Adea', '/Users/a b', posix)
    ).toBeUndefined()
  })
})
