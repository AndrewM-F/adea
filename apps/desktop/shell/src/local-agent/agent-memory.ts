// An agent's memory on this machine (#440): what the agent is given, where each fact came from, and
// how a fact the agent proposed becomes memory only after the person reviews it.
//
// A fact is `active` (given to every one of the agent's own turns) or `pending` (a proposal, given
// to no turn). The source is recorded by the path that wrote the row, never taken from caller
// input: the person's own note is `user`, a fact saved from a message is `message`, and a proposal
// the agent made during a turn is `conversation`, or `task` when that conversation is a task's. A
// source is shown as a pointer only while it still opens for this agent; otherwise the fact says
// its source is no longer available and nothing of the source (no excerpt) is kept in the view.
//
// This module is pure. The service applies what it decides; the store stays the only writer.
import type { StoredAgentMemory, StoredAgentMemorySourceKind } from './store'

/** Pending proposals one agent may hold at once. */
export const AGENT_MEMORY_PENDING_MAX = 20

/** The source of a fact as its owner reads it. */
export type AgentMemorySourceView = Readonly<{
  kind: StoredAgentMemorySourceKind
  /** False when the conversation, message or task it pointed to no longer opens for this agent. */
  available: boolean
  /** Present only while the source is available. */
  channelId?: string
  messageId?: string
  taskId?: string
  /** The conversation's or task's title, while available. */
  title?: string
}>

/** One fact or proposal as its owner reads it. */
export type AgentMemoryEntryView = Readonly<{
  id: string
  agentId: string
  text: string
  status: 'active' | 'pending'
  revision: number
  source: AgentMemorySourceView
  /** Kept for older windows: present only while the message still opens. */
  sourceMessageId?: string
  createdAt: string
  updatedAt: string
}>

/** What the service can look up to decide whether a source still opens for an agent. */
export type AgentMemorySourceLookup = Readonly<{
  /** The conversation's title when it exists and the agent is in it. */
  channelTitle(channelId: string): string | undefined
  /** Whether the message exists in a conversation the agent is in. */
  messageOpens(messageId: string): boolean
  /** The task's title when it exists in this workspace. */
  taskTitle(taskId: string): string | undefined
}>

export function agentMemorySource(
  entry: Pick<
    StoredAgentMemory,
    'sourceKind' | 'sourceMessageId' | 'sourceChannelId' | 'sourceTaskId'
  >,
  lookup: AgentMemorySourceLookup
): AgentMemorySourceView {
  switch (entry.sourceKind) {
    case 'user':
      return { kind: 'user', available: true }
    case 'message': {
      const messageId = entry.sourceMessageId
      return messageId && lookup.messageOpens(messageId)
        ? { kind: 'message', available: true, messageId }
        : { kind: 'message', available: false }
    }
    case 'task': {
      const title = entry.sourceTaskId ? lookup.taskTitle(entry.sourceTaskId) : undefined
      return title !== undefined && entry.sourceTaskId
        ? { kind: 'task', available: true, taskId: entry.sourceTaskId, title }
        : { kind: 'task', available: false }
    }
    case 'conversation': {
      const title = entry.sourceChannelId ? lookup.channelTitle(entry.sourceChannelId) : undefined
      return title !== undefined && entry.sourceChannelId
        ? { kind: 'conversation', available: true, channelId: entry.sourceChannelId, title }
        : { kind: 'conversation', available: false }
    }
  }
}

/**
 * The short provenance the agent is given beside each fact, so asking it "what do you know about
 * me" answers with where each fact came from. Never a source's content, only its kind and title.
 */
export function agentMemoryPromptSource(source: AgentMemorySourceView, savedOn: string): string {
  const day = savedOn.slice(0, 10)
  if (!source.available) return `source no longer available, ${day}`
  switch (source.kind) {
    case 'user':
      return `the person told you, ${day}`
    case 'message':
      return `saved from a message, ${day}`
    case 'task':
      return `from the task "${source.title ?? ''}", approved by the person, ${day}`
    case 'conversation':
      return `from a conversation, approved by the person, ${day}`
  }
}

type AgentMemoryReviewRefusal =
  | 'not_found'
  | 'memory_stale_revision'
  | 'memory_invalid_state'
  | 'invalid_request'

export type AgentMemoryReviewDecision =
  | Readonly<{ allowed: true; action: 'accept' | 'reject' }>
  | Readonly<{ allowed: false; status: number; reason: AgentMemoryReviewRefusal }>

/**
 * The one review decision for a proposal. Strict on purpose:
 *
 * - the proposal must be this agent's (another agent's, or none, reads as not found);
 * - only a `pending` row is reviewed, exactly once;
 * - the revision the person saw must match exactly, so a stale review refuses instead of applying.
 *
 * Reject removes the proposal: nothing of it is ever memory.
 */
export function decideAgentMemoryReview(input: {
  entry: Pick<StoredAgentMemory, 'agentId' | 'status' | 'revision'> | undefined
  agentId: string
  decision: unknown
  expectedRevision: unknown
}): AgentMemoryReviewDecision {
  const { entry } = input
  if (input.decision !== 'accept' && input.decision !== 'reject')
    return { allowed: false, status: 400, reason: 'invalid_request' }
  if (typeof input.expectedRevision !== 'number' || !Number.isInteger(input.expectedRevision))
    return { allowed: false, status: 400, reason: 'invalid_request' }
  if (!entry || entry.agentId !== input.agentId)
    return { allowed: false, status: 404, reason: 'not_found' }
  if (entry.status !== 'pending')
    return { allowed: false, status: 409, reason: 'memory_invalid_state' }
  if (entry.revision !== input.expectedRevision)
    return { allowed: false, status: 409, reason: 'memory_stale_revision' }
  return { allowed: true, action: input.decision }
}
