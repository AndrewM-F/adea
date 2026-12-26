// The desktop's Pi Roam owner with a stand-in for Roam's command line, its sign-in and the bridge.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createDesktopIdentityAuthority } from '../shell/src/dev-runtime/channel/identity'
import { observeUserSessionWrites } from '../shell/src/desktop-session-writes'
import { createRoamRoutes } from '../shell/src/local-agent/roam-routes'
import { placeRoamBridge } from '../shell/src/pi-device/roam-bridge-file'
import { createRoamOwner, roamBegun, roamRight, roamScope } from '../shell/src/pi-device/roam-owner'
import { roamReleaseCommand, type StagedRoamRelease } from '../shell/src/pi-device/roam-release'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'roam-owner-test-')))
const signIns: unknown[] = []
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: async (request) => {
    signIns.push(await request.json())
    return Response.json({ token: 'credential' })
  },
})
const release = {
  releaseRoot: join(root, 'release'),
  layout: 'cli',
} as unknown as StagedRoamRelease
const [node, cli] = roamReleaseCommand(
  process.platform as 'linux' | 'darwin',
  release.releaseRoot,
  release.layout
)
for (const file of [node, cli]) mkdirSync(dirname(file), { recursive: true })
symlinkSync(process.execPath, node)
writeFileSync(
  cli,
  `if (process.argv[2] === 'stop') require('node:fs').appendFileSync(process.argv.at(-1) + '/cli', 'stop\\n')
else console.log('http://127.0.0.1:${server.port}/_pi-roam/sign-in/owner/#owner-token')`
)
// Writes down everything it is told; `refuse` in its folder names a step that it refuses.
const source = join(root, 'bridge.mjs')
writeFileSync(
  source,
  `import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
const lines = createInterface({ input: process.stdin })
let at, watched
lines.on('close', () => { appendFileSync('told', 'closed\\n'); process.exit(0) })
lines.on('line', (text) => {
  appendFileSync('told', text + '\\n')
  const { open, id, op, input } = JSON.parse(text)
  if (open) at = open.nativeWorkspaceId
  if (open) return send({ ready: { protocol: 1 } })
  if (!id) return
  if (existsSync('refuse') && [op, op + ' ' + at].includes(readFileSync('refuse', 'utf8'))) return send({ id, error: { code: 'forbidden' } })
  if (op === 'die') process.exit(1)
  if (op === 'gone') send({ id: watched, error: { code: 'not_found' } })
  if (op === 'machines.list') return send({ id, ok: [{ machine: 'm', access: 'use' }, { machine: 'seen', access: 'watch' }] })
  if (op === 'terminals.watchMachine') return send({ id, event: { terminals: [{ kept: 'k1', exitCode: null }, { kept: 'k2', exitCode: 0 }] } })
  if (op === 'roam.watchPlace') return (watched = id), send({ id, event: {} })
  send({ id, ok: op === 'roam.makePlace' ? { workspace: 'place of ' + input.folder.split(/[\\\\/]/).at(-1) } : null })
})
`
)
const STEPS = ['modelTools.prepare', 'agentMessages.prepare', 'placeTools.prepare']
const never = new AbortController().signal
const owners: ReturnType<typeof createRoamOwner>[] = []
afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.close()
})
afterAll(async () => {
  await server.stop(true)
  rmSync(root, { recursive: true, force: true })
})

/** The stand-in names a place after the folder that the owner gives each workspace. */
const placeOf = (workspaceId: string) =>
  `place of ${createHash('sha256').update(workspaceId).digest('hex').slice(0, 16)}`

