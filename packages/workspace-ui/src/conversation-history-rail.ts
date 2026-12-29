import type { ChatHistoryRailItem } from '@adea-ai/dev-view/chat/chat-history-rail'
import type { OpenedMessage } from '@adea-ai/types'

/**
 * Projects a conventional conversation's mounted messages into lines for the left-side message
 * history rail: one line per user message, paired with the agent's reply that follows it.
 * Unchanged lines reuse their previous object so focus and previews stay stable as replies arrive.
 */
export function conversationHistoryRailItems(
  messages: readonly OpenedMessage[],
  previous: ReadonlyMap<string, ChatHistoryRailItem>
): readonly ChatHistoryRailItem[] {
  const items: ChatHistoryRailItem[] = []
  const keep = (item: ChatHistoryRailItem) => {
    const prior = previous.get(item.key)
    items.push(
      prior &&
        prior.kind === item.kind &&
        prior.text === item.text &&
        prior.reply === item.reply &&
        prior.target.value === item.target.value
        ? prior
        : item
    )
  }

  // Index explicit agent replies by the message they answer so out-of-order replies still pair.
  const explicitReplyByTrigger = new Map<string, string>()
  for (const message of messages) {
    if (message.deleted || message.sender.kind !== 'agent' || !message.replyToMessageId) continue
    const text = message.bodyText?.trim()
    if (text) explicitReplyByTrigger.set(message.replyToMessageId, text)
  }

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.deleted || message.sender.kind !== 'user') continue

    let reply = explicitReplyByTrigger.get(message.id)
    if (reply === undefined) {
      for (let nextIndex = index + 1; nextIndex < messages.length; nextIndex += 1) {
        const candidate = messages[nextIndex]!
        if (candidate.deleted) continue
        if (candidate.sender.kind === 'user') break
        if (candidate.sender.kind === 'agent' && candidate.bodyText?.trim()) {
          reply = candidate.bodyText.trim()
        }
      }
    }

    const text =
      message.bodyText?.trim() || (message.artifactIds.length > 0 ? 'Attachment' : 'Message')
    keep({
      key: message.id,
      kind: 'message',
      target: { attribute: 'data-anchor-id', value: message.id },
      text,
      ...(reply ? { reply } : {}),
    })
  }
  return items
}
