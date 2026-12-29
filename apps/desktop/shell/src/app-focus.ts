/**
 * Which ADEA window is in front. When focus moves between two ADEA windows, the window that gets it
 * can report first and the one that lost it later (Linux). Only a blur from the window in front
 * means the app was left.
 */
export type AppFocus = {
  isFocused(): boolean
  focused(windowId: string): void
  blurred(windowId: string): void
  closed(windowId: string): void
}

export function createAppFocus(options: {
  initial: string
  onFocus: () => void
  onLeave: () => void
}): AppFocus {
  let front: string | undefined = options.initial
  const leave = (windowId: string) => {
    if (front !== windowId) return
    front = undefined
    options.onLeave()
  }
  return {
    isFocused: () => front !== undefined,
    focused(windowId) {
      front = windowId
      options.onFocus()
    },
    blurred: leave,
    closed: leave,
  }
}
