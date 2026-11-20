// Whether the "Hate worktrees?" card is on screen. A modal that opens by itself (the first-run
// harness picker) waits until it closes, so the two never stack and neither covers the other.
import { createSignal, type Accessor } from 'solid-js'

// `ownedWrite`: a card takes its hold while it renders, inside its component's owner.
const [count, setCount] = createSignal(0, { ownedWrite: true })

/** True while a GitButler offer card is open. */
export const gitButlerOfferOpen: Accessor<boolean> = () => count() > 0

/** Marks a card open; the returned function marks it closed (once). */
export function holdGitButlerOfferOpen(): () => void {
  setCount((value) => value + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    setCount((value) => Math.max(0, value - 1))
  }
}
