import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  Agent,
  createServer,
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough, type Duplex } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import {
  openPreviewSocket,
  type PreviewExchange,
  type PreviewPeerCall,
  type PreviewSocket,
} from './preview-socket'
import type { PeerPreviewSelection } from './preview-stream'

/** The connections a machine holds open for this app at once, all its previews together. */
const MAX_CONNECTIONS = 8
const SLOT_WAIT_MS = 30_000
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])
const HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]

function headersWithoutHop(source: IncomingHttpHeaders) {
  const headers = { ...source }
  const connection =
    headers.connection
      ?.toLowerCase()
      .split(',')
      .map((key) => key.trim()) ?? []
  for (const key of [...HOP_HEADERS, ...connection]) delete headers[key]
  return headers
}

/**
 * Shares out one machine's preview connections. A request past the limit waits for one to be let
 * go there, as a browser waits past its own limit; sent, the machine would refuse it.
 */
export function createPreviewSlots() {
  let held = 0
  const waiting = new Set<() => void>()
  return {
    /** Whether someone waits for a connection, so one nobody uses now must be let go. */
    wanted: () => waiting.size > 0,
    async take(signal: AbortSignal) {
      signal.throwIfAborted()
      if (held < MAX_CONNECTIONS) {
        held += 1
        return
      }
      await new Promise<void>((resolve, reject) => {
        const settle = (then: () => void) => {
          waiting.delete(enter)
          clearTimeout(timer)
          signal.removeEventListener('abort', leave)
          then()
        }
        const enter = () => settle(resolve)
        const leave = () => settle(() => reject(new Error('The preview connections are busy.')))
        const timer = setTimeout(leave, SLOT_WAIT_MS)
        signal.addEventListener('abort', leave)
        waiting.add(enter)
      })
    },
    release() {
      const [next] = waiting
      if (next) next()
      else held -= 1
    },
  }
}

/** What a request hands the connection it goes over. */
type PreviewOptions = Readonly<{ gone: AbortSignal; carried: PreviewExchange }>