function setup(
  startMs?: number,
  renewMs?: number,
  right: Partial<ReturnType<typeof roamRight>> &
    Pick<Parameters<typeof createRoamOwner>[0], 'closed'> = {},
  paid?: Parameters<typeof createRoamOwner>[0]['paid']
) {
  const dataDir = mkdtempSync(join(root, 'data-'))
  const instance = join(dataDir, 'roam', 'default')
  mkdirSync(instance, { recursive: true })
  const asked = {
    wanted: true,
    workspaceId: 'w' as string | undefined,
    offline: false,
    cap: 50,
    /** Limits for the next reads, before `cap`. */
    caps: [] as number[],
    starts: true,
    /** What a renewal of the right to run does; one that is `never` gets no answer. */
    renew: undefined as (() => void) | 'never' | undefined,
  }
  const events: string[] = []
  const renewals = { count: 0 }
  const scope = () =>
    asked.workspaceId
      ? { accountId: 'a', workspaceId: asked.workspaceId, runtimeNodeId: 'n' }
      : undefined
  const owner = createRoamOwner({
    dataDir,
    profile: null,
    runtime: {
      status: () => ({ state: 'ready' }),
      cancel: () => {},
      ensure: async (input) => {
        events.push(input?.reinstall ? 'reinstall' : 'install')
        if (asked.offline) throw Object.assign(new Error('offline'), { code: 'offline' })
        return release
      },
    },
    bridge: (staged) => placeRoamBridge({ source, dataDir, release: staged }),
    host: () => {
      const bound = {
        generation: 'g',
        port: server.port,
        scope: (right.scope ?? scope)() ?? paid?.scope() ?? right.closed?.()?.scope,
      } as never
      return {
        currentHost: () => bound,
        refresh: async () => (asked.starts ? bound : undefined),
        start: async () => {
          events.push('start')
          await Bun.sleep(20)
          return asked.starts ? bound : undefined
        },
        // Like the real one, it can't tell what a Roam that never got ready is doing.
        stop: async () => events.push('stop') > 0 && asked.starts,
        dispose: () => {},
      }
    },
    wanted: () => asked.wanted,
    scope,
    renew: async () => {
      renewals.count += 1
      if (asked.renew === 'never') await new Promise(() => {})
      else asked.renew?.()
    },
    ...(renewMs === undefined ? {} : { renewMs }),
    ...right,
    capUsd: () => asked.caps.shift() ?? asked.cap,
    ...(startMs === undefined ? {} : { startMs }),
    paid,
  })
  owners.push(owner)
  const told = () => {
    const file = join(instance, 'told')
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []
  }
  const ops = () => told().flatMap((line) => /"op":"([^"]+)"/.exec(line)?.[1] ?? [])
  const reach = async (state: string) => {
    for (let tries = 0; tries < 500 && owner.status().state !== state; tries += 1)
      await Bun.sleep(10)
    expect(owner.status().state).toBe(state as never)
  }
  /** What the last bridge was opened for, and every request it was sent, in order. */
  const last = () => {
    const lines = told().map((line) => (line === 'closed' ? {} : JSON.parse(line)))
    const from = lines.findLastIndex((line) => line.open)
    return {
      place: lines[from]?.open.nativeWorkspaceId as string,
      ops: lines.slice(from + 1).flatMap((line) => (line.op ? [line.op as string] : [])),
    }
  }
  /** How often the instance was stopped by command, without a launch to check. */
  const halts = () =>
    existsSync(join(instance, 'cli'))
      ? readFileSync(join(instance, 'cli'), 'utf8').trim().split('\n').length
      : 0
  return { renewals, halts, owner, asked, events, told, ops, last, reach, instance }
}

test('while it is off nothing is installed, started or answered', async () => {
  const { owner, asked, events } = setup()
  asked.wanted = false
  await owner.apply()
  expect(owner.status()).toEqual({ on: false, state: 'off' })
  asked.wanted = true
  asked.workspaceId = undefined
  await owner.apply()
  expect(owner.status()).toEqual({ on: false, state: 'off' })
  expect(events).toEqual([])
  expect(owner.session('w')).toBeUndefined()
})

test('every start-up step passes before a chat is answered', async () => {
  const { owner, ops, told, reach, instance } = setup()
  await owner.apply()
  expect(await owner.session('w')?.call('sessions.list', {}, never)).toEqual({
    error: { code: 'unavailable', reason: 'starting' },
  })
  await reach('ready')
  expect(ops().slice(0, 4)).toEqual(['roam.makePlace', ...STEPS])
  expect(signIns).toContainEqual({ token: 'owner-token' })
  const opened = told().flatMap((line) => (line.includes('"open"') ? [JSON.parse(line).open] : []))
  expect(opened.at(-1)).toMatchObject({
    credential: 'credential',
    nativeWorkspaceId: placeOf('w'),
    authority: 'own_account',
    spend: { capUsd: 50 },
    stop: [cli, 'stop', '--wait', '10', '--dir', instance],
    claim: join(instance, 'adea-bridge'),
    takeOver: true,
  })
  expect(opened[0].takeOver).toBeUndefined()
  expect(await owner.session('w')?.call('sessions.list', {}, never)).toEqual({ ok: null })
  expect(owner.session('other')).toBeUndefined()
})

