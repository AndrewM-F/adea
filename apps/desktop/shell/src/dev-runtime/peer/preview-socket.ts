import { Duplex } from 'node:stream'
import { decodeDevStreamRelayBase64 } from '../../../../../../packages/types/src/dev-runtime-video'
import {
  PEER_PREVIEW_MAX_CHUNK_BYTES,
  type PeerDevRequest,
} from '../../../../../../packages/types/src/peer-dev'
import type { PeerPreviewSelection } from './preview-stream'

export type PreviewPeerCall = (request: PeerDevRequest) => Promise<unknown>

/** One request as its connection sees it: whether it is all written, and its answer all here. */
export type PreviewExchange = Readonly<{ written(): boolean; answered(): boolean }>

/** A connection an HTTP agent may use for one request after another. */
export type PreviewSocket = Duplex &
  Readonly<{
    /** The request it carries now: nothing is read for one still being written or fully answered. */
    carry(request: PreviewExchange): void
    /** The request it carries is all written: its answer may be waited for. */
    written(): void
    /** Whether the machine and the server still hold it, going by when it was last asked. */
    fresh(): boolean
    // What the agent calls on a connection it keeps, and on one it takes again.
    setKeepAlive(): void
    setTimeout(): void
    unref(): void
    ref(): void
  }>

/** Shorter than any usual server keeps a quiet connection, so a request never meets a closed one. */
const UNUSED_MS = 1_000
/** Well within the time the machine keeps a connection nobody asks about. */
const FRESH_MS = 15_000

type Write = { data?: Buffer; offset: number; done(error?: Error | null): void }

export async function openPreviewSocket(
  call: PreviewPeerCall,
  selection: PeerPreviewSelection,
  /** Called once the machine has let go of the connection, which is after this end closed. */
  released?: () => void
): Promise<PreviewSocket> {
  const opened = (await call({ v: 1, operation: 'peer.preview.open', body: selection })) as
    | { leaseId?: unknown }
    | undefined
  const leaseId = opened?.leaseId
  if (typeof leaseId !== 'string' || !/^[a-f0-9-]{36}$/.test(leaseId))
    throw new Error('The preview host returned an invalid connection.')

  let sequence = 0
  let reading = false
  let ended = false
  let running = false
  let sending = false
  let pending: Write | undefined
  let unused: ReturnType<typeof setTimeout> | undefined
  let carried: PreviewExchange | undefined
  let started = false
  let askedAt = Date.now()

  const written = () => !carried || (started && carried.written())
  const more = () =>
    pending !== undefined || (reading && !ended && written() && !carried?.answered())

  async function pump() {
    if (running || stream.destroyed) return
    running = true
    try {
      while (!stream.destroyed && more()) {
        const write = pending
        const chunk = write?.data?.subarray(
          write.offset,
          write.offset + PEER_PREVIEW_MAX_CHUNK_BYTES
        )
        // The host holds a read until output comes, and nothing comes before the rest of a request
        // that is waiting here or still on its way. Later chunks do read: a server may refuse an
        // upload early.
        const unsent =
          write?.data !== undefined &&
          (stream.writableLength > write.offset + (chunk?.length ?? 0) || !written())
        const read = reading && !ended && (sending || !unsent)
        askedAt = Date.now()
        sending = write?.data !== undefined
        const reply = (await call({
          v: 1,
          operation: 'peer.preview.exchange',
          body: {
            leaseId,
            sequence,
            ...(chunk?.length ? { data: chunk.toString('base64') } : {}),
            ...(write && !write.data ? { eof: true } : {}),
            ...(read ? {} : { read: false }),
          },
        })) as { sequence?: unknown; data?: unknown; eof?: unknown } | null
        if (stream.destroyed) return
        if (reply?.sequence !== sequence || typeof reply.eof !== 'boolean')
          throw new Error('The preview stream lost synchronization.')
        sequence += 1
        if (reply.data !== '') {
          const bytes = decodeDevStreamRelayBase64(reply.data, PEER_PREVIEW_MAX_CHUNK_BYTES)
          reading = stream.push(bytes)
          // The reader takes it in before more is asked for: after a whole answer nothing comes, and
          // a read held there would hold the next request too.
          await new Promise<void>((resolve) => setImmediate(resolve))
          if (stream.destroyed) return
        }
        if (reply.eof && !ended) {
          ended = true
          stream.push(null)
        }
        if (write) {
          write.offset += chunk?.length ?? 0
          if (!write.data || write.offset >= write.data.length) {
            pending = undefined
            write.done()
          }
        }
      }
    } catch {
      // The host may already have delivered a write whose reply was lost.
      stream.destroy(new Error('The connection to the preview host ended.'))
    } finally {
      running = false
    }
  }

  const stream = new Duplex({
    allowHalfOpen: true,
    read() {
      reading = true
      queueMicrotask(() => void pump())
    },
    write(data: Buffer, _encoding, done) {
      started = true
      pending = { data, offset: 0, done }
      queueMicrotask(() => void pump())
    },
    final(done) {
      pending = { offset: 0, done }
      queueMicrotask(() => void pump())
    },
    destroy(failure, done) {
      clearTimeout(unused)
      const write = pending
      pending = undefined
      write?.done(failure ?? new Error('The preview connection closed.'))
      void call({ v: 1, operation: 'peer.preview.close', body: { leaseId } })
        .catch(() => undefined)
        .then(released)
      done(failure)
    },
  })
  return Object.assign(stream, {
    carry(request: PreviewExchange) {
      carried = request
      started = false
      sending = false
    },
    written: () => void pump(),
    fresh: () => !ended && Date.now() - askedAt < FRESH_MS,
    setKeepAlive() {},
    setTimeout() {},
    unref() {
      unused ??= setTimeout(() => stream.destroy(), UNUSED_MS)
    },
    ref() {
      clearTimeout(unused)
      unused = undefined
    },
  })
}
