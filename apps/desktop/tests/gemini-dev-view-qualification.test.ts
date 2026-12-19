// Gemini CLI in the Dev View (adea#450): hermetic qualification against a stand-in `gemini` that
// speaks the ACP shapes Gemini CLI 0.74.1 sends (tests/fixtures/gemini-cli.ts). It covers discovery
// (missing, unsupported version, signed out, signed in), the stream (first text, tool call with
// permission, usage, result, error), cancel, resume, the account a run starts under, the worktree it
// runs in, an empty turn and a harness that never answers. Nothing here reaches Google.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { harnessFamilySpec } from '../shell/src/dev-runtime/discovery/families'
import { createRuntimeConnectionInventory } from '../shell/src/dev-runtime/discovery/inventory'
import {
  createLocalExecutableDiscoverySource,
  defaultPathProbe,
} from '../shell/src/dev-runtime/discovery/source'
import type { ResolvedHarnessInstallation } from '../shell/src/dev-runtime/harness/acp-lane'
import { createAcpEventProducer } from '../shell/src/dev-runtime/harness/acp-event-producer'
import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'
import { createSessionEventLog } from '../shell/src/dev-runtime/harness/events'
import { runAcpGoogleSignIn, runGeminiSignIn } from '../shell/src/gemini-sign-in'
import { createProviderProfiles } from '../shell/src/provider-profiles'
import { installGeminiFixture } from './fixtures/gemini-cli'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const temp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `adea-gemini-${prefix}-`)))
  dirs.push(dir)
  return dir
}
const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as const
const GEMINI = harnessFamilySpec('gemini')!

/** Capability names a route would declare for steering, a timed wake or a locked read-only mode. */
const UNCLAIMED = /steer|wake|read.?only|locked/i

type LogEntry = Readonly<{
  method: string
  params?: Record<string, unknown>
  outcome?: Record<string, unknown>
  cwd: string
  home?: string
  apiKey: boolean
  fileStorage?: string
}>
const readLog = (path: string): LogEntry[] =>
  existsSync(path)
    ? readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LogEntry)
    : []

async function waitFor(probe: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!probe()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await Bun.sleep(5)
  }
}

/** A machine with only what the test puts in HOME: no real install, Keychain or Gemini sign-in. */
function machine(options: { version?: string; installed?: boolean } = {}) {
  const home = temp('home')
  const bin = join(home, 'bin')
  const executable =
    options.installed === false ? join(bin, 'gemini') : installGeminiFixture(bin, options.version)
  const log = join(home, 'fixture.jsonl')
  const env: Record<string, string> = {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    GEMINI_FIXTURE_LOG: log,
  }
  return { home, bin, executable, log, env }
}

function discoverySource(
  env: Record<string, string>,
  options: { platform?: NodeJS.Platform; keychain?: readonly string[] } = {}
) {
  const native = defaultPathProbe()
  const home = env.HOME!
  const asked: string[] = []
  const source = createLocalExecutableDiscoverySource({
    specs: [GEMINI],
    env,
    // Only the test's HOME exists: a real `gemini` in /usr/local/bin is never found.
    probe: {
      isRegularFile: (path) => path.startsWith(`${home}/`) && native.isRegularFile(path),
      realPath: (path) => (path.startsWith(`${home}/`) ? native.realPath(path) : null),
      listDirectory: (path) =>
        path.startsWith(`${home}/`) ? (native.listDirectory?.(path) ?? []) : [],
    },
    platform: options.platform ?? 'linux',
    keychainHas: async (service) => {
      asked.push(service)
      return options.keychain?.includes(service) ?? false
    },
  })
  return { source, asked }
}

async function inventoryOf(env: Record<string, string>) {
  const dataDir = temp('data')
  const inventory = createRuntimeConnectionInventory({
    dataDir,
    sources: [discoverySource(env).source],
  })
  return inventory.discover(scope)
}

function signInMachine(home: string) {
  mkdirSync(join(home, '.gemini'), { recursive: true })
  writeFileSync(join(home, '.gemini', 'oauth_creds.json'), '{"refresh_token":"not-read"}')
}

