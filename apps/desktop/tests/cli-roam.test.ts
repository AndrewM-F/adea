// Pi Roam under `adea serve` (docs/specs/adea-cli.md, "Pi Roam"): the operator's choice and keys,
// and the chats another paired machine runs there.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { PeerDevAnswer } from '../../../packages/types/src/peer-dev-answer'
import type { RoamHostStatus } from '../../../packages/types/src/roam/host'
import {
  copyRoamKeys,
  followRoam,
  roamModelsPath,
  runInRoam,
  startHeadlessRoam,
  useRoamModel,
} from '../shell/src/cli/roam'
import { runCli, type CliIo } from '../shell/src/cli/main'
import { runRoamCommand } from '../shell/src/cli/roam-command'
import { startServe } from '../shell/src/cli/serve'
import { controlService, servicePlan } from '../shell/src/cli/service'
import { readCliConfig, writeCliConfig, writeServeStatus } from '../shell/src/cli/state'
import { createPeerDevRuntimeHost } from '../shell/src/dev-runtime/peer/peer-host'
import type { RoamSession } from '../shell/src/local-agent/roam-routes'
import { createDirectRoam } from '../shell/src/pi-device/direct-roam'

const directories: string[] = []
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'adea-cli-roam-'))
  directories.push(directory)
  return directory
}
const until = async (ready: () => boolean) => {
  for (let tries = 0; tries < 400 && !ready(); tries += 1) await Bun.sleep(5)
  expect(ready()).toBe(true)
}
function memoryStore() {
  const values = new Map<string, string>()
  return {
    get: (service: string, account: string) => values.get(`${service} ${account}`) ?? null,
    set: (service: string, account: string, value: string) =>
      void values.set(`${service} ${account}`, value),
    delete: (service: string, account: string) => void values.delete(`${service} ${account}`),
  }
}

/** Roam's providers, as `providers.watch`, `setKey` and `remove` treat them. */
function stand() {
  const providers = new Map<string, { type: string; key: string }>()
  const asked: string[] = []
  const chosen: unknown[] = []
  let made = 0
  const roam: RoamSession = {
    async call(op, input) {
      asked.push(op)
      if (op === 'setup.models')
        return {
          ok: [...providers].map(([provider, { type }]) => ({
            provider,
            name: type,
            models: [
              { model: 'big/one', name: 'Big', reasoning: true, contextWindow: 1 },
              { model: 'small', name: 'Small', reasoning: false, contextWindow: 1 },
            ],
          })),
        }
      if (op === 'setup.setModel') return { ok: void chosen.push(input) }
      const { type, key, replace, provider } = input as Record<string, string>
      if (op === 'providers.remove')
        return providers.delete(provider!) ? { ok: null } : { error: { code: 'not_found' } }
      if (type === 'unknown') return { error: { code: 'not_found' } }
      if (!replace && [...providers.values()].some((each) => each.type === type))
        return { error: { code: 'conflict', reason: 'exists' } }
      const id = replace ?? `p${(made += 1)}`
      providers.set(id, { type: type!, key: key! })
      return { ok: { provider: id } }
    },
    watch(_op, _input, { event }) {
      event({
        providers: [...providers].map(([provider, { type }]) => ({ provider, type, set: true })),
      })
      return () => {}
    },
  }
  return { roam, providers, asked, chosen }
}
const saved = (credentialId: string, provider: string, secret: string, revision = 1) =>
  ({ credentialId, provider, secret, revision }) as never

describe('the operator’s keys in Pi Roam', () => {
  test('are added, replaced and removed, and never set twice', async () => {
    const { roam, providers, asked } = stand()
    const file = join(scratch(), 'roam-keys.json')
    const log: string[] = []
    const copy = (...keys: never[]) =>
      copyRoamKeys({ roam, keys: { secrets: () => keys }, file, log: (line) => log.push(line) })
    expect(await copy(saved('a', 'openai', 'one'))).toBe(true)
    expect(await copy(saved('a', 'openai', 'one'))).toBe(true)
    expect(asked).toEqual(['providers.setKey'])
    await copy(saved('a', 'openai', 'two', 2))
    expect([...providers.values()]).toEqual([{ type: 'openai', key: 'two' }])
    // Removed and saved again before anyone looked: a new id for the same provider.
    await copy(saved('b', 'openai', 'three'))
    expect([...providers.values()]).toEqual([{ type: 'openai', key: 'three' }])
    expect(readFileSync(file, 'utf8')).not.toContain('three')
    await copy()
    expect(providers.size).toBe(0)
    expect(log).toEqual([])
  })

  test('one that Roam refuses is named without its secret and tried again', async () => {
    const { roam, providers } = stand()
    const log: string[] = []
    const keys = { secrets: () => [saved('a', 'unknown', 'hush'), saved('b', 'openai', 'one')] }
    const file = join(scratch(), 'roam-keys.json')
    expect(await copyRoamKeys({ roam, keys, file, log: (line) => log.push(line) })).toBe(false)
    expect(log).toEqual(['key for unknown: not_found'])
    expect(providers.size).toBe(1)
  })
})

