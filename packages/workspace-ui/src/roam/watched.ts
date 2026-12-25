import type { RoamError } from '@adea-ai/types/roam/core'
import { createEffect, createSignal } from 'solid-js'

type Handlers<Event> = Readonly<{
  onEvent(event: Event): void
  onEnd?(error?: RoamError): void
}>

/**
 * A live Roam value as a signal: undefined until its first answer, and again whenever `start`
 * reads something new. `start` returns undefined while there is nothing to watch.
 */
export function createWatched<Event>(
  start: () => ((handlers: Handlers<Event>) => () => void) | undefined
) {
  const [value, setValue] = createSignal<Readonly<{ event: Event }> | undefined>()
  const [ended, setEnded] = createSignal(false)
  createEffect(start, (open) => {
    setValue(undefined)
    setEnded(false)
    let live = true
    const stop = open?.({
      onEvent: (event) => {
        if (live) setValue({ event })
      },
      onEnd: () => {
        if (live) setEnded(true)
      },
    })
    return () => {
      live = false
      stop?.()
    }
  })
  return { value: () => value()?.event, ended }
}
