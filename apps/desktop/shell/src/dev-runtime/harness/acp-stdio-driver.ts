// The production ACP lane driver: it spawns a harness that speaks the Agent Client Protocol over
// stdio (newline-delimited JSON-RPC), performs the initialize and session/new handshake in the
// session's worktree, hands prompts to `session/prompt`, and passes the harness's own
// `session/update` notifications on, unparsed, for the event producer to validate.
//
// - The executable and argv come from the host-resolved installation, never from a renderer.
// - A prompt's completion (the `session/prompt` response and its stop reason) is handed on as a
//   `prompt_response` update, so the producer can settle the reply the harness streamed.
// - The harness may ask for permission to run a tool (`session/request_permission`). While the
//   host observes the connection and the harness offers a one-time allow, the request is held
//   open and handed on as a `permission_request` update; the host answers it through
//   `answerPermission` with a decision, never an option id, and the driver picks the harness's
//   own one-time option for it (`allow_once`, or `reject_once`, or cancelled when the harness
//   offers no one-time reject). A lasting option (`allow_always`, `reject_always`) is never chosen
//   for the person. Unobserved, or without a one-time allow, the request is rejected at once: a
//   tool never runs because nobody was asked. Closing the connection cancels what is still held.
// - The harness may ask the person questions as a form (`elicitation/create`). While the host
//   observes the connection, a form this host can show whole is held and handed on as a
//   `question_request` update, answered through `answerQuestion`. A form it cannot show is
//   declined, and one nobody answers is cancelled: neither is ever taken for an answer.
// - Anything else the harness asks of the client (file or terminal access) is refused as an
//   unknown method; the client advertises no such capability.
import { envPath, withPath } from '../../env-path'
import { isRecord } from '../../is-record'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'

import { resolveAcpAdapter } from '../discovery/acp-adapter'
import { harnessFamilySpec } from '../discovery/families'
import { interpreterDirs, prependPath } from '../discovery/probe'
import { defaultPathProbe } from '../discovery/source'
import {
  ACP_PROMPT_IMAGE,
  awaitHarnessExit,
  watchHarnessEnd,
  type AcpLaneDriver,
  type AcpPermissionAnswer,
  type AcpPermissionDecision,
  type ResolvedHarnessInstallation,
} from './acp-lane'
import { stopHarnessProcess } from './process-tree'
import { acpMcpServers } from './mcp-servers'
import { acpForm, acpFormContent, type AcpForm } from './acp-elicitation'
import { acpServerPasswordVariable } from './native-session'
import { nativeConfigIsolation, type NativeConfigIsolation } from './native-config-isolation'
import { acpErrorFailure, HARNESS_PROCESS_ENDED_ERROR } from './provider-failure'

/** Updates a driver says itself, about requests it holds; a harness's own are not passed on. */
const HOST_UPDATES: ReadonlySet<unknown> = new Set([
  'permission_request',
  'permission_withdrawn',
  'question_request',
])

type JsonRpcId = number | string
type Json = Record<string, unknown>
type Environment = Record<string, string | undefined>

/** How a family's ACP server starts: its argv and the environment it runs with. */
export type AcpLaunch = Readonly<{ argv: string[]; env: Environment }>

/**
 * The ACP server a family runs as, or undefined when this host has no ACP path for it. OpenCode
 * serves ACP itself; a harness with an adapter (Pi's `pi-acp`) runs behind it, told which harness
 * executable to run, with that executable's directory first on PATH for anything it starts by name.
 */
