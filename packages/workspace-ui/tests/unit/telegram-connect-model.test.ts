import { describe, expect, spyOn, test } from 'bun:test'
import type { MessagingConnection, MessagingConnections } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

import {
  projectAgentChoices,
  projectMessagingConnections,
  refreshMessagingConnections,
  sameMessagingConnection,
  type MessagingConnectionsView,
} from '../../src/telegram-connect-model'

const SCAN_METHODS = new Set(['map', 'filter', 'find', 'some', 'every', 'flatMap'])

function countedArray<T>(items: T[]) {
  let indexReads = 0
  const scans: string[] = []
  const proxy = new Proxy(items, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) indexReads += 1
      if (typeof prop === 'string' && SCAN_METHODS.has(prop)) scans.push(prop)
      const value = Reflect.get(target, prop, receiver)
      if (typeof value === 'function' && SCAN_METHODS.has(String(prop))) return value.bind(receiver)
      return value
    },
  })
  return { proxy, reads: () => indexReads, scans }
}

const agent = (id: string, name: string) => ({ id, name }) as AgentSummary

const bot = (over: Partial<MessagingConnection> = {}): MessagingConnection => ({
  id: 'tg-0',
  provider: 'telegram',
  username: 'octy_bot',
  team: undefined,
  read: true,
  post: true,
  paired: true,
  provedAt: 1,
  activity: 'ready',
  ...over,
})

const state = (
  bindings: readonly MessagingConnection[],
  over: Partial<MessagingConnections> = {}
): MessagingConnections => ({
  bindings,
  unsupported: [],
  telegramAvailable: true,
  available: { telegram: true, slack: true, discord: true },
  ...over,
})

function countedRow(over: Partial<MessagingConnection> = {}) {
  let reads = 0
  const values = bot(over)
  const row: Record<string, unknown> = {}
  for (const key of Object.keys(values)) {
    Object.defineProperty(row, key, {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1
        return (values as Record<string, unknown>)[key]
      },
    })
  }
  return { row: row as MessagingConnection, reads: () => reads }
}

describe('Agent choices projection', () => {
  test('projects options and the first-match name index in one indexed pass', () => {
    const agents = countedArray([
      agent('a', 'Alpha'),
      agent('b', 'Beta'),
      agent('a', 'Second Alpha'),
    ])
    const projection = projectAgentChoices(agents.proxy)
    expect(projection.options).toEqual([
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta' },
      { value: 'a', label: 'Second Alpha' },
    ])
    // `find` used to resolve duplicate ids to the first Agent.
    expect(projection.names.get('a')).toBe('Alpha')
    expect(projection.names.get('b')).toBe('Beta')
    expect(projection.names.get('missing')).toBeUndefined()
    expect(agents.reads()).toBe(3)
    expect(agents.scans).toEqual([])
  })

  test('reuses projection, options and option objects for an equal refreshed Agent list', () => {
    const first = projectAgentChoices([agent('a', 'Alpha'), agent('b', 'Beta')])
    const refreshed = countedArray([agent('a', 'Alpha'), agent('b', 'Beta')])
    const second = projectAgentChoices(refreshed.proxy, first)
    expect(second).toBe(first)
    expect(second.options).toBe(first.options)
    expect(second.options[0]).toBe(first.options[0])
    expect(second.names).toBe(first.names)
    expect(refreshed.reads()).toBe(2)
    expect(refreshed.scans).toEqual([])
  })

  test('updates changed options while reusing unchanged option identities', () => {
    const first = projectAgentChoices([
      agent('a', 'Alpha'),
      agent('b', 'Beta'),
      agent('c', 'Gamma'),
    ])
    const changedAgents = countedArray([
      agent('a', 'Alpha'),
      agent('b', 'Renamed Beta'),
      agent('c', 'Gamma'),
    ])
    const second = projectAgentChoices(changedAgents.proxy, first)
    expect(second).not.toBe(first)
    expect(second.options[0]).toBe(first.options[0])
    expect(second.options[1]).not.toBe(first.options[1])
    expect(second.options[1]).toEqual({ value: 'b', label: 'Renamed Beta' })
    expect(second.options[2]).toBe(first.options[2])
    expect(second.names.get('b')).toBe('Renamed Beta')
    expect(changedAgents.scans).toEqual([])
  })

  test('handles empty and appended lists without scan methods', () => {
    const empty = projectAgentChoices([])
    expect(empty.options).toEqual([])
    expect(empty.names.size).toBe(0)
    expect(projectAgentChoices([], empty)).toBe(empty)
    const grown = projectAgentChoices([agent('a', 'Alpha')], empty)
    expect(grown.options).toEqual([{ value: 'a', label: 'Alpha' }])
    expect(grown.names.get('a')).toBe('Alpha')
  })
})

