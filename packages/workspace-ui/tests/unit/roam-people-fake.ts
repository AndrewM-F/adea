import type { RoamConnection, RoamError, RoamWatchHandlers } from '@adea-ai/types/roam/core'

type Handler = (input: any, signal?: AbortSignal) => unknown
type Watch = Readonly<{
  op: string
  input: any
  handlers: RoamWatchHandlers<any>
  stopped(): boolean
}>

/** A Roam connection answered by the test. Every call and watch is kept in order. */
export function fakeRoam<Ops>(
  calls: Record<string, Handler>,
  onWatch: (watch: Watch) => void = () => {}
) {
  const made: { op: string; input: any }[] = []
  const watches: Watch[] = []
  const roam = {
    async call(op: string, input: unknown, options?: { signal?: AbortSignal }) {
      made.push({ op, input })
      const answer = calls[op]
      if (!answer) throw new Error(`Unexpected call: ${op}`)
      return answer(input, options?.signal)
    },
    watch(op: string, input: unknown, handlers: RoamWatchHandlers<any>) {
      let stopped = false
      const watch: Watch = { op, input, handlers, stopped: () => stopped }
      watches.push(watch)
      queueMicrotask(() => {
        if (!stopped) onWatch(watch)
      })
      return () => {
        stopped = true
      }
    },
  } as unknown as RoamConnection<Ops>
  return {
    roam,
    made,
    watches,
    live: (op: string) => watches.filter((each) => each.op === op && !each.stopped()),
    end(op: string, error?: RoamError) {
      for (const each of watches)
        if (each.op === op && !each.stopped()) each.handlers.onEnd?.(error)
    },
  }
}

export const settle = async (ms = 0) => {
  for (let index = 0; index < 10; index += 1) await new Promise((next) => setTimeout(next, ms / 10))
}
