import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AgentSidebar } = await import('../../src/agent-sidebar')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agent = (id: string, name: string, overrides: Partial<AgentSummary> = {}) =>
  ({ id, lifecycleState: 'active', name, ...overrides }) as unknown as AgentSummary
const OCTY = agent('lead', 'Octy', { isWorkspaceLead: true })
const RESEARCH = agent('research', 'Research Bot')

const control = (label: string) =>
  document.querySelector<HTMLElement>(`button[aria-label="${label}"]`)
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]

/** Picks a menu item the way a mouse does: press, release, then the click the release makes. */
const choose = (item: HTMLElement) => {
  for (const type of ['pointerdown', 'pointerup'])
    item.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 }))
  item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
}

function mount(agents: readonly AgentSummary[], started: (string | undefined)[]) {
  dispose = render(
    () => (
      <AgentSidebar
        view="agent"
        activeWorkspace={undefined}
        host={{} as never}
        agents={agents}
        channelBusy={false}
        mobileOpen
        newConversationActive
        navigation={{ directAgentChannels: [], groupChannels: [], projects: [] }}
        readState={[]}
        selectedChannelId={null}
        onArchiveChannel={async () => undefined}
        onCreateConversation={(agentId) => started.push(agentId)}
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
}

test('New conversation is the one way in: no separate "Start with an Agent" row', async () => {
  const started: (string | undefined)[] = []
  mount([RESEARCH, OCTY], started)
  await until(() => control('New conversation') !== null, 'the New conversation button')
  expect(document.body.textContent).not.toContain('Start with an Agent')
  expect(document.querySelectorAll('[data-new-conversation-row]')).toHaveLength(1)
  control('New conversation')!.click()
  expect(started).toEqual([undefined])
})

test('the chevron starts a conversation with any Agent, the lead marked as the default', async () => {
  const started: (string | undefined)[] = []
  mount([RESEARCH, OCTY], started)
  await until(() => control('Start with another Agent') !== null, 'the agent menu')
  control('Start with another Agent')!.click()
  await until(() => menuItems().length === 2, 'one item per Agent')
  expect(menuItems().map((item) => item.textContent)).toEqual(['OctyDefault', 'Research Bot'])
  choose(menuItems()[1]!)
  await until(() => started.length === 1, 'the start')
  expect(started).toEqual(['research'])
})

test('with only one Agent there is nothing to pick, so no chevron', async () => {
  mount([OCTY], [])
  await until(() => control('New conversation') !== null, 'the New conversation button')
  expect(control('Start with another Agent')).toBeNull()
})

test('a long list of Agents has a search field, and the lead stays the default', async () => {
  const started: (string | undefined)[] = []
  const bots = Array.from({ length: 12 }, (_, index) => agent(`bot-${index}`, `Bot ${index}`))
  mount([...bots, RESEARCH, OCTY], started)
  await until(() => control('Start with another Agent') !== null, 'the agent menu')
  control('Start with another Agent')!.click()
  await until(() => menuItems().length === 14, 'one item per Agent')
  const field = document.querySelector<HTMLInputElement>('[data-slot="menu-search"] input')!
  field.value = 'RESEARCH'
  field.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await until(() => menuItems().length === 1, 'the match')
  // The first match is not the default Agent, so it is not marked as one.
  expect(menuItems()[0]!.textContent).toBe('Research Bot')
  choose(menuItems()[0]!)
  await until(() => started.length === 1, 'the start')
  expect(started).toEqual(['research'])
})

test('pressing the open New conversation row keeps the Agent it was started with', async () => {
  const started: (string | undefined)[] = []
  mount([RESEARCH, OCTY], started)
  await until(() => document.querySelector('[data-new-conversation-row]') !== null, 'the row')
  // It is the current page already: starting again would address it to the default Agent.
  document.querySelector<HTMLElement>('[data-new-conversation-row]')!.click()
  expect(started).toHaveLength(0)
})
