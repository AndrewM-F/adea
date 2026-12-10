import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
// Solid delegates these on the document current when a module first loads; in a full run that
// can be an earlier test file's document, so register them on this one.
delegateEvents(['click', 'focusin', 'pointerover'])
const { workspaceStore } = await import('@adea-ai/state')
const { AgentSidebar, conversationAfterDelete } = await import('../../src/agent-sidebar')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  workspaceStore.getState().setActiveSurface('agents')
  flush()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const channel = (id: string, title: string) =>
  ({
    id,
    kind: 'group',
    lifecycleState: 'active',
    participants: [],
    title,
    updatedAt: '2026-08-30T12:00:00.000Z',
    version: 1,
    workspaceId: 'workspace-1',
  }) as unknown as ChannelSummary

const opened: string[] = []
let agentsOpened = 0

/** Agent view with `selected` open on the conversation page, and an Undo window that stays. */
function renderSidebar(count: number, selected: string) {
  opened.length = 0
  agentsOpened = 0
  workspaceStore.getState().setActiveSurface('conversation')
  flush()
  const channels = Array.from({ length: count }, (_, index) =>
    channel(`c${index}`, `Topic ${index}`)
  )
  const [selection, setSelection] = createSignal<string | null>(selected)
  dispose = render(
    () => (
      <AgentSidebar
        view="agent"
        activeWorkspace={undefined}
        host={{} as never}
        agents={[]}
        channelBusy={false}
        mobileOpen
        navigation={{ directAgentChannels: [], groupChannels: channels, projects: [] }}
        readState={[]}
        selectedChannelId={selection()}
        onArchiveChannel={async () => undefined}
        deleteUndoMs={60_000}
        onCreateConversation={() => undefined}
        onMarkAllRead={() => undefined}
        onMarkChannelUnread={async () => undefined}
        onOpenAgents={() => {
          agentsOpened += 1
          setSelection(null)
        }}
        onRenameChannel={async () => undefined}
        onSelectChannel={(id) => {
          opened.push(id)
          setSelection(id)
        }}
        onToggleMobile={() => undefined}
      />
    ),
    document.body
  )
}

const control = (label: string) =>
  document.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!

test('the next conversation follows a deleted one, else the one before it', () => {
  const shown = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  expect(conversationAfterDelete(shown, 'b')).toBe('c')
  expect(conversationAfterDelete(shown, 'c')).toBe('b')
  expect(conversationAfterDelete([{ id: 'a' }], 'a')).toBeNull()
  expect(conversationAfterDelete(shown, 'gone')).toBeNull()
})

test('deleting the open conversation opens the next one', async () => {
  renderSidebar(3, 'c1')
  await settle()
  control('Delete conversation Topic 1').click()
  await settle()
  expect(opened).toEqual(['c2'])
  expect(agentsOpened).toBe(0)
})

test('deleting the last open conversation leaves for the Agents page', async () => {
  renderSidebar(1, 'c0')
  await settle()
  control('Delete conversation Topic 0').click()
  await settle()
  expect(opened).toEqual([])
  expect(agentsOpened).toBe(1)
})

test('deleting another conversation leaves the open one where it is', async () => {
  renderSidebar(3, 'c0')
  await settle()
  control('Delete conversation Topic 2').click()
  await settle()
  expect(opened).toEqual([])
  expect(agentsOpened).toBe(0)
})
