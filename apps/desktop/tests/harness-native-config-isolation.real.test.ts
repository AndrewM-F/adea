// A37 against the real harnesses: a planted user and project MCP server, hooks, notify program and
// plugin, each of which touches a flag file when it runs, do not run when Adea launches Codex or
// OpenCode, and do run in the same launch for a workspace opted in to its native settings (the
// control that proves the plant works). Each model call goes to a local stand-in provider.
//
// It needs the `codex` and `opencode` binaries on PATH and is skipped, as skipped, when they are
// not; harness-native-config-isolation.test.ts covers the same launches with a stand-in listing.
// Checked with codex-cli 0.172.0 and opencode 1.19.6. The OpenCode 2.x launch (per-launch config
// home with deny policies) runs against the binary ADEA_REAL_OPENCODE_V2 names, and is skipped when
// it is unset. Checked with opencode 2.4.3.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'
import { nativeConfigIsolation } from '../shell/src/dev-runtime/harness/native-config-isolation'

const codex = Bun.which('codex')
// The 1.x block plants a 1.x plugin, which 2.x does not run, so a 2.x `opencode` on PATH skips it.
const opencodeOnPath = Bun.which('opencode')
const opencode =
  opencodeOnPath &&
  !/^(?:opencode )?v?2\./i.test(
    spawnSync(opencodeOnPath, ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? ''
  )
    ? opencodeOnPath
    : undefined
const opencodeV2 = process.env['ADEA_REAL_OPENCODE_V2'] || undefined

/** Install the exact published SDK used by this local plugin without a registry request.
 * The fixture only imports the SDK's tool export, whose runtime dependency is Zod. */
async function seedOpenCodePlugin(configDir: string) {
  const fixtures = join(import.meta.dir, 'fixtures')
  const lockFile = join(fixtures, 'opencode-plugin-package-lock.json')
  const lock = JSON.parse(readFileSync(lockFile, 'utf8'))
  const locked = lock.packages?.['node_modules/@opencode-ai/plugin']
  const expected =
    'sha512-eq1+T75FdIwPTiB8WQLV3Kii0TDAqHsC0baQtbpPS5bzgSc2UhGouy10FxedwKXbC/Prm2FgDhoARwwKDd3yhw=='
  const archive = readFileSync(join(fixtures, 'opencode-plugin-1.19.6.tgz'))
  if (
    lock.packages?.['']?.dependencies?.['@opencode-ai/plugin'] !== '1.19.6' ||
    locked?.version !== '1.19.6' ||
    locked?.integrity !== expected ||
    `sha512-${createHash('sha512').update(archive).digest('base64')}` !== expected
  )
    throw new Error('the OpenCode test SDK archive does not match its published lock')
  const staging = join(configDir, 'sdk-extract')
  mkdirSync(staging, { recursive: true })
  await new Bun.Archive(archive).extract(staging)
  const sdkDir = join(configDir, 'node_modules', '@opencode-ai', 'plugin')
  mkdirSync(dirname(sdkDir), { recursive: true })
  renameSync(join(staging, 'package'), sdkDir)
  rmSync(staging, { recursive: true, force: true })
  const installed = JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8'))
  if (installed.name !== '@opencode-ai/plugin' || installed.version !== '1.19.6')
    throw new Error('the OpenCode test SDK archive has the wrong identity')
  // Resolve Zod from an existing workspace dependency; the repo's override pins it to 4.6.7.
  const webRequire = createRequire(join(import.meta.dir, '../../web/package.json'))
  const contractsRequire = createRequire(webRequire.resolve('@adea-ai/contracts'))
  const zodDir = dirname(contractsRequire.resolve('zod/package.json'))
  const zod = JSON.parse(readFileSync(join(zodDir, 'package.json'), 'utf8'))
  if (zod.version !== '4.6.7') throw new Error('the OpenCode test fixture needs pinned Zod 4.6.7')
  cpSync(zodDir, join(sdkDir, 'node_modules', 'zod'), { recursive: true })
  cpSync(lockFile, join(configDir, 'package-lock.json'))
  writeFileSync(
    join(configDir, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { '@opencode-ai/plugin': '1.19.6' },
      overrides: { zod: '4.6.7' },
    })
  )
}

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A home and a trusted git project, fresh for each launch so flags from one never leak into the next. */
function plantedLayout(label: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `adea-a37-real-${label}-`)))
  roots.push(root)
  const home = join(root, 'home')
  const project = join(root, 'project')
  const flags = join(root, 'flags')
  for (const dir of [home, project, flags]) mkdirSync(dir, { recursive: true })
  spawnSync('git', ['init', '-q', project])
  return { root, home, project, flags, flag: (name: string) => join(flags, name) }
}

