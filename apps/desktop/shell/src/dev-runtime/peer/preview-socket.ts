import { Duplex } from 'node:stream'
import { decodeDevStreamRelayBase64 } from '../../../../../../packages/types/src/dev-runtime-video'
import {
  PEER_PREVIEW_MAX_CHUNK_BYTES,
  type PeerDevRequest,
} from '../../../../../../packages/types/src/peer-dev'
import type { PeerPreviewSelection } from './preview-stream'

export type PreviewPeerCall = (request: PeerDevRequest) => Promise<unknown>

type Write = { data?: Buffer; offset: number; done(error?: Error | null): void }

export async function openPreviewSocket(
  call: PreviewPeerCall,
  selection: PeerPreviewSelection
): Promise<Duplex> {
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
  let pending: Write | undefined

  async function pump() {
    if (running || socket.destroyed) return
    running = true
    try {
      while (!socket.destroyed && (pending || (reading && !ended))) {
        const write = pending
        const chunk = write?.data?.subarray(
          write.offset,
          write.offset + PEER_PREVIEW_MAX_CHUNK_BYTES
        )
        const reply = (await call({
          v: 1,
          operation: 'peer.preview.exchange',
          body: {
            leaseId,
            sequence,
            ...(chunk?.length ? { data: chunk.toString('base64') } : {}),
            ...(write && !write.data ? { eof: true } : {}),
            ...(reading && !ended ? {} : { read: false }),
          },
        })) as { sequence?: unknown; data?: unknown; eof?: unknown } | null
        if (socket.destroyed) return
        if (reply?.sequence !== sequence || typeof reply.eof !== 'boolean')
          throw new Error('The preview stream lost synchronization.')
        sequence += 1
        if (reply.data !== '') {
          const bytes = decodeDevStreamRelayBase64(reply.data, PEER_PREVIEW_MAX_CHUNK_BYTES)
          reading = socket.push(bytes)
        }
        if (reply.eof && !ended) {
          ended = true
          socket.push(null)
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
      socket.destroy(new Error('The connection to the preview host ended.'))
    } finally {
      running = false
    }
  }

  const socket = new Duplex({
    allowHalfOpen: true,
    read() {
      reading = true
      queueMicrotask(() => void pump())
    },
    write(data: Buffer, _encoding, done) {
      pending = { data, offset: 0, done }
      queueMicrotask(() => void pump())
    },
    final(done) {
      pending = { offset: 0, done }
      queueMicrotask(() => void pump())
    },
    destroy(failure, done) {
      const write = pending
      pending = undefined
      write?.done(failure ?? new Error('The preview connection closed.'))
      void call({ v: 1, operation: 'peer.preview.close', body: { leaseId } }).catch(() => undefined)
      done(failure)
    },
  })
  return socket
}
