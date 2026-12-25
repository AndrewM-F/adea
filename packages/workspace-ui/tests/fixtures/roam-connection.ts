import type { RoamConnection, RoamWatchHandlers } from '@adea-ai/types/roam/core'

type Handler = (input: never) => unknown

/** A connection answered by functions, which records its calls and lets a test send watch events. */
export function fakeRoam<Ops>(handlers: Record<string, Handler>) {
  const calls: { op: string; input: unknown }[] = []
  const watching = new Set<RoamWatchHandlers<unknown>>()
  const connection = {
    async call(op: string, input: unknown) {
      calls.push({ op, input })
      const handler = handlers[op]
      if (!handler) throw new Error(`No answer for ${op}`)
      return handler(input as never)
    },
    watch(_op: string, _input: unknown, events: RoamWatchHandlers<unknown>) {
      watching.add(events)
      return () => watching.delete(events)
    },
  } as unknown as RoamConnection<Ops>
  return {
    connection,
    calls,
    watching,
    emit: (event: unknown) => {
      for (const events of watching) events.onEvent(event)
    },
  }
}