test('the model of new chats is the operator’s choice, and never another', async () => {
  const { roam, providers, chosen } = stand()
  providers.set('p1', { type: 'openai', key: 'one' })
  const file = join(scratch(), 'models.json')
  const log: string[] = []
  const use = (model?: string) => useRoamModel({ roam, model, file, log: (line) => log.push(line) })
  expect(await use()).toBe(true)
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(['openai/big/one', 'openai/small'])
  expect(chosen).toEqual([])
  expect(await use('openai/big/one')).toBe(true)
  expect(await use('openai/small')).toBe(true)
  expect(chosen).toEqual([
    { provider: 'p1', model: 'big/one' },
    { provider: 'p1', model: 'small', thinking: 'off' },
  ])
  expect(await use('openai/gone')).toBe(false)
  expect(chosen).toHaveLength(2)
  expect(log).toEqual(['model openai/gone: no provider here offers it (adea roam model list)'])
})

describe('serve follows the choice', () => {
  function follow() {
    const { roam, asked } = stand()
    const now = {
      on: false,
      state: 'off' as RoamHostStatus['state'],
      version: 'none',
      model: undefined as string | undefined,
    }
    const calls: string[] = []
    const followed = followRoam({
      owner: {
        apply: async () => {
          calls.push(now.on ? 'on' : 'off')
          if (now.state !== 'failed') now.state = now.on ? 'ready' : 'off'
        },
        close: async () => void calls.push('close'),
        session: () => (now.state === 'ready' ? roam : undefined),
        status: () => ({ on: now.on, state: now.state }),
      },
      wanted: () => now.on,
      workspaceId: 'w',
      keys: () => ({ secrets: () => [saved('a', 'openai', 'one')] }),
      keysVersion: () => now.version,
      file: join(scratch(), 'roam-keys.json'),
      model: () => now.model,
      modelsFile: join(scratch(), 'roam-models.json'),
      log: () => {},
      checkMs: 60_000,
      retryMs: 1,
    })
    return { followed, now, calls, asked }
  }

  test('nothing starts while it is off, and turning it off or stopping serve ends it', async () => {
    const { followed, now, calls, asked } = follow()
    await followed.check()
    expect(calls).toEqual([])
    expect(followed.session()).toBeUndefined()
    now.on = true
    await followed.check()
    await followed.check()
    expect(followed.session()).toBeDefined()
    expect(asked).toEqual(['providers.setKey', 'setup.models'])
    now.model = 'openai/small'
    await followed.check()
    await followed.check()
    expect(asked.slice(2)).toEqual(['setup.models', 'setup.setModel'])
    now.on = false
    await followed.check()
    expect(followed.session()).toBeUndefined()
    await followed.stop()
    expect(calls).toEqual(['on', 'off', 'close'])
  })

  test('a start that failed is tried again by itself', async () => {
    const { followed, now, calls } = follow()
    now.on = true
    now.state = 'failed'
    for (let tries = 0; tries < 50 && calls.length < 3; tries += 1) {
      await followed.check()
      await Bun.sleep(2)
    }
    expect(calls).toEqual(['on', 'on', 'on'])
    await followed.stop()
  })

  test('off, the real composition installs and writes nothing', async () => {
    const serveDataDir = scratch()
    const roam = startHeadlessRoam({
      serveDataDir,
      entryDir: serveDataDir,
      cloudOrigin: 'https://adea.example',
      credentialStore: memoryStore() as never,
      log: () => {},
    })
    await roam.check()
    expect(roam.session()).toBeUndefined()
    expect(roam.status()).toEqual({ on: false, state: 'off' })
    await roam.stop()
    // Only whose machine it is and its device key, which its Dev Runtime reads too.
    const place = join(serveDataDir, 'dev-host')
    expect(readdirSync(place).toSorted()).toEqual(['desktop-state', 'dev-runtime'])
    expect(readdirSync(join(place, 'desktop-state'))).toEqual(['device.key'])
  })
})

/** Roam as one turn of `adea run` uses it. */
function answering(end: object) {
  const sent: unknown[] = []
  const roam: RoamSession = {
    call: async (op, input) => {
      sent.push([op, input])
      return { ok: { session: 's1', conversation: 'main' } }
    },
    watch(op, input, { event }) {
      sent.push([op, input])
      queueMicrotask(() => {
        event({ type: 'state', state: 'working', entry: 1 })
        event({ type: 'state', entry: 1, ...end })
      })
      return () => {}
    },
  }
  return { roam, sent }
}