export function acpLaunchFor(
  installation: Pick<ResolvedHarnessInstallation, 'family' | 'executableIdentity' | 'version'>,
  env: Environment,
  options: Readonly<{
    runtime?: string
    probe?: Parameters<typeof resolveAcpAdapter>[0]['probe']
  }> = {}
): AcpLaunch | undefined {
  const spec = installation.family ? harnessFamilySpec(installation.family) : undefined
  if (spec?.acpArgv) {
    const serverPassword = acpServerPasswordVariable(spec.family, installation.version)
    // An npm-installed harness is a `#!/usr/bin/env node` script: the bin of the Node install it
    // came from goes first on PATH, so it finds that node even on a GUI launch's bare PATH.
    const path = prependPath(interpreterDirs(installation.executableIdentity), envPath(env))
    return {
      argv: [installation.executableIdentity, ...spec.acpArgv],
      env: {
        ...withPath(env, path),
        ...spec.childEnv,
        // The harness's ACP mode calls a loopback server of its own: a password for this launch.
        ...(serverPassword ? { [serverPassword]: randomBytes(24).toString('base64url') } : {}),
      },
    }
  }
  const adapter = spec?.acpAdapter
  if (!adapter) return undefined
  const runtime = options.runtime ?? process.execPath
  const resolved = resolveAcpAdapter({
    adapter,
    env,
    probe: options.probe ?? defaultPathProbe(),
    runtime,
  })
  if (!resolved.found) return undefined
  const path = prependPath(
    [...interpreterDirs(installation.executableIdentity), dirname(runtime)],
    envPath(env)
  )
  return {
    argv: [...resolved.argv],
    env: {
      ...env,
      PATH: path,
      ...(adapter.harnessCommandEnv
        ? { [adapter.harnessCommandEnv]: installation.executableIdentity }
        : {}),
    },
  }
}

/** The ACP config option a harness offers for a category (`model`, `thought_level`), if any. */
function configOptionId(created: Json, category: string): string | undefined {
  const options = ((created['result'] ?? {}) as Json)['configOptions']
  if (!Array.isArray(options)) return undefined
  const found = (options as Json[]).find(
    (option) => option?.['category'] === category && typeof option['id'] === 'string'
  )
  return found?.['id'] as string | undefined
}

/** A held `session/request_permission`: its JSON-RPC id and the options the harness offered. */
type HeldPermission = Readonly<{ id: JsonRpcId; options: readonly Json[] }>

type AcpPermissionOutcome = Extract<AcpPermissionAnswer, { ok: true }>['outcome']

/**
 * The opaque id a held request is known by on the host: the JSON-RPC id with its type, so the
 * number 1 and the string "1" stay distinct. Undefined for an id too long to carry.
 */
export function acpPermissionRequestId(id: JsonRpcId): string | undefined {
  const text = `permission:${typeof id === 'number' ? 'n' : 's'}:${id}`
  return text.length <= 200 && /^[\x21-\x7e]+$/.test(text) ? text : undefined
}

/** The opaque id a held `elicitation/create` is known by on the host, on the same terms. */
function acpQuestionRequestId(id: JsonRpcId): string | undefined {
  return acpPermissionRequestId(id)?.replace(/^permission:/, 'question:')
}

/** A held `elicitation/create`: its JSON-RPC id and the form it asks. */
type HeldQuestion = Readonly<{ id: JsonRpcId; form: AcpForm }>

/** The one-time option of `kind` the harness offered, if any. */
function onceOption(options: readonly Json[], kind: 'allow_once' | 'reject_once') {
  const found = options.find(
    (option) => option['kind'] === kind && typeof option['optionId'] === 'string'
  )
  return found?.['optionId'] as string | undefined
}

type Connection = {
  process: ReturnType<typeof Bun.spawn>
  sessionId: string
  nextId: number
  pending: Map<JsonRpcId, (message: Json) => void>
  subscribers: Set<(update: unknown) => void>
  /** Permission requests held open for the host's answer, by `acpPermissionRequestId`. */
  permissions: Map<string, HeldPermission>
  /** Questions held open for the person's answers, by `acpQuestionRequestId`. */
  questions: Map<string, HeldQuestion>
  closed: boolean
  /** The host asked for this close (or a failed start): the end is not reported as unexpected. */
  closing: boolean
  /** Settings › Harnesses › Skip permission prompts: every request is allowed once as it comes. */
  skipPermissions: boolean
}