test('a refused start-up step keeps every agent off until a retry passes it', async () => {
  const { owner, reach, instance, events } = setup()
  writeFileSync(join(instance, 'refuse'), 'agentMessages.prepare')
  await owner.apply()
  await reach('failed')
  expect(owner.status()).toEqual({ on: true, state: 'failed', code: 'prepare_failed' })
  expect(await owner.session('w')?.call('conversation.send', {}, never)).toMatchObject({
    error: { code: 'unavailable' },
  })
  rmSync(join(instance, 'refuse'))
  owner.control('reinstall')
  await reach('ready')
  // Once when the step was refused, and once more before its files are replaced.
  expect(events).toEqual(['install', 'stop', 'stop', 'reinstall'])
})

test('a workspace whose place is gone says so and gets no other place', async () => {
  const { owner, reach, instance, ops } = setup()
  await owner.apply()
  await reach('ready')
  const places = readFileSync(join(instance, 'adea-places.json'), 'utf8')
  writeFileSync(join(instance, 'refuse'), 'modelTools.prepare')
  owner.limitChanged()
  await reach('failed')
  expect(owner.status().code).toBe('place_gone')
  expect(await owner.session('w')?.call('sessions.create', {}, never)).toMatchObject({
    error: { code: 'unavailable' },
  })
  expect(readFileSync(join(instance, 'adea-places.json'), 'utf8')).toBe(places)
  expect(ops().filter((op) => op === 'roam.makePlace')).toHaveLength(1)
  rmSync(join(instance, 'refuse'))
  owner.control('retry')
  await reach('ready')
})

test('a workspace mapped later passes every step itself before a chat is answered', async () => {
  const { owner, asked, reach, last } = setup()
  await owner.apply()
  await reach('ready')
  expect(last().place).toBe(placeOf('w'))
  asked.workspaceId = 'v'
  expect(owner.session('v')).toBeUndefined()
  await owner.apply()
  expect(await owner.session('v')?.call('conversation.send', {}, never)).toMatchObject({
    error: { code: 'unavailable' },
  })
  await reach('ready')
  await owner.session('v')?.call('conversation.send', {}, never)
  const { place, ops } = last()
  expect(place).toBe(placeOf('v'))
  expect(ops.filter((op) => op !== 'roam.watchPlace')).toEqual([...STEPS, 'conversation.send'])
})

test('a step that fails in a workspace mapped later keeps agents off there, and Roam ends', async () => {
  const { owner, asked, reach, instance, last, told } = setup()
  await owner.apply()
  await reach('ready')
  writeFileSync(join(instance, 'refuse'), `agentMessages.prepare ${placeOf('v')}`)
  asked.workspaceId = 'v'
  await owner.apply()
  await reach('failed')
  expect(owner.status().code).toBe('prepare_failed')
  expect(await owner.session('v')?.call('conversation.send', {}, never)).toMatchObject({
    error: { code: 'unavailable' },
  })
  expect(last()).toEqual({ place: placeOf('v'), ops: STEPS.slice(0, 2) })
  // The end of its input, without `keep`, is what makes the bridge stop every run and Roam.
  for (let tries = 0; tries < 500 && told().at(-1) !== 'closed'; tries += 1) await Bun.sleep(10)
  expect(told().at(-1)).toBe('closed')
})

test('a failed download says why, and trying again goes on', async () => {
  const { owner, asked, reach } = setup()
  asked.offline = true
  await owner.apply()
  await reach('failed')
  expect(owner.status().code).toBe('offline')
  asked.offline = false
  expect(owner.control('retry').on).toBe(true)
  await reach('ready')
})

test('a failed reinstall is not asked for again: the copy that is here still works', async () => {
  const { owner, asked, events, reach, instance } = setup()
  writeFileSync(join(instance, 'refuse'), STEPS[0]!)
  await owner.apply()
  await reach('failed')
  rmSync(join(instance, 'refuse'))
  asked.offline = true
  await owner.retry({ reinstall: true })
  await reach('failed')
  expect(owner.status().code).toBe('offline')
  await owner.retry()
  await reach('failed')
  expect(events.filter((event) => event.endsWith('install'))).toEqual([
    'install',
    'reinstall',
    'install',
  ])
})

