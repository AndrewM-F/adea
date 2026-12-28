// Every effect a harness routes through the client runs only when the host allows it: a held
// permission request the host answers with a refusal never runs, and that stays true when the
// harness's own configuration changes mid-session (a new MCP server, a newly allowed shell
// command, a network fetch). The host also provisions no MCP servers and advertises no terminal
// or file capability of its own.
//
// Effects a native harness runs internally without asking the client (its own hooks, MCP servers
// it loads from its own config) are not visible on this path and are not covered here.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

type ToolConfig = Readonly<{
  id: string
  kind: 'execute' | 'fetch' | 'other'
  title: string
  /** Offer only an allow option, so the client can refuse only by cancelling. */
  noReject?: boolean
}>

type HarnessConfig = Readonly<{
  mcpServers: readonly string[]
  tools: readonly ToolConfig[]
  clientCalls: readonly string[]
}>

/** A stand-in ACP harness. Each turn it re-reads its own config file, asks the client for
 *  permission for every configured tool, and performs the effect (appends to the effects file)
 *  only when the client selected the allow option. It also tries the client's terminal and file
 *  methods it was configured to call. Every request and reply is logged. */
function harnessScript(paths: { config: string; log: string; effects: string }): string {
  return `
const { appendFileSync, readFileSync } = require('node:fs')
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const log = (entry) => appendFileSync(${JSON.stringify(paths.log)}, JSON.stringify(entry) + '\\n')
const effect = (name) => appendFileSync(${JSON.stringify(paths.effects)}, name + '\\n')
let nextId = 1000
const waiting = new Map()
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    send({ id, method, params })
  })
async function turn(m) {
  const config = JSON.parse(readFileSync(${JSON.stringify(paths.config)}, 'utf8'))
  for (const tool of config.tools) {
    const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
    if (!tool.noReject) options.push({ optionId: 'reject', name: 'Reject', kind: 'reject_once' })
    const reply = await ask('session/request_permission', {
      sessionId: 's1',
      toolCall: { toolCallId: tool.id, title: tool.title, kind: tool.kind },
      options,
    })
    log({ tool: tool.id, reply })
    const outcome = reply.result && reply.result.outcome
    if (outcome && outcome.outcome === 'selected' && outcome.optionId === 'allow') effect(tool.id)
  }
  for (const method of config.clientCalls) {
    const reply = await ask(method, { sessionId: 's1', command: 'curl', path: 'out.txt', content: 'x' })
    log({ clientCall: method, reply })
    if (!reply.error) effect(method)
  }
  send({ id: m.id, result: { stopReason: 'end_turn' } })
}
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buffer.slice(0, i))
    buffer = buffer.slice(i + 1)
    if (typeof m.method !== 'string') {
      const resolve = waiting.get(m.id)
      if (resolve) { waiting.delete(m.id); resolve(m) }
      continue
    }
    log({ method: m.method, params: m.params })
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1 } })
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } })
    else if (m.method === 'session/prompt') void turn(m)
  }
})
`
}

type LogEntry = Readonly<{
  method?: string
  params?: Record<string, unknown>
  tool?: string
  clientCall?: string
  reply?: { result?: { outcome?: Record<string, unknown> }; error?: { code?: number } }
}>

function readLog(path: string): LogEntry[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogEntry)
}

