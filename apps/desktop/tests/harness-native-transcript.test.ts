// Chat UI over a harness running in its terminal: the host follows the harness's own session log
// for the run (native-transcript.ts) and records it as the run's transcript, so chat draws the
// session the TUI runs without a second process. The register runs with its process seams
// replaced; the "harness" is this test writing the log the way Claude Code and Pi write theirs.
import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  DevCommand,
  DevOperation,
  HarnessRun,
  RuntimeEvent,
  RuntimeSession,
  Scope,
} from '../../../packages/types/src/dev-runtime'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import {
  claudeProjectFolder,
  piSessionFolder,
} from '../shell/src/dev-runtime/harness/native-transcript'
import { registerHarnessRuntime } from '../shell/src/dev-runtime/harness/register'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Family = 'claude-code' | 'pi' | 'opencode' | 'codex' | 'gemini'

function fixture(
  family: Family,
  options: {
    acp?: boolean
    env?: Record<string, string>
    version?: string
    /** A Sandbox session's guest, as the sandbox provider names it. */
    sandbox?: Readonly<{ guestPath: string; claudeHome?: string }> | null
    /**
     * The app restarted: the same data folder, session and installation as an earlier fixture,
     * whose terminals outlived it in Core (`terminalCensus`).
     */
    restartOf?: Readonly<{
      dataDir: string
      scope: Scope
      session: () => RuntimeSession
      installationId: string
      running: ReadonlySet<string>
    }>
  } = {}
) {
  const earlier = options.restartOf
  const dataDir = earlier?.dataDir ?? mkdtempSync(join(tmpdir(), 'adea-native-log-'))
  if (!earlier) dirs.push(dataDir)
  const scope: Scope = earlier?.scope ?? {
    accountId: randomUUID(),
    workspaceId: randomUUID(),
    runtimeNodeId: randomUUID(),
  }
  let session: RuntimeSession = earlier?.session() ?? {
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
  const installationId = earlier?.installationId ?? randomUUID()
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
            version: options.version ?? '1',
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
    env?: Readonly<Record<string, string>>
    terminalId: string
  }> = []
  const structured: Array<{ connectionId: string; resumeConversationId?: string }> = []
  const exitObservers = new Set<
    (notice: { terminalId: string; generation: number; exitCode: number | null }) => void
  >()
  const running = new Set<string>(earlier?.running ?? [])
  const providers = new Map<DevOperation, (command: DevCommand) => unknown>()
  const nativeItems: Array<{
    runtimeSessionId: string
    harnessRunId: string
    worktreeRoot: string
    item: { kind: string }
  }> = []
  const registration = registerHarnessRuntime({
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
    ...(options.sandbox !== undefined ? { sandboxHarnessView: () => options.sandbox } : {}),
    designMcpServers: () =>
      [{ name: 'design', command: '/host/only/design-mcp', args: [], env: {} }] as never,
    onNativeTranscriptItem: (event) => nativeItems.push(event),
    isolateNativeConfig: async () => ({ ok: true, args: [], env: options.env ?? {} }),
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
        ...(request.env ? { env: request.env } : {}),
        terminalId,
      })
      running.add(terminalId)
      return { ok: true, terminalId, terminalGeneration: 1 }
    },
    observeTerminalExit: (observer) => {
      exitObservers.add(observer)
      return () => exitObservers.delete(observer)
    },
    terminalAlive: (terminalId) => running.has(terminalId),
    ...(earlier
      ? {
          terminalCensus: async () =>
            [...running].map((terminalId) => ({ terminalId, generation: 1 })),
        }
      : {}),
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
  const history = async (): Promise<RuntimeEvent[]> => {
    const page = (await providers.get('dev.session.history')!({
      schemaVersion: 1,
      operation: 'dev.session.history',
      requestId: randomUUID(),
      nonce: 'fixture',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope,
      capabilities: [],
      resource: { kind: 'runtime_session', id: session.id, generation: session.generation },
      body: { runtimeSessionId: session.id, expectedGeneration: session.generation, limit: 500 },
    } as DevCommand)) as { items: RuntimeEvent[] }
    return page.items
  }
  const runs = async (): Promise<readonly HarnessRun[]> => {
    const page = await providers.get('dev.harness.runs')!({
      schemaVersion: 1,
      operation: 'dev.harness.runs',
      requestId: randomUUID(),
      nonce: 'fixture',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope,
      capabilities: [],
      body: { runtimeSessionId: session.id, limit: 20 },
    } as DevCommand)
    return (page as { items: readonly HarnessRun[] }).items
  }
  return {
    launch,
    runs,
    quit,
    cancel,
    terminals,
    structured,
    running,
    execute,
    history,
    dataDir,
    nativeItems,
    scope,
    installationId,
    session: () => session,
    sessionId: () => session.id,
    turnStopped: registration.turnStopped,
  }
}

