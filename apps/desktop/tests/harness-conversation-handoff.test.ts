// One runtime session hands its conversation between the harness's own terminal UI and Adea's
// structured chat: each run records the harness's own conversation id, and a launch naming an ended
// run (`resumeFromHarnessRunId`) reopens that conversation over either transport. The register
// runs with its process seams replaced; the stdio driver runs against a stand-in ACP harness.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'
import {
  claudeStreamArgv,
  createClaudeStreamDriver,
} from '../shell/src/dev-runtime/harness/claude-stream-driver'
import {
  assignsHarnessConversationId,
  harnessConversationArgs,
  resumesHarnessConversation,
} from '../shell/src/dev-runtime/harness/launch-options'
import { registerHarnessRuntime } from '../shell/src/dev-runtime/harness/register'
import type { MemoryPreamble } from '../shell/src/memory/preamble'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Family = 'claude-code' | 'pi' | 'opencode' | 'codex' | 'antigravity'

function fixture(
  family: Family,
  options: { acp?: boolean; memoryPreamble?: () => MemoryPreamble } = {}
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
  const terminals: Array<{ args: readonly string[]; terminalId: string }> = []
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
    isolateNativeConfig: async () => ({ ok: true, args: [], env: {} }),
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
      terminals.push({ args: request.args ?? [], terminalId })
      running.add(terminalId)
      return { ok: true, terminalId, terminalGeneration: 1 }
    },
    observeTerminalExit: (observer) => {
      exitObservers.add(observer)
      return () => exitObservers.delete(observer)
    },
    terminalAlive: (terminalId) => running.has(terminalId),
    ...(options.memoryPreamble ? { memoryPreamble: options.memoryPreamble } : {}),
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
  /** The harness quits back to its shell, whose terminal lives on. */
  const quitToShell = (run: HarnessRun) => {
    for (const observer of exitObservers)
      observer({ terminalId: run.terminalId!, generation: 1, exitCode: 0 })
  }
  return { dataDir, launch, quit, quitToShell, cancel, terminals, structured, running, execute }
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise
  } catch (error) {
    return error as { code: string; message: string }
  }
  throw new Error('expected a refusal')
}

describe('conversation flags per harness', () => {
  test('each family gets only the flags its CLI documents', () => {
    expect(harnessConversationArgs('claude-code', { kind: 'assign', id: 'abc' })).toEqual([
      '--session-id',
      'abc',
    ])
    expect(harnessConversationArgs('claude-code', { kind: 'resume', id: 'abc' })).toEqual([
      '--resume',
      'abc',
    ])
    expect(harnessConversationArgs('pi', { kind: 'assign', id: 'abc' })).toEqual([
      '--session-id',
      'abc',
    ])
    expect(harnessConversationArgs('pi', { kind: 'resume', id: 'abc' })).toEqual([
      '--session-id',
      'abc',
    ])
    expect(harnessConversationArgs('opencode', { kind: 'assign', id: 'ses_1' })).toEqual([])
    expect(harnessConversationArgs('opencode', { kind: 'resume', id: 'ses_1' })).toEqual([
      '--session',
      'ses_1',
    ])
    expect(harnessConversationArgs('codex', { kind: 'resume', id: 'abc' })).toEqual([])
    expect(assignsHarnessConversationId('opencode')).toBe(false)
    expect(resumesHarnessConversation('codex')).toBe(false)
    // Gemini CLI takes a new session's id from 0.73; earlier ones refuse the flag.
    expect(assignsHarnessConversationId('gemini', '0.73.0')).toBe(true)
    expect(assignsHarnessConversationId('gemini', '1.2.3')).toBe(true)
    expect(assignsHarnessConversationId('gemini', '0.72.9')).toBe(false)
    expect(assignsHarnessConversationId('gemini')).toBe(false)
    expect(harnessConversationArgs('gemini', { kind: 'resume', id: 'abc' })).toEqual([
      '--resume',
      'abc',
    ])
    // Antigravity names its own new conversation; `--continue` (the folder's latest) is never used.
    expect(assignsHarnessConversationId('antigravity', '1.6.1')).toBe(false)
    expect(harnessConversationArgs('antigravity', { kind: 'resume', id: 'abc' })).toEqual([
      '--conversation',
      'abc',
    ])
    // An id that could be read as a flag never reaches a CLI.
    expect(harnessConversationArgs('claude-code', { kind: 'resume', id: '--yolo' })).toEqual([])
  })

  test("Claude's stream driver assigns the id of a new conversation and resumes an earlier one", async () => {
    const seen: string[][] = []
    const driver = createClaudeStreamDriver({
      argvFor: (executable, launch) => {
        seen.push(claudeStreamArgv(executable, launch))
        return ['bash', '-c', 'read -r line']
      },
    })
    const installation = {
      id: 'claude-1',
      family: 'claude-code',
      executableIdentity: 'claude',
      executableLabel: 'claude',
      acpAvailability: 'available' as const,
      auth: 'ready' as const,
      health: 'healthy' as const,
      capabilities: [],
    }
    const fresh = await driver.spawn({
      connectionId: 'new',
      runtimeSessionId: 's',
      installation,
      cwd: process.cwd(),
    })
    const resumed = await driver.spawn({
      connectionId: 'again',
      runtimeSessionId: 's',
      installation,
      cwd: process.cwd(),
      resumeConversationId: 'earlier-id',
    })
    try {
      if (!fresh.ok || !resumed.ok) throw new Error('expected both spawns to start')
      const assigned = fresh.handshake.conversationId!
      expect(assigned).toMatch(/^[0-9a-f-]{36}$/)
      expect(seen[0]!.slice(-2)).toEqual(['--session-id', assigned])
      expect(resumed.handshake.conversationId).toBe('earlier-id')
      expect(seen[1]!.slice(-2)).toEqual(['--resume', 'earlier-id'])
    } finally {
      await driver.close({ connectionId: 'new', processIdentity: 'x' })
      await driver.close({ connectionId: 'again', processIdentity: 'x' })
    }
  })
})

