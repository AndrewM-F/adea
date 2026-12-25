// A Roam connection a test holds both ends of.
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'

type Handlers = { onEvent(event: unknown): void; onEnd?(error?: RoamError): void }
type Watch = { op: string; input: unknown; handlers: Handlers; stopped: boolean }

export function fakeRoam<Ops>(
  answers: Readonly<Record<string, (input: never, signal?: AbortSignal) => unknown>> = {}
) {
  const calls: { op: string; input: unknown }[] = []
  const watches: Watch[] = []
  const connection = {
    call: async (op: string, input: unknown, options?: { signal?: AbortSignal }) => {
      calls.push({ op, input })
      const answer = answers[op]
      if (!answer) throw new RoamError('unknown_op')
      return answer(input as never, options?.signal)
    },
    watch: (op: string, input: unknown, handlers: Handlers) => {
      const watch: Watch = { op, input, handlers, stopped: false }
      watches.push(watch)
      return () => {
        watch.stopped = true
      }
    },
  } as unknown as RoamConnection<Ops>
  const open = (op: string) => watches.filter((watch) => watch.op === op && !watch.stopped)
  return {
    connection,
    calls,
    open,
    /** Sends `event` on every open watch of `op`, or on those `where` picks. */
    emit: (op: string, event: unknown, where: (input: never) => boolean = () => true) => {
      for (const watch of open(op)) if (where(watch.input as never)) watch.handlers.onEvent(event)
    },
    end: (op: string, error?: RoamError) => {
      for (const watch of open(op)) {
        watch.stopped = true
        watch.handlers.onEnd?.(error)
      }
    },
  }
}
