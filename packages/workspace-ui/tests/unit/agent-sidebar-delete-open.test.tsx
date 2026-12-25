import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelSummary, WorkspaceSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
// Solid delegates these on the document current when a module first loads; in a full run that
// can be an earlier test file's document, so register them on this one.
delegateEvents(['click', 'focusin', 'pointerover'])
const { workspaceStore } = await import('@adea-ai/state')
const { Toaster, toast } = await import('@adea-ai/ui/components/ui/toast')
const { AgentSidebar, conversationAfterDelete } = await import('../../src/agent-sidebar')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  toast.clear()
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
const archived: string[] = []

/** Agent view with `selected` open on the conversation page, and an Undo window that stays. */
function renderSidebar(count: number, selected: string) {
  opened.length = 0
  agentsOpened = 0
  archived.length = 0
  workspaceStore.getState().setActiveSurface('conversation')
  flush()
  const channels = Array.from({ length: count }, (_, index) =>
    channel(`c${index}`, `Topic ${index}`)
  )
  const [selection, setSelection] = createSignal<string | null>(selected)
  const [workspace, setWorkspace] = createSignal('workspace-1')
  const [composing, setComposing] = createSignal(false)
  dispose = render(
    () => (
      <>
        <Toaster />
        <AgentSidebar
          view="agent"
          activeWorkspace={{ id: workspace(), name: workspace() } as WorkspaceSummary}
          newConversationActive={composing()}
          host={{} as never}
          agents={[]}
          channelBusy={false}
          mobileOpen
          navigation={{ directAgentChannels: [], groupChannels: channels, projects: [] }}
          readState={[]}
          selectedChannelId={selection()}
          onArchiveChannel={async (target) => {
            archived.push(target.id)
          }}
          deleteUndoMs={60_000}
          onCreateConversation={() => undefined}
          onMarkAllRead={() => undefined}
          onMarkChannelUnread={async () => undefined}
          onOpenAgents={() => {
            agentsOpened += 1
            workspaceStore.getState().setActiveSurface('agents')
            setSelection(null)
          }}
          onRenameChannel={async () => undefined}
          onSelectChannel={(id) => {
            opened.push(id)
            setSelection(id)
          }}
          onToggleMobile={() => undefined}
        />
      </>
    ),
    document.body
  )
  return { setWorkspace, setComposing }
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

test('the keyboard goes to the next row after a delete, and to New conversation after the last', async () => {
  renderSidebar(2, 'c0')
  await settle()
  for (const [title, next] of [
    ['Topic 1', 'Topic 0'],
    ['Topic 0', ''],
  ] as const) {
    control(`Delete conversation ${title}`).focus()
    await settle()
    document.activeElement!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await settle()
    expect(document.activeElement!.textContent).toBe(next)
  }
  expect(document.activeElement).toBe(control('New conversation'))
})

test('deleting another conversation leaves the open one where it is', async () => {
  renderSidebar(3, 'c0')
  await settle()
  control('Delete conversation Topic 2').click()
  await settle()
  expect(opened).toEqual([])
  expect(agentsOpened).toBe(0)
})

const undo = () =>
  [...document.querySelectorAll<HTMLElement>('button')].find((item) => item.textContent === 'Undo')!

test('Undo opens the deleted conversation again when nothing else was opened since', async () => {
  renderSidebar(1, 'c0')
  await settle()
  control('Delete conversation Topic 0').click()
  await settle()
  undo().click()
  await settle()
  expect(opened).toEqual(['c0'])
  expect(control('Delete conversation Topic 0')).not.toBeNull()
  expect(archived).toEqual([])
})

test('Undo brings the row back without closing a new conversation started meanwhile', async () => {
  const { setComposing } = renderSidebar(1, 'c0')
  await settle()
  control('Delete conversation Topic 0').click()
  await settle()
  workspaceStore.getState().setActiveSurface('conversation')
  setComposing(true)
  await settle()
  undo().click()
  await settle()
  expect(control('Delete conversation Topic 0')).not.toBeNull()
  expect(opened).toEqual([])
})

test('switching workspace ends the Undo window and sends the delete', async () => {
  const { setWorkspace } = renderSidebar(2, 'c0')
  await settle()
  control('Delete conversation Topic 1').click()
  await settle()
  expect(archived).toEqual([])
  setWorkspace('workspace-2')
  await settle()
  expect(archived).toEqual(['c1'])
})
