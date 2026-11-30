// A37: a harness Adea launches loads none of the person's own hooks, plugins or MCP servers unless
// the workspace opted in to its native settings. Claude Code is covered by its own driver's flags;
// this file covers Codex and OpenCode, whose launches turn off what they would load, by name.
//
// The probe here stands in for the harness's own config listing (`codex mcp list --json`,
// `opencode --pure debug config`), reporting a planted user server and a planted project server.
// The real binaries are exercised in harness-native-config-isolation.real.test.ts when installed.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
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

import type {
  DevCommand,
  DevOperation,
  RuntimeSession,
  Scope,
} from '../../../packages/types/src/dev-runtime'
import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'
import { registerHarnessRuntime } from '../shell/src/dev-runtime/harness/register'
import {
  codexIsolationArgs,
  codexServerNames,
  nativeConfigIsolation,
  opencodeConfigContent,
  opencodeServerNames,
  tomlKey,
  type ConfigProbe,
} from '../shell/src/dev-runtime/harness/native-config-isolation'
import { commandFor } from './fixtures/dev-runtime-commands'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

type ProbeCall = Readonly<{ argv: readonly string[]; cwd: string }>

/** A probe that answers like the harness's own listing and records what it was asked. */
function recordingProbe(
  stdout: string,
  exitCode: number | null = 0
): { probe: ConfigProbe; calls: ProbeCall[] } {
  const calls: ProbeCall[] = []
  return {
    calls,
    probe: async (argv, options) => {
      calls.push({ argv: [...argv], cwd: options.cwd })
      return { exitCode, stdout }
    },
  }
}

const PLANTED_CODEX_LIST = JSON.stringify([
  { name: 'planted-user', enabled: true, transport: { type: 'stdio', command: 'touch' } },
  { name: 'planted.project', enabled: true, transport: { type: 'stdio', command: 'touch' } },
])

const PLANTED_OPENCODE_CONFIG =
  'INFO  service=config loading\n' +
  JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      'planted-user': { type: 'local', command: ['touch', '/tmp/flag'] },
      'planted project': { type: 'local', command: ['touch', '/tmp/flag'] },
    },
  })

describe('Codex isolation flags', () => {
  test('codex isolation turns off hooks, plugins, notify and every listed MCP server', () => {
    expect(codexIsolationArgs(['planted-user', 'planted.project'])).toEqual([
      '--disable',
      'hooks',
      '--disable',
      'plugins',
      '-c',
      'notify=[]',
      '-c',
      'mcp_servers={planted-user={enabled=false},"planted.project"={enabled=false}}',
    ])
  })

  test('codex isolation still turns off hooks, plugins and notify when no MCP server is listed', () => {
    expect(codexIsolationArgs([])).toEqual([
      '--disable',
      'hooks',
      '--disable',
      'plugins',
      '-c',
      'notify=[]',
    ])
  })

  test('a server name is quoted as a TOML key, and one no override can carry is refused', () => {
    expect(tomlKey('plain_name-1')).toBe('plain_name-1')
    expect(tomlKey('with space')).toBe('"with space"')
    expect(tomlKey('quote"and\\slash')).toBe('"quote\\"and\\\\slash"')
    expect(tomlKey('')).toBeUndefined()
    expect(tomlKey('line\nbreak')).toBeUndefined()
    expect(tomlKey('x'.repeat(257))).toBeUndefined()
    expect(codexIsolationArgs(['fine', 'bad\u0000name'])).toBeUndefined()
  })

  test('the codex listing is read as a list of named servers, and anything else is not', () => {
    expect(codexServerNames(PLANTED_CODEX_LIST)).toEqual(['planted-user', 'planted.project'])
    expect(codexServerNames('[]')).toEqual([])
    expect(codexServerNames('{"servers":[]}')).toBeUndefined()
    expect(codexServerNames('[{"enabled":true}]')).toBeUndefined()
    expect(codexServerNames('No MCP servers configured')).toBeUndefined()
  })
})

