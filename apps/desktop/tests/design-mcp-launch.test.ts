// Design tools' MCP servers reach the harnesses Adea launches: every ACP harness gets the stdio
// ones in `session/new` and only those that take Streamable HTTP get the HTTP ones, Claude Code
// gets them as its only `--mcp-config` servers, and terminal Claude Code and Codex get them as
// per-launch flags. The saved state decodes strictly, so a damaged file hands no launch a server.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'
import { claudeStreamArgv } from '../shell/src/dev-runtime/harness/claude-stream-driver'
import {
  codexMcpArgs,
  mergeCodexMcpOverrides,
  terminalMcpArgs,
  tomlString,
} from '../shell/src/dev-runtime/harness/mcp-servers'
import { createDesignStore } from '../shell/src/dev-runtime/design/store'
import {
  removeSessionLaunchFiles,
  writeSessionLaunchFile,
} from '../shell/src/dev-runtime/harness/launch-files'
import {
  HARNESS_TYPED_LINE_MAX_BYTES,
  harnessCommandLine,
} from '../shell/src/dev-runtime/terminal/harness-in-shell'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function tempHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'adea-design-mcp-')))
  homes.push(home)
  return home
}

const figma = { name: 'figma', url: 'https://mcp.figma.com/mcp' }
const board = {
  name: 'adea-design',
  command: '/opt/adea/bun',
  args: ['/data/tools/adea-design/0.1.0/server/stdio.mjs'],
  env: { OPENPENCIL_MCP_PORT: '41234', OPENPENCIL_MCP_ROOT: '/code/app/design' },
}

/** A stand-in ACP harness that logs `session/new` and advertises HTTP MCP when told to. */
function harnessScript(log: string, http: boolean): string {
  return `
const { appendFileSync } = require('node:fs')
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buffer.slice(0, i))
    buffer = buffer.slice(i + 1)
    if (typeof m.method !== 'string') continue
    if (m.method === 'initialize')
      send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: ${http} } } } })
    else if (m.method === 'session/new') {
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(m.params) + '\\n')
      send({ id: m.id, result: { sessionId: 's1' } })
    }
  }
})
`
}

async function sessionNewParams(
  http: boolean,
  servers: readonly (typeof figma | typeof board)[] = [figma]
): Promise<Record<string, unknown>> {
  const home = tempHome()
  const log = join(home, 'session-new.jsonl')
  const script = join(home, 'harness.js')
  writeFileSync(script, harnessScript(log, http))
  const driver = createStdioAcpDriver({
    launchFor: () => ({ argv: [process.execPath, script], env: { HOME: home } }),
  })
  const connectionId = `design-${http}`
  const spawned = await driver.spawn({
    connectionId,
    runtimeSessionId: 'runtime-1',
    installation: {
      id: 'opencode-1',
      family: 'opencode',
      executableIdentity: script,
      executableLabel: 'stand-in harness',
      acpAvailability: 'available',
      auth: 'ready',
      health: 'healthy',
      capabilities: [],
    },
    cwd: home,
    mcpServers: servers,
  })
  try {
    expect(spawned.ok).toBe(true)
    return JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0]!) as Record<string, unknown>
  } finally {
    await driver.close({ connectionId, processIdentity: '' })
  }
}

