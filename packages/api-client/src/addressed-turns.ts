import type { SealedMessageBody } from '@adea-ai/types'

import type { ApiRequestedPayer } from './lead-turns.js'

/** Participant-visible addressed Agent turn (adea-ai/adea#1179). Mirrors the product projection. */
export type ApiAddressedTurnState =
  | 'claimed'
  | 'dispatching'
  | 'responded'
  | 'superseded'
  | 'cancelled'
  /** The Agent's turn ended without an answer (a group kept on the person's own machine). */
  | 'failed'

export type ApiAddressedTurn = Readonly<{
  id: string
  /** Deterministic causal ID: `turn:<triggerMessageId>:<agentId>:<dispatchRevision>`. */
  causalId: string
  channelId: string
  /** The human message that caused the turn. */
  triggerMessageId: string
  agentId: string
  /** `<Agent source workspace>:<agent id>`, bound to the Agent's verified home workspace. */
  addressedLabel: string
  /** The human who addressed the Agent; the turn is attributed to them. */
  addresserUserId: string
  dispatchRevision: number
  parentTurnId: string | null
  depth: number
  budget: Readonly<{ maxDepth: number; maxTurns: number }>
  state: ApiAddressedTurnState
  /** True once a lead-turn intent was admitted for this turn. */
  dispatched: boolean
  /** The lead-turn intent, present only for the addresser who owns it. */
  leadTurnIntentId: string | null
  /** The Agent's one recorded answer for this (message, Agent, revision), once published. */
  responseMessageId: string | null
  /**
   * An Agent that lives with a provider (#387) answers through Adea's relay, not a lead turn: what
   * became of the message handed to it. Absent for every other Agent.
   */
  external?: Readonly<{
    delivery: 'queued' | 'sent' | 'failed' | 'answered' | 'cancelled'
    failureCode: string | null
    late: boolean
  }>
  createdAt: string
  updatedAt: string
}>

export type ApiAddressedTurnInput = Readonly<{
  agentId: string
  dispatchRevision: number
  parentTurnId?: string | null
  /**
   * The message's prompt sealed again under an id of its own (`sealAgentPrompt`), for an Agent other
   * than the group's lead: a machine takes one turn per message id. A repeat keeps the first one.
   */
  promptSealed?: SealedMessageBody
  /**
   * Who the addresser asks to pay for the lead turn this admits, as on a direct lead turn: stored on
   * the turn's intent and part of its retry identity, so a repeat with another payer is a conflict.
   */
  requestedPayer?: ApiRequestedPayer
  triggerMessageId: string
}>

export type ApiAddressedTurnResponse = Readonly<{
  /** False when the request converged on a turn that already existed. */
  created: boolean
  /** `not_lead`: the claim is retained, but this Agent cannot run in this group. */
  dispatch: 'admitted' | 'not_lead'
  turn: ApiAddressedTurn
}>

export type ApiAddressedTurnCancelResponse = Readonly<{
  runtimeCancelRequested: boolean
  turn: ApiAddressedTurn
}>

/** Turns in committed order; pass `nextAfter` as `after` to continue after a reconnect. */
export type ApiAddressedTurnPage = Readonly<{
  /**
   * The answer comes from a store that never withdraws, reorders or reopens a turn (a conversation on
   * this machine), so a reader may keep its settled turns and read only the ones after them.
   */
  appendOnly?: true
  nextAfter: string | null
  turns: readonly ApiAddressedTurn[]
}>