describe('Gemini CLI discovery and picker eligibility', () => {
  test('the family runs its ACP server with --acp, from 0.36.0 on', () => {
    expect(GEMINI.acpArgv).toEqual(['--acp'])
    expect(GEMINI.minimumVersion).toBe('0.36.0')
    expect(GEMINI.modelSource).toMatchObject({ kind: 'acp', argv: ['--acp'] })
    expect(GEMINI.selfManagedAuth).toBeUndefined()
  })

  test('a machine without Gemini CLI reports it missing and offers nothing', async () => {
    const { env } = machine({ installed: false })
    const report = await discoverySource(env).source.discover({
      scope,
      now: new Date().toISOString(),
    })
    expect(report.connections).toEqual([])
    expect(report.diagnostics.map((entry) => entry.code)).toEqual(['not_installed'])
  })

  test('a version older than 0.36.0 is reported unsupported and is never started for models', async () => {
    const { env, home, log } = machine({ version: '0.35.0' })
    signInMachine(home)
    const snapshot = await inventoryOf(env)
    expect(snapshot.diagnostics.map((entry) => entry.code)).toContain('incompatible_version')
    const [entry] = snapshot.connections
    expect(entry).toMatchObject({ version: '0.35.0', models: [] })
    expect(entry!.eligibility.eligible).toBe(false)
    expect(entry!.eligibility.blockers.map((blocker) => blocker.code)).toContain('incompatible')
    // Only `--version` ran: no ACP server was started for an unsupported build.
    expect(readLog(log)).toEqual([])
  })

  test('signed out, Gemini is found but not offered: its sign-in is required', async () => {
    const { env } = machine()
    const [entry] = (await inventoryOf(env)).connections
    expect(entry).toMatchObject({ family: 'gemini', version: '0.74.1', auth: 'required' })
    expect(entry!.eligibility.eligible).toBe(false)
    expect(entry!.eligibility.blockers.map((blocker) => blocker.code)).toEqual(['auth_required'])
  })

  test('an empty key setting is not a sign-in', async () => {
    const { env } = machine()
    const [entry] = (await inventoryOf({ ...env, GEMINI_API_KEY: '  ' })).connections
    expect(entry!.auth).toBe('required')
  })

  test('signed in with Google, Gemini is offered with its models and honest capabilities', async () => {
    const { env, home, log } = machine()
    signInMachine(home)
    const [entry] = (await inventoryOf(env)).connections
    expect(entry).toMatchObject({ auth: 'ready', acpAvailability: 'available' })
    expect(entry!.eligibility).toEqual({ eligible: true, blockers: [] })
    expect(entry!.models.map((model) => model.id)).toEqual([
      'auto-gemini-3',
      'gemini-3-pro-preview',
      'gemini-2.5-flash',
    ])
    expect(entry!.capabilities.toSorted()).toEqual(['acp', 'cancel_confirmed', 'resume', 'usage'])
    // Nothing claims a steer, a timed wake or a locked read-only mode on any route.
    expect(entry!.capabilities.filter((name) => UNCLAIMED.test(name))).toEqual([])
    expect(GEMINI.capabilities.filter((name) => UNCLAIMED.test(name))).toEqual([])
    // The model read opened a session with the ACP server started by `--acp`.
    expect(readLog(log).map((line) => line.method)).toEqual(['initialize', 'session/new'])
  })

  test('the sign-in is read from GEMINI_CLI_HOME when it is set, and never opened', async () => {
    const { env, home } = machine()
    const elsewhere = join(home, 'gemini-home')
    signInMachine(elsewhere)
    const [entry] = (await inventoryOf({ ...env, GEMINI_CLI_HOME: elsewhere })).connections
    expect(entry!.auth).toBe('ready')
  })

  test('an API key or Vertex AI setting in the environment counts as signed in', async () => {
    for (const name of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI']) {
      const { env } = machine()
      const [entry] = (await inventoryOf({ ...env, [name]: 'set' })).connections
      expect(entry!.auth).toBe('ready')
    }
  })

  test('on macOS a Gemini Keychain item counts as signed in; elsewhere it is never asked', async () => {
    const { env } = machine()
    const mac = discoverySource(env, { platform: 'darwin', keychain: ['gemini-cli-oauth'] })
    const onMac = await mac.source.discover({ scope, now: new Date().toISOString() })
    expect(onMac.connections[0]!.auth).toBe('ready')
    expect(mac.asked).toContain('gemini-cli-oauth')
    const linux = discoverySource(env, { platform: 'linux', keychain: ['gemini-cli-oauth'] })
    const onLinux = await linux.source.discover({ scope, now: new Date().toISOString() })
    expect(onLinux.connections[0]!.auth).toBe('required')
    expect(linux.asked).toEqual([])
  })
})

