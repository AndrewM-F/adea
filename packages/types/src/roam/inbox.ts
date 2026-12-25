/** Requests an agent waits on, for one workspace. Implemented by the Roam bridge's `ops/inbox.ts`. */

export type RoamRequestDetail =
  | Readonly<{ kind: 'question'; question: string; choices: readonly string[] }>
  | Readonly<{ kind: 'access'; renews: boolean }>
  | Readonly<{ kind: 'role'; role: string }>
  | Readonly<{
      kind: 'make'
      make: string
      /** False when the agent named no exact kind; such a request can only be declined here. */
      exact: boolean
      name: string
      /** Used as it is on approval, so it must be shown first. */
      suggested: Readonly<Record<string, unknown>>
    }>
  | Readonly<{ kind: 'other' }>

export type RoamRequestOutcome = Readonly<{
  kind: 'resolved' | 'declined' | 'expired' | 'closed'
  at: number
  by?: string
  /** A question's answer. */
  said?: string
  why?: 'asker-gone' | 'place-gone' | 'withdrawn'
}>

/** Where in a conversation the request was raised. */
export type RoamRequestSource = Readonly<{
  session: string
  conversation: string
  entry?: string
  toolCall?: string
}>

/** Every text in a request can come from an agent: show it as text, never as markup. */
export type RoamRequest = Readonly<{
  request: string
  type: string
  detail: RoamRequestDetail
  workspace: string
  place: string
  asker: string
  description: string
  why: string
  raisedAt: number
  expiresAt: number
  canAnswer: boolean
  canWithdraw: boolean
  answered: boolean
  declined: boolean
  outcome: RoamRequestOutcome | null
  /** Absent for a person who may not read the asking conversation. */
  from?: RoamRequestSource
}>

export type RoamRequestReply =
  | Readonly<{ kind: 'question'; text: string }>
  /** 0 to 168 hours; 0 lasts until it is taken back. */
  | Readonly<{ kind: 'access'; hours: number }>
  | Readonly<{ kind: 'make'; name: string }>

/** `accepted: false` means another answer counted first; `request` then holds that outcome. */
export type RoamRequestSettled = Readonly<{ accepted: boolean; request: RoamRequest }>

export type RoamRequestSection = 'waiting' | 'history'

export interface RoamInboxOps {
  'inbox.list': {
    mode: 'call'
    input: Readonly<{ section: RoamRequestSection; limit: number; after?: string }>
    output: Readonly<{ rows: readonly RoamRequest[]; next?: string }>
  }
  'inbox.read': {
    mode: 'call'
    input: Readonly<{
      request: string
      at?: Readonly<{ session: string; conversation: string; entry: string }>
    }>
    output: RoamRequest
  }
  'inbox.answer': {
    mode: 'call'
    input: Readonly<{ request: string; reply: RoamRequestReply }>
    output: RoamRequestSettled
  }
  'inbox.decline': {
    mode: 'call'
    input: Readonly<{ request: string; why?: string }>
    output: RoamRequestSettled
  }
  'inbox.withdraw': {
    mode: 'call'
    input: Readonly<{ request: string }>
    output: RoamRequestSettled
  }
  /** Sent now and after every change on any device; `more` when over 100 wait. */
  'inbox.watch': {
    mode: 'watch'
    input: Readonly<Record<string, never>>
    event: Readonly<{ waiting: number; more: boolean }>
  }
}