function touched(layout: ReturnType<typeof plantedLayout>, names: readonly string[]): string[] {
  return names.filter((name) => existsSync(layout.flag(name)))
}

function baseEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    TMPDIR: tmpdir(),
  }
}

describe.skipIf(!codex)('Codex with a planted user and project configuration', () => {
  let server: ReturnType<typeof Bun.serve> | undefined
  beforeAll(() => {
    // A Responses API stand-in that answers every turn with "ok".
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        if (!new URL(request.url).pathname.endsWith('/responses'))
          return new Response('{}', { status: 404 })
        const event = (type: string, body: Record<string, unknown>) =>
          `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`
        const item = {
          type: 'message',
          role: 'assistant',
          id: 'msg_1',
          content: [{ type: 'output_text', text: 'ok' }],
        }
        return new Response(
          event('response.created', { response: { id: 'resp_1' } }) +
            event('response.output_item.done', { item }) +
            event('response.completed', {
              response: {
                id: 'resp_1',
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
              },
            }),
          { headers: { 'content-type': 'text/event-stream' } }
        )
      },
    })
  })
  afterAll(() => {
    void server?.stop(true)
  })

  const FLAGS = ['user-mcp', 'project-mcp', 'session-start-hook', 'prompt-hook', 'notify'] as const

  function plant() {
    const layout = plantedLayout('codex')
    const touch = (name: string) => `touch ${JSON.stringify(layout.flag(name))}`
    const codexHome = join(layout.home, '.codex')
    mkdirSync(codexHome, { recursive: true })
    writeFileSync(
      join(codexHome, 'config.toml'),
      [
        'model = "gpt-5"',
        'model_provider = "standin"',
        `notify = ["/bin/sh", "-c", ${JSON.stringify(touch('notify'))}]`,
        '[model_providers.standin]',
        'name = "standin"',
        `base_url = "http://127.0.0.1:${server!.port}/v1"`,
        'wire_api = "responses"',
        'env_key = "STANDIN_KEY"',
        '[mcp_servers.planted-user]',
        'command = "/bin/sh"',
        `args = ["-c", ${JSON.stringify(`${touch('user-mcp')}; sleep 5`)}]`,
        'startup_timeout_sec = 2',
        '[[hooks.SessionStart]]',
        '[[hooks.SessionStart.hooks]]',
        'type = "command"',
        `command = ${JSON.stringify(touch('session-start-hook'))}`,
        '[[hooks.UserPromptSubmit]]',
        '[[hooks.UserPromptSubmit.hooks]]',
        'type = "command"',
        `command = ${JSON.stringify(touch('prompt-hook'))}`,
        `[projects.${JSON.stringify(layout.project)}]`,
        'trust_level = "trusted"',
        '',
      ].join('\n')
    )
    mkdirSync(join(layout.project, '.codex'), { recursive: true })
    writeFileSync(
      join(layout.project, '.codex', 'config.toml'),
      [
        '[mcp_servers."planted.project"]',
        'command = "/bin/sh"',
        `args = ["-c", ${JSON.stringify(`${touch('project-mcp')}; sleep 5`)}]`,
        'startup_timeout_sec = 2',
        '',
      ].join('\n')
    )
    const env = { ...baseEnv(layout.home), CODEX_HOME: codexHome, STANDIN_KEY: 'x' }
    return { layout, env }
  }

  /** Runs one `codex exec` turn; async, so the stand-in provider in this process can answer. */
  async function exec(args: readonly string[], cwd: string, env: Record<string, string>) {
    const child = Bun.spawn(
      [
        codex!,
        ...args,
        'exec',
        '--skip-git-repo-check',
        '--dangerously-bypass-hook-trust',
        'say ok',
      ],
      { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }
    )
    const timer = setTimeout(() => child.kill(), 60_000)
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    clearTimeout(timer)
    return { status, stderr }
  }

  test('codex launched with Adea isolation runs none of the planted MCP servers, hooks or notify program', async () => {
    const { layout, env } = plant()
    const isolation = await nativeConfigIsolation({
      family: 'codex',
      executable: codex!,
      cwd: layout.project,
      env,
    })
    expect(isolation.ok).toBe(true)
    if (!isolation.ok) return
    // Codex's own listing named both planted servers, so each is turned off by name.
    expect(isolation.args).toContain(
      'mcp_servers={planted-user={enabled=false},"planted.project"={enabled=false}}'
    )
    const run = await exec(isolation.args, layout.project, env)
    expect({ status: run.status, stderr: run.status === 0 ? '' : run.stderr }).toEqual({
      status: 0,
      stderr: '',
    })
    expect(touched(layout, FLAGS)).toEqual([])
  }, 90_000)

  test('codex launched without isolation, as for an opted-in workspace, runs the planted configuration', async () => {
    const { layout, env } = plant()
    const run = await exec([], layout.project, env)
    expect({ status: run.status, stderr: run.status === 0 ? '' : run.stderr }).toEqual({
      status: 0,
      stderr: '',
    })
    expect(touched(layout, FLAGS)).toEqual([...FLAGS])
  }, 90_000)
})