describe('Design MCP servers in harness launches', () => {
  test('an ACP harness that takes HTTP servers gets them in session/new', async () => {
    expect((await sessionNewParams(true)).mcpServers).toEqual([
      { type: 'http', name: 'figma', url: 'https://mcp.figma.com/mcp', headers: [] },
    ])
  })

  test('an ACP harness without HTTP MCP support still gets none', async () => {
    expect((await sessionNewParams(false)).mcpServers).toEqual([])
  })

  test('every ACP harness gets the stdio servers', async () => {
    const stdio = {
      name: 'adea-design',
      command: board.command,
      args: board.args,
      env: [
        { name: 'OPENPENCIL_MCP_PORT', value: '41234' },
        { name: 'OPENPENCIL_MCP_ROOT', value: '/code/app/design' },
      ],
    }
    expect((await sessionNewParams(false, [figma, board])).mcpServers).toEqual([stdio])
    expect((await sessionNewParams(true, [figma, board])).mcpServers).toEqual([
      { type: 'http', name: 'figma', url: 'https://mcp.figma.com/mcp', headers: [] },
      stdio,
    ])
  })

  test('Claude Code gets stdio servers with their command and environment', () => {
    const argv = claudeStreamArgv('claude', { mcpServers: [board] })
    const at = argv.indexOf('--mcp-config')
    expect(JSON.parse(argv[at + 1]!)).toEqual({
      mcpServers: {
        'adea-design': { type: 'stdio', command: board.command, args: board.args, env: board.env },
      },
    })
  })

  test('terminal Claude Code and Codex get them as per-launch flags; others get none', () => {
    const claude = terminalMcpArgs('claude-code', [figma, board])
    expect(claude[0]).toBe('--mcp-config')
    expect(Object.keys(JSON.parse(claude[1]!).mcpServers)).toEqual(['figma', 'adea-design'])
    expect(terminalMcpArgs('codex', [figma, board])).toEqual([
      '-c',
      'mcp_servers={figma={url="https://mcp.figma.com/mcp"},adea-design={command="/opt/adea/bun",' +
        'args=["/data/tools/adea-design/0.1.0/server/stdio.mjs"],' +
        'env={OPENPENCIL_MCP_PORT="41234",OPENPENCIL_MCP_ROOT="/code/app/design"}}}',
    ])
    for (const family of ['pi', 'opencode', 'gemini', undefined])
      expect(terminalMcpArgs(family, [figma, board])).toEqual([])
    expect(terminalMcpArgs('codex', [])).toEqual([])
  })

  test('terminal Claude Code reads its MCP document from a 0600 session file', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-mcp-file-'))
    try {
      // OpenPencil's community server: a long stdio env that inline made zsh's line cut mid-string.
      const pencil = {
        name: 'community-open-pencil',
        command: '/Applications/Adea (Dev).app/Contents/Resources/bun',
        args: ['/Users/someone/Library/Application Support/Adea (Dev)/apps/open-pencil/mcp.mjs'],
        env: Object.fromEntries(
          Array.from({ length: 12 }, (_, i) => [`OPENPENCIL_SETTING_${i}`, 'x'.repeat(60)])
        ),
      }
      const args = terminalMcpArgs('claude-code', [figma, board, pencil], (json) =>
        writeSessionLaunchFile(dataDir, 'session-1', '.mcp.json', json)
      )
      expect(args[0]).toBe('--mcp-config')
      const path = args[1]!
      expect(path.startsWith(join(dataDir, 'dev-runtime', 'harness', 'launch', 'session-1'))).toBe(
        true
      )
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')).mcpServers)).toEqual([
        'figma',
        'adea-design',
        'community-open-pencil',
      ])
      const line = harnessCommandLine({ executable: '/usr/local/bin/claude', args })
      expect(new TextEncoder().encode(line).length).toBeLessThan(HARNESS_TYPED_LINE_MAX_BYTES)
      // A session id no folder name can carry keeps the document inline.
      expect(writeSessionLaunchFile(dataDir, '../x', '.mcp.json', '{}')).toBeUndefined()
      removeSessionLaunchFiles(dataDir, 'session-1')
      expect(existsSync(path)).toBe(false)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('Codex gets one mcp_servers override; the isolation keeps a name both use', () => {
    const isolation = [
      '--disable',
      'hooks',
      '-c',
      'notify=[]',
      '-c',
      'mcp_servers={mine={enabled=false},figma={enabled=false}}',
    ]
    const merged = mergeCodexMcpOverrides([
      ...isolation,
      '-c',
      'tui.alternate_screen="always"',
      ...terminalMcpArgs('codex', [figma, { ...board, args: ['a,b', '{x}'] }]),
    ])
    expect(merged.filter((arg) => arg.startsWith('mcp_servers='))).toEqual([
      'mcp_servers={mine={enabled=false},figma={enabled=false},adea-design={command="/opt/adea/bun",' +
        'args=["a,b","{x}"],env={OPENPENCIL_MCP_PORT="41234",OPENPENCIL_MCP_ROOT="/code/app/design"}}}',
    ])
    expect(merged.slice(0, 6)).toEqual(['--disable', 'hooks', '-c', 'notify=[]', '-c', merged[5]!])
    expect(merged.slice(6)).toEqual(['-c', 'tui.alternate_screen="always"'])
    expect(mergeCodexMcpOverrides(['--model', 'x'])).toEqual(['--model', 'x'])
  })

  test('Codex overrides escape values and leave out names no TOML key carries', () => {
    expect(tomlString('C:\\bun "x"\n')).toBe('"C:\\\\bun \\"x\\"\\u000A"')
    expect(
      codexMcpArgs([
        { name: 'bad\nname', url: 'https://example.com/mcp' },
        { ...board, env: { 'BAD\u0001': 'x' } },
      ])
    ).toEqual([])
  })

  test('Claude Code gets them as its only MCP servers', () => {
    const argv = claudeStreamArgv('claude', { mcpServers: [figma] })
    expect(argv).toContain('--strict-mcp-config')
    const at = argv.indexOf('--mcp-config')
    expect(JSON.parse(argv[at + 1]!)).toEqual({
      mcpServers: { figma: { type: 'http', url: 'https://mcp.figma.com/mcp' } },
    })
    expect(claudeStreamArgv('claude', {})).not.toContain('--mcp-config')
  })
})

