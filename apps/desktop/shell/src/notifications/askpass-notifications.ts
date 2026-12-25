// A machine's ssh is waiting on a password, a key passphrase or a code (herdr-core/askpass.ts),
// and nobody may be looking at the form that answers it: a background reconnect, or an add the
// person started before closing Settings. Settings, Machines reads the waiting questions every
// second or five while it is open; when nothing has read them lately, or the window is in the
// background, the person gets one OS notification per question. Its text is fixed: the machine,
// the host and ssh's own words never reach the OS.
import type {
  NativeNotificationApi,
  NativeNotificationRequestStatus,
} from './harness-run-notifications'

/** Settings, Machines reads at least every five seconds while it is open. */
const VIEW_FRESH_MS = 6_000

export const ASKPASS_NOTIFICATION_BODY =
  'A machine needs your password. Answer it in Settings, Machines.'

/** Fixed, value-free OS request for a waiting ssh question. */
export function requestNativeAskpassNotification(
  api: NativeNotificationApi | undefined,
  options: Readonly<{ sound?: boolean }> = {}
): NativeNotificationRequestStatus {
  if (!api || typeof api.showNotification !== 'function')
    return { status: 'unavailable', reason: 'api_missing' }
  try {
    api.showNotification(
      {
        title: 'ADEA',
        body: ASKPASS_NOTIFICATION_BODY,
        ...(options.sound === false ? { silent: true } : {}),
      },
      { kind: 'machines' }
    )
    return { status: 'requested' }
  } catch {
    return { status: 'unavailable', reason: 'request_failed' }
  }
}

export type AskpassNotifier = Readonly<{
  /** Call whenever Settings, Machines reads the waiting questions: it is open. */
  viewed(): void
  dispose(): void
}>

export function createAskpassNotifier(input: {
  pending: () => readonly Readonly<{ id: string }>[]
  onChange: (listener: () => void) => () => void
  windowFocused: () => boolean
  /** Whether the person wants to hear when something needs their input. */
  enabled?: () => boolean
  request: () => void
  now?: () => number
}): AskpassNotifier {
  const now = input.now ?? Date.now
  let viewedAt: number | undefined
  const told = new Set<string>()
  const stop = input.onChange(() => {
    const waiting = input.pending()
    const ids = new Set(waiting.map((question) => question.id))
    // Forget questions that ended, so the set stays as small as the queue.
    for (const id of told) if (!ids.has(id)) told.delete(id)
    const fresh = waiting.filter((question) => !told.has(question.id))
    if (fresh.length === 0) return
    for (const question of fresh) told.add(question.id)
    const watched =
      input.windowFocused() && viewedAt !== undefined && now() - viewedAt <= VIEW_FRESH_MS
    if (watched || input.enabled?.() === false) return
    input.request()
  })
  return {
    viewed() {
      viewedAt = now()
    },
    dispose() {
      stop()
      told.clear()
    },
  }
}
