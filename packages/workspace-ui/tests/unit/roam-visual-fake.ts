/** A Roam connection that answers from the test: calls are recorded, watches are pushed by hand. */
import type { RoamConnection, RoamError } from '@adea-ai/types/roam/core'

type Handlers = { onEvent(event: never): void; onEnd?(error?: RoamError): void }

export function fakeRoam<Ops>(answers: Record<string, (input: never) => unknown> = {}) {
  const calls: { op: string; input: Record<string, unknown> }[] = []
  const watches = new Map<string, Handlers>()
  const roam = {
    async call(op: string, input: never) {
      calls.push({ op, input })
      return answers[op]?.(input) ?? null
    },
    watch(op: string, _input: unknown, handlers: Handlers) {
      watches.set(op, handlers)
      return () => {
        if (watches.get(op) === handlers) watches.delete(op)
      }
    },
  } as unknown as RoamConnection<Ops>
  return {
    roam,
    calls,
    made: (op: string) => calls.filter((call) => call.op === op).map(({ input }) => input),
    watching: (op: string) => watches.has(op),
    push: (op: string, event: unknown) => watches.get(op)?.onEvent(event as never),
    end: (op: string, error?: RoamError) => watches.get(op)?.onEnd?.(error),
  }
}
