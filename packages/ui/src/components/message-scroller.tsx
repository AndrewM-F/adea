import { History as LucideHistory } from '@lucide/solid'
import type { JSX } from '@solidjs/web'
import {
  MessageScroller as SharedMessageScroller,
  type MessageScrollerProps,
} from '@adea-ai/ui/components/composites/message-scroller'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { fastIcon } from '@adea-ai/ui/lib/fast-icon'
import {
  children as resolveChildren,
  createEffect,
  createSignal,
  omit,
  onCleanup,
  Show,
} from 'solid-js'
import {
  anchorTrackChanged,
  beginScrollAnchor,
  refreshAnchorTrack,
  restoreScrollAnchor,
  type TrackedScrollAnchor,
} from '../lib/message-scroller-anchor'

const History = fastIcon(LucideHistory)

/** How far from the top counts as "reached the top", in px. */
const TOP_MARGIN = 160

/**
 * The shared `MessageScroller`, with its transcript built once and its
 * "Load earlier" anchor kept off the full-turn scan.
 *
 * The shared surface it wraps reads `children` twice (once to decide between
 * the transcript and its empty state, once to render it). A JSX child is a
 * getter, so each read built the whole transcript: every row twice, one copy
 * never attached to the document but kept alive and updated by the reactive
 * graph for as long as the conversation stayed open. Resolving the children
 * here hands both reads the same nodes.
 *
 * The children always resolve to an array, so the shared surface never takes
 * a transcript that renders nothing for an empty one (it never did: the
 * getter it read before was always truthy).
 *
 * A view kept behind the one showing skips its layout and reports no resize. A
 * panel closed meanwhile rewraps the rows, the browser moves the offset up to
 * the shorter end, and nothing moves it back. So a reader who was at the end is
 * put there again when the transcript shows.
 *
 * The shared surface also owns the "Load earlier" control and anchors the
 * reader by marking the turns around the viewport. Its capture walks every
 * `[data-anchor-id]` turn from the top of the transcript and measures each one
 * until it reaches the viewport, then repeats the full query and measurement
 * on every mutation, resize and settle while the load is open. On a long
 * history that is thousands of layout reads per restore. The wrapper renders
 * the same control and runs the same load lifecycle with the shared surface's
 * history loading disabled, using an anchor that indexes the current turns
 * once and finds the viewport's first turn by flow order. The contract (the
 * 8 turns above / 12 below window, the same mutation/resize/scroll re-pinning,
 * the two-frame settle, focus return and auto-continue at the top) is preserved
 * for `packages/ui/src/lib/message-scroller-anchor.ts`.
 */
