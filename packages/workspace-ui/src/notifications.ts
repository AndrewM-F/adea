export type WorkspaceNotificationDestination = Readonly<{
  channelId?: string
  messageId?: string
  taskId?: string
  threadRootMessageId?: string
  workspaceId: string
}>

export function canonicalNotificationHref(destination: WorkspaceNotificationDestination) {
  const query = new URLSearchParams({ workspace: destination.workspaceId })
  if (destination.channelId) query.set('channel', destination.channelId)
  if (destination.messageId) query.set('message', destination.messageId)
  if (destination.taskId) query.set('task', destination.taskId)
  if (destination.threadRootMessageId) query.set('thread', destination.threadRootMessageId)
  return `/?${query.toString()}`
}
