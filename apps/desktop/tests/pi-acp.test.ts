// #256: Pi runs over ACP behind `pi-acp`. Discovery reports Pi as ACP-ready only while the adapter is
// installed, the driver starts the adapter (a script under Adea's own Bun) told which Pi to run, and
// the launch's model reaches the session before the first prompt.
import { afterEach, describe, expect, test } from 'bun:test'
import {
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

import { createLocalExecutableDiscoverySource } from '../shell/src/dev-runtime/discovery/source'
import { harnessFamilySpec } from '../shell/src/dev-runtime/discovery/families'
import { isolatedBunArgs } from '../shell/src/isolated-bun'
import {
  acpLaunchFor,
  createStdioAcpDriver,
} from '../shell/src/dev-runtime/harness/acp-stdio-driver'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function device(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'adea-pi-acp-')))
  homes.push(home)
  mkdirSync(join(home, 'bin'), { recursive: true })
  writeFileSync(join(home, 'bin', 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  return home
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode: 0o755 })
}

async function discoverPi(home: string) {
  const source = createLocalExecutableDiscoverySource({
    specs: [harnessFamilySpec('pi')!],
    env: { HOME: home, PATH: `${home}/bin` },
    versionProbe: async () => ({ ok: true, version: '1.5.1' }),
    modelListing: async () => ({ stdout: '', stderr: '' }),
  })
  const report = await source.discover({ scope: {} as never, now: new Date().toISOString() })
  return report.connections[0]!
}