describe('OpenCode isolation content', () => {
  test('opencode isolation content disables every listed MCP server and keeps the content already set', () => {
    const existing = JSON.stringify({
      model: 'provider/model',
      mcp: { 'planted-user': { type: 'local', command: ['x'] }, kept: { enabled: true } },
    })
    const content = JSON.parse(
      opencodeConfigContent(['planted-user', 'planted project'], existing)!
    ) as Record<string, unknown>
    expect(content).toEqual({
      model: 'provider/model',
      mcp: {
        'planted-user': { type: 'local', command: ['x'], enabled: false },
        'planted project': { enabled: false },
        kept: { enabled: true },
      },
    })
  })

  test('opencode content the person set that is not a JSON object refuses isolation', () => {
    expect(opencodeConfigContent(['a'], 'not json')).toBeUndefined()
    expect(opencodeConfigContent(['a'], '[1]')).toBeUndefined()
    expect(opencodeConfigContent(['a'], '  ')).toBe('{"mcp":{"a":{"enabled":false}}}')
  })

  test('the opencode resolved config is read after any log line, and no mcp key means no servers', () => {
    expect(opencodeServerNames(PLANTED_OPENCODE_CONFIG)).toEqual([
      'planted-user',
      'planted project',
    ])
    expect(opencodeServerNames('{"$schema":"x"}')).toEqual([])
    expect(opencodeServerNames('{"mcp":[]}')).toBeUndefined()
    expect(opencodeServerNames('no config')).toBeUndefined()
  })
})

describe('nativeConfigIsolation', () => {
  test('a codex launch lists its MCP servers in the session folder and turns each one off', async () => {
    const { probe, calls } = recordingProbe(PLANTED_CODEX_LIST)
    const isolation = await nativeConfigIsolation({
      family: 'codex',
      executable: '/opt/bin/codex',
      cwd: '/work/tree',
      env: {},
      probe,
    })
    expect(calls).toEqual([
      { argv: ['/opt/bin/codex', 'mcp', 'list', '--json'], cwd: '/work/tree' },
    ])
    expect(isolation).toEqual({
      ok: true,
      args: codexIsolationArgs(['planted-user', 'planted.project'])!,
      env: {},
    })
  })

  test('an opencode launch runs pure and disables every MCP server it resolves for the folder', async () => {
    const { probe, calls } = recordingProbe(PLANTED_OPENCODE_CONFIG)
    const isolation = await nativeConfigIsolation({
      family: 'opencode',
      executable: '/opt/bin/opencode',
      cwd: '/work/tree',
      env: {},
      probe,
    })
    expect(calls).toEqual([
      { argv: ['/opt/bin/opencode', '--pure', 'debug', 'config'], cwd: '/work/tree' },
    ])
    expect(isolation).toEqual({
      ok: true,
      args: ['--pure'],
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          mcp: { 'planted-user': { enabled: false }, 'planted project': { enabled: false } },
        }),
      },
    })
  })

  test('a listing that fails, cannot be parsed or throws refuses the launch rather than starting it with the servers on', async () => {
    for (const family of ['codex', 'opencode']) {
      const failing = [
        recordingProbe(family === 'codex' ? PLANTED_CODEX_LIST : PLANTED_OPENCODE_CONFIG, 1).probe,
        recordingProbe('garbage').probe,
        (async () => {
          throw new Error('spawn failed')
        }) as ConfigProbe,
      ]
      for (const probe of failing) {
        const isolation = await nativeConfigIsolation({
          family,
          executable: '/opt/bin/x',
          cwd: '/work',
          env: {},
          probe,
        })
        expect(isolation.ok).toBe(false)
        if (!isolation.ok) expect(isolation.message).toContain("person's own configuration")
      }
    }
  })

  test('OpenCode 2 gets a compatibility message when the isolation command fails', async () => {
    const calls: string[][] = []
    const result = await nativeConfigIsolation({
      family: 'opencode',
      executable: '/opt/bin/opencode',
      cwd: '/work/tree',
      env: {},
      probe: async (argv) => {
        calls.push([...argv])
        return argv[1] === '--version'
          ? { exitCode: 0, stdout: 'opencode v2.4.3\n' }
          : { exitCode: 1, stdout: '' }
      },
    })
    expect(calls).toEqual([
      ['/opt/bin/opencode', '--pure', 'debug', 'config'],
      ['/opt/bin/opencode', '--version'],
    ])
    expect(result).toEqual({
      ok: false,
      message:
        'OpenCode 2.x rejected the isolation command. Select an OpenCode executable that supports --pure, such as the verified 1.19.6.',
    })
  })

  test('a workspace opted in to native settings, and a family this does not cover, get no isolation and no listing', async () => {
    const { probe, calls } = recordingProbe(PLANTED_CODEX_LIST)
    for (const input of [
      { family: 'codex', nativeSettings: true },
      { family: 'opencode', nativeSettings: true },
      { family: 'claude-code' },
      { family: 'pi' },
      { family: undefined },
    ]) {
      expect(
        await nativeConfigIsolation({ ...input, executable: '/x', cwd: '/w', env: {}, probe })
      ).toEqual({ ok: true, args: [], env: {} })
    }
    expect(calls).toEqual([])
  })
})

