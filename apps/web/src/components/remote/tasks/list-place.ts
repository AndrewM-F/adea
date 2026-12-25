import { useRouter } from '@tanstack/solid-router'
import { createEffect, onCleanup, onSettled } from 'solid-js'

/** How long a list may take to draw the rows above its place. */
const PLACING_MS = 1_000
/** What a person scrolls with. */
const SCROLLING = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

/** Where a list was left, and the steps of this tab's history it was shown at. */
type Left<View> = Readonly<{ steps: Set<unknown>; view: View; top: number }>

/**
 * Keeps a list's place while the person is on another page: Back to one of the steps it was shown
 * at finds it as it was, scrolled and narrowed the same. Opening the page anew starts at the top.
 */
export function createListPlace<View>() {
  let left: Left<View> | undefined
  return function useListPlace() {
    const { history } = useRouter()
    // oxlint-disable-next-line no-underscore-dangle -- the router's own name for a step
    const step = () => (history.location.state as { __TSR_key?: string }).__TSR_key
    const back = left?.steps.has(step()) ? left : undefined
    const steps = back?.steps ?? new Set<unknown>()
    let scroller: HTMLElement | undefined
    let top = back?.top ?? 0
    let placing = top > 0

    const place = () => {
      if (!placing || !scroller) return
      scroller.scrollTop = top
      if (scroller.scrollTop >= top - 1) placing = false
    }
    // The rows come in pages, each once the end of the last is near.
    const drawn = new MutationObserver(place)
    let giveUp: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      placing = false
      drawn.disconnect()
      clearTimeout(giveUp)
    }
    onCleanup(stop)
    onSettled(() => history.subscribe(() => steps.add(step())))
    steps.add(step())

    return {
      /** What `keep` was given when the list was left. */
      view: back?.view,
      /** The list's scroller, as its `ref`. */
      ref: (element: HTMLElement) => {
        scroller = element
        element.addEventListener('scroll', () => {
          if (!placing) top = element.scrollTop
        })
        for (const by of SCROLLING) element.addEventListener(by, stop, { passive: true })
      },
      /** Follows whether the list is on screen, and how it is narrowed. */
      keep: (shown: () => boolean, view: () => View) => {
        createEffect(shown, (on) => {
          if (!on || !placing || !scroller) return
          drawn.observe(scroller, { childList: true, subtree: true })
          giveUp = setTimeout(stop, PLACING_MS)
          place()
        })
        createEffect(view, (now) => {
          left = {
            steps,
            view: now,
            get top() {
              return top
            },
          }
        })
      },
    }
  }
}
