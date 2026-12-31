// A large connection dialog must not rescan or rebuild unchanged projections on each three-second
// poll, and fresh equal snapshots must keep rows, picker options and focus in place.
import { afterAll, afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { MessagingConnection, MessagingConnections } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { MessagingConnectDialog } = await import('../../src/telegram-connect-dialog')

const AGENT_COUNT = 128
const TELEGRAM_ROWS = 20
const OTHER_ROWS = 20
const POLL = 3_000

type ScanCounter = { indexReads: number; scans: string[] }
const newCounter = (): ScanCounter => ({ indexReads: 0, scans: [] })
const resetCounter = (counter: ScanCounter) => {
  counter.indexReads = 0
  counter.scans = []
}

function counted<T>(items: T[], counter: ScanCounter): T[] {
  const methods = new Set(['map', 'filter', 'find', 'some', 'every', 'flatMap'])
  return new Proxy(items, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) counter.indexReads += 1
      if (typeof prop === 'string' && methods.has(prop)) counter.scans.push(prop)
      const value = Reflect.get(target, prop, receiver)
      if (typeof value === 'function' && methods.has(String(prop))) return value.bind(receiver)
      return value
    },
  })
}

function freshAgents(rename?: Readonly<Record<number, string>>): AgentSummary[] {
  return Array.from({ length: AGENT_COUNT }, (_, index) => ({
    id: `agent-${index}`,
    name: rename?.[index] ?? (index === 0 ? 'Octy' : `Agent ${index}`),
  })) as AgentSummary[]
}

function freshState(
  agentId: string,
  bindingsCounter: ScanCounter,
  options: Readonly<{ activity?: string; revokedId?: string; connected?: boolean }> = {}
): MessagingConnections {
  const rows: MessagingConnection[] = []
  for (let index = 0; index < TELEGRAM_ROWS; index++) {
    const id = `tg-${index}`
    if (id === options.revokedId) continue
    rows.push({
      id,
      provider: 'telegram',
      username: `bot_${agentId}_${index}`,
      team: index % 5 === 0 ? `Team ${index % 3}` : undefined,
      read: index % 4 !== 0,
      post: index % 7 !== 0,
      paired: true,
      provedAt: 1,
      activity: index === 0 ? (options.activity ?? 'ready') : 'ready',
    })
  }
  if (options.connected) {
    rows.push({
      id: 'tg-new',
      provider: 'telegram',
      username: 'new_bot',
      team: undefined,
      read: true,
      post: true,
      paired: false,
      provedAt: null,
      activity: 'waiting_for_pairing',
    })
  }
  for (let index = 0; index < OTHER_ROWS / 2; index++) {
    rows.push({
      id: `sl-${index}`,
      provider: 'slack',
      username: `slack_${index}`,
      team: `Workspace ${index}`,
      read: true,
      post: true,
      paired: true,
      provedAt: 1,
      activity: 'ready',
    })
    rows.push({
      id: `dc-${index}`,
      provider: 'discord',
      username: `discord_${index}`,
      team: undefined,
      read: true,
      post: true,
      paired: true,
      provedAt: 1,
      activity: 'ready',
    })
  }
  return {
    bindings: counted(rows, bindingsCounter),
    unsupported: [],
    telegramAvailable: true,
    available: { telegram: true, slack: true, discord: true },
  }
}

const unused = async () => {
  throw new Error('unused')
}

let dispose: (() => void) | undefined
let observer: MutationObserver | undefined
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  observer?.disconnect()
  observer = undefined
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  jest.restoreAllMocks()
  jest.useRealTimers()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async (ms = 10) => {
  await jest.advanceTimersByTimeAsync(ms)
  for (let index = 0; index < 4; index++) await Promise.resolve()
}

function mount(view: Parameters<typeof render>[0]) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(view, root)
}

const sections = () => [...document.querySelectorAll('[role="dialog"] section')]
const pickerOptions = () => [...document.querySelectorAll('select option')]
const text = () => document.body.textContent ?? ''
const buttonWithText = (root: ParentNode, label: string) =>
  [...root.querySelectorAll('button')].find((button) => button.textContent === label)

test('an unchanged fresh poll neither serializes, scans nor mutates mounted rows and focus', async () => {
  const agentCounter = newCounter()
  const bindingsCounter = newCounter()
  const agents = counted(freshAgents(), agentCounter)
  let listCalls = 0
  let activity = 'ready'
  const service = {
    list: async (agentId: string) => {
      listCalls += 1
      return freshState(agentId, bindingsCounter, { activity })
    },
    connect: unused,
    configure: unused,
    revoke: unused,
  }
  mount(() => (
    <MessagingConnectDialog
      provider="telegram"
      agents={agents}
      agentId="agent-0"
      service={service}
      onClose={() => undefined}
    />
  ))
  await settle()
  expect(listCalls).toBe(1)
  expect(text()).toContain('Message Octy from a private Telegram chat.')
  expect(pickerOptions()).toHaveLength(AGENT_COUNT)
  expect(sections()).toHaveLength(TELEGRAM_ROWS)

  const sectionsBefore = sections()
  const optionsBefore = pickerOptions()
  const focused = buttonWithText(sectionsBefore[0]!, 'Disconnect Telegram')!
  focused.focus()
  expect(document.activeElement).toBe(focused)

  observer = new MutationObserver(() => undefined)
  observer.observe(document.body, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  })
  observer.takeRecords()
  resetCounter(agentCounter)
  resetCounter(bindingsCounter)
  const stringify = spyOn(JSON, 'stringify')

  await settle(POLL)
  expect(listCalls).toBe(2)
  expect(stringify).not.toHaveBeenCalled()
  expect(agentCounter.scans).toEqual([])
  expect(bindingsCounter.scans).toEqual([])
  expect(bindingsCounter.indexReads).toBe((TELEGRAM_ROWS + OTHER_ROWS) * 2)
  expect(observer.takeRecords()).toHaveLength(0)
  expect(sections()).toEqual(sectionsBefore)
  expect(pickerOptions()).toEqual(optionsBefore)
  expect(document.activeElement).toBe(focused)
  expect(text()).toContain('Verified reply sent.')

  // A real change reaches its keyed row in place without re-serializing or rescanning.
  activity = 'paused'
  await settle(POLL)
  expect(stringify).not.toHaveBeenCalled()
  expect(bindingsCounter.scans).toEqual([])
  expect(sections()).toEqual(sectionsBefore)
  expect(pickerOptions()).toEqual(optionsBefore)
  expect(document.activeElement).toBe(focused)
  expect(text()).toContain('Messaging paused.')
  stringify.mockRestore()
})

