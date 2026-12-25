import {
  MessageScroller as SharedMessageScroller,
  type MessageScrollerProps,
} from '@adea-ai/ui/components/composites/message-scroller'
import { children as resolveChildren, omit, onCleanup } from 'solid-js'

/**
 * The shared `MessageScroller`, with its transcript built once.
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
 */
export function MessageScroller(props: MessageScrollerProps) {
  const local = props
  const rest = omit(props, 'children', 'ref', 'onReadingPositionChange')
  let following = true
  let shown: IntersectionObserver | undefined
  onCleanup(() => shown?.disconnect())
  const watch = (element: HTMLDivElement) => {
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
      onReadingPositionChange={(position) => {
        following = position.following
        local.onReadingPositionChange?.(position)
      }}
    >
      {transcript.toArray()}
    </SharedMessageScroller>
  )
}

export type { MessageScrollerProps }
