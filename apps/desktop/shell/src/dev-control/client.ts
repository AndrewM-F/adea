// Client for the Adea (Dev) local control socket.
import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'

import {
  DEFAULT_CONTROL_TIMEOUT_MS,
  type DevControlError,
  type DevControlResponse,
} from './protocol'

export class DevControlClientError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'DevControlClientError'
    this.code = code
  }
}

export type DevControlCallOptions = Readonly<{
  timeoutMs?: number
}>

/**
 * Sends a single JSON-RPC request over the Unix domain socket and returns its result.
 */
export function callDevControl<T = unknown>(
  socketPath: string,
  method: string,
  params?: Record<string, unknown>,
  options: DevControlCallOptions = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS
  const id = randomUUID()
  const payload = `${JSON.stringify({ id, method, ...(params ? { params } : {}) })}\n`

  return new Promise<T>((resolve, reject) => {
    let settled = false
    let buffer = ''
    const socket = createConnection(socketPath)

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      fn()
    }

    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new DevControlClientError(
            'timeout',
            `Timed out after ${timeoutMs}ms waiting for ${method} on ${socketPath}`
          )
        )
      )
    }, timeoutMs)

    socket.setEncoding('utf8')
    socket.on('connect', () => {
      socket.write(payload)
    })
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newlineIndex = buffer.indexOf('\n')
      if (newlineIndex === -1) return
      const line = buffer.slice(0, newlineIndex).trim()
      if (!line) return
      let parsed: DevControlResponse
      try {
        parsed = JSON.parse(line) as DevControlResponse
      } catch {
        finish(() =>
          reject(
            new DevControlClientError('invalid_response', 'Control server returned invalid JSON.')
          )
        )
        return
      }
      if (parsed.ok) {
        finish(() => resolve(parsed.result as T))
      } else {
        const err: DevControlError = parsed.error ?? {
          code: 'unknown_error',
          message: 'Control request failed.',
        }
        finish(() => reject(new DevControlClientError(err.code, err.message)))
      }
    })
    socket.on('error', (error: NodeJS.ErrnoException) => {
      const code =
        error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 'not_running' : 'socket_error'
      const message =
        code === 'not_running'
          ? `Adea (Dev) control socket is not reachable at ${socketPath}. Is Adea (Dev) running?`
          : `Control socket error: ${error.message}`
      finish(() => reject(new DevControlClientError(code, message)))
    })
    socket.on('close', () => {
      finish(() =>
        reject(
          new DevControlClientError('connection_closed', 'Control socket closed before replying.')
        )
      )
    })
  })
}

export type WaitForReadyOptions = Readonly<{
  previousPid?: number
  timeoutMs?: number
  pollIntervalMs?: number
}>

/**
 * Waits until Adea (Dev)'s control socket responds to `dev.status` (and, if `previousPid` is given,
 * until a new shell PID answers).
 */
export async function waitForDevControlReady(
  socketPath: string,
  options: WaitForReadyOptions = {}
): Promise<Record<string, unknown>> {
  const timeoutMs = options.timeoutMs ?? 90_000
  const pollIntervalMs = options.pollIntervalMs ?? 400
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    try {
      const status = await callDevControl<Record<string, unknown>>(
        socketPath,
        'dev.status',
        undefined,
        {
          timeoutMs: 2_000,
        }
      )
      const pid = typeof status.pid === 'number' ? status.pid : undefined
      if (options.previousPid === undefined || (pid !== undefined && pid !== options.previousPid)) {
        return status
      }
    } catch {
      // Still restarting; retry until deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
  }
  throw new DevControlClientError(
    'restart_timeout',
    `Adea (Dev) did not become ready on ${socketPath} within ${Math.round(timeoutMs / 1000)}s.`
  )
}
