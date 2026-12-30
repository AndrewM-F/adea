/**
 * The chat panels a conversation does not need until it is shown or a thread is opened: the chat
 * history rail and the thread panel. Both load through this one module, so they share one lazy
 * chunk and one request instead of each adding a file to the bundle.
 */
export {
  CHAT_HISTORY_RAIL_GUTTER,
  CHAT_HISTORY_RAIL_MIN_ITEMS,
  ChatHistoryRail,
} from '@adea-ai/dev-view/chat/chat-history-rail'
export { ConversationThread } from './thread-panel'