test('a slow first start is still starting, and gets ready when Roam answers', async () => {
  const { owner, asked, events, reach } = setup()
  asked.starts = false
  void owner.apply()
  for (let tries = 0; tries < 500 && events.filter((one) => one === 'start').length < 2; tries += 1)
    await Bun.sleep(10)
  expect(owner.status().state).toBe('starting')
  asked.starts = true
  await reach('ready')
})

test('a start that reaches its limit says so once and leaves no Roam behind', async () => {
  const { owner, asked, events, halts, reach } = setup(1)
  asked.starts = false
  void owner.apply()
  await reach('failed')
  expect(owner.status()).toEqual({ on: true, state: 'failed', code: 'start_failed' })
  for (let tries = 0; tries < 500 && halts() < 2; tries += 1) await Bun.sleep(10)
  expect(halts()).toBe(2)
  await Bun.sleep(1_200)
  expect(events.filter((one) => one === 'start')).toHaveLength(1)
  asked.starts = true
  await owner.retry()
  await reach('ready')
})

test('turning it off while Roam is still starting stops that Roam', async () => {
  const { owner, asked, events, halts, reach } = setup()
  asked.starts = false
  void owner.apply()
  for (let tries = 0; tries < 500 && !events.includes('start'); tries += 1) await Bun.sleep(5)
  asked.wanted = false
  await owner.apply()
  await reach('off')
  expect(halts()).toBeGreaterThan(0)
})

test('a limit changed while a bridge is opening counts before a chat is answered', async () => {
  const { owner, asked, told, reach } = setup()
  asked.caps = [50, 50]
  asked.cap = 5
  await owner.apply()
  await reach('ready')
  expect(told().findLast((line) => line.includes('"open"'))).toContain('"capUsd":5,')
})

test('a bridge whose place is gone does not stay behind its replacement', async () => {
  const { owner, ops, told, reach } = setup()
  await owner.apply()
  await reach('ready')
  await owner.session('w')?.call('gone', {}, never)
  const opens = () => ops().filter((op) => op === 'roam.watchPlace').length
  for (let tries = 0; tries < 500 && opens() < 2; tries += 1) await Bun.sleep(10)
  expect(opens()).toBe(2)
  // One bridge made the place, one lost it: both were told to end.
  expect(told().filter((line) => line === '{"keep":true}')).toHaveLength(2)
})

test('a bridge that dies is replaced, and a new limit hands over without a stop', async () => {
  const { owner, asked, told, ops, reach, events } = setup()
  await owner.apply()
  await reach('ready')
  const opens = () => ops().filter((op) => op === 'roam.watchPlace').length
  const after = async (count: number) => {
    for (let tries = 0; tries < 500 && opens() < count; tries += 1) await Bun.sleep(10)
    await reach('ready')
    expect(opens()).toBe(count)
  }
  await owner.session('w')?.call('die', {}, never)
  await after(2)
  asked.cap = 5
  owner.limitChanged()
  await after(3)
  expect(told()).toContain('{"keep":true}')
  expect(told().findLast((line) => line.includes('"open"'))).toContain('"capUsd":5')
  expect(events).not.toContain('stop')
})

test('another workspace gets its own place, and turning it off stops Roam', async () => {
  const { owner, asked, reach, instance, events, told } = setup()
  await owner.apply()
  await reach('ready')
  asked.workspaceId = 'v'
  await owner.apply()
  await reach('ready')
  expect(owner.session('w')).toBeUndefined()
  const places = JSON.parse(readFileSync(join(instance, 'adea-places.json'), 'utf8')) as object
  expect(Object.keys(places)).toEqual(['w', 'v'])
  asked.wanted = false
  await owner.apply()
  expect(owner.status()).toEqual({ on: false, state: 'off' })
  expect(events.filter((event) => event === 'stop')).toHaveLength(2)
  expect(told().at(-1)).toBe('closed')
})

