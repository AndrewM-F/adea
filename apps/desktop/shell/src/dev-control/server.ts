// Owner-only Unix domain socket server for the Adea (Dev) control plane.
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'

import {
  MAX_CONTROL_REQUEST_BYTES,
  parseControlRequest,
  type DevControlHandlers,
  type DevControlResponse,
} from './protocol'

const CONNECTION_IDLE_TIMEOUT_MS = 60_000

export type DevControlServer = Readonly<{
  socketPath: string
  /** Runs a method in this process, for the app's own window; undefined when it does not exist. */
  call: (method: string, params?: Record<string, unknown>) => unknown
  close: () => void
}>

function isNamedPipe(path: string): boolean {
  return path.startsWith('\\\\.\\pipe\\')
}

function writeResponse(socket: Socket, response: DevControlResponse): void {
  if (socket.destroyed || !socket.writable) return
  try {
    socket.write(`${JSON.stringify(response)}\n`)
  } catch {
    // Client disconnected before reply flushed.
  }
}

/**
 * Starts the local developer control server on `socketPath`.
 * Call only in developer builds (`ADEA_CLIENT_DEV_URL` / `isDeveloperApp`).
 */
export function serveDevControl(
  socketPath: string,
  handlers: DevControlHandlers,
  options: Readonly<{ log?: (line: string) => void }> = {}
): DevControlServer {
  let closed = false
  const log = options.log ?? (() => {})

  async function handleLine(socket: Socket, line: string): Promise<void> {
    const parsed = parseControlRequest(line)
    if ('code' in parsed) {
      writeResponse(socket, { id: '0', ok: false, error: parsed })
      return
    }
    const handler = handlers[parsed.method]
    if (!handler) {
      writeResponse(socket, {
        id: parsed.id,
        ok: false,
        error: {
          code: 'method_not_found',
          message: `Unknown dev control method: ${parsed.method}`,
        },
      })
      return
    }
    try {
      const result = await handler(parsed.params ?? {})
      writeResponse(socket, { id: parsed.id, ok: true, result })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code =
        error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'handler_error'
      writeResponse(socket, { id: parsed.id, ok: false, error: { code, message } })
    }
  }

  const server: Server = createServer((socket) => {
    socket.setEncoding('utf8')
    socket.setTimeout(CONNECTION_IDLE_TIMEOUT_MS, () => socket.destroy())
    socket.on('error', () => socket.destroy())

    let buffer = ''
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (Buffer.byteLength(buffer) > MAX_CONTROL_REQUEST_BYTES) {
        writeResponse(socket, {
          id: '0',
          ok: false,
          error: { code: 'payload_too_large', message: 'Control request exceeds 256 KB limit.' },
        })
        socket.destroy()
        return
      }
      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).trim()
        buffer = buffer.slice(newlineIndex + 1)
        if (line !== '') {
          void handleLine(socket, line)
        }
        newlineIndex = buffer.indexOf('\n')
      }
    })
  })

  server.on('error', (error) => {
    log(`dev-control: server error: ${error.message}`)
  })

  if (!isNamedPipe(socketPath)) {
    try {
      mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })
      rmSync(socketPath, { force: true })
    } catch {
      // Handled when bind attempts to listen.
    }
  }

  server.listen(socketPath, () => {
    if (!isNamedPipe(socketPath)) {
      try {
        chmodSync(socketPath, 0o600)
      } catch {
        // Best-effort owner-only permissions.
      }
    }
    log(`dev-control: listening on ${socketPath}`)
  })

  return {
    socketPath,
    call: (method, params = {}) => handlers[method]?.(params),
    close: () => {
      if (closed) return
      closed = true
      try {
        server.close()
      } catch {
        // Already closed.
      }
      if (!isNamedPipe(socketPath)) {
        try {
          rmSync(socketPath, { force: true })
        } catch {
          // Already removed.
        }
      }
    },
  }
}
