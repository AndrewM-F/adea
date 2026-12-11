import { describe, expect, test } from 'bun:test'
import { leadApprovalChannelSignature } from '../src/lib/home-lead-channels'

type Channel = { id: string; title: string; lifecycleState: string; updatedAt: string }
const channel = (id: string, updatedAt: string, lifecycleState = 'active'): Channel => ({
  id,
  title: `Chat ${id}`,
  lifecycleState,
  updatedAt,
})
const signature = (channels: readonly Channel[]) =>
  channels.map((entry) => leadApprovalChannelSignature(entry as never)).join('\n')

describe('when the conversation list asks for a new lead-approval read', () => {
  test('a refetched list that did not change keeps its signature', () => {
    const channels = [channel('c1', 't1'), channel('c2', 't2')]
    expect(signature(channels.map((entry) => ({ ...entry })))).toBe(signature(channels))
  })

  test('a message, a retitle or an archive changes it', () => {
    const before = signature([channel('c1', 't1'), channel('c2', 't1')])
    expect(signature([channel('c1', 't2'), channel('c2', 't1')])).not.toBe(before)
    expect(signature([{ ...channel('c1', 't1'), title: 'Renamed' }, channel('c2', 't1')])).not.toBe(
      before
    )
    expect(signature([channel('c1', 't1', 'archived'), channel('c2', 't1')])).not.toBe(before)
  })
})