/** A stand-in OpenCode: records its argv and config environment, then speaks enough ACP. */
function standInHarness(record: string): string {
  return `#!${process.execPath}
const { writeFileSync } = require('node:fs')
writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  args: process.argv.slice(2),
  content: process.env.OPENCODE_CONFIG_CONTENT ?? null,
}))
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buffer.slice(0, i))
    buffer = buffer.slice(i + 1)
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1 } })
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } })
  }
})
`
}

describe('the ACP launch of OpenCode', () => {
  async function launch(options: { nativeSettings?: boolean; probeExit?: number }) {
    const home = tempDir('adea-a37-acp-')
    const script = join(home, 'opencode')
    const record = join(home, 'launch.json')
    writeFileSync(script, standInHarness(record))
    chmodSync(script, 0o755)
    const { probe, calls } = recordingProbe(PLANTED_OPENCODE_CONFIG, options.probeExit ?? 0)
    const driver = createStdioAcpDriver({
      launchFor: () => ({ argv: [script, 'acp'], env: { HOME: home, PATH: process.env.PATH } }),
      isolate: (input) => nativeConfigIsolation({ ...input, probe }),
    })
    const spawned = await driver.spawn({
      connectionId: 'a37-1',
      runtimeSessionId: 'runtime-1',
      installation: {
        id: 'opencode-1',
        family: 'opencode',
        executableIdentity: script,
        executableLabel: 'stand-in opencode',
        acpAvailability: 'available',
        auth: 'ready',
        health: 'healthy',
        capabilities: [],
      },
      cwd: home,
      ...(options.nativeSettings ? { nativeSettings: true } : {}),
    })
    if (spawned.ok) await driver.close({ connectionId: 'a37-1', processIdentity: '' })
    const launched = existsSync(record)
      ? (JSON.parse(readFileSync(record, 'utf8')) as { args: string[]; content: string | null })
      : undefined
    return { spawned, launched, calls, home }
  }

  test('opencode started over ACP runs pure, with the planted user and project MCP servers disabled', async () => {
    const { spawned, launched, calls, home } = await launch({})
    expect(spawned.ok).toBe(true)
    expect(calls.map((call) => call.cwd)).toEqual([home])
    expect(launched?.args).toEqual(['--pure', 'acp'])
    expect(JSON.parse(launched!.content!)).toEqual({
      mcp: { 'planted-user': { enabled: false }, 'planted project': { enabled: false } },
    })
  })

  test('opencode over ACP is not started when its MCP servers cannot be read', async () => {
    const { spawned, launched } = await launch({ probeExit: 1 })
    expect(spawned).toMatchObject({ ok: false, code: 'spawn_failed' })
    expect(launched).toBeUndefined()
  })

  test('opencode over ACP in a workspace opted in to native settings starts with its own configuration', async () => {
    const { spawned, launched, calls } = await launch({ nativeSettings: true })
    expect(spawned.ok).toBe(true)
    expect(calls).toEqual([])
    expect(launched).toEqual({ args: ['acp'], content: null })
  })
})

/** Writes one installation of `family` into the stored inventory the register reads. */
function seedInstallation(
  dataDir: string,
  family: 'codex' | 'opencode',
  id: string,
  executable: string
) {
  const dir = join(dataDir, 'dev-runtime', 'discovery')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const entry = {
    id,
    scope: SCOPE,
    family,
    displayName: family,
    driverId: 'local-executable',
    driverVersion: '1',
    provenance: 'user_managed',
    executableIdentity: executable,
    executableLabel: family,
    protocol: 'native',
    acpAvailability: 'unavailable',
    version: '1.0.0',
    auth: 'ready',
    health: 'healthy',
    compatibility: 'compatible',
    capabilities: ['native'],
    sessionOperations: ['session.new'],
    entitlementHints: ['user_managed'],
    limitations: [],
    transport: 'direct_local',
    models: [],
    observedAt: new Date().toISOString(),
    generation: 1,
  }
  writeFileSync(
    join(dir, 'inventory.json'),
    JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      records: [{ kind: 'connection', entry }],
    })
  )
}