const until = async (check: () => Promise<boolean>, ms = 3_000) => {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(20)
  }
}
const line = (entry: unknown) => `${JSON.stringify(entry)}\n`
const kinds = (events: readonly RuntimeEvent[], runId: string) =>
  events.filter((event) => event.harnessRunId === runId).map((event) => event.kind)
/** One Pi turn: the person's message and a reply, as Pi writes them. */
const piTurn = (
  turn: number,
  text = `prompt ${turn}`,
  model: Readonly<{ provider: string; model: string }> = {
    provider: 'anthropic',
    model: 'claude-opus-5-5',
  }
) =>
  line({ type: 'message', id: `u${turn}`, message: { role: 'user', content: text } }) +
  line({
    type: 'message',
    id: `a${turn}`,
    message: {
      role: 'assistant',
      ...model,
      content: [{ type: 'text', text: `reply ${turn}` }],
      stopReason: 'stop',
    },
  })
/** The person's messages recorded from the harness's log, oldest first. */
const prompts = (events: readonly RuntimeEvent[]) =>
  events
    .filter((event) => event.kind === 'turn.user_input' && event.source === 'native')
    .map((event) => (event.payload as { text?: string }).text)

describe("a terminal run's transcript comes from the harness's own log", () => {
  test('Claude Code: the TUI session shows in chat as it happens, from one process', async () => {
    const config = mkdtempSync(join(tmpdir(), 'adea-claude-config-'))
    dirs.push(config)
    const harness = fixture('claude-code', { env: { CLAUDE_CONFIG_DIR: config } })
    const run = await harness.launch({ attachTerminal: true })
    expect(run.nativeConversationId).toBeDefined()
    // One process: the TUI in its terminal, no structured connection beside it.
    expect(harness.terminals).toHaveLength(1)
    expect(harness.structured).toHaveLength(0)
    const folder = join(config, 'projects', claudeProjectFolder(harness.dataDir))
    mkdirSync(folder, { recursive: true })
    const log = join(folder, `${run.nativeConversationId}.jsonl`)
    writeFileSync(
      log,
      line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'run echo hi' } })
    )
    await until(async () => kinds(await harness.history(), run.id).includes('turn.user_input'))
    let events = await harness.history()
    const reference = events.find((event) => event.kind === 'terminal.transcript_reference')
    expect(reference?.payload).toEqual({
      harnessRunId: run.id,
      terminalId: run.terminalId,
      format: 'claude-code-jsonl',
    })
    // The path is never recorded.
    expect(JSON.stringify(reference)).not.toContain(config)
    const user = events.find(
      (event) => event.kind === 'turn.user_input' && event.source === 'native'
    )
    expect(user?.payload).toMatchObject({ text: 'run echo hi', transport: 'native_log' })

    appendFileSync(
      log,
      line({
        type: 'assistant',
        effort: 'high',
        message: {
          id: 'msg_1',
          model: 'claude-opus-5-5',
          content: [{ type: 'thinking', thinking: 'Run it in the shell.', signature: 's' }],
          stop_reason: null,
        },
      }) +
        line({
          type: 'assistant',
          effort: 'high',
          message: {
            id: 'msg_1',
            model: 'claude-opus-5-5',
            content: [
              { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi' } },
            ],
            stop_reason: 'tool_use',
          },
        }) +
        line({
          type: 'user',
          uuid: 'u2',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'hi' }],
          },
        }) +
        line({
          type: 'assistant',
          message: {
            id: 'msg_2',
            content: [{ type: 'text', text: 'It printed hi.' }],
            stop_reason: 'end_turn',
          },
        })
    )
    await until(async () => kinds(await harness.history(), run.id).includes('turn.result'))
    events = await harness.history()
    const native = events.filter((event) => event.source === 'native').map((event) => event.kind)
    expect(native).toEqual([
      'turn.user_input',
      'turn.reasoning_summary',
      'tool.started',
      'tool.completed',
      'turn.assistant_delta',
      'turn.assistant_message',
      'turn.result',
    ])
    const reply = events.find((event) => event.kind === 'turn.assistant_message')
    expect(reply?.payload).toMatchObject({ messageId: 'msg_2', text: 'It printed hi.' })
    // The thought the TUI showed, and the model and level the session runs on.
    const thought = events.find((event) => event.kind === 'turn.reasoning_summary')
    expect(thought?.payload).toMatchObject({
      text: 'Run it in the shell.',
      status: 'completed',
      summaryId: 'msg_1.0',
    })
    const settings = events.filter((event) => event.kind === 'run.settings_observed')
    expect(settings.map((event) => event.payload)).toEqual([
      { harnessRunId: run.id, modelId: 'claude-opus-5-5', effort: 'high' },
    ])
    // The harness keeps running: nothing ended it.
    expect(kinds(events, run.id)).not.toContain('run.completed')
    harness.quit(run)
  })

  test("Sandbox: Claude Code in the guest is followed through the shared ~/.claude, by the guest's folder", async () => {
    const claudeHome = mkdtempSync(join(tmpdir(), 'adea-sandbox-claude-'))
    dirs.push(claudeHome)
    const guestPath = '/home/agent/workspace/project'
    const harness = fixture('claude-code', { sandbox: { guestPath, claudeHome } })
    const run = await harness.launch({ attachTerminal: true })
    // The host's design MCP servers are programs a sandbox does not have.
    expect(harness.terminals[0]!.args).not.toContain('--mcp-config')
    expect(harness.terminals[0]!.args).toContain('--session-id')
    const folder = join(claudeHome, 'projects', claudeProjectFolder(guestPath))
    mkdirSync(folder, { recursive: true })
    writeFileSync(
      join(folder, `${run.nativeConversationId}.jsonl`),
      line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello from the guest' } })
    )
    await until(async () => kinds(await harness.history(), run.id).includes('turn.user_input'))
    const events = await harness.history()
    expect(events.find((event) => event.kind === 'terminal.transcript_reference')).toBeDefined()
    expect(harness.nativeItems[0]?.worktreeRoot).toBe(guestPath)
    harness.quit(run)
  })

  test('Sandbox: without the shared folder, or before the guest is known, chat reads the screen', async () => {
    for (const sandbox of [{ guestPath: '/home/agent/workspace/project' }, null]) {
      const harness = fixture('claude-code', { sandbox })
      const run = await harness.launch({ attachTerminal: true })
      await Bun.sleep(150)
      expect(kinds(await harness.history(), run.id)).not.toContain('terminal.transcript_reference')
      harness.quit(run)
    }
  })

  test('outside a sandbox the design MCP servers still reach the harness', async () => {
    const harness = fixture('claude-code')
    const run = await harness.launch({ attachTerminal: true })
    expect(harness.terminals[0]!.args).toContain('--mcp-config')
    harness.quit(run)
  })

  test('Pi: found by its id in the folder Pi names after the worktree', async () => {
    const agent = mkdtempSync(join(tmpdir(), 'adea-pi-agent-'))
    dirs.push(agent)
    const harness = fixture('pi', { env: { PI_CODING_AGENT_DIR: agent } })
    const run = await harness.launch({ attachTerminal: true })
    const folder = join(agent, 'sessions', piSessionFolder(harness.dataDir))
    mkdirSync(folder, { recursive: true })
    writeFileSync(
      join(folder, `2026-12-10T00-00-00-000Z_${run.nativeConversationId}.jsonl`),
      line({ type: 'session', id: run.nativeConversationId, cwd: harness.dataDir }) +
        line({ type: 'message', id: 'e1', message: { role: 'user', content: 'hello' } }) +
        line({
          type: 'message',
          id: 'e2',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Hi.' }],
            stopReason: 'stop',
          },
        })
    )
    await until(async () => kinds(await harness.history(), run.id).includes('turn.result'))
    const events = (await harness.history()).filter((event) => event.source === 'native')
    expect(events.map((event) => event.kind)).toEqual([
      'turn.user_input',
      'turn.assistant_delta',
      'turn.assistant_message',
      'turn.result',
    ])
    // Each item also reaches the host's hook (GitButler turns from a TUI prompt, #344 Q06).
    expect(
      harness.nativeItems.map((event) => [
        event.runtimeSessionId,
        event.harnessRunId,
        event.worktreeRoot,
        event.item.kind,
      ])
    ).toEqual([
      [harness.sessionId(), run.id, harness.dataDir, 'user'],
      [harness.sessionId(), run.id, harness.dataDir, 'update'],
      [harness.sessionId(), run.id, harness.dataDir, 'update'],
    ])
    harness.quit(run)
  })

  test('Pi: a stopped turn is told from a finished one, while it waits and after it exits with 0 (adea#499)', async () => {
    const agent = mkdtempSync(join(tmpdir(), 'adea-pi-agent-'))
    dirs.push(agent)
    const harness = fixture('pi', { env: { PI_CODING_AGENT_DIR: agent } })
    const run = await harness.launch({ attachTerminal: true })
    const folder = join(agent, 'sessions', piSessionFolder(harness.dataDir))
    mkdirSync(folder, { recursive: true })
    const file = join(folder, `2026-12-10T00-00-00-000Z_${run.nativeConversationId}.jsonl`)
    // Pi writes no text for a turn stopped while a tool ran.
    const stoppedTurn = (turn: number) =>
      line({ type: 'message', id: `u${turn}`, message: { role: 'user', content: 'go' } }) +
      line({
        type: 'message',
        id: `a${turn}`,
        message: { role: 'assistant', content: [], stopReason: 'aborted' },
      })
    writeFileSync(
      file,
      line({ type: 'session', id: run.nativeConversationId, cwd: harness.dataDir }) + stoppedTurn(1)
    )
    await until(async () => harness.turnStopped(run.id))
    appendFileSync(file, piTurn(2))
    await until(async () => !harness.turnStopped(run.id))
    await until(async () => kinds(await harness.history(), run.id).includes('turn.result'))
    expect(harness.turnStopped(run.id)).toBe(false)
    // The last lines are written as Pi exits: the read that follows the exit still counts.
    appendFileSync(file, stoppedTurn(3))
    harness.quit(run)
    await until(async () => harness.turnStopped(run.id))
  })

  test('Gemini CLI: the host names the session, and its session file is followed', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-gemini-home-'))
    dirs.push(home)
    const harness = fixture('gemini', { version: '0.73.0', env: { GEMINI_CLI_HOME: home } })
    const run = await harness.launch({ attachTerminal: true })
    const id = run.nativeConversationId as string
    expect(id).toBeDefined()
    expect(harness.terminals[0]?.args).toEqual(expect.arrayContaining(['--session-id', id]))
    const chats = join(home, '.gemini', 'tmp', 'project', 'chats')
    mkdirSync(chats, { recursive: true })
    writeFileSync(
      join(chats, `session-2026-12-10T00-00-${id.slice(0, 8)}.jsonl`),
      line({ sessionId: id }) +
        line({ id: 'g1', type: 'user', content: [{ text: 'hello' }] }) +
        line({ id: 'g2', type: 'gemini', content: 'Hi.' })
    )
    await until(async () => kinds(await harness.history(), run.id).includes('turn.result'), 6_000)
    const events = await harness.history()
    expect(
      events.find((event) => event.kind === 'terminal.transcript_reference')?.payload
    ).toMatchObject({ format: 'gemini-jsonl' })
    expect(events.filter((event) => event.source === 'native').map((event) => event.kind)).toEqual([
      'turn.user_input',
      'turn.assistant_delta',
      'turn.assistant_message',
      'turn.result',
    ])
    harness.quit(run)
  })

  test('older Gemini CLIs refuse --session-id: none is passed, the screen is read', async () => {
    const harness = fixture('gemini', { version: '0.40.0' })
    const run = await harness.launch({ attachTerminal: true })
    expect(run.nativeConversationId).toBeUndefined()
    expect(harness.terminals[0]?.args).not.toContain('--session-id')
    harness.quit(run)
  })

  test('OpenCode: the TUI serves on a host-named port behind a host-made password', async () => {
    const harness = fixture('opencode', { version: '1.19.6' })
    const run = await harness.launch({ attachTerminal: true })
    const args = harness.terminals[0]!.args
    const port = Number(args[args.indexOf('--port') + 1])
    expect(port).toBeGreaterThan(0)
    const password = harness.terminals[0]!.env?.['OPENCODE_SERVER_PASSWORD'] as string
    expect(password.length).toBeGreaterThanOrEqual(24)
    const encoder = new TextEncoder()
    const server = Bun.serve({
      port,
      hostname: '127.0.0.1',
      fetch(request) {
        if (request.headers.get('authorization') !== `Basic ${btoa(`opencode:${password}`)}`)
          return new Response('', { status: 401 })
        const path = new URL(request.url).pathname
        if (path === '/event')
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) =>
                controller.enqueue(encoder.encode('data: {"type":"server.connected"}\n\n')),
            }),
            { headers: { 'content-type': 'text/event-stream' } }
          )
        if (path === '/session')
          return Response.json([
            { id: 'ses_1', directory: harness.dataDir, time: { created: Date.now() } },
          ])
        if (path === '/session/ses_1/message')
          return Response.json([
            {
              info: { id: 'm1', role: 'user', sessionID: 'ses_1' },
              parts: [{ id: 'p1', messageID: 'm1', type: 'text', text: 'hello' }],
            },
            {
              info: {
                id: 'm2',
                role: 'assistant',
                sessionID: 'ses_1',
                finish: 'stop',
                time: { completed: 1 },
              },
              parts: [{ id: 'p2', messageID: 'm2', type: 'text', text: 'Hi.', time: { end: 1 } }],
            },
          ])
        return new Response('', { status: 404 })
      },
    })
    try {
      await until(async () => kinds(await harness.history(), run.id).includes('turn.result'), 8_000)
      const events = await harness.history()
      const reference = events.find((event) => event.kind === 'terminal.transcript_reference')
      expect(reference?.payload).toMatchObject({ format: 'opencode-server' })
      // The password is never recorded.
      expect(JSON.stringify(events)).not.toContain(password)
      expect(
        events.filter((event) => event.source === 'native').map((event) => event.kind)
      ).toEqual([
        'turn.user_input',
        'turn.assistant_delta',
        'turn.assistant_message',
        'turn.result',
      ])
    } finally {
      harness.quit(run)
      server.stop(true)
    }
  })

  test.each(['quits', 'is lost'] as const)(
    'OpenCode asks for a permission: it is answerable from outside its terminal, until OpenCode %s',
    async (end) => {
      const harness = fixture('opencode', { version: '1.19.6' })
      const run = await harness.launch({ attachTerminal: true })
      const args = harness.terminals[0]!.args
      const encoder = new TextEncoder()
      const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
      const send = (type: string, properties: unknown) => {
        for (const stream of streams)
          stream.enqueue(encoder.encode(`data: ${JSON.stringify({ type, properties })}\n\n`))
      }
      const asked = (id: string, command: string) => ({
        id,
        sessionID: 'ses_1',
        permission: 'bash',
        patterns: [command],
        metadata: { command },
        always: [],
      })
      // Asked before the host's stream opened, so it is read from the server.
      let held = [asked('per_1', 'npm test')]
      const replies: string[] = []
      const server = Bun.serve({
        port: Number(args[args.indexOf('--port') + 1]),
        hostname: '127.0.0.1',
        async fetch(request) {
          const path = new URL(request.url).pathname
          if (path === '/event')
            return new Response(
              new ReadableStream<Uint8Array>({
                start: (controller) => {
                  streams.add(controller)
                  controller.enqueue(encoder.encode('data: {"type":"server.connected"}\n\n'))
                },
              }),
              { headers: { 'content-type': 'text/event-stream' } }
            )
          if (path === '/permission') return Response.json(held)
          const answered = /^\/permission\/(\w+)\/reply$/.exec(path)?.[1]
          if (answered && request.method === 'POST') {
            const { reply } = (await request.json()) as { reply: string }
            replies.push(`${answered}:${reply}`)
            // A busy server refuses the first try.
            if (replies.length === 1) return new Response('', { status: 503 })
            held = held.filter((entry) => entry.id !== answered)
            send('permission.replied', { sessionID: 'ses_1', requestID: answered, reply })
            return Response.json(true)
          }
          return Response.json([])
        },
      })
      const current = async () => (await harness.runs()).find((entry) => entry.id === run.id)!
      const answer = async (decision: 'approved' | 'denied') => {
        const [pending] = (await current()).pendingApprovals!
        await harness.execute('dev.session.answerHarnessApproval', {
          harnessRunId: run.id,
          approvalRequestId: pending!.requestId,
          effectDigest: pending!.effectDigest,
          decision,
        })
      }
      try {
        await until(async () => (await current()).state === 'awaiting_approval', 8_000)
        expect((await current()).pendingApprovals?.map((entry) => entry.prompt)).toEqual([
          'Run npm test',
        ])
        await answer('approved')
        expect((await current()).state).toBe('working')
        await until(async () => replies.length === 2, 5_000)
        expect(replies).toEqual(['per_1:once', 'per_1:once'])

        // Answered in the terminal: nothing waits here any more, and the harness is told nothing.
        send('permission.asked', asked('per_2', 'npm run build'))
        await until(async () => (await current()).state === 'awaiting_approval')
        send('permission.replied', { sessionID: 'ses_1', requestID: 'per_2', reply: 'once' })
        await until(async () => (await current()).state === 'working')
        expect(replies).toHaveLength(2)

        send('permission.asked', asked('per_3', 'rm -rf build'))
        await until(async () => (await current()).state === 'awaiting_approval')
        await answer('denied')
        await until(async () => replies.length === 3)
        expect(replies.at(-1)).toBe('per_3:reject')
        expect(
          (await harness.history())
            .map((event) => event.kind)
            .filter((kind) => kind.startsWith('approval.'))
        ).toEqual([
          'approval.requested',
          'approval.resolved',
          'approval.requested',
          'approval.expired',
          'approval.requested',
          'approval.resolved',
        ])

        // It ends while a request waits: nothing is left to answer.
        send('permission.asked', asked('per_4', 'npm publish'))
        await until(async () => (await current()).state === 'awaiting_approval')
        const last = async (of: Pick<typeof harness, 'history'>) =>
          (await of.history()).filter((event) => event.kind.startsWith('approval.')).at(-1)?.kind
        if (end === 'quits') {
          harness.quit(run)
          await until(async () => (await last(harness)) === 'approval.expired')
          expect((await current()).pendingApprovals ?? []).toEqual([])
        } else {
          const restarted = fixture('opencode', {
            acp: false,
            restartOf: { ...harness, running: new Set() },
          })
          await until(async () => (await last(restarted)) === 'approval.expired')
        }
      } finally {
        harness.quit(run)
        server.stop(true)
      }
    },
    20_000
  )

  test('OpenCode asks the person something: it is answerable from outside its terminal too', async () => {
    const harness = fixture('opencode', { version: '1.19.6' })
    const run = await harness.launch({ attachTerminal: true })
    const args = harness.terminals[0]!.args
    const encoder = new TextEncoder()
    const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
    const send = (type: string, properties: unknown) => {
      for (const stream of streams)
        stream.enqueue(encoder.encode(`data: ${JSON.stringify({ type, properties })}\n\n`))
    }
    const asked = (id: string, question: string) => ({
      id,
      sessionID: 'ses_1',
      questions: [
        {
          question,
          header: 'Database',
          options: [
            { label: 'Postgres', description: 'A server' },
            { label: 'SQLite', description: 'A file' },
          ],
        },
      ],
    })
    // Asked before the host's stream opened, so it is read from the server.
    let held = [asked('que_1', 'Which database?')]
    const replies: unknown[] = []
    const server = Bun.serve({
      port: Number(args[args.indexOf('--port') + 1]),
      hostname: '127.0.0.1',
      async fetch(request) {
        const path = new URL(request.url).pathname
        if (path === '/event')
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                streams.add(controller)
                controller.enqueue(encoder.encode('data: {"type":"server.connected"}\n\n'))
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } }
          )
        if (path === '/question') return Response.json(held)
        const answered = /^\/question\/(\w+)\/reply$/.exec(path)?.[1]
        if (answered && request.method === 'POST') {
          const reply = (await request.json()) as { answers: string[][] }
          replies.push({ id: answered, ...reply })
          held = held.filter((entry) => entry.id !== answered)
          send('question.replied', { sessionID: 'ses_1', requestID: answered, ...reply })
          return Response.json(true)
        }
        return Response.json([])
      },
    })
    const current = async () => (await harness.runs()).find((entry) => entry.id === run.id)!
    const outcomes = async () =>
      (await harness.history())
        .map((event) => event.kind)
        .filter((kind) => kind.startsWith('question.'))
    try {
      await until(async () => (await current()).pendingQuestion !== undefined, 8_000)
      expect((await current()).pendingQuestion?.prompt).toBe('Which database?')
      const request = (await harness.history()).find((event) => event.kind === 'question.requested')
      await harness.execute('dev.session.answerHarnessQuestion', {
        harnessRunId: run.id,
        questionRequestId: (request!.payload as { requestId: string }).requestId,
        answers: [{ questionId: 'q0', optionIds: ['o1'] }],
      })
      expect((await current()).state).toBe('working')
      await until(async () => replies.length === 1)
      expect(replies).toEqual([{ id: 'que_1', answers: [['SQLite']] }])

      // Dismissed in the terminal: nothing waits here any more, and OpenCode is told nothing.
      send('question.asked', asked('que_2', 'Which port?'))
      await until(async () => (await current()).pendingQuestion?.prompt === 'Which port?')
      send('question.rejected', { sessionID: 'ses_1', requestID: 'que_2' })
      await until(async () => (await current()).pendingQuestion === undefined)

      // Gone with its turn, unsaid.
      held = [asked('que_3', 'Which name?')]
      send('question.asked', held[0])
      await until(async () => (await current()).pendingQuestion?.prompt === 'Which name?')
      held = []
      send('session.idle', { sessionID: 'ses_1' })
      await until(async () => (await current()).pendingQuestion === undefined)
      expect(replies).toHaveLength(1)
      expect(await outcomes()).toEqual([
        'question.requested',
        'question.resolved',
        'question.requested',
        'question.expired',
        'question.requested',
        'question.expired',
      ])
    } finally {
      harness.quit(run)
      server.stop(true)
    }
  }, 20_000)

  test('Codex with no app-server up keeps reading its screen: no reference is recorded', async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'adea-codex-home-'))
    dirs.push(codexHome)
    const harness = fixture('codex', { acp: false, env: { CODEX_HOME: codexHome } })
    const run = await harness.launch({ attachTerminal: true })
    await Bun.sleep(300)
    expect(kinds(await harness.history(), run.id)).not.toContain('terminal.transcript_reference')
    harness.quit(run)
  })
})

