/* The transcript of a Roam conversation, drawn by the same component as every other agent's. */
import { ChatTranscript } from '@adea-ai/dev-view/chat/chat-transcript'
import { useOutputDetail } from '@adea-ai/dev-view/chat/output-detail'
import type { RoamConversationTarget } from '@adea-ai/types/roam/conversation'
import { createMemo } from 'solid-js'

import { createRoamTranscript } from './conversation-events'
import type { RoamConversationState } from './conversation-store'

export function RoamTranscript(props: {
  target: RoamConversationTarget
  state: RoamConversationState
  onLoadOlder: () => Promise<void>
}) {
  const detail = useOutputDetail('agent')
  const events = createMemo(() => {
    const draw = createRoamTranscript(props.target)
    return createMemo(() => draw(props.state))
  })
  return (
    <ChatTranscript
      events={events()()}
      resetKey={`${props.target.session}:${props.target.conversation}`}
      running={props.state.live?.working ?? false}
      detail={detail()}
      hasOlder={props.state.before !== undefined}
      loadingOlder={props.state.older === 'loading'}
      historyFailed={props.state.older === 'failed'}
      onLoadOlder={props.onLoadOlder}
    />
  )
}
