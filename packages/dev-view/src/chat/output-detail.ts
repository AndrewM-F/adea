// The output detail a view draws with, as a Solid accessor that follows a change made in Settings
// while the conversation is open.
import { createSignal, onCleanup, type Accessor } from 'solid-js'

import {
  outputDetail,
  subscribeChatPreferences,
  type OutputDetail,
  type OutputDetailView,
} from './chat-preferences'

export function useOutputDetail(view: OutputDetailView): Accessor<OutputDetail> {
  const [detail, setDetail] = createSignal(outputDetail(view))
  onCleanup(subscribeChatPreferences(() => setDetail(outputDetail(view))))
  return detail
}