test('turning it off ends the terminals that still run; a quit and another workspace keep them', async () => {
  const { owner, asked, reach, told } = setup()
  const killed = () => told().filter((line) => line.includes('terminals.killOnMachine'))
  await owner.apply()
  await reach('ready')
  asked.workspaceId = 'v'
  await owner.apply()
  await reach('ready')
  expect(killed()).toEqual([])
  asked.wanted = false
  await owner.apply()
  expect(killed().map((line) => JSON.parse(line).input)).toEqual([
    { workspace: placeOf('v'), machine: 'm', kept: 'k1' },
  ])
  // They end before the bridge does, which stops Roam.
  expect(told().at(-1)).toBe('closed')

  const quitting = setup()
  await quitting.owner.apply()
  await quitting.reach('ready')
  await quitting.owner.close()
  expect(quitting.ops()).not.toContain('terminals.killOnMachine')
})

test('a run in the personal workspace ends when a shared one opens, which gets no Roam', async () => {
  const { owner, asked, reach, events, told } = setup()
  await owner.apply()
  await reach('ready')
  const ended = new Promise((resolve) =>
    owner.session('w')?.watch('conversation.watch', {}, { event: () => {}, end: resolve })
  )
  asked.workspaceId = undefined
  await owner.apply()
  await ended
  expect(owner.session('w')).toBeUndefined()
  expect(owner.session('shared')).toBeUndefined()
  expect(owner.status()).toEqual({ on: false, state: 'off' })
  expect(events.filter((event) => event === 'stop')).toHaveLength(1)
  expect(told().at(-1)).toBe('closed')
})

test('a right to run that lapses with no event lets nobody in and ends what runs', async () => {
  const { owner, asked, reach, told } = setup()
  await owner.apply()
  await reach('ready')
  asked.workspaceId = undefined
  expect(owner.session('w')).toBeUndefined()
  await reach('off')
  expect(told().at(-1)).toBe('closed')
})

test('a right to run that comes with no event starts Roam at the next look', async () => {
  const { owner, asked, reach } = setup()
  asked.workspaceId = undefined
  await owner.apply()
  expect(owner.control('status')).toEqual({ on: false, state: 'off' })
  asked.workspaceId = 'w'
  owner.control('status')
  await reach('ready')
})

test('a right that only lapsed is renewed before anything ends', async () => {
  const { owner, asked, events, reach } = setup()
  await owner.apply()
  await reach('ready')
  asked.workspaceId = undefined
  asked.renew = () => {
    asked.workspaceId = 'w'
  }
  expect(owner.session('w')).toBeUndefined()
  await owner.apply()
  expect(owner.status()).toEqual({ on: true, state: 'ready' })
  expect(owner.session('w')).toBeDefined()
  expect(events).not.toContain('stop')
})

test('the right is renewed in time, and one that was taken away ends what runs', async () => {
  const { owner, asked, renewals, reach } = setup(undefined, 30)
  await owner.apply()
  await reach('ready')
  for (let tries = 0; tries < 500 && renewals.count < 2; tries += 1) await Bun.sleep(10)
  expect(renewals.count).toBeGreaterThan(1)
  expect(owner.status().state).toBe('ready')
  asked.renew = () => {
    asked.workspaceId = undefined
  }
  await reach('off')
  asked.renew = () => {
    asked.workspaceId = 'w'
  }
  await reach('ready')
  asked.wanted = false
  await owner.apply()
  const { count } = renewals
  await Bun.sleep(100)
  expect(renewals.count).toBe(count)
})

test('a quit does not wait for a renewal that gets no answer', async () => {
  const { owner, asked, renewals, events, reach } = setup()
  await owner.apply()
  await reach('ready')
  asked.workspaceId = undefined
  asked.renew = 'never'
  void owner.apply()
  for (let tries = 0; tries < 500 && renewals.count === 0; tries += 1) await Bun.sleep(5)
  const from = performance.now()
  await owner.close()
  expect(performance.now() - from).toBeLessThan(8_000)
  expect(events).toContain('stop')
})

