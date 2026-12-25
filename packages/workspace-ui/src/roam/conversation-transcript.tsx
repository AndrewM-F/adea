/* The transcript of a Roam conversation, drawn by the same component as every other agent's. */
import { ChatTranscript } from '@adea-ai/dev-view/chat/chat-transcript'
import { useOutputDetail } from '@adea-ai/dev-view/chat/output-detail'
import type {
  RoamAuthor,
  RoamConversationOps,
  RoamConversationTarget,
} from '@adea-ai/types/roam/conversation'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import { createMemo } from 'solid-js'

import { createRoamTranscript, entryOfEvent } from './conversation-events'
import type { RoamConversationState } from './conversation-store'
import { RoamImages } from './entry-images'

/** Who wrote a message, for the reader; nothing for the reader's own. */
export function authorName(author: RoamAuthor, self: string | undefined): string | undefined {
  if (author.kind === 'person') return author.id === self ? undefined : author.name
  if (author.kind === 'system') return 'Pi Roam'
  if (author.kind === 'subagent') return `${author.name} (subagent)`
  return author.name
}

export function RoamTranscript(props: {
  roam: RoamConnection<RoamConversationOps>
  target: RoamConversationTarget
  state: RoamConversationState
  self: string | undefined
  onLoadOlder: () => Promise<void>
}) {
  const detail = useOutputDetail('agent')
  const events = createMemo(() => {
    const draw = createRoamTranscript(props.target)
    return createMemo(() => draw(props.state))
  })
  const messages = createMemo(() => new Map(props.state.entries.map((entry) => [entry.id, entry])))
  return (
    <ChatTranscript
      userDetails={(eventId) => {
        const entry = messages().get(entryOfEvent(eventId) ?? 0)
        if (entry?.type !== 'input' && entry?.type !== 'chat') return undefined
        const author = authorName(entry.author, props.self)
        const images = entry.type === 'input' ? entry.images : []
        return {
          ...(author === undefined
            ? {}
            : { author: entry.type === 'chat' ? `${author}, to the people here` : author }),
          ...(images.length === 0
            ? {}
            : {
                content: () => (
                  <RoamImages roam={props.roam} target={props.target} images={images} />
                ),
              }),
        }
      }}
      events={events()()}
      resetKey={`${props.target.session}:${props.target.conversation}`}
      running={props.state.status === 'live' && props.state.live?.working === true}
      detail={detail()}
      hasOlder={props.state.before !== undefined}
      loadingOlder={props.state.older === 'loading'}
      historyFailed={props.state.older === 'failed'}
      onLoadOlder={props.onLoadOlder}
    />
  )
}
