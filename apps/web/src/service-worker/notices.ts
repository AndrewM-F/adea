import { PUSH_NOTICE_BODIES, isPushNoticeKind, type PushNoticeKind } from '@adea-ai/types/push'

/** A notification as the worker shows it: fixed text and an opaque id, nothing of the work itself. */
export type ShownNotice = Readonly<{ id: string | null; body: string }>

type Pending = Readonly<{ id: string; kind: PushNoticeKind; expiresAt: string }>

/** What the server said an empty push was about. */
export type PendingAnswer =
  | Readonly<{ state: 'notices'; notices: readonly Pending[] }>
  /** This browser is not a device of the signed-in account: it should stop listening. */
  | Readonly<{ state: 'unregistered' }>
  /** The session ended. */
  | Readonly<{ state: 'signed-out' }>
  /** Offline, or the server failed. */
  | Readonly<{ state: 'unknown' }>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

export function pendingAnswer(status: number, body: unknown): PendingAnswer {
  if (status === 401) return { state: 'signed-out' }
  if (status !== 200 || !isRecord(body)) return { state: 'unknown' }
  if (body.registered === false) return { state: 'unregistered' }
  if (!Array.isArray(body.notices)) return { state: 'unknown' }
  return {
    state: 'notices',
    notices: body.notices.filter(
      (notice): notice is Pending =>
        isRecord(notice) &&
        typeof notice.id === 'string' &&
        isPushNoticeKind(notice.kind) &&
        typeof notice.expiresAt === 'string'
    ),
  }
}

/**
 * The notifications one push shows. A notice shows once: a repeated push, or two that arrive
 * together, never doubles it. A browser that promised to show something for every push gets one
 * plain line when there is nothing new to say, unless Octy is already on screen.
 */
export function noticesToShow(
  answer: PendingAnswer,
  shown: readonly string[],
  now: number
): readonly ShownNotice[] {
  if (answer.state === 'notices') {
    const fresh = answer.notices.filter(
      ({ id, expiresAt }) => !shown.includes(id) && Date.parse(expiresAt) > now
    )
    if (fresh.length > 0)
      return fresh.map(({ id, kind }) => ({ id, body: PUSH_NOTICE_BODIES[kind] }))
  }
  return [
    {
      id: null,
      body:
        answer.state === 'signed-out'
          ? 'Sign in to Octy to keep getting notifications.'
          : 'Open Octy to see what is new.',
    },
  ]
}
