import { useRouter } from '@tanstack/solid-router'
import { createEffect, onCleanup, onSettled } from 'solid-js'

/** How long a list may take to draw the rows above its place. */
const PLACING_MS = 1_000
/** How long a turned device may take to settle on its new size. */
const TURNING_MS = 500
/** What a person scrolls with. */
const SCROLLING = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

/** Where a list was left, and the steps of this tab's history it was shown at. */
type Left<View> = Readonly<{ steps: Set<unknown>; view: View; top: number }>

/**
 * Keeps the row with the keyboard in view when the device is turned or the window made narrower.
 * A change of height alone is left be: a phone's address bar makes one while the person scrolls.
 */
function followTurns(element: HTMLElement): () => void {
  let width = element.clientWidth
  let turnedAt = Number.NEGATIVE_INFINITY
  const resized = new ResizeObserver(() => {
    if (element.clientWidth !== width) turnedAt = performance.now()
    width = element.clientWidth
    if (performance.now() - turnedAt > TURNING_MS) return
    const { activeElement } = document
    if (activeElement && element.contains(activeElement))
      activeElement.scrollIntoView({ block: 'nearest' })
  })
  resized.observe(element)
  return () => resized.disconnect()
}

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
    let list: HTMLElement | undefined
    let around: HTMLElement | undefined
    /** What scrolls at the window's size now. */
    const scroller = () => (around && getComputedStyle(around).overflowY === 'auto' ? around : list)
    let top = back?.top ?? 0
    let placing = top > 0

    const place = () => {
      const pane = placing ? scroller() : undefined
      if (!pane) return
      pane.scrollTop = top
      if (pane.scrollTop >= top - 1) placing = false
    }
    // The rows come in pages, each once the end of the last is near.
    const drawn = new MutationObserver(place)
    let giveUp: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      placing = false
      drawn.disconnect()
      clearTimeout(giveUp)
    }
    const turns: Array<() => void> = []
    const listeners: AbortController[] = []
    onCleanup(() => {
      stop()
      for (const forget of turns) forget()
      for (const listening of listeners) listening.abort()
    })
    onSettled(() => history.subscribe(() => steps.add(step())))
    steps.add(step())

    const follow = (element: HTMLElement) => {
      turns.push(followTurns(element))
      const listening = new AbortController()
      listeners.push(listening)
      const options = { passive: true, signal: listening.signal }
      element.addEventListener(
        'scroll',
        () => {
          if (!placing) top = element.scrollTop
        },
        options
      )
      for (const by of SCROLLING) element.addEventListener(by, stop, options)
    }

    return {
      /** What `keep` was given when the list was left. */
      view: back?.view,
      /** The list's scroller, as its `ref`. */
      ref: (element: HTMLElement) => follow((list = element)),
      /** What scrolls instead of the list where the window leaves the list no room, as its `ref`. */
      aroundRef: (element: HTMLElement) => follow((around = element)),
      /** Follows whether the list is on screen, and how it is narrowed. */
      keep: (shown: () => boolean, view: () => View) => {
        createEffect(shown, (on) => {
          if (!on || !placing) return
          if (list) drawn.observe(list, { childList: true, subtree: true })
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