test('the shell runs Roam in the personal workspace until the sign-out, as its entry wires it', async () => {
  const workspaceId = '00000000-0000-4000-8000-0000000000a1'
  const session = {
    credential: 'c'.repeat(43),
    sessionId: 'sess-0000-0000-0000-0001',
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  }
  const saved = { session: session as typeof session | null, writing: Promise.resolve() }
  let pending = false
  const store = observeUserSessionWrites(
    {
      flushed: () => saved.writing,
      saveUserSession: () => {},
      clearUserSession: () => {
        saved.session = null
      },
    } as never,
    // The entry's own line for a clear, which the last check below holds it to.
    ({ change }) => {
      if (change === 'cleared') void owner.apply()
    }
  )
  const dataDir = mkdtempSync(join(root, 'identity-'))
  const open = () =>
    createDesktopIdentityAuthority({
      dataDir,
      readSession: () => {
        if (pending) throw new Error('credential store operation pending')
        return saved.session
      },
      verifier: {
        verifySession: async () => [workspaceId],
        listWorkspaces: async () => [{ id: workspaceId, personal: true }],
        verifyNodeEligibility: async () => {},
      },
    })
  const identity = open()
  await identity.selectWorkspace({ workspaceId, credential: { kind: 'desktop', session } })
  // A launch after more than a day: the saved membership has lapsed.
  const file = join(dataDir, 'dev-runtime', 'identity', 'memberships.json')
  writeFileSync(
    file,
    readFileSync(file, 'utf8').replaceAll(/("expiresAt":\s*")[^"]+/g, '$12026-01-01T00:00:00.000Z')
  )
  expect(identity.personalWorkspace()).toBe(false)
  const { owner, reach, events } = setup(
    undefined,
    undefined,
    roamRight(identity, () => true, roamBegun(dataDir))
  )
  await owner.apply()
  await reach('ready')
  pending = true
  expect(await owner.session(workspaceId)?.call('sessions.list', {}, never)).toEqual({ ok: null })
  pending = false
  expect(events).not.toContain('stop')
  store.clearUserSession()
  await reach('off')
  expect(events).toContain('stop')
  const entry = readFileSync(join(import.meta.dir, '../shell/src/bun/index.ts'), 'utf8')
  expect(entry).toContain('...roamRight(identity, roamChoice, roamBegun(dataDir, shellLog))')
  expect(entry).toContain("if (write.change === 'cleared') void roamOwner?.apply()")
})

test('an account workspace runs here only when it is personal and Roam was turned on', () => {
  const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
  const allowed = (kind: string, personal: boolean, turnedOn: boolean) =>
    roamScope(
      { identityKind: () => kind, personalWorkspace: () => personal, currentScope: () => scope },
      () => turnedOn
    ) === scope
  expect(allowed('guest', false, false)).toBe(true)
  expect(allowed('device', true, true)).toBe(true)
  expect(allowed('device', true, false)).toBe(false)
  expect(allowed('device', false, true)).toBe(false)
  expect(allowed('cloud', false, true)).toBe(false)
})

test('without a choice Roam is on for the computer’s own workspace, and waits to be needed', async () => {
  const dataDir = mkdtempSync(join(root, 'begun-'))
  const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
  const now = { kind: 'guest', personal: false, choice: undefined as boolean | undefined }
  const identity = {
    identityKind: () => now.kind,
    personalWorkspace: () => now.personal,
    currentScope: () => scope,
    renewMembership: async () => {},
  }
  const launch = () =>
    setup(
      undefined,
      undefined,
      roamRight(identity, () => now.choice, roamBegun(dataDir))
    )
  const first = launch()
  // A start of the app, a look and Settings' other actions download nothing.
  await first.owner.apply()
  first.owner.control('status')
  first.owner.control('apply')
  await Bun.sleep(20)
  expect(first.events).toEqual([])
  expect(first.owner.status()).toEqual({ on: false, state: 'off', byDefault: true })
  expect(first.owner.session('w')).toBeUndefined()
  // The first chat that needs it. Asked again, it starts nothing twice.
  expect(first.owner.control('begin')).toMatchObject({ on: true, byDefault: true })
  first.owner.control('begin')
  await first.reach('ready')
  expect(first.events.filter((event) => event === 'install')).toHaveLength(1)
  await first.owner.close()
  // From then on it starts with the app.
  const next = launch()
  await next.owner.apply()
  await next.reach('ready')
  // Off is a choice, and stays one.
  now.choice = false
  next.owner.control('apply')
  await next.reach('off')
  next.owner.control('begin')
  await Bun.sleep(20)
  expect(next.owner.status()).toEqual({ on: false, state: 'off' })
  // An account's workspace runs here only when the person turned it on.
  now.choice = undefined
  now.kind = 'device'
  now.personal = true
  next.owner.control('begin')
  await Bun.sleep(20)
  expect(next.owner.status()).toEqual({ on: false, state: 'off' })
})

