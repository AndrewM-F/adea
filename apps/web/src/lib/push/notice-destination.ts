import type { PushNoticeKind, PushNoticeLink } from '@adea-ai/types/push'

/**
 * The page a notification opens (adea#431): a task's own page, a reply's conversation, Machines for
 * anything about a device, Home for a summary. The page reads and authorizes everything itself, so
 * an approval or a status is always shown as it is now, not as it was when the push was sent.
 */
export function pushNoticeDestination(kind: PushNoticeKind, link: PushNoticeLink): string {
  if (kind === 'summary') return '/home'
  if (kind === 'device_request') return '/machines'
  const workspace = link.workspaceId && encodeURIComponent(link.workspaceId)
  if (workspace && link.taskId) return `/tasks/${workspace}/${encodeURIComponent(link.taskId)}`
  if (workspace && link.channelId)
    return `/agents/${workspace}/${encodeURIComponent(link.channelId)}`
  // Work that lives only on a computer is reached through that computer.
  return '/machines'
}