export function MessageScroller(props: MessageScrollerProps): JSX.Element {
  const local = props
  const rest = omit(
    props,
    'children',
    'ref',
    'onReadingPositionChange',
    'hasOlder',
    'loadingOlder',
    'onLoadOlder',
    'olderLabel',
    'loadingOlderLabel',
    'header',
    'onFollowHold'
  )
  let scroller: HTMLDivElement | undefined
  let content: HTMLElement | undefined
  let following = true
  let shown: IntersectionObserver | undefined

  // Load lifecycle copied from the shared surface so the replacement anchor
  // keeps its exact timing and host contract.
  let afterHostLoad: (() => void) | undefined
  let holdFollow: Parameters<NonNullable<MessageScrollerProps['onFollowHold']>>[0] | undefined
  let epoch = 0
  // `loading` answers "is a load running" at once; the signal only drives the
  // view, and its reads lag a write until the next flush, so two load requests
  // in one tick (the observer and a press) would both see it false.
  let loading = false
  const [inFlight, setInFlightSignal] = createSignal(false)
  const setInFlight = (value: boolean) => {
    loading = value
    setInFlightSignal(value)
  }
  // While a load holds the reader's place, the browser's own scroll anchoring is
  // switched off: it moves the offset by the same insert, and the two corrections
  // would be added together.
  let nativeAnchoring: string | undefined
  let observer: MutationObserver | undefined
  let resizer: ResizeObserver | undefined
  let unfollow: (() => void) | undefined

  function holdNativeAnchoring() {
    if (!scroller || nativeAnchoring !== undefined) return
    nativeAnchoring = scroller.style.overflowAnchor
    scroller.style.overflowAnchor = 'none'
  }

  function releaseNativeAnchoring() {
    if (scroller && nativeAnchoring !== undefined) scroller.style.overflowAnchor = nativeAnchoring
    nativeAnchoring = undefined
  }

  function stopWatching() {
    observer?.disconnect()
    resizer?.disconnect()
    unfollow?.()
    unfollow = undefined
  }

  // A load whose promise resolved while the host still reports `loadingOlder`: its
  // turns land when the host clears it, and the anchor is held until then.
  createEffect(
    () => local.loadingOlder,
    (loadingOlder) => {
      if (loadingOlder || !afterHostLoad) return
      const resume = afterHostLoad
      afterHostLoad = undefined
      resume()
    }
  )

  // A session switch invalidates a load that was started for the previous one.
  createEffect(
    () => local.resetKey,
    () => {
      epoch += 1
      afterHostLoad = undefined
      setInFlight(false)
      stopWatching()
      releaseNativeAnchoring()
    }
  )

  onCleanup(() => {
    shown?.disconnect()
    epoch += 1
    stopWatching()
    releaseNativeAnchoring()
  })

  function settle(
    anchor: TrackedScrollAnchor,
    run: number,
    heightBefore: number,
    restoreFocus: boolean,
    releaseHold?: () => void
  ) {
    const finish = () => {
      if (run !== epoch) return releaseHold?.()
      if (scroller) restoreScrollAnchor(scroller, anchor)
      stopWatching()
      releaseNativeAnchoring()
      setInFlight(false)
      // The control that started the load was replaced by the loading line, which
      // takes focus with it. Put it back on the control (or the thread), so a
      // keyboard user is not dropped onto the page.
      if (restoreFocus && scroller && document.activeElement === document.body) {
        const again = scroller.querySelector<HTMLElement>(
          '[data-slot="message-scroller-older"] button'
        )
        ;(again ?? scroller).focus({ preventScroll: true })
      }
      // Still at the top after a load that added content: keep going, so a
      // pane taller than one page of history fills without a second scroll.
      if (
        scroller &&
        local.hasOlder &&
        scroller.scrollTop < TOP_MARGIN &&
        scroller.scrollHeight > heightBefore
      )
        void load()
      releaseHold?.()
    }
    // Two frames: the first lets the host's insert commit, the second lets
    // late-sizing content (images, highlighted code) report its height.
    const afterInsert = () =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (run !== epoch) return releaseHold?.()
          if (local.loadingOlder) afterHostLoad = afterInsert
          else finish()
        })
      )
    afterInsert()
  }

  async function load(fromControl = false) {
    if (!scroller || !local.onLoadOlder || !local.hasOlder || local.loadingOlder || loading) return
    const run = epoch
    const anchor = beginScrollAnchor(scroller)
    const heightBefore = scroller.scrollHeight
    const restoreFocus =
      fromControl && document.activeElement?.closest('[data-slot="message-scroller-older"]') != null
    setInFlight(true)
    holdNativeAnchoring()
    // Every layout change while the load is open re-pins the anchor *before
    // paint*, which is what makes the insert invisible.
    stopWatching()
    const tracked = anchor
    observer = new MutationObserver((records) => {
      if (run !== epoch || !scroller) return
      if (anchorTrackChanged(tracked.track, records)) refreshAnchorTrack(scroller, tracked.track)
      restoreScrollAnchor(scroller, tracked)
    })
    observer.observe(scroller, { childList: true, subtree: true })
    // Turns that size themselves late (`content-visibility`, images, highlighted code)
    // move the anchor without adding or removing a node, and with the browser's own
    // anchoring held off nothing else would carry the reader through that.
    const observedContent =
      content ?? scroller.querySelector<HTMLElement>('[data-slot="conversation-content"]')
    if (observedContent) content = observedContent
    if (content && typeof ResizeObserver !== 'undefined') {
      resizer = new ResizeObserver(() => {
        if (run === epoch && scroller) restoreScrollAnchor(scroller, tracked)
      })
      resizer.observe(content)
    }
    // The reader may carry on scrolling while the host answers. A restore re-takes the
    // anchor on the turn they have come to, whichever of the observers or this event
    // reaches it first.
    const follow = () => {
      if (run === epoch && scroller) restoreScrollAnchor(scroller, tracked)
    }
    scroller.addEventListener('scroll', follow, { passive: true })
    const watched = scroller
    unfollow = () => watched.removeEventListener('scroll', follow)
    await Promise.resolve(local.onLoadOlder()).catch(() => undefined)
    // A load that outlived its conversation inserts into a thread whose reader it knows
    // nothing about, and the anchor it held is gone. What it does to the layout (rows
    // taking their height, a clamp, the insert itself) is not the reader scrolling, so the
    // follow position is held until the two frames the insert needs have passed.
    settle(tracked, run, heightBefore, restoreFocus, run !== epoch ? holdFollow?.() : undefined)
  }

  // A ref factory: the cleanup is registered by the owner that builds the row,
  // since a ref callback itself cannot own one.
  const watchTop = () => {
    let io: IntersectionObserver | undefined
    onCleanup(() => io?.disconnect())
    return (element: HTMLDivElement) => {
      if (typeof IntersectionObserver === 'undefined') return
      io = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) void load()
        },
        { root: scroller ?? null, rootMargin: `${TOP_MARGIN}px 0px 0px 0px` }
      )
      io.observe(element)
    }
  }

  const watch = (element: HTMLDivElement) => {
    scroller = element
    shown?.disconnect()
    if (typeof IntersectionObserver === 'undefined') return
    shown = new IntersectionObserver((entries) => {
      if (entries.at(-1)?.isIntersecting && following) element.scrollTop = element.scrollHeight
    })
    shown.observe(element)
  }

  const transcript = resolveChildren(() => local.children)
  return (
    <SharedMessageScroller
      {...rest}
      ref={[local.ref, watch]}
      hasOlder={false}
      loadingOlder={false}
      onLoadOlder={undefined}
      onFollowHold={(hold) => {
        holdFollow = hold
        local.onFollowHold?.(hold)
      }}
      onReadingPositionChange={(position) => {
        following = position.following
        local.onReadingPositionChange?.(position)
      }}
      header={
        <>
          <Show when={local.hasOlder || local.loadingOlder}>
            <div
              ref={watchTop()}
              data-slot="message-scroller-older"
              class="flex justify-center py-2"
            >
              <Show
                when={local.loadingOlder || inFlight()}
                fallback={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    // Mirrors the shared control's own class; this is DOM parity, not host restyling.
                    // oxlint-disable-next-line shadcn/no-restyle
                    class="gap-1.5 text-muted-foreground"
                    onClick={() => void load(true)}
                  >
                    <History aria-hidden="true" />
                    {local.olderLabel ?? 'Load earlier messages'}
                  </Button>
                }
              >
                <p
                  role="status"
                  // The button's own height: swapping one for the other must not move
                  // the turns below it by even a pixel while the anchor is being held.
                  class="flex h-control-sm items-center gap-1.5 text-xs text-muted-foreground"
                >
                  <Spinner
                    size="inline"
                    label={false}
                    // Mirrors the shared control's own class; this is DOM parity, not host restyling.
                    // oxlint-disable-next-line shadcn/no-restyle
                    class="motion-reduce:animate-none"
                  />
                  {local.loadingOlderLabel ?? 'Loading earlier messages…'}
                </p>
              </Show>
            </div>
          </Show>
          {local.header}
        </>
      }
    >
      {transcript.toArray()}
    </SharedMessageScroller>
  )
}

export type { MessageScrollerProps }
