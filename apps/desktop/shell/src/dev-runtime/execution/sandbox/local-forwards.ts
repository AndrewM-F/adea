import { once } from 'node:events'
import { connect as dial, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'

/** A server in a session's sandbox, and how this computer reaches it. */
export type GuestServer = Readonly<{
  id: string
  port: number
  current(): boolean
  connect(signal: AbortSignal): Promise<Duplex>
}>

export type LocalForward = Readonly<{ guestPort: number; hostPort: number }>

type Forward = {
  server: GuestServer
  hostPort: number
  listeners: readonly Server[]
  sockets: Set<Socket>
  idleSince: number
}

/** Each connection is one `sbx exec`; the provider refuses more than eight starting at once. */
const MAX_STARTING = 6
const MAX_SOCKETS = 64
const LISTING_MS = 2_000
const IDLE_MS = 10 * 60_000
const SWEEP_MS = 60_000

const LOOPBACKS = ['127.0.0.1', '::1'] as const

/** Whether another program answers there: a second bind can succeed beside a wildcard listener. */
function answers(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = dial({ host, port })
    const done = (answered: boolean) => {
      socket.destroy()
      resolve(answered)
    }
    socket.setTimeout(500, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/** Listens on both loopback addresses, so `localhost` is this forward whichever a browser picks. */
async function listen(
  port: number,
  accept: (socket: Socket) => void
): Promise<Readonly<{ port: number; listeners: readonly Server[] }> | undefined> {
  if (port !== 0) for (const host of LOOPBACKS) if (await answers(host, port)) return undefined
  const listeners: Server[] = []
  let bound = port
  for (const host of LOOPBACKS) {
    const server = createServer({ allowHalfOpen: true }, accept)
    server.maxConnections = MAX_SOCKETS
    try {
      server.listen({ host, port: bound, exclusive: true })
      await once(server, 'listening')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // A computer without IPv6 has only the first.
      if (listeners.length > 0 && (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT')) break
      for (const open of listeners) open.close()
      return undefined
    }
    server.on('error', () => undefined)
    server.unref()
    listeners.push(server)
    bound = (server.address() as AddressInfo).port
  }
  return { port: bound, listeners }
}

/**
 * Serves the servers of a session's sandbox on this computer's loopback, for the session's browser
 * lanes. A server keeps its port number where it is free here, so a page's own `localhost`
 * addresses still work; the one asked for gets another port when it is not.
 */
export function createLocalForwards(input: {
  /** The session's servers now; rejects when its sandbox does not run. */
  servers(sessionId: string): Promise<readonly GuestServer[]>
}) {
  const sessions = new Map<string, Map<number, Forward>>()
  const listings = new Map<string, { at: number; servers: Promise<readonly GuestServer[]> }>()
  const turns = new Map<string, Promise<unknown>>()
  const waiting: (() => void)[] = []
  let starting = 0
  let sweep: ReturnType<typeof setInterval> | undefined
  let disposed = false

  function close(sessionId: string, guestPort: number) {
    const forwards = sessions.get(sessionId)
    const forward = forwards?.get(guestPort)
    if (!forwards || !forward) return
    forwards.delete(guestPort)
    for (const listener of forward.listeners) listener.close()
    for (const socket of forward.sockets) socket.destroy()
    if (forwards.size === 0) sessions.delete(sessionId)
    if (sessions.size === 0 && sweep) {
      clearInterval(sweep)
      sweep = undefined
    }
  }

  function sweepIdle() {
    for (const [sessionId, forwards] of sessions)
      for (const [guestPort, forward] of forwards)
        if (
          !forward.server.current() ||
          (forward.sockets.size === 0 && Date.now() - forward.idleSince > IDLE_MS)
        )
          close(sessionId, guestPort)
  }

  function listed(sessionId: string, fresh = false): Promise<readonly GuestServer[]> {
    const known = listings.get(sessionId)
    if (!fresh && known && Date.now() - known.at < LISTING_MS) return known.servers
    const servers = input.servers(sessionId)
    const listing = { at: Date.now(), servers }
    listings.set(sessionId, listing)
    const forget = () => {
      if (listings.get(sessionId) === listing) listings.delete(sessionId)
    }
    void servers.then(() => setTimeout(forget, LISTING_MS).unref(), forget)
    return servers
  }

  async function started(server: GuestServer, signal: AbortSignal): Promise<Duplex> {
    if (starting >= MAX_STARTING) await new Promise<void>((resolve) => waiting.push(resolve))
    else starting += 1
    try {
      signal.throwIfAborted()
      return await server.connect(signal)
    } finally {
      const next = waiting.shift()
      if (next) next()
      else starting -= 1
    }
  }

  async function guestStream(sessionId: string, forward: Forward, signal: AbortSignal) {
    const { server } = forward
    try {
      return await started(server, signal)
    } catch (error) {
      signal.throwIfAborted()
      // A dev server that started again is another listener on the same port.
      const now = (await listed(sessionId, forward.server === server)).find(
        (entry) => entry.port === server.port
      )
      if (!now || now.id === server.id) throw error
      forward.server = now
      return started(now, signal)
    }
  }

  function accept(sessionId: string, forward: Forward, socket: Socket) {
    const gone = new AbortController()
    forward.sockets.add(socket)
    socket.once('close', () => {
      gone.abort()
      forward.sockets.delete(socket)
      forward.idleSince = Date.now()
    })
    socket.on('error', () => socket.destroy())
    socket.pause()
    guestStream(sessionId, forward, gone.signal).then(
      (guest) => {
        if (socket.destroyed) {
          guest.destroy()
          return
        }
        guest.on('error', () => socket.destroy())
        guest.once('close', () => socket.destroy())
        socket.once('close', () => guest.destroy())
        socket.pipe(guest)
        guest.pipe(socket)
      },
      () => socket.destroy()
    )
  }

  async function add(sessionId: string, server: GuestServer, anyPort: boolean) {
    const made: Forward = {
      server,
      hostPort: 0,
      listeners: [],
      sockets: new Set(),
      idleSince: Date.now(),
    }
    const onSocket = (socket: Socket) => accept(sessionId, made, socket)
    let opened = await listen(server.port, onSocket)
    // The port given for one address can be taken on the other.
    for (let attempts = anyPort ? 5 : 0; !opened && attempts > 0; attempts -= 1)
      opened = await listen(0, onSocket)
    if (!opened) return
    if (disposed || !server.current()) {
      for (const listener of opened.listeners) listener.close()
      return
    }
    made.hostPort = opened.port
    made.listeners = opened.listeners
    const forwards = sessions.get(sessionId) ?? new Map<number, Forward>()
    forwards.set(server.port, made)
    sessions.set(sessionId, forwards)
    sweep ??= setInterval(sweepIdle, SWEEP_MS)
    sweep.unref()
  }

  async function openNow(sessionId: string, wanted: number): Promise<readonly LocalForward[]> {
    if (disposed) return []
    const opened = () => [...(sessions.get(sessionId) ?? [])]
    const answer = () => opened().map(([guestPort, { hostPort }]) => ({ guestPort, hostPort }))
    // One read that fails takes no page away: a connection checks the sandbox again.
    const servers = await listed(sessionId).catch(() => undefined)
    if (!servers) return answer()
    for (const guestPort of sessions.get(sessionId)?.keys() ?? []) {
      const server = servers.find((entry) => entry.port === guestPort)
      const known = sessions.get(sessionId)?.get(guestPort)
      if (server && known) known.server = server
      else close(sessionId, guestPort)
    }
    // Nothing opens here for an address that is not the sandbox's.
    if (
      servers.some((entry) => entry.port === wanted) ||
      opened().some(([, entry]) => entry.hostPort === wanted)
    )
      for (const server of servers)
        if (!sessions.get(sessionId)?.has(server.port))
          await add(sessionId, server, server.port === wanted)
    return answer()
  }

  return {
    /** The session's forwards after opening `wanted`, a port of its sandbox or one opened here. */
    open(sessionId: string, wanted: number): Promise<readonly LocalForward[]> {
      const next = (turns.get(sessionId) ?? Promise.resolve()).then(() =>
        openNow(sessionId, wanted)
      )
      const turn = next.catch(() => undefined)
      turns.set(sessionId, turn)
      void turn.then(() => {
        if (turns.get(sessionId) === turn) turns.delete(sessionId)
      })
      return next
    },
    dispose() {
      disposed = true
      for (const [sessionId, forwards] of sessions)
        for (const guestPort of forwards.keys()) close(sessionId, guestPort)
    },
  }
}