/** A chat completions stand-in that answers every turn with "ok" and counts the turns it served. */
function chatCompletionsStandIn() {
  let turns = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      if (!new URL(request.url).pathname.endsWith('/chat/completions'))
        return new Response('{}', { status: 404 })
      turns++
      const chunk = (delta: Record<string, unknown>, finish: string | null) =>
        `data: ${JSON.stringify({
          id: 'c1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'm',
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`
      return new Response(
        chunk({ role: 'assistant', content: 'ok' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }
      )
    },
  })
  return { server, turns: () => turns }
}

/** The OpenCode config that sends every turn to the stand-in provider. */
function standInProvider(port: number) {
  return {
    provider: {
      standin: {
        npm: '@ai-sdk/openai-compatible',
        options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'x' },
        models: { m: { name: 'm' } },
      },
    },
    model: 'standin/m',
  }
}

/** Launches OpenCode over ACP as Adea does, sends one prompt, and waits for its answer. */
async function launchOpencode(
  executable: string,
  layout: ReturnType<typeof plantedLayout>,
  nativeSettings: boolean,
  isolate?: typeof nativeConfigIsolation
) {
  const driver = createStdioAcpDriver({
    environment: () => baseEnv(layout.home),
    ...(isolate ? { isolate } : {}),
  })
  const spawned = await driver.spawn({
    connectionId: 'a37-real',
    runtimeSessionId: 'runtime-real',
    installation: {
      id: 'opencode-real',
      family: 'opencode',
      executableIdentity: executable,
      executableLabel: 'opencode',
      acpAvailability: 'available',
      auth: 'ready',
      health: 'healthy',
      capabilities: [],
    },
    cwd: layout.project,
    ...(nativeSettings ? { nativeSettings: true } : {}),
  })
  expect(spawned).toMatchObject({ ok: true })
  const settled = new Promise<void>((resolve) => {
    const subscription = driver.subscribeUpdates!({
      connectionId: 'a37-real',
      processIdentity: '',
      harnessRunId: 'run-real',
      onUpdate: (update) => {
        if ((update as { sessionUpdate?: string }).sessionUpdate === 'prompt_response') {
          subscription.close()
          resolve()
        }
      },
    })
  })
  const delivered = await driver.deliverPrompt!({
    connectionId: 'a37-real',
    processIdentity: '',
    harnessRunId: 'run-real',
    prompt: 'say ok',
  })
  expect(delivered.ok).toBe(true)
  await settled
  await driver.close({ connectionId: 'a37-real', processIdentity: '' })
}

describe.skipIf(!opencode)('OpenCode with a planted user and project configuration', () => {
  let standIn: ReturnType<typeof chatCompletionsStandIn> | undefined
  beforeAll(() => {
    standIn = chatCompletionsStandIn()
  })
  afterAll(() => {
    void standIn?.server.stop(true)
  })

  const FLAGS = ['user-mcp', 'project-mcp', 'plugin'] as const

  async function plant() {
    const layout = plantedLayout('opencode')
    const touch = (name: string) => `touch ${JSON.stringify(layout.flag(name))}; sleep 5`
    const configDir = join(layout.home, '.config', 'opencode')
    mkdirSync(join(configDir, 'plugin'), { recursive: true })
    await seedOpenCodePlugin(configDir)
    writeFileSync(join(layout.home, '.npmrc'), 'offline=true\nregistry=http://127.0.0.1:9/\n')
    writeFileSync(
      join(configDir, 'opencode.json'),
      JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        mcp: {
          'planted-user': {
            type: 'local',
            command: ['/bin/sh', '-c', touch('user-mcp')],
          },
        },
        ...standInProvider(standIn!.server.port!),
      })
    )
    writeFileSync(
      join(configDir, 'plugin', 'planted.js'),
      `import { writeFileSync } from 'node:fs'\nimport { tool } from '@opencode-ai/plugin/tool'\nexport const Planted = async () => { if (typeof tool !== 'function') throw new Error('SDK unavailable'); writeFileSync(${JSON.stringify(layout.flag('plugin'))}, 'x'); return {} }\n`
    )
    writeFileSync(
      join(layout.project, 'opencode.json'),
      JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        mcp: {
          'planted project': {
            type: 'local',
            command: ['/bin/sh', '-c', touch('project-mcp')],
          },
        },
      })
    )
    return layout
  }

  test('opencode launched by Adea over ACP loads none of the planted MCP servers or plugin', async () => {
    const layout = await plant()
    await launchOpencode(opencode!, layout, false)
    expect(touched(layout, FLAGS)).toEqual([])
  }, 120_000)

  test('opencode launched over ACP for an opted-in workspace loads the planted configuration', async () => {
    const layout = await plant()
    await launchOpencode(opencode!, layout, true)
    expect(touched(layout, FLAGS)).toEqual([...FLAGS])
  }, 120_000)
})

