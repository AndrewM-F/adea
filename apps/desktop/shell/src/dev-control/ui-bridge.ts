// Shell-side coordinator for `ui.*` dev-control RPCs sent to the renderer over the existing
// shell↔renderer event stream (`gateway.publish` + `desktop_dev_control_reply`).
import { randomUUID } from 'node:crypto'

const DEV_CONTROL_UI_REQUEST_EVENT = 'adea:dev-control-request'

export type UiBridgeReply =
  | Readonly<{ requestId: string; ok: true; result: unknown }>
  | Readonly<{ requestId: string; ok: false; error: string }>

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export type DevControlUiBridge = Readonly<{
  request: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ) => Promise<unknown>
  handleReply: (reply: UiBridgeReply) => boolean
  pendingCount: () => number
  close: () => void
}>

/**
 * Bridges shell dev-control requests to the live renderer window.
 * Publishes `adea:dev-control-request` events and resolves when the renderer calls
 * `desktop_dev_control_reply` with the matching `requestId`.
 */
export function createDevControlUiBridge(input: {
  publish: (event: string, payload: unknown) => void
  defaultTimeoutMs?: number
}): DevControlUiBridge {
  const pending = new Map<string, PendingRequest>()
  const defaultTimeoutMs = input.defaultTimeoutMs ?? 10_000

  return {
    request: (method, params = {}, timeoutMs = defaultTimeoutMs) => {
      const requestId = randomUUID()
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId)
          reject(
            new Error(
              `Renderer did not reply to ${method} within ${timeoutMs}ms. Is the Adea (Dev) window open?`
            )
          )
        }, timeoutMs)
        pending.set(requestId, { resolve, reject, timer })
        input.publish(DEV_CONTROL_UI_REQUEST_EVENT, { requestId, method, params })
      })
    },

    handleReply: (reply) => {
      const entry = pending.get(reply.requestId)
      if (!entry) return false
      pending.delete(reply.requestId)
      clearTimeout(entry.timer)
      if (reply.ok) {
        entry.resolve(reply.result)
      } else {
        entry.reject(new Error(reply.error || 'Renderer UI command failed.'))
      }
      return true
    },

    pendingCount: () => pending.size,

    close: () => {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error('Dev control UI bridge closed.'))
        pending.delete(id)
      }
    },
  }
}