test('a window that asks while Roam stops to start again waits for it', async () => {
  const { owner, asked, reach } = setup()
  await owner.apply()
  await reach('ready')
  asked.wanted = false
  owner.control('apply')
  await Promise.resolve()
  expect(owner.status().state).toBe('stopping')
  expect(owner.session('w')).toBeUndefined()
  asked.wanted = true
  owner.control('apply')
  // `off` would end every view of the window for good.
  expect(await owner.session('w')?.call('sessions.list', {}, never)).toEqual({
    error: { code: 'unavailable', reason: 'starting' },
  })
  expect(owner.session('other')).toBeUndefined()
  await reach('ready')
  asked.wanted = false
  await owner.apply()
  expect(owner.session('w')).toBeUndefined()
})

test('a workspace that pays goes through its endpoint, and its own right always wins', async () => {
  let pays: { accountId: string; workspaceId: string; runtimeNodeId: string } | undefined
  const calls: string[] = []
  const chats = new Map<string, { session: string; conversation: string }>()
  const { owner, asked, told, reach, events } = setup(
    undefined,
    undefined,
    {},
    {
      sync: async (active) => void calls.push(`sync ${active}`),
      scope: () => pays,
      pays: () => undefined,
      provide: (_folder, scope) => void calls.push(`provide ${scope?.workspaceId}`),
      openChat: async (requestId) => chats.get(requestId),
      bindChat: async (requestId, chat) => {
        if (!chats.has(requestId)) chats.set(requestId, chat)
        return chats.get(requestId)
      },
    }
  )
  const authority = () =>
    JSON.parse(told().findLast((line) => line.includes('"open"')) ?? '{}').open?.authority
  asked.workspaceId = undefined
  await owner.apply()
  expect(owner.status()).toEqual({ on: false, state: 'off' })
  expect(owner.session('p')).toBeUndefined()

  pays = { accountId: 'a', workspaceId: 'p', runtimeNodeId: 'n' }
  await owner.apply()
  await reach('ready')
  expect(authority()).toBe('workspace_endpoint')
  expect(calls).toContain('provide p')
  chats.set('again', { session: 's', conversation: '1' })
  expect(await owner.session('p')?.call('sessions.create', { requestId: 'again' }, never)).toEqual({
    ok: { session: 's', conversation: '1' },
  })
  expect(told().some((line) => line.includes('sessions.create'))).toBe(false)

  // The same workspace on the person's own account: another payer, so another start.
  asked.workspaceId = 'p'
  expect(owner.session('p')).toBeUndefined()
  await owner.apply()
  await reach('ready')
  expect(calls.at(-1)).toBe('provide undefined')
  expect(calls.findLast((call) => call.startsWith('sync'))).toBe('sync false')
  expect(authority()).toBe('own_account')
  expect(events.filter((event) => event === 'stop')).toHaveLength(1)

  asked.workspaceId = undefined
  pays = undefined
  await owner.apply()
  expect(owner.status()).toEqual({ on: false, state: 'off' })
})

