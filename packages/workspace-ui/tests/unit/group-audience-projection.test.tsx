// Projection bounds for the manage dialog: a roster render resolves labels, standing dates and
// picker search from memos built once per input list, not once per row or per keystroke.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { GroupManageDialog } = await import('../../src/group-audience')
const { groupAudienceCopy } = await import('../../src/group-audience-model')
const { until } = await import('./until')

const WORKSPACE = '00000000-0000-4000-8000-000000000001'
const ME = '10000000-0000-4000-8000-000000000000'
const UNKNOWN_USER = '10000000-0000-4000-8000-00000000ffff'
const UNKNOWN_AGENT = '20000000-0000-4000-8000-00000000ffff'
const GROUP = '00000000-0000-4000-8000-0000000000c1'

const pad = (n: number) => String(n).padStart(12, '0')
const short = (id: string) => id.replaceAll('-', '').slice(0, 8)
const members = [
  { displayName: 'Me', role: 'owner', userId: ME },
  ...Array.from({ length: 60 }, (_, i) => ({
    displayName: i === 39 ? 'Zoé' : i < 2 ? 'Alex' : `Person ${i}`,
    role: (i < 2 ? (i === 0 ? 'member' : 'admin') : i % 4 === 0 ? 'guest' : 'member') as const,
    userId: `10000000-0000-4000-8000-${pad(i + 1)}`,
  })),
]
const workspaces = [
  { id: WORKSPACE, name: 'Acme' },
  { id: '00000000-0000-4000-8000-000000000002', name: 'Globex' },
]
const agents = [
  ...Array.from({ length: 80 }, (_, i) => ({
    id: `20000000-0000-4000-8000-${pad(i + 1)}`,
    lifecycleState: 'active' as const,
    name: i < 2 ? 'Aria' : `Agent ${i}`,
    workspaceId: i % 5 === 0 ? workspaces[1]!.id : WORKSPACE,
  })),
  {
    id: '20000000-0000-4000-8000-000000009999',
    lifecycleState: 'archived' as const,
    name: 'Retired',
    workspaceId: WORKSPACE,
  },
] as never[]
const participants = [
  { kind: 'user' as const, userId: ME },
  ...members.slice(1, 31).map(({ userId }) => ({ kind: 'user' as const, userId })),
  ...agents.slice(0, 25).map((agent) => ({
    agentId: (agent as { id: string }).id,
    kind: 'agent' as const,
  })),
  { kind: 'user' as const, userId: UNKNOWN_USER },
  { agentId: UNKNOWN_AGENT, kind: 'agent' as const },
]
const standings = participants.map((participant, i) => ({
  expiresAt: i % 2 === 0 ? `2026-12-${String((i % 27) + 1).padStart(2, '0')}T12:00:00.000Z` : null,
  inForce: true,
  joinedAt: '2026-11-07T18:00:00.000Z',
  participant,
  state: 'effective' as const,
}))
const channel = {
  agentId: (agents[0] as never as { id: string }).id,
  createdAt: '2026-11-01T00:00:00.000Z',
  id: GROUP,
  isPrimaryProjectChannel: false,
  kind: 'group',
  lifecycleState: 'active',
  participants,
  sortOrder: 0,
  title: 'Launch plan',
  updatedAt: '2026-11-01T00:00:00.000Z',
  version: 7,
  visibility: 'participants',
  workspaceId: WORKSPACE,
} as never
const audience = {
  agents,
  currentUserId: ME,
  members,
  workspaceId: WORKSPACE,
  workspaces,
} as never
const grants = {
  readStanding: async () => standings,
  revoke: async () => ({ revoked: true }),
  share: async () => ({}),
}

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(() => GlobalRegistrator.unregister())