function installation(executable: string): ResolvedHarnessInstallation {
  return {
    id: 'gemini-1',
    family: 'gemini',
    executableIdentity: executable,
    executableLabel: 'gemini',
    acpAvailability: 'available',
    version: '0.74.1',
    auth: 'ready',
    health: 'healthy',
    capabilities: ['acp', 'resume', 'usage', 'cancel_confirmed'],
  }
}

/** A Gemini run through the production ACP driver: `gemini --acp` in a worktree. */
async function run(
  options: {
    env?: Record<string, string>
    resume?: string
    mode?: string
    signedOut?: boolean
    handshakeTimeoutMs?: number
    skipPermissions?: boolean
  } = {}
) {
  const box = machine()
  const worktree = temp('worktree')
  const env = {
    ...box.env,
    ...(options.mode ? { GEMINI_FIXTURE_MODE: options.mode } : {}),
    ...(options.signedOut ? { GEMINI_FIXTURE_SIGNED_OUT: '1' } : {}),
    ...options.env,
  }
  const driver = createStdioAcpDriver({
    environment: () => env,
    ...(options.handshakeTimeoutMs ? { handshakeTimeoutMs: options.handshakeTimeoutMs } : {}),
  })
  const spawned = await driver.spawn({
    connectionId: 'c1',
    runtimeSessionId: 'runtime-1',
    installation: installation(box.executable),
    cwd: worktree,
    ...(options.resume ? { resumeConversationId: options.resume } : {}),
    ...(options.skipPermissions ? { skipPermissions: true } : {}),
  })
  const dataDir = temp('events')
  const events = createSessionEventLog({ dataDir, scope })
  const producer = createAcpEventProducer({
    events,
    session: { id: 'session-1', generation: 1 },
    harnessRunId: 'run-1',
    model: { providerId: 'google', modelId: 'gemini-2.5-flash' },
    worktreeRoot: worktree,
  })
  const updates: Array<Record<string, unknown>> = []
  if (spawned.ok)
    driver.subscribeUpdates!({
      connectionId: 'c1',
      processIdentity: spawned.handshake.processIdentity,
      harnessRunId: 'run-1',
      onUpdate: (update) => {
        updates.push(update as Record<string, unknown>)
        producer.observe(update)
      },
    })
  const settled = () => updates.filter((update) => update['sessionUpdate'] === 'prompt_response')
  const prompt = async (text: string) => {
    const before = settled().length
    expect(
      await driver.deliverPrompt!({ connectionId: 'c1', prompt: text } as never)
    ).toMatchObject({ ok: true })
    return before
  }
  const turn = async (text: string) => {
    const before = await prompt(text)
    await waitFor(() => settled().length > before)
    return settled()[before]!
  }
  return { ...box, worktree, driver, spawned, events, updates, prompt, turn, settled }
}