const HANDSHAKE_TIMEOUT_MS = 30_000

export function createStdioAcpDriver(
  options: Readonly<{
    launchFor?: (
      installation: Pick<ResolvedHarnessInstallation, 'family' | 'executableIdentity' | 'version'>,
      env: Environment
    ) => AcpLaunch | undefined
    environment?: () => Environment
    /**
     * What keeps the person's own hooks, plugins and MCP servers out of the launch (A37). The
     * production launch uses `nativeConfigIsolation`; a caller that brings its own `launchFor`
     * (a stand-in harness) brings its own isolation too, or none.
     */
    isolate?: (input: Parameters<typeof nativeConfigIsolation>[0]) => Promise<NativeConfigIsolation>
    /** How long `initialize` and opening the session may take; 30 s unless a test shortens it. */
    handshakeTimeoutMs?: number
  }> = {}
): AcpLaneDriver {
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS
  const launchFor = options.launchFor ?? acpLaunchFor
  const isolate =
    options.isolate ??
    (options.launchFor
      ? async (): Promise<NativeConfigIsolation> => ({ ok: true, args: [], env: {} })
      : nativeConfigIsolation)
  const environment = options.environment ?? (() => process.env)
  const connections = new Map<string, Connection>()

  const write = (connection: Connection, message: Json): void => {
    const stdin = connection.process.stdin as { write(data: string): unknown; flush?(): void }
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    stdin.flush?.()
  }

  const request = (connection: Connection, method: string, params: Json): Promise<Json> =>
    new Promise((resolve) => {
      const id = connection.nextId++
      connection.pending.set(id, resolve)
      write(connection, { id, method, params })
    })

  const emit = (connection: Connection, update: unknown): void => {
    for (const subscriber of connection.subscribers) subscriber(update)
  }

  /** Writes the answer to a held request and forgets it; the outcome says what was chosen. */
  function settlePermission(
    connection: Connection,
    requestId: string,
    decision: AcpPermissionDecision | 'cancel'
  ): AcpPermissionOutcome | undefined {
    const held = connection.permissions.get(requestId)
    if (!held) return undefined
    connection.permissions.delete(requestId)
    const optionId =
      decision === 'cancel'
        ? undefined
        : onceOption(held.options, decision === 'allow' ? 'allow_once' : 'reject_once')
    // An allow is only ever held when the harness offered a one-time allow; a reject without a
    // one-time reject is cancelled rather than turned into a lasting rule.
    const outcome: AcpPermissionOutcome =
      optionId === undefined ? 'cancelled' : decision === 'allow' ? 'allow_once' : 'reject_once'
    if (!connection.closed)
      write(connection, {
        id: held.id,
        result: {
          outcome:
            optionId === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId },
        },
      })
    return outcome
  }

  /** Holds a form for the person, or answers it at once when nobody here can be asked it. */
  function askQuestion(connection: Connection, id: JsonRpcId, params: Json): void {
    // A URL is not advertised, and a form for another session is not this run's to answer.
    if (params['mode'] !== 'form' || params['sessionId'] !== connection.sessionId) {
      write(connection, { id, error: { code: -32602, message: 'not a form of this session' } })
      return
    }
    const requestId = acpQuestionRequestId(id)
    const form = acpForm(params)
    if (!form || requestId === undefined) {
      write(connection, { id, result: { action: 'decline' } })
      return
    }
    if (connection.closed || connection.subscribers.size === 0) {
      write(connection, { id, result: { action: 'cancel' } })
      return
    }
    // A repeated request id while one is held is the same request; it is not asked twice.
    if (connection.questions.has(requestId)) return
    connection.questions.set(requestId, { id, form })
    emit(connection, {
      sessionUpdate: 'question_request',
      requestId,
      questions: form.questions,
    })
  }

  /** The harness takes back a request it made: nobody is asked it any more. */
  function withdraw(connection: Connection, id: unknown): void {
    if (typeof id !== 'number' && typeof id !== 'string') return
    const permission = acpPermissionRequestId(id)
    const question = acpQuestionRequestId(id)
    const held =
      permission !== undefined && connection.permissions.delete(permission)
        ? permission
        : question !== undefined && connection.questions.delete(question)
          ? question
          : undefined
    if (held === undefined) return
    write(connection, { id, error: { code: -32800, message: 'request cancelled' } })
    emit(connection, { sessionUpdate: 'permission_withdrawn', requestId: held })
  }

  function answerAgentRequest(connection: Connection, message: Json): void {
    const id = message['id'] as JsonRpcId
    if (message['method'] === 'session/request_permission') {
      const params = (message['params'] ?? {}) as Json
      const offered = Array.isArray(params['options']) ? (params['options'] as Json[]) : []
      const requestId = acpPermissionRequestId(id)
      // The person turned permission prompts off: a one-time allow answers it at once. A harness
      // that offers only a lasting allow still asks, so no rule outlives this choice.
      const allowOnce = onceOption(offered, 'allow_once')
      if (connection.skipPermissions && allowOnce !== undefined && !connection.closed) {
        write(connection, { id, result: { outcome: { outcome: 'selected', optionId: allowOnce } } })
        return
      }
      // Held for the person only while the host observes this connection and the harness
      // offers a one-time allow to answer with.
      if (
        requestId !== undefined &&
        !connection.closed &&
        connection.subscribers.size > 0 &&
        onceOption(offered, 'allow_once') !== undefined
      ) {
        // A repeated request id while one is held is the same request; it is not asked twice.
        if (connection.permissions.has(requestId)) return
        connection.permissions.set(requestId, { id, options: offered })
        const toolCall = params['toolCall']
        emit(connection, {
          sessionUpdate: 'permission_request',
          requestId,
          toolCall: toolCall !== null && typeof toolCall === 'object' ? toolCall : {},
        })
        return
      }
      const reject = offered.find(
        (option) => option['kind'] === 'reject_once' || option['kind'] === 'reject_always'
      )
      write(connection, {
        id,
        result: {
          outcome: reject
            ? { outcome: 'selected', optionId: reject['optionId'] }
            : { outcome: 'cancelled' },
        },
      })
      return
    }
    if (message['method'] === 'elicitation/create') {
      askQuestion(connection, id, isRecord(message['params']) ? message['params'] : {})
      return
    }
    write(connection, {
      id,
      error: { code: -32601, message: 'method not supported by this client' },
    })
  }

  function handle(connection: Connection, message: Json): void {
    const id = message['id']
    const method = message['method']
    if (typeof method === 'string') {
      if (id !== undefined) answerAgentRequest(connection, message)
      else if (method === 'session/update') {
        const update = ((message['params'] ?? {}) as Json)['update']
        // What waits on the person is this driver's to say, from a request it holds.
        const kind = isRecord(update) ? update['sessionUpdate'] : undefined
        if (HOST_UPDATES.has(kind)) return
        if (update !== undefined) emit(connection, update)
      } else if (method === '$/cancel_request')
        withdraw(connection, ((message['params'] ?? {}) as Json)['requestId'])
      return
    }
    if (id !== undefined && connection.pending.has(id as JsonRpcId)) {
      connection.pending.get(id as JsonRpcId)!(message)
      connection.pending.delete(id as JsonRpcId)
    }
  }

  async function pump(connection: Connection): Promise<void> {
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for await (const chunk of connection.process.stdout as ReadableStream<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true })
        let newline: number
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (!line) continue
          try {
            handle(connection, JSON.parse(line) as Json)
          } catch {
            // A line that is not JSON-RPC is not ours to interpret.
          }
        }
      }
    } catch {
      // A closed pipe ends the pump.
    }
  }

  function ended(connection: Connection): void {
    if (connection.closed) return
    connection.closed = true
    // Anything still waiting on the harness is answered as failed, so a turn never hangs.
    for (const [id, resolve] of connection.pending)
      resolve({ id, error: HARNESS_PROCESS_ENDED_ERROR })
    connection.pending.clear()
    // The process is gone: nothing held can be answered any more.
    connection.permissions.clear()
    connection.questions.clear()
  }

  return {
    driverId: 'acp-stdio',
    driverVersion: '1',
    async spawn(input) {
      const launch = launchFor(input.installation, environment())
      if (!launch)
        return {
          ok: false,
          code: 'capability_unavailable',
          message: `this host has no ACP path for ${input.installation.family ?? 'this harness'}`,
        }
      if (!input.cwd)
        return {
          ok: false,
          code: 'invalid_state',
          message: 'the session has no worktree to run in',
        }
      // OpenCode loads the person's own plugins and MCP servers unless told not to; Adea passes
      // `mcpServers: []` and that is all a run gets, unless the workspace opted in (A37).
      const isolation = await isolate({
        family: input.installation.family,
        executable: input.installation.executableIdentity,
        cwd: input.cwd,
        env: launch.env,
        ...(input.nativeSettings === true ? { nativeSettings: true } : {}),
      })
      if (!isolation.ok) return { ok: false, code: 'spawn_failed', message: isolation.message }
      const [executable, ...rest] = launch.argv
      const argv = [executable!, ...isolation.args, ...rest]
      let child: ReturnType<typeof Bun.spawn>
      try {
        child = Bun.spawn(argv, {
          cwd: input.cwd,
          env: {
            ...launch.env,
            ...isolation.env,
            ...(process.env.ADEA_DEV_CONTROL_SOCKET
              ? { ADEA_DEV_CONTROL_SOCKET: process.env.ADEA_DEV_CONTROL_SOCKET }
              : {}),
            ...(process.env.ADEA_DEV_CLI ? { ADEA_DEV_CLI: process.env.ADEA_DEV_CLI } : {}),
            ...(process.env.ADEA_DEV_WORKTREE_PATH
              ? { ADEA_DEV_WORKTREE_PATH: process.env.ADEA_DEV_WORKTREE_PATH }
              : {}),
          } as Record<string, string>,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'ignore',
        })
      } catch (error) {
        return {
          ok: false,
          code: 'spawn_failed',
          message: error instanceof Error ? error.message : 'the harness could not start',
        }
      }
      const connection: Connection = {
        process: child,
        sessionId: '',
        nextId: 1,
        pending: new Map(),
        subscribers: new Set(),
        permissions: new Map(),
        questions: new Map(),
        closed: false,
        closing: false,
        skipPermissions: input.skipPermissions === true,
      }
      // An end nobody asked for is reported only once the start succeeded; before that the start
      // itself fails.
      let started = false
      watchHarnessEnd({
        child,
        outputClosed: pump(connection),
        closing: () => connection.closing,
        onEnded: () => ended(connection),
        report: (detail) => {
          if (!started) return
          connections.delete(input.connectionId)
          input.onExit?.(detail)
        },
      })
      const fail = async (
        message: string,
        code: 'spawn_failed' | 'auth_required' = 'spawn_failed'
      ) => {
        connection.closing = true
        ended(connection)
        try {
          child.kill()
          await awaitHarnessExit(child.exited, 2_000)
        } catch {
          // A harness may ignore SIGTERM during startup. It has no owner after a failed start.
          try {
            child.kill('SIGKILL')
          } catch {
            // Already gone.
          }
          await awaitHarnessExit(child.exited)
        }
        return { ok: false as const, code, message }
      }
      const timeout = new Promise<Json>((resolve) =>
        setTimeout(() => resolve({ error: { message: 'timed out' } }), handshakeTimeoutMs).unref?.()
      )
      const initialized = await Promise.race([
        request(connection, 'initialize', {
          protocolVersion: 1,
          clientCapabilities: { elicitation: { form: {} } },
        }),
        timeout,
      ])
      if (initialized['error'] || !initialized['result'])
        return fail('the harness did not complete the ACP handshake')
      // ACP: a harness names the content it takes beyond text in its prompt capabilities.
      const agentCapabilities = ((initialized['result'] as Json)['agentCapabilities'] ?? {}) as Json
      const promptCapabilities = (agentCapabilities['promptCapabilities'] ?? {}) as Json
      const takesImages = promptCapabilities['image'] === true
      // The Design app's MCP servers: stdio ones to every ACP harness (the protocol's baseline),
      // Streamable HTTP ones only to a harness that takes them. The harness connects to and
      // signs in to each HTTP server itself.
      const mcpCapabilities = (agentCapabilities['mcpCapabilities'] ?? {}) as Json
      const designMcpServers = acpMcpServers(
        input.mcpServers ?? [],
        mcpCapabilities['http'] === true
      ) as unknown as Json[]
      // In Adea (Dev), attach the local stdio MCP server so every ACP harness can inspect and
      // drive the running app without extra configuration.
      const devControlMcpServers: Json[] =
        process.env.ADEA_DEV_CONTROL_SOCKET && process.env.ADEA_DEV_CLI
          ? [
              {
                name: 'adea-dev',
                command: process.env.ADEA_DEV_CLI,
                args: ['mcp'],
                env: [
                  {
                    name: 'ADEA_DEV_CONTROL_SOCKET',
                    value: process.env.ADEA_DEV_CONTROL_SOCKET,
                  },
                ],
              },
            ]
          : []
      const mcpServers = [...designMcpServers, ...devControlMcpServers]
      // An earlier conversation reopens through ACP `session/resume` where the harness offers it
      // (OpenCode), else `session/load` (pi-acp). Load replays the history as updates; nobody
      // subscribes before the start returns, so the transcript does not repeat it.
      const resumeId = input.resumeConversationId
      const sessionCapabilities = (agentCapabilities['sessionCapabilities'] ?? {}) as Json
      const reopen =
        resumeId === undefined
          ? undefined
          : sessionCapabilities['resume'] !== undefined && sessionCapabilities['resume'] !== null
            ? 'session/resume'
            : agentCapabilities['loadSession'] === true
              ? 'session/load'
              : undefined
      if (resumeId !== undefined && reopen === undefined)
        return fail('the harness cannot reopen an earlier conversation over ACP')
      const created = await Promise.race([
        reopen !== undefined
          ? request(connection, reopen, { sessionId: resumeId, cwd: input.cwd, mcpServers })
          : request(connection, 'session/new', { cwd: input.cwd, mcpServers }),
        timeout,
      ])
      const sessionId = resumeId ?? ((created['result'] ?? {}) as Json)['sessionId']
      // ACP's -32000 is "authentication required" (Gemini CLI signed out): said as such, so the
      // person signs in again instead of reading a failed start.
      if (
        created['error'] &&
        acpErrorFailure(created['error'], Date.now()).class === 'auth_required'
      )
        return fail('the harness is signed out; sign in to it again', 'auth_required')
      if (created['error'] || typeof sessionId !== 'string')
        return fail(
          resumeId !== undefined
            ? 'the harness did not reopen the earlier conversation'
            : 'the harness did not open a session'
        )
      connection.sessionId = sessionId
      // The launch's model and level go to the session before any prompt; one the harness will not
      // take fails the start, never a turn on a model nobody chose.
      const choices: Array<[string, string, string | undefined]> = [
        ['model', 'model', input.modelId],
        ['thought_level', 'reasoning level', input.effort],
      ]
      for (const [category, label, value] of choices) {
        if (value === undefined) continue
        const configId = configOptionId(created, category)
        const set = await Promise.race([
          configId
            ? request(connection, 'session/set_config_option', { sessionId, configId, value })
            : category === 'model'
              ? request(connection, 'session/set_model', { sessionId, modelId: value })
              : Promise.resolve<Json>({ error: { message: 'not offered' } }),
          timeout,
        ])
        if (set['error']) return fail(`the harness did not take the ${label} ${value}`)
      }
      connections.set(input.connectionId, connection)
      started = true
      return {
        ok: true,
        handshake: {
          protocolVersion: '1',
          capabilities: ['session', 'models', ...(takesImages ? [ACP_PROMPT_IMAGE] : [])],
          sessionOperations: ['session.new', 'session.prompt'],
          history: 'unavailable',
          processIdentity: `pid:${child.pid}`,
          conversationId: sessionId,
        },
      }
    },
    async close(input) {
      const connection = connections.get(input.connectionId)
      connections.delete(input.connectionId)
      if (!connection) return
      connection.closing = true
      connection.subscribers.clear()
      // ACP: a client that stops a session answers its open permission requests as cancelled.
      for (const requestId of connection.permissions.keys())
        settlePermission(connection, requestId, 'cancel')
      for (const { id } of connection.questions.values())
        if (!connection.closed) write(connection, { id, result: { action: 'cancel' } })
      ended(connection)
      // The stop is confirmed only once the process, and every command it still ran, has exited.
      await stopHarnessProcess(connection.process, awaitHarnessExit)
    },
    async deliverPrompt(input) {
      const connection = connections.get(input.connectionId)
      if (!connection || connection.closed)
        return { ok: false, code: 'invalid_state', message: 'the harness connection is not live' }
      void request(connection, 'session/prompt', {
        sessionId: connection.sessionId,
        // Images follow the text, each as ACP image content (base64 data and its MIME type).
        prompt: [
          { type: 'text', text: input.prompt },
          ...(input.images ?? []).map((image) => ({
            type: 'image',
            mimeType: image.mediaType,
            data: image.contentBase64,
          })),
        ],
      }).then((response) => {
        const result = (response['result'] ?? {}) as Json
        const error = response['error'] as Json | undefined
        emit(connection, {
          sessionUpdate: 'prompt_response',
          stopReason: error ? 'error' : (result['stopReason'] ?? 'end_turn'),
          // The harness's own reason, so a failed turn says why (#255), and its class (#420).
          ...(error && typeof error['message'] === 'string'
            ? { errorMessage: error['message'] }
            : {}),
          ...(error ? { failure: acpErrorFailure(error, Date.now()) } : {}),
        })
      })
      return {
        ok: true,
        bytes: new TextEncoder().encode(input.prompt).byteLength,
        processIdentity: `pid:${connection.process.pid}`,
      }
    },
    answerPermission(input) {
      const connection = connections.get(input.connectionId)
      if (!connection || connection.closed) return { ok: false }
      const outcome = settlePermission(connection, input.requestId, input.decision)
      return outcome === undefined ? { ok: false } : { ok: true, outcome }
    },
    answerQuestion(input) {
      const connection = connections.get(input.connectionId)
      const held = connection?.questions.get(input.requestId)
      if (!connection || connection.closed || !held) return { ok: false }
      connection.questions.delete(input.requestId)
      const content = input.answers && acpFormContent(held.form, input.answers)
      write(connection, {
        id: held.id,
        result: content ? { action: 'accept', content } : { action: 'cancel' },
      })
      return { ok: input.answers === undefined || content !== undefined }
    },
    subscribeUpdates(input) {
      const connection = connections.get(input.connectionId)
      if (!connection) return { close() {} }
      connection.subscribers.add(input.onUpdate)
      return { close: () => void connection.subscribers.delete(input.onUpdate) }
    },
  }
}