const settle = async () => {
  await Promise.resolve()
  await Promise.resolve()
}
const row = (key: string) => document.querySelector(`[data-roster-key="${key}"]`)
const rowText = (key: string) => row(key)?.textContent ?? ''
const choice = (key: string) => document.querySelector(`[data-choice-key="${key}"]`)
const checkbox = (key: string) =>
  document.querySelector<HTMLElement>(
    `[data-choice-key="${key}"] [role="checkbox"], [data-choice-key="${key}"] input`
  )
const search = () =>
  document.querySelector<HTMLInputElement>('[aria-label="Add people or agents"]')!
const typeQuery = async (value: string) => {
  const input = search()
  input.value = value
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
}

/** Counts timestamp parsing and formatting without changing their results. */
function countDates() {
  const calls = { format: 0, parse: 0 }
  const realParse = Date.parse
  Date.parse = ((value: string) => {
    calls.parse += 1
    return realParse.call(Date, value)
  }) as typeof Date.parse
  const format = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format')!
  Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
    configurable: format.configurable,
    enumerable: format.enumerable,
    get() {
      const bound = format.get!.call(this)
      return (...args: unknown[]) => {
        calls.format += 1
        return bound(...args)
      }
    },
  })
  return {
    calls,
    restore() {
      Date.parse = realParse
      Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', format)
    },
  }
}

/** Counts text folding done by search. */
function countNormalize() {
  let calls = 0
  const real = String.prototype.normalize
  // oxlint-disable-next-line no-extend-native
  String.prototype.normalize = function (...args: Parameters<typeof real>) {
    calls += 1
    return real.apply(this, args)
  } as typeof String.prototype.normalize
  return {
    get calls() {
      return calls
    },
    reset() {
      calls = 0
    },
    restore() {
      // oxlint-disable-next-line no-extend-native
      String.prototype.normalize = real
    },
  }
}

function mount() {
  const [shown, setShown] = createSignal(channel)
  dispose = render(
    () => (
      <GroupManageDialog
        audience={audience}
        channel={shown()}
        grants={grants as never}
        onClose={() => {}}
        onSave={async () => channel}
        open
        mode="manage"
      />
    ),
    document.body
  )
  return { setShown }
}