describe('Gemini CLI runs through the ACP lane', () => {
  test('a turn streams its first text, usage and result; thoughts produce nothing', async () => {
    const gemini = await run()
    try {
      expect(gemini.spawned).toMatchObject({
        ok: true,
        handshake: { conversationId: '4f6a1c2e-0000-4000-8000-000000000450' },
      })
      const result = await gemini.turn('say hello')
      expect(result).toMatchObject({ stopReason: 'end_turn' })
      const kinds = gemini.events.events().map((event) => event.kind)
      expect(kinds.indexOf('turn.assistant_delta')).toBeGreaterThanOrEqual(0)
      expect(kinds).toContain('usage.observed')
      expect(kinds.slice(-2)).toEqual(['turn.assistant_message', 'turn.result'])
      const message = gemini.events
        .events()
        .find((event) => event.kind === 'turn.assistant_message')
      expect(JSON.stringify(message!.payload)).toContain('Hello from Gemini.')
      expect(JSON.stringify(gemini.events.events())).not.toContain('Planning a reply.')
    } finally {
      await gemini.driver.close!({ connectionId: 'c1' } as never)
    }
  })

  test('a tool waits for the person: allowed once it completes, rejected it fails', async () => {
    const gemini = await run()
    try {
      for (const [decision, status, optionId] of [
        ['allow', 'tool.completed', 'proceed_once'],
        ['reject', 'tool.failed', 'cancel'],
      ] as const) {
        const before = await gemini.prompt('run tool')
        await waitFor(() =>
          gemini.updates.some(
            (update, index) =>
              index >= gemini.updates.length - 4 && update['sessionUpdate'] === 'permission_request'
          )
        )
        const asked = gemini.updates.findLast(
          (update) => update['sessionUpdate'] === 'permission_request'
        )!
        expect(asked['toolCall']).toMatchObject({
          toolCallId: 'run_shell_command-1',
          kind: 'execute',
        })
        expect(
          gemini.driver.answerPermission!({
            connectionId: 'c1',
            requestId: asked['requestId'] as string,
            decision,
          } as never)
        ).toMatchObject({ ok: true, outcome: decision === 'allow' ? 'allow_once' : 'reject_once' })
        await waitFor(() => gemini.settled().length > before)
        expect(gemini.events.events().map((event) => event.kind)).toContain(status)
        // The one-time option, never a lasting one.
        expect(
          readLog(gemini.log).findLast((line) => line.method === 'permission_answer')!.outcome
        ).toEqual({ outcome: 'selected', optionId })
      }
      expect(gemini.events.events().map((event) => event.kind)).toContain('tool.requested')
    } finally {
      await gemini.driver.close!({ connectionId: 'c1' } as never)
    }
  })

  test('signed out mid-life, the turn fails as needing sign-in', async () => {
    const gemini = await run()
    try {
      const result = await gemini.turn('fail auth')
      expect(result).toMatchObject({
        stopReason: 'error',
        errorMessage: 'Authentication required.',
        failure: { class: 'auth_required' },
      })
      expect(gemini.events.events().map((event) => event.kind)).toContain('turn.result')
    } finally {
      await gemini.driver.close!({ connectionId: 'c1' } as never)
    }
  })

  test('signed out at start, the run is refused as needing sign-in, not started', async () => {
    const gemini = await run({ signedOut: true })
    expect(gemini.spawned).toEqual({
      ok: false,
      code: 'auth_required',
      message: 'the harness is signed out; sign in to it again',
    })
  })

  test('an empty turn settles with no text and no invented reply', async () => {
    const gemini = await run()
    try {
      expect(await gemini.turn('say nothing')).toMatchObject({ stopReason: 'end_turn' })
      const kinds = gemini.events.events().map((event) => event.kind)
      expect(kinds).not.toContain('turn.assistant_delta')
    } finally {
      await gemini.driver.close!({ connectionId: 'c1' } as never)
    }
  })

  test('a harness that never answers the handshake is stopped and the start fails', async () => {
    const gemini = await run({ mode: 'hang', handshakeTimeoutMs: 300 })
    expect(gemini.spawned).toEqual({
      ok: false,
      code: 'spawn_failed',
      message: 'the harness did not complete the ACP handshake',
    })
  })

  test('stopping a run ends the Gemini process before the stop returns', async () => {
    const gemini = await run()
    expect(gemini.spawned.ok).toBe(true)
    await gemini.prompt('wait')
    const pid = Number(
      (
        gemini.spawned as { handshake: { processIdentity: string } }
      ).handshake.processIdentity.slice(4)
    )
    await gemini.driver.close!({ connectionId: 'c1' } as never)
    expect(() => process.kill(pid, 0)).toThrow()
  })

  test('a second prompt during a turn supersedes it: Gemini has no steer, so none is claimed', async () => {
    const gemini = await run()
    try {
      const first = await gemini.prompt('wait')
      await gemini.prompt('say hello')
      await waitFor(() => gemini.settled().length >= first + 2)
      expect(gemini.settled().map((update) => update['stopReason'])).toEqual([
        'cancelled',
        'end_turn',
      ])
    } finally {
      await gemini.driver.close!({ connectionId: 'c1' } as never)
    }
  })

  test('an earlier conversation reopens with session/load in the same worktree', async () => {
    const id = '4f6a1c2e-0000-4000-8000-0000000004aa'
    const gemini = await run({ resume: id })
    try {
      expect(gemini.spawned).toMatchObject({ ok: true, handshake: { conversationId: id } })
      const load = readLog(gemini.log).find((line) => line.method === 'session/load')!
      expect(load.params).toMatchObject({ sessionId: id, cwd: gemini.worktree })
      // The replayed history is not delivered again as new updates.
      expect(gemini.updates).toEqual([])
      expect(await gemini.turn('say hello')).toMatchObject({ stopReason: 'end_turn' })
    } finally {
      await gemini.driver.close!({ connectionId: 'c1' } as never)
    }
  })

  test('a Gemini build without session/load cannot reopen, and says so', async () => {
    const gemini = await run({ resume: '4f6a1c2e-0000-4000-8000-0000000004aa', mode: 'noload' })
    expect(gemini.spawned).toEqual({
      ok: false,
      code: 'spawn_failed',
      message: 'the harness cannot reopen an earlier conversation over ACP',
    })
  })

  test('the process and its session run in the session worktree', async () => {
    const gemini = await run()
    try {
      const opened = readLog(gemini.log).find((line) => line.method === 'session/new')!
      expect(opened.cwd).toBe(gemini.worktree)
      expect(opened.params).toMatchObject({ cwd: gemini.worktree })
    } finally {
      await gemini.driver.close!({ connectionId: 'c1' } as never)
    }
  })

  test('a run with no worktree is refused before anything starts', async () => {
    const box = machine()
    const driver = createStdioAcpDriver({ environment: () => box.env })
    const spawned = await driver.spawn({
      connectionId: 'c1',
      runtimeSessionId: 'runtime-1',
      installation: installation(box.executable),
    })
    expect(spawned).toMatchObject({ ok: false, code: 'invalid_state' })
    expect(readLog(box.log)).toEqual([])
  })
})