describe('Design store', () => {
  const state = {
    canvases: [
      { id: 'c1', provider: 'figma' as const, name: 'Kit', url: 'https://www.figma.com/design/a' },
    ],
    connections: [
      { provider: 'figma' as const, name: 'figma', mcpUrl: figma.url, agents: true },
      {
        provider: 'canva' as const,
        name: 'canva',
        mcpUrl: 'https://mcp.canva.com/mcp',
        agents: false,
      },
    ],
  }

  test('saves, reloads, and hands launches only the servers turned on', () => {
    const path = join(tempHome(), 'design', 'state.json')
    createDesignStore({ path }).save(state)
    const reloaded = createDesignStore({ path })
    expect(reloaded.state()).toEqual(state)
    expect(reloaded.mcpServers()).toEqual([figma])
  })

  test('a damaged file reads as nothing saved', () => {
    const path = join(tempHome(), 'state.json')
    writeFileSync(path, JSON.stringify({ ...state, connections: [{ name: 'x' }] }))
    expect(createDesignStore({ path }).mcpServers()).toEqual([])
    writeFileSync(path, '{')
    expect(createDesignStore({ path }).state()).toEqual({ canvases: [], connections: [] })
  })

  test('a save keeps the damaged file it replaces', () => {
    const home = tempHome()
    const path = join(home, 'state.json')
    // One connection this build cannot decode; the canvases beside it are a person's.
    const damaged = JSON.stringify({ ...state, connections: [{ name: 'x' }] })
    writeFileSync(path, damaged)
    const store = createDesignStore({ path })
    store.save({ ...state, connections: [] })
    store.save(state)
    const kept = readdirSync(home).filter((name) => name.startsWith('state.json.corrupt-'))
    expect(kept.map((name) => readFileSync(join(home, name), 'utf8'))).toEqual([damaged])
    expect(createDesignStore({ path }).state()).toEqual(state)
  })

  test('refuses a state that does not decode', () => {
    const store = createDesignStore({ path: join(tempHome(), 'state.json') })
    expect(() =>
      store.save({ ...state, canvases: [{ ...state.canvases[0]!, url: 'file:///etc/passwd' }] })
    ).toThrow()
    expect(store.state().canvases).toEqual([])
  })
})