describe('group audience projection bounds', () => {
  test('rows resolve labels, fallbacks and standing once, and selection or refresh re-parses no dates', async () => {
    const dates = countDates()
    try {
      const { setShown } = mount()
      await until(
        () =>
          document.querySelectorAll('[data-roster-key]').length === participants.length &&
          /joined|access ends/.test(document.body.textContent ?? ''),
        'the settled roster'
      )
      expect(dates.calls.parse).toBe(participants.length)
      expect(dates.calls.format).toBe(participants.length)

      // Labels and standing details keep the exact identity-based wording.
      expect(rowText(`user:${ME}`)).toContain('You')
      expect(rowText(`user:${ME}`)).toContain('Owner · access ends ')
      expect(rowText(`user:${UNKNOWN_USER}`)).toContain(`Member ${short(UNKNOWN_USER)}`)
      expect(rowText(`agent:${UNKNOWN_AGENT}`)).toContain(
        `Agent ${short(UNKNOWN_AGENT)} · Another workspace`
      )
      expect(rowText('user:10000000-0000-4000-8000-000000000001')).toContain('Alex · Member')
      expect(rowText('user:10000000-0000-4000-8000-000000000002')).toContain('Alex · Admin')
      expect(rowText('agent:20000000-0000-4000-8000-000000000001')).toContain('Aria · Globex')
      expect(document.querySelector('[aria-label="Manage Launch plan"]')).not.toBeNull()
      expect(search().getAttribute('aria-label')).toBe('Add people or agents')

      // Selecting a picker choice projects rows and tokens but formats no dates again.
      const selectionKey = 'user:10000000-0000-4000-8000-000000000040'
      await until(() => checkbox(selectionKey) !== null, 'the offered checkbox')
      dates.calls.parse = 0
      dates.calls.format = 0
      checkbox(selectionKey)!.click()
      await until(
        () =>
          document.querySelector('[data-member-token]') !== null &&
          document.querySelector('[data-group-draft-summary]')?.textContent === '1 to add',
        'the selected draft'
      )
      expect(dates.calls.parse).toBe(0)
      expect(dates.calls.format).toBe(0)
      const remove = document.querySelector<HTMLButtonElement>(
        `[data-member-token="${selectionKey}"] button`
      )!
      expect(remove.getAttribute('aria-label')).toBe('Remove Zoé from your selection')
      remove.click()
      await until(
        () =>
          document.querySelector('[data-member-token]') === null &&
          document.querySelector('[data-group-draft-summary]')?.textContent ===
            groupAudienceCopy.joinPointHistory,
        'the empty draft'
      )
      expect(dates.calls.parse).toBe(0)
      expect(dates.calls.format).toBe(0)

      // An unchanged re-read keeps every row's wording and formats once, not twice per row.
      const before = [...document.querySelectorAll('[data-roster-key]')].map(
        (node) => node.textContent
      )
      const refresh = {
        ...(channel as object),
        participants: participants.map((participant) => ({ ...participant })),
      } as never
      dates.calls.parse = 0
      dates.calls.format = 0
      setShown(refresh)
      await settle()
      await until(
        () =>
          [...document.querySelectorAll('[data-roster-key]')].every(
            (node, index) => node.textContent === before[index]
          ),
        'the refreshed roster'
      )
      expect(dates.calls.parse).toBeLessThanOrEqual(participants.length)
      expect(dates.calls.format).toBeLessThanOrEqual(participants.length)
    } finally {
      dates.restore()
    }
  })

  test('each picker query folds only the query, not every choice label', async () => {
    const normalize = countNormalize()
    try {
      mount()
      await until(
        () => document.querySelectorAll('[data-roster-key]').length === participants.length,
        'the roster'
      )
      await until(() => checkbox('user:10000000-0000-4000-8000-000000000040') !== null, 'choices')

      normalize.reset()
      await typeQuery('ZOE')
      expect(normalize.calls).toBeLessThanOrEqual(2)
      expect(choice('user:10000000-0000-4000-8000-000000000040')).not.toBeNull()
      expect(choice('user:10000000-0000-4000-8000-000000000041')).toBeNull()

      normalize.reset()
      await typeQuery('PERSON 40')
      expect(normalize.calls).toBeLessThanOrEqual(2)
      expect(choice('user:10000000-0000-4000-8000-000000000041')).not.toBeNull()
      expect(choice('user:10000000-0000-4000-8000-000000000040')).toBeNull()
    } finally {
      normalize.restore()
    }
  })

  test('a stale roster names joined and left members from the built directory', async () => {
    const [shown, setShown] = createSignal(channel)
    dispose = render(
      () => (
        <GroupManageDialog
          audience={audience}
          channel={shown()}
          grants={grants as never}
          onClose={() => {}}
          onSave={async () => channel}
          open
          mode="manage"
        />
      ),
      document.body
    )
    await until(
      () => document.querySelectorAll('[data-roster-key]').length === participants.length,
      'the roster'
    )
    const leftKey = 'user:10000000-0000-4000-8000-000000000001'
    const joined = { kind: 'user' as const, userId: '10000000-0000-4000-8000-000000000060' }
    setShown({
      ...(channel as object),
      participants: [
        ...participants.filter(
          (participant) => participant.kind !== 'user' || participant.userId !== leftKey.slice(5)
        ),
        joined,
      ],
      version: 8,
    } as never)
    await settle()
    await until(() => document.querySelector('[data-group-stale]') !== null, 'the review action')
    expect(rowText(`user:${joined.userId}`)).toContain('Person 59')
    expect(rowText(`user:${joined.userId}`)).toContain('New')
    expect(rowText(leftKey)).toBe('')
  })
})