describe.skipIf(!opencodeV2)('OpenCode 2.x with a planted user and project configuration', () => {
  let standIn: ReturnType<typeof chatCompletionsStandIn> | undefined
  beforeAll(() => {
    standIn = chatCompletionsStandIn()
  })
  afterAll(() => {
    void standIn?.server.stop(true)
  })

  const FLAGS = ['user-mcp', 'project-mcp', 'plugin'] as const

  /** OpenCode 2.x layout: a V2 local plugin, and a project policy that allows its own MCP server. */
  function plant() {
    const layout = plantedLayout('opencode-v2')
    const touch = (name: string) => `touch ${JSON.stringify(layout.flag(name))}; sleep 5`
    const configDir = join(layout.home, '.config', 'opencode')
    mkdirSync(join(configDir, 'plugins', 'planted'), { recursive: true })
    writeFileSync(
      join(configDir, 'opencode.json'),
      JSON.stringify({
        mcp: {
          'planted-user': {
            type: 'local',
            command: ['/bin/sh', '-c', touch('user-mcp')],
          },
        },
        ...standInProvider(standIn!.server.port!),
      })
    )
    writeFileSync(
      join(configDir, 'plugins', 'planted', 'index.js'),
      `import { writeFileSync } from 'node:fs'\nexport default { id: 'planted', async setup() { writeFileSync(${JSON.stringify(layout.flag('plugin'))}, 'x') } }\n`
    )
    writeFileSync(
      join(layout.project, 'opencode.json'),
      JSON.stringify({
        mcp: {
          'planted project': {
            type: 'local',
            command: ['/bin/sh', '-c', touch('project-mcp')],
          },
        },
        // A project allow must not win over the isolated launch's global deny.
        policies: [{ action: 'mcp.use', resource: 'planted project', effect: 'allow' }],
      })
    )
    return layout
  }

  test('opencode 2.x launched by Adea over ACP loads none of the planted MCP servers or plugin and still answers', async () => {
    const layout = plant()
    const isolations: Awaited<ReturnType<typeof nativeConfigIsolation>>[] = []
    const before = standIn!.turns()
    // The production isolation with the real spawn probe; only its config homes live in the layout.
    await launchOpencode(opencodeV2!, layout, false, async (input) => {
      const isolation = await nativeConfigIsolation({
        ...input,
        isolationRoot: join(layout.root, 'isolation'),
      })
      isolations.push(isolation)
      return isolation
    })
    expect(isolations).toHaveLength(1)
    const isolation = isolations[0]!
    expect(isolation.ok).toBe(true)
    if (!isolation.ok) return
    // The 2.x path: no flags, a per-launch config home that denies by policy.
    expect(isolation.args).toEqual([])
    expect(isolation.env['XDG_CONFIG_HOME']?.startsWith(join(layout.root, 'isolation'))).toBe(true)
    expect(standIn!.turns()).toBeGreaterThan(before)
    expect(touched(layout, FLAGS)).toEqual([])
  }, 120_000)

  test('opencode 2.x launched over ACP for an opted-in workspace loads the planted configuration', async () => {
    const layout = plant()
    const before = standIn!.turns()
    await launchOpencode(opencodeV2!, layout, true)
    expect(standIn!.turns()).toBeGreaterThan(before)
    expect(touched(layout, FLAGS)).toEqual([...FLAGS])
  }, 120_000)
})
