// A harness launched under an isolated provider account (adea#403): the account's config home
// reaches only that launch's terminal child; the run records the profile id (never a path); a
// conversation reopens only under the account it ran under; one payer per launch.
import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  DevCommand,
  DevOperation,
  HarnessRun,
  RuntimeSession,
  Scope,
} from '../../../packages/types/src/dev-runtime'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { registerHarnessRuntime } from '../shell/src/dev-runtime/harness/register'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Family = 'claude-code' | 'pi' | 'opencode' | 'codex' | 'gemini'

const PROFILE_A = '00000000-0000-4000-8000-0000000000a1'
const PROFILE_B = '00000000-0000-4000-8000-0000000000b2'

function fixture(
  family: Family,
  options: { acp?: boolean; profiles?: boolean; sandbox?: boolean } = {}
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-handoff-'))
  dirs.push(dataDir)
  const scope: Scope = {
    accountId: randomUUID(),
    workspaceId: randomUUID(),
    runtimeNodeId: randomUUID(),
  }
  let session: RuntimeSession = {
    id: randomUUID(),
    scope,
    projectId: randomUUID(),
    repoId: randomUUID(),
    worktreeId: randomUUID(),
    lifecycle: 'ready',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
  }
  const installationId = randomUUID()
  const acp = options.acp ?? family !== 'codex'
  const inventoryDir = join(dataDir, 'dev-runtime', 'discovery')
  mkdirSync(inventoryDir, { recursive: true })
  writeFileSync(
    join(inventoryDir, 'inventory.json'),
    JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      records: [
        {
          kind: 'connection',
          entry: {
            id: installationId,
            scope,
            family,
            displayName: family,
            driverId: 'fixture',
            driverVersion: '1',
            provenance: 'user_managed',
            executableIdentity: '/fixture/harness',
            executableLabel: family,
            protocol: 'native',
            acpAvailability: acp ? 'available' : 'unavailable',
            ...(acp ? { acpVersion: '1' } : {}),
            version: '1',
            auth: 'ready',
            health: 'healthy',
            compatibility: 'compatible',
            capabilities: ['native', 'models', 'resume'],
            sessionOperations: ['session.new', 'session.resume'],
            entitlementHints: [],
            limitations: [],
            transport: 'direct_local',
            models: [],
            observedAt: new Date().toISOString(),
            generation: 1,
          },
        },
      ],
    })
  )
  const terminals: Array<{
    args: readonly string[]
    terminalId: string
    env?: Readonly<Record<string, string>>
    unsetEnv?: readonly string[]
  }> = []
  const probes: Array<Readonly<Record<string, string | undefined>>> = []
  const structured: Array<{ connectionId: string; resumeConversationId?: string }> = []
  const exitObservers = new Set<
    (notice: { terminalId: string; generation: number; exitCode: number | null }) => void
  >()
  const running = new Set<string>()
  const providers = new Map<DevOperation, (command: DevCommand) => unknown>()
  registerHarnessRuntime({
    authority: {
      ...createChannelAuthority({ shellHost: '127.0.0.1', shellOrigin: 'http://127.0.0.1:4789' }),
      registerCommandProvider: (operation, handler) => {
        providers.set(operation, handler)
      },
    },
    scope,
    dataDir,
    resolveSession: (id) => (id === session.id ? session : undefined),
    persistSession: (next) => {
      session = next
    },
    resolveWorktreeRoot: () => dataDir,
    ...(options.sandbox ? { sandboxHarnessView: () => null } : {}),
    isolateNativeConfig: async (request) => {
      probes.push(request.env)
      return { ok: true, args: [], env: {} }
    },
    ...(options.profiles === false
      ? {}
      : {
          // Stands in for provider-profiles.ts: A is signed in to this family, B is signed out.
          providerProfileEnv: async (profileId: string, profileFamily: string | undefined) => {
            if (profileId === PROFILE_B)
              throw Object.assign(new Error('this account is signed out'), {
                code: 'auth_required',
              })
            if (profileId !== PROFILE_A || profileFamily !== family)
              throw Object.assign(new Error('this account belongs to another harness'), {
                code: 'identity_mismatch',
              })
            if (family === 'gemini')
              return {
                GEMINI_CLI_HOME: '/profiles/a',
                GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'false',
              }
            return family === 'codex'
              ? { CODEX_HOME: '/profiles/a' }
              : { CLAUDE_CONFIG_DIR: '/profiles/a' }
          },
        }),
    acpDriver: {
      driverId: 'fixture',
      driverVersion: '1',
      async spawn(request) {
        structured.push({
          connectionId: request.connectionId,
          ...(request.resumeConversationId !== undefined
            ? { resumeConversationId: request.resumeConversationId }
            : {}),
        })
        return {
          ok: true,
          handshake: {
            protocolVersion: '1',
            capabilities: ['session'],
            sessionOperations: ['session.new', 'session.prompt'],
            history: 'unavailable',
            processIdentity: 'fixture:1',
            // As the real drivers do: the reopened id, or the harness's id for a new conversation.
            conversationId: request.resumeConversationId ?? `${family}-structured-1`,
          },
        }
      },
      async close() {},
    },
    spawnHarnessTerminal: async (request) => {
      const terminalId = randomUUID()
      terminals.push({
        args: request.args ?? [],
        terminalId,
        ...(request.env ? { env: request.env } : {}),
        ...(request.unsetEnv ? { unsetEnv: request.unsetEnv } : {}),
      })
      running.add(terminalId)
      return { ok: true, terminalId, terminalGeneration: 1 }
    },
    observeTerminalExit: (observer) => {
      exitObservers.add(observer)
      return () => exitObservers.delete(observer)
    },
    terminalAlive: (terminalId) => running.has(terminalId),
  })
  const execute = (operation: DevOperation, body: Record<string, unknown> = {}) =>
    Promise.resolve().then(() =>
      providers.get(operation)!({
        schemaVersion: 1,
        operation,
        requestId: randomUUID(),
        nonce: 'fixture',
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        scope,
        capabilities: [],
        resource: { kind: 'runtime_session', id: session.id, generation: session.generation },
        body: { runtimeSessionId: session.id, expectedGeneration: session.generation, ...body },
      } as DevCommand)
    )
  const launch = (body: Record<string, unknown> = {}) =>
    execute('dev.session.launchHarness', {
      harnessInstallationId: installationId,
      agentProfileId: 'fixture-profile',
      agentProfileVersion: 1,
      ...body,
    }) as Promise<HarnessRun>
  /** The harness in a run's terminal quits; the host observes the exit. */
  const quit = (run: HarnessRun) => {
    running.delete(run.terminalId!)
    for (const observer of exitObservers)
      observer({ terminalId: run.terminalId!, generation: 1, exitCode: 0 })
  }
  const cancel = (run: HarnessRun) => execute('dev.session.cancelHarness', { harnessRunId: run.id })
  return { launch, quit, cancel, terminals, structured, running, execute, probes }
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise
  } catch (error) {
    return error as { code: string; message: string }
  }
  throw new Error('expected a refusal')
}

