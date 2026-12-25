// Pi Roam of a machine this app is paired with directly (`adea serve --listen --dev-runtime`, or
// another ADEA app), in the shape this machine's own Roam has. So a turn runs there or here through
// the same code. Each request is sealed to that one machine; nothing falls back to another.
import { join } from 'node:path'

import { createPeerRoamConnection } from '@adea-ai/api-client/roam-peer'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam'

import type { RoamSetupStatus } from '../../../../../packages/types/src/roam/setup'
import type { RoamSession } from '../local-agent/roam-routes'
import { createRoamTurns, type RoamTurns } from '../local-agent/roam-turns'
import type { DirectMachines } from './direct-machines'

const errorOf = (error: unknown) =>
  error instanceof RoamError
    ? { code: error.code, ...(error.reason ? { reason: error.reason } : {}) }
    : { code: 'failed' }

/** The machine that runs an operation checks its name and input, so any name passes here. */
type Any<Kind extends object> = RoamConnection<Record<string, Readonly<{ input: unknown }> & Kind>>

/**
 * That Roam for ADEA's own turns, which must not end because the link did: the machine would stop a
 * run nobody follows for a minute. So an ask leaves its run going, and only closing it, which is how
 * a turn is stopped, asks once more under the same request id to stop it.
 */
function forTurns(roam: RoamSession): RoamSession {
  return {
    call: roam.call,
    watch(op, input, handlers) {
      if (op !== 'sessions.ask') return roam.watch(op, input, handlers)
      const ask = input as Readonly<Record<string, unknown>>
      const leave = roam.watch(op, { ...ask, onCancel: 'leave' }, handlers)
      return () => {
        leave()
        // Once the machine has taken it, letting go of it is what stops the run or the message.
        const taken = Promise.withResolvers<void>()
        const close = roam.watch(
          op,
          { ...ask, onCancel: 'stop' },
          { event: () => taken.resolve(), end: () => taken.resolve() }
        )
        void taken.promise.then(close)
      }
    },
  }
}

/** How long a machine may take to say whether its Roam takes a new chat. */
const READY_MS = 5_000

export function createDirectRoam(
  machines: Pick<DirectMachines, 'peerDev' | 'usable'>,
  options: Readonly<{ busyMs?: number; readyMs?: number }> = {}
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

  /** Whether that machine's Roam is on and has a model for new chats. */
  function ready(id: string): Promise<boolean> {
    const roam = session(id)
    if (!roam) return Promise.resolve(false)
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const timer = setTimeout(() => resolve(false), options.readyMs ?? READY_MS)
    const stop = roam.watch(
      'setup.status',
      {},
      {
        event: (event) => {
          const status = event as RoamSetupStatus
          if (status.ready) resolve(status.model?.offered === true)
        },
        end: () => resolve(false),
      }
    )
    return promise.finally(() => {
      clearTimeout(timer)
      stop()
    })
  }

  return { session, ready }
}

/** Agent turns in the Roam of paired machines. What is kept of them stays on this one, in a folder
 * for each machine: a conversation has its own Roam session on every machine it ran on. */
export function createPairedRoamTurns(
  options: Readonly<{
    machines: Pick<DirectMachines, 'peerDev' | 'usable'>
    dir: string
    log?: (line: string) => void
  }>
) {
  const direct = createDirectRoam(options.machines)
  const turns = new Map<string, RoamTurns>()
  return {
    ready: direct.ready,
    at(machineId: string): RoamTurns {
      let there = turns.get(machineId)
      if (!there) {
        there = createRoamTurns({
          dir: join(options.dir, machineId),
          // A paired machine has one Roam, so the machine stands where a workspace does here.
          current: () => machineId,
          session: (id) => {
            const roam = direct.session(id)
            return roam && forTurns(roam)
          },
          ...(options.log ? { log: options.log } : {}),
        })
        turns.set(machineId, there)
      }
      return there
    },
  }
}
