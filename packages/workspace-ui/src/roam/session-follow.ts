import type { RoamConnection, RoamError, RoamOpName } from '@adea-ai/types/roam/core'
import { createEffect, createSignal, type Accessor } from 'solid-js'

export type RoamFollowed<Value> = Readonly<{
  /** Undefined until the first event, and again when what is followed changes. */
  value: Accessor<Value | undefined>
  /** Why it ended; it does not come back until `retry`. */
  ended: Accessor<RoamError | true | undefined>
  retry(): void
}>

/** Follows one watch while its owner lives. Without an input nothing is followed. */
export function followRoamOp<Ops, Name extends RoamOpName<Ops, 'watch'>>(
  roam: Accessor<RoamConnection<Ops> | undefined>,
  op: Name,
  input: Accessor<(Ops[Name] extends { input: infer Input } ? Input : never) | undefined>
): RoamFollowed<Ops[Name] extends { event: infer Event } ? Event : never> {
  type Value = Ops[Name] extends { event: infer Event } ? Event : never
  const [value, setValue] = createSignal<Value | undefined>()
  const [ended, setEnded] = createSignal<RoamError | true | undefined>()
  const [round, setRound] = createSignal(0)
  // By its words: an input made again with the same content is the same watch.
  const key = () => {
    const now = input()
    return now === undefined ? undefined : JSON.stringify(now)
  }
  createEffect(
    () => [roam(), key(), round()] as const,
    ([connection, words]) => {
      setValue(undefined)
      setEnded(undefined)
      if (!connection || words === undefined) return
      let current = true
      const stop = connection.watch(op, JSON.parse(words), {
        onEvent: (event) => {
          if (current) setValue(() => event as Value)
        },
        onEnd: (error) => {
          if (current) setEnded(error ?? true)
        },
      })
      return () => {
        current = false
        stop()
      }
    }
  )
  return { value, ended, retry: () => setRound((count) => count + 1) }
}
