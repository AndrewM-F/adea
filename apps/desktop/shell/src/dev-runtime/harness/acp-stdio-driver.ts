// The production ACP lane driver: it spawns a harness that speaks the Agent Client Protocol over
// stdio (newline-delimited JSON-RPC), performs the initialize and session/new handshake in the
// session's worktree, hands prompts to `session/prompt`, and passes the harness's own
// `session/update` notifications on, unparsed, for the event producer to validate.
//
// - The executable and argv come from the host-resolved installation, never from a renderer.
// - A prompt's completion (the `session/prompt` response and its stop reason) is handed on as a
//   `prompt_response` update, so the producer can settle the reply the harness streamed.
// - The harness may ask for permission to run a tool. This host has no approval surface on this
//   path, so the request is answered with a reject option when one is offered and cancelled
//   otherwise: a tool never runs because nobody was asked.
// - Anything else the harness asks of the client (file or terminal access) is refused as an
//   unknown method; the client advertises no such capability.
import type { AcpLaneDriver, ResolvedHarnessInstallation } from './acp-lane'

type JsonRpcId = number | string
type Json = Record<string, unknown>

/** The argv a family's ACP server runs with, or undefined when this host has no ACP path for it. */
export function acpArgvFor(
  installation: Pick<ResolvedHarnessInstallation, 'family' | 'executableIdentity'>
): string[] | undefined {
  if (installation.family === 'opencode') return [installation.executableIdentity, 'acp']
  return undefined
}

type Connection = {
  process: ReturnType<typeof Bun.spawn>
  sessionId: string
  nextId: number
  pending: Map<JsonRpcId, (message: Json) => void>
  subscribers: Set<(update: unknown) => void>
  closed: boolean
}

const HANDSHAKE_TIMEOUT_MS = 30_000

export function createStdioAcpDriver(
  options: Readonly<{
    argvFor?: typeof acpArgvFor
    environment?: () => Record<string, string | undefined>
  }> = {}
): AcpLaneDriver {
  const argvFor = options.argvFor ?? acpArgvFor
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

  function answerAgentRequest(connection: Connection, message: Json): void {
    const id = message['id'] as JsonRpcId
    if (message['method'] === 'session/request_permission') {
      const params = (message['params'] ?? {}) as Json
      const offered = Array.isArray(params['options']) ? (params['options'] as Json[]) : []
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
        if (update !== undefined) emit(connection, update)
      }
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
      resolve({ id, error: { code: -32000, message: 'the harness process ended' } })
    connection.pending.clear()
  }

  return {
    driverId: 'acp-stdio',
    driverVersion: '1',
    async spawn(input) {
      const argv = argvFor(input.installation)
      if (!argv)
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
      let child: ReturnType<typeof Bun.spawn>
      try {
        child = Bun.spawn(argv, {
          cwd: input.cwd,
          env: environment() as Record<string, string>,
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
        closed: false,
      }
      void pump(connection)
      void child.exited.then(() => ended(connection))
      const fail = (message: string) => {
        child.kill()
        ended(connection)
        return { ok: false as const, code: 'spawn_failed' as const, message }
      }
      const timeout = new Promise<Json>((resolve) =>
        setTimeout(
          () => resolve({ error: { message: 'timed out' } }),
          HANDSHAKE_TIMEOUT_MS
        ).unref?.()
      )
      const initialized = await Promise.race([
        request(connection, 'initialize', { protocolVersion: 1, clientCapabilities: {} }),
        timeout,
      ])
      if (initialized['error'] || !initialized['result'])
        return fail('the harness did not complete the ACP handshake')
      const created = await Promise.race([
        request(connection, 'session/new', { cwd: input.cwd, mcpServers: [] }),
        timeout,
      ])
      const sessionId = ((created['result'] ?? {}) as Json)['sessionId']
      if (created['error'] || typeof sessionId !== 'string')
        return fail('the harness did not open a session')
      connection.sessionId = sessionId
      connections.set(input.connectionId, connection)
      return {
        ok: true,
        handshake: {
          protocolVersion: '1',
          capabilities: ['session', 'models'],
          sessionOperations: ['session.new', 'session.prompt'],
          history: 'unavailable',
          processIdentity: `pid:${child.pid}`,
        },
      }
    },
    async close(input) {
      const connection = connections.get(input.connectionId)
      connections.delete(input.connectionId)
      if (!connection) return
      connection.subscribers.clear()
      try {
        connection.process.kill()
      } catch {
        // Already gone.
      }
      ended(connection)
    },
    async deliverPrompt(input) {
      const connection = connections.get(input.connectionId)
      if (!connection || connection.closed)
        return { ok: false, code: 'invalid_state', message: 'the harness connection is not live' }
      void request(connection, 'session/prompt', {
        sessionId: connection.sessionId,
        prompt: [{ type: 'text', text: input.prompt }],
      }).then((response) => {
        const result = (response['result'] ?? {}) as Json
        const error = response['error'] as Json | undefined
        emit(connection, {
          sessionUpdate: 'prompt_response',
          stopReason: error ? 'error' : (result['stopReason'] ?? 'end_turn'),
          // The harness's own reason, so a failed turn says why (#255).
          ...(error && typeof error['message'] === 'string'
            ? { errorMessage: error['message'] }
            : {}),
        })
      })
      return {
        ok: true,
        bytes: new TextEncoder().encode(input.prompt).byteLength,
        processIdentity: `pid:${connection.process.pid}`,
      }
    },
    subscribeUpdates(input) {
      const connection = connections.get(input.connectionId)
      if (!connection) return { close() {} }
      connection.subscribers.add(input.onUpdate)
      return { close: () => void connection.subscribers.delete(input.onUpdate) }
    },
  }
}
