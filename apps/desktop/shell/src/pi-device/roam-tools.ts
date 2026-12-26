// The tools ADEA gives a Pi Roam chat. Each chat gets a loopback MCP address of its own per server, so
// a call names the chat it came from without asking the model. What the tools use stays in this
// process: Roam only ever holds the chat's address, which dies with the app.
import { randomBytes } from 'node:crypto'

export type RoamToolChat = Readonly<{ workspaceId: string; chatId: string }>
export type RoamToolAnswer = Readonly<{ value: unknown; isError?: boolean }>

export const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

export function createRoamToolServer(
  options: Readonly<{
    name: string
    instructions: string
    tools: readonly unknown[]
    requestBytesMax: number
    /** Must not throw. `signal` ends when Roam gives the call up. */
    call(
      chat: RoamToolChat,
      tool: unknown,
      input: Record<string, unknown>,
      signal: AbortSignal
    ): Promise<RoamToolAnswer>
  }>
) {
  const chats = new Map<string, RoamToolChat>()
  /** Calls under way, by chat address and request, so that a cancellation from Roam finds its own. */
  const running = new Map<string, AbortController>()
  let server: ReturnType<typeof Bun.serve> | undefined

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const chat = /^\/chat\/([a-f0-9]{64})$/.exec(url.pathname)?.[1]
    const known = chat === undefined ? undefined : chats.get(chat)
    // Roam sends no Origin; a web page in the person's browser always does.
    if (!known || request.headers.has('origin') || url.hostname !== '127.0.0.1')
      return new Response(null, { status: 404 })
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    let message: Record<string, unknown> | undefined
    try {
      message = record(JSON.parse(await request.text()))
    } catch {
      message = undefined
    }
    if (!message) return new Response(null, { status: 400 })
    const { id, method } = message
    const params = record(message.params) ?? {}
    if (id === undefined) {
      if (method === 'notifications/cancelled')
        running.get(`${chat}:${JSON.stringify(params.requestId)}`)?.abort()
      return new Response(null, { status: 202 })
    }
    const answer = (body: Record<string, unknown>) => Response.json({ jsonrpc: '2.0', id, ...body })
    switch (method) {
      case 'initialize':
        return answer({
          result: {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: options.name, version: '1' },
            instructions: options.instructions,
          },
        })
      case 'ping':
        return answer({ result: {} })
      case 'tools/list':
        return answer({ result: { tools: options.tools } })
      case 'tools/call': {
        const key = `${chat}:${JSON.stringify(id)}`
        const stop = new AbortController()
        running.set(key, stop)
        try {
          const signal = AbortSignal.any([request.signal, stop.signal])
          const { value, isError = false } = await options.call(
            known,
            params.name,
            record(params.arguments) ?? {},
            signal
          )
          return answer({
            result: {
              content: [{ type: 'text', text: JSON.stringify(value) }],
              // What a script reads: the text is one string to it.
              ...(record(value) ? { structuredContent: value } : {}),
              isError,
            },
          })
        } finally {
          running.delete(key)
        }
      }
      default:
        return answer({ error: { code: -32601, message: 'Method not found' } })
    }
  }

  return {
    /** The chat's own address, the same one for as long as the app runs. */
    address(workspaceId: string, chatId: string): string {
      server ??= Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        // Longer than Roam waits for a call.
        idleTimeout: 60,
        maxRequestBodySize: options.requestBytesMax,
        fetch: handle,
        error: () => new Response(null, { status: 500 }),
      })
      let token = [...chats].find(
        ([, chat]) => chat.chatId === chatId && chat.workspaceId === workspaceId
      )?.[0]
      if (!token) {
        token = randomBytes(32).toString('hex')
        chats.set(token, { workspaceId, chatId })
      }
      return `http://127.0.0.1:${server.port}/chat/${token}`
    },
    /** A deleted chat's address stops answering. */
    forget(chatId: string): void {
      for (const [token, chat] of chats) if (chat.chatId === chatId) chats.delete(token)
    },
    async stop(): Promise<void> {
      chats.clear()
      await server?.stop(true)
      server = undefined
    },
  }
}

/** The desktop's own Roam session (local-agent/roam-routes.ts `RoamSession`), as attaching uses it. */
export type RoamMcpSession = Readonly<{
  call(
    op: string,
    input: unknown,
    signal: AbortSignal
  ): Promise<Readonly<{ ok: unknown }> | Readonly<{ error: Readonly<{ code: string }> }>>
  watch(
    op: string,
    input: unknown,
    handlers: Readonly<{
      event(value: unknown): void
      end(error?: Readonly<{ code: string }>): void
    }>
  ): () => void
}>

const ATTACH_MS = 60_000
const failed = (code = 'ended') => new Error(`ROAM_MCP_${code.toUpperCase()}`)

/**
 * Gives a chat its servers, or renews their addresses after the app restarted. Run it before the
 * chat's agent can start, once per app run: listing a chat's servers makes Roam start their programs.
 */
export async function attachRoamTools(
  roam: RoamMcpSession,
  chatId: string,
  wanted: readonly Readonly<{ name: string; url: string }>[]
): Promise<void> {
  const signal = AbortSignal.timeout(ATTACH_MS)
  const listed = Promise.withResolvers<unknown>()
  signal.addEventListener('abort', () => listed.reject(failed('timeout')), { once: true })
  const stop = roam.watch(
    'mcp.watch',
    { workspace: chatId },
    { event: listed.resolve, end: (error) => listed.reject(failed(error?.code)) }
  )
  const change = async (op: string, input: unknown) => {
    const answer = await roam.call(op, input, signal)
    if ('error' in answer) throw failed(answer.error.code)
  }
  try {
    const servers = record(await listed.promise)?.servers
    const there = Array.isArray(servers) ? servers.map(record) : []
    for (const { name, url } of wanted) {
      const transport = { kind: 'http', url }
      const mine = there.find((server) => server?.name === name && server.from === null)
      if (!mine) {
        await change('mcp.add', { workspace: chatId, name, transport })
      } else if (record(record(mine.connection)?.transport)?.url !== url) {
        await change('mcp.configure', { workspace: chatId, server: mine.server, transport })
      }
    }
  } finally {
    stop()
  }
}
