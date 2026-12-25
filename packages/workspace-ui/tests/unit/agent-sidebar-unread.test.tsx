import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelReadStateSummary, ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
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

const { until } = await import('./until')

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
        onMarkChannelUnread={async () => undefined}
        onOpenAgents={() => undefined}
        onRenameChannel={async () => undefined}
        onSelectChannel={() => undefined}
        onToggleMobile={() => undefined}
      />
    ),
    document.body
  )
  await until(() => badge()?.textContent === '3 unread', 'the unread badge')
  const first = badge()
  setReadState([unread('c1', 4)])
  await until(() => first?.textContent === '4 unread', 'the badge updated in place')
  expect(badge()).toBe(first)
  setReadState([unread('c1', 0)])
  await until(() => badge() === null, 'the badge cleared')

  expect(row('Launch').getAttribute('aria-current')).toBe('page')
  setSelected('c2')
  await until(() => row('Support').getAttribute('aria-current') === 'page', 'the new selection')
  expect(row('Launch').getAttribute('aria-current')).toBeNull()
})

const action = () =>
  [...document.querySelectorAll('button')].find((each) =>
    each.textContent?.includes('Mark all read')
  )!

test('Mark all read is offered when only a conversation of another kind is unread', async () => {
  const [more, setMore] = createSignal(false)
  let marked = 0
  dispose = render(
    () => (
      <AgentSidebar
        view="agent"
        activeWorkspace={undefined}
        host={{} as never}
        agents={[]}
        channelBusy={false}
        mobileOpen
        navigation={{ directAgentChannels: [], groupChannels: [], projects: [] }}
        readState={[]}
        moreUnread={more()}
        selectedChannelId={null}
        onArchiveChannel={async () => undefined}
        onCreateConversation={() => undefined}
        onMarkAllRead={() => void (marked += 1)}
        onMarkChannelUnread={async () => undefined}
        onOpenAgents={() => undefined}
        onRenameChannel={async () => undefined}
        onSelectChannel={() => undefined}
        onToggleMobile={() => undefined}
      />
    ),
    document.body
  )
  await until(() => action()?.disabled === true, 'nothing to mark')
  setMore(true)
  await until(() => !action().disabled, 'something to mark')
  action().focus()
  action().click()
  await until(() => marked === 1, 'the mark')
  // Pressing it turns it off; the keyboard goes on from the row beside it, not from the page's top.
  setMore(false)
  await until(() => action().disabled, 'nothing left to mark')
  expect(document.activeElement?.textContent).toContain('Agents')
})