/** A stand-in ACP harness that logs each method it is asked and offers what `capabilities` say. */
function acpHarness(log: string, capabilities: Record<string, unknown>): string {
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
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: m.method, params: m.params }) + '\\n')
    if (m.method === 'initialize')
      send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: ${JSON.stringify(capabilities)} } })
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'ses_new' } })
    else if (m.method === 'session/resume' || m.method === 'session/load') send({ id: m.id, result: {} })
  }
})
`
}

describe('the ACP driver reopens a conversation the way the harness offers', () => {
  const cases = [
    {
      name: 'session/resume where offered (OpenCode)',
      capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      method: 'session/resume',
    },
    {
      name: 'session/load otherwise (pi-acp)',
      capabilities: { loadSession: true },
      method: 'session/load',
    },
    { name: 'neither: the start fails', capabilities: {}, method: undefined },
  ] as const
  for (const { name, capabilities, method } of cases) {
    test(name, async () => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'adea-handoff-acp-')))
      dirs.push(home)
      const log = join(home, 'methods.jsonl')
      const script = join(home, 'harness.js')
      writeFileSync(script, acpHarness(log, capabilities))
      const driver = createStdioAcpDriver({
        launchFor: () => ({ argv: [process.execPath, script], env: { HOME: home } }),
        isolate: async () => ({ ok: true, args: [], env: {} }),
      })
      const spawn = (connectionId: string, resumeConversationId?: string) =>
        driver.spawn({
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
          ...(resumeConversationId !== undefined ? { resumeConversationId } : {}),
        })
      const fresh = await spawn('c-new')
      const reopened = await spawn('c-again', 'ses_earlier')
      try {
        // A new conversation's id is the one the harness's `session/new` named.
        expect(fresh.ok && fresh.handshake.conversationId).toBe('ses_new')
        const methods = readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
        if (method === undefined) {
          expect(reopened.ok).toBe(false)
          expect(!reopened.ok && reopened.message).toContain('cannot reopen')
          expect(methods.filter((entry) => entry.method.startsWith('session/'))).toHaveLength(1)
        } else {
          expect(reopened.ok && reopened.handshake.conversationId).toBe('ses_earlier')
          const asked = methods.find((entry) => entry.method === method)
          expect(asked?.params).toMatchObject({ sessionId: 'ses_earlier', cwd: home })
        }
      } finally {
        await driver.close({ connectionId: 'c-new', processIdentity: '' })
        await driver.close({ connectionId: 'c-again', processIdentity: '' })
      }
    })
  }
})

describe('a launch reopens an earlier run of the session', () => {
  test('Claude Code: terminal, then chat, then terminal again, all one conversation', async () => {
    const rig = fixture('claude-code')
    const inTerminal = await rig.launch({ attachTerminal: true })
    const conversation = inTerminal.nativeConversationId!
    expect(conversation).toMatch(/^[0-9a-f-]{36}$/)
    expect(rig.terminals[0]!.args).toEqual(['--session-id', conversation])

    // While the terminal still runs the harness, nothing else may open its conversation.
    expect((await refusal(rig.launch({ resumeFromHarnessRunId: inTerminal.id }))).code).toBe(
      'invalid_state'
    )
    rig.quit(inTerminal)

    const inChat = await rig.launch({ resumeFromHarnessRunId: inTerminal.id })
    expect(rig.structured).toEqual([
      { connectionId: rig.structured[0]!.connectionId, resumeConversationId: conversation },
    ])
    expect(inChat).toMatchObject({
      nativeConversationId: conversation,
      resumedFrom: inTerminal.id,
    })
    expect(inChat.terminalId).toBeUndefined()

    // Ending the chat run closes its connection; the terminal reopens the same conversation.
    await rig.cancel(inChat)
    const back = await rig.launch({ attachTerminal: true, resumeFromHarnessRunId: inChat.id })
    expect(rig.terminals[1]!.args).toEqual(['--resume', conversation])
    expect(back).toMatchObject({ nativeConversationId: conversation, resumedFrom: inChat.id })
  })

  test('a harness whose terminal takes no model still starts there when a launch names one', async () => {
    for (const family of ['antigravity', 'goose', 'hermes', 'kiro']) {
      const rig = fixture(family)
      await rig.launch({ attachTerminal: true, modelId: 'a-model' })
      expect([family, rig.terminals.length]).toEqual([family, 1])
      expect(JSON.stringify(rig.terminals)).not.toContain('a-model')
    }
  })

  // Waking a sleeping session, Start again and Continue in CLI only open the conversation: the
  // notes sent as a prompt made the agent run a turn nobody asked for, on every reopen.
  test('workspace memory opens a new conversation and is not sent again to a reopened one', async () => {
    const text = 'Workspace memory:\n- use bun'
    const rig = fixture('claude-code', {
      memoryPreamble: () => ({ text, bytes: text.length, includedEntries: 1 }),
    })
    const first = await rig.launch({ attachTerminal: true })
    const conversation = first.nativeConversationId!
    expect(rig.terminals[0]!.args).toContain(text)
    rig.quit(first)
    const second = await rig.launch({ attachTerminal: true, resumeFromHarnessRunId: first.id })
    expect(rig.terminals[1]!.args).toEqual(['--resume', conversation])
    rig.quit(second)
    // What the person types on reopening is still delivered, alone.
    await rig.launch({
      attachTerminal: true,
      resumeFromHarnessRunId: second.id,
      initialPrompt: 'carry on',
    })
    expect(rig.terminals[2]!.args).toContain('carry on')
    expect(rig.terminals[2]!.args.join(' ')).not.toContain(text)
  })

  test('Pi in a terminal reopens its conversation with the same --session-id', async () => {
    const rig = fixture('pi', { acp: false })
    const first = await rig.launch({ attachTerminal: true })
    rig.quit(first)
    const second = await rig.launch({ attachTerminal: true, resumeFromHarnessRunId: first.id })
    expect(rig.terminals[1]!.args).toEqual(['--session-id', first.nativeConversationId!])
    expect(second.resumedFrom).toBe(first.id)
    // Without pi-acp there is no chat to hand the conversation to.
    rig.quit(second)
    const refused = await refusal(rig.launch({ resumeFromHarnessRunId: second.id }))
    expect(refused.code).toBe('capability_unavailable')
  })

  test('OpenCode: a chat conversation opens in its terminal; a terminal run records none', async () => {
    const rig = fixture('opencode')
    const inChat = await rig.launch()
    expect(inChat.nativeConversationId).toBe('opencode-structured-1')
    await rig.cancel(inChat)
    const inTerminal = await rig.launch({ attachTerminal: true, resumeFromHarnessRunId: inChat.id })
    expect(rig.terminals[0]!.args).toEqual(['--session', 'opencode-structured-1'])
    rig.quit(inTerminal)
    // A fresh OpenCode terminal cannot be told its session id, so it has none to hand over.
    const fresh = await rig.launch({ attachTerminal: true })
    expect(fresh.nativeConversationId).toBeUndefined()
    expect(rig.terminals[1]!.args).toEqual([])
    rig.quit(fresh)
    const refused = await refusal(rig.launch({ resumeFromHarnessRunId: fresh.id }))
    expect(refused.code).toBe('capability_unavailable')
    expect(refused.message).toContain('did not record its conversation')
  })

  test('Codex cannot hand its conversation over', async () => {
    const rig = fixture('codex')
    const first = await rig.launch({ attachTerminal: true })
    expect(first.nativeConversationId).toBeUndefined()
    rig.quit(first)
    const refused = await refusal(
      rig.launch({ attachTerminal: true, resumeFromHarnessRunId: first.id })
    )
    expect(refused).toMatchObject({ code: 'capability_unavailable' })
    expect(refused.message).toContain('cannot reopen an earlier conversation')
  })

  test('a harness that quit back to its shell frees its conversation; one still running does not', async () => {
    const rig = fixture('claude-code')
    const first = await rig.launch({ attachTerminal: true })
    // Cancelled, but its process was never seen to end.
    await rig.cancel(first)
    const refused = await refusal(
      rig.launch({ attachTerminal: true, resumeFromHarnessRunId: first.id })
    )
    expect(refused).toMatchObject({ code: 'invalid_state' })
    rig.quitToShell(first)
    expect(rig.running.has(first.terminalId!)).toBe(true)
    await rig.launch({ attachTerminal: true, resumeFromHarnessRunId: first.id })
    expect(rig.terminals[1]!.args).toEqual(['--resume', first.nativeConversationId!])
  })

  describe('Antigravity (adea#450)', () => {
    const ID = '0f3b7c52-9d1e-4a6b-8c21-5e7f90ab12cd'
    const home = process.env['HOME']
    afterEach(() => {
      if (home === undefined) delete process.env['HOME']
      else process.env['HOME'] = home
    })
    const antigravity = () => {
      const rig = fixture('antigravity')
      process.env['HOME'] = rig.dataDir
      /** agy in terminal `index` reports its state through the status command it was given. */
      const report = (index: number, conversation: string, cwd = rig.dataDir) => {
        const args = rig.terminals[index]!.args
        const settings = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1]!, 'utf8'))
        spawnSync('sh', ['-c', settings.statusLine.command], {
          input: JSON.stringify({ cwd, conversation_id: conversation }),
        })
      }
      return { ...rig, report }
    }

    test('the conversation its own terminal reported reopens with --conversation, never another', async () => {
      const rig = antigravity()
      const first = await rig.launch({ attachTerminal: true })
      const second = await rig.launch({ attachTerminal: true, alongside: true })
      expect(first.nativeConversationId).toBeUndefined()
      rig.report(0, ID)
      rig.report(1, '7a1c2d3e-4f50-4617-8899-aabbccddeeff')
      rig.quitToShell(first)
      rig.quit(second)
      const back = await rig.launch({ attachTerminal: true, resumeFromHarnessRunId: first.id })
      expect(rig.terminals[2]!.args.slice(-2)).toEqual(['--conversation', ID])
      expect(back).toMatchObject({ nativeConversationId: ID, resumedFrom: first.id })
      // Another account never opens it.
      rig.quit(back)
      const refused = await refusal(
        rig.launch({
          attachTerminal: true,
          resumeFromHarnessRunId: back.id,
          providerProfileId: randomUUID(),
        })
      )
      expect(refused.code).toBe('invalid_state')
    })

    test('without a report of its own folder nothing is resumed, on either control', async () => {
      const rig = antigravity()
      const run = await rig.launch({ attachTerminal: true })
      rig.report(0, ID, '/another/project')
      rig.quit(run)
      const refused = await refusal(
        rig.launch({ attachTerminal: true, resumeFromHarnessRunId: run.id })
      )
      expect(refused.code).toBe('capability_unavailable')
      expect(refused.message).toContain('did not record its conversation')
      const again = await refusal(
        rig.execute('dev.session.resumeHarness', { harnessRunId: run.id })
      )
      expect(again.code).toBe('capability_unavailable')
      expect(rig.terminals).toHaveLength(1)
    })
  })

  test('an unknown run, or a run still active, is refused before anything starts', async () => {
    const rig = fixture('claude-code')
    expect((await refusal(rig.launch({ resumeFromHarnessRunId: randomUUID() }))).code).toBe(
      'not_found'
    )
    const live = await rig.launch()
    const refused = await refusal(
      rig.launch({ attachTerminal: true, resumeFromHarnessRunId: live.id })
    )
    expect(refused.code).toBe('invalid_state')
    expect(rig.terminals).toHaveLength(0)
    expect(rig.structured).toHaveLength(1)
  })
})