export async function startDirectPreview(input: {
  call: PreviewPeerCall
  slots?: ReturnType<typeof createPreviewSlots>
  selection: PeerPreviewSelection
  guestPort: number
}) {
  if (!Number.isInteger(input.guestPort) || input.guestPort < 1024 || input.guestPort > 65_535)
    throw new Error('The preview port is invalid.')
  const hostname = `${randomBytes(16).toString('hex')}.localhost`
  const target = `localhost:${input.guestPort}`
  const targetOrigin = `http://localhost:${input.guestPort}`
  const connections = new Set<Duplex>()
  const slots = input.slots ?? createPreviewSlots()
  const stopping = new AbortController()
  let host = ''
  let origin = ''

  async function connect(gone: AbortSignal) {
    await slots.take(AbortSignal.any([stopping.signal, gone]))
    let stream: PreviewSocket
    try {
      stream = await openPreviewSocket(input.call, input.selection, slots.release)
    } catch (error) {
      slots.release()
      throw error
    }
    stream.on('error', () => undefined)
    if (stopping.signal.aborted) {
      stream.destroy()
      throw new Error('The preview listener closed.')
    }
    connections.add(stream)
    stream.once('close', () => connections.delete(stream))
    return stream
  }

  function accepts(req: IncomingMessage): boolean {
    return (
      !stopping.signal.aborted &&
      req.headers.host === host &&
      (req.headers.origin === undefined || req.headers.origin === origin) &&
      req.headers['sec-fetch-site'] !== 'cross-site' &&
      req.url?.startsWith('/') === true &&
      !req.url.startsWith('//') &&
      !req.url.includes('\\')
    )
  }

  function forwardingHeaders(req: IncomingMessage) {
    const headers = headersWithoutHop(req.headers)
    delete headers.referer
    delete headers.forwarded
    for (const key of Object.keys(headers)) if (key.startsWith('x-forwarded-')) delete headers[key]
    headers.host = target
    if (headers.origin) headers.origin = targetOrigin
    return headers
  }

  function redirect(location: string) {
    const resolved = new URL(location, targetOrigin)
    if (!LOOPBACK_NAMES.has(resolved.hostname) && !resolved.hostname.endsWith('.localhost'))
      return location
    if (
      resolved.origin !== targetOrigin &&
      resolved.origin !== `http://127.0.0.1:${input.guestPort}`
    )
      throw new Error('The preview tried to redirect to another local service.')
    return new URL(resolved.pathname + resolved.search + resolved.hash, origin).toString()
  }

  // A connection is used again for the next file, as a browser does: opening one costs the machine
  // more requests than the file, and it takes a limited number of them a minute.
  const agent = new Agent({ keepAlive: true })
  // The agent picks a connection for a request, kept or new, while the request is being made.
  let making: PreviewOptions
  const keep = agent.keepSocketAlive
  agent.keepSocketAlive = (stream) =>
    !slots.wanted() && (stream as unknown as PreviewSocket).fresh() && keep.call(agent, stream)
  const reuse = agent.reuseSocket
  agent.reuseSocket = (stream, upstream) => {
    ;(stream as unknown as PreviewSocket).carry(making.carried)
    reuse.call(agent, stream, upstream)
  }
  // This connector is mandatory. The HTTP client never dials the target
  // hostname itself: on this machine the same port could belong to another app.
  agent.createConnection = (_options, cb) => {
    const { gone, carried } = making
    void connect(gone).then(
      (stream) => {
        stream.carry(carried)
        cb?.(null, stream)
      },
      () => cb?.(new Error('Preview unavailable'), new PassThrough().destroy())
    )
    return undefined
  }

  const server = createServer({ headersTimeout: 5_000, maxHeaderSize: 16 * 1024 }, (req, res) => {
    if (!accepts(req) || req.method === 'CONNECT') {
      res.writeHead(403).end()
      return
    }
    const gone = new AbortController()
    let response: IncomingMessage | undefined
    let answered = false
    const carried: PreviewExchange = {
      written: () => upstream.writableEnded,
      answered: () => response?.complete === true,
    }
    making = { gone: gone.signal, carried }
    const upstream = request({
      agent,
      hostname: 'localhost',
      port: input.guestPort,
      method: req.method,
      path: req.url,
      headers: forwardingHeaders(req),
    })
    upstream.on('finish', () => (upstream.socket as unknown as PreviewSocket | null)?.written())
    upstream.on('response', (incoming) => {
      response = incoming
      response.once('end', () => (answered = true))
      try {
        const headers = headersWithoutHop(response.headers)
        for (const key of Object.keys(headers))
          if (key.startsWith('access-control-')) delete headers[key]
        if (headers.location) headers.location = redirect(headers.location)
        headers['referrer-policy'] = 'no-referrer'
        res.writeHead(response.statusCode ?? 502, headers)
        void pipeline(response, res).catch(() => res.destroy())
      } catch {
        response.destroy()
        res.writeHead(502).end()
      }
    })
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end()
      else res.destroy()
    })
    res.once('close', () => {
      gone.abort()
      if (!answered) upstream.destroy()
    })
    void pipeline(req, upstream).catch(() => upstream.destroy())
  })

  const clientSockets = new Set<Duplex>()
  let leftAt = Date.now()
  server.maxConnections = MAX_CONNECTIONS * 2
  server.on('connection', (socket) => {
    clientSockets.add(socket)
    socket.once('close', () => {
      clientSockets.delete(socket)
      leftAt = Date.now()
    })
  })
  server.on('upgrade', (req, socket, head) => {
    if (!accepts(req) || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    socket.pause()
    const gone = new AbortController()
    socket.once('close', () => gone.abort())
    void connect(gone.signal)
      .then((upstream) => {
        if (socket.destroyed) {
          upstream.destroy()
          return
        }
        socket.once('close', () => upstream.destroy())
        socket.once('error', () => upstream.destroy())
        upstream.once('close', () => socket.destroy())
        const headers: IncomingHttpHeaders = {
          ...forwardingHeaders(req),
          connection: 'Upgrade',
          upgrade: 'websocket',
        }
        const lines = Object.entries(headers).flatMap(([name, value]) =>
          value === undefined ? [] : [`${name}: ${Array.isArray(value) ? value.join(', ') : value}`]
        )
        upstream.write([`GET ${req.url} HTTP/1.1`, ...lines, '', ''].join('\r\n'))
        if (head.length) upstream.write(head)
        socket.pipe(upstream)
        upstream.pipe(socket)
      })
      .catch(() => socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'))
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  // Build the viewer origin from this listener's own loopback alias and bound port,
  // never an address, URL, or Host supplied by the peer or the incoming request.
  const viewerUrl = new URL('http://localhost')
  viewerUrl.hostname = hostname
  viewerUrl.port = String(port)
  host = viewerUrl.host
  origin = viewerUrl.origin
  server.unref()
  return {
    url: origin + '/',
    /** When the browser let go of it, or undefined while a page is connected. */
    unusedSince: () => (clientSockets.size === 0 ? leftAt : undefined),
    close() {
      stopping.abort()
      server.close()
      for (const socket of clientSockets) socket.destroy()
      agent.destroy()
      for (const stream of connections) stream.destroy()
    },
  }
}