describe('connection view projection', () => {
  test('filters the provider and finds an expired unpaired row in one indexed pass', () => {
    const bindings = countedArray([
      bot({ id: 'slack-1', provider: 'slack', activity: 'expired', paired: false }),
      bot({ id: 'tg-ready', activity: 'expired' }),
      bot({ id: 'tg-paused', activity: 'paused', paired: false }),
      bot({ id: 'tg-out', activity: 'expired', paired: false }),
      bot({ id: 'tg-after', activity: 'ready' }),
    ])
    const view = projectMessagingConnections(state(bindings.proxy), 'telegram')
    expect(view.rows.map((row) => row.id)).toEqual(['tg-ready', 'tg-paused', 'tg-out', 'tg-after'])
    expect(view.ranOut).toBe(true)
    expect(bindings.reads()).toBe(5)
    expect(bindings.scans).toEqual([])
  })

  test('keeps the previous view when a refresh changes only another provider', () => {
    const keep = bot({ id: 'tg-1' })
    const first = projectMessagingConnections(
      state([keep, bot({ id: 'sl-1', provider: 'slack', username: 'old' })]),
      'telegram'
    )
    const updatedOther = projectMessagingConnections(
      state([keep, bot({ id: 'sl-1', provider: 'slack', username: 'new' })]),
      'telegram',
      first
    )
    expect(updatedOther).toBe(first)
    expect(updatedOther.rows).toBe(first.rows)
    const updatedOwn = projectMessagingConnections(
      state([bot({ id: 'tg-1', username: 'changed' })]),
      'telegram',
      first
    )
    expect(updatedOwn).not.toBe(first)
    expect(updatedOwn.rows[0]?.username).toBe('changed')
  })

  test('a different provider rebuilds the view and can flip ranOut', () => {
    const first: MessagingConnectionsView = projectMessagingConnections(
      state([bot({ id: 'tg-1', activity: 'expired', paired: false })]),
      'telegram'
    )
    expect(first.ranOut).toBe(true)
    const slack = projectMessagingConnections(
      state([bot({ id: 'tg-1', activity: 'expired', paired: false })]),
      'slack',
      first
    )
    expect(slack).not.toBe(first)
    expect(slack.rows).toEqual([])
    expect(slack.ranOut).toBe(false)
  })
})

