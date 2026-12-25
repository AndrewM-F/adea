// Pi Roam of a machine this app is paired with directly (`adea serve --listen --dev-runtime`, or
// another ADEA app), in the shape this machine's own Roam has. So a turn runs there or here through
// the same code. Each request is sealed to that one machine; nothing falls back to another.
import { createPeerRoamConnection } from '@adea-ai/api-client/roam-peer'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam'
import type { RoamSession } from '../local-agent/roam-routes'
import type { DirectMachines } from './direct-machines'

const errorOf = (error: unknown) =>
  error instanceof RoamError
    ? { code: error.code, ...(error.reason ? { reason: error.reason } : {}) }
    : { code: 'failed' }

/** The machine that runs an operation checks its name and input, so any name passes here. */
type Any<Kind extends object> = RoamConnection<Record<string, Readonly<{ input: unknown }> & Kind>>

export function createDirectRoam(
  machines: Pick<DirectMachines, 'peerDev' | 'usable'>,
  options: Readonly<{ busyMs?: number }> = {}
) {
  // One connection for each machine, so that its watches share one waiting request.
  const connections = new Map<string, ReturnType<typeof createPeerRoamConnection>>()

  /** That machine's Roam, or undefined once it was removed or revoked this app. Whether Roam is on
   * there is its own answer: `off`. After `unavailable` a call may have run: look, never resend. */
  function session(id: string): RoamSession | undefined {
    if (!machines.usable(id)) {
      connections.delete(id)
      return undefined
    }
    let connection = connections.get(id)
    if (!connection) {
      connection = createPeerRoamConnection({
        ...options,
        send: (request) => machines.peerDev(id, request),
      })
      connections.set(id, connection)
    }
    const calls = connection as unknown as Any<{ mode: 'call'; output: unknown }>
    const watches = connection as unknown as Any<{ mode: 'watch'; event: unknown }>
    return {
      call: async (op, input, signal) => {
        try {
          return { ok: await calls.call(op, input as never, { signal }) }
        } catch (error) {
          return { error: errorOf(error) }
        }
      },
      watch: (op, input, handlers) =>
        watches.watch(op, input as never, {
          onEvent: (event) => handlers.event(event),
          onEnd: (error) => handlers.end(error && errorOf(error)),
        }),
    }
  }

  return { session }
}