test('a fresh equal Agent list keeps picker options, selection does not rescan Agents, and a rename updates one option', async () => {
  const agentCounter = newCounter()
  const bindingsCounter = newCounter()
  const asked: string[] = []
  const service = {
    list: async (agentId: string) => {
      asked.push(agentId)
      return freshState(agentId, bindingsCounter)
    },
    connect: unused,
    configure: unused,
    revoke: unused,
  }
  const [agents, setAgents] = createSignal(counted(freshAgents(), agentCounter))
  mount(() => (
    <MessagingConnectDialog
      provider="telegram"
      agents={agents()}
      agentId="agent-0"
      service={service}
      onClose={() => undefined}
    />
  ))
  await settle()
  expect(asked).toEqual(['agent-0'])
  expect(text()).toContain('Message Octy from a private Telegram chat.')
  const optionsBefore = pickerOptions()
  expect(optionsBefore).toHaveLength(AGENT_COUNT)

  observer = new MutationObserver(() => undefined)
  observer.observe(document.body, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  })
  observer.takeRecords()

  // Parent refresh supplies fresh equal Agent objects; every option stays the same DOM node.
  resetCounter(agentCounter)
  setAgents(counted(freshAgents(), agentCounter))
  flush()
  await settle(0)
  expect(agentCounter.scans).toEqual([])
  expect(agentCounter.indexReads).toBe(AGENT_COUNT)
  expect(pickerOptions()).toEqual(optionsBefore)
  expect(pickerOptions().every((option, index) => option === optionsBefore[index])).toBe(true)
  expect(text()).toContain('Message Octy from a private Telegram chat.')
  expect(observer.takeRecords()).toHaveLength(0)

  // Picking another Agent reads it at once, updates the description and rows, and reuses options.
  resetCounter(agentCounter)
  const select = document.querySelector<HTMLSelectElement>('select')!
  select.value = 'agent-99'
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(asked).toEqual(['agent-0', 'agent-99'])
  expect(text()).toContain('Message Agent 99 from a private Telegram chat.')
  expect(text()).toContain('@bot_agent-99_0')
  expect(agentCounter.scans).toEqual([])
  expect(agentCounter.indexReads).toBe(0)
  expect(pickerOptions().every((option, index) => option === optionsBefore[index])).toBe(true)

  // Renaming one Agent replaces only that option's element.
  setAgents(counted(freshAgents({ 50: 'Renamed 50' }), agentCounter))
  flush()
  await settle(0)
  const updated = pickerOptions()
  expect(updated).toHaveLength(AGENT_COUNT)
  expect(updated[0]).toBe(optionsBefore[0])
  expect(updated[50]).not.toBe(optionsBefore[50])
  expect(updated[50]!.textContent).toBe('Renamed 50')
  expect(updated[51]).toBe(optionsBefore[51])
})

test('disconnecting from a fresh snapshot removes one keyed row without scans or serialization', async () => {
  const bindingsCounter = newCounter()
  let listCalls = 0
  let revokedId: string | undefined
  const service = {
    list: async (agentId: string) => {
      listCalls += 1
      return freshState(agentId, bindingsCounter, { revokedId })
    },
    connect: unused,
    configure: unused,
    revoke: async (_agentId: string, id: string) => {
      revokedId = id
    },
  }
  mount(() => (
    <MessagingConnectDialog
      provider="telegram"
      agents={freshAgents()}
      agentId="agent-0"
      service={service}
      onClose={() => undefined}
    />
  ))
  await settle()
  const sectionsBefore = sections()
  expect(sectionsBefore).toHaveLength(TELEGRAM_ROWS)
  const target = sectionsBefore[1]!
  const disconnect = buttonWithText(target, 'Disconnect Telegram')!
  resetCounter(bindingsCounter)
  const stringify = spyOn(JSON, 'stringify')
  disconnect.click()
  await settle()
  expect(listCalls).toBe(2)
  expect(revokedId).toBe('tg-1')
  expect(stringify).not.toHaveBeenCalled()
  expect(bindingsCounter.scans).toEqual([])
  const after = sections()
  expect(after).toHaveLength(TELEGRAM_ROWS - 1)
  expect(after[0]).toBe(sectionsBefore[0])
  expect(after[1]).toBe(sectionsBefore[2])
  expect(
    [...document.querySelectorAll('[role="dialog"] section span[title]')].some(
      (span) => span.getAttribute('title') === '@bot_agent-0_1'
    )
  ).toBe(false)
  stringify.mockRestore()
})