describe('launch under a provider account', () => {
  test('the profile home reaches the terminal and the run records only the profile id', async () => {
    const { launch, terminals, probes } = fixture('claude-code')
    const run = await launch({ attachTerminal: true, providerProfileId: PROFILE_A })
    expect(run.providerProfileId).toBe(PROFILE_A)
    expect(terminals[0]!.env).toMatchObject({ CLAUDE_CONFIG_DIR: '/profiles/a' })
    // The native-config probe reads the profile's own config, not the system one.
    expect(probes[0]).toMatchObject({ CLAUDE_CONFIG_DIR: '/profiles/a' })
    expect(JSON.stringify(run)).not.toContain('/profiles/a')
  })

  test('Gemini CLI (adea#450): its account reaches the terminal, never the structured lane', async () => {
    const terminal = fixture('gemini')
    const run = await terminal.launch({ attachTerminal: true, providerProfileId: PROFILE_A })
    expect(run.providerProfileId).toBe(PROFILE_A)
    expect(terminal.terminals[0]!.env).toMatchObject({
      GEMINI_CLI_HOME: '/profiles/a',
      GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'false',
    })
    expect(JSON.stringify(run)).not.toContain('/profiles/a')

    const structured = fixture('gemini')
    expect(await refusal(structured.launch({ providerProfileId: PROFILE_A }))).toMatchObject({
      code: 'capability_unavailable',
    })
    expect(structured.structured).toHaveLength(0)

    const signedOut = fixture('gemini')
    expect(
      await refusal(signedOut.launch({ attachTerminal: true, providerProfileId: PROFILE_B }))
    ).toMatchObject({ code: 'auth_required' })
    expect(signedOut.terminals).toHaveLength(0)
  })

  test('a Sandbox session refuses a picked account: its harness signs in inside the guest', async () => {
    const { launch, terminals } = fixture('claude-code', { sandbox: true })
    await expect(
      launch({ attachTerminal: true, providerProfileId: PROFILE_A })
    ).rejects.toMatchObject({
      code: 'capability_unavailable',
      message: expect.stringContaining('System sign-in'),
    })
    expect(terminals).toHaveLength(0)
    await launch({ attachTerminal: true })
    expect(terminals).toHaveLength(1)
  })

  test("a key in the person's environment never stands in for the picked account", async () => {
    const before = process.env.ANTHROPIC_API_KEY
    const ambient = ['ambient', 'key'].join('-')
    process.env.ANTHROPIC_API_KEY = ambient
    try {
      const picked = fixture('claude-code')
      await picked.launch({ attachTerminal: true, providerProfileId: PROFILE_A })
      expect(picked.terminals[0]!.unsetEnv).toEqual(
        expect.arrayContaining([
          'ANTHROPIC_API_KEY',
          'ANTHROPIC_AUTH_TOKEN',
          'CLAUDE_CODE_OAUTH_TOKEN',
        ])
      )
      expect(picked.probes[0]!.ANTHROPIC_API_KEY).toBeUndefined()

      // The machine's own sign-in keeps the person's environment as it is.
      const own = fixture('claude-code')
      await own.launch({ attachTerminal: true })
      expect(own.terminals[0]!.unsetEnv).toBeUndefined()
      expect(own.probes[0]!.ANTHROPIC_API_KEY).toBe(ambient)
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = before
    }
  })

  test('no profile: the system sign-in, no config home in the environment', async () => {
    const { launch, terminals } = fixture('codex')
    const run = await launch({ attachTerminal: true })
    expect(run.providerProfileId).toBeUndefined()
    expect(terminals[0]!.env?.CODEX_HOME).toBeUndefined()
  })

  test('refusals: signed out, other family, structured lane, no host support', async () => {
    const signedOut = fixture('codex')
    expect(
      await refusal(signedOut.launch({ attachTerminal: true, providerProfileId: PROFILE_B }))
    ).toMatchObject({ code: 'auth_required' })
    expect(signedOut.terminals).toHaveLength(0)

    const structured = fixture('claude-code', { acp: true })
    expect(await refusal(structured.launch({ providerProfileId: PROFILE_A }))).toMatchObject({
      code: 'capability_unavailable',
    })
    expect(structured.structured).toHaveLength(0)

    const unsupported = fixture('codex', { profiles: false })
    expect(
      await refusal(unsupported.launch({ attachTerminal: true, providerProfileId: PROFILE_A }))
    ).toMatchObject({ code: 'capability_unavailable' })

    const malformed = fixture('codex')
    await expect(
      malformed.launch({ attachTerminal: true, providerProfileId: 'not-a-profile' })
    ).rejects.toBeDefined()
    expect(malformed.terminals).toHaveLength(0)
  })

  test('a conversation reopens only under the account it ran under', async () => {
    const { launch, quit, terminals } = fixture('claude-code')
    const first = await launch({ attachTerminal: true, providerProfileId: PROFILE_A })
    quit(first)
    expect(
      await refusal(launch({ attachTerminal: true, resumeFromHarnessRunId: first.id }))
    ).toMatchObject({ code: 'invalid_state' })
    expect(terminals).toHaveLength(1)
    const reopened = await launch({
      attachTerminal: true,
      resumeFromHarnessRunId: first.id,
      providerProfileId: PROFILE_A,
    })
    expect(reopened).toMatchObject({ resumedFrom: first.id, providerProfileId: PROFILE_A })
    expect(terminals[1]!.env).toMatchObject({ CLAUDE_CONFIG_DIR: '/profiles/a' })
  })
})