describe('adea run', () => {
  test('sends one message in a chat of its own, and says how it ended', async () => {
    const { roam, sent } = answering({ state: 'answered', text: 'pong' })
    expect(await runInRoam(roam, 'ping')).toEqual({ reply: 'pong' })
    expect(sent).toMatchObject([
      ['turns.create', {}],
      ['turns.run', { session: 's1', text: 'ping', onCancel: 'stop' }],
    ])
    const failed = answering({ state: 'failed', reason: 'no_model' })
    expect(await runInRoam(failed.roam, 'ping')).toEqual({ code: 'no_model' })
    const silent: RoamSession = { ...roam, watch: () => () => {} }
    expect(await runInRoam(silent, 'ping', 1)).toEqual({ code: 'timed_out' })
  })

  test('asks the running serve, prints the reply and leaves nothing on disk', async () => {
    const dataDir = scratch()
    const { roam } = answering({ state: 'answered', text: 'pong' })
    const lines: string[] = []
    const terminal: CliIo = {
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      readLine: async () => null,
      readSecret: async () => null,
      environment: { ADEA_DATA_DIR: dataDir, ADEA_CLOUD_ORIGIN: 'http://localhost:3000' },
      entryDir: scratch(),
      openStore: () => memoryStore() as never,
      sleep: () => Bun.sleep(100),
    }
    const run = (...words: string[]) => runCli(['run', ...words], terminal)
    expect(await run()).toBe(2)
    expect(await run('ping')).toBe(1)
    expect(lines.at(-1)).toContain('adea serve is not running')
    let session: RoamSession | undefined = roam
    const serve = startServe({
      dataDir,
      cloudOrigin: 'http://localhost:3000',
      store: memoryStore() as never,
      bundle: undefined,
      softwareVersion: '0.0.0',
      log: () => {},
      startRoam: () => ({
        check: async () => {},
        session: () => session,
        status: () => ({ on: true, state: session ? 'ready' : 'failed', code: 'install_failed' }),
        stop: async () => {},
      }),
    })
    try {
      expect(await run('ping')).toBe(0)
      expect(lines.at(-1)).toBe('pong')
      session = undefined
      expect(await run('ping')).toBe(1)
      expect(lines.at(-1)).toContain('install_failed')
      const kept = readdirSync(join(dataDir, 'cli')).filter((name) => name.startsWith('run-'))
      expect(kept).toEqual([])
    } finally {
      await serve.stop()
    }
  })
})

test('adea roam keeps the other choices, and a key only sealed', async () => {
  const dataDir = scratch()
  writeCliConfig(dataDir, { updateChannel: 'daily' })
  const store = memoryStore() as never
  const lines: string[] = []
  const roam = (args: string[], secret: string | null = null) =>
    runRoamCommand({
      args,
      dataDir,
      store: () => store,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      readSecret: async () => secret,
    })
  expect(await roam([])).toBe(0)
  expect(await roam(['model', 'use', 'openai/big/one'])).toBe(0)
  expect(readCliConfig(dataDir)).toEqual({ updateChannel: 'daily', roamModel: 'openai/big/one' })
  mkdirSync(join(dataDir, 'cli'), { recursive: true })
  writeFileSync(roamModelsPath(dataDir), JSON.stringify(['openai/big/one', 'openai/small']))
  lines.length = 0
  expect(await roam(['model', 'list'])).toBe(0)
  expect(lines).toEqual(['openai/big/one  (chosen)', 'openai/small'])
  expect(await roam(['key', 'add', 'openai'], 'sk-first\n')).toBe(0)
  expect(await roam(['key', 'add', 'openai'], 'sk-second')).toBe(0)
  const file = join(dataDir, 'pi-device', 'machine-provider-keys.json')
  expect(readFileSync(file, 'utf8')).not.toContain('sk-')
  lines.length = 0
  expect(await roam(['key', 'list'])).toBe(0)
  expect(lines).toHaveLength(1)
  expect(await roam(['key', 'add', 'openai'], ' ')).toBe(1)
  expect(await roam(['key', 'remove', 'openai'])).toBe(0)
  expect(await roam(['key', 'remove', 'openai'])).toBe(1)
  expect(existsSync(file)).toBe(false)
  for (const wrong of [
    ['maybe'],
    ['on', 'now'],
    ['key'],
    ['key', 'add'],
    ['key', 'add', '../x'],
    ['model', 'use', 'x'],
  ])
    expect(await roam(wrong, 'sk')).toBe(2)
  expect(lines.join('\n')).not.toContain('sk-')
})

