// A WebSocket client over a local socket (a Unix domain socket, or a Windows named pipe), the
// transport Codex's app-server listens on (`codex app-server --listen unix://`). Bun's WebSocket
// cannot dial a socket path, so this speaks the protocol itself: the HTTP upgrade, masked client
// frames, fragmented text messages, ping and close (RFC 6455). Text messages only; nothing here
// is exposed beyond the host.
import { randomBytes } from 'node:crypto'
import { connect, type Socket } from 'node:net'

export type LocalWebSocket = Readonly<{
  send(text: string): void
  close(): void
}>

/** The longest message accepted, so a misbehaving peer cannot grow the buffer without bound. */
const MESSAGE_MAX_BYTES = 32 * 1024 * 1024

export function connectLocalWebSocket(
  path: string,
  on: Readonly<{
    open: () => void
    message: (text: string) => void
    close: () => void
  }>
): LocalWebSocket {
  const socket: Socket = connect(path)
  let upgraded = false
  let closed = false
  let buffer: Buffer = Buffer.alloc(0)
  let parts: Buffer[] = []
  let partBytes = 0

  const frame = (opcode: number, payload: Buffer) => {
    if (closed) return
    const mask = randomBytes(4)
    const length = payload.length
    let head: Buffer
    if (length < 126) head = Buffer.from([0x80 | opcode, 0x80 | length])
    else if (length < 65_536) {
      head = Buffer.alloc(4)
      head[0] = 0x80 | opcode
      head[1] = 0x80 | 126
      head.writeUInt16BE(length, 2)
    } else {
      head = Buffer.alloc(10)
      head[0] = 0x80 | opcode
      head[1] = 0x80 | 127
      head.writeBigUInt64BE(BigInt(length), 2)
    }
    const body = Buffer.alloc(length)
    for (let index = 0; index < length; index++)
      body[index] = (payload[index] ?? 0) ^ (mask[index & 3] ?? 0)
    socket.write(Buffer.concat([head, mask, body]))
  }

  const end = () => {
    if (closed) return
    closed = true
    socket.destroy()
    on.close()
  }

  socket.on('connect', () => {
    socket.write(
      'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`
    )
  })
  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
    if (!upgraded) {
      const at = buffer.indexOf('\r\n\r\n')
      if (at < 0) {
        if (buffer.length > 16_384) end()
        return
      }
      if (!buffer.subarray(0, at).toString('latin1').startsWith('HTTP/1.1 101 ')) return end()
      upgraded = true
      buffer = buffer.subarray(at + 4)
      on.open()
    }
    for (;;) {
      if (closed || buffer.length < 2) return
      const first = buffer[0] ?? 0
      const second = buffer[1] ?? 0
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffer.length < 10) return
        const long = buffer.readBigUInt64BE(2)
        if (long > BigInt(MESSAGE_MAX_BYTES)) return end()
        length = Number(long)
        offset = 10
      }
      const masked = (second & 0x80) !== 0
      const maskAt = offset
      if (masked) offset += 4
      if (buffer.length < offset + length) return
      let payload = buffer.subarray(offset, offset + length)
      if (masked) {
        const key = buffer.subarray(maskAt, maskAt + 4)
        payload = Buffer.from(payload.map((byte, index) => byte ^ (key[index & 3] ?? 0)))
      }
      buffer = buffer.subarray(offset + length)
      if (opcode === 0x8) return end()
      if (opcode === 0x9) {
        frame(0xa, Buffer.from(payload))
        continue
      }
      if (opcode === 0xa) continue
      if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) return end()
      partBytes += payload.length
      if (partBytes > MESSAGE_MAX_BYTES) return end()
      parts.push(Buffer.from(payload))
      if (!fin) continue
      const text = Buffer.concat(parts).toString('utf8')
      parts = []
      partBytes = 0
      on.message(text)
    }
  })
  socket.on('close', end)
  socket.on('error', end)

  return {
    send: (text) => frame(0x1, Buffer.from(text, 'utf8')),
    close: () => {
      frame(0x8, Buffer.alloc(0))
      end()
    },
  }
}
