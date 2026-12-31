// Regression bounds for the group-addressing hot paths: many members, Agents and turns must not
// turn unchanged refreshes, selection or typing into full-list rescans, string folds, repeated row
// derivation, or rebuilt DOM.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient, ApiAddressedTurn } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary, WorkspaceMemberSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, Show } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { GroupAddressingController, GroupRecipientPicker, GroupRoster, MessageTurns } =
  await import('../../src/group-addressing')
const { agentLabels } = await import('../../src/agent-code')
const { promisesSettled } = await import('./until')

let dispose: (() => void) | undefined
let queryClient: InstanceType<typeof QueryClient> | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  queryClient?.clear()
  queryClient = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const pad = (value: number, size = 3) => String(value).padStart(size, '0')
const shortId = (id: string) => id.replaceAll('-', '').slice(0, 8)
const workspaceOf = (index: number) => (index % 5 === 0 ? 'w2' : 'w')
const messageAgentId = (index: number) => `a-${pad(index)}`
const turnAgentId = (index: number) => `b-${pad(index)}`
const defineMethod = (target: object, key: PropertyKey, value: unknown) =>
  Object.defineProperty(target, key, { configurable: true, writable: true, value })
const flush = async () => {
  for (let index = 0; index < 4; index += 1) await Promise.resolve()
}
const waitFor = async (condition: () => boolean, what: string, limit = 2_000) => {
  const deadline = performance.now() + limit
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

describe('group addressing performance bounds', () => {
  test('agentLabels disambiguates a large duplicate list without indexOf scans', () => {
    const agents = Array.from({ length: 1_000 }, (_, index) => ({
      id: `${pad(index, 4)}-agent`,
      name: `Rhea ${index % 5}`,
    }))
    let indexOfCalls = 0
    let lastIndexOfCalls = 0
    const indexOf = Array.prototype.indexOf
    const lastIndexOf = Array.prototype.lastIndexOf
    let labels: readonly string[]
    try {
      defineMethod(
        Array.prototype,
        'indexOf',
        function (this: unknown[], ...args: Parameters<typeof indexOf>) {
          if (this.length >= agents.length) indexOfCalls += 1
          return indexOf.apply(this, args)
        }
      )
      defineMethod(
        Array.prototype,
        'lastIndexOf',
        function (this: unknown[], ...args: Parameters<typeof lastIndexOf>) {
          if (this.length >= agents.length) lastIndexOfCalls += 1
          return lastIndexOf.apply(this, args)
        }
      )
      labels = agentLabels(agents, ({ name }) => name)
    } finally {
      defineMethod(Array.prototype, 'indexOf', indexOf)
      defineMethod(Array.prototype, 'lastIndexOf', lastIndexOf)
    }
    expect(labels).toHaveLength(agents.length)
    expect(labels[0]).toBe('Rhea 0 · 0000')
    expect(labels[1]).toBe('Rhea 1 · 0001')
    expect(labels[4]).toBe('Rhea 4 · 0004')
    expect(labels[5]).toBe('Rhea 0 · 0005')
    expect(indexOfCalls).toBe(0)
    expect(lastIndexOfCalls).toBe(0)
  })

  test('the recipient picker classifies the roster once per change and keeps exact rows', async () => {
    const count = 120
    const roster = Array.from({ length: count }, (_, index) => ({
      agentId: `pick-${pad(index)}`,
      workspaceId: 'w',
      name: `Agent ${index}`,
      workspaceLabel: 'Home',
      label: `Agent ${index} · Home`,
    }))
    const [blocked, setBlocked] = createSignal<ReadonlySet<string>>(
      new Set(
        Array.from({ length: count }, (_, index) => index)
          .filter((index) => index % 10 === 0)
          .map((index) => `pick-${pad(index)}`)
      )
    )
    const [silent, setSilent] = createSignal<ReadonlyMap<string, string>>(
      new Map(
        Array.from({ length: count }, (_, index) => index)
          .filter((index) => index % 4 === 1)
          .map((index) => [`pick-${pad(index)}`, `Quiet ${index}`])
      )
    )
    let canAskCalls = 0
    let silentCalls = 0
    const addressing = {
      roster: () => roster,
      recipients: () => [],
      setRecipients: () => undefined,
      canRunLead: () => true,
      offersOwnMachine: () => false,
      canAsk: (agentId: string) => {
        canAskCalls += 1
        return !blocked().has(agentId)
      },
      silentReason: (agentId: string) => {
        silentCalls += 1
        return silent().get(agentId) ?? null
      },
      mode: () => ({ kind: 'none' as const, label: 'No Agent addressed' }),
      ambiguousMentions: () => ['Rhea'],
      failed: () => false,
      unavailable: () => false,
      stale: () => false,
      loaded: () => true,
      complete: () => true,
      refresh: () => undefined,
    } as never as import('../../src/group-addressing').GroupAddressing
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(() => <GroupRecipientPicker addressing={addressing} />, root)

    expect(canAskCalls).toBeLessThanOrEqual(count)
    expect(silentCalls).toBeLessThanOrEqual(count)
    const toggles = () => [
      ...root.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Agents your next message addresses"] button'
      ),
    ]
    expect(toggles()).toHaveLength(count)
    expect(toggles()[0]!.textContent).toBe('Agent 0 · Home')
    expect(toggles()[0]!.getAttribute('title')).toBe('Agent 0 · Home')
    expect(toggles()[0]!.getAttribute('aria-disabled')).toBe('true')
    expect(toggles()[1]!.getAttribute('aria-disabled')).not.toBe('true')
    const silentRows = () =>
      [...root.querySelectorAll('[data-group-silent]')].map((row) => row.textContent)
    expect(silentRows()).toHaveLength(30)
    expect(silentRows()[0]).toBe('Agent 1: Quiet 1')
    expect(silentRows()[29]).toBe('Agent 117: Quiet 117')
    const notAskable = () =>
      [...root.querySelectorAll('[data-group-not-askable]')].map((row) => row.textContent)
    expect(notAskable()).toHaveLength(12)
    expect(notAskable()[0]).toBe('Agent 0: Only the person who linked this agent can ask it.')
    expect(root.querySelector('[data-group-ambiguous]')?.textContent).toContain(
      'More than one Agent is called Rhea'
    )

    canAskCalls = 0
    silentCalls = 0
    setBlocked(new Set(['pick-001', 'pick-010']))
    setSilent(
      new Map([
        ['pick-000', 'Now quiet'],
        ['pick-002', 'Also quiet'],
      ])
    )
    await flush()
    expect(canAskCalls).toBeLessThanOrEqual(count)
    expect(silentCalls).toBeLessThanOrEqual(count)
    expect(toggles()[1]!.getAttribute('aria-disabled')).toBe('true')
    expect(toggles()[0]!.getAttribute('aria-disabled')).not.toBe('true')
    expect(silentRows()[0]).toBe('Agent 0: Now quiet')
    expect(silentRows()).toHaveLength(2)
    expect(notAskable()).toHaveLength(2)
  })

  test('a large group keeps projections stable across refresh, selection, typing and option changes', async () => {
    const count = 80
    const agentId = messageAgentId
    const agents: AgentSummary[] = Array.from({ length: count }, (_, index) => ({
      id: agentId(index),
      name: index === count - 1 ? 'Solo' : `Name ${Math.floor(index / 2)}`,
      workspaceId: workspaceOf(index),
      lifecycleState: index % 17 === 0 ? 'suspended' : 'active',
      isWorkspaceLead: index === 0,
      runsLeadTurns: index % 13 === 0,
      ...(index % 23 === 0 ? { projectId: 'p1' } : {}),
      ...(index % 10 === 0
        ? {
            external: {
              provider: 'grok_bot',
              state: 'ready',
              webhookSet: true,
              sharedContext: index % 20 === 0,
              groups: true,
              ownerUserId: index % 40 === 20 ? 'other' : 'u000',
            },
          }
        : {}),
    })) as AgentSummary[]
    const members: WorkspaceMemberSummary[] = Array.from({ length: count }, (_, index) => ({
      userId: `u${pad(index)}`,
      displayName: `Person ${Math.floor(index / 3)}`,
      role: (index === 0
        ? 'owner'
        : index % 7 === 0
          ? 'admin'
          : 'member') as WorkspaceMemberSummary['role'],
    })) as WorkspaceMemberSummary[]
    const workspaces = [
      { id: 'w', name: 'Home' },
      { id: 'w2', name: 'Other' },
    ]
    const participants = [
      ...Array.from({ length: count }, (_, index) => ({
        kind: 'user' as const,
        userId: `u${pad(index)}`,
      })),
      { kind: 'user' as const, userId: 'ghost-1' },
      ...agents.map((agent) => ({ kind: 'agent' as const, agentId: agent.id })),
    ]
    const channel = {
      id: 'group-perf',
      kind: 'group',
      lifecycleState: 'active',
      visibility: 'participants',
      title: 'Large group',
      workspaceId: 'w',
      participants,
    } as unknown as ChannelSummary
    const turns: ApiAddressedTurn[] = [
      ...Array.from({ length: 40 }, (_, index) => ({
        id: `turn-${index}`,
        causalId: `turn:m-1:${agentId(index)}:1`,
        channelId: channel.id,
        triggerMessageId: 'm-1',
        agentId: agentId(index),
        addressedLabel: `${workspaceOf(index)}:${agentId(index)}`,
        addresserUserId: 'u000',
        dispatchRevision: 1,
        parentTurnId: null,
        depth: 0,
        budget: { maxDepth: 2, maxTurns: 8 },
        state: 'responded',
        dispatched: true,
        leadTurnIntentId: null,
        responseMessageId: `resp-${index}`,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
      ...Array.from({ length: 20 }, (_, index) => ({
        id: `turn-other-${index}`,
        causalId: `turn:m-2:${agentId(index)}:1`,
        channelId: channel.id,
        triggerMessageId: 'm-2',
        agentId: agentId(index),
        addressedLabel: `${workspaceOf(index)}:${agentId(index)}`,
        addresserUserId: 'u000',
        dispatchRevision: 1,
        parentTurnId: null,
        depth: 0,
        budget: { maxDepth: 2, maxTurns: 8 },
        state: 'responded',
        dispatched: true,
        leadTurnIntentId: null,
        responseMessageId: `resp-other-${index}`,
        createdAt: '2026-01-01T00:00:01.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
      })),
    ] as ApiAddressedTurn[]

    // Reference labels from the original rule, kept in the test as the semantic oracle.
    const known = new Map(members.map((member) => [member.userId, member]))
    const people = participants.flatMap((participant) => {
      if (participant.kind !== 'user') return []
      return [{ member: known.get(participant.userId), userId: participant.userId }]
    })
    const named = (name: string) =>
      people.filter(({ member }) => member?.displayName?.trim() === name).length
    const expectedHumans = people.map(({ member, userId }) => {
      if (userId === 'u000') return { userId, label: 'You' }
      const name = member?.displayName?.trim()
      if (!member || !name) return { userId, label: `Member ${shortId(userId)}` }
      if (named(name) < 2) return { userId, label: name }
      const withRole = `${name} · ${member.role}`
      const same = people.filter(
        (other) => other.member?.displayName?.trim() === name && other.member.role === member.role
      ).length
      return { userId, label: same < 2 ? withRole : `${withRole} · ${shortId(userId)}` }
    })

    let turnReads = 0
    const client = new Proxy(
      {
        listWorkspaces: async () => workspaces,
        listWorkspaceMembers: async () => ({ members }),
        listAddressedTurns: async () => {
          turnReads += 1
          return { nextAfter: null, turns: turns.map((turn) => ({ ...turn })) }
        },
      },
      {
        get(target, key) {
          if (key in target) return (target as Record<PropertyKey, unknown>)[key]
          if (typeof key === 'string' && key !== 'then') return async () => ({})
          return undefined
        },
      }
    ) as unknown as AgentHqApiClient
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    queryClient = qc
    const root = document.createElement('div')
    document.body.append(root)
    const [api, setApi] = createSignal<import('../../src/group-addressing').GroupAddressing>()
    const [draft, setDraft] = createSignal('')
    const [agentList, setAgentList] = createSignal(agents)
    const [shownChannel, setShownChannel] = createSignal(channel)

    // The old groupHumans ran two filters per person; the one-pass projection stays far below that.
    let rosterSizedFilters = 0
    const filter = Array.prototype.filter
    defineMethod(
      Array.prototype,
      'filter',
      function (this: unknown[], ...args: Parameters<typeof filter>) {
        if (this.length >= count && this.length <= count * 3) rosterSizedFilters += 1
        return filter.apply(this, args)
      }
    )
    try {
      dispose = render(
        () => (
          <QueryClientProvider client={qc}>
            <GroupAddressingController
              agents={agentList()}
              audienceEpoch={1}
              channel={shownChannel()}
              client={client}
              currentUserId="u000"
              draft={draft()}
              latestSequence={1}
              onReady={setApi}
              workspaceId="w"
            />
            <Show when={api()}>
              {(addressing) => (
                <>
                  <GroupRoster addressing={addressing()} />
                  <GroupRecipientPicker addressing={addressing()} />
                </>
              )}
            </Show>
          </QueryClientProvider>
        ),
        root
      )
      await waitFor(
        () =>
          Boolean(api()) &&
          root.querySelectorAll('[aria-label="Agents your next message addresses"] button')
            .length === count,
        'the full roster'
      )
      await promisesSettled()
    } finally {
      defineMethod(Array.prototype, 'filter', filter)
    }
    expect(rosterSizedFilters).toBeLessThanOrEqual(20)
    for (const human of expectedHumans) expect(api()!.personLabel(human.userId)).toBe(human.label)
    expect(root.querySelectorAll('[data-group-human]').length).toBeGreaterThan(0)

    const firstToggle = () =>
      root.querySelector<HTMLButtonElement>(
        '[aria-label="Agents your next message addresses"] button'
      )!
    const firstHuman = () => root.querySelector('[data-group-human]')!
    const agentAvatar = () => root.querySelectorAll('nav li')[1]!
    const mountToggle = firstToggle()
    const mountHuman = firstHuman()
    const mountAgent = agentAvatar()
    mountToggle.focus()
    expect(document.activeElement).toBe(mountToggle)

    const countLocaleFolds = async (run: () => Promise<void> | void) => {
      let folds = 0
      const original = String.prototype.toLocaleLowerCase
      defineMethod(String.prototype, 'toLocaleLowerCase', function (this: string) {
        folds += 1
        return original.call(this)
      })
      try {
        await run()
        await flush()
      } finally {
        defineMethod(String.prototype, 'toLocaleLowerCase', original)
      }
      return folds
    }

    // An unchanged replay brings a new response array and turn clones, but the same rows stay.
    const readsBefore = turnReads
    const refreshFolds = await countLocaleFolds(async () => {
      api()!.refresh()
      await waitFor(() => turnReads > readsBefore, 'the unchanged replay')
      await promisesSettled()
    })
    expect(refreshFolds).toBe(0)
    expect(firstToggle()).toBe(mountToggle)
    expect(firstHuman()).toBe(mountHuman)
    expect(agentAvatar()).toBe(mountAgent)
    expect(document.activeElement).toBe(mountToggle)

    const selectionFolds = await countLocaleFolds(() => {
      api()!.setRecipients(['a-000', 'a-002', 'a-004'])
    })
    expect(selectionFolds).toBe(0)
    expect(api()!.recipients()).toEqual(['a-000', 'a-002', 'a-004'])
    expect(api()!.mode()).toEqual({ kind: 'several', label: 'Addressing 3 Agents' })
    expect(
      [
        ...root.querySelectorAll<HTMLButtonElement>(
          '[aria-label="Agents your next message addresses"] button[aria-pressed="true"]'
        ),
      ].map((button) => button.textContent)
    ).toEqual(['Name 0 · Other', 'Name 1 · Home · a002', 'Name 2 · Home'])
    expect(firstToggle()).toBe(mountToggle)

    const plainTypingFolds = await countLocaleFolds(() => setDraft('hello team'))
    expect(plainTypingFolds).toBe(0)
    expect(api()!.ambiguousMentions()).toEqual([])
    expect(api()!.recipients()).toEqual(['a-000', 'a-002', 'a-004'])
    setDraft('Ask @Name 5')
    await flush()
    expect(api()!.ambiguousMentions()).toEqual(['Name 5'])
    expect(api()!.mentionsIn('write to team@Name 5')).toEqual([])
    expect(api()!.mentionsIn('Ask @Solo')).toEqual([{ kind: 'agent', agentId: 'a-079' }])
    api()!.addRecipient('a-010')
    await flush()
    expect(api()!.ambiguousMentions()).toEqual([])
    expect(api()!.recipients()).toEqual(['a-000', 'a-002', 'a-004', 'a-010'])

    // A changed option list reuses unchanged rows and keeps the focused control alive.
    const variantAgents = agents
      .map((agent, index) => (index === 5 ? { ...agent, name: 'Renamed Option' } : agent))
      .concat([
        {
          ...agents[1]!,
          id: `a-${pad(count)}`,
          name: 'New Option',
          workspaceId: 'w',
          external: undefined,
        },
      ])
    const variantChannel = {
      ...channel,
      participants: [...participants, { kind: 'agent' as const, agentId: `a-${pad(count)}` }],
    } as unknown as ChannelSummary
    setAgentList(variantAgents as AgentSummary[])
    setShownChannel(variantChannel)
    await flush()
    await waitFor(
      () =>
        root.querySelectorAll('[aria-label="Agents your next message addresses"] button').length ===
        count + 1,
      'the option change'
    )
    expect(firstToggle()).toBe(mountToggle)
    expect(firstHuman()).toBe(mountHuman)
    expect(document.activeElement).toBe(mountToggle)
    const titles = [
      ...root.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Agents your next message addresses"] button'
      ),
    ].map((button) => button.getAttribute('title'))
    expect(titles).toContain('Renamed Option · Other')
    expect(titles).toContain('New Option · Home')
    expect(titles).toHaveLength(count + 1)
  })

  test('MessageTurns indexes outcomes and intents once and derives each row once', async () => {
    const count = 60
    const agentId = turnAgentId
    const roster = Array.from({ length: count }, (_, index) => ({
      agentId: agentId(index),
      workspaceId: 'w',
      name: `Agent ${index}`,
      workspaceLabel: 'Home',
      label: `Agent ${index} · Home`,
    }))
    const turns = Array.from({ length: count }, (_, index) => ({
      id: `turn-${index}`,
      causalId: `turn:m-1:${agentId(index)}:1`,
      channelId: 'group-1',
      triggerMessageId: 'm-1',
      agentId: agentId(index),
      addressedLabel: `w:${agentId(index)}`,
      addresserUserId: 'other',
      dispatchRevision: 1,
      parentTurnId: null,
      depth: 0,
      budget: { maxDepth: 2, maxTurns: 8 },
      state: 'claimed',
      dispatched: true,
      leadTurnIntentId: null,
      responseMessageId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })) as ApiAddressedTurn[]
    const outcomes = [
      ...Array.from({ length: 40 }, (_, index) => ({
        agentId: agentId(index),
        status: 'pending' as const,
        turnId: `turn-${index}`,
      })),
      ...Array.from({ length: 20 }, (_, offset) => {
        const index = 40 + offset
        return { agentId: agentId(index), status: 'unavailable' as const }
      }),
    ]
    const intents = [
      ...Array.from({ length: count }, (_, index) => ({
        key: `m-1:${agentId(index)}:1`,
        agentId: agentId(index),
        dispatchRevision: 1,
        triggerMessageId: 'm-1',
        status: 'pending' as const,
        failure: null,
      })),
      {
        key: 'm-1:b-extra:1',
        agentId: 'b-extra',
        dispatchRevision: 1,
        triggerMessageId: 'm-1',
        status: 'failed' as const,
        failure: { text: 'Not delivered.', retryable: true },
      },
    ]
    const findCalls = { outcomes: 0, intents: 0, roster: 0 }
    const wrapFind = <T,>(list: T[], key: keyof typeof findCalls) => {
      const original = list.find
      Object.defineProperty(list, 'find', {
        configurable: true,
        value: function (this: T[], ...args: Parameters<typeof original>) {
          findCalls[key] += 1
          return original.apply(this, args)
        },
      })
      return list
    }
    wrapFind(outcomes, 'outcomes')
    wrapFind(intents, 'intents')
    wrapFind(roster, 'roster')
    let qualifyCalls = 0
    const addressing = {
      audienceEpoch: () => 1,
      cancel: async () => undefined,
      cancelStates: () => ({}),
      currentUserId: () => 'me',
      dismiss: () => undefined,
      intents: () => intents as never,
      qualify: () => {
        qualifyCalls += 1
        return roster[0]
      },
      qualifyIntent: (intent: { agentId: string }) => ({
        ...roster[0],
        agentId: intent.agentId,
        label: 'Extra Agent · Home',
      }),
      readAddressRequest: async () => ({
        schemaVersion: 'group-address/v1' as const,
        outcomes,
      }),
      refresh: () => undefined,
      requestRevision: () => 0,
      retryAdmission: async () => undefined,
      roster: () => roster as never,
      turns: () => turns,
      unavailable: () => false,
    } as never as import('../../src/group-addressing').GroupAddressing
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(
      () => <MessageTurns addressing={addressing} hasRequest messageId="m-1" />,
      root
    )
    await waitFor(
      () =>
        root.querySelectorAll('[data-addressed-turn]').length === count &&
        [...root.querySelectorAll('button')].filter(
          (button) => button.textContent?.trim() === 'Retry admission'
        ).length === 40 &&
        root.textContent?.includes('could not be asked here') === true,
      'the settled turn rows'
    )
    expect(findCalls).toEqual({ outcomes: 0, intents: 0, roster: 0 })
    expect(qualifyCalls).toBeLessThanOrEqual(count)
    expect(root.querySelectorAll('[data-addressed-turn]')).toHaveLength(count)
    const pending = [...root.querySelectorAll<HTMLButtonElement>('button')].filter(
      (button) => button.textContent?.trim() === 'Retry admission'
    )
    expect(pending).toHaveLength(40)
    expect(pending.every((button) => button.disabled)).toBe(true)
    expect(
      [...root.querySelectorAll('li')].filter((row) =>
        row.textContent?.includes('could not be asked here')
      ).length
    ).toBe(20)
    expect(root.querySelector('[data-addressing-intent="failed"]')?.textContent).toContain(
      'Extra Agent · Home'
    )
    // Labels for unavailable outcomes resolve through the once-built roster label map.
    expect(
      [...root.querySelectorAll('li')].filter((row) =>
        row.textContent?.startsWith('Agent 40 · Home could not be asked here')
      ).length
    ).toBe(1)
    // qualify is called once per turn row, not once per label reference.
    expect(qualifyCalls).toBe(count)
  })
})
