/*
 * Which conversations a lead-approval read has to cover, and how its answer replaces the last one.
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
 * A conversation whose entry did not change needs no re-read, however many times the list is
 * refetched for the unread counts.
 */
export function leadApprovalChannelSignature(channel: LeadChannel): string {
  return `${channel.id}\u0000${channel.lifecycleState}\u0000${channel.updatedAt}\u0000${channel.title}`
}

/** The active conversations whose signature differs from `previous`, or all of them. */
export function leadApprovalChannelsToRead(
  channels: readonly LeadChannel[],
  previous: ReadonlyMap<string, string> | undefined
): ReadonlySet<string> {
  const active = channels.filter((channel) => channel.lifecycleState === 'active')
  if (!previous) return new Set(active.map((channel) => channel.id))
  return new Set(
    active
      .filter((channel) => previous.get(channel.id) !== leadApprovalChannelSignature(channel))
      .map((channel) => channel.id)
  )
}

/**
 * Active conversations, most recently active first: the order a read covers them in, and the
 * order the approvals show in. Mirrors `readHomeLeadApprovals`' own sort.
 */
export function leadApprovalOrder(channels: readonly LeadChannel[]): readonly string[] {
  return channels
    .filter((channel) => channel.lifecycleState === 'active')
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((channel) => channel.id)
}

/** The per-conversation signatures of the conversations a read covered. */
export function leadApprovalSignatures(channels: readonly LeadChannel[]): Map<string, string> {
  return new Map(
    channels
      .filter((channel) => channel.lifecycleState === 'active')
      .map((channel) => [channel.id, leadApprovalChannelSignature(channel)] as const)
  )
}

/**
 * The approvals after a read: every conversation the read covered takes its approvals from the
 * read alone, and a conversation it did not cover keeps what it had. A conversation that is gone
 * from `order` takes its approvals with it, so an archived chat stops asking. The result is in
 * `order`, which is what a full read would have reported — a partial read must not reshuffle a
 * list the person is reading.
 */
export function mergeLeadApprovals<Approval extends { channelId: string }>(
  previous: readonly Approval[],
  read: ReadonlySet<string>,
  order: readonly string[],
  found: readonly Approval[]
): readonly Approval[] {
  const covered = new Set(order)
  const byChannel = new Map<string, Approval[]>()
  const keep = (approval: Approval) => {
    const list = byChannel.get(approval.channelId)
    if (list) list.push(approval)
    else byChannel.set(approval.channelId, [approval])
  }
  for (const approval of previous) {
    if (read.has(approval.channelId) || !covered.has(approval.channelId)) continue
    keep(approval)
  }
  for (const approval of found) if (covered.has(approval.channelId)) keep(approval)
  return order.flatMap((channelId) => byChannel.get(channelId) ?? [])
}