// Dec 12: "I restarted Adea and the chat view broke". The host side holds: a run whose terminal
// outlived the app (Herdr Core keeps it) is reconciled on start and its log followed again, so what
// the harness says after the restart is recorded. (The chat's own window is the renderer's part.)
describe('a reopened conversation', () => {
  // Omarchy device run (Dec 18, adea#394): a woken session's chat showed only the turn after it
  // woke; the turns before it slept were only in the TUI. Waking reopens the conversation in a new
  // run and session generation, whose log was read from its end. Its earlier turns are now
  // recorded as the new generation's history, and they move no run state.
  test('Pi: a woken session shows the turns from before it slept, then the new one', async () => {
    const agent = mkdtempSync(join(tmpdir(), 'adea-pi-agent-'))
    dirs.push(agent)
    const harness = fixture('pi', { acp: false, env: { PI_CODING_AGENT_DIR: agent } })
    const first = await harness.launch({ attachTerminal: true })
    const folder = join(agent, 'sessions', piSessionFolder(harness.dataDir))
    mkdirSync(folder, { recursive: true })
    const log = join(folder, `2026-12-10T00-00-00-000Z_${first.nativeConversationId}.jsonl`)
    writeFileSync(
      log,
      line({ type: 'session', id: first.nativeConversationId, cwd: harness.dataDir }) +
        piTurn(1, 'before sleep')
    )
    await until(async () => kinds(await harness.history(), first.id).includes('turn.result'))
    harness.quit(first)
    const woken = await harness.launch({ attachTerminal: true, resumeFromHarnessRunId: first.id })
    expect(harness.session().generation).toBeGreaterThan(first.generation)
    await until(async () => prompts(await harness.history()).includes('before sleep'))
    // History alone leaves the reopened agent where it started: its turn is not run again.
    expect(kinds(await harness.history(), woken.id)).not.toContain('run.ready')
    appendFileSync(log, piTurn(2, 'after waking'))
    await until(async () => prompts(await harness.history()).includes('after waking'))
    expect(prompts(await harness.history())).toEqual(['before sleep', 'after waking'])
    expect(
      harness.nativeItems.filter(
        (event) => event.harnessRunId === woken.id && event.item.kind === 'user'
      ).length
    ).toBe(1)
    harness.quit(woken)
  })
})

