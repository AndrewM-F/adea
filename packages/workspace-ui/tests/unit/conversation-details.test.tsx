import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ConversationDetailsDialog, detailsTimestamp } =
  await import('../../src/conversation-details')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const octy = {
  id: 'agt_octy',
  name: 'Octy',
  isWorkspaceLead: true,
  lifecycleState: 'active',
} as unknown as AgentSummary
const channel: ChannelSummary = {
  agentId: octy.id,
  createdAt: '2026-10-31T12:00:00.000Z',
  id: 'chn_details',
  isPrimaryProjectChannel: false,
  kind: 'direct_agent',
  lifecycleState: 'active',
  participants: [{ kind: 'agent', agentId: octy.id }],
  sortOrder: 0,
  title: 'Octy',
  updatedAt: '2026-11-01T09:30:00.000Z',
  version: 1,
  visibility: 'participants',
  workspaceId: 'ws_details',
}

test('the details dialog groups people, details and a copyable id under the agent’s name', async () => {
  dispose = render(
    () => (
      <ConversationDetailsDialog
        agents={[octy]}
        channel={channel}
        onClose={() => undefined}
        projects={[]}
        workspaceId="ws_details"
      />
    ),
    document.body
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  const dialog = document.querySelector('[data-conversation-details]')!
  expect(dialog).not.toBeNull()
  expect(dialog.textContent).toContain('Direct')
  expect(dialog.textContent).toContain('Participants only')
  expect(dialog.querySelector('[role="list"][aria-label="People"]')?.textContent).toContain('Octy')
  expect(dialog.textContent).toContain(detailsTimestamp(channel.createdAt)!)
  expect(dialog.textContent).toContain('chn_details')
  expect(document.querySelector('[aria-label="Copy conversation ID"]')).not.toBeNull()
  // Every details list holds only name and value pairs, or a screen reader loses the list.
  const parts = [...dialog.querySelectorAll('dl > div > *')].map(({ tagName }) => tagName)
  expect([...new Set(parts)].toSorted()).toEqual(['DD', 'DT'])
  expect(detailsTimestamp('not a date')).toBeUndefined()
})