test('a shared workspace’s groups use the personal place, and nothing else reaches it', async () => {
  let pays: { accountId: string; workspaceId: string; runtimeNodeId: string } | undefined
  let answered = Promise.withResolvers<void>()
  const shared = { accountId: 'a', workspaceId: 's', runtimeNodeId: 'n' }
  const open = { now: false }
  let known: 'unknown' | 'not_now' | undefined
  const { owner, asked, last, reach, events } = setup(
    undefined,
    undefined,
    { closed: () => (open.now ? { scope: shared, home: 'w' } : undefined) },
    {
      sync: (active) => (active ? answered.promise : Promise.resolve()),
      scope: () => pays,
      pays: () => known,
      provide: () => {},
      openChat: async () => undefined,
      bindChat: async (_requestId, chat) => chat,
    }
  )
  const group = () => owner.session('s', { closed: true })
  // Before the personal workspace was ever set up here there are no keys to answer with.
  asked.workspaceId = undefined
  open.now = true
  answered.resolve()
  await owner.apply()
  await Bun.sleep(5)
  expect(group()).toBeUndefined()

  open.now = false
  asked.workspaceId = 'w'
  await owner.apply()
  await reach('ready')
  const starts = () => events.filter((event) => event === 'install').length
  const before = starts()

  asked.workspaceId = undefined
  open.now = true
  answered = Promise.withResolvers()
  const applied = owner.apply()
  await Bun.sleep(5)
  // Not while the server is asked who pays.
  expect(group()).toBeUndefined()
  answered.resolve()
  await applied
  for (let tries = 0; tries < 500; tries += 1) {
    const answer = await group()?.call('ping', {}, never)
    if (answer && 'ok' in answer) break
    await Bun.sleep(10)
  }
  expect(await group()!.call('ping', {}, never)).toEqual({ ok: null })
  expect(group()!.paid).toBe(false)
  expect(last().place).toBe(placeOf('w'))
  // The window, phones and backups see no Roam in it, nor the personal one behind it.
  expect(owner.session('s')).toBeUndefined()
  expect(owner.session('w')).toBeUndefined()
  expect(owner.session('w', { closed: true })).toBeUndefined()
  expect(owner.status()).toEqual({ on: false, state: 'off' })
  await owner.apply()
  expect(starts()).toBe(before + 1)
  // A server that gives no answer now ends nothing. One that says the workspace pays does: from
  // then on its groups are never answered on the person's own account.
  known = 'unknown'
  await owner.apply()
  expect(await group()!.call('ping', {}, never)).toEqual({ ok: null })
  known = 'not_now'
  await owner.apply()
  expect(group()).toBeUndefined()
  known = 'unknown'
  await owner.apply()
  expect(group()).toBeUndefined()
  expect(starts()).toBe(before + 1)
  known = undefined

  pays = shared
  await owner.apply()
  await reach('ready')
  expect(group()!.paid).toBe(true)
  expect(last().place).toBe(placeOf('s'))
})

test('places that cannot be read are never replaced by new ones', async () => {
  const { owner, reach, instance, ops } = setup()
  writeFileSync(join(instance, 'adea-places.json'), 'not json')
  await owner.apply()
  await reach('failed')
  expect(owner.status().code).toBe('places_unreadable')
  expect(ops()).toEqual([])
})

for (const text of ['[]', 'null', '{"w":""}', '{"w":7}'])
  test(`places that read ${text} are damaged too, not empty`, async () => {
    const { owner, reach, instance, ops } = setup()
    const file = join(instance, 'adea-places.json')
    writeFileSync(file, text)
    await owner.apply()
    await reach('failed')
    expect(owner.status().code).toBe('places_unreadable')
    expect(ops()).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe(text)
  })

test('a place that could not be written down is written later, not made again', async () => {
  const { owner, ops, reach, instance } = setup()
  const real = fs.renameSync
  let refused = 0
  const rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(to).endsWith('adea-places.json') && refused < 1) {
      refused += 1
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    }
    real(from, to)
  })
  try {
    await owner.apply()
    await reach('ready')
  } finally {
    rename.mockRestore()
  }
  expect(refused).toBe(1)
  expect(ops().filter((op) => op === 'roam.makePlace')).toHaveLength(1)
  expect(JSON.parse(readFileSync(join(instance, 'adea-places.json'), 'utf8'))).toEqual({
    w: placeOf('w'),
  })
})

test('Settings asks through the window route, also while no chat runs in Roam', async () => {
  const { owner, asked } = setup()
  asked.wanted = false
  const routes = createRoamRoutes({ session: owner.session, host: owner.control })
  const ask = async (action: string) => {
    const answer = await routes.handle('w', ['host'], 'POST', { action })
    return answer.handled ? answer.body : undefined
  }
  expect(await ask('status')).toEqual({ ok: { on: false, state: 'off' } })
  expect(await ask('remove')).toEqual({ error: { code: 'invalid' } })
})

test('the bridge that runs is always the one that shipped', () => {
  const dataDir = mkdtempSync(join(root, 'data-'))
  const file = placeRoamBridge({ source, dataDir, release })
  writeFileSync(file, 'changed')
  expect(placeRoamBridge({ source, dataDir, release })).toBe(file)
  expect(readFileSync(file, 'utf8')).toBe(readFileSync(source, 'utf8'))
  expect(existsSync(join(dirname(file), 'node_modules', '@earendil-works', 'pi-roam'))).toBe(true)
})