describe('snapshot refresh', () => {
  const keys = [
    'id',
    'provider',
    'username',
    'team',
    'read',
    'post',
    'paired',
    'provedAt',
    'activity',
  ] as const

  test('an unchanged fresh snapshot keeps the previous state, reads each row field once per side, and never serializes', () => {
    const beforeRows = [countedRow({ id: 'tg-1' }), countedRow({ id: 'tg-2' })]
    const afterRows = [countedRow({ id: 'tg-1' }), countedRow({ id: 'tg-2' })]
    const before = state(beforeRows.map((entry) => entry.row))
    const next = state(afterRows.map((entry) => entry.row))
    const beforeBindings = countedArray([...before.bindings])
    const nextBindings = countedArray([...next.bindings])
    const stringify = spyOn(JSON, 'stringify')
    try {
      const refresh = refreshMessagingConnections(
        { ...before, bindings: beforeBindings.proxy },
        { ...next, bindings: nextBindings.proxy },
        'telegram'
      )
      expect(refresh.changed).toBe(false)
      expect(refresh.ranOut).toBe(false)
      expect(refresh.wasRanOut).toBe(false)
      expect(refresh.connections).toEqual({ ...before, bindings: beforeBindings.proxy })
      expect(beforeBindings.scans).toEqual([])
      expect(nextBindings.scans).toEqual([])
      expect(beforeBindings.reads()).toBe(2)
      expect(nextBindings.reads()).toBe(2)
      expect(beforeRows.reduce((sum, entry) => sum + entry.reads(), 0)).toBe(2 * keys.length)
      expect(afterRows.reduce((sum, entry) => sum + entry.reads(), 0)).toBe(2 * keys.length)
      expect(stringify).not.toHaveBeenCalled()
    } finally {
      stringify.mockRestore()
    }
  })

  test('detects every connection field change and reuses unchanged row objects', () => {
    const base = bot({ id: 'tg-1' })
    const changed: Array<[string, Partial<MessagingConnection>]> = [
      ['id', { id: 'tg-other' }],
      ['provider', { provider: 'slack' }],
      ['username', { username: 'other_bot' }],
      ['team', { team: 'Team 1' }],
      ['read', { read: false }],
      ['post', { post: false }],
      ['paired', { paired: false }],
      ['provedAt', { provedAt: 2 }],
      ['activity', { activity: 'paused' }],
    ]
    const row2 = bot({ id: 'tg-2' })
    for (const [label, patch] of changed) {
      expect(sameMessagingConnection(base, bot({ id: 'tg-1', ...patch })), label).toBe(false)
      const nextRow = bot({ id: 'tg-1', ...patch })
      const refresh = refreshMessagingConnections(
        state([base, row2]),
        state([nextRow, row2]),
        'telegram'
      )
      expect(refresh.changed, label).toBe(true)
      expect(refresh.connections.bindings[0], label).toBe(nextRow)
      expect(refresh.connections.bindings[1], label).toBe(row2)
    }

    const left = state([base, row2])
    const right = state([bot({ id: 'tg-1', username: 'other_bot' }), row2])
    const refresh = refreshMessagingConnections(left, right, 'telegram')
    expect(refresh.changed).toBe(true)
    expect(refresh.connections.bindings[0]).toBe(right.bindings[0])
    expect(refresh.connections.bindings[1]).toBe(row2)
    expect(refresh.connections.unsupported).toBe(left.unsupported)
    expect(refresh.connections.available).toBe(left.available)
  })

  test('detects every top-level snapshot change', () => {
    const bindings = [bot({ id: 'tg-1' })]
    const base = state(bindings)
    const cases: Array<[string, MessagingConnections]> = [
      ['telegramAvailable', state(bindings, { telegramAvailable: false })],
      ['unsupported', state(bindings, { unsupported: ['discord'] })],
      [
        'available',
        state(bindings, { available: { telegram: false, slack: true, discord: true } }),
      ],
    ]
    for (const [label, next] of cases) {
      const refresh = refreshMessagingConnections(base, next, 'telegram')
      expect(refresh.changed, label).toBe(true)
      expect(refresh.connections.bindings[0], label).toBe(base.bindings[0])
    }
    // Unchanged metadata keeps its arrays and objects.
    const sameMetadata = state([...base.bindings], {
      unsupported: [...base.unsupported],
      available: { ...base.available! },
    })
    const metadataRefresh = refreshMessagingConnections(base, sameMetadata, 'telegram')
    expect(metadataRefresh.changed).toBe(false)
    expect(metadataRefresh.connections).toBe(base)
  })

  test('reports expired transitions only for the current provider', () => {
    const expired = bot({ id: 'tg-1', paired: false, provedAt: null, activity: 'expired' })
    const waiting = bot({
      id: 'tg-1',
      paired: false,
      provedAt: null,
      activity: 'waiting_for_pairing',
    })
    expect(
      refreshMessagingConnections(state([waiting]), state([expired]), 'telegram')
    ).toMatchObject({ changed: true, ranOut: true, wasRanOut: false })
    expect(
      refreshMessagingConnections(state([expired]), state([waiting]), 'telegram')
    ).toMatchObject({ changed: true, ranOut: false, wasRanOut: true })
    expect(
      refreshMessagingConnections(
        state([expired]),
        state([bot({ ...expired, username: 'renamed' })]),
        'telegram'
      )
    ).toMatchObject({ changed: true, ranOut: true, wasRanOut: true })
    expect(refreshMessagingConnections(undefined, state([expired]), 'telegram')).toMatchObject({
      changed: true,
      ranOut: true,
      wasRanOut: false,
    })
    const other = bot({
      id: 'sl-1',
      provider: 'slack',
      paired: false,
      provedAt: null,
      activity: 'expired',
    })
    expect(refreshMessagingConnections(state([bot()]), state([other]), 'telegram')).toMatchObject({
      changed: true,
      ranOut: false,
      wasRanOut: false,
    })
  })

  test('handles added and removed connections by content, not stale references', () => {
    const rows = [bot({ id: 'tg-1' }), bot({ id: 'tg-2' })]
    const added = refreshMessagingConnections(
      state(rows),
      state([...rows, bot({ id: 'tg-3' })]),
      'telegram'
    )
    expect(added.changed).toBe(true)
    expect(added.connections.bindings.map((row) => row.id)).toEqual(['tg-1', 'tg-2', 'tg-3'])
    const removed = refreshMessagingConnections(
      state([...rows, bot({ id: 'tg-3' })]),
      state(rows),
      'telegram'
    )
    expect(removed.changed).toBe(true)
    expect(removed.connections.bindings).toBe(rows)
  })

  test('matches the previous JSON equality result across changed snapshots', () => {
    const baseRows = [
      bot({ id: 'tg-1' }),
      bot({
        id: 'tg-2',
        paired: false,
        provedAt: null,
        activity: 'expired',
        team: 'Team 2',
      }),
      bot({ id: 'sl-1', provider: 'slack', username: 'slack_bot', team: undefined }),
    ]
    const variants: MessagingConnections[] = [
      state(baseRows),
      state(baseRows.map((row) => ({ ...row }))),
      state([{ ...baseRows[0]!, username: 'changed' }, ...baseRows.slice(1)]),
      state([baseRows[1]!, baseRows[0]!, baseRows[2]!]),
      state([baseRows[0]!, baseRows[2]!]),
      state(baseRows, { telegramAvailable: false }),
      state(baseRows, { unsupported: ['discord'] }),
      state(baseRows, { available: { telegram: true, slack: false, discord: true } }),
      state(baseRows, { available: undefined }),
      state([...baseRows, bot({ id: 'tg-3', activity: 'paused' })]),
      state([baseRows[0]!, { ...baseRows[1]!, activity: 'paused' }]),
    ]
    for (let left = 0; left < variants.length; left++) {
      for (let right = 0; right < variants.length; right++) {
        const previous = variants[left]!
        const next = variants[right]!
        const refresh = refreshMessagingConnections(previous, next, 'telegram')
        expect(refresh.changed, `${left}->${right}`).toBe(
          JSON.stringify(next) !== JSON.stringify(previous)
        )
        expect(JSON.parse(JSON.stringify(refresh.connections))).toEqual(
          JSON.parse(JSON.stringify(next))
        )
      }
    }
  })
})
