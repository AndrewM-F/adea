// The OS notification as a background-update destination (adea#439). A conversation's run keeps
// its own fixed copy, sound and completion chime (completion-sound.ts); a task or automation update
// posts the policy's fixed text. Nothing from a task, memory or connector reaches the OS. The OS
// permission is read in the background: denied means muted, and updates only go to history.
import type { ChatNotificationKind } from '@adea-ai/dev-view/chat/notifications'
import type { CompletionSound } from '@adea-ai/types/notification-preferences'

import type {
  ActivityDestination,
  ActivityDestinationState,
  ActivityNotification,
} from './activity-delivery'
import { deliverRunNotification } from './completion-sound'
import {
  requestNativeChatNotification,
  type NativeNotificationApi,
} from './harness-run-notifications'
import type { NotificationPermissionState } from './notification-permission'
import type { NotificationPreferences } from './notification-preferences'

const RUN_KINDS: ReadonlySet<string> = new Set<ChatNotificationKind>([
  'awaiting_input',
  'awaiting_approval',
  'completed',
  'failed',
])

export type NativeActivityDestination = ActivityDestination &
  Readonly<{
    /** Read the OS permission again; a failed read keeps the last answer. */
    refresh(): Promise<void>
    /**
     * Called each minute: reads the permission every fifth time, and every time while it is
     * denied, so what comes after the person allows notifications again is not dropped for long.
     */
    minute(): Promise<void>
    /** The OS permission as just read elsewhere (Settings › Notifications). */
    permissionRead(state: NotificationPermissionState): void
  }>

export function createNativeActivityDestination(input: {
  api: () => NativeNotificationApi | undefined
  settings: () => NotificationPreferences
  playCompletion: (sound: CompletionSound) => Promise<boolean>
  permission?: () => Promise<NotificationPermissionState>
}): NativeActivityDestination {
  let state: ActivityDestinationState = 'ready'
  let minutes = 0

  function permissionRead(permission: NotificationPermissionState): void {
    state = permission === 'denied' ? 'muted' : 'ready'
  }

  function sendRun(notification: ActivityNotification, kind: ChatNotificationKind): boolean {
    const settings = input.settings()
    let requested = false
    // The policy already chose to notify: this kind is on for this one delivery.
    deliverRunNotification(
      {
        id: notification.event?.id ?? '',
        kind,
        runtimeSessionId: notification.event?.link.runtimeSessionId ?? '',
        title: '',
        body: '',
        generation: 0,
      },
      { ...settings, enabledKinds: new Set([kind]) },
      {
        notify: (intent, options) => {
          const outcome = requestNativeChatNotification(input.api(), intent, {
            ...options,
            target: notification.target,
          })
          if (outcome.status === 'requested') requested = true
        },
        playCompletion: input.playCompletion,
      }
    )
    return requested
  }

  async function refresh(): Promise<void> {
    if (!input.permission) return
    try {
      permissionRead(await input.permission())
    } catch {
      // Keep the last answer; an unreadable permission is not a denial.
    }
  }

  return {
    id: 'native',
    state: () => state,
    permissionRead,
    send(notification) {
      const event = notification.event
      if (event?.source === 'run' && RUN_KINDS.has(event.kind))
        return sendRun(notification, event.kind as ChatNotificationKind)
      const api = input.api()
      if (!api || typeof api.showNotification !== 'function') return false
      api.showNotification(
        {
          title: notification.title,
          body: notification.body,
          ...(input.settings().sound ? {} : { silent: true }),
        },
        notification.target
      )
      return true
    },
    refresh,
    async minute() {
      if (minutes++ % 5 === 0 || state === 'muted') await refresh()
    },
  }
}
