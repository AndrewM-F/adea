// One request, one chat, one answer: turns that ADEA runs in Roam. The bridge's `ops/turns.ts`
// answers it, and keeps which request became which chat and message.
import type { RoamAppend, RoamEntry, RoamLive } from './conversation'
import type { RoamCallOp, RoamWatchOp } from './core'
import type { RoamRequest } from './inbox'
import type { RoamAgentRow, RoamCreatedSession, RoamCreateSession } from './sessions'

export type RoamTurnTarget = {
  session: string
  /** The session's main conversation when left out. */
  conversation?: string
  /** Chosen once per message and repeated on a retry: one id is one message with one answer. */
  requestId: string
}

/** What the agent said last. `answer` is that answer's entry. */
type Words = { text?: string; answer?: number }
/** `entry` is the message's own entry. The last three end the turn, for good. */
export type RoamTurnState =
  /** Taken, and waiting for the run under way to end. */
  | { state: 'queued' }
  | ({ state: 'working'; entry: number } & Words)
  /** The agent rests until a person answers its question or a subagent reports. */
  | ({ state: 'waiting'; entry: number } & Words)
  | ({ state: 'answered'; entry: number } & Words)
  /** Stopped or taken back. */
  | ({ state: 'stopped'; entry?: number } & Words)
  /** `reason` is a short code, such as `no_model`. */
  | ({ state: 'failed'; entry: number; reason: string } & Words)

export type RoamTurnEvent =
  | ({ type: 'state' } & RoamTurnState)
  /** Entries after the message, and what is being written now. A field left out did not change. */
  | { type: 'progress'; entries?: RoamEntry[]; live?: RoamLive; append?: RoamAppend[] }
  /** The open questions and approvals of this turn that this person may answer, through `inbox`. */
  | { type: 'requests'; requests: RoamRequest[] }
  | { type: 'subagents'; subagents: RoamAgentRow[] }

export interface RoamTurnOps {
  /** Makes one chat for one request id. `not_found` (`session_gone`) when it was removed since. */
  'turns.create': RoamCallOp & {
    input: RoamCreateSession & { requestId: string }
    output: RoamCreatedSession
  }
  /** Sends one message, once, and follows it to its end. Can start a paid run. */
  'turns.run': RoamWatchOp & {
    input: RoamTurnTarget & {
      text: string
      /** What cancelling does to the work itself; `leave` when left out. */
      onCancel?: 'stop' | 'leave'
    }
    event: RoamTurnEvent
  }
  /** Follows a message that was sent: `not_found` (`not_sent`) when it was not. */
  'turns.follow': RoamWatchOp & { input: RoamTurnTarget; event: RoamTurnEvent }
  'turns.status': RoamCallOp & { input: RoamTurnTarget; output: RoamTurnState }
  /** Takes a waiting message back, or stops the run and its subagents. */
  'turns.stop': RoamCallOp & { input: RoamTurnTarget; output: RoamTurnState }
  /** What a model provider is told each of a session's conversations is called. */
  'turns.providerIds': RoamCallOp & {
    input: { session: string }
    output: { conversation: string; id: string }[]
  }
  /** Stops one subagent. It reports that to the main agent, which goes on. */
  'turns.stopSubagent': RoamCallOp & {
    input: { session: string; conversation: string }
    output: void
  }
}
