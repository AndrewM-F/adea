// One conversation of a Roam session: what the app reads and does. The bridge's
// `ops/conversation.ts` answers it. Entries never change and their ids only rise.
import type { RoamCallOp, RoamWatchOp } from './core'

export type RoamAuthor =
  | { kind: 'person'; id: string; name: string }
  /** An agent of another session. */
  | { kind: 'agent'; id: string; name: string }
  /** A subagent reporting to the conversation that started it. */
  | {
      kind: 'subagent'
      conversation: string
      name: string
      outcome: 'answered' | 'failed' | 'stopped'
    }
  /** Another conversation of this session. */
  | { kind: 'conversation'; conversation: string; name: string; main: boolean }
  | { kind: 'plugin'; id: string; name: string }
  | { kind: 'system' }

/** `ref` is what `conversation.image` takes. */
export type RoamImage = {
  ref: unknown
  mimeType: string
  width: number | null
  height: number | null
}
/** `at` and `end` are where its words are in the message's text. */
export type RoamMention = {
  type: string
  subject: unknown
  label: string
  at: number
  end: number
}
export type RoamPart =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'call'; call: string; name: string; arguments: unknown; truncated?: true }
export type RoamUsage = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** In US dollars, as the model's list price says. */
  cost: number
}
export type RoamEntry = { id: number; at?: number } & (
  | {
      type: 'input'
      author: RoamAuthor
      text: string
      images: RoamImage[]
      mentions: RoamMention[]
      /** How many messages between people it passed on to the agent. */
      chat?: number
    }
  /** Said to the people here; the agent does not act on it. */
  | { type: 'chat'; author: RoamAuthor; text: string; mentions: RoamMention[] }
  | {
      type: 'answer'
      parts: RoamPart[]
      /** `stop` and `length` end a run, `toolUse` goes on, `error` and `aborted` have no answer. */
      stop: string
      model: string
      error?: string
      usage?: RoamUsage
    }
  | {
      type: 'result'
      call: string
      name: string
      text: string
      images: RoamImage[]
      failed: boolean
      truncated?: true
    }
  /** The conversation before it was summarized for the model. */
  | { type: 'compaction'; reason: string; summary: string }
  | { type: 'reset' }
  /** Something this version does not draw. */
  | { type: 'other'; kind: string }
)

export type RoamTool = {
  call: string
  /** The call that made this one. */
  parent?: string
  name: string
  status: 'pending' | 'running' | 'sleeping' | 'waiting' | 'done'
  arguments?: unknown
  output: string
  failed?: boolean
  error?: string
  durationMs?: number
  /** The entry that holds its result. */
  entry?: number
}
export type RoamLive = {
  working: boolean
  /** The answer being written. A call in it has no arguments yet. */
  parts: RoamPart[]
  model?: string
  /** The model failed; Roam tries again by itself at `at`. */
  retry?: { at: number; error: string }
  tools: RoamTool[]
  compactions: { task: number; reason: string }[]
  /** Why the newest run ended without an answer: a short code, and Roam's words for it. */
  failure?: { reason: string; detail?: string }
}
/** Text added to the end of what `RoamLive` holds. */
export type RoamAppend = { part: number; text: string } | { call: string; text: string }
export type RoamQueued = {
  item: number
  /** `steer` is taken at the agent's next step, `followUp` once the run ended. */
  mode: 'steer' | 'followUp'
  author: RoamAuthor
  text: string
  images: RoamImage[]
  mentions: RoamMention[]
}
export type RoamFigures = {
  /** Tokens the model's context holds; left out while that is not known. */
  context?: number
  /** Everything this conversation spent, its tools included. */
  spent: RoamUsage
}

export type RoamConversationTarget = { session: string; conversation: string }
/** Words, or a mention exactly as `mentions.search` and an upload gave it. */
export type RoamSendPart =
  | string
  | Readonly<{ kind: 'mention'; type: string; subject: unknown; label: string }>

/** Oldest first. `before` is the id to ask with for the page before; left out at the start. */
export type RoamEntriesPage = { entries: RoamEntry[]; before?: number }
export type RoamMay = { send: boolean; stop: boolean; compact: boolean }
/** A queued message of the person's that a stop took out of the queue, to put back in the draft. */
export type RoamReturned = { item: number; text: string; mentions: RoamMention[] }

/** What a change may carry beside new entries. */
export type RoamConversationParts = {
  live: RoamLive
  queue: RoamQueued[]
  figures: RoamFigures
  may: RoamMay
  returned: RoamReturned[]
}
export type RoamConversationEvent =
  /** The newest entries and everything else as it stands. It comes first, and again whenever the
   * reader may have missed something: keep older entries only when `before` is not newer than the
   * newest one held. */
  | ({ type: 'snapshot'; entries: RoamEntry[]; before?: number } & RoamConversationParts)
  /** What one change did. Entries are new ones; a field left out did not change. */
  | ({
      type: 'change'
      entries?: RoamEntry[]
      append?: RoamAppend[]
    } & Partial<RoamConversationParts>)
  /** Roam cannot tell now; the next event says how it stands. */
  | { type: 'waiting' }

type Done = { output: void }
type ItemInput = RoamConversationTarget & { item: number }

export interface RoamConversationOps {
  'conversation.watch': RoamWatchOp & {
    input: RoamConversationTarget
    event: RoamConversationEvent
  }
  'conversation.entries': RoamCallOp & {
    input: RoamConversationTarget & { before?: number; limit?: number }
    output: RoamEntriesPage
  }
  /** Can start a paid run. */
  'conversation.send': RoamCallOp & {
    input: RoamConversationTarget & {
      parts: readonly RoamSendPart[]
      /** What a working agent does with it: take it at its next step, or after this run. */
      whenBusy: 'steer' | 'followUp'
      /** `people` sends it to the people here; the agent does not act on it. */
      to?: 'agent' | 'people'
      /** Chosen once per message and repeated on a retry: Roam takes each id once. */
      requestId: string
    }
    output: void
  }
  'conversation.stop': RoamCallOp & { input: RoamConversationTarget } & Done
  /** Takes a queued message back; `gone` when the agent already took it. */
  'conversation.withdraw': RoamCallOp & { input: ItemInput; output: { result: string } }
  /** Claims a returned message for this draft; false when another device has it. */
  'conversation.take': RoamCallOp & { input: ItemInput; output: { taken: boolean } }
  /** Can start a paid run. `refused` with `nothing_to_compact` when it is too short. */
  'conversation.compact': RoamCallOp & {
    input: RoamConversationTarget & { instructions?: string }
  } & Done
  'conversation.cancelCompaction': RoamCallOp & {
    input: RoamConversationTarget & { task: number }
  } & Done
  'conversation.image': RoamCallOp & {
    input: RoamConversationTarget & { ref: unknown }
    /** In base64. */
    output: { data: string }
  }
}
