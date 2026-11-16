import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelReadStateSummary, ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { createSignal } = await import('solid-js')
const { AgentSidebar } = await import('../../src/agent-sidebar')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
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
const unread = (channelId: string, count: number) =>
  ({
    channelId,
    manuallyUnread: false,
    threadUnreadCount: 0,
    topLevelUnreadCount: count,
  }) as unknown as ChannelReadStateSummary

const badge = () => document.querySelector('.conventional-unread-badge')
const row = (name: string) =>
  [...document.querySelectorAll('[data-conventional-nav-item]')].find((item) =>
    item.textContent?.includes(name)
  )!

test('a read-state refresh updates unread badges in place and moves the selection', async () => {
  const channels = [channel('c1', 'Launch'), channel('c2', 'Support')]
  const [readState, setReadState] = createSignal<readonly ChannelReadStateSummary[]>([
    unread('c1', 3),
  ])
  const [selected, setSelected] = createSignal<string | null>('c1')
  dispose = render(
    () => (
      <AgentSidebar
        view="virtual"
        activeWorkspace={undefined}
        host={{} as never}
        agents={[]}
        channelBusy={false}
        mobileOpen
        navigation={{ directAgentChannels: [], groupChannels: channels, projects: [] }}
        readState={readState()}
        selectedChannelId={selected()}
        onArchiveChannel={async () => undefined}
        onCreateConversation={() => undefined}
        onMarkAllRead={() => undefined}
        onOpenAgents={() => undefined}
        onRenameChannel={async () => undefined}
        onSelectChannel={() => undefined}
        onToggleMobile={() => undefined}
      />
    ),
    document.body
  )
  await settle()
  const first = badge()
  expect(first?.textContent).toBe('3')
  setReadState([unread('c1', 4)])
  await settle()
  expect(badge()).toBe(first)
  expect(first?.textContent).toBe('4')
  setReadState([unread('c1', 0)])
  await settle()
  expect(badge()).toBeNull()

  expect(row('Launch').getAttribute('aria-current')).toBe('page')
  setSelected('c2')
  await settle()
  expect(row('Launch').getAttribute('aria-current')).toBeNull()
  expect(row('Support').getAttribute('aria-current')).toBe('page')
})
