import {
  MessageScroller as SharedMessageScroller,
  type MessageScrollerProps,
} from '@adea-ai/ui/components/composites/message-scroller'
import { children as resolveChildren, splitProps } from 'solid-js'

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
 */
export function MessageScroller(props: MessageScrollerProps) {
  const [local, rest] = splitProps(props, ['children'])
  const transcript = resolveChildren(() => local.children)
  return <SharedMessageScroller {...rest}>{transcript.toArray()}</SharedMessageScroller>
}

export type { MessageScrollerProps }
