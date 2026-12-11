/*
 * Whether the conversation list changed in a way Home's lead-approval read depends on.
 *
 * Kept apart from the read itself (`home-lead.ts`) so it holds no UI import: every message event
 * refetches the conversation list, and the answer to "did anything change?" has to be cheap and
 * testable without a component graph.
 */
import type { ChannelSummary } from '@adea-ai/types'

/** The facts a conversation's lead approvals depend on. */
type LeadChannel = Pick<ChannelSummary, 'id' | 'title' | 'lifecycleState' | 'updatedAt'>

/**
 * What a conversation's lead approvals depend on: its identity and the facts the read reports.
 * A list whose entries did not change needs no re-read, however many times it is refetched for
 * the unread counts.
 */
export function leadApprovalChannelSignature(channel: LeadChannel): string {
  return `${channel.id}\u0000${channel.lifecycleState}\u0000${channel.updatedAt}\u0000${channel.title}`
}
