// The OS notifications this shell posts, and what a click on one opens. What a click tells ADEA
// differs per system (Electrobun 2.0.5 itself reports none):
//  - macOS: a click only brings ADEA forward, as macOS does by itself. `clicked` can match one by
//    when macOS delivered the notice (Electrobun gives each a random identifier it does not
//    return), but nothing calls it: the native code that hears the click has not run on a Mac yet.
//  - Linux: `notify-send --action` prints the click. One without actions (libnotify before 0.7.10)
//    refuses the option; Electrobun's own plain `notify-send` then posts the notice.
//  - Windows: Electrobun's balloon window takes the click and only removes its icon; nothing reaches
//    this process and ADEA is not brought forward, so a click there does nothing.
// ADEA coming to the front on its own is never read as a click: the person may have come for
// something else. No target reaches the OS.
import type { HostCommandRunner } from '../desktop-permissions'
import type { NativeNotificationApi, NativeNotificationRequest } from './harness-run-notifications'

/** Where a notice opens. `scopeKey` is the account and workspace it was posted for. */
export type NoticeTarget =
  | Readonly<{ kind: 'session'; runtimeSessionId: string; scopeKey: string }>
  | Readonly<{ kind: 'conversation'; workspaceId: string; channelId: string; scopeKey: string }>
  | Readonly<{ kind: 'machines' }>

/** The place an activity's link names, if this window can open it. */
export function noticeTarget(
  link: Readonly<{ runtimeSessionId?: string; workspaceId?: string; channelId?: string }>,
  scopeKey: string
): NoticeTarget | undefined {
  if (link.runtimeSessionId)
    return { kind: 'session', runtimeSessionId: link.runtimeSessionId, scopeKey }
  if (link.workspaceId && link.channelId)
    return {
      kind: 'conversation',
      workspaceId: link.workspaceId,
      channelId: link.channelId,
      scopeKey,
    }
  return undefined
}

/** macOS delivers a posted notice within moments; a later one is not matched to it. */
const DELIVERY_WINDOW_MS = 5_000
/** Clock rounding between this process and macOS. */
const DELIVERY_SKEW_MS = 50
const REMEMBERED_NOTICES = 200

export type DesktopNotices = Required<NativeNotificationApi> &
  Readonly<{
    /** macOS: the person clicked the notice delivered at this time. Not called yet. */
    clicked(deliveredAt: number): void
  }>

export function createDesktopNotices(input: {
  platform: NodeJS.Platform
  api: NativeNotificationApi
  /** Runs `notify-send` on Linux; it returns when the notice is clicked or gone. */
  run: HostCommandRunner
  /** The person clicked a notice; without a target only ADEA itself comes forward. */
  open: (target: NoticeTarget | undefined) => void
  now?: () => number
}): DesktopNotices {
  const now = input.now ?? Date.now
  const posted: Readonly<{ at: number; target: NoticeTarget | undefined }>[] = []

  function post(request: NativeNotificationRequest): void {
    if (typeof input.api.showNotification !== 'function') throw new Error('api_missing')
    input.api.showNotification(request)
  }

  async function postWithAction(
    request: NativeNotificationRequest,
    target: NoticeTarget | undefined
  ): Promise<void> {
    const outcome = await input.run([
      'notify-send',
      '--app-name=ADEA',
      '--action=default=Open',
      ...(request.silent ? ['--urgency=low'] : []),
      '--',
      request.title,
      request.body,
    ])
    if (outcome.exitCode === 0) {
      if (outcome.stdout.trim() === 'default') input.open(target)
      // Only a refused option means nothing was shown. Any other failure can come after the notice.
    } else if (outcome.stderr.includes('--action')) post(request)
  }

  return {
    showNotification(request, target) {
      if (input.platform === 'linux') {
        void postWithAction(request, target).catch(() => undefined)
        return
      }
      if (input.platform === 'darwin') {
        posted.push({ at: now(), target })
        if (posted.length > REMEMBERED_NOTICES) posted.shift()
      }
      post(request)
    },
    clicked(deliveredAt) {
      const candidates = posted.filter(
        ({ at }) => deliveredAt >= at - DELIVERY_SKEW_MS && deliveredAt <= at + DELIVERY_WINDOW_MS
      )
      // Notices for different places posted together cannot be told apart: open neither.
      const places = new Set(candidates.map(({ target }) => JSON.stringify(target)))
      input.open(places.size === 1 ? candidates[0]!.target : undefined)
    },
  }
}

/** Announced when a clicked notice has a place to open; the page takes it once. */
export const DESKTOP_NOTICE_OPEN_EVENT = 'desktop-notice-open'
/** A page that comes up later than this no longer moves the person to an old notice's place. */
const NOTICE_OPEN_TTL_MS = 60_000

export function createNoticeOpens(input: {
  /** Tells the page a place waits; a failure leaves it waiting for the page's next take. */
  announce: () => void
  /** Brings the window forward. */
  present: () => void
  /** Whether the place still exists for the account and workspace in use now. */
  current: (target: NoticeTarget) => boolean
  now?: () => number
}) {
  const now = input.now ?? Date.now
  let pending: Readonly<{ target: NoticeTarget; at: number }> | undefined
  const exists = (target: NoticeTarget) => {
    try {
      return input.current(target)
    } catch {
      return false
    }
  }
  return {
    open(target: NoticeTarget | undefined): void {
      pending = target && exists(target) ? { target, at: now() } : undefined
      if (pending) {
        try {
          input.announce()
        } catch {
          // The page takes it on its next mount.
        }
      }
      input.present()
    },
    /** The waiting place, once. */
    take(): NoticeTarget | null {
      const waiting = pending
      pending = undefined
      return waiting && now() - waiting.at <= NOTICE_OPEN_TTL_MS && exists(waiting.target)
        ? waiting.target
        : null
    },
  }
}