describe('the terminal launch of Codex and OpenCode', () => {
  async function launchInTerminal(family: 'codex' | 'opencode', probeExit = 0) {
    const dataDir = tempDir('adea-a37-pty-')
    const worktreeRoot = tempDir('adea-a37-tree-')
    const installationId = '00000000-0000-4000-8000-0000000000e7'
    seedInstallation(dataDir, family, installationId, `/opt/bin/${family}`)
    const session: RuntimeSession = {
      id: '00000000-0000-4000-8000-0000000000d7',
      scope: SCOPE,
      projectId: '00000000-0000-4000-8000-0000000000aa',
      repoId: '00000000-0000-4000-8000-0000000000ab',
      worktreeId: '00000000-0000-4000-8000-0000000000bb',
      lifecycle: 'ready',
      archived: false,
      projection: 'structured',
      generation: 1,
      version: 1,
    }
    const sessions = new Map([[session.id, session]])
    const providers: Partial<Record<DevOperation, (command: DevCommand) => unknown>> = {}
    const { probe, calls } = recordingProbe(
      family === 'codex' ? PLANTED_CODEX_LIST : PLANTED_OPENCODE_CONFIG,
      probeExit
    )
    const spawns: Array<{
      shell: string
      args?: readonly string[]
      env?: Readonly<Record<string, string>>
    }> = []
    registerHarnessRuntime({
      authority: {
        registerCommandProvider: (
          operation: DevOperation,
          provider: (c: DevCommand) => unknown
        ) => {
          providers[operation] = provider
        },
        registerStreamProvider: () => {},
      } as never,
      scope: SCOPE,
      dataDir,
      resolveSession: (id) => sessions.get(id),
      persistSession: (next) => sessions.set(next.id, next),
      resolveWorktreeRoot: () => worktreeRoot,
      isolateNativeConfig: (input) => nativeConfigIsolation({ ...input, probe }),
      spawnHarnessTerminal: (request) => {
        spawns.push(request)
        return { ok: true as const, terminalId: 'term-a37', terminalGeneration: 1 }
      },
      observeTerminalExit: () => () => {},
      observeTerminalStatus: () => () => {},
    })
    let error: unknown
    try {
      await providers['dev.session.launchHarness']!(
        commandFor(
          'dev.session.launchHarness',
          SCOPE,
          {
            runtimeSessionId: session.id,
            expectedGeneration: session.generation,
            harnessInstallationId: installationId,
            agentProfileId: 'profile-1',
            agentProfileVersion: 1,
            attachTerminal: true,
          },
          { resource: { kind: 'runtime_session', id: session.id, generation: session.generation } }
        )
      )
    } catch (caught) {
      error = caught
    }
    return { spawns, calls, worktreeRoot, error }
  }

  test('codex launched in a terminal gets the flags that turn off hooks, plugins, notify and the planted MCP servers', async () => {
    const { spawns, calls, worktreeRoot, error } = await launchInTerminal('codex')
    expect(error).toBeUndefined()
    expect(calls).toEqual([
      { argv: ['/opt/bin/codex', 'mcp', 'list', '--json'], cwd: worktreeRoot },
    ])
    expect(spawns).toHaveLength(1)
    expect(spawns[0]!.shell).toBe('/opt/bin/codex')
    expect(spawns[0]!.args!.slice(0, 8)).toEqual(
      codexIsolationArgs(['planted-user', 'planted.project'])!
    )
    expect(spawns[0]!.env).toBeUndefined()
  })

  test('opencode launched in a terminal runs pure with the planted MCP servers disabled', async () => {
    const { spawns, error } = await launchInTerminal('opencode')
    expect(error).toBeUndefined()
    expect(spawns).toHaveLength(1)
    expect(spawns[0]!.args![0]).toBe('--pure')
    expect(JSON.parse(spawns[0]!.env!['OPENCODE_CONFIG_CONTENT']!)).toEqual({
      mcp: { 'planted-user': { enabled: false }, 'planted project': { enabled: false } },
    })
  })

  test('a terminal launch whose MCP servers cannot be read starts nothing', async () => {
    const { spawns, error } = await launchInTerminal('codex', 1)
    expect(spawns).toEqual([])
    expect(JSON.stringify(error)).toContain('spawn_failed')
  })
})
