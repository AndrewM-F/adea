import type { RoamConnection, RoamError, RoamOpName } from '@adea-ai/types/roam/core'
import { createEffect, createSignal, type Accessor } from 'solid-js'

/** A watch's newest value while its input is set. A value whose watch failed is dropped: access to it
 * may be what ended. */
export function createRoamValue<Ops, Name extends RoamOpName<Ops, 'watch'>>(
  roam: () => RoamConnection<Ops>,
  op: Name,
  input: () => (Ops[Name] extends { input: infer Input } ? Input : never) | undefined
) {
  type Value = Ops[Name] extends { event: infer Event } ? Event : never
  const [value, setValue] = createSignal<{ is: Value } | undefined>(undefined)
  const [error, setError] = createSignal<RoamError | undefined>(undefined)
  const [attempt, setAttempt] = createSignal(0)
  const asked = () => {
    const now = input()
    return now === undefined ? undefined : JSON.stringify(now)
  }
  createEffect(
    () => [roam(), asked(), attempt()] as const,
    ([connection, text]) => {
      setValue(undefined)
      setError(undefined)
      if (text === undefined) return undefined
      let open = true
      const stop = connection.watch(op, JSON.parse(text), {
        onEvent: (event) => open && setValue({ is: event as Value }),
        onEnd: (reason) => {
          if (!open || !reason) return
          setValue(undefined)
          setError(() => reason)
        },
      })
      return () => {
        open = false
        stop()
      }
    }
  )
  return {
    value: (() => value()?.is) as Accessor<Value | undefined>,
    error,
    retry: () => setAttempt((count) => count + 1),
  }
}
