// The conversation store's public surface; the implementation lives in ./conversations/.
export { ChannelParticipantOverflowError } from './conversations/shared'
export {
  CHANNEL_SUMMARY_PAGE_SIZE,
  archiveChannel,
  createDirectAgentChannel,
  createDirectAgentTopic,
  createGroupChannel,
  createProjectChannel,
  getChannelForUser,
  readChannelKind,
  groupParticipantsInForce,
  groupParticipantsInForceForChannels,
  listChannelIdsForUser,
  listChannelsForUser,
  listChannelsForUserPage,
  provisionPrimaryProjectChannel,
  provisionPrimaryProjectChannelInTransaction,
  requireChannelAccess,
  requireVisibleTask,
  setChannelParticipants,
  updateChannel,
} from './conversations/channels'
export type { ChannelPageCursor } from './conversations/channels'
export {
  createMessage,
  createMessageInGroupFence,
  createRuntimeResultMessage,
  deleteMessage,
  editMessage,
  getMessageForUser,
  listMessagesForUser,
  listMessagesForUserForPortableExport,
  messageSummary,
  readableChannelMessageIdsForUser,
  readMessagesForUserIds,
  readMessagesForUserIdsForPortableExport,
} from './conversations/messages'
