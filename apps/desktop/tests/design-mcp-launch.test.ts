// The Design app's MCP servers reach the harnesses Adea launches: ACP harnesses that take
// Streamable HTTP servers get them in `session/new`, any other gets none (as before), and Claude
// Code gets them as its only `--mcp-config` servers. The saved state decodes strictly, so a
// damaged file hands no launch a server.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'
import { claudeStreamArgv } from '../shell/src/dev-runtime/harness/claude-stream-driver'
import { createDesignStore } from '../shell/src/dev-runtime/design/store'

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

async function sessionNewParams(http: boolean): Promise<Record<string, unknown>> {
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
    mcpServers: [figma],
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

  test('refuses a state that does not decode', () => {
    const store = createDesignStore({ path: join(tempHome(), 'state.json') })
    expect(() =>
      store.save({ ...state, canvases: [{ ...state.canvases[0]!, url: 'file:///etc/passwd' }] })
    ).toThrow()
    expect(store.state().canvases).toEqual([])
  })
})