describe('after an app restart', () => {
  test('Pi: a run whose terminal outlived the app is followed again', async () => {
    const before = mkdtempSync(join(tmpdir(), 'adea-pi-agent-'))
    const after = mkdtempSync(join(tmpdir(), 'adea-pi-agent-'))
    dirs.push(before, after)
    const first = fixture('pi', { env: { PI_CODING_AGENT_DIR: before } })
    const run = await first.launch({ attachTerminal: true })
    const previous = process.env['PI_CODING_AGENT_DIR']
    process.env['PI_CODING_AGENT_DIR'] = after
    try {
      const restarted = fixture('pi', {
        restartOf: {
          dataDir: first.dataDir,
          scope: first.scope,
          session: first.session,
          installationId: first.installationId,
          running: first.running,
        },
      })
      const folder = join(after, 'sessions', piSessionFolder(first.dataDir))
      mkdirSync(folder, { recursive: true })
      writeFileSync(
        join(folder, `2026-12-10T00-00-00-000Z_${run.nativeConversationId}.jsonl`),
        line({ type: 'session', id: run.nativeConversationId, cwd: first.dataDir }) +
          line({ type: 'message', id: 'e1', message: { role: 'user', content: 'hello' } }) +
          line({
            type: 'message',
            id: 'e2',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'Hi.' }],
              stopReason: 'stop',
            },
          })
      )
      await until(async () => kinds(await restarted.history(), run.id).includes('turn.result'))
      const events = (await restarted.history()).filter((event) => event.harnessRunId === run.id)
      expect(
        events.filter((event) => event.source === 'native').map((event) => event.kind)
      ).toEqual([
        'turn.user_input',
        'turn.assistant_delta',
        'turn.assistant_message',
        'turn.result',
      ])
    } finally {
      if (previous === undefined) delete process.env['PI_CODING_AGENT_DIR']
      else process.env['PI_CODING_AGENT_DIR'] = previous
    }
  })

  // Dec 13: "The exact broken session from Pi is still disconnected: the most recent message it
  // displays is 'test', but there have been several more prompts, and the model selector is still
  // not displayed." A long Pi conversation has let its oldest events go (the host keeps 1000 per
  // session), Pi's model is named once, at its start, and the app restarted while Pi ran on.
  test('Pi: a long conversation is caught up where it was, not recorded again, and keeps its model', async () => {
    const before = mkdtempSync(join(tmpdir(), 'adea-pi-agent-'))
    const after = mkdtempSync(join(tmpdir(), 'adea-pi-agent-'))
    dirs.push(before, after)
    const first = fixture('pi', { env: { PI_CODING_AGENT_DIR: before } })
    const run = await first.launch({ attachTerminal: true })
    const turns = 160
    let log =
      line({ type: 'session', id: run.nativeConversationId, cwd: first.dataDir }) +
      line({ type: 'model_change', id: 'm0', provider: 'anthropic', modelId: 'claude-opus-5-5' }) +
      line({ type: 'thinking_level_change', id: 't0', thinkingLevel: 'high' })
    for (let turn = 1; turn <= turns; turn++) log += piTurn(turn)
    const name = `2026-12-10T00-00-00-000Z_${run.nativeConversationId}.jsonl`
    const earlier = join(before, 'sessions', piSessionFolder(first.dataDir))
    mkdirSync(earlier, { recursive: true })
    writeFileSync(join(earlier, name), log)
    await until(async () => prompts(await first.history()).includes(`prompt ${turns}`), 15_000)
    // The conversation outgrew what the host keeps of it: its start, and the model fact, are gone.
    const kept = await first.history()
    expect(prompts(kept)).not.toContain('prompt 1')
    const sequenceBefore = BigInt(kept.at(-1)!.seq)

    const previous = process.env['PI_CODING_AGENT_DIR']
    process.env['PI_CODING_AGENT_DIR'] = after
    try {
      const restarted = fixture('pi', {
        restartOf: {
          dataDir: first.dataDir,
          scope: first.scope,
          session: first.session,
          installationId: first.installationId,
          running: first.running,
        },
      })
      const folder = join(after, 'sessions', piSessionFolder(first.dataDir))
      mkdirSync(folder, { recursive: true })
      // Pi went on while the app was away.
      writeFileSync(join(folder, name), log + piTurn(turns + 1) + piTurn(turns + 2))
      await until(
        async () => prompts(await restarted.history()).includes(`prompt ${turns + 2}`),
        5_000
      )
      const events = await restarted.history()
      // What was said while the app was away is recorded, after what was already there.
      expect(prompts(events).slice(-3)).toEqual([
        `prompt ${turns}`,
        `prompt ${turns + 1}`,
        `prompt ${turns + 2}`,
      ])
      // The history is not recorded again: the conversation's start stays where the host let it go,
      // and only the turns since (with the facts around them) were added.
      expect(prompts(events)).not.toContain('prompt 1')
      const added = events.filter((event) => BigInt(event.seq) > sequenceBefore)
      expect(added.length).toBeLessThan(40)
      // The model and level Pi named when the session started are the run's newest settings.
      const settings = added.filter((event) => event.kind === 'run.settings_observed')
      expect(settings.at(-1)?.payload).toEqual({
        harnessRunId: run.id,
        modelId: 'anthropic/claude-opus-5-5',
        effort: 'high',
      })
    } finally {
      if (previous === undefined) delete process.env['PI_CODING_AGENT_DIR']
      else process.env['PI_CODING_AGENT_DIR'] = previous
    }
  }, 30_000)
})