describe('Gemini CLI accounts stay apart', () => {
  const profiles = (root: string) =>
    createProviderProfiles({
      root,
      platform: 'linux',
      findCli: () => undefined,
      runCli: async () => 0,
    })

  test('a profile signs in by Gemini’s own Google flow into its own home only', async () => {
    const box = machine()
    const root = temp('profiles')
    const host = createProviderProfiles({
      root,
      platform: 'linux',
      findCli: () => box.executable,
      runCli: async () => {
        throw new Error('Gemini has no sign-in or sign-out command to run')
      },
      runAcpSignIn: (cli, env, timeoutMs) =>
        runAcpGoogleSignIn({
          argv: [cli, '--acp'],
          env: { ...box.env, ...env },
          cwd: env['GEMINI_CLI_HOME']!,
          timeoutMs,
        }),
    })
    expect(host.families).toContain('gemini')
    const added = await host.add({ family: 'gemini', label: 'Work' })
    expect(added).toMatchObject({ family: 'gemini', signedIn: false, identity: 'unverified' })
    const home = host.homeOf(added.id)
    // Its home starts with Gemini's usage statistics off (docs/privacy.md).
    expect(JSON.parse(readFileSync(join(home, '.gemini', 'settings.json'), 'utf8'))).toEqual({
      privacy: { usageStatisticsEnabled: false },
    })
    await expect(host.launchEnv(added.id, 'gemini')).rejects.toMatchObject({
      code: 'auth_required',
    })

    const signedIn = await host.signIn(added.id)
    expect(signedIn).toMatchObject({ signedIn: true, identity: 'verified' })
    const asked = readLog(box.log)
    expect(asked.map((line) => line.method)).toEqual(['initialize', 'authenticate'])
    expect(asked[1]!.params).toEqual({ methodId: 'oauth-personal' })
    expect(asked[1]!.home).toBe(home)
    expect(asked[1]!.fileStorage).toBe('false')
    // The machine's own sign-in was neither read nor written.
    expect(existsSync(join(box.home, '.gemini', 'oauth_creds.json'))).toBe(false)

    expect(await host.launchEnv(added.id, 'gemini')).toEqual({
      GEMINI_CLI_HOME: home,
      GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'false',
    })
    await expect(host.launchEnv(added.id, 'codex')).rejects.toMatchObject({
      code: 'identity_mismatch',
    })

    await host.remove(added.id)
    expect(existsSync(home)).toBe(false)
  })

  test('two profiles signed in to one Google account are recognised as one', async () => {
    const root = temp('profiles')
    const host = profiles(root)
    const subjectOf = (id: string, sub: string) => {
      const dir = join(host.homeOf(id), '.gemini')
      mkdirSync(dir, { recursive: true })
      const claims = Buffer.from(JSON.stringify({ sub })).toString('base64url')
      writeFileSync(
        join(dir, 'oauth_creds.json'),
        JSON.stringify({ refresh_token: 'r', id_token: `e30.${claims}.sig` })
      )
    }
    const a = await host.add({ family: 'gemini', label: 'A' })
    const b = await host.add({ family: 'gemini', label: 'B' })
    const c = await host.add({ family: 'gemini', label: 'C' })
    subjectOf(a.id, '111')
    subjectOf(b.id, '111')
    subjectOf(c.id, '222')
    const listed = await host.list()
    expect(listed.find((entry) => entry.id === b.id)!.sameAsProfileId).toBe(a.id)
    expect(listed.find((entry) => entry.id === c.id)!.sameAsProfileId).toBeUndefined()
  })

  test('the sign-in never passes a key from the environment to Gemini', async () => {
    const box = machine()
    const profileHome = temp('profile-home')
    const saved = { ...process.env }
    try {
      process.env.GEMINI_API_KEY = 'canary-key'
      process.env.GOOGLE_API_KEY = 'canary-key'
      process.env.GEMINI_FIXTURE_LOG = box.log
      expect(
        await runGeminiSignIn(
          box.executable,
          { GEMINI_CLI_HOME: profileHome, GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'false' },
          5_000
        )
      ).toBe(0)
    } finally {
      for (const name of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_FIXTURE_LOG'])
        if (saved[name] === undefined) delete process.env[name]
        else process.env[name] = saved[name]
    }
    const asked = readLog(box.log)
    expect(asked.map((line) => line.apiKey)).toEqual([false, false])
    expect(existsSync(join(profileHome, '.gemini', 'oauth_creds.json'))).toBe(true)
  })

  test('a refused or silent sign-in reports failure and leaves the profile signed out', async () => {
    const box = machine()
    const profileHome = temp('profile-home')
    const env = { ...box.env, GEMINI_CLI_HOME: profileHome }
    expect(
      await runAcpGoogleSignIn({
        argv: [box.executable, '--acp'],
        env: { ...env, GEMINI_FIXTURE_MODE: 'auth_refused' },
        cwd: profileHome,
        timeoutMs: 5_000,
      })
    ).toBe(1)
    expect(
      await runAcpGoogleSignIn({
        argv: [box.executable, '--acp'],
        env: { ...env, GEMINI_FIXTURE_MODE: 'hang' },
        cwd: profileHome,
        timeoutMs: 300,
      })
    ).toBe(-1)
    expect(existsSync(join(profileHome, '.gemini', 'oauth_creds.json'))).toBe(false)
  })
})
