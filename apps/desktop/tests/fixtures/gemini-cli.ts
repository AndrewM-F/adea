// A stand-in `gemini` executable for hermetic Gemini CLI qualification (adea#450).
//
// It answers `--version` like the real CLI and, with `--acp`, speaks ACP over stdio with the message
// shapes @google/gemini-cli 0.74.1 sends (its `initialize` answer, `session/new` with modes and
// models, `session/load`, `agent_thought_chunk` / `agent_message_chunk` / `tool_call` /
// `tool_call_update` / `usage_update` updates, `session/request_permission` before a tool, the
// prompt's stop reason, `-32000` when it is signed out, and `authenticate` with `oauth-personal`).
// What the prompt asks for picks the turn: `say hello`, `say nothing`, `run tool`, `fail auth`,
// `wait`. Every request it receives is appended to `GEMINI_FIXTURE_LOG` with its working folder and
// the Gemini environment it saw, so a test can check the cwd, the home and that no key leaked.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SCRIPT = String.raw`
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2)
const version = process.env.GEMINI_FIXTURE_VERSION
if (args[0] === '--version') { process.stdout.write(version + '\n'); process.exit(0) }
if (!args.includes('--acp')) { process.stderr.write('unknown arguments\n'); process.exit(42) }
const mode = process.env.GEMINI_FIXTURE_MODE || ''
const log = (entry) => {
  if (!process.env.GEMINI_FIXTURE_LOG) return
  appendFileSync(process.env.GEMINI_FIXTURE_LOG, JSON.stringify({
    ...entry,
    cwd: process.cwd(),
    home: process.env.GEMINI_CLI_HOME,
    apiKey: process.env.GEMINI_API_KEY !== undefined || process.env.GOOGLE_API_KEY !== undefined,
    fileStorage: process.env.GEMINI_FORCE_ENCRYPTED_FILE_STORAGE,
  }) + '\n')
}
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } })
const now = () => new Date().toISOString()
let nextId = 1000
const waiting = new Map()
const ask = (method, params) => new Promise((resolve) => {
  const id = nextId++
  waiting.set(id, resolve)
  send({ id, method, params })
})
const signedIn = () => process.env.GEMINI_FIXTURE_SIGNED_OUT !== '1'
const MODELS = {
  availableModels: [
    { modelId: 'auto-gemini-3', name: 'Auto (Gemini 3)' },
    { modelId: 'gemini-3-pro-preview', name: 'gemini-3-pro-preview' },
    { modelId: 'gemini-2.5-flash', name: 'gemini-2.5-flash' },
  ],
  currentModelId: 'auto-gemini-3',
}
const MODES = {
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'autoEdit', name: 'Auto Edit' },
    { id: 'yolo', name: 'YOLO' },
    { id: 'plan', name: 'Plan' },
  ],
  currentModeId: 'default',
}
let running = null
async function prompt(m) {
  const sessionId = m.params.sessionId
  // Like Gemini CLI, a new prompt aborts the one still running.
  if (running) { running.cancelled = true; running.finish({ stopReason: 'cancelled' }) }
  const text = (m.params.prompt.find((part) => part.type === 'text') || {}).text || ''
  if (!signedIn() || text === 'fail auth') {
    send({ id: m.id, error: { code: -32000, message: 'Authentication required.' } })
    return
  }
  const turn = { cancelled: false, finish: (result) => { if (turn.done) return; turn.done = true; running = null; send({ id: m.id, result }) } }
  running = turn
  if (text === 'say nothing') return turn.finish({ stopReason: 'end_turn' })
  if (text === 'wait') return
  update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning a reply.' } })
  if (text === 'run tool') {
    const toolCall = { toolCallId: 'run_shell_command-1', status: 'pending', title: 'npm test', content: [], locations: [], kind: 'execute' }
    update(sessionId, { sessionUpdate: 'tool_call', ...toolCall })
    const reply = await ask('session/request_permission', {
      sessionId,
      options: [
        { optionId: 'proceed_always', name: 'Allow for this session', kind: 'allow_always' },
        { optionId: 'proceed_always_and_save', name: 'Allow this command for all future sessions', kind: 'allow_always' },
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ],
      toolCall,
    })
    log({ method: 'permission_answer', outcome: reply.result && reply.result.outcome })
    if (turn.cancelled) return
    const allowed = reply.result && reply.result.outcome && reply.result.outcome.optionId === 'proceed_once'
    update(sessionId, allowed
      ? { sessionUpdate: 'tool_call_update', toolCallId: 'run_shell_command-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '1 passed' } }] }
      : { sessionUpdate: 'tool_call_update', toolCallId: 'run_shell_command-1', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'Tool execution was cancelled.' } }] })
  }
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' from Gemini.' } })
  update(sessionId, { sessionUpdate: 'usage_update', used: 1234, size: 1048576 })
  turn.finish({ stopReason: 'end_turn' })
}
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i)
    buffer = buffer.slice(i + 1)
    if (!line.trim()) continue
    const m = JSON.parse(line)
    if (typeof m.method !== 'string') {
      const resolve = waiting.get(m.id)
      if (resolve) { waiting.delete(m.id); resolve(m) }
      continue
    }
    log({ method: m.method, params: m.params })
    if (m.method === 'initialize') {
      if (mode === 'hang') continue
      send({ id: m.id, result: {
        protocolVersion: 1,
        authMethods: [
          { id: 'oauth-personal', name: 'Log in with Google', description: 'Log in with your Google account' },
          { id: 'gemini-api-key', name: 'Gemini API key', description: 'Use an API key with Gemini Developer API', _meta: { 'api-key': { provider: 'google' } } },
          { id: 'vertex-ai', name: 'Vertex AI', description: 'Use an API key with Vertex AI GenAI API' },
        ],
        agentInfo: { name: 'gemini-cli', title: 'Gemini CLI', version },
        agentCapabilities: {
          loadSession: mode !== 'noload',
          sessionCapabilities: { close: {} },
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          mcpCapabilities: { http: true, sse: true },
        },
      } })
    } else if (m.method === 'authenticate') {
      if (m.params.methodId !== 'oauth-personal' || mode === 'auth_refused') {
        send({ id: m.id, error: { code: -32000, message: 'Authentication failed.' } })
        continue
      }
      const dir = join(process.env.GEMINI_CLI_HOME || process.env.HOME, '.gemini')
      mkdirSync(dir, { recursive: true })
      const claims = Buffer.from(JSON.stringify({ sub: process.env.GEMINI_FIXTURE_SUBJECT || '1000001' })).toString('base64url')
      writeFileSync(join(dir, 'oauth_creds.json'), JSON.stringify({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', id_token: 'e30.' + claims + '.sig', token_type: 'Bearer' }))
      send({ id: m.id, result: {} })
    } else if (m.method === 'session/new') {
      if (!signedIn()) { send({ id: m.id, error: { code: -32000, message: 'Authentication required.' } }); continue }
      send({ id: m.id, result: { sessionId: process.env.GEMINI_FIXTURE_SESSION || '4f6a1c2e-0000-4000-8000-000000000450', modes: MODES, models: MODELS } })
    } else if (m.method === 'session/load') {
      update(m.params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier question' } })
      update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'earlier answer' } })
      send({ id: m.id, result: { modes: MODES, models: MODELS } })
    } else if (m.method === 'session/prompt') {
      void prompt(m)
    } else if (m.method === 'session/cancel') {
      if (running) running.finish({ stopReason: 'cancelled' })
    } else if (m.method === 'unstable_setSessionModel' || m.method === 'session/set_model') {
      send({ id: m.id, result: {} })
    } else if (m.id !== undefined) {
      send({ id: m.id, error: { code: -32601, message: 'Method not found' } })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`

/**
 * Writes `<dir>/gemini`, a stand-in Gemini CLI run by this test's own Bun, reporting `version`.
 * Returns its path.
 */
export function installGeminiFixture(dir: string, version = '0.74.1'): string {
  mkdirSync(dir, { recursive: true })
  const script = join(dir, 'gemini-fixture.cjs')
  writeFileSync(script, SCRIPT)
  const executable = join(dir, 'gemini')
  writeFileSync(
    executable,
    `#!/bin/sh\nGEMINI_FIXTURE_VERSION='${version}' exec "${process.execPath}" "${script}" "$@"\n`
  )
  chmodSync(executable, 0o755)
  return executable
}