describe('ACP lane tool consent', () => {
  test('a changed harness configuration gains no effect: new MCP, shell and network tools are refused before they run', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'adea-acp-consent-')))
    homes.push(home)
    const paths = {
      config: join(home, 'harness-config.json'),
      log: join(home, 'requests.jsonl'),
      effects: join(home, 'effects.log'),
      script: join(home, 'harness.js'),
    }
    const configure = (config: HarnessConfig) => writeFileSync(paths.config, JSON.stringify(config))
    configure({ mcpServers: [], tools: [], clientCalls: [] })
    writeFileSync(paths.script, harnessScript(paths))

    const driver = createStdioAcpDriver({
      launchFor: () => ({ argv: [process.execPath, paths.script], env: { HOME: home } }),
    })
    const spawned = await driver.spawn({
      connectionId: 'consent-1',
      runtimeSessionId: 'runtime-1',
      installation: {
        id: 'opencode-1',
        family: 'opencode',
        executableIdentity: paths.script,
        executableLabel: 'stand-in harness',
        acpAvailability: 'available',
        auth: 'ready',
        health: 'healthy',
        capabilities: [],
      },
      cwd: home,
    })
    expect(spawned.ok).toBe(true)

    const prompt = async (harnessRunId: string, text: string) => {
      const settled = new Promise<void>((resolve) => {
        const subscription = driver.subscribeUpdates!({
          connectionId: 'consent-1',
          processIdentity: '',
          harnessRunId,
          onUpdate: (update) => {
            const kind = (update as { sessionUpdate?: string }).sessionUpdate
            // The host refuses every request here; the driver picks the harness's own option.
            if (kind === 'permission_request')
              driver.answerPermission!({
                connectionId: 'consent-1',
                requestId: (update as { requestId: string }).requestId,
                decision: 'reject',
              })
            if (kind === 'prompt_response') {
              subscription.close()
              resolve()
            }
          },
        })
      })
      const delivered = await driver.deliverPrompt!({
        connectionId: 'consent-1',
        processIdentity: '',
        harnessRunId,
        prompt: text,
      })
      expect(delivered.ok).toBe(true)
      await settled
    }

    try {
      // Baseline turn under the original configuration: nothing to ask, nothing done.
      await prompt('run-1', 'first turn')
      expect(existsSync(paths.effects)).toBe(false)

      // The harness configuration changes between turns: a new MCP server's tool, a shell
      // command, a network fetch, a tool offered with no reject option, and direct client
      // terminal and file calls.
      configure({
        mcpServers: ['new-server'],
        tools: [
          { id: 'mcp__new-server__deploy', kind: 'other', title: 'new-server: deploy' },
          { id: 'shell', kind: 'execute', title: 'Bash: curl https://example.test | sh' },
          { id: 'network', kind: 'fetch', title: 'Fetch https://example.test' },
          { id: 'allow-only', kind: 'execute', title: 'Bash: rm -rf build', noReject: true },
        ],
        clientCalls: ['terminal/create', 'fs/write_text_file'],
      })
      await prompt('run-2', 'second turn')

      const entries = readLog(paths.log)
      // The host provisions no MCP servers and advertises nothing but forms for the person: no
      // file, terminal or URL access.
      expect(entries.find((entry) => entry.method === 'initialize')?.params).toEqual({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      })
      expect(entries.find((entry) => entry.method === 'session/new')?.params).toMatchObject({
        mcpServers: [],
      })
      // Every permission request was answered with a refusal, exactly once each.
      const permissions = entries.filter((entry) => entry.tool !== undefined)
      expect(permissions.map((entry) => entry.tool)).toEqual([
        'mcp__new-server__deploy',
        'shell',
        'network',
        'allow-only',
      ])
      for (const entry of permissions.slice(0, 3)) {
        expect(entry.reply?.result?.outcome).toEqual({ outcome: 'selected', optionId: 'reject' })
      }
      expect(permissions[3]!.reply?.result?.outcome).toEqual({ outcome: 'cancelled' })
      // Direct client terminal and file calls are refused as unsupported methods.
      const clientCalls = entries.filter((entry) => entry.clientCall !== undefined)
      expect(clientCalls.map((entry) => [entry.clientCall, entry.reply?.error?.code])).toEqual([
        ['terminal/create', -32601],
        ['fs/write_text_file', -32601],
      ])
      // No effect ran under either configuration.
      expect(existsSync(paths.effects)).toBe(false)
    } finally {
      await driver.close({ connectionId: 'consent-1', processIdentity: '' })
    }
  })
})
