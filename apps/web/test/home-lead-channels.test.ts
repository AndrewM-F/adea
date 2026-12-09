import { describe, expect, test } from 'bun:test'
import {
  leadApprovalChannelSignature,
  leadApprovalChannelsToRead,
  leadApprovalOrder,
  leadApprovalSignatures,
  mergeLeadApprovals,
} from '../src/lib/home-lead-channels'

type Channel = { id: string; title: string; lifecycleState: string; updatedAt: string }
const channel = (id: string, updatedAt: string, lifecycleState = 'active'): Channel => ({
  id,
  title: `Chat ${id}`,
  lifecycleState,
  updatedAt,
})
const approval = (channelId: string, approvalId: string) => ({ channelId, approvalId })

describe('which conversations a lead-approval read covers', () => {
  test('a first read covers every active conversation and skips archived ones', () => {
    const only = leadApprovalChannelsToRead(
      [channel('c1', 't1'), channel('c2', 't1'), channel('c3', 't1', 'archived')],
      undefined
    )
    expect([...only].toSorted()).toEqual(['c1', 'c2'])
  })

  test('a refetched list that did not change reads nothing', () => {
    const channels = [channel('c1', 't1'), channel('c2', 't2')]
    expect([...leadApprovalChannelsToRead(channels, leadApprovalSignatures(channels))]).toEqual([])
  })

  test('one message reads one conversation: the one whose facts moved', () => {
    const before = leadApprovalSignatures([channel('c1', 't1'), channel('c2', 't2')])
    const after = [channel('c1', 't1'), channel('c2', 't3'), channel('c3', 't1')]
    expect([...leadApprovalChannelsToRead(after, before)].toSorted()).toEqual(['c2', 'c3'])
  })

  test('a retitled conversation is read again, because its title is shown with the approval', () => {
    const before = leadApprovalSignatures([channel('c1', 't1')])
    const after = [{ ...channel('c1', 't1'), title: 'Renamed' }]
    expect(leadApprovalChannelSignature(after[0]!)).not.toBe(before.get('c1'))
    expect([...leadApprovalChannelsToRead(after, before)]).toEqual(['c1'])
  })
})

test('the read order is by latest activity, and archived conversations are left out', () => {
  expect(
    leadApprovalOrder([channel('c1', 't1'), channel('c2', 't3'), channel('c3', 't2', 'archived')])
  ).toEqual(['c2', 'c1'])
})

describe('replacing the last read', () => {
  test('a partial read keeps the approvals of the conversations it did not cover', () => {
    const previous = [approval('c1', 'a1'), approval('c2', 'b1')]
    const merged = mergeLeadApprovals(previous, new Set(['c2']), ['c1', 'c2'], [])
    expect(merged).toEqual([approval('c1', 'a1')])
  })

  test('a covered conversation takes only what this read found, so answered approvals go away', () => {
    const previous = [approval('c1', 'a1'), approval('c1', 'a2'), approval('c2', 'b1')]
    const merged = mergeLeadApprovals(
      previous,
      new Set(['c1']),
      ['c1', 'c2'],
      [approval('c1', 'a2')]
    )
    expect(merged).toEqual([approval('c1', 'a2'), approval('c2', 'b1')])
  })

  test('an archived conversation takes its approvals with it even when the read did not cover it', () => {
    const previous = [approval('c1', 'a1'), approval('c2', 'b1')]
    const merged = mergeLeadApprovals(previous, new Set(['c1']), ['c1'], [])
    expect(merged).toEqual([])
  })

  test('a full read replaces everything', () => {
    const previous = [approval('c1', 'a1'), approval('c2', 'b1')]
    const merged = mergeLeadApprovals(
      previous,
      new Set(['c1', 'c2']),
      ['c2', 'c1'],
      [approval('c2', 'b2')]
    )
    expect(merged).toEqual([approval('c2', 'b2')])
  })
})
