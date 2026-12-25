import { RoamError } from '@adea-ai/types/roam/core'
import type { RoamRequest, RoamRequestReply } from '@adea-ai/types/roam/inbox'

export type RequestAction = 'send' | 'read'

/** What a failed call means for the person. The bridge's own message is never shown. */
export function requestFailure(error: unknown, action: RequestAction): string {
  const code = error instanceof RoamError ? error.code : undefined
  if (code === 'off') return 'Pi Roam is off for this workspace.'
  if (action === 'read') return 'Couldn’t load requests. Try again.'
  if (error instanceof RoamError && error.reason === 'workspace_spend_unavailable')
    return 'This starts the agent again, and work this workspace pays for can’t run here.'
  if (error instanceof RoamError && error.reason === 'spend_limit_reached')
    return 'This starts the agent again, and your spending limit is reached. Raise it in Settings.'
  if (error instanceof RoamError && error.reason === 'spend_not_counted')
    return 'Adea can’t count what is spent here, so this can’t start work. Only an owner of this Pi Roam gets a count.'
  switch (code) {
    case 'forbidden':
      return 'You’re not allowed to do this.'
    case 'not_found':
      return 'This request is no longer here.'
    case 'unsupported':
      return 'This request can’t be answered here.'
    // It may have arrived: say so instead of inviting a second answer.
    case 'unavailable':
      return 'The connection dropped. Check whether it went through.'
    default:
      return 'That didn’t go through. Try again.'
  }
}

const ASKS = {
  question: 'has a question',
  access: 'asks for access',
  role: 'asks for a role',
  make: 'asks to make something',
  other: 'asks for something',
} as const

/** Kept short so it fits one line; what it is about goes in `requestSubject`. */
export function requestTitle({ detail, asker }: RoamRequest): string {
  return `${asker} ${ASKS[detail.kind]}`
}

/** What is to be made, in a word: `pi.canvas.board` is a board. Another plugin's keeps its name. */
const makeWord = (make: string) => (make.startsWith('pi.') ? make.split('.').at(-1)! : make)

export function requestSubject({ detail, place, description }: RoamRequest): string {
  switch (detail.kind) {
    case 'question':
      return detail.question
    // What Roam gives for this request is always the whole of Admin.
    case 'access':
      return `Admin access to ${place}`
    case 'role':
      return `${detail.role} in ${place}`
    case 'make':
      return `${detail.name ? `${detail.name} (${makeWord(detail.make)})` : makeWord(detail.make)} in ${place}`
    case 'other':
      return description
  }
}

/** Whether a yes can be given here; anything else can still be declined. */
export function answerable({ detail }: RoamRequest): boolean {
  return (
    detail.kind === 'question' ||
    detail.kind === 'access' ||
    (detail.kind === 'make' && detail.exact)
  )
}

const DONE = {
  question: 'Answered',
  access: 'Allowed',
  role: 'Approved',
  make: 'Approved',
  other: 'Approved',
} as const

const CLOSED = {
  withdrawn: 'Withdrawn',
  'asker-gone': 'Closed because the agent that asked is gone',
  'place-gone': 'Closed because the place it was for is gone',
} as const

/** How a request ended, or undefined while it waits. */
export function requestOutcome({ detail, outcome }: RoamRequest): string | undefined {
  if (!outcome) return undefined
  const by = outcome.by ? ` by ${outcome.by}` : ''
  switch (outcome.kind) {
    case 'resolved':
      return `${DONE[detail.kind]}${by}`
    case 'declined':
      return `Declined${by}`
    case 'expired':
      return 'Expired without an answer'
    case 'closed':
      return outcome.why ? CLOSED[outcome.why] : 'Closed'
  }
}

export const ACCESS_HOURS = [
  { value: '1', label: '1 hour' },
  { value: '8', label: '8 hours' },
  { value: '24', label: '1 day' },
  { value: '168', label: '1 week' },
  { value: '0', label: 'Until it is taken back' },
] as const

/** The longest written answer Roam takes. */
const ANSWER_LENGTH = 4000

export type RequestDraft = Readonly<{ choice: string; text: string; hours: string; name: string }>

export function emptyDraft({ detail }: RoamRequest): RequestDraft {
  return { choice: '', text: '', hours: '1', name: detail.kind === 'make' ? detail.name : '' }
}

/** The reply a draft makes, or the sentence that says what is missing. */
export function replyFrom({ detail }: RoamRequest, draft: RequestDraft): RoamRequestReply | string {
  switch (detail.kind) {
    case 'question': {
      const picks = detail.choices.length > 0
      const text = picks ? draft.choice : draft.text.trim()
      if (!text) return picks ? 'Pick an answer first.' : 'Write an answer first.'
      if (text.length > ANSWER_LENGTH)
        return 'This answer is too long. The most is 4,000 characters.'
      return { kind: 'question', text }
    }
    case 'access':
      return { kind: 'access', hours: Number(draft.hours) }
    case 'make': {
      const name = draft.name.trim()
      return name ? { kind: 'make', name } : 'Give it a name first.'
    }
    default:
      return 'This request can’t be answered here.'
  }
}

/** "in 3 hours", "2 days ago". */
export function whenLabel(at: number, now: number): string {
  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
  const minutes = Math.round((at - now) / 60_000)
  if (Math.abs(minutes) < 60) return relative.format(minutes, 'minute')
  const hours = Math.round(minutes / 60)
  return Math.abs(hours) < 24
    ? relative.format(hours, 'hour')
    : relative.format(Math.round(hours / 24), 'day')
}