describe('Pi moves to another session file', () => {
  test('/new: chat follows the file Pi writes now, also after an app restart', async () => {
    const agent = mkdtempSync(join(tmpdir(), 'adea-pi-agent-'))
    dirs.push(agent)
    const previous = process.env['PI_CODING_AGENT_DIR']
    process.env['PI_CODING_AGENT_DIR'] = agent
    try {
      const harness = fixture('pi')
      const folder = join(agent, 'sessions', piSessionFolder(harness.dataDir))
      mkdirSync(folder, { recursive: true })
      // Another Pi session of the folder, from before this run, is never taken for it.
      const stale = join(folder, '2026-12-01T00-00-00-000Z_stale.jsonl')
      writeFileSync(stale, line({ type: 'session', id: 'stale' }) + piTurn(900))
      utimesSync(stale, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
      const run = await harness.launch({ attachTerminal: true })
      writeFileSync(
        join(folder, `2026-12-13T00-00-00-000Z_${run.nativeConversationId}.jsonl`),
        line({ type: 'session', id: run.nativeConversationId }) +
          line({
            type: 'model_change',
            id: 'm0',
            provider: 'anthropic',
            modelId: 'claude-opus-5-5',
          }) +
          piTurn(1, 'test')
      )
      await until(async () => prompts(await harness.history()).includes('test'))
      // /new in Pi's TUI: a new file under a new id, written once the next message is sent.
      await Bun.sleep(30)
      writeFileSync(
        join(folder, '2026-12-13T00-01-00-000Z_after-new.jsonl'),
        line({ type: 'session', id: 'after-new' }) +
          line({ type: 'model_change', id: 'm1', provider: 'openai', modelId: 'gpt-6' }) +
          piTurn(2, 'after new', { provider: 'openai', model: 'gpt-6' })
      )
      await until(async () => prompts(await harness.history()).includes('after new'))
      const events = await harness.history()
      expect(prompts(events)).toEqual(['test', 'after new'])
      expect(
        events.filter((event) => event.kind === 'run.settings_observed').at(-1)?.payload
      ).toEqual({ harnessRunId: run.id, modelId: 'openai/gpt-6' })

      // The app restarts while Pi runs on in its new file.
      const restarted = fixture('pi', {
        restartOf: {
          dataDir: harness.dataDir,
          scope: harness.scope,
          session: harness.session,
          installationId: harness.installationId,
          running: harness.running,
        },
      })
      appendFileSync(
        join(folder, '2026-12-13T00-01-00-000Z_after-new.jsonl'),
        piTurn(3, 'later', { provider: 'openai', model: 'gpt-6' })
      )
      await until(async () => prompts(await restarted.history()).includes('later'))
      expect(prompts(await restarted.history())).toEqual(['test', 'after new', 'later'])
      harness.quit(run)
    } finally {
      if (previous === undefined) delete process.env['PI_CODING_AGENT_DIR']
      else process.env['PI_CODING_AGENT_DIR'] = previous
    }
  })
})
