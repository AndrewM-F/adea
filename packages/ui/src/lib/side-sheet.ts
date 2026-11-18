import { createEffect, createSignal, on, onCleanup, type Accessor } from 'solid-js'

/**
 * One side sheet at a time. Runtime resources, Appearance and Customize Home each dock a sheet on
 * the window's end edge; opening one closes whichever other one was open, so two never stack.
 *
 * Each sheet registers with its own open state and a way to close it. The sheet that opened last
 * holds the edge; when another takes it, the previous one's `close` runs.
 */
const [holder, setHolder] = createSignal<symbol>()

export function exclusiveSideSheet(open: Accessor<boolean>, close: () => void): void {
  const id = Symbol('side-sheet')
  createEffect(
    on(open, (isOpen) => {
      if (isOpen) setHolder(id)
      else if (holder() === id) setHolder(undefined)
    })
  )
  createEffect(
    on(
      holder,
      (current) => {
        if (current !== undefined && current !== id && open()) close()
      },
      { defer: true }
    )
  )
  onCleanup(() => {
    if (holder() === id) setHolder(undefined)
  })
}