describe('a chat on a paired machine', () => {
  /** The machine's side is the real one; the sealing between them has its own tests. */
  function paired() {
    const state = { on: true, usable: true, access: 'full' as 'full' | 'view', lost: false }
    const asked: string[] = []
    let stopped = 0
    let tell = (_value: unknown) => {}
    const there: RoamSession = {
      async call(op, input) {
        asked.push(op)
        return op === 'refused'
          ? { error: { code: 'refused', reason: 'authority' } }
          : { ok: input }
      },
      watch(op, _input, { event }) {
        asked.push(op)
        tell = event
        event({ state: 'working' })
        return () => void (stopped += 1)
      },
    }
    const host = createPeerDevRuntimeHost({
      scope: { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' },
      label: () => 'Server',
      dispatch: () => Promise.reject(new Error('Roam never reaches the Dev Runtime')),
      roam: () => (state.on ? there : undefined),
      granted: () => true,
    })
    cleanups.push(() => host.detach())
    const roam = createDirectRoam(
      {
        usable: () => state.usable,
        peerDev: async (_id, request): Promise<PeerDevAnswer> => {
          const answer = await host(request, {
            peerId: 'desk',
            peerLabel: 'Desk',
            access: state.access,
            own: true,
          })
          if (state.lost)
            return { kind: 'refused', reason: 'outcome_unknown', code: 'RELAY_UNAVAILABLE' }
          return { kind: 'answered', ...answer }
        },
      },
      { busyMs: 1 }
    )
    return { state, asked, roam, tell: (value: unknown) => tell(value), stopped: () => stopped }
  }
  const signal = new AbortController().signal

  test('is started, followed and stopped like one of this computer', async () => {
    const { roam, asked, tell, stopped } = paired()
    const session = roam.session('m')!
    expect(await session.call('sessions.create', { name: 'x' }, signal)).toEqual({
      ok: { name: 'x' },
    })
    expect(await session.call('refused', {}, signal)).toEqual({
      error: { code: 'refused', reason: 'authority' },
    })
    const seen: unknown[] = []
    const stop = session.watch('sessions.ask', {}, { event: (e) => seen.push(e), end: () => {} })
    await until(() => seen.length === 1)
    tell({ state: 'answered' })
    await until(() => seen.length === 2)
    expect(seen).toEqual([{ state: 'working' }, { state: 'answered' }])
    stop()
    await until(() => stopped() === 1)
    expect(asked).toEqual(['sessions.create', 'refused', 'sessions.ask'])
  })

  test('is refused without full control, while Roam is off there, and once it is unpaired', async () => {
    const { roam, state, asked } = paired()
    const code = async () => {
      const answer = await roam.session('m')!.call('sessions.create', {}, signal)
      return 'error' in answer ? answer.error.code : 'ok'
    }
    state.access = 'view'
    expect(await code()).toBe('forbidden')
    state.access = 'full'
    state.on = false
    expect(await code()).toBe('off')
    state.usable = false
    expect(roam.session('m')).toBeUndefined()
    expect(asked).toEqual([])
  })

  test('a call whose answer was lost is not sent again', async () => {
    const { roam, state, asked } = paired()
    state.lost = true
    expect(await roam.session('m')!.call('sessions.create', {}, signal)).toEqual({
      error: { code: 'unavailable', reason: 'outcome_unknown' },
    })
    expect(asked).toEqual(['sessions.create'])
  })
})

test('a service stop gives a serve with Pi Roam a minute to end its runs', async () => {
  const mac = servicePlan({ platform: 'darwin', command: ['adea'], dataDir: '/d', home: '/h' })
  expect(mac.contents).toContain('<key>ExitTimeOut</key><integer>60</integer>')
  const waited = async (roam?: string) => {
    const dataDir = scratch()
    let clock = Date.now()
    const start = clock
    const plan = servicePlan({ platform: 'win32', command: ['adea', 'serve'], dataDir })
    mkdirSync(join(dataDir, 'cli'), { recursive: true })
    writeFileSync(plan.path, '')
    writeFileSync(join(dataDir, 'cli', 'serve.lock'), '4242')
    writeServeStatus(dataDir, {
      pid: 4242,
      status: 'running',
      workspaceId: null,
      hostPort: 1,
      stopRequestId: crypto.randomUUID(),
      ...(roam ? { roam } : {}),
      startedAt: '',
      updatedAt: '',
    })
    let forced: number | undefined
    await controlService(
      plan,
      'stop',
      () => {
        forced ??= clock - start
        return { status: 0, stderr: '' }
      },
      {
        alive: () => true,
        ready: async () => false,
        now: () => clock,
        sleep: async (ms) => void (clock += ms),
      }
    )
    return forced
  }
  expect(await waited()).toBe(8_000)
  expect(await waited('ready')).toBe(60_000)
})
