import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Socket } from 'node:net'
import type { Duplex } from 'node:stream'

import { decodeDevStreamRelayBase64 } from '../../../../../../packages/types/src/dev-runtime-video'
import { PEER_PREVIEW_MAX_CHUNK_BYTES } from '../../../../../../packages/types/src/peer-dev'
import type { PeerDevRequest } from '../../../../../../packages/types/src/peer-dev'
import type { PeerDevCaller } from '../../pi-device/direct-dev'

const IDLE_MS = 30_000
const IO_TIMEOUT_MS = 2_000
const READ_WAIT_MS = 750
const MAX_LEASES = 32
const MAX_PEER_LEASES = 8

export type PeerPreviewSelection = Readonly<{
  runtimeSessionId: string
  worktreeId: string
  listenerId: string
}>

export type PeerPreviewTarget = Readonly<{
  port: number
  current(): boolean
  connect?(signal: AbortSignal): Promise<Duplex>
}>

type Lease = {
  id: string
  peerId: string
  socket?: Duplex
  abort: AbortController
  current?: () => boolean
  expiresAt: number
  next: number
  exchanging: boolean
  /** The last exchange carried bytes to the server, so an upload may be under way. */
  sending: boolean
}

const error = (status: number, code: string) => ({ status, body: { code } })

function waitForOutput(socket: Duplex): Promise<void> {
  if (socket.readableLength || socket.readableEnded || socket.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    const timeout = setTimeout(done, READ_WAIT_MS)
    function done() {
      clearTimeout(timeout)
      socket.off('readable', done)
      socket.off('end', done)
      socket.off('close', done)
      resolve()
    }
    socket.once('readable', done)
    socket.once('end', done)
    socket.once('close', done)
  })
}