describe('Pi behind pi-acp', () => {
  test('Pi reads as needing the adapter until pi-acp is installed', async () => {
    const home = device()
    expect((await discoverPi(home)).acpAvailability).toBe('adapter_required')
    write(join(home, '.pi', 'pi-acp', 'dist', 'index.js'), '')
    expect((await discoverPi(home)).acpAvailability).toBe('available')
  })

  test('an adapter script runs under the given runtime, told which Pi to run', () => {
    const home = device()
    const script = join(home, '.pi', 'pi-acp', 'dist', 'index.js')
    write(script, '')
    const launch = acpLaunchFor(
      { family: 'pi', executableIdentity: join(home, 'bin', 'pi') },
      { HOME: home, PATH: '/usr/bin' },
      { runtime: '/app/bun' }
    )
    expect(launch?.argv).toEqual(['/app/bun', ...isolatedBunArgs(), script])
    expect(launch?.env['PI_ACP_PI_COMMAND']).toBe(join(home, 'bin', 'pi'))
    expect(launch?.env['PATH']).toBe(`${home}/bin:/app:/usr/bin`)
  })

  test('an adapter script reads no Bun config or .env from the project it runs in', () => {
    const home = device()
    const project = join(home, 'project')
    write(join(project, 'bunfig.toml'), 'preload = ["./preload.ts"]\n')
    write(join(project, 'preload.ts'), "console.log('preloaded')\n")
    write(join(project, '.env'), 'FROM_PROJECT=1\n')
    write(
      join(home, '.pi', 'pi-acp', 'dist', 'index.js'),
      "console.log('adapter', process.env.FROM_PROJECT ?? 'none')\n"
    )
    const launch = acpLaunchFor(
      { family: 'pi', executableIdentity: join(home, 'bin', 'pi') },
      { HOME: home, PATH: '/usr/bin' }
    )!
    const ran = Bun.spawnSync(launch.argv, {
      cwd: project,
      env: launch.env as Record<string, string>,
    })
    expect(ran.stdout.toString().trim()).toBe('adapter none')
  })

  test('a pi-acp on PATH that links to a script still runs under the runtime', () => {
    const home = device()
    const target = join(home, 'lib', 'node_modules', 'pi-acp', 'dist', 'index.js')
    write(target, '')
    symlinkSync(target, join(home, 'bin', 'pi-acp'))
    const launch = acpLaunchFor(
      { family: 'pi', executableIdentity: join(home, 'bin', 'pi') },
      { HOME: home, PATH: `${home}/bin` },
      { runtime: '/app/bun' }
    )
    expect(launch?.argv).toEqual(['/app/bun', ...isolatedBunArgs(), target])
  })

  test('without the adapter there is no ACP path for Pi; OpenCode keeps its own', () => {
    const home = device()
    expect(
      acpLaunchFor({ family: 'pi', executableIdentity: '/x/pi' }, { HOME: home, PATH: '' })
    ).toBeUndefined()
    expect(
      acpLaunchFor({ family: 'opencode', executableIdentity: '/x/opencode' }, { PATH: '/usr/bin' })
        ?.argv
    ).toEqual(['/x/opencode', 'acp'])
  })

  test('a harness that sends its own server password gets a fresh one each launch', () => {
    const environment = (family: string, version?: string) =>
      acpLaunchFor(
        { family, executableIdentity: '/x/harness', ...(version ? { version } : {}) },
        { PATH: '/usr/bin' }
      )?.env
    const names = { opencode: 'OPENCODE_SERVER_PASSWORD', kilo: 'KILO_SERVER_PASSWORD' }
    for (const [family, versions] of [
      ['opencode', ['1.14.34', '1.19.6', 'opencode v1.15.0']],
      ['kilo', ['7.4.0', '7.11.3']],
    ] as const)
      for (const version of versions) {
        const password = environment(family, version)?.[names[family]]
        expect(password).toMatch(/^[\w-]{32}$/)
        expect(environment(family, version)?.[names[family]]).not.toBe(password)
      }
    for (const [family, version] of [
      ['opencode', undefined],
      ['opencode', '1.14.33'],
      ['opencode', '2.0.0'],
      ['kilo', '7.3.63'],
      ['kilo', '8.0.0'],
      ['kiro', '7.4.0'],
    ] as const) {
      const env = environment(family, version) ?? {}
      expect(Object.keys(env).filter((name) => name.endsWith('_SERVER_PASSWORD'))).toEqual([])
    }
  })

  test('the driver starts pi-acp, sets the launch model, and streams the reply', async () => {
    const home = device()
    const log = join(home, 'requests.jsonl')
    // A stand-in pi-acp: answers the handshake, records what it was asked, and replies to a prompt.
    write(
      join(home, '.pi', 'pi-acp', 'dist', 'index.js'),
      `
const { appendFileSync } = require('node:fs')
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1)
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: m.method, params: m.params, pi: process.env.PI_ACP_PI_COMMAND }) + '\\n')
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1 } })
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1', configOptions: [{ id: 'model', category: 'model' }] } })
    else if (m.method === 'session/set_config_option') send({ id: m.id, result: { configOptions: [] } })
    else if (m.method === 'session/prompt') {
      send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } })
      send({ id: m.id, result: { stopReason: 'end_turn' } })
    }
  }
})
`
    )
    const driver = createStdioAcpDriver({
      environment: () => ({ HOME: home, PATH: `${home}/bin` }),
    })
    const installation = {
      id: 'pi-1',
      family: 'pi',
      executableIdentity: join(home, 'bin', 'pi'),
      executableLabel: 'pi (path)',
      acpAvailability: 'available' as const,
      auth: 'ready' as const,
      health: 'healthy' as const,
      capabilities: [],
    }
    const spawned = await driver.spawn({
      connectionId: 'c1',
      runtimeSessionId: 'r1',
      installation,
      cwd: home,
      modelId: 'opencode-go/mimo-v2.6-flash',
    })
    expect(spawned.ok).toBe(true)
    const updates: unknown[] = []
    const finished = new Promise<void>((resolve) => {
      driver.subscribeUpdates!({
        connectionId: 'c1',
        processIdentity: '',
        harnessRunId: 'h1',
        onUpdate: (update) => {
          updates.push(update)
          if ((update as { sessionUpdate?: string }).sessionUpdate === 'prompt_response') resolve()
        },
      })
    })
    const delivered = await driver.deliverPrompt!({
      connectionId: 'c1',
      processIdentity: '',
      harnessRunId: 'h1',
      prompt: 'hello',
    })
    expect(delivered.ok).toBe(true)
    await finished
    await driver.close({ connectionId: 'c1', processIdentity: '' })
    const requests = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { method: string; params: Record<string, unknown>; pi: string }
      )
    expect(requests.map((request) => request.method)).toEqual([
      'initialize',
      'session/new',
      'session/set_config_option',
      'session/prompt',
    ])
    expect(requests[2]!.params).toEqual({
      sessionId: 's1',
      configId: 'model',
      value: 'opencode-go/mimo-v2.6-flash',
    })
    expect(requests[0]!.pi).toBe(join(home, 'bin', 'pi'))
    expect(updates).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
      { sessionUpdate: 'prompt_response', stopReason: 'end_turn' },
    ])
  })

  test('a model the harness refuses fails the start instead of running on another', async () => {
    const home = device()
    write(
      join(home, '.pi', 'pi-acp', 'dist', 'index.js'),
      `
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1)
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1 } })
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } })
    else send({ id: m.id, error: { code: -32602, message: 'Unknown modelId' } })
  }
})
`
    )
    const driver = createStdioAcpDriver({
      environment: () => ({ HOME: home, PATH: `${home}/bin` }),
    })
    const spawned = await driver.spawn({
      connectionId: 'c2',
      runtimeSessionId: 'r2',
      installation: {
        id: 'pi-1',
        family: 'pi',
        executableIdentity: join(home, 'bin', 'pi'),
        executableLabel: 'pi (path)',
        acpAvailability: 'available',
        auth: 'ready',
        health: 'healthy',
        capabilities: [],
      },
      cwd: home,
      modelId: 'nope/model',
    })
    expect(spawned).toMatchObject({ ok: false, code: 'spawn_failed' })
    expect(spawned.ok ? '' : spawned.message).toContain('nope/model')
  })
})
