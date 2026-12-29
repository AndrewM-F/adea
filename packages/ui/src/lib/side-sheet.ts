import { createEffect, createSignal, onCleanup, untrack, type Accessor } from 'solid-js'

/**
 * One side sheet at a time. Runtime resources, Appearance and Customize Home each dock a sheet on
 * the window's end edge; opening one closes whichever other one was open, so two never stack.
 *
 * Each sheet registers with its own open state and a way to close it. The sheet that opened last
 * holds the edge; when another takes it, the previous one's `close` runs.
 */
// `ownedWrite`: a sheet that is removed while open lets go of the holder from its own cleanup.
const [holder, setHolder] = createSignal<symbol | undefined>(undefined, { ownedWrite: true })

export function exclusiveSideSheet(open: Accessor<boolean>, close: () => void): void {
  const id = Symbol('side-sheet')
  // Each effect tracks only its own trigger; the other value is a deliberate
  // point-in-time check, so it is read untracked.
  createEffect(open, (isOpen) => {
    if (isOpen) setHolder(id)
    else if (untrack(holder) === id) setHolder(undefined)
  })
  createEffect(
    holder,
    (current) => {
      if (current !== undefined && current !== id && untrack(open)) close()
    },
    { defer: true }
  )
  onCleanup(() => {
    if (untrack(holder) === id) setHolder(undefined)
  })
}

/** Closes the side sheet that is open, if one is: what opens next must not lie under it. */
export function closeSideSheet(): void {
  setHolder(Symbol('no-side-sheet'))
}