export function createPeerPreviewStream(input: {
  granted: (peerId: string) => boolean
  resolve: (selection: PeerPreviewSelection) => Promise<PeerPreviewTarget | undefined>
}) {
  const leases = new Map<string, Lease>()
  let sweep: ReturnType<typeof setInterval> | undefined

  function close(lease: Lease) {
    leases.delete(lease.id)
    lease.abort.abort()
    lease.socket?.destroy()
    if (!leases.size && sweep) {
      clearInterval(sweep)
      sweep = undefined
    }
  }

  function live(lease: Lease) {
    try {
      return (
        leases.has(lease.id) &&
        lease.expiresAt > Date.now() &&
        input.granted(lease.peerId) &&
        (lease.current?.() ?? true)
      )
    } catch {
      return false
    }
  }

  async function open(peerId: string, body: Record<string, unknown>) {
    const { runtimeSessionId, worktreeId, listenerId } = body
    if (
      Object.keys(body).length !== 3 ||
      typeof runtimeSessionId !== 'string' ||
      !runtimeSessionId ||
      runtimeSessionId.length > 256 ||
      typeof worktreeId !== 'string' ||
      !worktreeId ||
      worktreeId.length > 256 ||
      typeof listenerId !== 'string' ||
      !/^[a-f0-9]{64}$/.test(listenerId)
    )
      return error(400, 'invalid_preview')
    if (
      leases.size >= MAX_LEASES ||
      [...leases.values()].filter((lease) => lease.peerId === peerId).length >= MAX_PEER_LEASES
    )
      return error(429, 'busy')

    const lease: Lease = {
      id: randomUUID(),
      peerId,
      abort: new AbortController(),
      expiresAt: Date.now() + IDLE_MS,
      next: 0,
      exchanging: false,
      sending: false,
    }
    leases.set(lease.id, lease)
    sweep ??= setInterval(() => {
      for (const entry of leases.values()) if (!live(entry)) close(entry)
    }, 1_000).unref()
    const selection = { runtimeSessionId, worktreeId, listenerId }
    try {
      const target = await input.resolve(selection)
      if (target) lease.current = target.current
      if (
        !target ||
        !live(lease) ||
        !Number.isInteger(target.port) ||
        target.port < 1024 ||
        target.port > 65_535
      ) {
        close(lease)
        return error(404, 'preview_unavailable')
      }
      if (target.connect) {
        const stream = await target.connect(lease.abort.signal)
        lease.socket = stream
        stream.on('error', () => close(lease))
        if (!live(lease) || stream.destroyed) {
          close(lease)
          return error(404, 'preview_unavailable')
        }
      } else {
        const socket = new Socket({ allowHalfOpen: true })
        lease.socket = socket
        const connected = once(socket, 'connect', {
          signal: AbortSignal.any([lease.abort.signal, AbortSignal.timeout(IO_TIMEOUT_MS)]),
        })
        socket.on('error', () => close(lease))
        socket.connect({ host: '127.0.0.1', port: target.port })
        await connected
        socket.setNoDelay()
        const confirmed = await input.resolve(selection)
        if (!live(lease) || confirmed?.port !== target.port || confirmed.connect) {
          close(lease)
          return error(404, 'preview_unavailable')
        }
      }
      return { status: 200, body: { leaseId: lease.id } } as const
    } catch {
      close(lease)
      return error(503, 'preview_unavailable')
    }
  }

  async function exchange(lease: Lease, body: Record<string, unknown>) {
    const { sequence, data, eof, read } = body
    if (
      Object.keys(body).some(
        (key) => !['leaseId', 'sequence', 'data', 'eof', 'read'].includes(key)
      ) ||
      sequence !== lease.next ||
      (data !== undefined && typeof data !== 'string') ||
      (eof !== undefined && eof !== true) ||
      (read !== undefined && read !== false)
    )
      return error(409, 'invalid_preview_sequence')
    if (lease.exchanging) return error(429, 'busy')
    const socket = lease.socket
    if (!socket) return error(404, 'preview_unavailable')
    if ((data || eof) && socket.writableEnded) return error(409, 'preview_write_closed')
    let bytes: Uint8Array | undefined
    try {
      if (data) bytes = decodeDevStreamRelayBase64(data, PEER_PREVIEW_MAX_CHUNK_BYTES)
    } catch {
      return error(400, 'invalid_preview_bytes')
    }
    // A server answers a request once it has all of it. Holding every chunk of an upload for output
    // would send it at one chunk per wait, so only its first exchange, and the reads after it, wait.
    const uploading =
      bytes !== undefined && (lease.sending || bytes.length === PEER_PREVIEW_MAX_CHUNK_BYTES)
    lease.sending = bytes !== undefined
    lease.exchanging = true
    lease.next += 1
    lease.expiresAt = Date.now() + IDLE_MS
    const writeDeadline = setTimeout(() => close(lease), IO_TIMEOUT_MS).unref()
    try {
      if (bytes) {
        await new Promise<void>((resolve, reject) => {
          socket.write(bytes, (failure) => (failure ? reject(failure) : resolve()))
        })
      }
      if (eof) socket.end()
      clearTimeout(writeDeadline)
      if (read !== false && !uploading) await waitForOutput(socket)
      if (!live(lease)) {
        close(lease)
        return error(404, 'preview_unavailable')
      }
      const count =
        read === false ? 0 : Math.min(socket.readableLength, PEER_PREVIEW_MAX_CHUNK_BYTES)
      const chunk = count ? (socket.read(count) as Buffer | null) : null
      // Answered: what comes next is another request on this connection, not more of this one.
      if (chunk) lease.sending = false
      const end = (socket.readableEnded || socket.destroyed) && socket.readableLength === 0
      if (end && socket.writableEnded) close(lease)
      return {
        status: 200,
        body: { sequence, data: chunk?.toString('base64') ?? '', eof: end },
      }
    } catch {
      close(lease)
      return error(503, 'preview_unavailable')
    } finally {
      clearTimeout(writeDeadline)
      lease.exchanging = false
    }
  }

  return {
    async handle(request: PeerDevRequest, caller: PeerDevCaller) {
      if (caller.access !== 'full' || !input.granted(caller.peerId))
        return error(403, 'preview_grant_required')
      if (request.operation === 'peer.preview.open') return open(caller.peerId, request.body)
      const id = request.body.leaseId
      const lease = typeof id === 'string' ? leases.get(id) : undefined
      if (!lease || lease.peerId !== caller.peerId) return error(404, 'preview_unavailable')
      if (!live(lease)) {
        close(lease)
        return error(404, 'preview_unavailable')
      }
      if (request.operation === 'peer.preview.exchange') return exchange(lease, request.body)
      if (request.operation !== 'peer.preview.close' || Object.keys(request.body).length !== 1)
        return error(400, 'invalid_preview')
      close(lease)
      return { status: 200, body: { closed: true } }
    },
    detach(peerId?: string) {
      for (const lease of leases.values()) if (!peerId || lease.peerId === peerId) close(lease)
    },
  }
}
